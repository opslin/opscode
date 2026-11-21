// Slice R2 of docs/routing-plan.md: the plan carries, for every step, its size, how to check it and what can go wrong; the build steps
// run one by one on the model their size needs; the done check asks whether the listed risks were tested.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p77-")));
const proj = join(base, "shop");
mkdirSync(proj, { recursive: true });
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const clear = () => writeFileSync(logFile, "");

// ---- units ---------------------------------------------------------------------------------------------------------------
const R = await import(join(ROOT, "dist/runtime/router.js"));
const D = await import(join(ROOT, "dist/runtime/doneCheck.js"));
t.check("sizeTier: hard = frontier, chore = fast, normal or none = base", R.sizeTier("hard") === "frontier" && R.sizeTier("chore") === "fast" && R.sizeTier("normal") === "base" && R.sizeTier(undefined) === "base");
let x = R.decide({ text: "Next step of your plan: ...", openErrors: 0, lastCheckRed: false, hasHistory: true, forceStep: { step: "Rename the label", size: "chore" } });
t.check("a plan step sent by Opscode runs on the tier of its size (chore -> fast)", x.role === "build" && x.tier === "fast" && /plan step/.test(x.reasons[0]), JSON.stringify(x));
x = R.decide({ text: "x", openErrors: 0, lastCheckRed: false, hasHistory: true, forceStep: { step: "Add the webhook retry", size: "hard" } });
t.check("…hard -> frontier", x.tier === "frontier");
x = R.decide({ text: "x", openErrors: 0, lastCheckRed: false, hasHistory: true, forceStep: { step: "Update the payment webhook", size: "normal" } });
t.check("…a hard area in the step's words raises a 'normal' step to frontier (never lowers one)", x.tier === "frontier");
x = R.decide({ text: "go", openErrors: 0, lastCheckRed: false, hasHistory: true, plan: [{ step: "Rename the label", status: "pending", size: "chore" }] });
t.check("'go' with a chore step waiting: the fast tier", x.tier === "fast", JSON.stringify(x));

t.check("untestedRisks: a risk with its words in a test is tested; one with none is not", JSON.stringify(D.untestedRisks(["empty cart", "network timeout on payment"], "it('rejects an empty cart', () => {})")) === JSON.stringify(["network timeout on payment"]));
t.check("untestedRisks: nothing to show at all = every risk is untested", D.untestedRisks(["empty cart"], "").length === 1);
const NOW = new Date().toISOString();
const before = new Date(Date.now() - 60_000).toISOString();
const proj2 = join(base, "p2"); mkdirSync(join(proj2, "src"), { recursive: true });
writeFileSync(join(proj2, "src/cart.test.ts"), "it('rejects an empty cart', () => {});\n");
const input = (over) => ({ since: before, root: proj2, commands: [], openErrors: [], changed: [], tools: [], reply: "", ...over });
let r = await D.doneCheck(input({ changed: [{ path: "src/cart.ts", at: NOW }, { path: "src/cart.test.ts", at: NOW }], commands: [{ cmd: "npm test", ok: true, at: NOW }], plan: [{ step: "Add the cart total", status: "in_progress", risks: ["empty cart", "price changes while paying"] }] }));
t.check("done check: the plan's risks that no test shows are named (the tested one is not)", r.some((i) => /price changes while paying/.test(i.text) && !/empty cart/.test(i.text) && /Add the cart total/.test(i.text)), JSON.stringify(r));
r = await D.doneCheck(input({ changed: [{ path: "src/cart.ts", at: NOW }, { path: "src/cart.test.ts", at: NOW }], commands: [{ cmd: "npm test", ok: true, at: NOW }], plan: [{ step: "Add the cart total", status: "in_progress", risks: ["empty cart"] }] }));
t.check("…nothing when every risk was tested", !r.some((i) => /what can go wrong/.test(i.text)), JSON.stringify(r));
r = await D.doneCheck(input({ changed: [{ path: "README.md", at: NOW }], plan: [{ step: "Docs", status: "in_progress", risks: ["a typo"] }] }));
t.check("…and nothing when no code changed in this reply", r.length === 0);

// ---- end to end ---------------------------------------------------------------------------------------------------------
const env = { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const rt = await startRuntime({ env, stateDir: join(base, "state"), keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  await C.call("settings.set", { patch: { auto_continue: 2 } });
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const events = (id) => C.find("turn.event", (p) => p.turn_id === id).map((n) => n.params);
  const chatEvents = (cid, type) => C.find("turn.event", (p) => p.chat_id === cid && p.type === type).map((n) => n.params);
  const idle = async (cid) => { await sleep(300); await waitFor(async () => !(await C.call("chat.list", { workspace_id: wid })).result.running.includes(cid), 15000); await sleep(300); };
  const say = async (chatId, txt) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(JSON.stringify(sr.error)); const id = sr.result.turn_id; await waitFor(() => events(id).find((e) => ["completed", "failed", "interrupted"].includes(e.type)), 15000); await idle(chatId); return id; };
  const prompts = () => L().filter((l) => l.bin === "claude" && l.prompt).map((l) => l.prompt);
  const modelArgs = () => L().filter((l) => l.bin === "claude" && l.argv).map((l) => { const a = l.argv; return a[a.indexOf("--model") + 1]; });

  const cc = (await C.call("chat.create", { workspace_id: wid, engine: "claude-code" })).result.chat;
  await C.call("chat.set_auto", { chat_id: cc.id, level: "balanced" });
  const PLAN = JSON.stringify({ plan: [
    { step: "Rename the pay button label", status: "pending", size: "chore", done_when: "the button says Pay now" },
    { step: "Add the webhook retry", status: "pending", size: "hard", done_when: "a failed webhook is retried 3 times", risks: ["webhook returns 500", "same event twice"] },
    { step: "Show the receipt page", status: "pending", size: "normal", risks: ["empty cart"] },
  ] });
  clear();
  const t1 = await say(cc.id, `Please plan how to add payments with Stripe: the checkout page, the webhooks and the refund flow. Also add tests for it.\nFAKE_DEVICE task_checkpoint ${PLAN}`);
  t.check("1. a plan request: the planning model is asked for size, done_when and risks (the note is added to that message only)", /give every step: size = hard, normal or chore; done_when/.test(prompts()[0] ?? ""), (prompts()[0] ?? "").slice(-300));
  const planEv = events(t1).find((e) => e.type === "plan")?.plan;
  t.check("2. the plan card carries each step's size, done_when and risks", planEv?.steps?.[1]?.size === "hard" && planEv.steps[1].risks?.length === 2 && planEv.steps[0].done_when === "the button says Pay now", JSON.stringify(planEv?.steps?.[1]));
  const md = readFileSync(join(proj, ".opscode/tasks", cc.id, "plan.md"), "utf8");
  t.check("3. the plan file any engine reads has [hard], Done when and What can go wrong", /\[hard\]/.test(md) && /Done when: a failed webhook is retried 3 times/.test(md) && /What can go wrong \(handle and test\): webhook returns 500; same event twice/.test(md), md);

  // auto-continue by step: the first open step (a chore) goes out on its own, on Haiku
  const routes = chatEvents(cc.id, "route").map((e) => e.route);
  t.check("4. Opscode sends the first step by itself, on Haiku (its size is chore), with its 'done when'", routes.length >= 2 && routes[1].role === "build" && routes[1].model === "claude-haiku-5-5" && /plan step/.test(routes[1].reasons[0]) && /Next step of your plan: "Rename the pay button label" \(done when: the button says Pay now\)/.test(prompts().at(-1) ?? ""), JSON.stringify(routes.map((r) => [r.role, r.model])) + (prompts().at(-1) ?? "").slice(0, 200));
  t.check("5. …and that message tells the model to do only that step, mark it done, and stop", /Do only this one, mark it done with task_checkpoint, then stop/.test(prompts().at(-1) ?? ""));

  // a status-only update of the same plan keeps the sizes and risks
  clear();
  await say(cc.id, `step one is finished\nFAKE_DEVICE task_checkpoint ${JSON.stringify({ plan: [{ step: "Rename the pay button label", status: "done" }, { step: "Add the webhook retry", status: "in_progress" }, { step: "Show the receipt page", status: "pending" }] })}`);
  const md2 = readFileSync(join(proj, ".opscode/tasks", cc.id, "plan.md"), "utf8");
  t.check("6. a status-only update keeps what the planner said (size, done when, risks)", /\[hard\]/.test(md2) && /same event twice/.test(md2) && /Done when: a failed webhook/.test(md2), md2);

  clear();
  const t7 = await say(cc.id, "go");
  const r7 = events(t7).find((e) => e.type === "route")?.route;
  t.check("7. 'go': the next step is the hard one: Sonnet high", r7?.role === "build" && r7.model === "claude-sonnet-5-5" && r7.effort === "high" && /\(hard\)/.test(r7.reasons.join(" ")), JSON.stringify(r7));
  const H = await import(join(ROOT, "dist/runtime/handoff.js"));
  const led = { goal: "Payments", decisions: [], user_messages: [], files_changed: [], files_read: [], commands: [], denied: [], open_errors: [], turns: [{ turn_id: "t1", engine: "claude-code", status: "complete", at: NOW, ended_at: NOW }], last_reply: "", plan: { by: "claude-code", at: NOW, steps: [{ step: "Rename label", status: "done", size: "chore" }, { step: "Add webhook retry", status: "in_progress", size: "hard", done_when: "retried 3 times", risks: ["webhook returns 500"] }, { step: "Receipt page", status: "pending", risks: ["empty cart"] }] } };
  const pack = H.buildPack(led, "c1", H.planHandoff(led, "codex", true, {}), { git: "", withMessages: false });
  t.check("8. the hand-off pack (any engine taking over) has the next step's done when and risks, and not the later steps' risks", /Add webhook retry \[hard\]/.test(pack) && /Done when: retried 3 times/.test(pack) && /webhook returns 500/.test(pack) && !/empty cart/.test(pack), pack.slice(0, 600));

  // a chat without Auto gets neither the note nor the step routing
  const plain = (await C.call("chat.create", { workspace_id: wid, engine: "claude-code" })).result.chat;
  clear();
  await say(plain.id, `Please plan how to add payments with Stripe: the checkout page, the webhooks and the refund flow. Also add tests for it.\nFAKE_DEVICE task_checkpoint ${PLAN}`);
  t.check("9. a chat without Auto: no planner note, no step-by-step routing (the old auto-continue note)", !/give every step: size/.test(prompts()[0] ?? "") && chatEvents(plain.id, "route").length === 0 && /Your plan still has 3 open steps/.test(prompts().at(-1) ?? ""), (prompts().at(-1) ?? "").slice(0, 160));
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
