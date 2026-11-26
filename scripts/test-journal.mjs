// Self-improve part 1: the journal and the daily app log. No app, no build: the sources are bundled into a temp folder (one
// bundle with shared chunks, so the journal is the same instance for every module). Checks:
//   - writing: one JSON line per event in journal/<local day>.jsonl, `at` filled in, 0600 file
//   - clipping and redaction: text fields cut to JOURNAL_TEXT_MAX, keys and passwords hidden
//   - pruning files older than JOURNAL_KEEP_DAYS, by the date in the name
//   - a full disk (ENOSPC) never throws into the caller, logs once, pauses, and writes again later
//   - readJournal: day range, bad lines skipped
//   - repeat / recall cues in English, Hinglish and Devanagari; similarity of repeated messages
//   - failing commands and the loop event (3 times in one chat)
//   - hooks through a real TurnManager with a fake engine: turn end (complete, failed, step_limit), tokens, proof, recall, repeat, command loop
//   - window errors are throttled
//   - the daily app log: today's opscode.log, rollover to opscode-YYYY-MM-DD.log, old opscode.log / .1 moved to their day, 14-day prune
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { reporter } from "./lib/harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const t = reporter();
const out = mkdtempSync(join(tmpdir(), "journal-test-"));
await build({
  entryPoints: { journal: join(root, "src/runtime/journal.ts"), turns: join(root, "src/runtime/turns.ts"), chats: join(root, "src/runtime/chats.ts"), ledger: join(root, "src/runtime/ledger.ts"), logfile: join(root, "src/main/logfile.ts"), types: join(root, "src/runtime/journalTypes.ts") },
  bundle: true, splitting: true, platform: "node", format: "esm", outdir: out, logLevel: "silent", external: ["sherpa-onnx-node", "node-pty", "ws", "electron"], outExtension: { ".js": ".mjs" },
});
const J = await import(join(out, "journal.mjs"));
const { JOURNAL_TEXT_MAX, JOURNAL_KEEP_DAYS } = await import(join(out, "types.mjs"));
const { TurnManager } = await import(join(out, "turns.mjs"));
const { ChatStore } = await import(join(out, "chats.mjs"));
const { LedgerStore } = await import(join(out, "ledger.mjs"));
const L = await import(join(out, "logfile.mjs"));

const state = join(out, "state");
mkdirSync(state, { recursive: true });
const logs = [];
const today = J.localDay();
const dayFile = () => join(state, "journal", `${J.localDay()}.jsonl`);
const lines = () => (existsSync(dayFile()) ? readFileSync(dayFile(), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

// ---- before init: a no-op -----------------------------------------------------------------------------------------------------------
J.jot({ kind: "voice", what: "noise" });
t.check("jot before initJournal writes nothing and does not throw", !existsSync(join(state, "journal")));

// ---- writing --------------------------------------------------------------------------------------------------------------------------
J.initJournal(state, (l) => logs.push(l));
t.check("local day is YYYY-MM-DD from local time", /^\d{4}-\d{2}-\d{2}$/.test(today) && J.localDay(new Date(2026, 10, 26, 0, 30)) === "2026-11-26");
J.jot({ kind: "voice", what: "noise", ms: 420, chat_id: "c1" });
let ls = lines();
t.check("an event is one JSON line in journal/<today>.jsonl", ls.length === 1 && ls[0].kind === "voice" && ls[0].what === "noise" && ls[0].ms === 420);
t.check("`at` is filled in as an ISO time", typeof ls[0].at === "string" && !Number.isNaN(Date.parse(ls[0].at)));
t.check("the file is private (0600)", (statSync(dayFile()).mode & 0o777) === 0o600, (statSync(dayFile()).mode & 0o777).toString(8));

// ---- clipping and secrets ---------------------------------------------------------------------------------------------------------------
const long = "fix the login screen ".repeat(100);
J.jot({ kind: "repeat", text: long, earlier: "api_key=sk-abcdef1234567890 and password: hunter22 please", score: 0.9 });
ls = lines();
const rp = ls.at(-1);
t.check("text is clipped to JOURNAL_TEXT_MAX", rp.text.length <= JOURNAL_TEXT_MAX && rp.text.endsWith("…"), String(rp.text.length));
t.check("keys and passwords are hidden", !rp.earlier.includes("sk-abcdef") && !rp.earlier.includes("hunter22") && rp.earlier.includes("[hidden]"), rp.earlier);
J.jot({ kind: "proof", fails: ["a".repeat(1000)], warns: [] });
t.check("strings inside arrays are clipped too", lines().at(-1).fails[0].length <= JOURNAL_TEXT_MAX);
J.jot({ kind: "crash", where: "runtime", message: "boom", stack: "Error: boom\n    at x (/a.js:1:1)\n".repeat(50) });
t.check("a stack is clipped to one short line", lines().at(-1).stack.length <= JOURNAL_TEXT_MAX && !lines().at(-1).stack.includes("\n"));

// ---- pruning ----------------------------------------------------------------------------------------------------------------------------
const jdir = join(state, "journal");
const dayAgo = (n) => { const d = new Date(); return J.localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() - n)); };
writeFileSync(join(jdir, `${dayAgo(JOURNAL_KEEP_DAYS)}.jsonl`), "{}\n");
writeFileSync(join(jdir, `${dayAgo(JOURNAL_KEEP_DAYS + 40)}.jsonl`), "{}\n");
writeFileSync(join(jdir, `${dayAgo(JOURNAL_KEEP_DAYS - 1)}.jsonl`), "{}\n");
writeFileSync(join(jdir, "notes.txt"), "keep me");
const gone = J.pruneJournal(state);
const left = readdirSync(jdir);
t.check("files older than JOURNAL_KEEP_DAYS are deleted", gone === 2 && !left.includes(`${dayAgo(JOURNAL_KEEP_DAYS)}.jsonl`), `gone ${gone}`);
t.check("the last JOURNAL_KEEP_DAYS days and other files stay", left.includes(`${dayAgo(JOURNAL_KEEP_DAYS - 1)}.jsonl`) && left.includes(`${today}.jsonl`) && left.includes("notes.txt"));
t.check("pruning a missing folder does not throw", J.pruneJournal(join(out, "nowhere")) === 0);

// ---- disk full -----------------------------------------------------------------------------------------------------------------------------
let calls = 0;
J._setAppend(() => { calls++; const e = new Error("ENOSPC: no space left on device, write"); e.code = "ENOSPC"; throw e; });
let threw = false;
try { for (let i = 0; i < 50; i++) J.jot({ kind: "voice", what: "echo" }); } catch { threw = true; }
t.check("a full disk never throws into the caller", !threw);
t.check("after one failed write the journal pauses (no retry storm)", calls === 1, `${calls} tries`);
t.check("the failure is logged once", logs.filter((l) => l.includes("ENOSPC")).length === 1, logs.join(" | "));
J._setAppend((file, text) => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); });
threw = false;
try { J.initJournal(state, () => { throw new Error("the log is broken too"); }); J.jot({ kind: "voice", what: "echo" }); } catch { threw = true; }
t.check("even a throwing log function and a broken writer do not throw", !threw);
J._setAppend();
J.initJournal(state, (l) => logs.push(l));
const before = lines().length;
J.jot({ kind: "voice", what: "cut_off" });
t.check("after the disk is fine again (new start) it writes", lines().length === before + 1);

// ---- reader --------------------------------------------------------------------------------------------------------------------------------
writeFileSync(join(jdir, `${dayAgo(2)}.jsonl`), [
  JSON.stringify({ at: "2026-11-24T10:00:00.000Z", kind: "turn", status: "complete", ms: 10 }),
  "not json at all",
  '{"at":"2026-11-24T10:00:01.000Z","kind":"turn","status":"fai', // torn line (a crash mid-write)
  JSON.stringify({ kind: "turn" }), // no at
  JSON.stringify([1, 2]),
  "",
  JSON.stringify({ at: "2026-11-24T10:00:02.000Z", kind: "voice", what: "echo" }),
].join("\n"));
const two = J.readJournal(state, dayAgo(2));
t.check("readJournal skips bad, torn and incomplete lines", two.length === 2 && two[0].kind === "turn" && two[1].what === "echo", JSON.stringify(two));
const range = J.readJournal(state, dayAgo(3), today);
t.check("readJournal reads a day range, oldest day first", range.length === two.length + lines().length && range[0].kind === "turn" && range.at(-1).what === "cut_off");
t.check("readJournal accepts Date objects", J.readJournal(state, new Date()).length === lines().length);
t.check("readJournal of a missing folder is empty", J.readJournal(join(out, "nowhere"), today).length === 0);

// ---- cues ---------------------------------------------------------------------------------------------------------------------------------
const cues = [
  ["it is still not working", "still not working"], ["the login doesn't work", "not working"], ["do it again please", "again"],
  ["phir se same error aa raha hai", "phir se"], ["yeh galat hai bhai", "galat"], ["नहीं, ऐसा नहीं", "नहीं"], ["यह गलत है", "गलत"],
  ["फिर से वही गलती", "फिर से"], ["nahi yaar", "nahi"], ["abhi bhi crash ho raha hai", "abhi bhi"],
];
for (const [text, want] of cues) t.check(`repeat cue: "${text}" -> ${want}`, J.repeatCue(text) === want, String(J.repeatCue(text)));
for (const text of ["add a dark mode toggle to settings", "against the wall", "the main page", "galaxy theme", "this should not happen when the user does not have an account set up yet nahi"]) {
  t.check(`no repeat cue in "${text.slice(0, 40)}"`, J.repeatCue(text) === undefined, String(J.repeatCue(text)));
}
const complaints = [["I told you to use the blue button", "I told you"], ["like I said, use pnpm", "I told you"], ["maine pehle bataya tha", "pehle bataya"], ["bola tha na port 3000", "pehle bataya"], ["मैंने पहले बताया था", "पहले बताया"], ["तुम भूल गए", "पहले बताया"]];
for (const [text, want] of complaints) t.check(`recall complaint: "${text}" -> ${want}`, J.recallComplaint(text) === want, String(J.recallComplaint(text)));
t.check("no complaint in an ordinary message", J.recallComplaint("tell me about the build") === undefined);
t.check("similarity: same request two ways is close", J.similarity("fix the login screen crash on android", "the login screen crash on android, fix it") >= J.REPEAT_SCORE);
t.check("similarity: Devanagari words count", J.similarity("लॉगिन स्क्रीन क्रैश ठीक करो", "लॉगिन स्क्रीन क्रैश ठीक करो ना") >= J.REPEAT_SCORE);
t.check("similarity: short messages never match", J.similarity("ok", "ok") === 0 && J.similarity("yes do it", "yes do it") === 0);
const r1 = J.repeatOf("fix the login screen crash on android", ["add dark mode", "fix the login screen crash on android please"]);
t.check("repeatOf finds the close earlier message", r1 && r1.score >= J.REPEAT_SCORE && r1.earlier.startsWith("fix the login"), JSON.stringify(r1));
t.check("repeatOf only looks at the last 5", J.repeatOf("fix the login screen crash on android", ["fix the login screen crash on android", "a b c d", "e f g h", "i j k l", "m n o p", "q r s t"]) === undefined);
t.check("repeatOf with only a cue gives the cue", J.repeatOf("still not working", ["build the app"])?.cue === "still not working");
t.check("repeatOf of a new request is nothing", J.repeatOf("add a settings page for notifications", ["fix the login screen crash"]) === undefined);

// ---- failing commands and loops ---------------------------------------------------------------------------------------------------------------
let n0 = lines().length;
for (let i = 0; i < 4; i++) J.jotFailedCommand({ chatId: "loopchat", cmd: "npm test", exit: 1, tail: "a\nb\nc\nd\nFAIL x" });
let cmdLines = lines().slice(n0);
t.check("every failing command is a command event", cmdLines.filter((e) => e.kind === "command" && !e.loop).length === 4);
t.check("a loop event once, at the 3rd failure", cmdLines.filter((e) => e.loop).length === 1 && cmdLines.filter((e) => e.loop)[0].loop === 3);
t.check("the command tail is the last 3 lines", cmdLines[0].tail === "c d FAIL x", cmdLines[0].tail);
n0 = lines().length;
J.commandPassed("loopchat", "npm test");
for (let i = 0; i < 2; i++) J.jotFailedCommand({ chatId: "loopchat", cmd: "npm test", exit: 1 });
t.check("a passing run starts the count again", lines().slice(n0).filter((e) => e.loop).length === 0);

// ---- window errors ----------------------------------------------------------------------------------------------------------------------------
n0 = lines().length;
const t0 = Date.now();
const firstTwo = [J.jotWindowError("TypeError: x is undefined", "at a.js", t0), J.jotWindowError("TypeError: x is undefined", "at a.js", t0 + 10)];
for (let i = 0; i < 20; i++) J.jotWindowError(`err ${i}`, undefined, t0 + 20);
const win = lines().slice(n0);
t.check("the same window error is written once", firstTwo[0] === true && firstTwo[1] === false);
t.check("at most 10 window errors a minute", win.length === 10 && win.every((e) => e.kind === "crash" && e.where === "window"), String(win.length));

// ---- hooks through a real TurnManager ---------------------------------------------------------------------------------------------------------------
const proj = join(out, "proj");
mkdirSync(proj, { recursive: true });
const ws = { id: "w1", name: "Shop", path: proj };
const chats = new ChatStore(join(out, "turnstate"));
const ledger = new LedgerStore(join(out, "turnstate"));
let script = async () => {};
const workerChats = new Set();
const engine = { id: "claude-code", run: (input, onDelta, host) => script(input, onDelta, host) };
const tm = new TurnManager({
  engine: () => engine, workspace: (id) => (id === ws.id ? ws : undefined), chats, defaultMode: () => "auto", rootOf: () => proj,
  broadcast: () => {}, log: () => {}, ledger, doneCheckOn: () => true, noAsk: (c) => (workerChats.has(c.id) ? "the voice agent reads the reply" : undefined),
  memory: { prompt: () => "- [rule] use pnpm\n- Login: the login uses OAuth\n- Deploy: fly.io", saveDraft: () => {} },
});
const chat = chats.create(ws.id, "auto", { engine: "claude-code", model: "opus" });
const run = async (text, fn) => { script = fn; const r = tm.submit(ws.id, chat.id, text); await tm.whenDone(r.turn_id); await new Promise((res) => setTimeout(res, 50)); return r.turn_id; };
const since = () => { const n = lines().length; return () => lines().slice(n); };

let take = since();
const turn1 = await run("fix the login screen crash on android", async (input, onDelta, host) => {
  host.setEngineState({ usage: { input_tokens: 1000, output_tokens: 200, cached_tokens: 500, reported_at: new Date().toISOString() } });
  host.toolStart({ call_id: "c1", tool: "Bash", summary: "Run npm test", detail: "npm test" }, false);
  host.toolEnd("c1", { output: "FAIL login.test.ts\n(exit 1)", is_error: true });
  onDelta("I fixed it and tested it, all tests pass.");
});
let got = take();
const te = got.find((e) => e.kind === "turn");
t.check("turn end: one turn event, complete, with ms, engine and model", te && te.status === "complete" && te.turn_id === turn1 && te.engine === "claude-code" && te.model === "opus" && typeof te.ms === "number", JSON.stringify(te));
t.check("turn end: tokens from the engine's usage", te && te.tokens_in === 1500 && te.tokens_out === 200, JSON.stringify(te));
t.check("recall: notes given to the message are counted", got.find((e) => e.kind === "recall")?.recalled === 3, JSON.stringify(got.find((e) => e.kind === "recall")));
t.check("command: the failing npm test is recorded", got.some((e) => e.kind === "command" && e.cmd === "npm test" && e.exit === 1 && e.chat_id === chat.id));
const pe = got.find((e) => e.kind === "proof");
t.check("proof: the done check result is recorded", pe && pe.fails.includes("still_failing") && pe.chat_id === chat.id, JSON.stringify(pe));

take = since();
await run("the login screen crash on android, fix it. I told you this before", async (input, onDelta, host) => {
  host.setEngineState({ usage: { input_tokens: 1800, output_tokens: 260, cached_tokens: 700, reported_at: new Date().toISOString() } });
  host.toolStart({ call_id: "c2", tool: "Bash", summary: "Run npm test", detail: "npm test" }, false);
  host.toolEnd("c2", { output: "FAIL\n(exit 1)", is_error: true });
  onDelta("Working on it");
});
got = take();
t.check("repeat: a message close to an earlier one is recorded", got.some((e) => e.kind === "repeat" && e.score >= J.REPEAT_SCORE && e.earlier.startsWith("fix the login")), JSON.stringify(got.filter((e) => e.kind === "repeat")));
t.check("recall: 'I told you' is a complaint", got.find((e) => e.kind === "recall")?.complaint === "I told you");
t.check("turn tokens are this turn's share of the session", got.find((e) => e.kind === "turn")?.tokens_in === 1000 && got.find((e) => e.kind === "turn")?.tokens_out === 60, JSON.stringify(got.find((e) => e.kind === "turn")));

take = since();
await run("phir se try karo", async (input, onDelta, host) => {
  host.toolStart({ call_id: "c3", tool: "Bash", summary: "Run npm test", detail: "npm test" }, false);
  host.toolEnd("c3", { output: "FAIL\n(exit 1)", is_error: true });
  onDelta("Read 40 files.\n\n_(Stopped after 25 steps. Send another message to continue.)_");
});
got = take();
t.check("turn end: 'Stopped after N steps' is step_limit", got.find((e) => e.kind === "turn")?.status === "step_limit");
t.check("repeat: Hinglish cue 'phir se'", got.some((e) => e.kind === "repeat" && e.cue === "phir se"));
t.check("command loop: the 3rd failure of npm test in the chat", got.some((e) => e.kind === "command" && e.loop === 3));

take = since();
await run("add a settings page for notifications", async () => { throw new Error("engine crashed: 500"); });
got = take();
const tf = got.find((e) => e.kind === "turn");
t.check("turn end: failed, with the error", tf?.status === "failed" && tf.error.includes("engine crashed"), JSON.stringify(tf));
t.check("a new request is not a repeat", !got.some((e) => e.kind === "repeat"));

// Interrupted (the person stopped it), and an approval that waited (approval_wait is > 2 min, so only "no event" is checked here).
take = since();
script = async (input, onDelta, host) => { onDelta("starting"); await new Promise((res) => input.signal.addEventListener("abort", res, { once: true })); };
const r5 = tm.submit(ws.id, chat.id, "build the release apk");
await new Promise((res) => setTimeout(res, 30));
tm.interrupt(r5.turn_id);
await tm.whenDone(r5.turn_id);
got = take();
t.check("turn end: interrupted", got.find((e) => e.kind === "turn")?.status === "interrupted");

// A voice agent's worker: its messages are the agent's briefs, not the person's words (no repeat, no recall); a hidden review chat: no turn line.
const wchat = chats.create(ws.id, "auto", { engine: "claude-code" });
workerChats.add(wchat.id);
take = since();
for (const text of ["fix the login screen crash on android", "fix the login screen crash on android again"]) {
  script = async (i, onDelta) => onDelta("ok");
  const r = tm.submit(ws.id, wchat.id, text);
  await tm.whenDone(r.turn_id);
}
got = take();
t.check("voice worker: no repeat or recall from the agent's briefs", !got.some((e) => e.kind === "repeat" || e.kind === "recall") && got.filter((e) => e.kind === "turn").length === 2, JSON.stringify(got.map((e) => e.kind)));
const rchat = chats.create(ws.id, "read", { engine: "codex" });
chats.setReview(rchat.id, { of: chat.id });
take = since();
script = async (i, onDelta) => onDelta("no findings");
const rr = tm.submit(ws.id, rchat.id, "review this diff", { event: true });
await tm.whenDone(rr.turn_id);
t.check("a hidden review chat writes no turn line", !take().some((e) => e.kind === "turn"));

// A journal that cannot write never breaks a turn.
J._setAppend(() => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); });
J.initJournal(state, () => {});
const tdisk = await run("one more", async (i, onDelta) => onDelta("done"));
J._setAppend();
t.check("a full disk does not break a turn", tm.history(chat.id).some((m) => m.turn_id === tdisk && m.role === "assistant" && m.status === "complete"));
J.initJournal(state, (l) => logs.push(l));

// ---- daily app log -----------------------------------------------------------------------------------------------------------------------------------
const ldir = join(out, "logs");
mkdirSync(ldir, { recursive: true });
// Old files from the size-based log: opscode.log last written 3 days ago, opscode.log.1 from 5 days ago.
const ago = (n, h = 12) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - n, h); };
writeFileSync(join(ldir, "opscode.log"), "old live lines\n");
utimesSync(join(ldir, "opscode.log"), ago(3), ago(3));
writeFileSync(join(ldir, "opscode.log.1"), "older lines\n");
utimesSync(join(ldir, "opscode.log.1"), ago(5), ago(5));
writeFileSync(join(ldir, `opscode-${L.localDay(ago(L.LOG_KEEP_DAYS))}.log`), "too old\n");
writeFileSync(join(ldir, `opscode-${L.localDay(ago(L.LOG_KEEP_DAYS - 1))}.log`), "just kept\n");
let clock = new Date();
const write = L.dailyLog(ldir, () => "Opscode test", () => clock);
write("first line today");
let names = readdirSync(ldir);
t.check("log: opscode.log is today's file", readFileSync(join(ldir, "opscode.log"), "utf8").includes("first line today") && !readFileSync(join(ldir, "opscode.log"), "utf8").includes("old live lines"));
t.check("log: the old opscode.log went to its day", readFileSync(join(ldir, `opscode-${L.localDay(ago(3))}.log`), "utf8").includes("old live lines"));
t.check("log: the old opscode.log.1 went to its day", !names.includes("opscode.log.1") && readFileSync(join(ldir, `opscode-${L.localDay(ago(5))}.log`), "utf8").includes("older lines"));
t.check("log: day files older than 14 days are deleted, the rest kept", !names.includes(`opscode-${L.localDay(ago(L.LOG_KEEP_DAYS))}.log`) && names.includes(`opscode-${L.localDay(ago(L.LOG_KEEP_DAYS - 1))}.log`));
t.check("log: a session header is written", readFileSync(join(ldir, "opscode.log"), "utf8").includes("Opscode test"));
const todayName = `opscode-${L.localDay(clock)}.log`;
clock = new Date(clock.getFullYear(), clock.getMonth(), clock.getDate() + 1, 0, 5);
write("first line tomorrow");
names = readdirSync(ldir);
t.check("log: at midnight today's lines move to opscode-<day>.log", names.includes(todayName) && readFileSync(join(ldir, todayName), "utf8").includes("first line today"));
t.check("log: opscode.log starts again for the new day", readFileSync(join(ldir, "opscode.log"), "utf8").includes("first line tomorrow") && !readFileSync(join(ldir, "opscode.log"), "utf8").includes("first line today"));
let threwLog = false;
try { L.dailyLog(join("/dev/null", "nope"), () => "x")("line"); } catch { threwLog = true; }
t.check("log: an unwritable folder never throws", !threwLog);

rmSync(out, { recursive: true, force: true });
process.exit(t.finish());
