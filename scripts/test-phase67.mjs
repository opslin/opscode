// Phase 2, step 1 of docs/master-plan.md: a fresh engine session when the context is big. Claude Code and Codex chats whose
// last turn ended with a context over the limit (default 100k tokens) start the NEXT message in a fresh session that gets
// Opscode's hand-off pack (goal, plan, decisions, files, the user's words). The chat on screen stays the same; the
// chat shows one line; never for a turn that stopped half way; off with 0.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p67-")));
const proj = join(base, "shop");
mkdirSync(proj, { recursive: true });
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const stateDir = join(base, "state");
const env = {
  OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"),
  OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"),
  OPSCODE_FAKE_ENGINE_LOG: logFile,
  OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(),
  OPSCODE_CLAUDE_HOME: join(base, "claude-home"),
};
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const clear = () => writeFileSync(logFile, "");

const H = await import(join(ROOT, "dist/runtime/handoff.js"));
const ledger = { goal: "build the cart", decisions: [{ text: "Money comes from the server", at: "2026-01-01T00:00:00Z", by: "claude-code" }], user_messages: [{ text: "build the cart", at: "2026-01-01T00:00:00Z" }], files_changed: [{ path: "src/cart.ts", at: "2026-01-01T00:00:00Z", engine: "claude-code" }], files_read: [], commands: [], denied: [], open_errors: [], turns: [{ turn_id: "t1", engine: "claude-code", status: "complete", at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:01:00Z" }], last_reply: "Done the first part.", plan: { steps: [{ step: "Totals", status: "pending" }], by: "claude-code", at: "2026-01-01T00:00:00Z" } };
const plan = H.planHandoff(ledger, "claude-code", true, { context: 142_000 });
t.check("planHandoff: the same engine with a reset is a full hand-off", plan?.kind === "full" && plan.to === "claude-code" && plan.reset?.context === 142_000, JSON.stringify(plan));
t.check("planHandoff: without a reset the same engine is not handed over", H.planHandoff(ledger, "claude-code", true) === null);
t.check("planHandoff: nothing to hand over when no turn ended yet", H.planHandoff({ ...ledger, turns: [] }, "claude-code", true, { context: 142_000 }) === null);
const pack = H.buildPack(ledger, "chat-1", plan, { git: "", withMessages: true });
t.check("the pack says it is a fresh session, and carries the goal, plan, decisions, files and the user's words", ["fresh session", "about 142k tokens", "build the cart", "Totals", "Money comes from the server", "src/cart.ts"].every((x) => pack.includes(x)) && !/taking over this chat's task from/.test(pack), pack.slice(0, 300));
t.check("the pack stays small (under about 6k tokens)", H.tokensOf(pack) < 6_000);

const rt = await startRuntime({ env, stateDir, keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const events = (turnId) => C.find("turn.event", (p) => p.turn_id === turnId).map((n) => n.params);
  const say = async (chatId, txt, ms = 15000) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(`submit failed: ${JSON.stringify(sr.error)}`); const id = sr.result.turn_id; await waitFor(() => events(id).find((e) => ["completed", "failed", "interrupted"].includes(e.type)), ms); return id; };
  const newChat = async (engine) => (await C.call("chat.create", { workspace_id: wid, engine })).result.chat;
  const meta = async (id) => (await C.call("chat.list", {})).result.chats.find((c) => c.id === id);
  const history = async (id) => (await C.call("turn.history", { chat_id: id })).result.messages;

  t.check("the limit is 100,000 tokens by default", (await C.call("settings.get", {})).result.settings.fresh_session_tokens === 100_000);
  let res = await C.call("settings.set", { patch: { fresh_session_tokens: 10_000 } });
  t.check("a limit below 50,000 is refused", !!res.error, JSON.stringify(res.error));
  res = await C.call("settings.set", { patch: { fresh_session_tokens: 120_000.5 } });
  t.check("a fraction is refused", !!res.error);

  // ---- Claude Code ---------------------------------------------------------------------------------------------------
  const cc = await newChat("claude-code");
  clear();
  await say(cc.id, "build the cart page FAKE_BIG_CTX");
  const afterOne = await meta(cc.id);
  t.check("the engine reports its context (160k) on the chat", (afterOne.usage?.context_tokens ?? 0) >= 150_000, JSON.stringify(afterOne.usage));
  const sess1 = afterOne.engine_session;
  clear();
  const turn2 = await say(cc.id, "now add the totals to the cart");
  const p2 = L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "";
  const argv2 = L().find((l) => l.bin === "claude" && l.argv)?.argv ?? [];
  t.check("Claude Code: the next message starts a fresh session (no --resume)", !argv2.includes("--resume"), argv2.join(" ").slice(0, 200));
  t.check("Claude Code: the first message of the fresh session carries the hand-off pack and the new message", p2.includes('<handoff kind="fresh-session"') && p2.includes("build the cart page") && p2.includes("now add the totals to the cart"), p2.slice(0, 300));
  const ho = events(turn2).find((e) => e.type === "handoff");
  t.check("a handoff event tells the screen: reason context, with the old size", ho?.handoff?.reason === "context" && ho.handoff.context >= 150_000 && ho.handoff.tokens > 0, JSON.stringify(ho?.handoff));
  const hist = await history(cc.id);
  t.check("the chat on screen is unchanged: every message is still there, and the line is kept on the reply", hist.filter((m) => m.role === "user").length === 2 && hist.at(-1).handoff?.reason === "context", JSON.stringify(hist.map((m) => `${m.role}:${m.text.slice(0, 20)}`)));
  const after2 = await meta(cc.id);
  t.check("the old context reading is gone: the fresh session reports a small context", (after2.usage?.context_tokens ?? 0) < 100_000, JSON.stringify({ ctx: after2.usage?.context_tokens, s1: sess1 }));
  clear();
  await say(cc.id, "and the totals page too");
  const p3 = L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "";
  t.check("Claude Code: the message after that continues normally (no second pack)", !p3.includes("fresh-session") && p3.includes("and the totals page too"), p3.slice(0, 200));

  // Under the limit: nothing happens.
  const small = await newChat("claude-code");
  await say(small.id, "hello there");
  clear();
  await say(small.id, "and another message");
  t.check("under the limit nothing is reset", !(L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "").includes("fresh-session"));

  // ---- Codex ---------------------------------------------------------------------------------------------------------
  const cx = await newChat("codex");
  clear();
  await say(cx.id, "build the checkout FAKE_BIG_CTX");
  const cxMeta = await meta(cx.id);
  t.check("Codex reports its context (160k) on the chat", (cxMeta.usage?.context_tokens ?? 0) >= 150_000, JSON.stringify(cxMeta.usage));
  clear();
  const cturn = await say(cx.id, "now the payment step");
  const entries = L();
  t.check("Codex: the next message starts a fresh thread (not a resume)", entries.some((l) => l.method === "thread/start") && !entries.some((l) => l.method === "thread/resume"), entries.map((l) => l.method).filter(Boolean).join(","));
  const injected = JSON.stringify(entries.find((l) => l.method === "thread/inject_items")?.params ?? {}) + (entries.find((l) => l.bin === "codex" && l.turn_input)?.turn_input.text ?? "");
  t.check("Codex: the fresh thread gets the hand-off pack with the goal", injected.includes("fresh-session") && injected.includes("build the checkout"), injected.slice(0, 300));
  t.check("Codex: the reason is shown as context", events(cturn).some((e) => e.type === "handoff" && e.handoff?.reason === "context"));
  t.check("Codex: the project brain and notes are given again in the fresh thread", (entries.find((l) => l.method === "thread/start")?.params?.developerInstructions ?? "").length > 0);

  // ---- off ----------------------------------------------------------------------------------------------------------
  await C.call("settings.set", { patch: { fresh_session_tokens: 0 } });
  const off = await newChat("claude-code");
  await say(off.id, "first FAKE_BIG_CTX");
  clear();
  await say(off.id, "second message");
  t.check("with the limit off (0) nothing is reset, however big the context", !(L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "").includes("fresh-session"));

  // ---- not after a stopped turn, not for runtime-written messages ----------------------------------------------------
  await C.call("settings.set", { patch: { fresh_session_tokens: 100_000 } });
  const st = await newChat("codex");
  await say(st.id, "work on it FAKE_BIG_CTX");
  const hang = (await C.call("turn.submit", { workspace_id: wid, chat_id: st.id, text: "hang here please" })).result.turn_id;
  await waitFor(() => events(hang).some((e) => e.type === "delta"), 6000);
  await C.call("turn.interrupt", { turn_id: hang });
  await waitFor(() => events(hang).some((e) => e.type === "interrupted"), 6000);
  clear();
  await say(st.id, "carry on");
  t.check("after a turn that was stopped, the chat is not reset (the person decides first)", !L().some((l) => l.method === "thread/start"), L().map((l) => l.method).filter(Boolean).join(","));
  // A Chief's chat and its workers have their own rule (a Conductor starts a fresh worker at 150k); no reset of the same chat.
  const ch = (await C.call("chat.create", { workspace_id: wid, engine: "claude-code" })).result.chat;
  await say(ch.id, "first FAKE_BIG_CTX");
  const chatsFile = join(stateDir, "chats.json");
  C.close();
  await rt.stop();
  const raw = JSON.parse(readFileSync(chatsFile, "utf8"));
  const list = Array.isArray(raw) ? raw : raw.chats;
  list.find((c) => c.id === ch.id).chief = { id: "chief-x", role: "build" };
  writeFileSync(chatsFile, JSON.stringify(raw, null, 2));
  const rt2 = await startRuntime({ env, stateDir, keepState: true });
  try {
    const C2 = await session(rt2);
    clear();
    const sr = await C2.call("turn.submit", { workspace_id: wid, chat_id: ch.id, text: "second message" });
    await waitFor(() => C2.find("turn.event", (p) => p.turn_id === sr.result?.turn_id && p.type === "completed").length, 15000);
    t.check("a Chief's worker chat is never reset by this (its Conductor handles big workers)", !(L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "").includes("fresh-session"));
    C2.close();
  } finally { await rt2.stop(); }
  rmSync(base, { recursive: true, force: true });
  process.exit(t.finish());
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
