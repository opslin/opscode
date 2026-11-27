// Job 6 (docs/director-briefs/b6.md): Claude plans, cheaper models type. No app, no build: the sources are bundled into a
// temp folder. Fake engines and a fake skills registry: no model and no network. Checks:
//   - the model table for Saver, Balanced and Max; sensitive work; the other family reviews
//   - the person's model words override the table, the chip says so, "Not for this" removes it
//   - the brief of a step: do, don't, past mistakes, checks, skill
//   - advice on the second failed fix (not the first), and it reaches the same worker
//   - a failure of this computer: no rerun, no automatic next step, no send-back
//   - one skills.sh search (cached, asked once), repo layouts, 30 days unused, skill_used in the journal and report
//   - the voice agent: Sonnet by default, says back before real work
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { reporter, sleep, waitFor } from "./lib/harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const t = reporter();
const out = realpathSync(mkdtempSync(join(tmpdir(), "routing-split-")));
const entries = { journal: "journal", turns: "turns", chats: "chats", ledger: "ledger", lessons: "lessons", router: "router", rules: "modelRules", brief: "brief", advisor: "advisor", env: "envBlock", finder: "skillFinder", verify: "voiceagent/verify", voice: "voiceagent/index", report: "report", claude: "engines/claude", review: "review", settings: "settings", route: "chief/route" };
await build({
  entryPoints: Object.fromEntries(Object.entries(entries).map(([name, file]) => [name, join(root, "src/runtime", `${file}.ts`)])),
  bundle: true, splitting: true, platform: "node", format: "esm", outdir: join(out, "bundle"), logLevel: "silent", external: ["sherpa-onnx-node", "node-pty", "ws", "electron"], outExtension: { ".js": ".mjs" },
});
const load = (name) => import(join(out, "bundle", `${name}.mjs`));
const J = await load("journal"); const R = await load("router"); const MR = await load("rules"); const B = await load("brief");
const A = await load("advisor"); const E = await load("env"); const F = await load("finder"); const V = await load("verify");
const { TurnManager } = await load("turns"); const { ChatStore } = await load("chats"); const { LedgerStore } = await load("ledger");
const { LessonStore } = await load("lessons"); const { VoiceAgentService, spokenTrust } = await load("voice"); const { buildReport, reportMarkdown } = await load("report");
const { devicesNote } = await load("claude"); const { pickReviewer } = await load("review"); const { SettingsStore } = await load("settings");
const { claudeOut } = await load("route");

const SONNET = "claude-sonnet-5-5", OPUS = "claude-opus-5-5", HAIKU = "claude-haiku-5-5";
const codexIds = ["gpt-6-luna", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra"];
const free = { codexForBuild: false, codexModelIds: codexIds, opusBlocked: false };
const cx = { ...free, codexForBuild: true };
const route = (text, over = {}) => R.decide({ text, openErrors: 0, lastCheckRed: false, hasHistory: false, ...over });
const pick = (level, text, o = free, over) => R.chooseModel(level, route(text, over), o);
const is = (c, engine, model, effort) => c.engine === engine && c.model === model && (!effort || c.effort === effort);

try {
  // ---- the model table ---------------------------------------------------------------------------------------------------
  const smallPlan = "Please plan the new settings screen";
  const bigPlan = "Please plan how to add payments with Stripe: the checkout page, the webhooks and the refund flow. Also add tests.";
  const normal = "show the newest orders at the top of the list";
  const money = "change how the refund amount is saved on the server";
  const chore = "fix the typo in the header label";
  t.check("saver: understand and plan on Sonnet, even a big plan", is(pick("saver", smallPlan), "claude-code", SONNET) && is(pick("saver", bigPlan), "claude-code", SONNET));
  t.check("saver: a normal step is typed by Codex when it is on and available", is(pick("saver", normal, cx), "codex", "gpt-6.1-sol", "low"), JSON.stringify(pick("saver", normal, cx)));
  t.check("saver: without Codex (off, or not here) a normal step runs on Sonnet at low effort", is(pick("saver", normal), "claude-code", SONNET, "low") && is(pick("saver", normal, { ...cx, codexModelIds: [] }), "claude-code", SONNET, "low"), JSON.stringify(pick("saver", normal)));
  t.check("sensitive money, migration, auth, deploy and secret work is recognised, also by touched files", ["add the Razorpay payment", "write the database migration", "change the login password rules", "deploy the api", "rotate the API keys"].every((x) => route(x).sensitive) && route("tidy this", { paths: ["server/payments/total.ts"] }).sensitive === "server/payments/total.ts");
  t.check("…ordinary words are not (git checkout, design, author names)", !route("git checkout -b topic").sensitive && !route("update the author card design").sensitive && !route(normal, { paths: ["src/authors.ts"] }).sensitive);
  const s = pick("saver", money, cx);
  t.check("saver and balanced: sensitive work stays on Sonnet, never Codex, and the chip says why", is(s, "claude-code", SONNET, "medium") && /sensitive/.test(s.note) && is(pick("balanced", money, cx), "claude-code", SONNET, "high"), JSON.stringify(s));
  t.check("saver: a chore runs on Haiku", is(pick("saver", chore, cx), "claude-code", HAIKU), JSON.stringify(pick("saver", chore, cx)));
  t.check("saver: a chore goes to Codex luna when Claude is out", is(pick("saver", chore, { ...cx, claudeOut: true }), "codex", "gpt-6-luna"));
  t.check("Claude is out only at a full session or weekly window", claudeOut({ state: "ok", checked_at: new Date().toISOString(), windows: [{ id: "five_hour", used_percent: 100 }] }) && !claudeOut({ state: "ok", checked_at: new Date().toISOString(), windows: [{ id: "seven_day_opus", used_percent: 100 }] }));
  t.check("balanced: Opus only for a big plan that is hard to undo, else Sonnet", is(pick("balanced", bigPlan), "claude-code", OPUS) && is(pick("balanced", smallPlan), "claude-code", SONNET) && /hard to undo/.test(pick("balanced", smallPlan).note ?? ""), JSON.stringify(pick("balanced", smallPlan)));
  t.check("balanced: that Opus plan still counts against the 4 a day", is(pick("balanced", bigPlan, { ...free, opusToday: 4 }), "claude-code", SONNET));
  t.check("balanced: a normal step is Codex when on, else Sonnet", pick("balanced", normal, cx).engine === "codex" && is(pick("balanced", normal), "claude-code", SONNET));
  t.check("max keeps its own table: Opus for plans and hard work", is(pick("max", smallPlan), "claude-code", OPUS) && is(pick("max", "change how the payment is saved on the server"), "claude-code", OPUS));
  const stuck = { text: "still broken", openErrors: 1, hasHistory: true, lastTier: "frontier" };
  t.check("saver and balanced: a fix never moves to Opus (it gets advice instead); saver never Opus anywhere", is(pick("balanced", "still broken", free, stuck), "claude-code", SONNET) && is(pick("saver", "still broken", free, stuck), "claude-code", SONNET) &&
    [smallPlan, bigPlan, normal, money, chore].every((x) => !/opus/.test(pick("saver", x, cx).model) && !/opus/.test(pick("saver", x).model)));
  t.check("review comes from the other family", pickReviewer("saver", { engine: "codex" }, free).engine === "claude-code" && pickReviewer("balanced", { engine: "claude-code" }, free).engine === "codex");

  // ---- the person's model words ----------------------------------------------------------------------------------------------
  const lesson = (text, id = text, over = {}) => ({ id, text, kind: "model", workspaces: ["w"], all: false, example: { chat_id: "c", at: "" }, seen: 1, used: 0, helped: 0, hurt: 0, created: new Date().toISOString(), last_used: null, ...over });
  const said = MR.parseRule("I not need sonnet, I need lower model, Terra codex medium and high");
  t.check("words are read with their refusals: not Sonnet, Terra on Codex, medium", said.family === "codex" && said.codex === "terra" && said.effort === "medium", JSON.stringify(said));
  const so = MR.parseRule("Sensitive thing, backend inside changes, so I need you Sonnet use, not Terra");
  t.check("…and the other way round", so.family === "sonnet" && so.tags.includes("sensitive") && so.tags.includes("backend"), JSON.stringify(so));
  const applied = (level, text, lessons, o = free) => { const d = route(text); const m = MR.matchRule(lessons, d, text); return m ? { ...MR.applyRule(level, d, R.chooseModel(level, d, o), m, o), label: m.label } : undefined; };
  const back = applied("saver", "add the vendor endpoint to the backend", [lesson("backend: Sonnet")], cx);
  t.check("a model lesson overrides the table and the chip note says whose rule", back?.applied && is(back.chosen, "claude-code", SONNET) && back.chosen.note === "Sonnet: your rule for backend.", JSON.stringify(back));
  t.check("…only for matching work", !applied("saver", "change the button colour", [lesson("backend: Sonnet")], cx));
  const codexRule = lesson("use Codex for normal work");
  t.check("“use Codex for normal work” takes normal work, not sensitive work", applied("balanced", normal, [codexRule])?.chosen.engine === "codex" && !applied("balanced", money, [codexRule]) && !applied("balanced", money, [lesson("use Codex")]));
  const terra = applied("balanced", normal, [lesson("use Terra codex high")]);
  t.check("a named Codex model and effort are used", is(terra.chosen, "codex", "gpt-6.1-terra", "high"), JSON.stringify(terra));
  const opus = applied("saver", "add the vendor list page", [lesson("use Opus")]);
  t.check("saver never uses Opus, even by a rule, and says the rule was not used", !opus.applied && !/opus/.test(opus.chosen.model) && /was not used/.test(opus.chosen.note), JSON.stringify(opus));
  const none = applied("balanced", normal, [codexRule], { ...free, codexModelIds: [] });
  t.check("a missing engine keeps the table and says so", !none.applied && none.chosen.engine === "claude-code" && /Codex is not available/.test(none.chosen.note));
  t.check("a rule turned off, or one that hurt more than it helped, is not used", !MR.matchRule([codexRule], route(normal), normal, [], new Set([codexRule.id])) && !MR.matchRule([lesson("use Codex", "x", { hurt: 2 })], route(normal), normal));

  // The person's own sentences (docs/self-improve-v2-plan.md 1.3 d) must become rules; questions and one-off asks must not.
  const learnedFrom = (text) => { const store = new LessonStore(join(out, `learn-${Math.random().toString(36).slice(2)}`)); store.learn("w", "c", text); return store.list("w"); };
  const real = ["Sensitive thing, backend inside changes, so I need you Sonnet use, not Terra", "I not need sonnet, I need lower model, Terra codex medium and high", "backend: Sonnet", "use Codex for normal work", "For backend use Sonnet."];
  t.check("the person's own model sentences become model rules", real.every((x) => learnedFrom(x).some((l) => l.kind === "model" && MR.parseRule(l.text))), real.filter((x) => !learnedFrom(x).some((l) => l.kind === "model")).join(" | "));
  const notRules = ["why did you use opus for this?", "can you tell me which model is better, sonnet or codex?", "Sonnet is a nice poem form, I want one about rain", "use codex for this one", "the sol panel is not charging"];
  t.check("…a question, a one-off ask or a passing word does not", notRules.every((x) => !learnedFrom(x).some((l) => l.kind === "model")), notRules.filter((x) => learnedFrom(x).some((l) => l.kind === "model")).join(" | "));
  const skips = ["don't ask me before starting work", "stop asking before you start", "start the work without asking", "shuru karne se pehle mat puchho"];
  t.check("a spoken or typed wish to skip the say-back is learned", skips.every((x) => learnedFrom(x).length === 1), skips.filter((x) => !learnedFrom(x).length).join(" | "));
  {
    const store = new LessonStore(join(out, "unhurt"));
    store.learn("w", "c", "backend: Sonnet");
    const id = store.list("w")[0].id;
    for (let i = 0; i < 3; i++) { store.used("c", [id]); store.outcome([id], "failed", false); store.observe({ kind: "repeat", chat_id: "c", at: new Date().toISOString(), text: "again", earlier: "x", score: 1 }); }
    t.check("failed work and repeats never weaken a model rule; it still applies", store.list("w")[0].hurt === 0 && !!MR.matchRule(store.list("w"), route("change the backend endpoint"), "change the backend endpoint"));
    store.weaken(id); store.weaken(id);
    t.check("…two “Not for this” do retire it", !MR.matchRule(store.list("w"), route("change the backend endpoint"), "change the backend endpoint"));
  }

  // ---- environment failures ------------------------------------------------------------------------------------------------
  const docker = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?";
  t.check("the blockers are recognised, each with a fix", [docker, "zsh: command not found: flutter", "write failed: No space left on device", "The current Dart SDK is too old", "adb: no devices/emulators found", "No available devices"].every((x) => E.envBlocker(x)?.fix) && /Install flutter/.test(E.envBlocker("flutter: command not found").fix));
  t.check("…ordinary test failures are not, even one that quotes those words", !E.envBlocker("AssertionError: expected 2 to equal 3") && !E.envBlocker("error TS2304: Cannot find name") && !E.envBlocker("  expected 'command not found: x' to be shown") && !!E.envBlocker("bash: line 1: flutter: command not found"));
  const ran = (cmd, ok, tail = "") => ({ cmd, ok, tail, at: new Date().toISOString() });
  t.check("a blocker stands until the same tool works", !!E.blockedCommand([ran("flutter test", false, "command not found: flutter")]) && !E.blockedCommand([ran("flutter test", false, "command not found: flutter"), ran("~/fvm/default/bin/flutter test", true)]) && !E.blockedCommand([ran("grep -r 'command not found' logs", false, "command not found: x")]));
  const verdict = V.verdictOf({ items: [{ level: "fail", text: "A command still fails", code: "still_failing" }], reply: "done", round: 0, blocked: E.envBlocker(docker) });
  t.check("voice: a blocked worker is reported with the fix, not sent back", verdict.kind === "report" && /Blocked: .*Fix: Start Docker/.test(verdict.blocker), JSON.stringify(verdict));
  t.check("…without a blocker it is still sent back", V.verdictOf({ items: [{ level: "fail", text: "A command still fails", code: "still_failing" }], reply: "done", round: 0 }).kind === "retry");
  const chief = readFileSync(join(root, "src/runtime/chief/manager.ts"), "utf8");
  t.check("Conductor: a blocked worker gets no reminder message (source)", /const blocked = ic\.role === "build"[\s\S]{0,200}if \(blocked\) ic\.status = "blocked"/.test(chief) && /ic\.status !== "blocked" && \(!report\.check/.test(chief));

  // ---- the brief and the advisor's words -------------------------------------------------------------------------------------
  const proj = join(out, "shop");
  mkdirSync(join(proj, "test"), { recursive: true });
  writeFileSync(join(proj, "pubspec.yaml"), "name: shop\n");
  writeFileSync(join(proj, "package.json"), JSON.stringify({ scripts: { test: "node t.js", typecheck: "tsc" } }));
  writeFileSync(join(proj, "Makefile"), "test:\n\techo ok\n");
  t.check("checks come from package.json, pubspec and Makefile", JSON.stringify(B.projectChecks(proj)) === JSON.stringify(["npm run typecheck", "npm test", "flutter analyze", "flutter test"]), JSON.stringify(B.projectChecks(proj)));
  const brief = B.buildBrief({ note: "NOTE", steps: [{ step: "Add the receipt screen", status: "pending", risks: ["empty cart"] }], lessons: [{ kind: "avoid", text: "Never change the invoice numbers." }, { kind: "env", text: "Flutter is in fvm." }], root: proj, skill: "Skill: use \"flutter-ui\" (installed)." });
  t.check("the brief holds what to do, what not to do, past mistakes, the checks and the skill", /What to do:\n- Add the receipt screen/.test(brief) && /What not to do:[\s\S]*Never change the invoice numbers\.[\s\S]*empty cart/.test(brief) && /Mistakes and facts from earlier work in this project:\n- Flutter is in fvm\./.test(brief) && /Checks that prove it is done:\n- run `npm run typecheck`/.test(brief) && /flutter-ui/.test(brief), brief);
  t.check("a step's own done-when is the check", /Checks that prove it is done:\n- Add it: the total shows/.test(B.buildBrief({ note: "n", steps: [{ step: "Add it", status: "pending", done_when: "the total shows" }], lessons: [], root: proj })));
  t.check("specialised work is found from the words, then the project", B.specialtyOf("wire the Razorpay button", proj) === "razorpay" && B.specialtyOf("add a settings screen", proj) === "flutter" && B.specialtyOf("rename a variable", proj) === undefined);
  t.check("advice: saver uses Sonnet high; balanced Opus within today's count", A.advisorPick("saver", { opusBlocked: false, opusToday: 0 }).model === SONNET && A.advisorPick("balanced", { opusBlocked: false, opusToday: 0 }).model === OPUS && A.advisorPick("balanced", { opusBlocked: false, opusToday: 4 }).model === SONNET && A.advisorPick("max", { opusBlocked: true, opusToday: 0 }).effort === "high");
  t.check("advice is cut to 300 words", A.clipWords("word ".repeat(900)).split(/\s+/).length <= 301);

  // ---- skills ------------------------------------------------------------------------------------------------------------------
  const skillText = (name) => `---\nname: ${name}\ndescription: Steps for ${name}\n---\n\nDo the steps.`;
  const repo = (files, { tree = true } = {}) => async (url) => {
    const path = url.startsWith("https://raw.githubusercontent.com/") ? url.split("/").slice(6).join("/") : undefined;
    const text = /git\/trees/.test(url) ? (tree ? JSON.stringify({ tree: Object.keys(files).map((p) => ({ path: p })) }) : undefined) : files[path];
    return { ok: text !== undefined, status: text !== undefined ? 200 : 404, text: async () => text ?? "" };
  };
  let n = 0;
  const finderFor = (fetch, now, userDir = join(out, `skills-${++n}`)) => { mkdirSync(userDir, { recursive: true }); mkdirSync(join(out, `finder-${n}`), { recursive: true }); return new F.SkillFinder(join(out, `finder-${n}`), userDir, () => {}, fetch, now); };
  const previews = async (files, id, o) => { try { return (await finderFor(repo(files, o)).preview("acme/skills", id)).path; } catch (e) { return e.message; } };
  t.check("layout skills/<name>/SKILL.md previews", (await previews({ "skills/pdf/SKILL.md": skillText("pdf") }, "pdf")) === "skills/pdf/SKILL.md");
  t.check("layout .claude/skills/<name>/SKILL.md previews", (await previews({ ".claude/skills/pdf/SKILL.md": skillText("pdf") }, "pdf")) === ".claude/skills/pdf/SKILL.md");
  t.check("a one-skill repo with a root SKILL.md previews, even under another repo name", (await previews({ "SKILL.md": skillText("pdf-expert") }, "pdf")) === "SKILL.md" && (await previews({ "SKILL.md": skillText("pdf") }, "pdf", { tree: false })) === "SKILL.md");
  t.check("a deeper folder previews", (await previews({ "plugins/x/skills/pdf/SKILL.md": skillText("pdf"), "SKILL.md": skillText("index") }, "pdf")) === "plugins/x/skills/pdf/SKILL.md");
  t.check("a folder with another name is found by the skill's own name", (await previews({ "SKILL.md": skillText("index"), "skills/flutter/SKILL.md": skillText("flutter-expert") }, "flutter-expert")) === "skills/flutter/SKILL.md");
  t.check("another skill's root file is never taken for it", /could not find/.test(await previews({ "SKILL.md": skillText("index"), "skills/other/SKILL.md": skillText("other") }, "pdf")));

  let clock = Date.now(), searches = 0;
  const registry = repo({ "skills/flutter-ui/SKILL.md": skillText("flutter-ui") });
  const fetch = async (url) => url.includes("/api/search") ? (searches++, { ok: true, status: 200, text: async () => JSON.stringify({ skills: [{ source: "acme/skills", skillId: "flutter-ui", installs: 9 }] }) }) : registry(url);
  const userDir = join(out, "user-skills");
  const finder = finderFor(fetch, () => clock, userDir);
  const first = await finder.suggest("flutter", "w1", []);
  const second = await finder.suggest("flutter", "w1", []);
  t.check("a missing skill is offered once, with how to add it", /exists[\s\S]*Ask the person once[\s\S]*skill_install/.test(first.line) && second === undefined, JSON.stringify([first, second]));
  t.check("…and another project may be asked once too", !!(await finder.suggest("flutter", "w2", [])));
  t.check("one search per term per day", searches === 1);
  clock += 25 * 3600_000; await finder.suggest("flutter", "w3", []);
  t.check("…then it searches again", searches === 2);
  const have = await finder.suggest("flutter", "w1", ["flutter-ui"]);
  t.check("an installed skill is named for use", have.name === "flutter-ui" && /use "flutter-ui" \(installed\)/.test(have.line));
  await finder.install("acme/skills", "flutter-ui", "chat-1", "temp");
  const file = join(userDir, "flutter-ui", "SKILL.md");
  finder.chatGone("chat-1"); finder.sweep();
  t.check("deleting the chat no longer removes a temporary skill", existsSync(file));
  clock += F.UNUSED_MS - 60_000; finder.used("flutter-ui"); clock += F.UNUSED_MS - 60_000; finder.sweep();
  t.check("a skill used within 30 days stays", existsSync(file) && F.UNUSED_MS === 30 * 86_400_000);
  clock += 120_000; finder.sweep();
  t.check("30 days unused removes it", !existsSync(file));
  const index = readFileSync(join(root, "src/runtime/index.ts"), "utf8");
  t.check("skill_find is offered to Claude Code, Codex and the API agent", /const baseTools = [^\n]*skillFinderTools\(skillFinder, scope\)/.test(index) && /const deviceTools = [^\n]*\.\.\.baseTools\(scope\)/.test(index) && /return \[\.\.\.own, \.\.\.baseTools\(scope\)/.test(index) &&
    F.skillFinderTools(finder, { chatId: "c", workspaceId: "w", mode: () => "auto" }).some((x) => x.def.name === "skill_find") && /skill_find/.test(devicesNote(["skill_find"])));

  // ---- through a real turn manager --------------------------------------------------------------------------------------------
  const state = join(out, "state");
  mkdirSync(state);
  J.initJournal(state, () => {});
  const ws = { id: "w1", name: "Shop", path: proj };
  const chats = new ChatStore(state);
  const ledger = new LedgerStore(state);
  const lessons = new LessonStore(state);
  const calls = [];
  let script = async () => {};
  const engine = (id) => ({ id, run: async (input, say, host) => {
    calls.push({ engine: id, chatId: host.chat.id, model: host.chat.model, effort: host.chat.effort, text: input.text });
    if (input.text.includes("You are the advisor")) { say("ADVICE: round the total before saving it."); return; }
    host.setEngineState({ engine_session: `${id}-${host.chat.id}` });
    await script(input, say, host);
  } });
  const claude = engine("claude-code"), codex = engine("codex");
  const asked = [];
  const tm = new TurnManager({
    engine: (chat) => (chat.engine === "codex" ? codex : claude), workspace: (id) => (id === ws.id ? ws : undefined), chats, defaultMode: () => "auto", rootOf: () => proj,
    broadcast: () => {}, log: () => {}, ledger, lessons, autoContinue: () => 3,
    autoModel: { codexModelIds: () => codexIds, opusBlocked: () => false, codexInstalled: () => true },
    skillSearch: async (term) => { asked.push(term); return { line: `Skill: use "flutter-ui" (installed).`, name: "flutter-ui" }; },
    skillUsed: () => {},
  });
  const idle = async (id) => { for (let quiet = 0; quiet < 4; ) { await sleep(40); quiet = tm.runningChats().includes(id) ? 0 : quiet + 1; } };
  const say = async (chat, text) => { const sub = tm.submit(ws.id, chat.id, text); await tm.whenDone(sub.turn_id); await idle(chat.id); return sub.turn_id; };
  const reply = (chat, turn) => chats.transcript(chat.id).find((m) => m.turn_id === turn && m.role === "assistant");
  const partOf = (chat, turn, kind) => reply(chat, turn)?.parts?.find((p) => p.kind === kind);
  const autoChat = (level, over = {}) => { const c = chats.create(ws.id, "auto", { engine: "claude-code", model: SONNET }); chats.setAuto(c.id, { level, ...over }); return chats.get(c.id); };
  const of = (chat) => calls.filter((c) => c.chatId === chat.id);
  const bash = (host, id, cmd, output, failed) => { host.toolStart({ call_id: id, tool: "Bash", summary: "Run command", detail: cmd }, false); host.toolEnd(id, { output, is_error: failed }); };

  // the brief of a step Opscode sends by itself
  lessons.add({ workspace: ws.id, kind: "avoid", text: "Never change the invoice number format.", example: { chat_id: "old", at: new Date().toISOString() } });
  lessons.add({ workspace: ws.id, kind: "env", text: "Flutter is installed under fvm.", example: { chat_id: "old", at: new Date().toISOString() } });
  const stepChat = autoChat("saver", { codex_for_build: true });
  script = async (input, _say, host) => {
    if (/plan the receipt/.test(input.text)) ledger.checkpoint(host.chat.id, { plan: [{ step: "Add the receipt screen", status: "pending", size: "normal", done_when: "the screen shows the total", risks: ["empty cart"] }, { step: "Add the share button", status: "pending", size: "normal" }] });
  };
  await say(stepChat, "please plan the receipt screen");
  // The new worker first asks what it does not know (its own call, with the brief); the next call is the work.
  const working = () => of(stepChat).find((c) => /Brief for this work:/.test(c.text) && !/you are taking this task over/.test(c.text));
  await waitFor(() => working(), 5000); await idle(stepChat.id);
  const step = working();
  t.check("a worker that takes over reads the brief before it asks its questions", of(stepChat).some((c) => /you are taking this task over[\s\S]*Brief for this work:/.test(c.text)));
  t.check("the step goes to Codex with a brief instead of the bare step text", step?.engine === "codex" && /^Next steps? of your plan:/m.test(step.text) && /Brief for this work:/.test(step.text) && /What to do:\n- Add the receipt screen/.test(step.text), step?.text?.slice(0, 400));
  t.check("…with the don'ts, past mistakes, checks and the skill found for a Flutter step", /Never change the invoice number format\./.test(step.text) && /empty cart/.test(step.text) && /Flutter is installed under fvm\./.test(step.text) && /the screen shows the total/.test(step.text) && /use "flutter-ui"/.test(step.text) && asked.includes("flutter"));
  t.check("…each lesson appears once (the brief holds them)", step.text.split("Flutter is installed under fvm.").length === 2);
  t.check("the chat shows the short step message, not the whole brief", !chats.transcript(stepChat.id).some((m) => m.role === "user" && /Brief for this work/.test(m.text)));
  await idle(stepChat.id);
  const used = () => J.todaysEvents().filter((e) => e.kind === "skill_used");
  t.check("the journal records the skill used and whether the proof passed", used().some((e) => e.skill === "flutter-ui" && typeof e.passed === "boolean"), JSON.stringify(used()));

  // a skill read from its file counts too
  script = async (_input, _say, host) => { host.toolStart({ call_id: "r", tool: "Read", summary: "Read SKILL.md", detail: "/home/u/skills/razorpay-flows/SKILL.md" }, false); host.toolEnd("r", { output: "steps", is_error: false }); };
  const reader = chats.create(ws.id, "auto", { engine: "claude-code", model: SONNET });
  await say(reader, "read it");
  t.check("…also a skill an engine reads from its file", used().some((e) => e.skill === "razorpay-flows"));
  const report = await buildReport(state);
  t.check("the daily report lists skills used and their pass rate", report.records.skills.some((x) => x.name === "flutter-ui" && x.used >= 1) && /Skills used: .*flutter-ui \(\d+ turns?, \d+ of \d+ checked passed\)/.test(reportMarkdown(report)), reportMarkdown(report).split("\n").find((l) => /Skills/.test(l)));

  // stuck: advice on the second failed fix, not the first
  const stuckChat = autoChat("balanced");
  script = async (_input, reply_, host) => { bash(host, `t${calls.length}`, "npm test", "AssertionError: total is 10.001", true); reply_("I changed it."); };
  await say(stuckChat, "add the cart total");
  const fix1 = await say(stuckChat, "it is still not working");
  const fix2 = await say(stuckChat, "still broken");
  const advisorCalls = () => calls.filter((c) => /You are the advisor/.test(c.text));
  t.check("no advice on the first fix, nor after the first failed one", advisorCalls().length === 0 && !partOf(stuckChat, fix1, "route").advice && !partOf(stuckChat, fix2, "route").advice && partOf(stuckChat, fix2, "route").role === "fix", JSON.stringify(partOf(stuckChat, fix2, "route")));
  const before = chats.get(stuckChat.id).model;
  const fix3 = await say(stuckChat, "still broken");
  const worker = of(stuckChat).at(-1);
  t.check("after the second failed fix one short advisor call runs on Opus", advisorCalls().length === 1 && advisorCalls()[0].model === OPUS && advisorCalls()[0].chatId !== stuckChat.id, JSON.stringify(advisorCalls().map((c) => c.model)));
  t.check("…it reads the task record and the last failure", /The task record:[\s\S]*The last failure:[\s\S]*npm test/.test(advisorCalls()[0].text));
  t.check("…its answer reaches the same worker as a reminder", worker.model === before && /<system-reminder>\nTwo fixes in a row failed[\s\S]*ADVICE: round the total/.test(worker.text) && partOf(stuckChat, fix3, "route").advice === true, worker.text.slice(-400));
  t.check("…the chat shows it, the hidden chat is gone, the journal says advice", reply(stuckChat, fix3).parts.some((p) => p.kind === "tool" && p.tool === "advisor" && /ADVICE/.test(p.output)) && chats.reviewChatIds().length === 0 && J.todaysEvents().some((e) => e.kind === "handoff" && e.what === "advice"));
  await say(stuckChat, "still broken");
  t.check("the next fix does not ask again at once", advisorCalls().length === 1);

  // a failure of this computer
  const envChat = autoChat("balanced");
  script = async (_input, reply_, host) => {
    host.planUpdated([{ step: "Start the database", status: "in_progress", size: "normal" }, { step: "Run the api test", status: "pending", size: "normal" }]);
    bash(host, `e${calls.length}`, "docker compose up -d", docker, true); reply_("Docker would not start.");
  };
  const envTurn = await say(envChat, "start the database");
  await sleep(150);
  const check = partOf(envChat, envTurn, "check");
  t.check("the turn ends with the exact blocker and the fix", check?.items.some((x) => x.code === "env_blocked" && /Blocked: Cannot connect to the Docker daemon.*Fix: Start Docker/.test(x.text)), JSON.stringify(check));
  t.check("…and no next step or fix turn starts by itself", of(envChat).length === 1, String(of(envChat).length));
  script = async () => {};
  const after = await say(envChat, "okay, then show me the compose file");
  t.check("…and the next message is not routed as a fix", partOf(envChat, after, "route").role !== "fix", JSON.stringify(partOf(envChat, after, "route")));

  const again = chats.create(ws.id, "auto", { engine: "claude-code", model: SONNET });
  let stopped = false;
  script = async (input, reply_, host) => {
    bash(host, "a1", "docker ps", docker, true);
    bash(host, "a2", "ls", "src", false); // only a look: nothing changed
    host.toolStart({ call_id: "a3", tool: "Bash", summary: "Run command", detail: "docker  ps" }, false);
    stopped = input.signal.aborted;
    if (!stopped) reply_("ran it again");
  };
  const againTurn = await say(again, "check the containers");
  t.check("the same blocked command is not run a second time: the turn stops with the fix", stopped && /Opscode stopped here\. Blocked: .*Fix: Start Docker/.test(reply(again, againTurn).text) && reply(again, againTurn).status === "complete" && reply(again, againTurn).parts.some((p) => p.call_id === "a3" && p.status === "denied"), reply(again, againTurn).text);
  const fixed = chats.create(ws.id, "auto", { engine: "claude-code", model: SONNET });
  script = async (input, reply_, host) => {
    bash(host, "b1", "docker ps", docker, true);
    bash(host, "b2", "open -a Docker", "", false);
    host.toolStart({ call_id: "b3", tool: "Bash", summary: "Run command", detail: "docker ps" }, false);
    if (!input.signal.aborted) { host.toolEnd("b3", { output: "ok", is_error: false }); reply_("Docker is up."); }
  };
  const fixedTurn = await say(fixed, "check the containers");
  t.check("after something was done about it, the command may run again", /Docker is up\./.test(reply(fixed, fixedTurn).text) && !partOf(fixed, fixedTurn, "check")?.items.some((x) => x.code === "env_blocked"));

  const edited = chats.create(ws.id, "auto", { engine: "claude-code", model: SONNET });
  script = async (input, reply_, host) => {
    bash(host, "c1", "npm run lint", "eslint: command not found", true);
    host.toolStart({ call_id: "c2", tool: "Edit", summary: "Edit package.json" }, false); host.toolEnd("c2", { output: "ok", is_error: false });
    host.toolStart({ call_id: "c3", tool: "Bash", summary: "Run command", detail: "npm run lint" }, false);
    if (!input.signal.aborted) { host.toolEnd("c3", { output: "clean", is_error: false }); reply_("Lint passes."); }
  };
  const editedTurn = await say(edited, "fix the lint setup");
  t.check("…and after a file edit", /Lint passes\./.test(reply(edited, editedTurn).text));

  // the person's rule, and "Not for this"
  script = async () => {};
  const rule = lessons.add({ workspace: ws.id, kind: "model", text: "use Codex for normal work", example: { chat_id: "old", at: new Date().toISOString() } });
  const ruled = autoChat("balanced");
  const r1 = await say(ruled, normal);
  const chip = partOf(ruled, r1, "route");
  t.check("through the chat: the rule picks the model and the chip says so", chip.engine === "codex" && chip.rule?.id === rule.id && chip.rule.label === "your rule for normal work" && /Codex: your rule/.test(chip.note), JSON.stringify(chip));
  const off = tm.ruleNotForThis(ruled.id, r1).route;
  tm.ruleNotForThis(ruled.id, r1);
  t.check("“Not for this” marks the chip and weakens the lesson once", off.rule.off === true && lessons.list(ws.id).find((l) => l.id === rule.id).hurt === 1, JSON.stringify(off));
  const r2 = await say(ruled, "show the oldest orders at the top of the list instead");
  t.check("…and the rule is not used for that chat's next message", partOf(ruled, r2, "route").engine === "claude-code" && !partOf(ruled, r2, "route").rule, JSON.stringify(partOf(ruled, r2, "route")));
  let refused = "";
  try { tm.ruleNotForThis(ruled.id, r2); } catch (e) { refused = e.message; }
  t.check("…a reply no rule chose refuses it", /no rule/.test(refused));
  const ui = readFileSync(join(root, "src/islands/message.tsx"), "utf8"), chatJs = readFileSync(join(root, "src/renderer/chat.js"), "utf8"), methods = readFileSync(join(root, "src/runtime/methods.ts"), "utf8");
  t.check("the chip has the button, and it calls the runtime (source)", /Not for this/.test(ui) && /chat\.route_not_this/.test(chatJs) && /chat\.route_not_this/.test(methods));

  // the person's words, typed in a chat, route that very message and the next
  const spokenRule = autoChat("balanced", { codex_for_build: true });
  const w1 = await say(spokenRule, "Sensitive thing, backend inside changes, so I need you Sonnet use, not Terra");
  const w2 = await say(spokenRule, "change how the refund is saved in the backend endpoint please");
  const said2 = partOf(spokenRule, w2, "route");
  t.check("through the chat: the words become a rule and the next matching message says it used it", said2.model === SONNET && said2.engine === "claude-code" && said2.rule?.label === "your rule for sensitive backend", JSON.stringify([partOf(spokenRule, w1, "route"), said2]));
  const chipView = join(out, "chip.cjs");
  await build({
    stdin: { contents: `import React from "react"; import { renderToStaticMarkup } from "react-dom/server"; import { Message } from "./src/islands/message";
export const render = (route) => renderToStaticMarkup(React.createElement(Message, { m: { turnId: "t", status: "complete", parts: [route] }, on: { ruleNotForThis: () => {} } }));`, resolveDir: root },
    tsconfig: join(root, "tsconfig.islands.json"), bundle: true, platform: "node", format: "cjs", outfile: chipView, logLevel: "silent",
  });
  const { render } = (await import(chipView)).default;
  const html = render(said2), offHtml = render({ ...said2, rule: { ...said2.rule, off: true } });
  t.check("the real chip shows the rule and its button; after “Not for this” the button is gone", /your rule for sensitive backend/.test(html) && /<button[^>]*route-not pxwave[^>]*>Not for this<\/button>/.test(html) && !/Not for this<\/button>/.test(offHtml) && /rule not used here/.test(offHtml), html.slice(0, 300));

  // ---- the voice agent --------------------------------------------------------------------------------------------------------
  const settings = new SettingsStore(state);
  t.check("say-back is on by default and can be turned off", settings.get().voice_say_back === true && settings.update({ voice_say_back: false }).voice_say_back === false);
  let sessions = 0, sayBack = true, learned = [];
  const voiceLessons = new LessonStore(join(out, "voice-lessons"));
  const service = new VoiceAgentService({
    chats, turns: tm, workspace: () => ws, workspaces: () => [ws], rootOf: () => proj, broadcast: () => {}, log: () => {}, mcpUrl: () => "http://localhost/unused",
    settings: () => ({ ...settings.get(), voice_say_back: sayBack }), defaultEngine: () => ({ engine: "claude-code", model: OPUS }), engineProblem: () => undefined,
    learnLessons: (wid, chatId, text) => voiceLessons.learn(wid, chatId, text), lessonTexts: (wid) => [...learned, ...voiceLessons.list(wid).map((l) => l.text)],
    voice: { status: async () => ({ helper: true, available: true }), stop: () => {}, vad: () => {}, converse: () => ({ session: `v${++sessions}` }) },
    tts: { status: () => ({ installed: true }), warm: () => {}, release: () => {}, speakLive: () => ({ session: "tts" }), feed: () => {}, stop: () => {}, finish: () => {}, snapshot: () => undefined },
  });
  const started = await service.start({ workspace_id: ws.id });
  t.check("the voice brain defaults to Sonnet, not the chat's default model", started.picks.brain.model === SONNET, JSON.stringify(started.picks.brain));
  script = async () => {};
  const workStart = (input) => service.s.tools.find((x) => x.def.name === "work_start").run(input, {});
  const brief_ = "Goal: add the export of orders. Where: the orders screen. Done when: the file opens.";
  service.s.lastHeard = "add an export button to the orders screen and email it to the vendor";
  const no = await workStart({ brief: brief_, title: "Order export" });
  t.check("real work is not started before the say-back and the yes", no.is_error && /Say back in one short sentence/.test(no.output) && service.s.workers.length === 0, no.output);
  const yes = await workStart({ brief: brief_, title: "Order export", confirmed: true });
  t.check("…after the yes it starts", !yes.is_error && service.s.workers.length === 1, yes.output);
  service.s.lastHeard = "fix the typo in the header label";
  t.check("a small change starts at once", !(await workStart({ brief: "Goal: fix the typo in the header label. Done when: it reads right.", title: "Header typo" })).is_error);
  service.s.lastHeard = "rewrite the whole checkout flow";
  learned = ["Don't ask me before starting work."];
  t.check("a “don't ask before starting” lesson turns it off for the project", !(await workStart({ brief: "Goal: rewrite checkout totals. Done when: the totals match.", title: "Checkout rewrite" })).is_error);
  learned = [];
  t.check("say-back is on again without that lesson", (await workStart({ brief: "Goal: change vendor roles. Done when: roles save.", title: "Vendor roles" })).is_error);
  service.say(started.session, "don't ask me before starting work");
  service.s.lastHeard = "change how vendor roles are saved";
  t.check("saying “don't ask me before starting work” turns it off for the project, and approves nothing", voiceLessons.list(ws.id).length === 1 && !(await workStart({ brief: "Goal: change vendor roles. Done when: roles save.", title: "Vendor roles" })).is_error && service.s.trusted === false);
  for (const l of voiceLessons.list(ws.id)) voiceLessons.remove(l.id);
  sayBack = false;
  for (const id of tm.runningChats()) await idle(id);
  const bySetting = await workStart({ brief: "Goal: speed up the nightly report job. Done when: it finishes in a minute.", title: "Report speed" });
  t.check("…and so does the setting", !bySetting.is_error, bySetting.output);
  t.check("“don’t ask me before starting” does not switch on self-approval; “you decide” still does", spokenTrust("don't ask me before starting work") === null && spokenTrust("start the work without asking") === null && spokenTrust("shuru karne se pehle mat puchho") === null && spokenTrust("don't ask me, you decide") === "on" && spokenTrust("ask me first") === "off");
  const prompt = readFileSync(join(root, "src/runtime/voiceagent/prompt.ts"), "utf8");
  t.check("the voice prompt asks for the say-back when it is on (source)", /o\.sayBack \?[^\n]*say back in one short sentence what you understood/.test(prompt));
  t.check("the window picks Sonnet for the voice brain when nothing was chosen (source)", /const sonnet = cat\.find[\s\S]{0,200}if \(sonnet\) return/.test(readFileSync(join(root, "src/renderer/voicechat.js"), "utf8")));
  for (const id of tm.runningChats()) await idle(id);
  service.close();
  await sleep(350);
} finally {
  rmSync(out, { recursive: true, force: true });
}
process.exitCode = t.finish();
