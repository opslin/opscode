// A fresh session without losing anything (docs/master-plan.md): history_search finds any exact detail of the old chat;
// the pack of a fresh session carries every message of the person word for word, the last exchanges, the files read, the
// engine's own handover note; the engine is asked for that note once the context is close to the limit.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p69-")));
const proj = join(base, "shop");
mkdirSync(proj, { recursive: true });
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const stateDir = join(base, "state");
const env = { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const clear = () => writeFileSync(logFile, "");

// ---- unit: history_search -----------------------------------------------------------------------------------------------
const Hs = await import(join(ROOT, "dist/runtime/history.js"));
const H = await import(join(ROOT, "dist/runtime/handoff.js"));
const msgs = [
  { role: "user", text: "Build the cart. The brand colour must be #12AB34, the name is Dealkr.", turn_id: "t1", status: "complete" },
  { role: "assistant", text: "Done.", turn_id: "t1", status: "complete", parts: [{ kind: "text", text: "Starting." }, { kind: "tool", call_id: "c1", tool: "Bash", summary: "Run npm test", detail: "npm test", status: "error", output: "FAIL cart.test.ts\nError: ENOENT: no such file or directory, open '/data/prices.json'\n  at load (cart.ts:41)" }, { kind: "text", text: "The test fails because prices.json is missing; I will create it." }] },
  { role: "user", text: "Okay. Also never use localhost, only the real API.", turn_id: "t2", status: "complete" },
  { role: "assistant", text: "Understood.", turn_id: "t2", status: "complete" },
  { role: "user", text: "now the payment page", turn_id: "t3", status: "streaming" },
  { role: "assistant", text: "", turn_id: "t3", status: "streaming" },
];
const items = Hs.historyItems(msgs);
let r = Hs.searchHistory(Hs.historyItems(msgs.slice(0, -2)), "ENOENT prices.json");
t.check("an exact error inside a tool output is found, with its message number", /message 2, tool Bash/.test(r) && r.includes("open '/data/prices.json'") && r.includes("cart.ts:41"), r);
r = Hs.searchHistory(Hs.historyItems(msgs.slice(0, -2)), "brand colour");
t.check("what the person said early is found word for word", r.includes("#12AB34") && /message 1, the user/.test(r), r);
t.check("the exact phrase ranks first", Hs.searchHistory(Hs.historyItems(msgs.slice(0, -2)), "never use localhost").startsWith("[message 3, the user]"));
t.check("no match says so (and never invents)", /Nothing in this chat's history matches/.test(Hs.searchHistory(Hs.historyItems(msgs.slice(0, -2)), "kubernetes helm chart")));
t.check("one message can be read in full by its number", Hs.readHistoryMessage(Hs.historyItems(msgs.slice(0, -2)), 2).includes("The test fails because prices.json is missing") && /There is no message 9/.test(Hs.readHistoryMessage(items, 9)));

// ---- unit: the pack of a fresh session ----------------------------------------------------------------------------------
const ledger = { goal: "Build the cart", decisions: [{ text: "Money comes from the server", at: "2026-01-01T00:00:00Z", by: "claude-code" }], user_messages: [{ text: "Build the cart.", at: "2026-01-01T00:00:00Z" }], files_changed: [{ path: "src/cart.ts", at: "2026-01-01T00:00:00Z", engine: "claude-code" }], files_read: [{ path: "src/prices.ts", at: "2026-01-01T00:00:00Z", engine: "claude-code" }, { path: "docs/PLAN.md", at: "2026-01-01T00:00:00Z", engine: "claude-code" }], commands: [], denied: [], open_errors: [], turns: [{ turn_id: "t1", engine: "claude-code", status: "complete", at: "2026-01-01T00:00:00Z", ended_at: "2026-01-01T00:01:00Z" }], last_reply: "Done.", notes: { text: "(wrong place)", at: "2026-01-01T00:00:00Z", by: "x" } };
const plan = H.planHandoff(ledger, "claude-code", true, { context: 142_000 });
const users = ["Build the cart. The brand colour must be #12AB34, the name is Dealkr.", "Okay. Also never use localhost, only the real API."];
const pack = H.buildPack(ledger, "chat-1", plan, { git: "", withMessages: true, reset: { users, exchanges: [{ user: users[1], reply: "Understood." }], handover: "HANDOVER: colour #12AB34; open error ENOENT prices.json; next: payment page" } });
t.check("the pack carries every message of the person word for word, in order", pack.indexOf("#12AB34, the name is Dealkr") > 0 && pack.indexOf("never use localhost") > pack.indexOf("#12AB34, the name is Dealkr"), pack.slice(0, 200));
t.check("the pack carries the engine's own handover note, the last exchange, the files read and the pointer to history_search", ["HANDOVER: colour #12AB34", "Your own handover note", "You replied: Understood.", "src/prices.ts", "history_search finds any exact detail"].every((x) => pack.includes(x)));
t.check("the handover note is not repeated as a plain 'Notes:' line", !pack.includes("Notes: HANDOVER"));
const bigUsers = Array.from({ length: 40 }, (_, i) => `message number ${i} ${"x".repeat(2_000)}`);
const pack2 = H.buildPack(ledger, "chat-1", plan, { git: "", withMessages: true, reset: { users: bigUsers, exchanges: [] } });
t.check("when the messages do not all fit, the oldest are listed by first line and the newest stay in full", /only by their first line; read them with history_search/.test(pack2) && pack2.includes("message number 39 xxx") && /- message number 0 /.test(pack2), pack2.slice(300, 700));
t.check("the pack of a fresh session stays under about 16k tokens", H.tokensOf(pack2) <= 16_100, String(H.tokensOf(pack2)));

// ---- end to end ---------------------------------------------------------------------------------------------------------
const rt = await startRuntime({ env, stateDir, keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  await C.call("settings.set", { patch: { auto_continue: 0 } }); // this test checks other things: no extra turns in between (auto-continue has its own test, phase71)
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const say = async (chatId, txt) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(JSON.stringify(sr.error)); const id = sr.result.turn_id; await waitFor(() => C.find("turn.event", (p) => p.turn_id === id && ["completed", "failed", "interrupted"].includes(p.type)).length, 15000); };
  const newChat = async (engine) => (await C.call("chat.create", { workspace_id: wid, engine })).result.chat;
  const prompt = () => L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "";

  const cc = await newChat("claude-code");
  await say(cc.id, "Set the brand colour to #12AB34 and keep the name Dealkr. FAKE_MID_CTX");
  clear();
  await say(cc.id, `Add the totals. Never use localhost, only the real API. FAKE_BIG_CTX\nFAKE_DEVICE task_checkpoint {"notes":"HANDOVER: brand colour #12AB34, name Dealkr; real API only; next: payment page"}`);
  t.check("close to the limit (90k of 100k) the engine is asked, in its message, to save a handover with task_checkpoint", /save a handover with task_checkpoint/.test(prompt()) && prompt().includes("Add the totals."), prompt().slice(0, 300));
  clear();
  await say(cc.id, "Now the payment page.\nFAKE_DEVICE history_search {\"query\":\"brand colour\"}");
  const p3 = prompt();
  t.check("over the limit: the fresh session gets the engine's handover note", p3.includes('<handoff kind="fresh-session"') && p3.includes("HANDOVER: brand colour #12AB34"), p3.slice(0, 300));
  t.check("and every message of the person word for word, from the first one", p3.includes("Set the brand colour to #12AB34 and keep the name Dealkr.") && p3.includes("Never use localhost, only the real API."));
  t.check("and the last exchanges", p3.includes("The last exchanges, word for word") && p3.includes("You replied:"));
  const hs = L().find((l) => l.bin === "claude" && l.device_tool === "history_search");
  t.check("after the reset the engine can search the old chat: history_search finds the first message word for word", hs?.is_error === false && hs.result.includes("#12AB34") && /message 1, the user/.test(hs.result), JSON.stringify(hs));
  const nothing = await (async () => { clear(); await say(cc.id, "check\nFAKE_DEVICE history_search {\"query\":\"kubernetes helm\"}"); return L().find((l) => l.bin === "claude" && l.device_tool === "history_search"); })();
  t.check("a search with no match says nothing matches", /Nothing in this chat's history matches/.test(nothing?.result ?? ""), JSON.stringify(nothing));
  const rd = await (async () => { clear(); await say(cc.id, "read\nFAKE_DEVICE history_search {\"message\":1}"); return L().find((l) => l.bin === "claude" && l.device_tool === "history_search"); })();
  t.check("a message can be read in full by its number", rd?.result.includes("Set the brand colour to #12AB34") === true, JSON.stringify(rd));
  t.check("the chat on screen still has every message", ((await C.call("turn.history", { chat_id: cc.id })).result.messages).filter((m) => m.role === "user").length >= 5);

  // Not asked when far from the limit, nor when the fresh session is off.
  const small = await newChat("claude-code");
  await say(small.id, "hello");
  clear();
  await say(small.id, "another message");
  t.check("far from the limit nobody is asked for a handover", !/save a handover/.test(prompt()));
  await C.call("settings.set", { patch: { fresh_session_tokens: 0 } });
  const off = await newChat("claude-code");
  await say(off.id, "first FAKE_MID_CTX");
  clear();
  await say(off.id, "second");
  t.check("with the fresh session off nobody is asked either", !/save a handover/.test(prompt()));
  await C.call("settings.set", { patch: { fresh_session_tokens: 100_000 } });

  // Codex: the same through the Codex path.
  const cx = await newChat("codex");
  await say(cx.id, "Set the brand colour to #12AB34 and keep the name Dealkr. FAKE_BIG_CTX");
  clear();
  await say(cx.id, `Now the payment page.\nFAKE_DEVICE history_search {"query":"brand colour"}`);
  const injected = JSON.stringify(L().find((l) => l.method === "thread/inject_items")?.params ?? {}) + (L().find((l) => l.bin === "codex" && l.turn_input)?.turn_input.text ?? "");
  t.check("Codex: the fresh thread gets every message of the person word for word and the pointer to history_search", injected.includes("fresh-session") && injected.includes("#12AB34") && injected.includes("history_search"), injected.slice(0, 300));
  const chs = L().find((l) => l.bin === "codex" && l.device_tool === "history_search");
  t.check("Codex: history_search finds the first message", chs?.is_error === false && chs.result.includes("#12AB34"), JSON.stringify(chs));
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
