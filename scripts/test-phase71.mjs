// Slice D of docs/master-plan.md: finish the whole job. A reply that ends with plan steps still open is continued by Opscode
// (one short note, as a message), at most `auto_continue` times per message of the person, only while the done steps keep
// going up, never when the engine asked something, never for Chiefs/workers/automations/voice.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p71-")));
const proj = join(base, "shop");
mkdirSync(proj, { recursive: true });
const stateDir = join(base, "state");
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const env = { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

const SN = await import(join(ROOT, "dist/runtime/engines/skillsNote.js"));
const note = SN.skillsNote([{ name: "plan-the-work", description: "x", path: "/p" }]);
t.check("the models are told: finish the whole task in one go; stop only for a real blocker or a decision, then ask with ask_user", /Finish the whole task in one go\. Stop only for a real blocker or a decision you cannot make yourself, and then ask with ask_user\./.test(note), note.slice(-220));

const rt = await startRuntime({ env, stateDir, keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const turnsOf = (chatId) => C.find("turn.event", (p) => p.chat_id === chatId && p.type === "started").length;
  const doneOf = (chatId) => C.find("turn.event", (p) => p.chat_id === chatId && ["completed", "failed", "interrupted"].includes(p.type)).length;
  const newChat = async (engine) => (await C.call("chat.create", { workspace_id: wid, engine })).result.chat;
  const send = async (chatId, txt) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(JSON.stringify(sr.error)); return sr.result.turn_id; };
  /** Waits until the chat has been quiet (no new turn) for a moment, then returns the turns it had. */
  const settle = async (chatId, ms = 15000) => { let last = -1; for (const end = Date.now() + ms; Date.now() < end; await sleep(450)) { const n = turnsOf(chatId); if (n === last && doneOf(chatId) >= n) return n; last = n; } return turnsOf(chatId); };
  const history = async (id) => (await C.call("turn.history", { chat_id: id })).result.messages;
  const notes = async (id) => (await history(id)).filter((m) => m.role === "user" && m.event);

  t.check("the default is 2 continues per message; 4 is refused; 0 is allowed", (await C.call("settings.get", {})).result.settings.auto_continue === 2 && !!(await C.call("settings.set", { patch: { auto_continue: 4 } })).error && !(await C.call("settings.set", { patch: { auto_continue: 0 } })).error);
  await C.call("settings.set", { patch: { auto_continue: 2 } });

  // A plan with 4 of 5 steps open: continued twice (progress each time), then it stops at the limit.
  const cx = await newChat("codex");
  await send(cx.id, "build the whole cart FAKE_PLAN5=4");
  const n1 = await settle(cx.id);
  const ev1 = await notes(cx.id);
  t.check("a reply that ends with open steps is continued, twice (the limit), each time by one short note in the chat", n1 === 3 && ev1.length === 2 && /Your plan still has 4 open steps/.test(ev1[0].text) && /Your plan still has 3 open steps/.test(ev1[1].text), `${n1} turns; ${JSON.stringify(ev1.map((m) => m.text.slice(0, 50)))}`);
  t.check("the note names the open steps and says to ask if blocked", /"Step 2"/.test(ev1[0].text) && /ask with ask_user, or say exactly what blocks you/.test(ev1[0].text) && /Continue with them now and finish all of them/.test(ev1[0].text));
  const lastPlan = (await history(cx.id)).at(-1).parts.find((p) => p.kind === "plan");
  t.check("the plan made progress with every continue (1 -> 2 -> 3 of 5 done) and then it stopped at the limit", lastPlan?.steps.filter((s) => s.status === "done").length === 3);
  await sleep(1500);
  t.check("it does not go on after the limit", turnsOf(cx.id) === 3);

  // The person's next message starts the count again.
  await send(cx.id, "now the payment part FAKE_PLAN5=4");
  const n2 = await settle(cx.id);
  t.check("a new message of the person starts the count again (2 more continues)", n2 === 6, String(n2));

  // A plan that is all done: nothing to continue.
  const done = await newChat("codex");
  await send(done.id, "small FAKE_PLAN5=0");
  t.check("a plan with every step done is not continued", (await settle(done.id)) === 1);

  // The engine asked something (the reply ends with a question mark): not our place to push.
  const ask = await newChat("codex");
  await send(ask.id, "FAKE_PLAN5=3 which colour do you want?");
  t.check("a reply that ends with a question is not continued", (await settle(ask.id)) === 1);

  // No plan, or a plan of one step: nothing.
  const none = await newChat("codex");
  await send(none.id, "just say hello");
  t.check("a chat without a plan is not continued", (await settle(none.id)) === 1);

  // Off.
  await C.call("settings.set", { patch: { auto_continue: 0 } });
  const off = await newChat("codex");
  await send(off.id, "build it FAKE_PLAN5=4");
  t.check("with 'Carry on' off nothing is continued", (await settle(off.id)) === 1);
  await C.call("settings.set", { patch: { auto_continue: 3 } });

  // No progress: the same plan again and again stops after the first continue. (Claude's fake plan never advances.)
  const cc = await newChat("claude-code");
  await send(cc.id, "plan it FAKE_TODO");
  const nc = await settle(cc.id, 20000);
  t.check("Claude Code: a plan that does not advance is continued once, then stops (no progress since the last continue)", nc === 2, String(nc));

  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
