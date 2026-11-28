// The live Upgrade conversation (docs/self-improve-v2-plan.md, Part G). No app, no model, no packaging: the sources are
// bundled into a temp folder and run with the real TurnManager, VoiceAgentService, SelfChange, LessonStore,
// PermissionStore, RestartControl and ShipManager, against a temp git copy of "Opscode", fake engines, a fake test gate, a
// fake microphone and voice, and a fake package step. Checks:
//   - the opening words are built from a report, carry its numbers and stay under 80 words
//   - "yes, fix it" starts a worker in the Upgrade copy with a code-built brief; step borders are spoken; then "Ship?"
//   - only the person's own "ship" ships (not a yes, not typed words, not the agent's voice coming back); "later" does not
//   - the real ShipManager asks its wait / restart question by voice
//   - after a restart: "Back on version N, health OK", then the next item
//   - "delete that lesson" / "remove the npm rule" delete the right one, say it back, and never guess
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { WebSocketServer } from "ws";
import { reporter, ROOT, sleep, waitFor } from "./lib/harness.mjs";

const t = reporter();
const temp = realpathSync(mkdtempSync(join(tmpdir(), "upgrade-live-")));
const out = join(temp, "bundle");
process.env.SKILLS_SH_URL ||= "http://127.0.0.1:9";
symlinkSync(join(ROOT, "node_modules"), join(temp, "node_modules"));
const entries = {
  summary: "runtime/upgradeSummary", cleanup: "runtime/upgradeCleanup", talk: "runtime/upgradeTalk", words: "runtime/voiceagent/upgradeVoice",
  voice: "runtime/voiceagent/index", turns: "runtime/turns", chats: "runtime/chats", ledger: "runtime/ledger", journal: "runtime/journal", report: "runtime/report",
  lessons: "runtime/lessons", permissions: "runtime/permissions", selfchange: "runtime/selfchange", control: "runtime/restartControl", resume: "runtime/resume",
  upgrade: "runtime/upgrade", echo: "runtime/voiceagent/echo", testmap: "runtime/selfchangeTestMap",
};
await build({
  entryPoints: Object.fromEntries(Object.entries(entries).map(([name, file]) => [name, join(ROOT, "src", `${file}.ts`)])),
  bundle: true, splitting: true, platform: "node", format: "esm", outdir: out, logLevel: "silent",
  external: ["electron", "node-pty", "sherpa-onnx-node", "ws"], outExtension: { ".js": ".mjs" },
});
const load = (name) => import(join(out, `${name}.mjs`));
const { upgradeSummary, SUMMARY_WORDS } = await load("summary");
const { parseCleanup } = await load("cleanup");
const { UpgradeTalk } = await load("talk");
const { shipWords, UpgradeConversation } = await load("words");
const { VoiceAgentService } = await load("voice");
const { TurnManager } = await load("turns");
const { ChatStore } = await load("chats");
const { LedgerStore } = await load("ledger");
const J = await load("journal");
const { buildReport, localDay } = await load("report");
const { LessonStore } = await load("lessons");
const { PermissionStore } = await load("permissions");
const { SelfChange } = await load("selfchange");
const { RestartControl } = await load("control");
const { ResumeStore } = await load("resume");
const { openUpgrade, UPGRADE_PROMPT } = await load("upgrade");
const { countWords } = await load("echo");

const today = localDay(new Date());
const nowIso = new Date().toISOString();

// ---- the opening words -----------------------------------------------------------------------------------------------------------
const group = (id, title, count) => ({ id, kind: "command", title, count, chats: 2, level: "high", files: ["router.ts"], examples: [{ chat_id: "c1", chat_title: "Payments", project: "Shop", at: nowIso, line: "npm test failed: 1 failing" }] });
const reportFixture = {
  date: today,
  groups: [group("g1", "Command failed: `npm test -- --watch=false /Users/me/very/long/path/payments.test.ts`", 5), group("g2", "You had to say it again", 3)],
  records: { models: [
    { model: "claude-sonnet-5-5", level: "saver", tokens: 40_000_000, turns: 20, role: "build" },
    { model: "claude-opus-5-5", level: "saver", tokens: 28_000_000, turns: 9, role: "fix", reason: "two fixes in a row failed after the planning step went wrong" },
  ] },
};
const long = (n) => `Lesson ${n}: always run the complete flutter analyze and every widget test with the project fvm version before saying the vendor application build is finished and ready`;
const lessonRow = (n, seen = 1) => ({ id: `l${n}`, text: long(n), kind: "taste", workspaces: ["w"], all: false, example: { chat_id: "c", at: nowIso }, seen, used: 0, helped: 0, hurt: 0, created: nowIso, last_used: null });
const ruleRow = (n) => ({ id: `r${n}`, pattern: ["npm", "run", n], target: "command", decision: "allow", scope: "all", source: "s", match: [], not_match: [], created: nowIso, last_used: null, uses: 0 });
const sum = upgradeSummary({ report: reportFixture, lessons: [lessonRow(1), lessonRow(2, 5), lessonRow(3), lessonRow(4)], rules: [ruleRow("build"), ruleRow("lint")] });
console.log(`   summary (${countWords(sum.text)} words): ${sum.text}`);
t.check("the opening words are under 80 words even with long lessons and paths", countWords(sum.text) < SUMMARY_WORDS && sum.text.split(/\s+/).length < SUMMARY_WORDS, String(countWords(sum.text)));
t.check("they name the cost problem with the report's numbers and level", /Saver used Opus for 28 million tokens/.test(sum.text) && /fix turns/.test(sum.text) && !/Reason given/.test(sum.text) && /Reason given: two fixes in a row failed\./.test(upgradeSummary({ report: { ...reportFixture, records: { models: [{ ...reportFixture.records.models[1], reason: "two fixes in a row failed" }] } }, lessons: [], rules: [] }).text), sum.text);
t.check("lessons today are counted with the top three named, the most seen first", /I learned 4 lessons today: Lesson 2/.test(sum.text), sum.text);
t.check("new permission rules and a repeating failure are there", /2 permission rules are new/.test(sum.text) && /Repeating: Command failed.*5 times/.test(sum.text), sum.text);
t.check("it ends in one question about the first item", (sum.text.match(/\?/g) ?? []).length === 1 && sum.text.endsWith("Want me to fix the model routing?") && sum.items[0].id === "cost:saver:claude-opus-5-5", sum.text);
t.check("the item carries what a worker needs", /Reason the router recorded/.test(sum.items[0].detail) && /payments|Payments/.test(sum.items[1].detail) && sum.items[1].id === "g1");
const next = upgradeSummary({ report: reportFixture, lessons: [], rules: [], handled: new Set([sum.items[0].id]) });
t.check("an item already taken is not offered again", next.items[0].id === "g1" && /Want me to fix this: Command failed/.test(next.text) && countWords(next.text) < 80, next.text);
const calm = upgradeSummary({ report: { date: today, groups: [], records: { models: [{ model: "claude-opus-5-5", level: "max", tokens: 2_500_000, turns: 2, role: "plan" }] } }, lessons: [], rules: [] });
t.check("Opus on Max is a number, not a problem; nothing to fix asks nothing", /Today Opus used the most: 3 million tokens/.test(calm.text) && !/\?/.test(calm.text) && !calm.items.length, calm.text);

// The numbers come from the journal, which now records the level and the router's reason.
const jstate = join(temp, "journal-state");
mkdirSync(jstate);
J.initJournal(jstate, () => {});
for (let i = 0; i < 2; i++) J.jot({ kind: "turn", chat_id: "x", turn_id: `t${i}`, engine: "claude-code", model: "claude-opus-5-5", status: "complete", ms: 10, tokens_in: 14_000_000, tokens_out: 1000, role: "fix", level: "saver", reason: "two fixes in a row failed" });
J.jot({ kind: "turn", chat_id: "x", turn_id: "v", engine: "claude-code", model: "claude-opus-5-5", status: "complete", ms: 10, tokens_in: 90_000_000, voice: true });
const built = await buildReport(jstate, { recheck: false });
t.check("the report totals tokens by model and level, voice turns apart", built.records.models.length === 1 && built.records.models[0].tokens === 28_002_000 && built.records.models[0].level === "saver" && built.records.models[0].role === "fix" && built.records.models[0].reason === "two fixes in a row failed", JSON.stringify(built.records.models));

// ---- the ship words --------------------------------------------------------------------------------------------------------------
const none = ["yes", "ok", "okay", "go ahead", "do it", "haan", "yes please", "ship", "don't ship it", "ship it later", "should we ship it?", "can you ship it tomorrow", "later", "no"];
t.check("without the question, only \"ship it\" is a ship word", none.every((x) => shipWords(x, { asking: false, restart: false }) === undefined) && shipWords("Ship it.", { asking: false, restart: false }) === "ship");
t.check("after \"Ship?\" a yes still does not ship; the word ship does", none.filter((x) => x !== "ship").every((x) => shipWords(x, { asking: true, restart: false }) !== "ship") && ["ship", "Ship it!", "yes, ship it", "haan ship kar do", "ok ship now"].every((x) => shipWords(x, { asking: true, restart: false }) === "ship"));
t.check("the restart question hears wait, restart now and cancel", shipWords("wait", { asking: false, restart: true }) === "wait" && shipWords("Restart now, and continue them after.", { asking: false, restart: true }) === "now" && shipWords("later", { asking: false, restart: true }) === "cancel" && shipWords("yes", { asking: false, restart: true }) === undefined);
t.check("cleanup requests are read; ordinary work is not", parseCleanup("Delete that lesson.")?.that === true && parseCleanup("please remove the npm rule")?.words.join() === "npm" && parseCleanup("forget the second lesson")?.which === 1 && parseCleanup("npm wala rule hata do")?.words.join() === "npm" && !parseCleanup("remove the old payment screen") && !parseCleanup("delete the lesson about docker and then fix the router so it works") && !parseCleanup("why did you delete that lesson?"));

// ---- the real pieces ---------------------------------------------------------------------------------------------------------------
const git = (cwd, ...args) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const repo = join(temp, "work", "opscode");
write(join(repo, "package.json"), JSON.stringify({ name: "opscode", version: "2.0.0", scripts: { test: "node x", typecheck: "tsc" } }));
write(join(repo, "src/runtime/turns.ts"), "export {};\n");
write(join(repo, "src/renderer/app.js"), "\n");
write(join(repo, "scripts/package-mac.mjs"), "console.error('fixture: no packaging here'); process.exit(1);\n");
write(join(repo, ".gitignore"), "node_modules\nout\n");
mkdirSync(join(repo, "node_modules"));
git(repo, "init", "-q");
git(repo, "config", "user.name", "t");
git(repo, "config", "user.email", "t@example.invalid");
git(repo, "config", "commit.gpgsign", "false");
git(repo, "add", "-A");
git(repo, "commit", "-qm", "start");

const state = join(temp, "state");
mkdirSync(state);
const ws = { id: "w", name: "Opscode", path: repo };
const chats = new ChatStore(state);
const ledger = new LedgerStore(state);
const resume = new ResumeStore(state);
const lessons = new LessonStore(state);
const permissions = new PermissionStore(state);
let gateResult = { ok: true, steps: [{ name: "Type check", status: "pass", output: "" }], counts: [{ script: "scripts/test-a.mjs", before: 31, after: 31 }], added: 2, summary: "Pass" };
const selfChange = new SelfChange(state, () => false, () => {}, async () => gateResult);
let version = "2.0.0";
let report = reportFixture;
const talk = new UpgradeTalk({
  stateDir: state, get version() { return version; }, chats, selfChange, lessons, permissions,
  repoOf: () => repo, projectName: (id) => (id === ws.id ? ws.name : id), report: async () => report,
});

const calls = [];
const spoken = [];
const events = [];
/** What the next turn of the Upgrade chat does. */
let script = async (say) => say("Noted.");
let voice;
selfChange.onGate = (chatId, e) => voice?.upgradeGate(chatId, e);
const turns = new TurnManager({
  resume, chats, ledger, selfChange, permissions, lessons, lessonsOn: () => true, workspace: () => ws, rootOf: () => repo, defaultMode: () => "auto",
  doneCheckOn: () => false, log: () => {}, broadcast: (n) => events.push(n), observe: (ev) => voice?.observe(ev),
  localReply: (chatId, text) => talk.cleanup(chatId, text),
  engine: () => ({ id: "codex", run: async (input, say, host) => {
    if (host.chat.voice) { calls.push({ brain: true, text: input.text }); say("Here is the report."); return; }
    calls.push({ chatId: host.chat.id, text: input.text, root: host.root });
    await script(say, host);
  } }),
});
let hear;
let voiceNo = 0;
const words = [];
let onShipWord = () => {};
const makeVoice = () => new VoiceAgentService({
  upgrade: talk, chats, turns, lessons: undefined, permissions, workspace: () => ws, workspaces: () => [ws], rootOf: () => repo,
  defaultEngine: () => ({ engine: "codex", model: "fixture" }), engineProblem: () => undefined,
  broadcast: () => {}, log: (l) => console.log(`   voice log: ${l}`), settings: () => ({ default_mode: "auto" }), mcpUrl: () => "http://localhost/unused",
  resumeNote: (note) => resume.setVoice(note),
  learnLessons: (wid, chatId, text) => lessons.learn(wid, chatId, text),
  shipWord: (chatId, session, action) => { words.push({ chatId, session, action }); onShipWord({ type: "ship-word", chatId, session, action }); },
  voice: { status: async () => ({ helper: true, available: true }), stop: () => {}, vad: () => {}, audio: () => true, converse: (_o, e) => { hear = e; return { session: `voice-${++voiceNo}` }; } },
  tts: { status: () => ({ installed: true }), warm: () => {}, release: () => {}, busy: () => false, speakLive: () => ({ session: "tts" }), feed: (_id, s) => spoken.push(...s), stop: () => {}, finish: () => {}, snapshot: () => undefined },
});
const said = (from = 0) => spoken.slice(from).join(" ");
const heardLine = async (re, from) => waitFor(() => re.test(said(from)), 8000);
/** The person speaks (their speech begins, then the words arrive). */
const speak = (text) => { hear({ ev: "speech" }); hear({ ev: "utterance", text }); };
const idle = (chatId) => waitFor(() => !turns.isRunning(chatId), 8000);

lessons.add({ workspace: ws.id, kind: "env", text: "Flutter builds here need the fvm version.", example: { chat_id: "c", at: nowIso } });
lessons.add({ workspace: ws.id, kind: "taste", text: "Keep replies short and in plain English.", example: { chat_id: "c", at: nowIso } });
lessons.add({ workspace: ws.id, kind: "avoid", text: "Never edit the payment keys file by hand.", example: { chat_id: "c", at: nowIso } });
const offerOf = (p, d = "allow") => permissions.save("all", { pattern: p.split(" "), target: "command", label: p }, "test", d);
offerOf("npm run build");
offerOf("npm run lint");
offerOf("vercel deploy", "forbid");

// ---- the chat opens with the words ------------------------------------------------------------------------------------------------
const opened = await openUpgrade({ stateDir: state, chats, workspaces: { list: () => [ws], add: () => { throw new Error("no"); } }, report: async () => (await buildReport(jstate, { recheck: false })), pick: () => ({ engine: "codex", model: "fixture" }), mode: "auto", summary: (r, chatId) => talk.summary(r, chatId).text });
const first = chats.transcript(opened.chat.id)[0].text;
t.check("the Upgrade chat's first message opens with the summary, then the whole report", /^Today Saver used Opus for 28 million tokens/.test(first) && first.indexOf("## What Opscode missed") > first.indexOf("Want me to fix the model routing?"), first.slice(0, 200));
t.check("the engineer is told a spoken fix is already approved", /already approved/.test(UPGRADE_PROMPT));
const chat = opened.chat;

// ---- voice: greeting ----------------------------------------------------------------------------------------------------------------
voice = makeVoice();
let session = (await voice.start({ workspace_id: ws.id, chat_id: chat.id })).session;
hear({ ev: "started" });
await heardLine(/Want me to fix the model routing\?/);
await sleep(30);
t.check("voice mode in Upgrade speaks the summary, with no model", /Saver used Opus for 28 million tokens/.test(said()) && countWords(said()) < 80 && calls.length === 0, `${countWords(said())}: ${said()}`);

// ---- "that lesson" is never guessed -------------------------------------------------------------------------------------------------
let mark = spoken.length;
const before = lessons.list().length;
speak("delete that lesson");
await heardLine(/Nothing is deleted yet/, mark);
t.check("three lessons were named, so it asks which and deletes nothing", lessons.list().length === before && /3 lessons could be meant\. First: .*Second: .*Third:/.test(said(mark)), said(mark));
const secondId = JSON.parse(readFileSync(join(state, "upgrade.json"), "utf8")).talk.focus[chat.id].asked.ids[1];
const secondText = lessons.list().find((l) => l.id === secondId).text;
mark = spoken.length;
speak("the second one");
await heardLine(/Deleted the lesson/, mark);
t.check("the answer deletes exactly that one and says its text back", !lessons.list().some((l) => l.id === secondId) && lessons.list().length === before - 1 && said(mark).includes(secondText), said(mark));
t.check("the words used to delete are not learned as a new lesson", !lessons.list().some((l) => /delete|second one/i.test(l.text)));
mark = spoken.length;
speak("remove the npm rule");
await heardLine(/Nothing is deleted yet/, mark);
t.check("two npm rules: it names both and deletes nothing", permissions.list().length === 3 && /npm run build/.test(said(mark)) && /npm run lint/.test(said(mark)), said(mark));
mark = spoken.length;
speak("remove the npm lint rule");
await heardLine(/Deleted the permission rule/, mark);
t.check("more words delete the right rule and say it back", permissions.list().map((r) => r.pattern.join(" ")).sort().join() === "npm run build,vercel deploy" && /Deleted the permission rule: always allow npm run lint in all projects\./.test(said(mark)), said(mark));
mark = spoken.length;
speak("delete the lesson about zebras");
await heardLine(/Nothing was deleted/, mark);
t.check("an unknown lesson deletes nothing", lessons.list().length === before - 1 && /No lesson matches/.test(said(mark)));
t.check("no model and no worktree for any of this", calls.length === 0 && !selfChange.get(repo, chat.id));

// ---- "yes" with nothing asked goes to the chat ---------------------------------------------------------------------------------------
mark = calls.length;
speak("yes");
await waitFor(() => calls.length > mark);
await idle(chat.id);
await sleep(60);
t.check("after the question was passed over, a bare yes is just forwarded and starts no copy", calls[mark].chatId === chat.id && calls[mark].text.startsWith("yes") && !selfChange.get(repo, chat.id) && !calls[mark].text.includes("Brief for this work"));
mark = calls.length;
speak("remove the eslint rule");
await waitFor(() => calls.slice(mark).some((c) => c.chatId === chat.id));
await idle(chat.id);
await sleep(60);
t.check("a \"rule\" Opscode does not have is ordinary work for the chat", calls.slice(mark).some((c) => c.chatId === chat.id && c.text.startsWith("remove the eslint rule")) && permissions.list().length === 2);
voice.stop(session);
await sleep(320);

// ---- an unsaved folder is said plainly ------------------------------------------------------------------------------------------------
voice = makeVoice();
mark = spoken.length;
session = (await voice.start({ workspace_id: ws.id, chat_id: chat.id })).session;
hear({ ev: "started" });
await heardLine(/Want me to fix/, mark);
await sleep(30);
write(join(repo, "unsaved.txt"), "x");
mark = spoken.length;
speak("yes, fix it");
await heardLine(/could not start the fix/, mark);
t.check("unsaved changes: it says why and starts nothing", /unsaved changes/.test(said(mark)) && !selfChange.get(repo, chat.id) && !words.length, said(mark));
rmSync(join(repo, "unsaved.txt"));
voice.stop(session);
await sleep(320);

// ---- fix -> progress -> Ship? --------------------------------------------------------------------------------------------------------
voice = makeVoice();
mark = spoken.length;
session = (await voice.start({ workspace_id: ws.id, chat_id: chat.id })).session;
hear({ ev: "started" });
await heardLine(/Want me to fix the model routing\?/, mark);
await sleep(30);
t.check("an item that failed to start is still offered", /model routing/.test(said(mark)));
let fixNo = 0;
let gateNo = 0;
script = async (say, host) => {
  const n = ++fixNo;
  host.toolStart({ call_id: `w${n}`, tool: "Write", summary: "Write scripts/test-fix.mjs" }, false);
  write(join(host.root, "scripts/test-fix.mjs"), `// ${n}\n`);
  host.toolEnd(`w${n}`, { output: "ok", is_error: false });
  const copy = selfChange.get(repo, chat.id);
  await selfChange.gate(copy, chat.id, undefined, `turn:gate${++gateNo}`);
  git(copy.path, "add", "-A");
  git(copy.path, "commit", "-qm", `Fix ${n}`);
  say("Fixed and committed.");
};
mark = spoken.length;
const callMark = calls.length;
speak("yes, fix it");
await heardLine(/Ship\? Say ship it/, mark);
await idle(chat.id);
await sleep(80);
const copy = selfChange.get(repo, chat.id);
const work = calls[callMark];
t.check("\"yes, fix it\" starts the worker in a new Upgrade copy", !!copy && /^upgrade\//.test(copy.branch) && work.chatId === chat.id && work.root === copy.path, `${work?.root}`);
t.check("it gets a brief: the person's words, what to do, what not to do, and checks tied to the gate", /approved this fix by voice/.test(work.text) && /"yes, fix it"/.test(work.text) && /Brief for this work:/.test(work.text) && /What to do:/.test(work.text) && /What not to do:/.test(work.text) && /selfchange_gate passes/.test(work.text) && /Reason the router recorded/.test(work.text) && !/npm test/.test(work.text), work.text.slice(0, 300));
const shown = chats.transcript(chat.id).filter((m) => m.role === "user").at(-1);
t.check("the chat shows a short note, not the whole brief", shown.text === "Fix approved by voice: Saver used Opus for 28 million tokens" && shown.event === true, shown.text);
const progress = said(mark);
const order = ["On it.", "Test written.", "Gate running.", "Gate passed: 31 before, 33 after.", "Ship? Say ship it, or later."].map((x) => progress.indexOf(x));
t.check("progress is spoken at the step borders, in order, ending in \"Ship?\"", order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), progress);
t.check("the question replaces the agent's report, and nothing has shipped", !calls.slice(callMark).some((c) => c.brain) && words.length === 0);

// ---- only the person's "ship" ------------------------------------------------------------------------------------------------------
hear({ ev: "speech" });
voice.playback(session, true);
hear({ ev: "speech" });
hear({ ev: "utterance", text: "ship it" });
t.check("\"ship it\" heard while the agent is saying it does not ship", words.length === 0);
voice.playback(session, false);
hear({ ev: "utterance", text: "Ship." });
t.check("nor does the tail of its own voice just after it ends", words.length === 0);
mark = spoken.length;
await sleep(350);
speak("yes");
await heardLine(/say the words ship it/i, mark);
t.check("a bare yes asks again and ships nothing", words.length === 0 && /Or say later/.test(said(mark)));
mark = spoken.length;
speak("later");
await heardLine(/Okay, not shipped/, mark);
t.check("\"later\" leaves the branch and says where it is", words.length === 0 && said(mark).includes(copy.branch) && !!selfChange.get(repo, chat.id), said(mark));
mark = calls.length;
script = async (say) => say("Noted.");
speak("ship");
await waitFor(() => calls.slice(mark).some((c) => c.chatId === chat.id));
await idle(chat.id);
await sleep(60);
t.check("after \"later\", a lone \"ship\" is not a ship word", words.length === 0);
voice.say(session, "ship it");
await sleep(80);
await idle(chat.id);
t.check("typed \"ship it\" never ships", words.length === 0);

// A gate that passed with nothing committed does not ask to ship; a failed gate says where it failed.
mark = spoken.length;
script = async (say, host) => {
  write(join(host.root, "scripts/test-more.mjs"), "// more\n");
  await selfChange.gate(copy, chat.id, undefined, `turn:gate${++gateNo}`);
  say("Gate passed.");
};
speak("add one more check");
await heardLine(/not committed yet/, mark);
await idle(chat.id);
await sleep(80);
t.check("untested or uncommitted work is never offered to ship", !/Ship\? Say/.test(said(mark)) && words.length === 0);
mark = spoken.length;
script = async (say) => say("Nothing changed.");
speak("what is left");
await heardLine(/Here is the report/, mark);
await idle(chat.id);
await sleep(80);
t.check("why it cannot ship is said once, not after every later turn", !/cannot ask to ship/.test(said(mark)), said(mark));
gateResult = { ok: false, steps: [{ name: "Type check", status: "fail", output: "error" }], counts: [], summary: "Fail" };
mark = spoken.length;
speak("run the gate again");
await heardLine(/Gate failed at type check/, mark);
await idle(chat.id);
await sleep(80);
t.check("a failed gate is spoken with its step and asks nothing", !/Ship\? Say/.test(said(mark)) && words.length === 0);
gateResult = { ok: true, steps: [], counts: [{ script: "scripts/test-a.mjs", before: 31, after: 33 }], summary: "Pass" };

// ---- "ship" with the real ShipManager and its wait / restart question -----------------------------------------------------------------
const lib = join(temp, "lib");
await build({ entryPoints: [join(ROOT, "src/main/ship.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(lib, "ship.js"), external: ["ws"], logLevel: "silent" });
write(join(lib, "package.json"), '{"type":"commonjs"}');
const { ShipManager } = createRequire(import.meta.url)(join(lib, "ship.js"));
const control = new RestartControl({
  key: "k", startupPending: false, turns, resume, chats, selfChange, voiceAgent: { hasWork: () => voice.hasWork(), pauseForRestart: () => {}, sayForShip: (...a) => voice.sayForShip(...a) },
  voice: { isRecording: () => false }, root: () => repo, flush: () => {},
});
const server = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: (set) => [...set][0] });
await once(server, "listening");
const shipSeen = { actions: [], notes: [] };
server.on("connection", (socket) => socket.on("message", (data) => {
  const m = JSON.parse(data.toString());
  let result = null;
  const p = m.params;
  shipSeen.actions.push(p.action);
  if (p.action === "source") result = control.source(p.chat_id, p.call_id) ?? null;
  else if (p.action === "work") result = control.work();
  else if (p.action === "freeze") result = control.freeze(p.idle === true);
  else if (p.action === "voice") {
    // A talk that ended meanwhile refuses the line, as in the runtime.
    try { if (p.session) control.say(p.session, p.text ?? "", p.ask === true); }
    catch (e) { socket.send(JSON.stringify({ id: m.id, error: { code: -32000, message: e.message } })); return; }
  }
  else if (p.action === "note") shipSeen.notes.push(p.text);
  socket.send(JSON.stringify({ id: m.id, result }));
}));
const applications = join(temp, "Applications");
mkdirSync(applications);
const manager = new ShipManager({ runtime: join(temp, "ship-runtime"), updaterDir: join(temp, "updater"), applications, appName: "Fixture", version, supported: true,
  supervisor: () => ({ endpoint: { url: `ws://127.0.0.1:${server.address().port}`, token: "x" }, waitReady: async () => {} }),
  ask: async () => { throw new Error("the voice session must be asked, not a window"); }, close: () => { shipSeen.closed = true; }, log: () => {} });
onShipWord = (word) => manager.word(word);
script = async (say, host) => {
  write(join(host.root, "scripts/test-fix.mjs"), `// again ${++fixNo}\n`);
  await selfChange.gate(copy, chat.id, undefined, `turn:gate${++gateNo}`);
  git(copy.path, "add", "-A");
  git(copy.path, "commit", "-qm", "Fix again");
  say("Done.");
};
mark = spoken.length;
speak("finish the work and commit it");
await heardLine(/Ship\? Say ship it/, mark);
await idle(chat.id);
await sleep(80);
mark = spoken.length;
speak("ship");
await heardLine(/Wait until they finish, or restart now/, mark);
t.check("\"ship\" calls Ship, which asks its wait or restart question by voice", words.length === 1 && words[0].action === "ship" && words[0].chatId === chat.id && /1 voice session is running\./.test(said(mark)), said(mark));
speak("cancel");
await heardLine(/did not ship/, mark);
await sleep(80);
t.check("cancel by voice ships nothing", words.at(-1).action === "cancel" && !shipSeen.closed && !shipSeen.actions.includes("freeze"));
mark = spoken.length;
speak("ship it");
await heardLine(/Wait until they finish, or restart now/, mark);
speak("restart now");
await waitFor(() => shipSeen.notes.some((n) => /Building the update/.test(n)) && /Could not build the update/.test(said(mark)), 20_000);
t.check("\"restart now\" reaches Ship, which builds (the fixture's package step fails, and that is said)", words.at(-1).action === "now" && /Could not build the update/.test(said(mark)) && !shipSeen.closed && !existsSync(join(temp, "updater", "job.json")), said(mark).slice(-300));
mark = spoken.length;
speak("ship it");
await heardLine(/Wait until they finish, or restart now/, mark);
speak("wait");
await heardLine(/End Voice Mode when/, mark);
t.check("\"wait\" is heard, and nothing builds while the talk is on", words.at(-1).action === "wait" && !/Could not build/.test(said(mark)));
voice.stop(session);
await waitFor(() => shipSeen.notes.filter((n) => /Building the update/.test(n)).length === 2, 8000);
await sleep(1500);
server.close();
onShipWord = () => {};
t.check("every ship word came from the person's own speech", words.filter((w) => w.action === "ship").length === 3);

// ---- after the restart ----------------------------------------------------------------------------------------------------------------
const restartWith = async (result, hold) => {
  let release;
  const gateTurn = new Promise((resolve) => { release = resolve; });
  script = async (say) => { if (hold) await gateTurn; say("Nothing else is left from the approved plan."); };
  const boot = new RestartControl({ key: "k", startupPending: true, turns, resume, chats, selfChange, voiceAgent: { pauseForRestart: () => {} }, voice: {}, root: () => repo, flush: () => {}, shipped: (r) => talk.shipped(r) });
  boot.resume(result);
  return release;
};
const record = chats.list().find((c) => c.voice_record)?.id;
version = "2.0.1";
report = reportFixture;
let release = await restartWith({ id: "a".repeat(32), chatId: chat.id, version: "2.0.1", ok: true, message: "Updated to 2.0.1." }, true);
voice = makeVoice();
mark = spoken.length;
let words_ = words.length;
session = (await voice.start({ workspace_id: ws.id, chat_id: chat.id, record_id: record })).session;
hear({ ev: "started" });
await heardLine(/Back on version/, mark);
t.check("the talk comes back with \"Back on version N, health OK\" while the chat carries on", /Back on version 2\.0\.1, health OK\. I am checking what is left\./.test(said(mark)) && !/Want me to fix/.test(said(mark)), said(mark));
release();
await heardLine(/Next: want me to fix/, mark);
t.check("when that turn reports, it offers the next item (not the one just fixed)", /Next: want me to fix this: Command failed/.test(said(mark)) && said(mark).indexOf("Here is the report.") < said(mark).indexOf("Next:"), said(mark));
t.check("coming back ships nothing", words.length === words_);
voice.stop(session);
await sleep(320);
voice = makeVoice();
mark = spoken.length;
session = (await voice.start({ workspace_id: ws.id, chat_id: chat.id, record_id: record })).session;
hear({ ev: "started" });
await sleep(150);
t.check("the result is said once; a talk that only came back says nothing", said(mark) === "", said(mark));
voice.stop(session);
await sleep(320);
await restartWith({ id: "b".repeat(32), chatId: chat.id, version: "2.0.2", ok: false, message: "Update failed." }, false);
voice = makeVoice();
mark = spoken.length;
session = (await voice.start({ workspace_id: ws.id, chat_id: chat.id, record_id: record })).session;
hear({ ev: "started" });
await heardLine(/Back on version/, mark);
await sleep(60);
t.check("a rolled back update says so, and offers nothing", /Back on version 2\.0\.1\. The update to version 2\.0\.2 did not pass its health check\./.test(said(mark)) && !/Next:/.test(said(mark)), said(mark));
voice.stop(session);
await sleep(320);

// ---- typed cleanup in the Upgrade chat -------------------------------------------------------------------------------------------------
mark = calls.length;
const eventMark = events.length;
const target = lessons.list().find((l) => /payment keys/.test(l.text)) ?? lessons.list()[0];
const key = /payment/.test(target.text) ? "payment" : "flutter";
const typed = turns.submit(ws.id, chat.id, `delete the lesson about ${key}`, { fromPerson: true });
const done = await turns.whenDone(typed.turn_id);
t.check("typed in the Upgrade chat: deleted and said back exactly, with no model", !lessons.list().some((l) => l.id === target.id) && done.text === `Deleted the lesson: “${target.text}”` && calls.length === mark, done.text);
const kinds = events.slice(eventMark).filter((n) => n.method === "turn.event" && n.params.turn_id === typed.turn_id).map((n) => n.params.type);
t.check("the window gets an ordinary reply, saved in the chat", kinds.join() === "started,delta,completed" && chats.transcript(chat.id).at(-1).text === done.text && !turns.isRunning(chat.id), kinds.join());
const typedRule = turns.submit(ws.id, chat.id, "remove the vercel rule", { fromPerson: true });
t.check("a rule by its words, whatever its kind", (await turns.whenDone(typedRule.turn_id)).text === "Deleted the permission rule: never allow vercel deploy in all projects." && permissions.list().length === 1);
script = async (say) => say("Looking.");
const other = chats.create(ws.id, "auto", { engine: "codex", model: "fixture" });
mark = calls.length;
await turns.whenDone(turns.submit(ws.id, other.id, "remove the npm rule", { fromPerson: true }).turn_id);
await turns.whenDone(turns.submit(ws.id, chat.id, "remove the npm rule", {}).turn_id);
t.check("other chats, and messages not typed by the person, are never handled this way", permissions.list().length === 1 && calls.length === mark + 2);

// ---- a bare "rule" is often about the code -----------------------------------------------------------------------------------------
talk.summary({ date: today, groups: [], records: { models: [] } }, chat.id); // names the one rule that is new today
for (const text of ["ok remove that rule", "yes, drop the rule"]) {
  mark = calls.length;
  await turns.whenDone(turns.submit(ws.id, chat.id, text, { fromPerson: true }).turn_id);
  t.check(`typed "${text}" reaches the engineer and deletes nothing`, permissions.list().length === 1 && calls.length === mark + 1);
}
mark = calls.length;
await turns.whenDone(turns.submit(ws.id, chat.id, "remove that permission rule", { fromPerson: true }).turn_id);
t.check("\"that permission rule\" is Opscode's own, so it is deleted", permissions.list().length === 0 && calls.length === mark);
lessons.add({ workspace: ws.id, kind: "env", text: "Android builds need Java seventeen here.", example: { chat_id: "c", at: nowIso } });
lessons.add({ workspace: ws.id, kind: "env", text: "Android signing uses the debug key for now.", example: { chat_id: "c", at: nowIso } });
const count = lessons.list().length;
talk.cleanup(chat.id, "delete the android lesson");
let clock = Date.now() + 10 * 60_000;
const late = new UpgradeTalk({ stateDir: state, version, now: () => new Date(clock), chats, selfChange, lessons, permissions, repoOf: () => repo, projectName: (id) => id, report: async () => report });
t.check("\"the second one\" long after the question deletes nothing", late.cleanup(chat.id, "the second one") === undefined && lessons.list().length === count);

// ---- Hindi, and a first start after an update --------------------------------------------------------------------------------------
const heardBy = (offerSeen = []) => {
  const lines = [];
  const sent = [];
  const c = new UpgradeConversation({ chatId: chat.id, talk: { fix: (_id, item, words) => ({ text: item.id, engineText: words }), took: () => {}, branch: () => "upgrade/x", cleanup: () => undefined },
    say: (line) => lines.push(line), running: () => false, spoke: () => true, alive: () => true, submit: (_text, words) => sent.push(words), log: () => {} });
  c.offer = { id: "g1", short: "x", title: "x", detail: "x" };
  return { c, lines, sent, offerSeen };
};
for (const text of ["haan fix kar do", "theek kar do", "हाँ ठीक कर दो", "हाँ", "go ahead"]) {
  const h = heardBy();
  t.check(`"${text}" accepts the offer`, h.c.heard(text) && h.sent[0] === text, h.lines.join(" "));
}
for (const text of ["baad mein", "नहीं", "rehne do"]) {
  const h = heardBy();
  t.check(`"${text}" declines it`, h.c.heard(text) && !h.sent.length && h.lines[0] === "Okay, not now.");
}
for (const text of ["पहले बताओ क्या बदलेगा", "haan lekin pehle explain karo", "okay what changed"]) {
  const h = heardBy();
  t.check(`"${text}" is a question: it goes to the chat and starts nothing`, !h.c.heard(text) && !h.sent.length && !h.c.offer);
}
// "Wait", then End: Voice Mode does not come back by itself, so the next start in Upgrade says the result.
talk.shipped({ ok: true, version: "2.0.3" });
voice = makeVoice();
mark = spoken.length;
session = (await voice.start({ workspace_id: ws.id, chat_id: chat.id })).session;
hear({ ev: "started" });
await heardLine(/Back on version/, mark);
await sleep(60);
t.check("a fresh start after an update says \"Back on version N, health OK\" instead of the summary", /Back on version 2\.0\.3, health OK\./.test(said(mark)) && !/Today Saver/.test(said(mark)), said(mark));
voice.stop(session);
await sleep(320);

// ---- the runtime wiring ----------------------------------------------------------------------------------------------------------------
const source = (p) => readFileSync(join(ROOT, p), "utf8");
const index = source("src/runtime/index.ts");
t.check("the runtime wires the conversation to voice, turns, the gate, Ship's result and the button", /upgrade: upgradeTalk,/.test(index) && /localReply: \(chatId, text\) => upgradeTalk\.cleanup\(chatId, text\)/.test(index) && /selfChange\.onGate = \(chatId, event\) => voiceAgent\?\.upgradeGate\(chatId, event\)/.test(index) && /shipped: \(result\) => upgradeTalk\.shipped\(result\)/.test(index) && /buildMethods\(\{ upgradeTalk,/.test(index));
t.check("the turn journal records the level and the router's reason", /level: chat\.auto\.level/.test(source("src/runtime/turns.ts")) && /reason: route\.reasons\[0\]/.test(source("src/runtime/turns.ts")));

const { testMap } = await load("testmap");
const mine = ["src/runtime/upgradeSummary.ts", "src/runtime/upgradeCleanup.ts", "src/runtime/upgradeTalk.ts", "src/runtime/voiceagent/upgradeVoice.ts"];
const map = testMap(ROOT, mine, join(temp, "map.json"));
t.check("the Upgrade gate knows this script covers the new files", mine.every((f) => map[f].includes("scripts/test-upgrade-live.mjs")), JSON.stringify(map));

voice.close();
await sleep(400);
rmSync(temp, { recursive: true, force: true });
process.exit(t.finish());
