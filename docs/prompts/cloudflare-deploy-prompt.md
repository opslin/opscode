You are working in Project_opslin. Build the "Deploy to Cloudflare" feature. Work like a careful senior engineer: read first, plan, build in small slices, test every slice.

GOAL
A user with no VPS can deploy their frontend and their backend to their own free Cloudflare account, from Opslin, by pressing buttons. No code is pushed into the user's GitHub repo. No customer code runs on Opslin's machines.

WHAT THE USER SEES
1. In the Servers area there is a "Cloudflare" button next to the VPS option. The user connects their Cloudflare account (reuse the existing Cloudflare sign-in). Cloudflare then appears in their server list as a server of type "Cloudflare".
2. The user adds an app from a GitHub repo (reuse the existing GitHub app, read-only) and chooses the Cloudflare server.
3. Opslin looks at the repo and says what it is: a static or React frontend, a Next.js app, or a backend. For a backend it says whether it can run serverless on Cloudflare or needs a real server, with the reasons in plain words.
4. The user presses Deploy. The app goes live on Cloudflare. Frontend and backend are separate apps: the user can deploy either one first, or only one. When both exist in one project, Opslin offers to give the frontend the backend's URL (and the backend the frontend's URL for CORS) through the existing env system.

DECISIONS ALREADY MADE (do not ask again)
- Build place: Cloudflare Workers Builds (Cloudflare builds it, in the user's own account). Not GitHub Actions. Not Opslin servers. Not "ready files only".
- Product: Workers with static assets (one product for site and API). Not Pages.
- Detection of "serverless backend or not" must be deterministic code: no AI call, no tokens. A deploy already has 3 AI calls: do not add one, do not edit any AI prompt.
- Env variables: use the existing env system, do not build a new one. Secrets go to Cloudflare as secrets and are never logged.

HARD RULES
- Read CLAUDE.md and the docs it points to (the 9 Nov deploy-pipeline safety rules and the no-break rules) BEFORE touching dil/, deploy code or any AI prompt. Follow them.
- Never write into the user's repo: no workflow file, no config file, no pull request. Cloudflare's "autoconfig" can open a pull request when a repo has no Wrangler config: find out how to prevent that (explicit build and deploy commands, config generated inside the build) and prove it in the test. If it cannot be prevented, stop and tell me.
- Existing VPS deploys must keep working exactly as now. Today App.serverId is required: choose the smallest safe change (a server of type "cloudflare", or an optional server) and migrate safely.
- Ask Cloudflare for the least permissions. Say which ones and why. An earlier look found that the current sign-in has the Worker permission but not Pages: verify it.
- Tokens are stored only the way existing credentials are stored. Never print them, never put them in a URL, never send them to an AI.
- Do not rely on memory for Cloudflare facts. For the Workers Builds API, static assets, Next.js (OpenNext or vinext) and limits, read the current official docs first and write the links down. Limits to design for: Workers free plan 100,000 requests per day per account and 10 ms CPU per request; static asset requests are free and unlimited; Workers Builds free plan 3,000 build minutes per month, 1 build at a time, 20 minute timeout.

STEP 0: A SMALL PROOF FIRST (before the real build)
Use a throwaway GitHub repo and a test Cloudflare account that I connect in the Opslin screen (tell me when you reach this; never ask me to paste a token in chat). Prove with real calls:
a) the Cloudflare GitHub app link plus Workers Builds connect through the API, with explicit build and deploy commands;
b) a static React/Vite frontend builds and goes live;
c) a small Hono/Worker backend builds and goes live;
d) a Next.js app builds and goes live;
e) nothing was added to the repo (check its commits and pull requests afterwards).
Write what worked and what did not into docs/audit/. Continue only with what is proven. Tell me honestly what is not proven.

DETECTION (no AI)
From the repo files (package.json, lockfile, wrangler.toml or .jsonc, framework configs, entry files) decide with fixed rules and return: kind (static frontend | Next.js | serverless backend | needs a server), the reasons, and the build and deploy commands to use. Cover at least:
- Serverless OK: a Cloudflare Worker entry (export default { fetch }), Hono, itty-router, Elysia, a framework with a Workers adapter, static builds (Vite, CRA, Astro static, Next.js export, plain HTML).
- Needs a server: a process that listens on a port (Express, Fastify, Koa, classic NestJS, app.listen), a WebSocket server, long-running jobs or cron inside the process, writing to local disk, native modules (sharp, bcrypt, sqlite3, canvas), direct TCP database drivers with no Workers-supported path, Docker-only apps.
- Unsure: say so, list what to check, and let the user choose. Never guess silently.
Write it as a pure function. Tests use a table of at least 30 realistic repo fixtures, good and bad.

QUALITY BAR
- Proper error handling on every step: bad or expired token, repo not found, no access, build failed (show the end of the build log in plain words), build timeout, free limit reached, name already taken, Cloudflare API down, Deploy pressed twice, the user disconnects Cloudflare in the middle, partial deploy. Each has a clear message and a safe state.
- Deploys are idempotent and safe to retry. No orphan Workers after a failure. Delete removes what Opslin created, and only that.
- Test the unhappy paths, not only the happy path. Do not add code that is not needed.
- UI in the existing style: plain words, loading and error states, works at mobile width.
- Run the whole existing test suite after each slice. Nothing existing may break.

HOW TO WORK
1. Read first: CLAUDE.md, the deploy docs, cf-http-client.ts, github-app.ts, the App and Server models, the env code.
2. Write a short plan: slices, what each one proves, what can go wrong. Show it to me and wait for my "go".
3. Do Step 0, then the slices. After each slice: tests, then a 5-line report: done, tested, not tested, risks.
4. At the end: a real end-to-end test on the test Cloudflare account (frontend only, backend only, both, in each order) and a list of what is still not proven.
Only ask me about decisions that are not listed above.
