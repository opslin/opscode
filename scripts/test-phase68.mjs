// Phase 2, step 2 of docs/master-plan.md: limits Opscode sets on Codex itself (no prompt): the most one tool output may add
// (tool_output_token_limit) and the context size where Codex compacts itself in the middle of a long message
// (model_auto_compact_token_limit, 1.5 x the fresh-session limit, at least 100k).
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p68-")));
const proj = join(base, "shop");
mkdirSync(proj, { recursive: true });
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const stateDir = join(base, "state");
const env = { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const clear = () => writeFileSync(logFile, "");

const rt = await startRuntime({ env, stateDir, keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const say = async (chatId, txt) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(JSON.stringify(sr.error)); const id = sr.result.turn_id; await waitFor(() => C.find("turn.event", (p) => p.turn_id === id && ["completed", "failed", "interrupted"].includes(p.type)).length, 15000); };
  const startCfg = () => L().find((l) => l.method === "thread/start")?.params?.config ?? {};
  const newCodex = async () => (await C.call("chat.create", { workspace_id: wid, engine: "codex" })).result.chat;

  const s = (await C.call("settings.get", {})).result.settings;
  t.check("defaults: tool output cap 8,000 tokens, fresh session 100,000", s.tool_output_tokens === 8_000 && s.fresh_session_tokens === 100_000);
  t.check("a cap below 2,000 or above 40,000 is refused, a fraction too", !!(await C.call("settings.set", { patch: { tool_output_tokens: 500 } })).error && !!(await C.call("settings.set", { patch: { tool_output_tokens: 90_000 } })).error && !!(await C.call("settings.set", { patch: { tool_output_tokens: 8000.5 } })).error);

  let cx = await newCodex();
  clear();
  await say(cx.id, "hello");
  let cfg = startCfg();
  t.check("Codex starts with the output cap (8,000) and the compact backstop (150,000 = 1.5 x 100k)", cfg.tool_output_token_limit === 8_000 && cfg.model_auto_compact_token_limit === 150_000, JSON.stringify(Object.keys(cfg)) + JSON.stringify({ a: cfg.tool_output_token_limit, b: cfg.model_auto_compact_token_limit }));
  t.check("the Opscode tools are still there beside them", !!cfg["mcp_servers.opscode_devices"]);
  clear();
  await say(cx.id, "again");
  t.check("a resumed thread gets the same limits", (L().find((l) => l.method === "thread/resume")?.params?.config ?? {}).tool_output_token_limit === 8_000);

  await C.call("settings.set", { patch: { tool_output_tokens: 4_000, fresh_session_tokens: 60_000 } });
  cx = await newCodex(); clear();
  await say(cx.id, "hello");
  cfg = startCfg();
  t.check("a lower cap and limit are used (4,000; the backstop never goes under 100,000)", cfg.tool_output_token_limit === 4_000 && cfg.model_auto_compact_token_limit === 100_000, JSON.stringify({ a: cfg.tool_output_token_limit, b: cfg.model_auto_compact_token_limit }));

  await C.call("settings.set", { patch: { tool_output_tokens: 0 } });
  cx = await newCodex(); clear();
  await say(cx.id, "hello");
  cfg = startCfg();
  t.check("cap 0 = Codex's own default: the key is left out", !("tool_output_token_limit" in cfg) && cfg.model_auto_compact_token_limit === 100_000);

  await C.call("settings.set", { patch: { fresh_session_tokens: 0 } });
  cx = await newCodex(); clear();
  await say(cx.id, "hello");
  cfg = startCfg();
  t.check("fresh session off and cap 0: Codex gets no limits from Opscode, only its tools", !("tool_output_token_limit" in cfg) && !("model_auto_compact_token_limit" in cfg) && !!cfg["mcp_servers.opscode_devices"]);

  await C.call("settings.set", { patch: { tool_output_tokens: 8_000, fresh_session_tokens: 250_000 } });
  cx = await newCodex(); clear();
  await say(cx.id, "hello");
  cfg = startCfg();
  t.check("a bigger fresh-session limit gives a bigger backstop (250k -> 375k)", cfg.model_auto_compact_token_limit === 375_000, String(cfg.model_auto_compact_token_limit));

  const cc = (await C.call("chat.create", { workspace_id: wid, engine: "claude-code" })).result.chat;
  clear();
  await say(cc.id, "hello claude");
  t.check("Claude Code is not touched by these Codex limits", !JSON.stringify(L().find((l) => l.bin === "claude" && l.argv)?.argv ?? []).includes("tool_output"));
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
