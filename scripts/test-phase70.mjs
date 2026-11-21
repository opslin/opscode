// Slice C of docs/master-plan.md: the engine's plan as a live checklist for every engine (Claude's TodoWrite, Codex's plan,
// task_checkpoint), kept in the chat; the asks of the person's message checked locally against the plan ("may be missing").
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p70-")));
const proj = join(base, "shop");
mkdirSync(proj, { recursive: true });
const stateDir = join(base, "state");
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");

// ---- unit: asks ----------------------------------------------------------------------------------------------------------
const A = await import(join(ROOT, "dist/runtime/asks.js"));
const msg = "Fix the cart total so it adds the tax. Also add a loading state to the checkout page. Then update the brand colour of the login screen. And please verify the totals on screen.";
const asks = A.asksIn(msg);
t.check("a message with several asks is split into its asks", asks.length === 4 && asks[0].startsWith("Fix the cart total") && /loading state/.test(asks[1]) && /brand colour/.test(asks[2]) && /verify the totals/.test(asks[3]), JSON.stringify(asks));
t.check("small talk and short bits are not asks", A.asksIn("Okay. Thanks a lot. Yes that is fine.").length === 0 && A.asksIn("hello there").length === 0);
t.check("a spoken, run-on message is still split at 'and also' / 'then'", A.asksIn("I need the cart page to load faster and also make the login screen use the new colours then add a test for the totals please").length >= 2, JSON.stringify(A.asksIn("I need the cart page to load faster and also make the login screen use the new colours then add a test for the totals please")));
t.check("the same ask twice is one ask, and there are at most 12", A.asksIn("Fix the cart total today. Fix the cart total today.").length === 1 && A.asksIn(Array.from({ length: 30 }, (_, i) => `Please add feature number${i} to the dashboard screen now.`).join(" ")).length === 12);
const steps = [{ step: "Read the cart code" }, { step: "Fix the total calculation" }, { step: "Run the tests" }];
t.check("asks that share no words with any plan step are 'missing'; the ones the plan covers are not", JSON.stringify(A.missingAsks(asks, steps)) === JSON.stringify([asks[1], asks[2]]), JSON.stringify(A.missingAsks(asks, steps)));
t.check("with fewer than 3 asks, or a plan of one step, nothing is flagged", A.missingAsks(asks.slice(0, 2), steps).length === 0 && A.missingAsks(asks, [steps[0]]).length === 0);

// ---- end to end ---------------------------------------------------------------------------------------------------------
const env = { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const rt = await startRuntime({ env, stateDir, keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  await C.call("settings.set", { patch: { auto_continue: 0 } }); // this test looks at one reply at a time; auto-continue has its own test (phase71)
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const events = (id) => C.find("turn.event", (p) => p.turn_id === id).map((n) => n.params);
  const say = async (chatId, txt) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(JSON.stringify(sr.error)); const id = sr.result.turn_id; await waitFor(() => events(id).find((e) => ["completed", "failed", "interrupted"].includes(e.type)), 15000); return id; };
  const newChat = async (engine) => (await C.call("chat.create", { workspace_id: wid, engine })).result.chat;
  const history = async (id) => (await C.call("turn.history", { chat_id: id })).result.messages;

  // Codex's own plan.
  const cx = await newChat("codex");
  const turn = await say(cx.id, `${msg} FAKE_CODEX_PLAN`);
  const planEv = events(turn).find((e) => e.type === "plan");
  t.check("Codex: a plan event with the three steps and their status", planEv?.plan?.kind === "plan" && planEv.plan.steps.length === 3 && planEv.plan.steps.map((s) => s.status).join() === "done,in_progress,pending", JSON.stringify(planEv?.plan));
  t.check("Codex: the asks that the plan does not cover are flagged as maybe missing", JSON.stringify(planEv?.plan?.missing) === JSON.stringify([asks[1], asks[2]]), JSON.stringify(planEv?.plan?.missing));
  const msgs = await history(cx.id);
  const part = msgs.at(-1).parts.find((p) => p.kind === "plan");
  t.check("the plan stays in the chat (saved on the reply), still with its open steps", part?.steps.length === 3 && part.steps.filter((s) => s.status !== "done").length === 2, JSON.stringify(part));

  // The plan is updated in place, one card per reply.
  const t2 = await say(cx.id, "small thing FAKE_CODEX_PLAN");
  t.check("a short message with one ask flags nothing", !events(t2).find((e) => e.type === "plan")?.plan?.missing);

  // Claude Code's TodoWrite.
  const cc = await newChat("claude-code");
  const t3 = await say(cc.id, `${msg} FAKE_TODO`);
  const cp = events(t3).find((e) => e.type === "plan");
  t.check("Claude Code: its to-do list becomes the checklist", cp?.plan?.steps?.length >= 2 && cp.plan.steps.every((s) => ["pending", "in_progress", "done"].includes(s.status)), JSON.stringify(cp?.plan));
  t.check("one plan card per reply, even when the plan changes several times", (await history(cc.id)).at(-1).parts.filter((p) => p.kind === "plan").length === 1);

  // task_checkpoint (the plan saved through Opscode's tool) reaches the screen too.
  const cx2 = await newChat("codex");
  const t4 = await say(cx2.id, `Do the checkout work\nFAKE_DEVICE task_checkpoint {"plan":[{"step":"Read the checkout code","status":"done"},{"step":"Add the loading state","status":"in_progress"},{"step":"Test it on screen","status":"pending"}]}`);
  const kp = events(t4).find((e) => e.type === "plan");
  t.check("task_checkpoint: the saved plan is shown as the checklist", kp?.plan?.steps?.map((s) => s.step).join("|") === "Read the checkout code|Add the loading state|Test it on screen", JSON.stringify(kp?.plan));

  // A plan with one step is not shown. A turn without a plan has no card.
  const t5 = await say(cx2.id, `One thing\nFAKE_DEVICE task_checkpoint {"plan":[{"step":"Only step","status":"pending"}]}`);
  t.check("a plan of one step is not worth a card", !events(t5).some((e) => e.type === "plan"));
  const t6 = await say(cx2.id, "just hello");
  t.check("a reply without a plan has no card", !events(t6).some((e) => e.type === "plan") && !(await history(cx2.id)).at(-1).parts.some((p) => p.kind === "plan"));

  // The plan card is also searchable in the history, and the older consumers are not confused.
  const hist = (await history(cx.id)).at(-3);
  t.check("every turn still ends normally (the new event does not end or break a turn)", [turn, t2, t3, t4, t5, t6].every((id) => events(id).some((e) => e.type === "completed")));
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
