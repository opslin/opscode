// A stdio MCP server that looks like Firecrawl (MOCK_FLAVOR=firecrawl), TinyFish (tinyfish) or a broken one (broken).
// Every call is appended to $MOCK_LOG as one JSON line {server, tool, args}.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const flavor = process.env.MOCK_FLAVOR ?? "firecrawl";
const log = process.env.MOCK_LOG;
const rl = createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const obj = (props, req = []) => ({ type: "object", properties: props, required: req });
const S = { type: "string" };
const TOOLS = flavor === "tinyfish" ? [
  { name: "search", description: "Search the web", inputSchema: obj({ query: S, purpose: S, page: { type: "number" } }, ["query"]) },
  { name: "fetch_content", description: "Fetch pages", inputSchema: obj({ urls: { type: "array", items: S }, format: S }, ["urls"]) },
  { name: "run_deep_research_async", description: "Deep research", inputSchema: obj({ query: S }, ["query"]) },
  { name: "get_deep_research", description: "Check a research run", inputSchema: obj({ research_run_id: S }) },
  { name: "top_up_wallet", description: "Add money to the wallet", inputSchema: obj({ amount: { type: "number" } }) },
  { name: "get_wallet", description: "Wallet balance", inputSchema: obj({}) },
  { name: "create_dataset", description: "Create a dataset", inputSchema: obj({ name: S }) },
  { name: "run_web_automation", description: "Automate a site", inputSchema: obj({ goal: S }) },
] : [
  { name: "firecrawl_search", description: "Search", inputSchema: obj({ query: S, limit: { type: "number" } }, ["query"]) },
  { name: "firecrawl_scrape", description: "Scrape", inputSchema: obj({ url: S, formats: { type: "array", items: S }, onlyMainContent: { type: "boolean" } }, ["url"]) },
  { name: "firecrawl_map", description: "Map a site", inputSchema: obj({ url: S }, ["url"]) },
  { name: "firecrawl_agent", description: "Agent", inputSchema: obj({ prompt: S }) },
  { name: "firecrawl_credit_usage", description: "Credits", inputSchema: obj({}) },
];
const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], isError });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    if (flavor === "broken") return send({ id: m.id, error: { code: -32000, message: "401 unauthorized: bad api key" } });
    return send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: flavor, version: "1" } } });
  }
  if (m.method === "tools/list") return send({ id: m.id, result: { tools: TOOLS } });
  if (m.method === "tools/call") {
    const { name, arguments: args } = m.params;
    if (log) appendFileSync(log, JSON.stringify({ server: flavor, tool: name, args }) + "\n");
    const q = args?.query ?? args?.url ?? (args?.urls ?? [])[0] ?? "";
    if (/BIGPAGE/.test(q)) return send({ id: m.id, result: text(`${flavor} big: ` + "x".repeat(40_000)) });
    if (/FAILPLEASE/.test(q) && flavor === "firecrawl") return send({ id: m.id, result: text("rate limited", true) });
    return send({ id: m.id, result: text(`${flavor} result for ${q}: Cloudflare Workers free plan has 100,000 requests per day.`) });
  }
  if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "nope" } });
});
