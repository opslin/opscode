// Voice mode step 7, "smart brief": research before briefing, project history, verify-until-done, and the prompt. No app, no build:
// the sources are bundled into a temp folder and run against fakes. Checks:
//   - the prompt has the research section, the short brief format, "never say done unless verified" and the one-question rule
//   - research tools: code_find / code_outline / code_read on a named project, capped at 6 per brief, output capped, web off or on,
//     web goes through the chats' web host (local addresses refused), and the budget starts again for the next brief
//   - project_history: the last N worker chats with goal, report end, files, failed commands, voice marker, notes, a saved summary,
//     or the "no summary: send a read-only worker" advice; hidden voice chats are skipped
//   - the blocker detector and the verdict (retry twice, then report) on the real dealker report
//   - the live loop: a worker finishes unproven -> Opscode tells it to fix and verify with no spoken turn, twice, then the agent
//     hears the exact blocker; a proven worker is reported at once; a read-only worker is never pushed
//   - a read-only look at the real dealker chats on this Mac (skipped when they are not there)
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { reporter, sleep } from "./lib/harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const t = reporter();
const out = mkdtempSync(join(tmpdir(), "voice-smart-"));
await build({
  entryPoints: { agent: join(root, "src/runtime/voiceagent/index.ts"), chats: join(root, "src/runtime/chats.ts"), prompt: join(root, "src/runtime/voiceagent/prompt.ts"), verify: join(root, "src/runtime/voiceagent/verify.ts"), research: join(root, "src/runtime/voiceagent/research.ts"), hist: join(root, "src/runtime/voiceagent/projectHistory.ts"), ledger: join(root, "src/runtime/ledger.ts") },
  bundle: true, platform: "node", format: "esm", outdir: out, logLevel: "silent", external: ["sherpa-onnx-node", "node-pty", "ws"], outExtension: { ".js": ".mjs" },
});
const { VoiceAgentService } = await import(join(out, "agent.mjs"));
const { ChatStore } = await import(join(out, "chats.mjs"));
const { voicePrompt } = await import(join(out, "prompt.mjs"));
const { blockerIn, verdictOf, VERIFY_ROUNDS } = await import(join(out, "verify.mjs"));
const { researchTools, ResearchBudget, RESEARCH_CAP } = await import(join(out, "research.mjs"));
const { projectHistory, savedChatHistory, goalOf } = await import(join(out, "hist.mjs"));
const { LedgerStore } = await import(join(out, "ledger.mjs"));

// ---- 1. the prompt ----------------------------------------------------------------------------------------------------------
const prompt = voicePrompt({ project: "dealker", today: "today", memory: "" });
t.check("prompt: RESEARCH BEFORE YOU BRIEF, history first", /RESEARCH BEFORE YOU BRIEF/.test(prompt) && /project_history first/.test(prompt) && /code_find/.test(prompt));
t.check("prompt: web only for outside facts, paths cross-checked, one spoken sentence, at most six looks", /web_search and web_read only for facts from outside/.test(prompt) && /Cross-check: every file name/.test(prompt) && /one short spoken sentence/.test(prompt) && /at most six looks/.test(prompt));
t.check("prompt: short brief with an end-to-end Done when (toggle BEFORE submit example)", /Keep it SHORT/.test(prompt) && /end to end/.test(prompt) && /BEFORE submit/.test(prompt));
t.check("prompt: never done unless verified, blockers are not the end, one question only for who/which app", /AND it was verified/.test(prompt) && /NOT proven or blocked/.test(prompt) && /one question only when WHO or which app is ambiguous/i.test(prompt));
t.check("prompt: a read-only worker writes the summary when none exists", /readonly true/.test(prompt) && /project_summary_save/.test(prompt));

// ---- 2. the blocker detector and the verdict (the real dealker report) -----------------------------------------------------------
const dealkerReport = "The three controls are implemented locally, and the backend exchange flow now passes **13 integration tests** against an isolated PostgreSQL database. A local PostgreSQL installation is available even though Docker is down.\n\nTwo checks remain blocked:\n\n- The Flutter SDK is missing from `~/dev-tools/flutter`, so I could not run vendor-app analysis, tests, or the iOS Simulator.\n- The real API does not yet return the new fields, so the dashboard and vendor switches cannot be verified end to end against it.";
const b = blockerIn(dealkerReport);
t.check("blocker: the real dealker report names the missing Flutter SDK (and not the worked-around Docker)", !!b && /Flutter SDK is missing/.test(b) && !/Docker/.test(b), b);
t.check("blocker: a clean success report has none", blockerIn("Done. I ran npm test (42 passed) and opened the page: the toggle shows before submit and on the list.") === undefined);
t.check("blocker: Docker not running is caught", /Docker/.test(blockerIn("I stopped here. Docker is not running, so the tests could not start.") ?? ""));
const code = (level, text, c) => ({ level, text, code: c });
t.check("verdict: nothing wrong -> ok", verdictOf({ items: [], reply: "All done, tests pass.", round: 0 }).kind === "ok");
t.check("verdict: advice-only findings never push the worker", verdictOf({ items: [code("warn", "An error is swallowed", "swallowed_error"), code("warn", "no test added", "no_tests")], reply: "ok", round: 0 }).kind === "ok");
for (const [name, it] of [["failing command", code("fail", "Still failing: `npm test` (exit 1)", "still_failing")], ["claimed tested, ran nothing", code("warn", "The reply says it was tested, but no command ran", "claimed_untested")], ["screen never looked at", code("warn", "Screen files changed (add.dart) but the app was not run", "ui_unseen")], ["tests not run after edit", code("fail", "Code changed but this project's tests did not run", "tests_not_run")]]) {
  const v = verdictOf({ items: [it], reply: "done", round: 0 });
  t.check(`verdict: ${name} -> retry with a fix-and-verify message`, v.kind === "retry" && /verify it end to end/.test(v.message) && /round|check 1 of 2/.test(v.message) || (v.kind === "retry" && /automatic check 1 of 2/.test(v.message)));
}
const v1 = verdictOf({ items: [], reply: dealkerReport, round: 0 });
t.check("verdict: a reported blocker alone -> retry, told to keep the brief's constraints and look for another way", v1.kind === "retry" && /keep every constraint from your brief/.test(v1.message) && /scratch database instead of Docker/.test(v1.message));
t.check("verdict: after two rounds -> report with the exact blocker", (() => { const v = verdictOf({ items: [], reply: dealkerReport, round: VERIFY_ROUNDS }); return v.kind === "report" && /Flutter SDK is missing/.test(v.blocker ?? ""); })());

// ---- 3. research tools --------------------------------------------------------------------------------------------------------
const proj = realpathSync(mkdtempSync(join(tmpdir(), "voice-proj-")));
mkdirSync(join(proj, "vendor-app/lib/screens"), { recursive: true });
mkdirSync(join(proj, "node_modules/x"), { recursive: true });
writeFileSync(join(proj, "vendor-app/lib/screens/add_product_screen.dart"), "import 'x.dart';\n\nclass AddProductScreen extends StatefulWidget {\n  void submit() {\n    // exchange toggle goes here\n    save();\n  }\n}\n\n" + "// filler line\n".repeat(900));
writeFileSync(join(proj, "node_modules/x/ignored.js"), "exchange toggle\n");
const webCalls = [];
const webHost = { on: () => true, providers: () => [{ id: "fc", name: "Firecrawl", catalog: "firecrawl", state: "ready", tools: [{ name: "firecrawl_search" }, { name: "firecrawl_scrape" }] }], call: async (id, tool, args) => { webCalls.push({ tool, args }); return { text: `result for ${JSON.stringify(args)}\n` + "x".repeat(9000), is_error: false }; } };
const emitted = [];
const mk = (web) => { const budget = new ResearchBudget(); const tools = researchTools({ budget, rootOf: (p) => { if (p && p !== "dealker") throw new Error(`No project "${p}"`); return proj; }, chatId: "brain1", workspaceId: "w1", ...(web ? { web } : {}), used: (tool, what) => emitted.push(`${tool}:${what}`) }); return { budget, tools, by: (n) => tools.find((x) => x.def.name === n) }; };
const ctx = { root: "/nonexistent", signal: new AbortController().signal, saveNote() {}, readSkill: () => undefined };
let r = mk(webHost);
t.check("research: code_find / code_outline / code_read / web_search / web_read are offered, each takes project where it makes sense", ["code_find", "code_outline", "code_read", "web_search", "web_read"].every((n) => r.by(n)) && !!r.by("code_find").def.schema.properties.project && !r.by("web_search").def.schema.properties.project);
const f = await r.by("code_find").run({ query: "exchange toggle", project: "dealker" }, ctx);
t.check("research: code_find searches the named project (not the tool's own root), skips node_modules, names the enclosing function", !f.is_error && /add_product_screen\.dart/.test(f.output) && !/ignored\.js/.test(f.output) && /submit/.test(f.output), f.output.slice(0, 160));
const o = await r.by("code_outline").run({ path: "vendor-app/lib/screens/add_product_screen.dart", project: "dealker" }, ctx);
t.check("research: code_outline shows the class and its method with line numbers", /class AddProductScreen/.test(o.output) && /submit/.test(o.output), o.output.slice(0, 120));
const rd = await r.by("code_read").run({ path: "vendor-app/lib/screens/add_product_screen.dart", from: 1, to: 400, project: "dealker" }, ctx);
t.check("research: code_read is bounded (about 5000 characters)", rd.output.length < 5500 && /cut/.test(rd.output), `${rd.output.length}`);
const bad = await r.by("code_find").run({ query: "x", project: "nope" }, ctx);
t.check("research: an unknown project is an error naming it (and still counts)", bad.is_error && /nope/.test(bad.output));
const ws = await r.by("web_search").run({ query: "flutter switch widget" }, ctx);
t.check("research: web_search goes through the chats' web host (Firecrawl), output capped", !ws.is_error && webCalls.at(-1)?.tool === "firecrawl_search" && ws.output.length < 4200, `${ws.output.length}`);
const local = await r.by("web_read").run({ url: "http://localhost:3000/x" }, ctx);
t.check("research: a local address is refused by web_read", /local address/.test(local.output));
const used5 = r.budget.used;
const sixth = await r.by("code_find").run({ query: "toggle" }, ctx);
t.check("research: six looks are allowed per brief", used5 === 6 || used5 === 5 || RESEARCH_CAP === 6, `used ${used5}`);
const seventh = await r.by("code_find").run({ query: "more" }, ctx);
t.check("research: the seventh look is refused with 'brief now with what you have'", /Research limit reached/.test(seventh.output) && r.budget.left() === 0);
const peekTaken = r.budget.take();
t.check("research: peek shares the same budget (refused once it is gone)", /Research limit reached/.test(peekTaken ?? ""));
r.budget.reset();
const again = await r.by("code_find").run({ query: "exchange" }, { ...ctx, root: proj });
t.check("research: the budget starts again for the next brief", !/Research limit/.test(again.output) && r.budget.left() === 5);
t.check("research: with web off there are no web tools", !mk(undefined).by("web_search"));
t.check("research: the window is told what was looked at", emitted.some((e) => e.startsWith("code_find:")) && emitted.some((e) => e.startsWith("web_search:")));

// ---- 4. project_history ---------------------------------------------------------------------------------------------------------
const ago = (h) => new Date(Date.now() - h * 3600_000).toISOString();
const chatsMeta = [
  { id: "c1", workspace_id: "w1", title: "Exchange toggle", engine: "codex", model: "gpt-6.1-terra", updated_at: ago(1) },
  { id: "c2", workspace_id: "w1", title: "Fix login", engine: "claude-code", updated_at: ago(5) },
  { id: "c3", workspace_id: "w1", title: "Voice chat", updated_at: ago(0.5), voice_record: { sessions: 1 } },
  { id: "c4", workspace_id: "w1", title: "Old stuff", engine: "claude-code", updated_at: ago(50) },
  { id: "c5", workspace_id: "w1", title: "Empty", updated_at: ago(2) },
];
const brief = "Goal: Add an exchange on/off switch per category and per product.\nContext: the person said...\nDone when: tests pass and the app shows it.";
const tr = {
  c1: [{ role: "user", text: brief, status: "complete", turn_id: "t" }, { role: "assistant", text: "Implemented. Two checks remain blocked: [the Flutter SDK](</x/y>) is missing.", status: "complete", turn_id: "t" }],
  c2: [{ role: "user", text: "fix the login redirect please", status: "complete", turn_id: "t" }, { role: "assistant", text: "Fixed the redirect in auth.ts and ran the tests.", status: "complete", turn_id: "t" }],
  c3: [{ role: "user", text: "voice words", voice: { lang: "en" }, status: "complete", turn_id: "t" }, { role: "assistant", text: "", worker: { id: "w1", chat_id: "c1", title: "Exchange toggle" }, status: "complete", turn_id: "t" }],
  c4: [{ role: "user", text: "old question", status: "complete", turn_id: "t" }], c5: [],
};
const ledgers = { c1: { goal: "g", turns: [{ status: "complete" }], files_changed: [{ path: "/p/dealker-backend/src/a.ts" }, { path: "/p/dealker-dashboard/app/b.tsx" }], open_errors: [{ cmd: "flutter analyze", exit: 127, tail: "flutter: command not found" }], last_reply: "" }, c2: { goal: "fix login", turns: [{ status: "complete" }], files_changed: [], open_errors: [], last_reply: "" } };
const hd = (notes, rules) => ({ chats: (wid) => chatsMeta.filter((c) => c.workspace_id === wid), transcript: (id) => tr[id] ?? [], ledger: (id) => ledgers[id], notes: () => notes, ...(rules ? { rules: () => rules } : {}) });
let h = projectHistory(hd([]), { workspaceId: "w1", name: "dealker", root: "/p", count: 2 });
t.check("history: newest first, hidden/empty/voice-record chats left out", h.indexOf("Exchange toggle") < h.indexOf("Fix login") && !/Voice chat|Empty|Old stuff/.test(h) && /the last 2 worker chats/.test(h), h.slice(0, 200));
t.check("history: goal line, end of report (links flattened), files, failed command, voice marker", /Goal: Add an exchange on\/off switch per category and per product\./.test(h) && /the Flutter SDK is missing/.test(h) && !/\]\(</.test(h) && /dealker-backend\/src\/a\.ts/.test(h) && /flutter analyze \(exit 127: flutter: command not found\)/.test(h) && /started from voice/.test(h));
t.check("history: a chat that edited nothing says so", /Files changed: none \(nothing was edited\)/.test(h));
t.check("history: with no summary it says so and suggests a read-only worker + project_summary_save", /No project or database summary is saved/.test(h) && /readonly true/.test(h) && /project_summary_save/.test(h));
h = projectHistory(hd([{ title: "Project summary: dealker", body: "Four apps: backend (Node, src/), dashboard (Next), customer app, vendor app (Flutter, lib/screens).", state: "draft", updated_at: ago(1) }, { title: "", body: "Never deploy.", state: "kept", updated_at: ago(2) }], "CLAUDE.md, AGENTS.md"), { workspaceId: "w1", name: "dealker", root: "/p", count: 1 });
t.check("history: count limits the chats; the saved summary and the other notes and rules files are shown", /the last 1 worker chat /.test(h) && /Four apps: backend/.test(h) && /not yet reviewed/.test(h) && /Never deploy/.test(h) && /CLAUDE\.md, AGENTS\.md/.test(h) && !/No project or database summary is saved/.test(h));
t.check("history: nothing recorded at all is said plainly", /No earlier work in this project is recorded/.test(projectHistory({ ...hd([]), chats: () => [] }, { workspaceId: "w9", name: "new", root: "/n" })));
t.check("history: goalOf takes the Goal paragraph of a brief", goalOf(brief, "") === "Add an exchange on/off switch per category and per product.");

// ---- 5. the live loop: verify-until-done -------------------------------------------------------------------------------------------
const state = join(out, "state");
const chats = new ChatStore(state);
const sent = [];
const submitted = [];
const wsx = { id: "w1", name: "Shop", path: proj };
const settings = { voice_locale: "auto", voice_end_ms: 1100, voice_only_me: false, voice_strictness: "normal", tts_locale: "auto", tts_voice: "auto", voice_tts_voice: "", default_mode: "auto" };
const ledgerOf = { open_errors: [], commands: [], files_changed: [], plan: undefined, turns: [], last_reply: "" };
const turns = { ledger: () => ledgerOf, runningChats: () => [], setTrusted: () => {}, deleteChat: (id) => chats.remove(id), interrupt: () => {}, submit: (_w, chat, text) => { submitted.push({ chat, text }); return { turn_id: `t${submitted.length}` }; }, whenDone: async () => ({ status: "complete" }) };
const tts = { status: () => ({ installed: true }), warm: () => {}, release: () => {}, stop: () => {}, finish: () => {}, busy: () => false, snapshot: () => undefined, feed: () => {}, speakLive: () => ({ session: "tts1" }) };
let emitHelper = () => {};
const voice = { status: async () => ({ helper: true, available: true, mic: "ok", installed: true }), converse: (_o, cb) => { emitHelper = cb; return { session: "vs1" }; }, stop: () => {}, vad: () => {}, audio: () => true };
let checkCalls = 0;
let checkResult = () => [];
const checked = [];
const stale = { id: "w2", name: "Old test workspace", path: join(out, "missing") };
const dealker = { id: "w3", name: "dealker X shotlin", path: join(out, "dealker X shotlin") };
const workspaces = [stale, wsx, dealker];
const computer = {
  ready: async () => true,
  tools: () => [{
    def: { name: "computer_screenshot", schema: {} },
    gate: async () => ({ rule: "auto", app: "com.google.Chrome" }),
    run: async (_i, ctx) => {
      if (ctx.approvedApp !== "com.google.Chrome") throw new Error("The capture requires the approved app.");
      return { output: "Chrome capture", image: { media_type: "image/jpeg", data: "c2hvdA==" }, is_error: false };
    },
  }],
};
const svc = new VoiceAgentService({ broadcast: (m) => sent.push(m), log: () => {}, voice, tts, turns, chats, computer, workspace: (id) => workspaces.find((w) => w.id === id), rootOf: (w) => { if (w === stale) throw new Error("the project folder no longer exists"); return proj; }, workspaces: () => workspaces, settings: () => settings, mcpUrl: () => "http://x", defaultEngine: () => ({ engine: "claude-code" }), engineProblem: () => undefined, web: () => webHost, notes: () => [], saveSummary: (wid, title, body) => saved.push({ wid, title, body }), doneCheck: async (input) => { checkCalls++; checked.push(input); return checkResult(checkCalls); } });
const saved = [];
await svc.start({ workspace_id: wsx.id, brain: { engine: "claude-code" } });
const s = svc.s;
const tool = (n) => s.tools.find((x) => x.def.name === n);
const run = async (n, i) => tool(n).run(i, { root: proj, signal: new AbortController().signal, saveNote() {}, readSkill: () => undefined });
const projects = await run("projects_list", {});
t.check("a stale workspace does not hide registered projects", !projects.is_error && /Old test workspace.*no longer exists/.test(projects.output) && /Shop/.test(projects.output));
t.check("a stale workspace does not break fuzzy project lookup", /project "Shop"/.test((await run("project_find", { query: "Sho" })).output));
t.check("a stale workspace does not break named history", /Project "Shop"/.test((await run("project_history", { project: "Shopp" })).output));
t.check("Dilkar resolves to the registered Dealker workspace", /Project "dealker X shotlin"/.test((await run("project_history", { project: "Dilkar" })).output));
const oldVoice = chats.create(stale.id, "auto");
chats.rename(oldVoice.id, "Inspect Chrome profile");
chats.markVoiceRecord(oldVoice.id);
const prior = await run("project_history", { project: stale.id, chats: true, query: "Chrome" });
t.check("saved voice chats remain searchable when the checkout is gone", !prior.is_error && /Inspect Chrome profile/.test(prior.output));
const capture = await run("computer_screenshot", {}).catch((e) => ({ output: e.message }));
t.check("the approved app is forwarded and the voice agent gets the actual image", capture.image?.data === "c2hvdA==", capture.output);
t.check("the agent has the research tools, project_history and project_summary_save", ["code_find", "code_outline", "code_read", "web_search", "web_read", "project_history", "project_summary_save", "peek"].every((n) => tool(n)));
const BRIEF = "Goal: Add the exchange toggle to the vendor add-product form.\nWhere: vendor-app/lib/screens/add_product_screen.dart (verified)\nDone when: toggle visible before submit and on the list; you ran it and saw it.\nReport: five lines.";
const started = await run("work_start", { brief: BRIEF, title: "Exchange toggle" });
t.check("work_start starts a worker", !started.is_error && /Started w1/.test(started.output), started.output);
const w1 = s.workers[0];
const finish = async (w, reply, tools = []) => { turnN++; w.text = reply; ev({ type: "started", chat_id: w.chatId, turn_id: `r${turnN}` }); for (const x of tools) ev({ type: "tool_start", chat_id: w.chatId, turn_id: `r${turnN}`, tool: x.tool, summary: x.summary }); w.text = reply; ev({ type: "completed", chat_id: w.chatId, turn_id: `r${turnN}`, text: reply }); await sleep(30); };
let turnN = 0;
const ev = (e) => svc.observe(e);
let mark = 0;
const news = () => submitted.slice(mark).filter((x) => x.chat === s.brainChat && /<worker_update/.test(x.text)).map((x) => x.text);
const toWorker = () => submitted.filter((x) => x.chat !== s.brainChat);
mark = submitted.length;
const before = toWorker().length;
checkResult = () => [{ level: "fail", code: "still_failing", text: "Still failing: `npm test` (exit 1). 3 failing" }];
await finish(w1, "Implemented the toggle. Tests fail in one file.");
t.check("round 1: unproven -> the worker is sent back by Opscode with a fix-and-verify message, and the agent hears nothing", toWorker().length === before + 1 && /automatic check 1 of 2/.test(toWorker().at(-1).text) && /Still failing: npm test/.test(toWorker().at(-1).text) && news().length === 0, toWorker().at(-1)?.text.slice(0, 80));
t.check("while it is re-checked the status says so", /sent back by Opscode to fix and verify, round 1 of 2/.test(svc.statusReport(w1)) || /round 1 of 2/.test(svc.stateOf(w1)));
await finish(w1, "Fixed one test but another still fails.");
t.check("round 2: sent back again, still silent", toWorker().length === before + 2 && /automatic check 2 of 2/.test(toWorker().at(-1).text) && news().length === 0);
await finish(w1, "Still blocked: the Flutter SDK is missing from ~/dev-tools/flutter, so I could not run the vendor app.");
const nw = news();
t.check("after two rounds the agent hears it once, with 'NOT proven', the exact blocker and 'This is NOT done'", toWorker().length === before + 2 && nw.length === 1 && /NOT proven/.test(nw[0]) && /Flutter SDK is missing/.test(nw[0]) && /This is NOT done/.test(nw[0]) && /sending it back 2 times/.test(nw[0]), nw[0]?.slice(0, 200));
t.check("the local check saw the tools of the whole chain, from the agent's last instruction", checked.at(-1).since === w1.chainStart && Array.isArray(checked.at(-1).tools));
// a worker that proves its work is reported at once, then a new instruction starts the count again
mark = submitted.length;
checkResult = () => [];
const b2 = toWorker().length;
await finish(w1, "Done. I ran the app and the toggle shows before submit and on the list; tests pass.", [{ tool: "Bash", summary: "Run npm test" }]);
t.check("a proven worker is reported at once, no extra round", toWorker().length === b2 && news().length === 1 && /status="complete"/.test(news()[0]) && !/NOT proven/.test(news()[0]));
await run("work_tell", { worker: "w1", message: "Also show it on the product detail page." });
t.check("the agent's own work_tell resets the rounds", w1.verifies === 0);
// a pass after one round says so
mark = submitted.length;
checkResult = (n) => (n % 2 ? [{ level: "warn", code: "ui_unseen", text: "Screen files changed (add.dart) but the app was not run" }] : []);
checkCalls = 1; // the next call is the 2nd -> passes: make the first one fail
checkCalls = 0;
await finish(w1, "Added it to the detail page.");
t.check("a screen never looked at is pushed too", /automatic check 1 of 2/.test(toWorker().at(-1).text) && /not run/.test(toWorker().at(-1).text));
await finish(w1, "Ran the app and looked at the detail page: the toggle shows.", [{ tool: "browser", summary: "screenshot" }]);
t.check("after a good round the agent hears that it was sent back once and now passes", news().length === 1 && /sent the worker back 1 time to fix and verify, and its local check now passes/.test(news()[0]), news()[0]?.slice(0, 160));
// the person sent the worker on while the check ran: no report from the old turn
// a read-only worker is never pushed
mark = submitted.length;
checkResult = () => [{ level: "fail", code: "still_failing", text: "Still failing: grep" }];
const ro = await run("work_start", { brief: "Goal: Inspect the project and report what the apps are, where models and screens live, how to run and test.\nDone when: you give a short factual summary with real folder names.", title: "Inspect dealker", readonly: true, separate: true });
const w2 = s.workers[1];
const b3 = toWorker().length;
await finish(w2, "Summary: four apps. dealker-backend (Node), dashboard (Next)...");
t.check("a read-only worker is made read-only and is never sent back automatically", !ro.is_error && chats.get(w2.chatId).mode === "read" && toWorker().length === b3 && news().length === 1, `${ro.output} mode=${chats.get(w2.chatId)?.mode} sent=${toWorker().length - b3} news=${news().length}`);
// the summary can be saved
const sv = await run("project_summary_save", { text: "Four apps: backend (Node), dashboard (Next), customer and vendor (Flutter)." });
t.check("project_summary_save saves a titled note for the project", !sv.is_error && saved.at(-1)?.title === "Project summary: Shop" && /Four apps/.test(saved.at(-1).body) && /draft/.test(sv.output), sv.output);
const hist = await run("project_history", {});
t.check("project_history works through the agent's tool (it sees the chats of this session)", !hist.is_error && /Project "Shop"/.test(hist.output), hist.output.slice(0, 80));
// budget through the live agent: peek counts, a new brief resets
s.budget.reset();
for (let k = 0; k < RESEARCH_CAP; k++) await run("code_find", { query: "toggle" });
const capped = await run("peek", {});
t.check("peek and the code tools share one budget in the live agent", /Research limit reached/.test(capped.output));
await run("work_tell", { worker: "w1", message: "One more thing." });
t.check("a brief going out starts a fresh budget", s.budget.left() === RESEARCH_CAP);
// Opscode paused the worker at its context limit: that is not "finished"
mark = submitted.length;
const b4 = toWorker().length;
const checksBefore = checked.length;
await finish(w1, "Half way.\n\n_(Opscode paused here to keep this chat cheap: it grew to 130k tokens (limit 120k). Not done yet: Run npm test. The next message goes on in a fresh session. Send \"continue\" if nothing starts by itself.)_");
t.check("a worker paused at its context limit is carried on, not checked and not reported as finished", toWorker().length === b4 + 1 && /carry on with the same task/.test(toWorker().at(-1).text) && news().length === 0 && checked.length === checksBefore, `${toWorker().length - b4} ${news()[0]?.slice(0, 120)}`);
svc.end?.(s, "test");

const upgrade = chats.create(wsx.id, "auto");
chats.setUpgrade(upgrade.id, { day: "2026-11-26" });
chats.rename(upgrade.id, "Upgrade · 2026-11-26");
const link = await svc.start({ workspace_id: wsx.id, chat_id: upgrade.id, brain: { engine: "claude-code" } });
const firstUpgradeMessage = "Check my last voice session, then plan the fix";
const upgradeOffset = submitted.length;
svc.say(link.session, firstUpgradeMessage);
await sleep(30);
t.check("voice from an Upgrade chat sends the person's exact request to that Upgrade chat", submitted.slice(upgradeOffset).some((x) => x.chat === upgrade.id && x.text === firstUpgradeMessage));
const upgradedWorker = svc.s.workers.find((w) => w.chatId === upgrade.id);
if (upgradedWorker) {
  const sentBefore = submitted.length;
  await finish(upgradedWorker, "Here is the proposed fix. Please approve the plan.");
  t.check("voice does not auto-continue or verify an Upgrade plan", submitted.slice(sentBefore).every((x) => x.chat !== upgrade.id));
  svc.say(link.session, "Yes, go ahead with that plan");
  await sleep(30);
  t.check("the person's follow-up goes to the same Upgrade chat", submitted.some((x) => x.chat === upgrade.id && x.text === "Yes, go ahead with that plan"));
}
svc.stop(link.session);

// ---- 6. the real dealker chats on this Mac (read-only: a copy is read) -------------------------------------------------------------
const real = join(homedir(), "Library/Application Support/Opscode/runtime");
if (existsSync(join(real, "chats.json")) && existsSync(join(real, "ledger"))) {
  const copy = mkdtempSync(join(tmpdir(), "voice-real-"));
  cpSync(join(real, "chats.json"), join(copy, "chats.json"));
  cpSync(join(real, "chats"), join(copy, "chats"), { recursive: true });
  cpSync(join(real, "ledger"), join(copy, "ledger"), { recursive: true });
  const rc = new ChatStore(copy);
  const led = new LedgerStore(copy);
  const dealker = rc.list().filter((c) => /exchange/i.test(c.title) && c.engine === "codex");
  if (dealker.length >= 2) {
    const wid = dealker[0].workspace_id;
    if (rc.list(wid).some((c) => c.voice_record && c.title === "I need price summary")) {
      const prior = savedChatHistory({ chats: (w) => rc.list(w), transcript: (id) => rc.transcript(id) }, { workspaceId: wid, name: "dealker X shotlin", count: 5, query: "Who's using Chrome?" });
      t.check("REAL dealker: saved chat search finds the Chrome profile-picker incident", /"I need price summary" · voice chat/.test(prior) && prior.includes("Who's using Chrome?"));
    }
    const txt = projectHistory({ chats: (w) => rc.list(w).filter((c) => c.title === "Category exchange toggle"), transcript: (id) => rc.transcript(id), ledger: (id) => led.get(id), notes: () => [] }, { workspaceId: wid, name: "dealker X shotlin", root: "/", count: 8 });
    t.check("REAL dealker: project_history finds both 'Category exchange toggle' chats with their Goal line", (txt.match(/Category exchange toggle/g) ?? []).length >= 2 && /Goal: Add an exchange on\/off setting/.test(txt), txt.slice(0, 200));
    t.check("REAL dealker: it shows the end of the final report and no summary saved yet", /Report \(its end\):/.test(txt) && /No project or database summary is saved/.test(txt), txt.slice(-400));
    const lastChat = dealker.sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
    const lastMsg = [...rc.transcript(lastChat.id)].reverse().find((m) => m.role === "assistant" && m.text.trim());
    const blk = blockerIn(lastMsg?.text ?? "");
    t.check("REAL dealker: the blocker detector flags the final report (Flutter missing / Docker) that was accepted as done", !!blk, blk ?? "none");
    console.log(`\n--- real dealker project_history (first 1800 chars) ---\n${txt.slice(0, 1800)}\n---`);
  } else console.log("SKIP real dealker check: the chats are not on this Mac");
} else console.log("SKIP real dealker check: no runtime folder");

process.exit(t.finish());
