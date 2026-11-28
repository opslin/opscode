// Review regressions: memory-off must hide cached notes and old reminders;
// Codex commands and fresh-session history must survive appended reminders.
// Bundle sources, use fake stdio and an in-process API response (no sockets or models).
import { build } from "esbuild";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, sleep } from "./lib/harness.mjs";

const root = process.cwd(), t = reporter();
const out = realpathSync(mkdtempSync(join(tmpdir(), "turn-reminders-")));
await build({ entryPoints: Object.fromEntries(["turns", "chats", "ledger", "engines/codex", "agent/agent"].map((n) => [n.replaceAll("/", "-"), join(root, `src/runtime/${n}.ts`)])), banner: { js: `import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(join(root, "package.json"))});` }, bundle: true, splitting: true, platform: "node", format: "esm", outdir: out, logLevel: "silent", external: ["ws", "electron", "node-pty", "sherpa-onnx-node"], outExtension: { ".js": ".mjs" } });
const mod = (n) => import(join(out, `${n}.mjs`));
const { TurnManager } = await mod("turns");
const { ChatStore } = await mod("chats");
const { LedgerStore } = await mod("ledger");
const { CodexEngine } = await mod("engines-codex");
const { AgentEngine } = await mod("agent-agent");
const state = join(out, "state"), project = join(out, "project");
mkdirSync(project);
const chats = new ChatStore(state), ledger = new LedgerStore(state);
const ws = { id: "w", name: "Shop", path: project };
let enabled = true, selected = 0;
const requests = [], oldFetch = globalThis.fetch;
globalThis.fetch = async (_url, init) => {
  requests.push(JSON.parse(init.body));
  return new Response('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Checked."}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n', { headers: { "content-type": "text/event-stream" } });
};
const api = new AgentEngine(() => ({ kind: "anthropic", base_url: "https://fake.invalid", api_key: "fake", model: "fake" }));
const capture = { id: "api", run: (input, say, host) => api.run(input, say, host) };
const codex = new CodexEngine({ codexPath: () => join(root, "scripts/lib/fake-codex.mjs") });
const log = join(out, "codex.jsonl");
const oldLog = process.env.OPSCODE_FAKE_ENGINE_LOG;
process.env.OPSCODE_FAKE_ENGINE_LOG = log;
const events = [];
const tm = new TurnManager({ chats, ledger, workspace: () => ws, rootOf: () => project, engine: (c) => c.engine === "codex" ? codex : capture, defaultMode: () => "auto_edits", autoContinue: () => 0, secondReview: () => "off", doneCheckOn: () => false, freshSessionTokens: () => 100_000,
  memory: { enabled: () => enabled, stable: () => enabled ? "- Keep the pnpm rule." : "", prompt: () => enabled ? "- Keep the pnpm rule.\n- Recall the Docker fact." : "", saveDraft() {} },
  lessonsOn: () => enabled, lessons: { learn() {}, select() { selected++; return { ids: ["lesson"], text: "<system-reminder>\nFlutter uses fvm.\n</system-reminder>" }; }, used() {}, outcome() {} },
  broadcast(n) { if (n.method === "turn.event") { events.push(n.params); if (n.params.type === "approval_request") tm.approve(n.params.turn_id, n.params.call_id, false, "current"); } }, log() {} });
const run = async (chat, text) => { const sub = tm.submit("w", chat.id, text); await tm.whenDone(sub.turn_id); await sleep(30); return sub.turn_id; };
try {
  const chat = chats.create("w", "auto_edits", { engine: "api" });
  await run(chat, "hello");
  t.check("enabled: fixed note reaches the API system", requests[0].system.includes("pnpm"));
  t.check("enabled: recalled fact and lesson reach the message", JSON.stringify(requests[0].messages).includes("Docker fact") && JSON.stringify(requests[0].messages).includes("Flutter uses fvm"));
  enabled = false;
  const before = selected;
  await run(chat, "remember something");
  const off = requests.at(-1);
  t.check("disabled: cached notes do not reach the API system", !off.system.includes("pnpm"));
  const messages = JSON.stringify(off.messages);
  t.check("disabled: old note and lesson reminders do not reach API messages", !/Docker fact|Flutter uses fvm/.test(messages));
  t.check("disabled: no lessons are selected", selected === before);
  t.check("disabled: the person's history stays word for word", off.messages[0].content[0].text === "hello");
  enabled = true;
  await run(chat, "again");
  t.check("enabled again: the system notes and prior reminders return", requests.at(-1).system.includes("pnpm") && JSON.stringify(requests.at(-1).messages).includes("Docker fact"));

  const cx = chats.create("w", "auto_edits", { engine: "codex" });
  const id = await run(cx, "FAKE_CMD=«git checkout -b codex/idea»");
  const card = events.find((e) => e.turn_id === id && e.type === "approval_request");
  t.check("Codex command with reminders still gets the branch card", card?.branch?.names?.[0] === "codex/idea");
  const logs = () => readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  t.check("an immediate observer can decline the branch request", logs().some((l) => l.cmd === "git checkout -b codex/idea" && l.decision === "decline"));
  // More than recentMessages keeps: a fresh session must retain the first ask too.
  const earlier = ["First ask: preserve the exact label रंग #12AB34."];
  for (let n = 0; n < 12; n++) earlier.push(`Person's request ${n}: keep this wording.`);
  for (const text of earlier) await run(cx, text);
  await run(cx, "Brand colour #12AB34. FAKE_BIG_CTX");
  t.check("Codex context marker survives appended lessons", chats.get(cx.id).usage?.context_tokens === 160000);
  await run(cx, "Now the payment page.");
  const injected = logs().filter((l) => l.method === "thread/inject_items").at(-1)?.params;
  t.check("fresh Codex thread carries the user's exact words and history_search", !!injected && JSON.stringify(injected).includes("Brand colour #12AB34. FAKE_BIG_CTX") && JSON.stringify(injected).includes("history_search") && JSON.stringify(injected).includes("fresh-session"));
  t.check("fresh Codex thread retains every earlier user message, beyond recent exchanges", earlier.every((text) => JSON.stringify(injected ?? {}).includes(text)));
} finally {
  globalThis.fetch = oldFetch;
  if (oldLog === undefined) delete process.env.OPSCODE_FAKE_ENGINE_LOG; else process.env.OPSCODE_FAKE_ENGINE_LOG = oldLog;
  chats.flush(); ledger.flush();
  rmSync(out, { recursive: true, force: true });
}
process.exit(t.finish());
