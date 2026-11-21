# Web research for every chat (Firecrawl, with TinyFish as the fallback)

Written 2026-11-21. The person asked: models inside Opscode should search and read the web when they do not know something. Firecrawl was signed in but did not "sync"; TinyFish was added but nothing tells a model to use it. Nothing here is built yet. Each slice needs "Start slice W_".

## What I found (read from the saved state and a real chat of 2026-11-20)

1. **TinyFish works.** In a real Claude Code chat in project_opslin, Opscode gave the model 43 TinyFish tools (through the Opscode "devices" connection), including `search`, `fetch_content`, `run_deep_research` and `run_web_automation`. So a model CAN search the web today.
2. **But nothing tells the model to use them.** The tools are only names in a list. The chat that asked the Cloudflare questions did no web search, and answered "API less proven" from memory.
3. **Firecrawl is signed in but gives the model nothing.** The sign-in is saved (2026-11-20 18:45 UTC). A chat that started later (19:09 UTC) had zero Firecrawl tools. So the connection after sign-in is not "ready". The reason is not logged anywhere: the runtime log only says "signed in". Firecrawl's endpoint itself is fine (it answers 401 with the right OAuth address, and also accepts an API key header, `x-firecrawl-api-key`).
4. **A money tool is exposed.** The 43 TinyFish tools include `top_up_wallet` and `get_wallet`. A model must never be able to spend the person's money.
5. **43 tools is too many.** Two or three are enough for research. Per-project tool lists are already on the master plan.

## What I will build

**W4 (small, safety first): hide dangerous and useless connector tools from the engines.**
- A per-server allow-list in the MCP settings. TinyFish and Firecrawl catalog entries start with only the research tools (search, fetch/scrape, deep research). Anything about wallets, top-ups, billing, payments, profiles, datasets, monitors is hidden from models by default.
- A name check as a second guard: any tool whose name has top_up, wallet, payment, billing, purchase is never given to a model, whatever the list says.
- Fewer tool names in every chat, so a small token saving too.

**W1: make Firecrawl really connect, and say why when it does not.**
- Log the reason when a connector does not become ready, and show it on the connector's row.
- Reproduce with the saved sign-in (only after the person says yes: it uses their Firecrawl account) and fix the cause.
- Add the "API key" way as a second sign-in for Firecrawl (the server accepts `x-firecrawl-api-key`): one pasted key, no browser step. The key is stored like TinyFish's header key.

**W2: two small Opscode-owned tools, so no model has to know the provider.**
- `web_search` (query) and `web_read` (url -> text), both read-only. About 150 tokens for both, instead of dozens of tool names.
- They use the first provider that is ready: Firecrawl, else TinyFish. If neither is ready the tool says so in one line.
- Every result is capped (about 6,000 characters) and carries its source links, like `code_find`.
- A limit per message (default 8 calls) and a line in the task record, because each call uses the person's Firecrawl credits or TinyFish wallet.
- A Settings switch: Web research on / ask first / off.

**W3: one sentence in the engine notes (about 45 tokens, cached).**
"When you are not sure of a fact (an API, a library version, a price, a limit), look it up with web_search and web_read before you answer, and say which page you used. Do not answer such facts from memory."
This is a prompt change. It applies to Normal chats; Conductor workers get it too.

**W5: tests and the real check.**
- Tests with fake search/scrape servers: provider order, fallback, caps, the call limit, the hidden tools, the name guard, no key in any output.
- Real check later, with the person's yes: one real search through Firecrawl and one through TinyFish, and one chat that must look a fact up.

## Order
W4, then W1, then W2 and W3 together, then W5.

## Costs, honestly
- Tokens: about 150 for the two tools and about 45 for the sentence, in every chat; fewer than the 43 names today.
- Money: each search or read uses the person's own Firecrawl credits or TinyFish wallet. The per-message limit is the guard.
- Quality: the models will look facts up instead of guessing. They can still read a bad page; the source link is shown so the person can check.

## Status (2026-11-21)
W4, W1 (logging and visibility; real cause not found), W2, W3 built and tested with mock servers (scripts/test-phase79.mjs). W5 real check waits for the person's yes. Not installed.
