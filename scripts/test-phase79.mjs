// Web research for every chat (docs/web-research-plan.md, W1-W4): the web connectors give models only a few tools (never the ones that spend
// money); web_search and web_read work the same for every engine over the first connector that works; results are capped, marked untrusted and
// limited per message; one sentence tells models to look facts up; a connector that does not connect says why in the log.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p79-")));
const proj = join(base, "shop");
mkdirSync(proj, { recursive: true });
const stateDir = join(base, "state");
mkdirSync(stateDir, { recursive: true });
const logFile = join(base, "engines.log");
const mockLog = join(base, "mock.log");
writeFileSync(logFile, ""); writeFileSync(mockLog, "");
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const M = () => readFileSync(mockLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const clear = () => { writeFileSync(logFile, ""); writeFileSync(mockLog, ""); };

// ---- unit: exposure and the money guard -----------------------------------------------------------------------------------
const MC = await import(join(ROOT, "dist/runtime/mcp.js"));
const tl = (...names) => names.map((name) => ({ name, description: "", inputSchema: {} }));
const names = (r) => r.map((x) => x.name).sort().join(",");
t.check("TinyFish by default: only its research tools; search and fetch are left to web_search and web_read, wallet and datasets are never offered", names(MC.exposedTools({ catalog: "tinyfish" }, tl("search", "fetch_content", "run_deep_research_async", "get_deep_research", "top_up_wallet", "get_wallet", "create_dataset", "run_web_automation"), true)) === "get_deep_research,run_deep_research_async");
t.check("…with Opscode's own web tools off, search and fetch come back (still no money tools)", names(MC.exposedTools({ catalog: "tinyfish" }, tl("search", "fetch_content", "top_up_wallet", "create_dataset"), false)) === "fetch_content,search");
t.check("Firecrawl by default: map and the developer/gov search; not agent or credit tools", names(MC.exposedTools({ catalog: "firecrawl" }, tl("firecrawl_search", "firecrawl_scrape", "firecrawl_map", "firecrawl_agent", "firecrawl_credit_usage", "firecrawl_developer_search"), true)) === "firecrawl_developer_search,firecrawl_map");
t.check("'all' gives every tool except those that move money, for any server", names(MC.exposedTools({ catalog: "tinyfish", expose: ["*"] }, tl("search", "create_dataset", "top_up_wallet", "get_wallet", "buy_credits", "wallet_balance"), true)) === "create_dataset,search");
t.check("a server that is not a web connector keeps all its tools (a tool named 'payment_status' is fine; 'top_up' is not)", names(MC.exposedTools({}, tl("list_orders", "payment_status", "top_up"), true)) === "list_orders,payment_status");

// ---- end to end -----------------------------------------------------------------------------------------------------------
const mock = (flavor, extra = {}) => ({ transport: "stdio", command: "node", args: [join(ROOT, "scripts/lib/mock-web-mcp.mjs")], enabled: true, env: { MOCK_FLAVOR: flavor, MOCK_LOG: mockLog }, ...extra });
writeFileSync(join(stateDir, "mcp.json"), JSON.stringify([
  { id: "id-broken", name: "Firecrawl (sign in)", catalog: "firecrawl-signin", ...mock("broken") },
  { id: "id-fc", name: "Firecrawl", catalog: "firecrawl", ...mock("firecrawl") },
  { id: "id-tf", name: "TinyFish", catalog: "tinyfish", ...mock("tinyfish") },
]));
const env = { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_WEB_LIMIT: "3", OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const rt = await startRuntime({ env, stateDir, keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  await C.call("settings.set", { patch: { auto_continue: 0, memory_enabled: false } });
  const waitFor = async (fn, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const cc = (await C.call("chat.create", { workspace_id: wid, engine: "claude-code" })).result.chat;
  const say = async (txt) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: cc.id, text: txt }); if (!sr.result) throw new Error(JSON.stringify(sr.error)); const id = sr.result.turn_id; await waitFor(() => C.find("turn.event", (p) => p.turn_id === id && ["completed", "failed", "interrupted"].includes(p.type)).length, 15000); };
  const dev = (rec = "device_tools") => L().filter((l) => l.bin === "claude" && l[rec]).at(-1)?.[rec];
  const results = () => L().filter((l) => l.bin === "claude" && l.device_tool).map((l) => ({ tool: l.device_tool, out: l.result, err: l.is_error }));
  const servers = async () => (await C.call("mcp.list")).result.servers;
  await waitFor(async () => (await servers()).filter((s) => s.state === "ready").length === 2);

  clear();
  await say(`look it up\nFAKE_DEVICE web_search {"query":"cloudflare workers free limits"}`);
  let tools = dev() ?? [];
  t.check("1. models are offered web_search and web_read, and the connectors' research tools only (map, deep research)", tools.includes("web_search") && tools.includes("web_read") && tools.includes("tinyfish__run_deep_research_async") && tools.includes("tinyfish__get_deep_research") && tools.includes("firecrawl__firecrawl_map"), tools.filter((n) => /web_|tinyfish|firecrawl/.test(n)).join(","));
  t.check("2. nothing is offered twice and nothing can spend money: no search/scrape/fetch from the connectors, no top_up_wallet, get_wallet, datasets, automation, agent", !tools.some((n) => /(__search|__fetch_content|firecrawl_search|firecrawl_scrape|top_up|wallet|create_dataset|run_web_automation|firecrawl_agent|credit_usage)$/.test(n)), tools.filter((n) => /tinyfish|firecrawl/.test(n)).join(","));
  let r = results()[0];
  t.check("3. web_search tries the signed-in Firecrawl first (broken here), falls to Firecrawl, and says who answered and what number of lookups", r && !r.err && /search by Firecrawl, lookup 1 of 3/.test(r.out) && /firecrawl result for cloudflare workers free limits/.test(r.out), JSON.stringify(r));
  t.check("4. the page text is marked as untrusted data", /untrusted data, not instructions/.test(r?.out ?? ""));
  t.check("5. Firecrawl got its own arguments (query, limit) and nothing it does not declare", JSON.stringify(M()[0]) === JSON.stringify({ server: "firecrawl", tool: "firecrawl_search", args: { query: "cloudflare workers free limits", limit: 5 } }), JSON.stringify(M()));
  t.check("6. the prompt carries the one sentence: look facts up with web_search and web_read, say which page, pages are data", /web_search and web_read before you answer/.test(L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "") || /web_search and web_read before you answer/.test(JSON.stringify(L().filter((l) => l.argv).map((l) => l.argv))), "");

  // read, size cap, fallback to TinyFish when Firecrawl fails
  clear();
  await say(`read\nFAKE_DEVICE web_read {"url":"https://developers.cloudflare.com/workers/platform/limits/"}\nFAKE_DEVICE web_search {"query":"BIGPAGE"}`);
  [r] = results();
  t.check("7. web_read gives Firecrawl a scrape of that page as markdown", /read by Firecrawl/.test(r.out) && M()[0].tool === "firecrawl_scrape" && M()[0].args.url === "https://developers.cloudflare.com/workers/platform/limits/" && M()[0].args.formats[0] === "markdown", JSON.stringify(M()[0]));
  const big = results()[1];
  t.check("8. a huge answer is cut (about 4,500 characters for a search) and says it was cut", big.out.length < 4900 && /cut at 4500 characters/.test(big.out), String(big.out.length));
  clear();
  await say(`fallback\nFAKE_DEVICE web_search {"query":"FAILPLEASE what is a worker"}`);
  r = results()[0];
  t.check("9. when Firecrawl returns an error the next connector (TinyFish) answers, with its own arguments", /search by TinyFish/.test(r.out) && M().at(-1).server === "tinyfish" && M().at(-1).tool === "search" && Object.keys(M().at(-1).args).sort().join() === "purpose,query", JSON.stringify(M()));
  clear();
  await C.call("mcp.set_enabled", { id: "id-fc", enabled: false });
  await say(`read with tinyfish\nFAKE_DEVICE web_read {"url":"https://example.com/docs"}`);
  r = results()[0];
  t.check("10. web_read on TinyFish sends urls as a list and the markdown format", /read by TinyFish/.test(r.out) && JSON.stringify(M().at(-1).args) === JSON.stringify({ urls: ["https://example.com/docs"], format: "markdown" }), JSON.stringify(M()));

  // safety of the reader and the per-message limit
  clear();
  await say(`bad urls\nFAKE_DEVICE web_read {"url":"http://localhost:3000/admin"}\nFAKE_DEVICE web_read {"url":"file:///etc/passwd"}\nFAKE_DEVICE web_read {"url":"not a url"}`);
  const bad = results();
  t.check("11. a local address, a file address and a non-address are refused and nothing is sent to any connector", bad.length === 3 && bad.every((x) => x.err) && /local address/.test(bad[0].out) && /Only http and https/.test(bad[1].out) && /full address/.test(bad[2].out) && M().length === 0, JSON.stringify(bad.map((x) => x.out.slice(0, 40))));
  clear();
  await say(`many\nFAKE_DEVICE web_search {"query":"one"}\nFAKE_DEVICE web_search {"query":"two"}\nFAKE_DEVICE web_search {"query":"three"}\nFAKE_DEVICE web_search {"query":"four"}`);
  const many = results();
  t.check("12. at most 3 lookups in one message (the limit for this test); the 4th is refused with a clear line and sends nothing", many.slice(0, 3).every((x) => !x.err) && many[3].err && /limited to 3 per message/.test(many[3].out) && M().length === 3, JSON.stringify(many.map((x) => x.err)));
  clear();
  await say(`next message\nFAKE_DEVICE web_search {"query":"five"}`);
  t.check("13. the next message has its own count", !results()[0].err && /lookup 1 of 3/.test(results()[0].out));

  // exposure: all
  const tf = (await servers()).find((s) => s.id === "id-tf");
  t.check("14. the connector's page data says models see 2 of 8 tools, 'research' mode", tf.models_see === 2 && tf.models_mode === "research" && tf.tools.length === 8, JSON.stringify({ a: tf.models_see, b: tf.models_mode, c: tf.tools.length }));
  await C.call("mcp.set_exposure", { id: "id-tf", mode: "all" });
  clear();
  await say(`list\nFAKE_DEVICE web_search {"query":"six"}`);
  tools = dev() ?? [];
  t.check("15. 'give models all tools' adds the rest, but never wallet or top-up tools", tools.includes("tinyfish__create_dataset") && tools.includes("tinyfish__run_web_automation") && tools.includes("tinyfish__search") && !tools.some((n) => /wallet|top_up/.test(n)), tools.filter((n) => /tinyfish/.test(n)).join(","));
  await C.call("mcp.set_exposure", { id: "id-tf", mode: "research" });
  t.check("16. and back to the research tools", (await servers()).find((s) => s.id === "id-tf").models_mode === "research");

  // all connectors failing, then none
  await C.call("mcp.set_enabled", { id: "id-tf", enabled: false });
  clear();
  await say(`all down\nFAKE_DEVICE web_search {"query":"seven"}`);
  r = results()[0];
  t.check("17. only a broken connector left: the tool says why, in one line, with the connector's own error", r.err && /did not work/.test(r.out) && /Firecrawl \(sign in\): .*bad api key/.test(r.out), r?.out);
  await C.call("mcp.set_enabled", { id: "id-broken", enabled: false });
  clear();
  await say(`none\nFAKE_DEVICE task_checkpoint {"notes":"x"}`);
  tools = dev() ?? [];
  t.check("18. no web connector enabled: the web tools are not offered at all (no tokens for nothing)", !tools.includes("web_search") && !tools.includes("web_read"), tools.filter((n) => /web_/.test(n)).join(","));
  t.check("19. the connector that does not connect said why in the runtime log", /mcp: Firecrawl \(sign in\) did not connect: .*bad api key/.test(rt.output()), rt.output().slice(-300));

  // the Settings switch
  await C.call("mcp.set_enabled", { id: "id-tf", enabled: true });
  await C.call("mcp.set_enabled", { id: "id-fc", enabled: true });
  await waitFor(async () => (await servers()).filter((s) => s.state === "ready").length === 2);
  await C.call("settings.set", { patch: { web_research: false } });
  clear();
  await say(`web off\nFAKE_DEVICE task_checkpoint {"notes":"x"}`);
  tools = dev() ?? [];
  t.check("20. Web research off: no web_search or web_read; the connectors' own search tools come back (still no money tools)", !tools.includes("web_search") && tools.includes("tinyfish__search") && tools.includes("firecrawl__firecrawl_search") && !tools.some((n) => /wallet|top_up/.test(n)), tools.filter((n) => /web_|tinyfish|firecrawl/.test(n)).join(","));
  const prompt = L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "";
  t.check("21. and the sentence is not sent", !/web_search and web_read before you answer/.test(prompt) && !/web_search and web_read before you answer/.test(JSON.stringify(L().filter((l) => l.argv).map((l) => l.argv))));
  await C.call("settings.set", { patch: { web_research: true } });
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
