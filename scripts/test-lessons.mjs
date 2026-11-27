// Lessons, cache stability and the learning loop. Sources bundled in a throwaway
// directory; fake engines and an injectable reflector, never a real model.
import { build } from "esbuild";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { reporter, sleep } from "./lib/harness.mjs";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = realpathSync(mkdtempSync(join(tmpdir(), "lessons-test-")));
const t = reporter();
await build({ entryPoints: Object.fromEntries(["lessons", "memory", "turns", "chats", "ledger", "journal", "engines/claude", "upgrade", "methods", "report"].map((n) => [n.replaceAll("/", "-"), join(root, `src/runtime/${n}.ts`)])), banner: { js: `import { createRequire as lessonsRequire } from "node:module"; const require = lessonsRequire(${JSON.stringify(join(root, "package.json"))});` }, bundle: true, splitting: true, platform: "node", format: "esm", outdir: out, logLevel: "silent", external: ["sherpa-onnx-node", "node-pty", "ws", "electron"], outExtension: { ".js": ".mjs" } });
const mod = (name) => import(join(out, `${name}.mjs`));
const { LessonStore, LESSON_CHARS } = await mod("lessons");
const { MemoryStore } = await mod("memory");
const { TurnManager } = await mod("turns");
const { ChatStore } = await mod("chats");
const { LedgerStore } = await mod("ledger");
const { ClaudeCodeEngine } = await mod("engines-claude");
const J = await mod("journal");
const state = join(out, "state"), project = join(out, "project");
mkdirSync(project); mkdirSync(state); J.initJournal(state);
let now = Date.now();
const store = new LessonStore(state, () => now);
const ex = { chat_id: "chat", at: new Date(now).toISOString() };
const add = (text, kind = "taste", workspace = "A") => store.add({ text, kind, workspace, example: ex });
try {
  store.learn("A", "chat", "Always run the Flutter tests before shipping.");
  store.learn("A", "chat", "Always run the Flutter tests before shipping.");
  t.check("a lasting rule becomes one lesson with seen 2", store.list().length === 1 && store.list()[0].seen === 2);
  store.add({ workspace: "A", example: ex, text: "Always run the Flutter tests before shipping.", kind: "taste" });
  t.check("same text with a different guessed kind still merges", store.list().length === 1 && store.list()[0].seen === 3);
  const rule = store.list()[0];
  t.check("project A lesson is not given in project B", store.select("B", "Flutter").ids.length === 0);
  store.learn("B", "chatB", "Always run the Flutter tests before shipping.");
  t.check("seen in two projects becomes all projects", store.list()[0].all && store.list()[0].workspaces.join() === "A,B" && store.select("C", "Flutter").ids.includes(rule.id));
  t.check("delete saves a tombstone", store.remove(rule.id) && !store.remove(rule.id));
  store.learn("A", "chat", rule.text);
  const reloaded = new LessonStore(state, () => now); reloaded.learn("B", "chat", rule.text);
  t.check("deleted sentence stays gone across restart", reloaded.list().length === 0);
  t.check("a near duplicate of a deleted sentence also stays gone", !add("Always run the Flutter tests before shipping changes.", "env"));
  t.check("oversized and three-line lessons are rejected", !add("x".repeat(241)) && !add("first\nsecond\nthird"));
  const env = add("Docker is not running in this project.", "env");
  add("Prefer compact component names.");
  t.check("this project's env facts rank first", store.select("A", "component names").ids[0] === env.id);
  const faded = add("Use the compact navigation style.");
  now += 30 * 86400000;
  t.check("30 days unused lessons are not given", !store.select("A", "navigation").ids.includes(faded.id) && store.list().some((l) => l.id === faded.id));
  const fadeEvents = J.todaysEvents().filter((e) => e.kind === "lesson" && e.what === "faded").length;
  new LessonStore(state, () => now).list();
  t.check("fading is recorded once across restart", J.todaysEvents().filter((e) => e.kind === "lesson" && e.what === "faded").length === fadeEvents);
  now += 30 * 86400000;
  t.check("60 days unused lessons are dropped", !store.list().some((l) => l.id === faded.id));
  now = Date.now();
  for (let i = 0; i < 50; i++) add(`Project configuration${i} needs tool${i} under folder${i}. ${String(i).padStart(3, "0")} ${"abc".repeat(45)}`, "env");
  const packed = store.select("A", "configuration");
  t.check("50 stored lessons stay under the full 600-token reminder cap", store.list().length === 50 && packed.ids.length > 0 && packed.ids.length < 50 && packed.text.length <= LESSON_CHARS && packed.text.length / 4 <= 600, `${packed.text.length} chars`);
  const weights = new LessonStore(join(out, "weights"), () => now);
  const w = weights.add({ workspace: "A", example: ex, text: "Use the small menu for navigation.", kind: "taste" });
  weights.used("chat", [w.id]); weights.outcome([w.id], "complete", true);
  let row = weights.list()[0];
  t.check("a delivered lesson increments used and a proven completion increments helped", row.used === 1 && row.helped === 1 && row.hurt === 0 && row.last_used === new Date(now).toISOString());
  weights.used("chat", [w.id]); weights.outcome([w.id], "complete", undefined);
  t.check("no proof leaves helped and hurt unchanged", weights.list()[0].helped === 1 && weights.list()[0].hurt === 0);
  weights.outcome([w.id], "failed", undefined);
  weights.observe({ kind: "repeat", chat_id: "chat", workspace_id: "A", at: ex.at, text: "again", earlier: "", score: 0 });
  t.check("failed turn and the following repeat each increment hurt", weights.list()[0].hurt === 2);
  t.check("hurt twice and more than helped suppresses retrieval", weights.select("A", "navigation").ids.length === 0);
  weights.outcome([w.id], "complete", true);
  t.check("equal helped and hurt permits the lesson", weights.select("A", "navigation").ids.length === 1);
  weights.outcome([w.id], "interrupted", undefined);
  t.check("an interrupted turn without proof is neutral", weights.list()[0].hurt === 2);
  const signals = new LessonStore(join(out, "signals"), () => now);
  const off = J.watchJournal((e) => signals.observe(e));
  const base = { workspace_id: "A", chat_id: "source", at: ex.at };
  J.jot({ ...base, kind: "command", cmd: "docker ps", exit: 1, tail: "Docker is not running" });
  J.jot({ ...base, kind: "command", cmd: "flutter test", exit: 127, tail: "command not found: flutter" });
  t.check("environment failures become exact env facts immediately", ["Docker is not running", "command not found: flutter"].every((text) => signals.list().some((l) => l.kind === "env" && l.text === text)));
  const environmentFacts = ["No space left on device", "Disk is full", "Dart SDK is too old for this dependency", "No emulator is available"];
  for (const tail of environmentFacts) J.jot({ ...base, kind: "command", cmd: "build", exit: 1, tail });
  t.check("disk, old SDK and missing emulator failures are learned for free", environmentFacts.every((text) => signals.list().some((l) => l.kind === "env" && l.text === text)));
  const approval = { ...base, kind: "approval", tool: "Bash", prefix: "flutter test", who: "user", decision: "allow", seconds: 1 };
  J.jot(approval); J.jot(approval);
  t.check("two approvals do not learn permission", !signals.list().some((l) => l.kind === "permission"));
  J.jot(approval);
  t.check("three approvals learn a project permission lesson", signals.list().some((l) => l.kind === "permission" && l.text === "flutter test is fine in this project." && !l.all));
  J.jot({ ...approval, prefix: "npm test", decision: "always" });
  J.jot({ ...approval, prefix: "git push", decision: "deny" });
  t.check("always learns at once and deny never learns", signals.list().some((l) => l.text === "npm test is fine in this project.") && !signals.list().some((l) => /git push/.test(l.text)));
  signals.learn("A", "source", "For backend use Sonnet. Use Codex for normal work.");
  t.check("model words learn both backend and normal-work choices", signals.list().filter((l) => l.kind === "model").length === 2);
  off();
  const fixture = [
    { ...base, kind: "command", cmd: "docker ps", exit: 1, tail: "Docker is not running" },
    { ...base, kind: "command", cmd: "flutter test", exit: 127, tail: "flutter: command not found; flutter is in fvm" },
    { ...base, kind: "recall", recalled: 0, complaint: "release build uses the debug key, that is fine" },
    { ...base, kind: "repeat", text: "for backend use Sonnet", earlier: "use Sonnet", score: 1 },
  ];
  const reflected = new LessonStore(join(out, "reflect"), () => now);
  const texts = [["env", "Docker is not running"], ["env", "Flutter is in fvm; use fvm flutter."], ["env", "Release build uses the debug key; that is fine in this project."], ["model", "For backend use Sonnet."]];
  let asks = 0, requested;
  const fake = async (prompt, model) => { asks++; requested = { prompt, model }; return [
    "not JSON", JSON.stringify({ text: "missing fields" }),
    ...texts.map(([kind, text]) => JSON.stringify({ kind, scope: "A", text, example: { chat_id: "source", at: ex.at } })),
    JSON.stringify({ kind: "env", scope: "A", text: "x".repeat(241), example: { chat_id: "source", at: ex.at } }),
    JSON.stringify({ kind: "wrong", scope: "A", text: "bad kind", example: { chat_id: "source", at: ex.at } }),
    JSON.stringify({ kind: "env", scope: "other", text: "Wrong project fact.", example: { chat_id: "source", at: ex.at } }),
    JSON.stringify({ kind: "env", scope: "A", text: "Invented example fact.", example: { chat_id: "not-in-fixture", at: ex.at } }),
  ].join("\n"); };
  t.check("fake reflection turns the four journal examples into four lessons", await reflected.reflect(fixture, fake) === 4 && reflected.list().length === 4);
  t.check("reflection uses one Haiku call with the journal data", asks === 1 && requested.model === "claude-haiku-5-5" && requested.prompt.includes("flutter is in fvm"));
  t.check("reflection parses strictly and drops malformed, long and ungrounded rows", reflected.list().every((l) => texts.some(([, text]) => text === l.text)));
  await reflected.reflect(fixture, fake); await new LessonStore(join(out, "reflect"), () => now).reflect(fixture, fake);
  t.check("daily reflection guard survives restart", asks === 1);
  const next = fixture.map((e) => ({ ...e, at: new Date(now + 1000).toISOString() }));
  await reflected.reflect(next, async () => { asks++; return "{}"; }, true);
  t.check("reflect now can run again on new signals the same day", asks === 2);
  await reflected.reflect(fixture, async () => { asks++; return "{}"; }, true);
  t.check("reflect now can retry existing signals after malformed output", asks === 3);
  const limited = new LessonStore(join(out, "limited"), () => now);
  const lots = Array.from({ length: 12 }, (_, i) => JSON.stringify({ kind: "taste", scope: "A", text: `Use style${i} for panel${i} with option${i}.`, example: { chat_id: "source", at: ex.at } })).join("\n");
  await limited.reflect(fixture, async () => lots);
  t.check("one reflection returns at most eight lessons", limited.list().length === 8);
  let held, reflectCalls = 0;
  const coalesced = new LessonStore(join(out, "coalesced"), () => now);
  const firstReflect = coalesced.reflect(fixture, async () => { reflectCalls++; return new Promise((r) => { held = r; }); });
  const secondReflect = coalesced.reflect(fixture, async () => { reflectCalls++; return ""; }, true);
  held(""); await Promise.all([firstReflect, secondReflect]);
  t.check("concurrent daily and manual reflection share one ask", reflectCalls === 1);
  const quiet = new LessonStore(join(out, "quiet"), () => now);
  await quiet.reflect([{ ...base, kind: "recall", recalled: 0 }, { ...base, kind: "proof", fails: [], warns: [] }], async () => { throw new Error("not a signal"); });
  t.check("ordinary recall and passing proof do not spend a reflection", quiet.list().length === 0);
  const ranks = new LessonStore(join(out, "ranks"), () => now);
  const rankAdd = (text) => ranks.add({ workspace: "A", kind: "taste", text, example: ex });
  const high = rankAdd("Use compact icons beside labels."), low = rankAdd("Choose small symbols beside captions."), match = rankAdd("Use navigation commands for menu actions.");
  ranks.outcome([high.id], "complete", true);
  t.check("word match ranks before weight", ranks.select("A", "navigation commands").ids[0] === match.id);
  const rankedIds = ranks.select("A", "unrelated").ids;
  t.check("helped minus hurt breaks equal word-match scores", rankedIds.indexOf(high.id) < rankedIds.indexOf(low.id));
  const permDelete = signals.list().find((l) => l.text === "npm test is fine in this project.");
  signals.remove(permDelete.id);
  signals.observe({ ...approval, prefix: "dart test", decision: "always" });
  t.check("deleting one permission does not block a different command", signals.list().some((l) => l.text === "dart test is fine in this project."));
  const drafts = new MemoryStore(join(out, "drafts"));
  drafts.add({ scope: "A", body: "Flutter uses fvm in this project.", state: "draft", source: { by: "chat", chat_id: "old" } });
  drafts.add({ scope: "A", body: "A private manual draft", state: "draft" });
  const imported = new LessonStore(join(out, "drafts")); imported.importDrafts(drafts.list());
  const migrated = imported.list()[0]; imported.remove(migrated.id);
  drafts.add({ scope: "A", body: "A new auto draft after migration", state: "draft", source: { by: "chat" } });
  new LessonStore(join(out, "drafts")).importDrafts(drafts.list());
  t.check("draft import uses only auto-learned drafts and runs once", imported.list().length === 0 && JSON.parse(readFileSync(join(out, "drafts", "lessons.json"))).imported && migrated.kind === "env");

  // Actual Claude invocation against a local fake program: compare CLI system
  // bytes and inspect the user input the fake receives, across two turns.
  const mem = new MemoryStore(state);
  mem.add({ scope: "A", body: "Keep answers short.", kind: "taste" });
  mem.add({ scope: "A", title: "Docker", body: "Use Docker compose for containers.", kind: "fact" });
  mem.add({ scope: "A", title: "Flutter", body: "Flutter lives in fvm.", kind: "fact" });
  const chats = new ChatStore(state), ledger = new LedgerStore(state);
  const log = join(out, "claude.jsonl");
  const bin = join(out, "fake-claude.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'; import { createInterface } from 'node:readline';
const log = ${JSON.stringify(log)}; let done = false;
for await (const line of createInterface({input: process.stdin})) { const v = JSON.parse(line); if (v.type !== 'user' || done) continue; done = true; appendFileSync(log, JSON.stringify({argv: process.argv.slice(2), user: v})+'\\n'); console.log(JSON.stringify({type:'system', subtype:'init', session_id:'fake-session'})); console.log(JSON.stringify({type:'assistant', message:{content:[{type:'text',text:'Checked.'}]}})); console.log(JSON.stringify({type:'result', subtype:'success', result:'Checked.'})); process.exit(0); }
`);
  chmodSync(bin, 0o700);
  const engine = new ClaudeCodeEngine({ claudePath: () => bin, settings: () => ({ claude_lean: true }) });
  const ws = { id: "A", name: "Shop", path: project };
  const tm = new TurnManager({ chats, ledger, workspace: () => ws, rootOf: () => project, engine: () => engine, defaultMode: () => "supervised", autoContinue: () => 0, secondReview: () => "off", doneCheckOn: () => false, broadcast() {}, log() {}, memory: { stable: (wid) => mem.stablePrompt(wid), prompt: (wid, q) => mem.recall(wid, q ?? "").text, saveDraft() {} } });
  const chat = chats.create("A", "supervised", { engine: "claude-code" });
  for (const text of ["Docker containers", "Flutter build", "Flutter again"]) { const sub = tm.submit("A", chat.id, text); await tm.whenDone(sub.turn_id); await sleep(30); }
  const calls = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
  const sys = (c) => c.argv[c.argv.indexOf("--append-system-prompt") + 1];
  const user = (c) => JSON.stringify(c.user);
  t.check("different messages in one Claude chat have byte-identical system prompts", calls.length === 3 && sys(calls[0]) === sys(calls[1]) && sys(calls[1]) === sys(calls[2]));
  t.check("fixed taste stays in system; recalled facts do not", sys(calls[0]).includes("Keep answers short") && !sys(calls[0]).includes("Use Docker compose") && !sys(calls[1]).includes("Flutter lives in fvm"));
  t.check("recalled facts arrive in the user reminder", user(calls[0]).includes("<system-reminder>") && user(calls[0]).includes("Use Docker compose") && user(calls[1]).includes("Flutter lives in fvm"));
  t.check("the same recalled fact is sent only once per chat", !user(calls[2]).includes("Flutter lives in fvm"));

  // Exercise the central delivery seam for every engine and worker origin.
  const active = new LessonStore(join(out, "active"));
  active.add({ workspace: "A", kind: "env", text: "Build Flutter through fvm.", example: ex });
  const received = [];
  const workerTM = new TurnManager({ lessons: active, chats, ledger, workspace: () => ws, rootOf: () => project, engine: (c) => ({ id: c.engine, run: async (input, say, host) => { received.push({ input, host }); say("Checked."); } }), defaultMode: () => "supervised", autoContinue: () => 0, doneCheckOn: () => true, secondReview: () => "off", broadcast() {}, log() {} });
  for (const id of ["claude-code", "codex", "antigravity", "qoder", "api"]) {
    const c = chats.create("A", "supervised", { engine: id });
    for (let n = 0; n < 2; n++) { const sub = workerTM.submit("A", c.id, "Build Flutter"); await workerTM.whenDone(sub.turn_id); await sleep(40); }
  }
  t.check("all five engines get lessons in user reminders only once", received.length === 10 && received.every((r, i) => i % 2 ? !r.input.text.includes("Build Flutter through fvm") : r.input.text.includes("<system-reminder>") && r.input.text.includes("Build Flutter through fvm") && !r.host.memory.includes("Build Flutter through fvm")));
  t.check("proof-checked real turns update use and helped counts", active.list()[0].used === 5 && active.list()[0].helped === 5, JSON.stringify(active.list()[0]));
  const hidden = chats.create("A", "read", { engine: "claude-code" }); chats.setReview(hidden.id, { of: "reflect" });
  const sub = workerTM.submit("A", hidden.id, "reflect", { event: true }); await workerTM.whenDone(sub.turn_id); await sleep(40);
  t.check("hidden reflection chats do not consume lessons", !received.at(-1).input.text.includes("Build Flutter through fvm") && active.list()[0].used === 5);
  const journal = J.todaysEvents().filter((e) => e.kind === "lesson");
  t.check("journal records every lesson lifecycle kind", ["learned", "merged", "deleted", "used", "faded"].every((what) => journal.some((e) => e.what === what)));
  for (const source of ["voice", "chief"]) {
    const c = chats.create("A", "auto", { engine: "codex" });
    if (source === "chief") chats.setChief(c.id, { id: "chief-id", role: "build", item_id: "item" });
    else workerTM.deps.noAsk = () => "The voice agent reads your reply.";
    const sub = workerTM.submit("A", c.id, "Build Flutter", { event: true }); await workerTM.whenDone(sub.turn_id); await sleep(40);
    t.check(`${source} workers receive the project facts card`, received.at(-1).input.text.includes("Build Flutter through fvm"));
  }
  const apiFirst = received[8], apiSecond = received[9];
  t.check("API history retains earlier reminders without recalling them again", apiSecond.input.history.some((m) => m.role === "user" && m.text.includes("Build Flutter through fvm")) && apiFirst.input.text.startsWith("Build Flutter"));
  const persistedChat = apiFirst.host.chat.id;
  const restartedTM = new TurnManager({ ...workerTM.deps, chats: new ChatStore(state) });
  const again = restartedTM.submit("A", persistedChat, "Build Flutter"); await restartedTM.whenDone(again.turn_id); await sleep(40);
  t.check("lesson delivery dedup survives a runtime restart", !received.at(-1).input.text.includes("Build Flutter through fvm"));
  const { buildMethods } = await mod("methods");
  let reflectWorkspace;
  const methods = buildMethods({ stateDir: state, lessons: active, reflectLessons: async (wid) => { reflectWorkspace = wid; return 7; }, memory: mem, brain: { compile: () => ({ parts: [], conflicts: [] }), tasteGet: () => "" }, workspaces: { get: (id) => id === "A" ? ws : undefined, list: () => [ws] }, broadcast() {} });
  const rpc = (name, params) => methods.get(name).handle(params, {});
  t.check("lesson list RPC returns scoped lessons", (await rpc("lessons.list", { workspace_id: "A" })).lessons.length === 1 && (await rpc("lessons.list", { workspace_id: "B" })).lessons.length === 0);
  t.check("Knowledge RPC exposes the Learned list", (await rpc("brain.get", { workspace_id: "A" })).learned[0].text === "Build Flutter through fvm.");
  t.check("reflect RPC invokes the injected reflector", (await rpc("lessons.reflect", { workspace_id: "A" })).learned === 7 && reflectWorkspace === "A");
  const U = await mod("upgrade");
  const tools = U.upgradeTools({ stateDir: state, chats, ledger: () => undefined, workspaceName: () => "Shop", reflectLessons: async () => 3, lessonsText: () => active.todayText() });
  const reflectedNow = await tools.find((x) => x.def.name === "opscode_reflect").run({}, {});
  t.check("Upgrade chat can reflect on demand and receives today's lesson texts", !reflectedNow.is_error && reflectedNow.output.includes("Learned 3 lessons") && reflectedNow.output.includes("Build Flutter through fvm"));
  t.check("Upgrade journal can filter lesson events", tools[1].def.schema.properties.kind.enum.includes("lesson"));
  const { buildReport } = await mod("report");
  const opened = await U.openUpgrade({ stateDir: state, chats, workspaces: { list: () => [{ ...ws, path: root }], add: () => { throw new Error("unexpected add"); } }, report: () => buildReport(state, { recheck: false }), pick: () => ({ engine: "claude-code" }), mode: "supervised", lessonsText: () => active.todayText() });
  t.check("Upgrade opening data includes today's count and text", chats.transcript(opened.chat.id)[0].text.includes("Learned 1 new lesson today") && chats.transcript(opened.chat.id)[0].text.includes("Build Flutter through fvm"));
  active.add({ workspace: "A", kind: "env", text: "Docker needs the local daemon socket.", example: ex });
  const reopened = await U.openUpgrade({ stateDir: state, chats, workspaces: { list: () => [{ ...ws, path: root }], add: () => { throw new Error("unexpected add"); } }, report: () => buildReport(state, { recheck: false }), pick: () => ({ engine: "claude-code" }), mode: "supervised", lessonsText: () => active.todayText() });
  t.check("reopening Upgrade shows newly learned text even without new report problems", !reopened.created && reopened.report_added && chats.transcript(opened.chat.id).at(-1).text.includes("Learned 2 new lessons today"));
  await build({ entryPoints: [join(root, "src/renderer/learned.js")], bundle: true, format: "esm", outfile: join(out, "learned.mjs"), logLevel: "silent" });
  const { learnedRows } = await import(join(out, "learned.mjs"));
  const h = (tag, props, ...children) => ({ tag, props, children });
  const actions = [], rows = learnedRows(h, [{ ...active.list()[0], seen: 2, used: 3 }, { ...active.list()[0], id: "global", all: true }], "A", (...args) => actions.push(args));
  const content = JSON.stringify(rows);
  t.check("Learned rows show text, kind, scope and counts", ["Build Flutter through fvm", "env", "this project", "all projects", "seen 2", "used 3"].every((s) => content.includes(s)));
  rows[1].children[1].props.onclick(); rows.at(-1).props.onclick();
  t.check("Learned delete and reflect buttons call the matching RPCs", actions[0][0] === "lessons.delete" && actions[0][1].id === active.list()[0].id && actions[1][0] === "lessons.reflect" && actions[1][1].workspace_id === "A");
  const librarian = await workerTM.askLibrarian("A", "lessons-reflect", "Return lessons only.", new AbortController().signal, "claude-haiku-5-5");
  const askedHost = received.at(-1).host;
  t.check("reflection's model parameter runs a hidden read-only Haiku chat and deletes it", librarian === "Checked." && askedHost.chat.model === "claude-haiku-5-5" && askedHost.chat.mode === "read" && askedHost.chat.review?.of === "lessons-reflect" && !chats.get(askedHost.chat.id));
  workerTM.deps.lessonsOn = () => false;
  const disabled = chats.create("A", "supervised", { engine: "api" });
  const disabledTurn = workerTM.submit("A", disabled.id, "Build Flutter", { event: true }); await workerTM.whenDone(disabledTurn.turn_id); await sleep(40);
  t.check("turning memory off stops lesson delivery", !received.at(-1).input.text.includes("Build Flutter through fvm"));
  workerTM.deps.lessonsOn = () => true;
  const failureTM = new TurnManager({ ...workerTM.deps, noAsk: () => undefined, engine: () => ({ id: "api", run: async (input, say) => { if (input.text.startsWith("Build Flutter")) throw new Error("build failed"); say("Checked."); } }) });
  const failChat = chats.create("A", "supervised", { engine: "api" });
  const stopLearning = J.watchJournal((e) => active.observe(e));
  const failedTurn = failureTM.submit("A", failChat.id, "Build Flutter", { event: true });
  const failedResult = await failureTM.whenDone(failedTurn.turn_id); await sleep(40);
  const afterFail = active.list()[0];
  t.check("an actual failed engine turn marks delivered lessons hurt", failedResult.status === "failed" && afterFail.hurt === 1);
  const repeatedTurn = failureTM.submit("A", failChat.id, "Again, the build failed."); await failureTM.whenDone(repeatedTurn.turn_id); await sleep(40);
  t.check("a person's repeat journal event hurts the lessons from the preceding turn", active.list()[0].hurt === 2 && J.todaysEvents().some((e) => e.kind === "repeat" && e.chat_id === failChat.id));
  stopLearning();
  const unavailable = { select() { throw new Error("disk full"); }, used() { throw new Error("disk full"); }, outcome() { throw new Error("disk full"); } };
  workerTM.deps.lessons = unavailable;
  const resilient = chats.create("A", "supervised", { engine: "api" });
  const unaffected = workerTM.submit("A", resilient.id, "Keep working", { event: true });
  const unaffectedResult = await workerTM.whenDone(unaffected.turn_id); await sleep(40);
  t.check("lesson storage errors cannot fail a turn", unaffectedResult.status === "complete");
  const deleted = await rpc("lessons.delete", { id: active.list()[0].id });
  t.check("delete RPC makes a persistent tombstone", deleted.ok && !active.add({ workspace: "A", kind: "env", text: "Build Flutter through fvm.", example: ex }));
  chats.flush(); ledger.flush();
} finally { J._stopJournal(); await sleep(350); rmSync(out, { recursive: true, force: true }); }

// Review fix: one-task orders are not lessons; worker briefs and old one-task drafts do not come over.
{
  const { isLasting } = await mod("lessons");
  t.check("a one-task order is not a lasting rule", !isLasting("Do not touch the apps yet.") && !isLasting("Stop exploring now.") && !isLasting("Do not change files.") && !isLasting("Do not touch the server again."));
  t.check("a lasting rule is", isLasting("Never upload APKs to the server.") && isLasting("From now on, always run flutter analyze before saying done.") && isLasting("Hamesha debug key use karo."));
  t.check("a done-when line is not a rule", !isLasting("Done when: refreshing succeeds each time."));
  const dir = mkdtempSync(join(tmpdir(), "lessons-import-"));
  const s2 = new LessonStore(dir, () => now);
  const draft = (body) => ({ state: "draft", body, scope: "W", source: { by: "chat", chat_id: "c" }, created_at: new Date(now).toISOString() });
  s2.importDrafts([draft("Do not change files."), draft("Stop exploring now."), draft("Never print .env values, tokens or secrets.")]);
  const got = s2.list().map((l) => l.text);
  t.check("draft import keeps only lasting rules", got.length === 1 && /Never print/.test(got[0]), JSON.stringify(got));
  const s3 = new LessonStore(mkdtempSync(join(tmpdir(), "lessons-learn-")), () => now);
  s3.learn("W", "c", "Fix the cart. Do not touch the dashboard yet. Never use red in the brand.");
  t.check("from a message only the lasting rule is learned", s3.list().length === 1 && /Never use red/.test(s3.list()[0].text), JSON.stringify(s3.list().map((l) => l.text)));
}

process.exit(t.finish());
