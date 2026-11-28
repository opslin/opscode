// Self-improve part 2: the daily report "What Opscode missed today" (src/runtime/report.ts). No app, no build: report.ts is
// bundled into a temp folder and run against fixture state folders. Checks:
//   - counts from the ledger and chats alone (no journal): finished / failed / interrupted / step-limit, a "running" turn that
//     died, repeats (near copy and cue words, Hindi/Hinglish), "I told you before", proof cards, failing commands and a loop,
//     a worker left with open plan steps, average wait, the quality score
//   - local-date bucketing (IST): a turn at 20:00Z belongs to the next day
//   - hidden chats (review / voice brain) and Opscode-written lines (worker briefs, hand-off packs) are not counted
//   - the proof check re-run on a finished turn with no saved card
//   - the 7-day comparison (days with data only)
//   - grouping: same failing command together, one proof group counted per reply, examples from real chats with ids
//   - the journal wins per kind and day when it has events; voice/crash are null without a journal file, 0 with one
//   - an empty state folder works; the AI step: skipped cleanly when off, items parsed, failures turned into a reason, prompt clipped
//   - report.ts writes nothing (no write API in it)
// Then a read-only run against the real runtime folder, printing today's report (skipped when the folder is missing).
process.env.TZ = "Asia/Kolkata";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { reporter } from "./lib/harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const t = reporter();
const out = mkdtempSync(join(tmpdir(), "report-test-"));
await build({ entryPoints: { report: join(root, "src/runtime/report.ts") }, bundle: true, platform: "node", format: "esm", outdir: out, logLevel: "silent", outExtension: { ".js": ".mjs" } });
const R = await import(join(out, "report.mjs"));

// ---- fixture -------------------------------------------------------------------------------------------------------------
const D = "2026-11-20";
const NOW = new Date("2026-11-20T12:30:00Z"); // 18:00 IST
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const C1 = id(1), C2 = id(2), C3 = id(3), C4 = id(4), C5 = id(5), C6 = id(6);
const project = join(out, "shop");
mkdirSync(join(project, "src"), { recursive: true });
writeFileSync(join(project, "package.json"), JSON.stringify({ scripts: { test: "node test.js" } }));

function makeState(dir) {
  mkdirSync(join(dir, "ledger"), { recursive: true });
  mkdirSync(join(dir, "chats"), { recursive: true });
  const meta = (cid, title, extra = {}) => ({ id: cid, workspace_id: "w1", title, mode: "auto", created_at: "2026-11-10T00:00:00Z", updated_at: "2026-11-20T00:00:00Z", ...extra });
  writeFileSync(join(dir, "workspaces.json"), JSON.stringify([{ id: "w1", name: "Shop", path: project, added_at: "2026-11-01T00:00:00Z" }]));
  writeFileSync(join(dir, "chats.json"), JSON.stringify([
    meta(C1, "Login fix"), meta(C2, "Payments"), meta(C3, "review", { review: { of: C1 } }), meta(C4, "Build APK"),
    meta(C5, "Voice talk", { voice_record: { sessions: 1 } }), meta(C6, "Dark theme"),
  ]));
  const turn = (tid, status, at, endAt, extra = {}) => ({ turn_id: tid, engine: "codex", model: "gpt-x", status, at, ...(endAt ? { ended_at: endAt } : {}), ...extra });
  const cmd = (c, ok, at, exit = ok ? 0 : 1, tail = ok ? "ok" : "Error: 2 tests failed") => ({ cmd: c, ok, exit, tail, engine: "codex", at });
  const ledger = (cid, o) => writeFileSync(join(dir, "ledger", `${cid}.json`), JSON.stringify({ version: 1, chat_id: cid, root: project, goal: "", decisions: [], user_messages: [], files_changed: [], files_read: [], commands: [], denied: [], turns: [], last_reply: "", updated_at: "x", ...o }));
  const chat = (cid, msgs) => writeFileSync(join(dir, "chats", `${cid}.json`), JSON.stringify(msgs));
  const u = (tid, text, extra = {}) => ({ role: "user", text, turn_id: tid, status: "complete", ...extra });
  const a = (tid, text, extra = {}) => ({ role: "assistant", text, turn_id: tid, status: "complete", parts: [{ kind: "text", text }], ...extra });

  // C1: the busy chat. Day D: t1 complete (with a red proof card), t2 failed, t3 step limit, t4 interrupted, t5 "running" long dead,
  // t0 at 20:00Z the evening before (= 01:30 IST on D), t9 at 19:00Z on D (= 00:30 IST next day: not D).
  ledger(C1, {
    turns: [
      turn("t0", "complete", "2026-11-19T20:00:00Z", "2026-11-19T20:01:00Z"),
      turn("t1", "complete", "2026-11-20T04:00:00Z", "2026-11-20T04:02:00Z"),
      turn("t2", "failed", "2026-11-20T05:00:00Z", "2026-11-20T05:00:30Z", { error: "Codex: rate limit reached (429) at 10:30" }),
      turn("t3", "complete", "2026-11-20T06:00:00Z", "2026-11-20T06:04:00Z"),
      turn("t4", "interrupted", "2026-11-20T07:00:00Z", "2026-11-20T07:00:10Z"),
      turn("t5", "running", "2026-11-20T08:00:00Z"),
      turn("t9", "complete", "2026-11-20T19:00:00Z", "2026-11-20T19:01:00Z"),
      turn("p1", "complete", "2026-11-19T05:00:00Z", "2026-11-19T05:01:00Z"),
      turn("p2", "failed", "2026-11-17T05:00:00Z", "2026-11-17T05:01:00Z", { error: "Codex: rate limit reached (429) at 09:10" }),
    ],
    commands: [
      cmd("/bin/zsh -lc \"npm test\"", false, "2026-11-20T04:00:30Z"),
      cmd("npm test", false, "2026-11-20T04:01:00Z"),
      cmd("npm test", false, "2026-11-20T04:01:30Z"),
      cmd("ls src", true, "2026-11-20T04:01:40Z"),
      cmd("flutter build apk", false, "2026-11-19T05:00:30Z", 1, "Failed to update packages."),
    ],
  });
  chat(C1, [
    u("t0", "Fix the login button on the home screen please"), a("t0", "Done."),
    u("t1", "Fix the login button on the home screen please, it still breaks"), a("t1", "Fixed and tested.", { parts: [{ kind: "text", text: "Fixed" }, { kind: "check", items: [{ level: "fail", text: "Still failing: `npm test` (exit 1). Error: 2 tests failed" }, { level: "fail", text: "Still failing: `npm run lint` (exit 2). 3 problems" }, { level: "warn", text: "Review by Codex: src/a.ts — something" }] }] }),
    u("t2", "phir se galat hai, button kaam nahi kar raha"), a("t2", "", { status: "failed", error: "Codex: rate limit reached (429) at 10:30" }),
    u("t3", "I told you before, use the dark theme colours"), a("t3", "Working…\n\n_(Stopped after 25 steps. Send another message to continue.)_"),
    u("t3", "Your plan still has 2 open steps: continue", { event: true }),
    u("t4", "ok"), a("t4", "", { status: "interrupted" }),
    u("t5", "<handoff fresh=\"true\">This continues earlier work again</handoff>"),
    u("gone", "This message's turn is no longer in the ledger"),
    u("t9", "Fix the login button on the home screen please"), a("t9", "Done."),
    u("p1", "Add a logout button"), a("p1", "Done."),
  ]);
  // C2: a finished turn with no saved card: the proof check is run again (code changed, "tested" claimed, nothing ran).
  ledger(C2, {
    turns: [turn("s1", "complete", "2026-11-20T09:00:00Z", "2026-11-20T09:03:00Z")],
    files_changed: [{ path: "src/pay.ts", count: 1, engine: "codex", at: "2026-11-20T09:01:00Z" }],
    plan: { steps: [{ step: "Add payments", status: "done" }, { step: "Write the refund screen", status: "pending" }], by: "codex", at: "x" },
  });
  chat(C2, [u("s1", "Add the payment API"), a("s1", "Added the payment API. All tests pass, verified.")]);
  // C3: a hidden review chat: nothing counts.
  ledger(C3, { turns: [turn("r1", "failed", "2026-11-20T09:00:00Z", "2026-11-20T09:00:05Z", { error: "review broke" })] });
  chat(C3, [u("r1", "Review this again please, again"), a("r1", "", { status: "failed" })]);
  // C4: a worker chat (first message is a voice-agent brief): its "again" is not the person.
  ledger(C4, { turns: [turn("w1", "complete", "2026-11-20T10:00:00Z", "2026-11-20T10:01:00Z"), turn("w2", "complete", "2026-11-20T10:02:00Z", "2026-11-20T10:03:00Z")] });
  chat(C4, [u("w1", "Goal: build the APK. Done when: the file exists."), a("w1", "Built."), u("w2", "Build it again, it failed again"), a("w2", "Built.")]);
  // C5 (saved voice chat) marks C6 as a worker; C6's "again" is the agent's.
  ledger(C6, { turns: [turn("v1", "complete", "2026-11-20T11:00:00Z", "2026-11-20T11:01:00Z")] });
  chat(C5, [u("x", "dark theme banao", { voice: { lang: "mix" } }), a("x", "", { worker: { id: "wk1", chat_id: C6, title: "Dark theme" } })]);
  chat(C6, [u("v1", "Try the dark theme again with the new colours"), a("v1", "Done.")]);
}

const S1 = join(out, "state1");
makeState(S1);

// ---- 1. ledger + chats only ----------------------------------------------------------------------------------------------
const r = await R.buildReport(S1, { date: D, now: NOW });
const m = r.today;
t.check("no journal: every kind rebuilt or none", r.sources.journal_days === 0 && r.sources.used.turn === "rebuilt" && r.sources.used.voice === "none", JSON.stringify(r.sources.used));
// D turns: C1 t0,t1,t2,t3,t4,t5 (6) + C2 s1 + C4 w1,w2 + C6 v1 = 10. C3 hidden, t9 next day.
t.check("turn total (IST day, hidden chat out, next-day turn out)", m.turns.total === 10, JSON.stringify(m.turns));
t.check("statuses split: 7 complete, 1 failed, 2 interrupted (one dead 'running'), 1 step limit", m.turns.complete === 6 && m.turns.failed === 1 && m.turns.interrupted === 2 && m.turns.step_limit === 1, JSON.stringify(m.turns));
t.check("buckets add up to the total", m.turns.complete + m.turns.failed + m.turns.interrupted + m.turns.step_limit === m.turns.total);
t.check("repeats: near copy + 'phir se/galat' (worker and hand-off lines not counted)", m.repeats === 2, `repeats=${m.repeats}`);
t.check("'I told you before' counted", m.recall_complaints === 1);
// t1: the saved card. Re-checked (no card): t0 (flutter build still failing from the day before, as doneCheck sees it), s1 ("tested"
// with nothing run, tests not run after the edit), and w1, w2, v1 (clean). t3 ended at the step limit, so it is not "done".
t.check("unproven: the saved red card + 2 re-checked turns", m.unproven === 3 && m.unproven_red === 3, `unproven=${m.unproven} red=${m.unproven_red}`);
t.check("re-check ran on the 5 finished turns with no card", r.sources.rechecked === 5 && r.sources.notes.some((n) => /5 finished turns/.test(n)), `rechecked=${r.sources.rechecked}`);
const s1 = (await R.buildReport(S1, { date: D, now: NOW, maxGroups: 50 })).groups.filter((x) => x.examples.some((e) => e.chat_id === C2) && x.kind === "proof").map((x) => x.title);
t.check("re-check on s1 finds 'tested' claimed and tests not run", s1.includes("Said \"tested\" with nothing run") && s1.includes("Code changed, tests not run after the last edit"), JSON.stringify(s1));
const r0 = await R.buildReport(S1, { date: D, now: NOW, recheck: false });
t.check("recheck off: only the saved card counts", r0.today.unproven === 1 && r0.sources.rechecked === 0);
t.check("failing commands 3 (wrapped and plain npm test) and one loop", m.failing_commands === 3 && m.command_loops === 1, `fail=${m.failing_commands} loops=${m.command_loops}`);
t.check("commands run counted from the ledger (4 on D)", m.commands_run === 4, `run=${m.commands_run}`);
t.check("worker stopped with open plan steps", m.workers_stopped === 1);
t.check("voice errors and crashes unknown (null), not zero", m.voice_errors === null && m.crashes === null);
// waits of finished turns on D: t0 60s, t1 120s, t3 240s, s1 180s, w1 60s, w2 60s, v1 60s => 780/7
t.check("average wait of finished turns", m.avg_wait_ms === Math.round(780_000 / 7), `avg=${m.avg_wait_ms}`);
t.check("score is a number in 0..100", typeof m.score === "number" && m.score >= 0 && m.score <= 100, `score=${m.score}`);
t.check("undated message counted", r.sources.undated === 1, `undated=${r.sources.undated}`);

// 7-day comparison: D-1 has p1 (complete) and the flutter failure; D-3 has p2 (failed). t0 belongs to D (IST).
t.check("7-day average over the 2 days with data", r.prev7.days === 2 && r.prev7.avg.turns.total === 1 && r.prev7.avg.turns.failed === 0.5, JSON.stringify(r.prev7.avg.turns));
t.check("7-day failing commands avg", r.prev7.avg.failing_commands === 0.5, String(r.prev7.avg.failing_commands));

// Grouping and examples.
const g = (pred) => r.groups.find(pred);
const loop = g((x) => x.title.startsWith("Same failing command repeated"));
const npm = g((x) => x.title.startsWith("Command failed: `npm test`"));
t.check("the same command grouped though one was wrapped in zsh -lc", npm?.count === 3, JSON.stringify(npm));
t.check("a loop group with an example", !!loop && /failed 3 times/.test(loop.examples[0]?.line ?? ""));
const proof = g((x) => x.kind === "proof" && x.title.startsWith("Said done while"));
t.check("proof group: counted per reply (t1 has 2 lines, t0 one), review finding kept out", proof?.count === 2 && !r.groups.some((x) => x.kind === "proof_review"), JSON.stringify(proof));
const failed = g((x) => x.title.startsWith("Turn failed"));
t.check("failed turn group with the error line", failed?.count === 1 && /rate limit/.test(failed.examples[0]?.line ?? ""));
const rep = g((x) => x.kind === "repeat");
t.check("repeat examples carry chat id, title, project and the person's words", rep?.examples.length === 2 && rep.examples.every((e) => e.chat_id === C1 && e.chat_title === "Login fix" && e.project === "Shop" && e.line.startsWith('"')), JSON.stringify(rep?.examples));
t.check("groups ranked by count", r.groups.every((x, i) => i === 0 || r.groups[i - 1].count >= x.count));
t.check("every group has a stable id and at most 2 examples", r.groups.every((x) => /^g[0-9a-z]+$/.test(x.id) && x.examples.length <= 2));
const again = await R.buildReport(S1, { date: D, now: NOW });
t.check("group ids are stable between runs", JSON.stringify(again.groups.map((x) => x.id)) === JSON.stringify(r.groups.map((x) => x.id)));
t.check("payload is small", JSON.stringify(r).length < 12_000, `${JSON.stringify(r).length} bytes`);

// Markdown.
const md = R.reportMarkdown(r);
t.check("markdown has the numbers, the top problems and the score formula", /## What Opscode missed on 2026-11-20/.test(md) && /Top problems/.test(md) && /Score =/.test(md) && /no data/.test(md));
t.check("AI step off: no ai field and no AI line", r.ai === undefined && !/AI summary|Suggested fixes/.test(md));

// ---- 2. the journal wins where it has data ------------------------------------------------------------------------------
const S2 = join(out, "state2");
makeState(S2);
mkdirSync(join(S2, "journal"));
const j = (o) => JSON.stringify({ engine: "codex", ...o });
writeFileSync(join(S2, "journal", `${D}.jsonl`), [
  j({ at: "2026-11-20T04:00:00Z", kind: "turn", chat_id: C1, turn_id: "t1", status: "complete", ms: 1000 }),
  j({ at: "2026-11-20T05:00:00Z", kind: "turn", chat_id: C1, turn_id: "t2", status: "failed", ms: 3000, error: "boom" }),
  j({ at: "2026-11-20T05:00:00Z", kind: "turn", chat_id: C1, turn_id: "t2", status: "failed", ms: 3000, error: "boom" }), // a duplicate line
  j({ at: "2026-11-20T09:00:00Z", kind: "turn", chat_id: C3, turn_id: "r1", status: "failed", ms: 5, error: "review" }), // hidden chat
  j({ at: "2026-11-20T06:00:00Z", kind: "voice", what: "echo", detail: "heard itself" }),
  j({ at: "2026-11-20T06:01:00Z", kind: "voice", what: "echo", detail: "heard itself" }),
  j({ at: "2026-11-20T06:02:00Z", kind: "crash", where: "runtime", message: "ENOSPC: no space left on device, write" }),
  j({ at: "2026-11-20T04:02:00Z", kind: "proof", chat_id: C1, turn_id: "t1", fails: ["still_failing", "still_failing"], warns: [] }), // codes, as part 1 writes them
  j({ at: "2026-11-20T06:30:00Z", kind: "turn", chat_id: id(99), turn_id: "vb1", status: "failed", ms: 900, error: "Codex: model overloaded", voice: true }), // the voice brain
  j({ at: "2026-11-20T06:40:00Z", kind: "worker", what: "blocked", chat_id: C4, worker: "wk1", detail: "Docker is not running" }),
  "{ a torn line",
].join("\n") + "\n");
writeFileSync(join(S2, "journal", "2026-11-19.jsonl"), j({ at: "2026-11-19T05:00:00Z", kind: "turn", chat_id: C1, turn_id: "p1", status: "complete", ms: 500 }) + "\n");
const r2 = await R.buildReport(S2, { date: D, now: NOW, recheck: false });
// The journal's first line that day is 04:00Z: before it the rebuilt events count (t0 at 20:00Z the evening before = 01:30 IST),
// after it only the journal. The failing commands are all after 04:00Z and the journal has none: 0.
t.check("install day: rebuilt before the journal's first line, journal after", r2.sources.used.turn === "mixed" && r2.sources.used.command === "journal" && r2.sources.used.voice === "journal" && r2.sources.used.crash === "journal", JSON.stringify(r2.sources.used));
t.check("turns: journal t1 + t2 (duplicate line, hidden chat and voice brain dropped) + rebuilt t0", r2.today.turns.total === 3 && r2.today.turns.failed === 1 && r2.today.turns.complete === 2, JSON.stringify(r2.today.turns));
t.check("commands after the journal started come from the journal only", r2.today.failing_commands === 0 && r2.today.command_loops === 0);
t.check("voice errors: 2 voice events + 1 failed voice-brain turn; crashes 1", r2.today.voice_errors === 3 && r2.today.crashes === 1, `voice=${r2.today.voice_errors}`);
t.check("a failed voice-brain turn is its own group", r2.groups.some((x) => x.title.startsWith("Voice agent turn failed") && /overloaded/.test(x.examples[0]?.line ?? "")));
const jp = r2.groups.find((x) => x.kind === "proof" && x.title.startsWith("Said done while"));
t.check("journal proof codes: titled by code, example is the saved card's text, one per reply", jp?.count === 1 && jp.examples.some((e) => /^Still failing: `npm test`/.test(e.line)) && jp.examples.some((e) => /^Still failing: `npm run lint`/.test(e.line)), JSON.stringify(jp));
t.check("workers left with open plan steps still come from the ledger", r2.today.workers_stopped === 1 && r2.groups.some((x) => x.title === "Worker stopped before finishing"));
t.check("journal 'blocked' worker is its own group", r2.groups.some((x) => x.title.startsWith("Worker blocked") && /Docker/.test(x.examples[0]?.line ?? "")));
t.check("journal covers 2 days, noted", r2.sources.journal_days === 2 && r2.sources.notes.some((n) => /covers 2 of these 8 days/.test(n)));
t.check("a crash ranks as a high group with its message", r2.groups.some((x) => x.kind === "crash" && x.level === "high" && /ENOSPC/.test(x.examples[0]?.line ?? "")));
const r2y = await R.buildReport(S2, { date: "2026-11-19", now: NOW, recheck: false });
t.check("a journal day without voice events reports 0, not null", r2y.today.voice_errors === 0 && r2y.today.crashes === 0);

// ---- 3. an empty state folder -------------------------------------------------------------------------------------------
const S3 = join(out, "empty");
mkdirSync(S3);
const r3 = await R.buildReport(S3, { date: D, now: NOW });
t.check("empty folder: no throw, no turns, score null, no groups", r3.today.turns.total === 0 && r3.today.score === null && r3.groups.length === 0 && r3.prev7.days === 0);
t.check("empty folder markdown", /No problems found/.test(R.reportMarkdown(r3)));
let threw = false;
try { await R.buildReport(S3, { date: "20-11-2026" }); } catch { threw = true; }
t.check("a bad date is refused", threw);

// ---- 4. the AI step -----------------------------------------------------------------------------------------------------
let sent = null;
const good = async (system, user) => { sent = { system, user }; return `Here you go:\n{"items":[{"group":"${r.groups[0].id}","problem":"npm test keeps failing","cause":"the login test in test.js","fix":"fix the test"},{"problem":"x","cause":"y","fix":"z"},{"problem":"","cause":"","fix":""}]}`; };
const ai = await R.aiSummary(r, good, { by: "fake" });
t.check("AI items parsed (empty one dropped), group id kept only when real", ai.items.length === 2 && ai.items[0].group === r.groups[0].id && ai.items[1].group === undefined && ai.by === "fake");
t.check("AI prompt carries the numbers and groups, and says the examples are data", /Turns 10/.test(sent.user) && sent.user.includes(r.groups[0].id) && /DATA/.test(sent.system));
const big = { ...r, groups: Array.from({ length: 10 }, (_, i) => ({ ...r.groups[0], id: `g${i}`, examples: [{ chat_title: "x".repeat(300), project: "p", at: "x", line: "y".repeat(5000) }] })) };
t.check("AI prompt clipped", R.aiPrompt(big).length <= 6000, `${R.aiPrompt(big).length}`);
const bad = await R.aiSummary(r, async () => "sorry, I cannot");
t.check("unreadable answer -> no items, a reason", bad.items.length === 0 && /expected form/.test(bad.error));
const boom = await R.aiSummary(r, async () => { throw new Error("401 bad key"); });
t.check("model error -> no items, the reason", boom.items.length === 0 && /401/.test(boom.error));
const slow = await R.aiSummary(r, (_s, _u, signal) => new Promise((_res, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")))), { timeoutMs: 50 });
t.check("slow model -> times out cleanly", slow.items.length === 0 && /too long/.test(slow.error));
const none = await R.aiSummary(r3, good);
t.check("nothing to summarize -> no model call needed", none.items.length === 0 && /nothing/.test(none.error));
const withAi = R.reportMarkdown({ ...r, ai });
t.check("markdown shows the AI items", /Suggested fixes \(by fake\)/.test(withAi) && /npm test keeps failing/.test(withAi));

// ---- 5. read only ---------------------------------------------------------------------------------------------------------
const src = readFileSync(join(root, "src/runtime/report.ts"), "utf8");
t.check("report.ts has no write API", !/\b(writeFile|writeFileSync|appendFile|mkdir|mkdirSync|rmSync|unlink|rename|ensurePrivateDir|writeJsonAtomic)\b/.test(src.replace(/^\s*\/\/.*$/gm, "")));

// ---- 6. the real data, read only ------------------------------------------------------------------------------------------
const real = join(homedir(), "Library/Application Support/Opscode/runtime");
if (existsSync(real) && !process.env.NO_REAL) {
  delete process.env.TZ; // the person's own time zone for the real run
  const t0 = Date.now();
  const rr = await R.buildReport(real, {});
  console.log(`\n---- real report (read only, ${Date.now() - t0} ms, ${JSON.stringify(rr).length} bytes) ----\n`);
  console.log(R.reportMarkdown(rr));
  t.check("real report built", typeof rr.today.turns.total === "number");
} else console.log("\n(real runtime folder not found: real run skipped)");

rmSync(out, { recursive: true, force: true });
process.exit(t.finish());
