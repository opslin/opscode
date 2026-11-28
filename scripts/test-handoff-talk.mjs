// Docs/caching-plan.md Step 2b and the router fixes of docs/self-improve-v2-plan.md. No app, no build: the sources are bundled
// into a temp folder. Fake engines, no model is called. Checks:
//   - Saver never picks Opus; a fix never stays on Opus; a level's Opus-chats-per-day limit is counted
//   - failures that are not broken work (a probe, a blocked command) do not count; tests, builds and deploys still do
//   - the librarian: questions parsed, answers quoted from the record, the second model's quote checked against the record
//   - through a real TurnManager: a planning turn ends at the first edit; the step goes to the cheaper model; that worker
//     asks its questions first and gets answers; the journal records the hand-off and what each turn cost
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { reporter, sleep } from "./lib/harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const t = reporter();
const out = mkdtempSync(join(tmpdir(), "handoff-test-"));
await build({
  entryPoints: { journal: join(root, "src/runtime/journal.ts"), turns: join(root, "src/runtime/turns.ts"), chats: join(root, "src/runtime/chats.ts"), ledger: join(root, "src/runtime/ledger.ts"), router: join(root, "src/runtime/router.ts"), talk: join(root, "src/runtime/handoffTalk.ts") },
  bundle: true, splitting: true, platform: "node", format: "esm", outdir: out, logLevel: "silent", external: ["sherpa-onnx-node", "node-pty", "ws", "electron"], outExtension: { ".js": ".mjs" },
});
const J = await import(join(out, "journal.mjs"));
const R = await import(join(out, "router.mjs"));
const H = await import(join(out, "talk.mjs"));
const { TurnManager, startsBuilding } = await import(join(out, "turns.mjs"));
const { ChatStore } = await import(join(out, "chats.mjs"));
const { LedgerStore, countsAsFailure } = await import(join(out, "ledger.mjs"));

// ---- router ------------------------------------------------------------------------------------------------------------------------
const free = { codexForBuild: false, codexModelIds: [], opusBlocked: false };
const big = "Please plan the whole app: payments, login, database migration and deploy. Add tests too, and make the APK.";
const plan = R.decide({ text: big, openErrors: 0, lastCheckRed: false, hasHistory: false });
let c = R.chooseModel("saver", plan, free);
t.check("saver: a big plan runs on Sonnet, not Opus, and says so", plan.tier === "opus" && c.model === "claude-sonnet-5-5" && c.tier === "frontier" && /Saver/.test(c.note ?? ""), JSON.stringify(c));
t.check("max: the same plan is still Opus", R.chooseModel("max", plan, free).model === "claude-opus-5-5");
const fix = R.decide({ text: "still not working", openErrors: 0, lastCheckRed: false, hasHistory: true, lastTier: "opus" });
t.check("a fix after an Opus turn does not go back to Opus", fix.role === "fix" && fix.tier === "frontier", JSON.stringify(fix));
t.check("balanced: the 5th Opus chat of a day runs on Sonnet", R.chooseModel("balanced", plan, { ...free, opusToday: 4 }).model === "claude-sonnet-5-5" && R.chooseModel("balanced", plan, { ...free, opusToday: 3 }).model === "claude-opus-5-5");

// ---- which failures count (the first three are the ones that kept chat f45a1d72 in "fix" on Opus) ---------------------------------------
const falseOnes = [
  { cmd: "ls -d ~/.gradle/caches/9.3.1/transforms/a3c7 && mv ~/.gradle/caches/9.3.1/transforms/a3c7 /tmp/old", tail: "Exit code 1\nls: /Users/me/.gradle/caches/9.3.1/transforms/a3c7: No such file or directory" },
  { cmd: 'grep -nE "What went wrong" -A3 /tmp/sellrun/vendor-build.log | head -8; du -sh ~/.gradle/caches/9.3.1/transforms 2>/dev/null', tail: "Exit code 1\n8:* What went wrong:\n9-An exception occurred" },
  { cmd: "sleep 240; tail -c 300 /tmp/sellrun/vendor-build.log; ls /tmp/sellrun/customer-build.log 2>/dev/null", tail: "<tool_use_error>Blocked: sleep 240 followed by: tail -c 300 … Do not chain" },
  { cmd: 'rg -n "a|b > c" src', tail: "" },
];
t.check("a probe that says no, and a command the tool blocked, are not failures", falseOnes.every((x) => !countsAsFailure(x)), JSON.stringify(falseOnes.map(countsAsFailure)));
const realOnes = [
  { cmd: "npm test", tail: "1 failing" }, { cmd: "flutter build apk 2>&1 | tail -5", tail: "BUILD FAILED" }, { cmd: "cd app && npm run build", tail: "error TS2304" },
  { cmd: "ssh deploy@server 'docker compose up -d'", tail: "Error" }, { cmd: "ls dist && npm test", tail: "dist\n1 failing" }, { cmd: "cat > out.txt <<'EOF'\nx\nEOF", tail: "permission denied" },
  { cmd: "find . -name x -delete", tail: "find: denied" }, { cmd: "echo $(npm test)", tail: "fail" }, { cmd: "ls x && npm test", tail: "x\nls: warning\nAssertionError" },
];
t.check("tests, builds, deploys and writes that fail still count", realOnes.every(countsAsFailure), JSON.stringify(realOnes.map(countsAsFailure)));
const led = new LedgerStore(join(out, "ledgerstate"));
led.turnStart("f1", { turn_id: "a", engine: "claude-code", text: "build it" });
falseOnes.forEach((x, i) => { led.toolStart("f1", { call_id: `c${i}`, tool: "Bash", summary: "Run x", detail: x.cmd }); led.toolEnd("f1", `c${i}`, { output: x.tail, is_error: true }); });
const view = led.get("f1");
t.check("the task record keeps the commands but reports none as still failing, so no 'fix' turn", view.commands.length === 4 && view.open_errors.length === 0 && R.decide({ text: "Build the customer APK", openErrors: view.open_errors.length, lastCheckRed: false, hasHistory: true, lastTier: "opus" }).role !== "fix", JSON.stringify(view.open_errors));

// ---- what ends a planning turn ------------------------------------------------------------------------------------------------------
const P = "/work/shop";
t.check("a code edit, a push or a delete starts building", startsBuilding({ tool: "Edit", summary: "Edit src/pay.ts" }, P) && startsBuilding({ tool: "write_file", summary: "Edit lib/a.dart" }, P) && startsBuilding({ tool: "Bash", summary: "Run git push", detail: "git push origin main" }, P) && startsBuilding({ tool: "Write", summary: `Write ${P}/a.ts` }, P));
t.check("a plan document, a note outside the project and a read do not", !startsBuilding({ tool: "Write", summary: "Write docs/pay-plan.md" }, P) && !startsBuilding({ tool: "Write", summary: "Write /Users/me/.claude/memory/x.json" }, P) && !startsBuilding({ tool: "Bash", summary: "Run rg", detail: "rg -n pay src" }, P) && !startsBuilding({ tool: "Read", summary: "Read src/pay.ts" }, P));

// ---- the librarian ----------------------------------------------------------------------------------------------------------------
t.check("questions: only Q: lines, at most 5; NONE gives none", H.parseQuestions("Sure.\nQ: Which Gradle cache folder failed?\n- Q2: why is the debug key used?\n3. **Q:** What price rule did the user ask for?").length === 3 && H.parseQuestions("NONE").length === 0 && H.parseQuestions(Array.from({ length: 9 }, (_, i) => `Q: question number ${i}`).join("\n")).length === 5);
const past = [
  { role: "user", text: "Release the APK. Sign it with the debug key, that is fine for now.", turn_id: "1", status: "complete" },
  { role: "assistant", text: "The Gradle transforms cache folder a3c7 was broken, so I cleared it and the vendor build passed.", turn_id: "1", status: "complete" },
];
const q1 = "Which Gradle cache folder was broken?";
const found = H.findInRecord([{ n: 2, who: "reply", text: past[1].text }], q1);
t.check("the search answers with a passage copied from the record", !!found && past[1].text.includes(found.quote) && found.n === 2, JSON.stringify(found));
t.check("…and finds nothing for words that are not there", !H.findInRecord([{ n: 2, who: "reply", text: past[1].text }], "Which payment provider handles refunds?"));
let asked = [];
let answers = await H.answerQuestions(past, [q1, "Why is the debug key used for signing?", "Which payment provider handles refunds?"], async (p) => { asked.push(p); return "A1: The user said it is fine for now.\nQUOTE1: Sign it with the debug key, that is fine for now.\nA2: Razorpay.\nQUOTE2: we use Razorpay for all refunds"; });
t.check("a plain question is quoted without the second model; 'why' and not-found ones go to it, once", answers[0].how === "quoted" && asked.length === 1 && /Why is the debug key/.test(asked[0]) && !asked[0].includes(`1. ${q1}`), JSON.stringify(answers.map((a) => a.how)));
t.check("its answer counts when the quote is in the record, and is thrown away when it is made up", answers[1].how === "escalated" && /fine for now/.test(answers[1].quote) && answers[2].how === "not_found", JSON.stringify(answers));
answers = await H.answerQuestions(past, ["Which payment provider handles refunds?"], async () => { throw new Error("no claude"); });
t.check("no second model: not found, and the note says not to guess", answers[0].how === "not_found" && /Do not guess/.test(H.formatAnswers(answers)));

// ---- end to end ---------------------------------------------------------------------------------------------------------------------
const state = join(out, "state");
const proj = join(out, "proj");
mkdirSync(proj, { recursive: true });
mkdirSync(state, { recursive: true });
J.initJournal(state, () => {});
const ws = { id: "w1", name: "Shop", path: proj };
const chats = new ChatStore(state);
const ledger = new LedgerStore(state);
const calls = [];
const usage = { claude: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write: 0 }, codex: { input_tokens: 0, output_tokens: 0, cached_tokens: 0 } };
const claude = { id: "claude-code", run: async (input, say, host) => {
  calls.push({ engine: "claude-code", model: host.chat.model, text: input.text });
  if (input.text.includes("You answer another worker's questions")) { say("A1: The user wants the debug key.\nQUOTE1: the debug key is fine"); return; }
  usage.claude = { input_tokens: usage.claude.input_tokens + 1200, output_tokens: usage.claude.output_tokens + 50, cached_tokens: usage.claude.cached_tokens + 9000, cache_write: usage.claude.cache_write + 1000 };
  host.setEngineState({ engine_session: "claude-1", usage: { ...usage.claude, context_tokens: 12_000, reported_at: new Date().toISOString() } });
  if (input.text.includes("planning only")) {
    say("Here is the plan. We sign with the debug key because the debug key is fine for this release.");
    // What the real task_checkpoint tool does: the sizes are only there.
    ledger.checkpoint(host.chat.id, { plan: [{ step: "Add the price rule", status: "pending", size: "normal" }, { step: "Build the APK", status: "pending", size: "normal" }] });
    host.toolStart({ call_id: "plan-edit", tool: "Edit", summary: "Edit src/price.ts" }, false);
    // Claude Code asks about the same call, is refused, and reports it: the card keeps Opscode's words.
    if (!(await host.askApproval("plan-edit"))) host.toolEnd("plan-edit", { output: "The user denied this action.", is_error: true, denied: true });
    if (!input.signal.aborted) say(" I kept building.");
  } else say("ok");
} };
let session = 0;
const codex = { id: "codex", run: async (input, say, host) => {
  calls.push({ engine: "codex", model: host.chat.model, text: input.text, handoff: !!input.handoff, session: host.chat.engine_session, mode: host.mode() });
  if (input.handoff) host.handoffSent("message", input.handoff.text.length);
  host.setEngineState({ engine_session: `codex-${++session}`, usage: { input_tokens: 800 * session, output_tokens: 10, cached_tokens: 100 * session, context_tokens: 7000, reported_at: new Date().toISOString() } });
  if (input.text.includes('"Q:"')) say("Q: Why do we sign with the debug key?"); else say("Step done.");
} };
const tm = new TurnManager({
  engine: (chat) => (chat.engine === "codex" ? codex : claude), workspace: (id) => (id === ws.id ? ws : undefined), chats, defaultMode: () => "auto", rootOf: () => proj,
  broadcast: () => {}, log: () => {}, ledger, doneCheckOn: () => false, autoContinue: () => 2,
  autoModel: { codexModelIds: () => ["gpt-6-luna", "gpt-6.1-sol"], opusBlocked: () => false, codexInstalled: () => true },
});
const chat = chats.create(ws.id, "auto", { engine: "claude-code", model: "claude-opus-5-5" });
chats.setAuto(chat.id, { level: "saver", codex_for_build: true });
const first = tm.submit(ws.id, chat.id, big);
await tm.whenDone(first.turn_id);
for (let i = 0; i < 100 && (tm.runningChats().length || calls.filter((x) => x.engine === "codex").length < 2); i++) await sleep(50);
await sleep(100);
const history = tm.history(chat.id);
const planReply = history.find((m) => m.turn_id === first.turn_id && m.role === "assistant");
t.check("the plan ran on Sonnet with the planning-only note", calls[0].model === "claude-sonnet-5-5" && /planning only/.test(calls[0].text), JSON.stringify(calls[0]).slice(0, 200));
t.check("the first edit ended the planning turn: complete, edit not run, nothing after it", planReply.status === "complete" && planReply.parts.find((p) => p.call_id === "plan-edit")?.status === "denied" && /Opscode ended/.test(planReply.parts.find((p) => p.call_id === "plan-edit").output) && !/kept building/.test(planReply.text) && /ended the planning turn/.test(planReply.text), JSON.stringify(planReply));
t.check("…and it is not recorded as something the user refused", (ledger.get(chat.id).denied ?? []).length === 0);
const cx = calls.filter((x) => x.engine === "codex");
t.check("step 1 went to Codex; its first call gets the brief and asks, in a mode that allows nothing risky", cx.length === 2 && cx[0].handoff === true && /\"Q:\"/.test(cx[0].text) && cx[0].mode === "supervised", JSON.stringify(cx).slice(0, 400));
t.check("…then the real step runs in the same session, with the answers in front and without the brief twice", cx[1].handoff === false && cx[1].session === "codex-1" && cx[1].mode === "auto" && /answers to your questions/.test(cx[1].text) && /Next step/.test(cx[1].text), JSON.stringify(cx[1]).slice(0, 500));
const lib = calls.find((x) => x.text.includes("You answer another worker's questions"));
t.check("the 'why' question went to the librarian on Sonnet, and its hidden chat was deleted", lib?.model === "claude-sonnet-5-5" && chats.list(ws.id).length === 1, String(chats.list(ws.id).length));
const stepReply = tm.history(chat.id).filter((m) => m.role === "assistant").at(-1);
const card = stepReply.parts.find((p) => p.tool === "handoff_talk");
t.check("the talk is visible in the reply: the question and the answer", card?.status === "done" && /Why do we sign/.test(card.detail) && /debug key is fine/.test(card.output), JSON.stringify(card));
const ev = J.todaysEvents();
const hand = ev.filter((e) => e.kind === "handoff").map((e) => e.what);
t.check("journal: plan stop, brief, question, answer", ["plan_stop", "brief", "question", "answer"].every((w) => hand.includes(w)), hand.join());
const turnEv = ev.find((e) => e.kind === "turn" && e.turn_id === first.turn_id);
t.check("journal: what the turn cost, split, with its role and tier", turnEv.fresh === 200 && turnEv.cache_write === 1000 && turnEv.cache_read === 9000 && turnEv.tokens_in === 10200 && turnEv.role === "plan" && turnEv.tier === "frontier", JSON.stringify(turnEv));
const cxEv = ev.filter((e) => e.kind === "turn" && e.engine === "codex").at(-1);
t.check("journal: Codex reports no cache write; both of its calls count in the turn", cxEv && cxEv.cache_write === undefined && cxEv.fresh === 1600 && cxEv.cache_read === 200, JSON.stringify(cxEv));

J._stopJournal();
ledger.flush?.();
chats.flush();
rmSync(out, { recursive: true, force: true });
process.exit(t.finish());
