// Phase 1 of docs/master-plan.md: the project brain. One short summary of the rules files, Claude's memory list and the
// person's taste, given to each engine in the part it does not read by itself. Rule changes reach a running chat once;
// Codex's own auto-reviewer is pinned off; the Knowledge view (brain.get) lists sources, sizes and conflicts.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p64-")));
const proj = join(base, "dealker X shotlin"); // a path with spaces, like the real one
const app = join(proj, "dealker-app");
const vendor = join(proj, "dealker-vendor-app");
for (const d of [app, vendor, join(app, ".git")]) mkdirSync(d, { recursive: true });
const claudeHome = join(base, "claude-home");
const memDir = join(claudeHome, "projects", proj.replace(/[^A-Za-z0-9]/g, "-"), "memory");
mkdirSync(memDir, { recursive: true });

const SHARED = "- Test against the REAL API and real data, never localhost or made-up demo data.";
writeFileSync(join(app, "CLAUDE.md"), `# Dealker App — Project rules

## What this is
Customer app. Not a grocery app.

## Hard rules
${SHARED}
- No EMI anywhere in our system, the app, dashboard and backend never show it.
- The user-visible brand is Dealkr, never write the old name.
- No git repo here (history was intentionally dropped). Do not \`git init\`.

## Commands
Run \`flutter pub get\`. See \`docs/PLAN.md\` and \`PROGRESS.md\` for the plan.
`);
writeFileSync(join(vendor, "CLAUDE.md"), `# Dealker Vendor App — Project rules
## Rules (inherited)
${SHARED}
- Money is INR with the rupee sign, math comes from the server.
`);
writeFileSync(join(proj, "CLAUDE.md"), "# Workspace\n\n## Rules\n- Never upload builds to the server.\n- Never deploy without the user's clear yes in their latest words.\n");
writeFileSync(join(proj, "PROGRESS.md"), "progress\n");
writeFileSync(join(memDir, "MEMORY.md"), [
  "- [Use the real API for testing](feedback-use-real-api.md) — test against production data; never localhost/demo",
  "- [No EMI in our system](feedback-no-emi.md) — Razorpay provides EMI; never build or show it",
  "- [New server 2026-11-10](dealker-new-server.md) — SSH login and deploy steps for the EC2 server",
  "- [Vendor auction flow](dealker-vendor-auction-flow.md) — BTO/BTOC visibility is server-enforced",
].join("\n") + "\n");
const tasteFile = join(base, "taste.md");

const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const agyHome = join(base, "agy-default");
const qoderHome = join(base, "qoder-default");
for (const d of [agyHome, qoderHome]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "fake-auth.json"), "{}"); }
const stateDir = join(base, "state");
const env = {
  OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"),
  OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"),
  OPSCODE_AGY_BIN: join(ROOT, "scripts/lib/fake-acp.mjs"),
  OPSCODE_QODER_BIN: join(ROOT, "scripts/lib/fake-acp.mjs"),
  OPSCODE_FAKE_ENGINE_LOG: logFile,
  OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(),
  OPSCODE_FAKE_DEFAULT_ACP_HOME: agyHome,
  OPSCODE_FAKE_DEFAULT_QODER_HOME: qoderHome,
  OPSCODE_CLAUDE_HOME: claudeHome,
};
process.env.OPSCODE_CLAUDE_HOME = claudeHome; // the unit checks read it too
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

// ---- unit checks ------------------------------------------------------------------------------------------------------
const B = await import(join(ROOT, "dist/runtime/brain.js"));
writeFileSync(tasteFile, "White screens, navy and yellow, big rounded corners. Real data only.");
const brain = B.compileBrain(proj, { tasteFile });
const labels = brain.parts.map((p) => p.label);
t.check("finds the rules in the folder and one level down (path with spaces)", ["CLAUDE.md", "dealker-app/CLAUDE.md", "dealker-vendor-app/CLAUDE.md"].every((l) => labels.includes(l)), labels.join(" | "));
t.check("reads Claude's memory list: feedback notes as rules, the rest as one line each with a path", brain.parts.some((p) => p.kind === "feedback" && /No EMI/.test(p.text) === false && /Razorpay provides EMI/.test(p.text)) && brain.parts.some((p) => p.kind === "memory" && p.text.includes("New server 2026-11-10") && p.text.includes(join(memDir, "dealker-new-server.md"))), JSON.stringify(brain.parts.filter((p) => p.kind === "memory").map((p) => p.text)));
t.check("the taste file is part of the brain", brain.parts.some((p) => p.kind === "taste" && /navy and yellow/.test(p.text)));
const vendorPart = brain.parts.find((p) => p.label === "dealker-vendor-app/CLAUDE.md");
t.check("a rule written in two files is kept once", vendorPart && !vendorPart.text.includes("REAL API") && vendorPart.deduped === 1 && brain.parts.find((p) => p.label === "dealker-app/CLAUDE.md").text.includes("REAL API"), JSON.stringify(vendorPart));
t.check("a rule that is out of date is flagged ('no git repo' where one exists)", brain.conflicts.some((c) => /dealker-app\/CLAUDE\.md says there is no git repo/.test(c)), JSON.stringify(brain.conflicts));
t.check("a file that is mentioned but missing is flagged; one that exists is not", brain.conflicts.some((c) => /docs\/PLAN\.md/.test(c)) && !brain.conflicts.some((c) => /PROGRESS\.md/.test(c)), JSON.stringify(brain.conflicts));
const forClaude = B.brainFor(brain, "claude-code");
const forCodex = B.brainFor(brain, "codex");
t.check("Claude Code is not given what it reads itself (its CLAUDE.md and its memory)", !forClaude.text.includes("Never upload builds") && !forClaude.text.includes("New server 2026-11-10") && forClaude.text.includes("REAL API") && forClaude.text.includes("navy and yellow") && forClaude.skipped.includes("CLAUDE.md"), forClaude.text.slice(0, 200));
t.check("Codex is given all of it: rules, your feedback rules, the notes list, your taste", ["Never upload builds", "No EMI", "Razorpay provides EMI", "New server 2026-11-10", "navy and yellow"].every((x) => forCodex.text.includes(x)) && forCodex.text.startsWith("# Project knowledge"), forCodex.text.slice(0, 120));
t.check("the brain stays inside its size budget (about 3,000 tokens)", forCodex.tokens <= 3_400, String(forCodex.tokens));
t.check("an engine that reads everything itself gets nothing", B.brainFor({ parts: [{ kind: "rules", label: "AGENTS.md", readBy: ["codex"], text: "x", tokens: 1 }], conflicts: [] }, "codex").text === "");
const long = "# Rules\n" + Array.from({ length: 400 }, (_, i) => `- rule number ${i} says something quite specific about the project ${i}`).join("\n") + "\n## Hard rules\n- never delete the production database\n";
t.check("a long rules file keeps its 'rules' sections in full and points to the file for the rest", B.shrinkRules("# Intro\n" + "blah blah ".repeat(2000) + "\n## Hard rules\n- never delete the production database\n## History\n" + "old ".repeat(2000), "/x/CLAUDE.md", 1500).includes("never delete the production database") && B.shrinkRules(long, "/x/CLAUDE.md", 1500).length < 2200);
t.check("a version changes when a rule changes", B.brainFor({ parts: [{ kind: "rules", label: "a", readBy: [], text: "## a\n- x", tokens: 2 }], conflicts: [] }, "codex").version !== B.brainFor({ parts: [{ kind: "rules", label: "a", readBy: [], text: "## a\n- y", tokens: 2 }], conflicts: [] }, "codex").version);

// ---- end to end ---------------------------------------------------------------------------------------------------------
const rt = await startRuntime({ env, stateDir, keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);

try {
  const C = await session(rt);
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const events = (turnId) => C.find("turn.event", (p) => p.turn_id === turnId).map((n) => n.params);
  const ended = (turnId) => events(turnId).find((e) => ["completed", "failed", "interrupted"].includes(e.type));
  const say = async (chatId, txt, ms = 15000) => { const id = (await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt })).result.turn_id; await waitFor(() => ended(id), ms); return id; };
  const newChat = async (engine) => (await C.call("chat.create", { workspace_id: wid, engine })).result.chat;

  // The Knowledge view.
  let g = (await C.call("brain.get", { workspace_id: wid })).result;
  t.check("brain.get lists the sources with sizes, what each engine gets, and the conflicts", g.sources.length >= 5 && g.sources.every((s) => typeof s.tokens === "number") && g.engines.length === 5 && g.conflicts.length >= 1 && g.budget_tokens === 3000, JSON.stringify({ n: g.sources.length, e: g.engines.map((e) => `${e.engine}:${e.tokens}`), c: g.conflicts.length }));
  t.check("per engine: Claude Code reads its own CLAUDE.md and memory, Codex gets them", g.engines.find((e) => e.engine === "claude-code").skipped.includes("CLAUDE.md") && g.engines.find((e) => e.engine === "codex").tokens > g.engines.find((e) => e.engine === "claude-code").tokens);
  let r = await C.call("brain.taste.set", { text: "Real data only. Don't re-architect." });
  g = (await C.call("brain.get", { workspace_id: wid })).result;
  t.check("your taste is saved and shows up as a source", r.result?.ok === true && g.taste.includes("Don't re-architect") && g.sources.some((s) => s.kind === "taste"), JSON.stringify(g.sources.map((s) => s.label)));

  // Codex: the brain at thread start, the reviewer pinned to the person, one update when a rule changes.
  const cx = await newChat("codex");
  writeFileSync(logFile, "");
  await say(cx.id, "hello");
  const start = L().find((l) => l.method === "thread/start");
  const dev = start?.params?.developerInstructions ?? "";
  t.check("Codex starts with the brain in its developer instructions", dev.includes("# Project knowledge") && dev.includes("Never upload builds") && dev.includes("No EMI") && dev.includes("New server 2026-11-10") && dev.includes("Don't re-architect"), dev.slice(0, 200));
  t.check("Codex's own auto-reviewer is pinned off inside Opscode (approvalsReviewer: user)", start?.params?.approvalsReviewer === "user", JSON.stringify(start?.params?.approvalsReviewer));
  t.check("the first turn does not repeat the brain in the message", !L().find((l) => l.bin === "codex" && l.turn_input)?.turn_input.text.includes("project rules changed"));
  writeFileSync(join(proj, "CLAUDE.md"), "# Workspace\n\n## Rules\n- Never upload builds to the server.\n- Always run flutter analyze before saying done.\n");
  writeFileSync(logFile, "");
  await say(cx.id, "second message");
  const ti2 = L().find((l) => l.bin === "codex" && l.turn_input);
  t.check("a changed rules file reaches the running Codex chat once, with the new rule", /project rules changed/.test(ti2?.turn_input.text ?? "") && (ti2?.turn_input.text ?? "").includes("flutter analyze"), (ti2?.turn_input.text ?? "").slice(0, 200));
  writeFileSync(logFile, "");
  await say(cx.id, "third message");
  const ti3 = L().find((l) => l.bin === "codex" && l.turn_input);
  t.check("and not again on the next message", !/project rules changed/.test(ti3?.turn_input.text ?? ""), (ti3?.turn_input.text ?? "").slice(0, 120));
  t.check("a resumed thread keeps the reviewer pinned too", L().find((l) => l.method === "thread/resume")?.params?.approvalsReviewer === "user");

  // Claude Code: only what it does not read itself.
  const cc = await newChat("claude-code");
  writeFileSync(logFile, "");
  await say(cc.id, "hello claude");
  const argv = L().find((l) => l.bin === "claude" && l.argv)?.argv ?? [];
  const append = argv[argv.indexOf("--append-system-prompt") + 1] ?? "";
  t.check("Claude Code gets the rules of the apps and your taste, not its own CLAUDE.md or memory twice", append.includes("# Project knowledge") && append.includes("dealker-app/CLAUDE.md") && append.includes("Don't re-architect") && !append.includes("Always run flutter analyze") && !append.includes("New server 2026-11-10"), append.slice(0, 220));

  // Antigravity (ACP): at the top of the first message.
  const agy = await newChat("antigravity");
  writeFileSync(logFile, "");
  await say(agy.id, "hello agy", 20000);
  const prompt = JSON.stringify(L().filter((l) => l.ev === "prompt").at(0) ?? {});
  t.check("Antigravity gets the brain at the top of its first message", prompt.includes("Project knowledge") && prompt.includes("No EMI") && prompt.includes("hello agy"), prompt.slice(0, 200));

  // The built-in agent: in its system prompt (a stand-in model is not set up, so check through chat.history is not possible: unit-level only).
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
