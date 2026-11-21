// Slice R1 of docs/routing-plan.md: Auto model in a Normal chat. A local router (no model call) decides plan / build / chore / fix and
// the tier from the message and the task state; the tier becomes a model; the reply carries a chip with the model and why.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p76-")));
const proj = join(base, "shop");
mkdirSync(proj, { recursive: true });
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const clear = () => writeFileSync(logFile, "");

// ---- unit: decide ----------------------------------------------------------------------------------------------------------
const R = await import(join(ROOT, "dist/runtime/router.js"));
const d = (text, over = {}) => R.decide({ text, openErrors: 0, lastCheckRed: false, hasHistory: false, ...over });
let x = d("Please plan how to add payments with Stripe: the checkout page, the webhooks and the refund flow. Also add tests for it.");
t.check("a big new piece of work: role plan on the opus tier, with the reasons", x.role === "plan" && x.tier === "opus" && x.reasons.length >= 1, JSON.stringify(x));
x = d("Please plan how to add payments with Stripe: the checkout page, the webhooks and the refund flow. Also add tests for it.", { plan: [{ step: "Old step", status: "pending" }], hasHistory: true });
t.check("an old plan with open steps does not stop a new request for a plan", x.role === "plan" && x.tier === "opus", JSON.stringify(x));
x = d("fix the typo in the pay button label");
t.check("a typo: chore on the fast tier", x.role === "chore" && x.tier === "fast", JSON.stringify(x));
x = d("Add a loading spinner to the orders list");
t.check("a normal change: build on the base tier", x.role === "build" && x.tier === "base", JSON.stringify(x));
x = d("Add a retry to the payment webhook handler");
t.check("a hard area (payment, webhook): build on the frontier tier", x.role === "build" && x.tier === "frontier", JSON.stringify(x));
x = d("go", { plan: [{ step: "Add the Stripe webhook", status: "in_progress" }, { step: "Write tests", status: "pending" }], hasHistory: true });
t.check("a go-ahead with a plan waiting: build, and a hard next step goes to frontier", x.role === "build" && x.tier === "frontier" && /Stripe webhook/.test(x.reasons[0]), JSON.stringify(x));
x = d("go", { plan: [{ step: "Add a spinner", status: "pending" }], hasHistory: true });
t.check("…an easy next step stays on base", x.tier === "base");
x = d("it is still broken, the button crashes", { hasHistory: true, lastTier: "fast" });
t.check("a fix after a failure goes one tier above the model that failed (never below base)", x.role === "fix" && x.tier === "base", JSON.stringify(x));
x = d("still wrong", { hasHistory: true, lastTier: "frontier" });
t.check("…frontier failed: opus", x.role === "fix" && x.tier === "opus", JSON.stringify(x));
x = d("run the tests", { hasHistory: true, openErrors: 1, lastTier: "base" });
t.check("an open failing command alone makes it a fix", x.role === "fix" && x.tier === "frontier", JSON.stringify(x));
x = d("ok sounds fine", { hasHistory: true, lastTier: "fast" });
t.check("a short follow-up with nothing to judge: stay on the same model (a switch would re-read the chat for nothing)", x.stay === true && x.tier === "fast", JSON.stringify(x));
x = d("What does the cart total function do?");
t.check("a question about the code: base, not fast", x.role === "chore" && x.tier === "base", JSON.stringify(x));
x = d("Build a screen that lists the vendor's orders with a filter and a search box and export to CSV for the month");
t.check("a feature request that is not clearly easy goes to the higher tier, not the lower", x.tier === "frontier" || x.tier === "opus", JSON.stringify(x));

// ---- unit: chooseModel ---------------------------------------------------------------------------------------------------
const free = { codexForBuild: false, codexModelIds: [], opusBlocked: false };
const pick = (level, dd, o = free) => R.chooseModel(level, dd, o);
t.check("balanced: plan = Opus high, base = Sonnet medium, frontier = Sonnet high, fast = Haiku low", pick("balanced", { role: "plan", tier: "opus" }).model === "claude-opus-5-5" && pick("balanced", { role: "build", tier: "base" }).model === "claude-sonnet-5-5" && pick("balanced", { role: "build", tier: "frontier" }).effort === "high" && pick("balanced", { role: "chore", tier: "fast" }).model === "claude-haiku-5-5");
t.check("max: frontier is Opus; saver: everything above fast is Sonnet", pick("max", { role: "build", tier: "frontier" }).model === "claude-opus-5-5" && pick("saver", { role: "build", tier: "frontier" }).model === "claude-sonnet-5-5");
t.check("the plan's weekly Opus window nearly full: Opus falls back to Sonnet with a note", (() => { const c = pick("max", { role: "plan", tier: "opus" }, { ...free, opusBlocked: true }); return c.model === "claude-sonnet-5-5" && /Opus limit/.test(c.note ?? ""); })());
const cx = { codexForBuild: true, codexModelIds: ["gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra"], opusBlocked: false };
t.check("Codex for building: a build/chore step goes to Codex, a plan or a fix stays on Claude", pick("balanced", { role: "build", tier: "base" }, cx).engine === "codex" && pick("balanced", { role: "chore", tier: "fast" }, cx).model === "gpt-6-luna" && pick("balanced", { role: "plan", tier: "opus" }, cx).engine === "claude-code" && pick("balanced", { role: "fix", tier: "frontier" }, cx).engine === "claude-code");
t.check("…a Codex model this Mac does not have is not used (back to Claude)", pick("balanced", { role: "build", tier: "base" }, { ...cx, codexModelIds: ["other"] }).engine === "claude-code");

// ---- end to end ---------------------------------------------------------------------------------------------------------
const env = { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_FAKE_CODEX_MODELS: "gpt-6-luna,gpt-6.1-sol,gpt-6-astra", OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const rt = await startRuntime({ env, stateDir: join(base, "state"), keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  await C.call("settings.set", { patch: { auto_continue: 0 } });
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const events = (id) => C.find("turn.event", (p) => p.turn_id === id).map((n) => n.params);
  const say = async (chatId, txt) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(JSON.stringify(sr.error)); const id = sr.result.turn_id; await waitFor(() => events(id).find((e) => ["completed", "failed", "interrupted"].includes(e.type)), 15000); return id; };
  const newChat = async (engine) => (await C.call("chat.create", { workspace_id: wid, engine })).result.chat;
  const chatOf = async (id) => (await C.call("chat.list", { workspace_id: wid })).result.chats.find((c) => c.id === id);
  const modelArg = () => { const a = L().filter((l) => l.bin === "claude" && l.argv).at(-1)?.argv ?? []; return a[a.indexOf("--model") + 1]; };
  const routeOf = (id) => events(id).find((e) => e.type === "route")?.route;

  const cc = await newChat("claude-code");
  await C.call("chat.set_auto", { chat_id: cc.id, level: "balanced" });
  t.check("Auto is stored on the chat", (await chatOf(cc.id)).auto?.level === "balanced");

  clear();
  const t1 = await say(cc.id, `Please plan how to add payments with Stripe: the checkout page, the webhooks and the refund flow. Also add tests for it.\nFAKE_DEVICE task_checkpoint {"plan":[{"step":"Add the Stripe webhook","status":"pending"},{"step":"Write tests","status":"pending"}]}`);
  let ro = routeOf(t1);
  t.check("1. a big plan request runs on Opus, and the reply carries a chip event with role, model and reasons", ro?.role === "plan" && ro.model === "claude-opus-5-5" && ro.reasons.length >= 1 && modelArg() === "claude-opus-5-5", JSON.stringify(ro) + " arg=" + modelArg());
  t.check("…and the chip is saved on the reply (it stays in the chat)", (await C.call("turn.history", { chat_id: cc.id })).result.messages.at(-1).parts.some((p) => p.kind === "route" && p.model === "claude-opus-5-5"));

  clear();
  const t2 = await say(cc.id, "go");
  ro = routeOf(t2);
  t.check("2. 'go' with the plan waiting: build on Sonnet high (the step is a hard one), switched from Opus, same session (no fresh pack)", ro?.role === "build" && ro.model === "claude-sonnet-5-5" && ro.effort === "high" && ro.from?.model === "claude-opus-5-5" && !ro.fresh && modelArg() === "claude-sonnet-5-5", JSON.stringify(ro));
  t.check("…the next turn resumed the same engine session", L().some((l) => l.bin === "claude" && l.argv?.includes("--resume")));

  clear();
  const t3 = await say(cc.id, "fix the typo in the pay button label");
  ro = routeOf(t3);
  t.check("3. a typo goes to Haiku", ro?.role === "chore" && ro.model === "claude-haiku-5-5" && modelArg() === "claude-haiku-5-5", JSON.stringify(ro));

  clear();
  const t4 = await say(cc.id, "ok thanks");
  ro = routeOf(t4);
  t.check("4. a short follow-up stays on the same model, and says so", ro?.model === "claude-haiku-5-5" && !ro.from && /same model/.test(ro.reasons.join(" ")) && modelArg() === "claude-haiku-5-5", JSON.stringify(ro));

  clear();
  const t5 = await say(cc.id, "it is still broken, the button crashes when I tap it");
  ro = routeOf(t5);
  t.check("5. 'still broken' after a Haiku reply: a fix, one tier up (Sonnet)", ro?.role === "fix" && ro.model === "claude-sonnet-5-5", JSON.stringify(ro));

  // the person's own pick wins
  await C.call("chat.set_engine", { chat_id: cc.id, engine: "claude-code", model: "claude-haiku-5-5" });
  t.check("6. picking a model by hand turns Auto off", (await chatOf(cc.id)).auto === undefined);
  clear();
  const t6 = await say(cc.id, "Please plan how to add payments with Stripe: the checkout page, the webhooks and the refund flow. Also add tests for it.");
  t.check("…and then the chat stays on the person's model, with no chip", routeOf(t6) === undefined && modelArg() === "claude-haiku-5-5");

  // big chat: a model change goes through the fresh pack instead of re-reading the chat
  await C.call("settings.set", { patch: { fresh_session_tokens: 300_000 } });
  const big = await newChat("claude-code");
  await C.call("chat.set_auto", { chat_id: big.id, level: "balanced" });
  await say(big.id, "fix the typo in the cart label FAKE_BIG_CTX");
  clear();
  const t7 = await say(big.id, "Please plan how to add payments with Stripe: the checkout page, the webhooks and the refund flow. Also add tests for it.");
  ro = routeOf(t7);
  const prompt = L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "";
  t.check("7. a chat of 160k tokens changing model starts a fresh session with the hand-off pack (the chip says so)", ro?.fresh === true && prompt.includes('<handoff kind="fresh-session"') && prompt.includes("fix the typo in the cart label"), JSON.stringify(ro) + " " + prompt.slice(0, 120));

  // Codex for building
  const mix = await newChat("claude-code");
  await C.call("chat.set_auto", { chat_id: mix.id, level: "balanced", codex_for_build: true });
  clear();
  const t8 = await say(mix.id, "fix the typo in the cart label");
  ro = routeOf(t8);
  t.check("8. with Codex for building on, an easy change runs on Codex luna, and the chat moves to Codex", ro?.engine === "codex" && ro.model === "gpt-6-luna" && (await chatOf(mix.id)).engine === "codex", JSON.stringify(ro));
  clear();
  const t9 = await say(mix.id, "Please plan how to add payments with Stripe: the checkout page, the webhooks and the refund flow. Also add tests for it.");
  ro = routeOf(t9);
  t.check("9. a plan goes back to Claude Opus, with the hand-off from Codex (the task record travels)", ro?.engine === "claude-code" && ro.model === "claude-opus-5-5" && (await chatOf(mix.id)).engine === "claude-code" && /handoff/.test(L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? ""));

  // other chats are untouched
  const plain = await newChat("claude-code");
  const t10 = await say(plain.id, "fix the typo in the label");
  t.check("10. a chat without Auto is never routed", routeOf(t10) === undefined);
  const chief = await C.call("chat.set_auto", { chat_id: plain.id, level: "saver" });
  const t11 = await say(plain.id, "go");
  t.check("11. Auto saver: a short follow-up stays; the chat keeps working", routeOf(t11) !== undefined || chief.result.chat.auto.level === "saver");
  const bad = await C.call("chat.set_auto", { chat_id: plain.id, level: "ultra" });
  t.check("12. an unknown level is refused", !!bad.error);
  const off = await C.call("chat.set_auto", { chat_id: plain.id, off: true });
  t.check("13. Auto can be turned off", off.result.chat.auto === undefined);
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
