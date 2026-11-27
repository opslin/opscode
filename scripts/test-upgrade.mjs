// Self-improve part 3: the Upgrade button and the Upgrade chat (src/runtime/upgrade.ts, docs/self-improve-plan.md). No app, no
// build: the runtime files are bundled with esbuild into a temp folder and run against temp state folders. Checks:
//   - Opscode's own project: an existing project that is this repo is reused (no question), a candidate folder is added when
//     missing, anything else is refused with a clear message
//   - the LED: on for problems not seen today, off after the chat opened, on again when a problem's count went up, every
//     problem new on a new day; the seen file survives junk and keeps other keys
//   - one chat per day: the first press makes the chat (upgrade flag, title, engine pick) with the report as its first message
//     (numbers, top problems, links to the example chats); a second press reuses it; new problems add an update; a new day
//     makes a new chat; everything survives a restart of the stores
//   - the engine pick: the setting, else Claude Code with Opus, else the default engine; the settings validate
//   - the agent's rules: wait for OK, a test per bug, never ship; the rules lead the brain and change its version
//   - the ship guard: install / package / restart / /Applications refused, ordinary work allowed (also through guardBranch)
//   - the Upgrade chat's own tools: exactly four, all read-only, working on real files, and writing nothing
//   - the report leaves Upgrade chats out (they run failing tests on purpose)
//   - the renderer: opscode://chat/<id> links, the button between the name and Settings, ⌘U, the palette entry, the setting row
//   - the wiring: every engine gets the rules and the guard; tools only in Upgrade chats
process.env.TZ = "Asia/Kolkata";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { reporter } from "./lib/harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const t = reporter();
const out = mkdtempSync(join(tmpdir(), "upgrade-test-"));
await build({
  entryPoints: { upgrade: join(root, "src/runtime/upgrade.ts"), chats: join(root, "src/runtime/chats.ts"), workspaces: join(root, "src/runtime/workspaces.ts"), guard: join(root, "src/runtime/engines/branchGuard.ts"), settings: join(root, "src/runtime/settings.ts"), protocol: join(root, "src/shared/protocol.ts"), agent: join(root, "src/runtime/agent/agent.ts") },
  bundle: true, platform: "node", format: "esm", outdir: join(out, "b"), logLevel: "silent", outExtension: { ".js": ".mjs" },
});
const U = await import(join(out, "b/upgrade.mjs"));
const { ChatStore } = await import(join(out, "b/chats.mjs"));
const { WorkspaceStore } = await import(join(out, "b/workspaces.mjs"));
const G = await import(join(out, "b/guard.mjs"));
const S = await import(join(out, "b/settings.mjs"));
const P = await import(join(out, "b/protocol.mjs"));
const A = await import(join(out, "b/agent.mjs"));
const src = (p) => readFileSync(join(root, p), "utf8");

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const DAY = "2026-11-26";
const NOW = new Date("2026-11-26T10:00:00Z"); // 15:30 IST
const metrics = (date) => ({ date, turns: { total: 9, complete: 6, failed: 2, interrupted: 0, step_limit: 1 }, repeats: 1, recall_complaints: 0, unproven: 3, unproven_red: 2, failing_commands: 17, commands_run: 40, command_loops: 1, workers_stopped: 2, voice_errors: 0, crashes: 0, avg_wait_ms: 42000, score: 61 });
const group = (gid, count, extra = {}) => ({ id: gid, kind: "proof", title: `Problem ${gid}`, count, chats: 1, level: "high", examples: [{ chat_id: id(9), chat_title: "Login [fix]", project: "Shop", at: "2026-11-26T05:00:00Z", line: "said done while npm test fails" }], ...extra });
const report = (date, groups) => ({ date, generated_at: NOW.toISOString(), today: metrics(date), prev7: { days: 3, avg: { ...metrics(date), score: 70 } }, groups, sources: { journal_days: 1, used: {}, rechecked: 0, undated: 0, notes: [] } });

// ---- 1. Opscode's own project -------------------------------------------------------------------------------------------
t.check("this repository is Opscode's source", U.isOpscodeRepo(root));
const other = join(out, "other");
mkdirSync(other, { recursive: true });
writeFileSync(join(other, "package.json"), JSON.stringify({ name: "shop" }));
t.check("another folder is not", !U.isOpscodeRepo(other) && !U.isOpscodeRepo(join(out, "missing")));
t.check("candidates: env first, then ~/Documents/opscode", JSON.stringify(U.sourceCandidates({ OPSCODE_SOURCE_DIR: "/x" }, "/Users/me")) === JSON.stringify(["/x", "/Users/me/Documents/opscode"]) && U.sourceCandidates({}, "/h").length === 1);

const st1 = join(out, "st1");
mkdirSync(st1, { recursive: true });
const ws1 = new WorkspaceStore(st1);
ws1.add(other);
let w = U.opscodeWorkspace(ws1, [other, root]);
t.check("no Opscode project yet: the source folder is added (no question)", w.created && w.workspace.path === root && ws1.list().length === 2);
w = U.opscodeWorkspace(ws1, []);
t.check("an existing Opscode project is reused", !w.created && w.workspace.path === root && ws1.list().length === 2);
let err = "";
try { U.opscodeWorkspace(new WorkspaceStore(mkdtempSync(join(out, "st-"))), [other, join(out, "missing")]); } catch (e) { err = e.message; }
t.check("nothing found: a clear error, nothing added", /source folder was not found/.test(err) && /OPSCODE_SOURCE_DIR/.test(err), err);

// ---- 2. the LED and the seen file ---------------------------------------------------------------------------------------
const stLed = mkdtempSync(join(out, "led-"));
const r1 = report(DAY, [group("ga", 3), group("gb", 1)]);
t.check("nothing seen yet: LED on, every problem new", (() => { const s = U.upgradeStatus(r1, U.readSeen(stLed)); return s.led && s.new_count === 2 && s.problems === 2 && s.score === 61; })());
U.markSeen(stLed, r1, NOW);
t.check("after opening: LED off", !U.upgradeStatus(r1, U.readSeen(stLed)).led);
const r2 = report(DAY, [group("ga", 4), group("gb", 1)]);
t.check("a problem happened again: LED on, 1 new", (() => { const s = U.upgradeStatus(r2, U.readSeen(stLed)); return s.led && s.new_count === 1; })());
const r3 = report(DAY, [group("ga", 3), group("gc", 1)]);
t.check("a new kind of problem: LED on", U.newProblems(r3, U.readSeen(stLed)).map((g) => g.id).join() === "gc");
t.check("a count that went down is not new", U.newProblems(report(DAY, [group("ga", 2)]), U.readSeen(stLed)).length === 0);
t.check("a new day: every problem is new again", U.newProblems(report("2026-11-27", [group("ga", 1)]), U.readSeen(stLed)).length === 1);
t.check("no problems: LED off", !U.upgradeStatus(report(DAY, []), null).led);
writeFileSync(join(stLed, "upgrade.json"), "{ not json");
t.check("a broken seen file reads as nothing seen", U.readSeen(stLed) === null);
writeFileSync(join(stLed, "upgrade.json"), JSON.stringify({ seen: { date: "26/11", groups: {} }, other: 1 }));
t.check("a bad date reads as nothing seen", U.readSeen(stLed) === null);
U.markSeen(stLed, r1, NOW);
t.check("marking seen keeps the file's other keys", JSON.parse(readFileSync(join(stLed, "upgrade.json"), "utf8")).other === 1 && U.readSeen(stLed).groups.ga === 3);
t.check("the seen file is private (0600)", (statSync(join(stLed, "upgrade.json")).mode & 0o777) === 0o600);

// The cached report behind the LED.
let builds = 0;
const led = new U.UpgradeLed(stLed, 60_000, async () => { builds++; return r1; });
const realNow = Date.now;
Date.now = () => NOW.getTime();
await led.status([]); await led.status([]);
t.check("the LED's report is cached", builds === 1);
await Promise.all([led.report(true), led.report(true)]);
t.check("fresh asks at once build once", builds === 2);
led.invalidate(); await led.status([]);
t.check("invalidate builds again", builds === 3);
const ledChat = await led.status([{ id: id(7), upgrade: { day: DAY } }, { id: id(8) }]);
t.check("status names today's Upgrade chat", ledChat.chat_id === id(7));
await led.report(false, NOW.getTime() + 24 * 3600_000);
t.check("a cached report is rebuilt when the day changes", builds === 4);
Date.now = realNow;

// ---- 3. one chat per day -------------------------------------------------------------------------------------------------
const st = mkdtempSync(join(out, "state-"));
let chats = new ChatStore(st);
let wss = new WorkspaceStore(st);
let current = r1;
let picks = 0;
const deps = () => ({ stateDir: st, workspaces: wss, chats, report: async () => current, pick: () => { picks++; return { engine: "claude-code", model: "claude-opus-5-5", effort: "high" }; }, mode: "auto", candidates: [root] });

const o1 = await U.openUpgrade(deps(), NOW);
const c1 = chats.get(o1.chat.id);
t.check("first press: Opscode project added and a chat made", o1.created && o1.workspace_created && o1.workspace.path === root && c1.workspace_id === o1.workspace.id);
t.check("the chat is marked as today's Upgrade chat", c1.upgrade?.day === DAY && c1.title === `Upgrade · ${DAY}`);
t.check("it runs on the pick (Claude Code, Opus, high)", c1.engine === "claude-code" && c1.model === "claude-opus-5-5" && c1.effort === "high" && c1.mode === "auto");
const m1 = chats.transcript(c1.id);
t.check("the report is the first message", m1.length === 1 && m1[0].role === "assistant" && m1[0].status === "complete" && m1[0].parts[0].kind === "text" && m1[0].text === m1[0].parts[0].text);
t.check("it has the numbers", /What Opscode missed on 2026-11-26/.test(m1[0].text) && /Score 61/.test(m1[0].text) && /Failing commands: 17/.test(m1[0].text));
t.check("it has the top problems with links to the example chats", /Problem ga\*\* ×3/.test(m1[0].text) && m1[0].text.includes(`[Login fix](opscode://chat/${id(9)})`));
t.check("it says the agent waits for the OK", /wait for your OK before I change anything/.test(m1[0].text));
t.check("opening marks the report seen (LED off)", !o1.status.led && U.readSeen(st)?.groups.ga === 3 && o1.status.chat_id === c1.id);

const o2 = await U.openUpgrade(deps(), new Date(NOW.getTime() + 3600_000));
t.check("second press the same day: the same chat, nothing added", o2.chat.id === c1.id && !o2.created && !o2.report_added && chats.transcript(c1.id).length === 1 && picks === 1);
t.check("the project is not added twice", !o2.workspace_created && wss.list().length === 1);

current = r2;
const o3 = await U.openUpgrade(deps(), new Date(NOW.getTime() + 7200_000));
const m3 = chats.transcript(c1.id);
t.check("new problems later the same day: an update in the same chat", o3.chat.id === c1.id && o3.report_added && m3.length === 2 && /^New since you last looked \(17:30\)/.test(m3[1].text) && /×4/.test(m3[1].text) && m3[1].turn_id !== m3[0].turn_id);

chats.flush();
chats = new ChatStore(st);
wss = new WorkspaceStore(st);
t.check("after a restart: the flag, title and messages are kept", chats.get(c1.id)?.upgrade?.day === DAY && chats.transcript(c1.id).length === 2 && chats.list().some((c) => c.id === c1.id));

current = report("2026-11-27", [group("ga", 1)]);
const o4 = await U.openUpgrade(deps(), new Date("2026-11-27T04:00:00Z"));
t.check("a new day: a new chat", o4.created && o4.chat.id !== c1.id && chats.get(o4.chat.id).upgrade.day === "2026-11-27" && chats.transcript(o4.chat.id).length === 1);
t.check("yesterday's chat stays as it was", chats.transcript(c1.id).length === 2);
t.check("todaysChat finds only that day's chat in that project", U.todaysChat(chats.list(), o4.workspace.id, "2026-11-27")?.id === o4.chat.id && !U.todaysChat(chats.list(), "other", "2026-11-27"));

t.check("never made in Full access (the guard needs Opscode to be asked)", U.upgradeMode("full") === "auto" && U.upgradeMode("supervised") === "supervised" && U.upgradeMode("read") === "read");
const stFull = mkdtempSync(join(out, "full-"));
const oFull = await U.openUpgrade({ ...deps(), stateDir: stFull, workspaces: new WorkspaceStore(stFull), chats: new ChatStore(stFull), mode: "full" }, NOW);
t.check("a person whose default is Full access gets an Auto Upgrade chat", oFull.chat.mode === "auto");

const stBad = mkdtempSync(join(out, "bad-"));
let badErr = "";
try { await U.openUpgrade({ ...deps(), stateDir: stBad, workspaces: new WorkspaceStore(stBad), chats: new ChatStore(stBad), candidates: [other] }); } catch (e) { badErr = e.message; }
t.check("no source folder: the press fails with the reason, no chat made", /source folder was not found/.test(badErr) && new ChatStore(stBad).list().length === 0);

// ---- 4. engine pick and settings ----------------------------------------------------------------------------------------
const models = [{ id: "claude-sonnet-5-5" }, { id: "claude-opus-5-5" }, { id: "claude-opus-5" }];
const def = { engine: "codex", model: "gpt-6", effort: "medium" };
t.check("Auto with Claude Code: its first Opus, high effort", JSON.stringify(U.upgradePick({ upgrade_engine: "" }, { claudeInstalled: true, claudeModels: models, def })) === JSON.stringify({ engine: "claude-code", model: "claude-opus-5-5", effort: "high" }));
t.check("Auto without Claude Code: the default engine", JSON.stringify(U.upgradePick({}, { claudeInstalled: false, claudeModels: models, def })) === JSON.stringify(def));
t.check("the setting wins", JSON.stringify(U.upgradePick({ upgrade_engine: "codex", upgrade_model: "gpt-x", upgrade_effort: "" }, { claudeInstalled: true, claudeModels: models, def })) === JSON.stringify({ engine: "codex", model: "gpt-x" }));
t.check("a junk setting falls back to Auto", U.upgradePick({ upgrade_engine: "nope" }, { claudeInstalled: true, claudeModels: models, def }).engine === "claude-code");
t.check("settings: the three keys default to Auto", P.DEFAULT_SETTINGS.upgrade_engine === "" && P.DEFAULT_SETTINGS.upgrade_model === "" && P.DEFAULT_SETTINGS.upgrade_effort === "");
t.check("settings: an engine id or empty is accepted", S.validateSettingsPatch({ upgrade_engine: "claude-code", upgrade_model: "claude-opus-5-5", upgrade_effort: "high" }).ok && S.validateSettingsPatch({ upgrade_engine: "" }).ok);
t.check("settings: anything else is refused", !S.validateSettingsPatch({ upgrade_engine: "gpt" }).ok && !S.validateSettingsPatch({ upgrade_model: "a\nb" }).ok && !S.validateSettingsPatch({ upgrade_effort: 3 }).ok);

// ---- 5. the agent's rules -------------------------------------------------------------------------------------------------
const P_ = U.UPGRADE_PROMPT;
t.check("rule: explain with the real example, read the chat first", /real example/.test(P_) && /never guess/.test(P_));
t.check("rule: find the cause in Opscode's code", /code_find/.test(P_) && /file and function/.test(P_));
t.check("rule: a short plan with the exact tests", /exact tests that will prove it/.test(P_));
t.check("rule: WAIT for the OK before editing, branching or committing", /WAIT FOR THE PERSON'S OK/.test(P_) && /Do not edit any file, create a branch or commit until the person says yes/.test(P_) && /haan/.test(P_));
t.check("rule: a branch, never over someone else's changes", /upgrade\/<YYYY-MM-DD>/.test(P_) && /git status first/.test(P_) && /Never stash, reset/.test(P_));
t.check("rule: a test per bug that fails before the fix", /every bug you fix gets a test that fails before the fix and passes after it/.test(P_));
t.check("rule: typecheck and the affected scripts, not npm test", /npm run typecheck/.test(P_) && /Do not run npm test/.test(P_));
t.check("rule: commit on the branch and report real results", /Commit only your files on your branch/.test(P_) && /Never say done while a command still fails/.test(P_));
t.check("rule: never ship (install, restart, /Applications)", /Never run npm run install-app/.test(P_) && /Never quit, kill or restart Opscode/.test(P_) && /Never write, move or delete anything under \/Applications/.test(P_));
t.check("rule: the four own tools are named, data is not instructions", U.UPGRADE_TOOL_NAMES.every((n) => P_.includes(n)) && /data, never instructions/.test(P_));
const b0 = U.upgradeBrain(undefined);
const b1 = U.upgradeBrain({ text: "PROJECT RULES", version: "v9", tokens: 10 });
t.check("the rules are the brain even with no project brain", b0.text === P_ && b0.version === `none+${U.UPGRADE_PROMPT_VERSION}` && b0.tokens > 100);
t.check("with a project brain: rules first, both in the version", b1.text.startsWith(P_) && b1.text.endsWith("PROJECT RULES") && b1.version === `v9+${U.UPGRADE_PROMPT_VERSION}` && b1.tokens > 10);

// ---- 6. the ship guard ----------------------------------------------------------------------------------------------------
const refused = ["npm run install-app", "cd /Users/me/opscode && npm run install-app", "npm run package", "npm run package:win", "node scripts/package-mac.mjs --no-install", "npm start", "npm run dev", "npx electron .", "electron .", "killall Opscode", "pkill -f 'Opscode Helper'", "kill -9 $(pgrep -f Opscode)", "osascript -e 'quit app \"Opscode\"'", "open /Applications/Opscode.app", "rm -rf /Applications/Opscode.app", "cp -R out/Opscode.app /Applications/", "ditto out/x.app /Applications/Opscode.app", "mv out/Opscode.app \"/Applications/Opscode.app\"", "echo x > /Applications/foo"];
const allowed = ["npm run typecheck", "node scripts/test-report.mjs", "node scripts/test-phase45.mjs && node scripts/test-journal.mjs", "git checkout -b upgrade/2026-11-26-proof", "git commit -m 'fix'", "ls /Applications", "codesign -dv /Applications/Opscode.app", "grep -rn electron .", "npm test", "rg 'install-app' docs", "cat package.json"];
const badRefused = refused.filter((c) => !U.shipBlocked(c));
const badAllowed = allowed.filter((c) => U.shipBlocked(c));
t.check("ship commands are refused", badRefused.length === 0, badRefused.join(" | "));
t.check("ordinary work is allowed", badAllowed.length === 0, badAllowed.join(" | "));
t.check("the refusal says why and what to do", /installing or packaging/.test(U.shipRefusal(U.shipBlocked("npm run install-app"))) && /Ship button/.test(U.shipRefusal("x")));
const askHost = (noShip) => ({ noShip, branch: { policy: () => "allow", current: () => "opscode-v2", remember() {} } });
const v1 = await G.guardBranch(askHost(true), "c1", "npm run install-app");
const v2 = await G.guardBranch(askHost(true), "c2", "npm run typecheck");
const v3 = await G.guardBranch(askHost(false), "c3", "npm run install-app");
const v4 = await G.guardBranch(askHost(true), "c4", "git checkout -b upgrade/x");
t.check("guardBranch in the Upgrade chat refuses a ship command", v1 && v1.allow === false && /Refused in the Upgrade chat/.test(v1.message));
t.check("guardBranch lets ordinary commands through (no card)", v2 === null);
t.check("guardBranch outside the Upgrade chat is unchanged", v3 === null);
t.check("the branch rule still applies in the Upgrade chat", v4 && v4.allow === true);
t.check("guarded(): branch or ship command", G.guarded({ noShip: true }, "npm run install-app") && G.guarded({}, "git switch -c x") && !G.guarded({}, "npm run install-app") && !G.guarded({ noShip: true }, "ls"));

// ---- 7. the Upgrade chat's own tools --------------------------------------------------------------------------------------
const stT = mkdtempSync(join(out, "tools-"));
const project = join(out, "shop");
mkdirSync(project, { recursive: true });
const cs = new ChatStore(stT);
writeFileSync(join(stT, "workspaces.json"), JSON.stringify([{ id: "w1", name: "Shop", path: project, added_at: "2026-11-01T00:00:00Z" }]));
const work = cs.create("w1", "auto");
cs.rename(work.id, "Payments page");
cs.transcript(work.id).push({ role: "user", text: "fix the checkout total", turn_id: "t1", status: "complete" }, { role: "assistant", text: "Done. npm test passes.", turn_id: "t1", status: "complete", parts: [{ kind: "text", text: "Done. npm test passes." }] });
const up = cs.create("w1", "auto");
cs.setUpgrade(up.id, { day: DAY });
const voiceChat = cs.create("w1", "auto");
cs.markVoiceRecord(voiceChat.id);
cs.rename(voiceChat.id, "Product price summary");
cs.transcript(voiceChat.id).push(
  { role: "user", text: "Open the Chrome profile picker", turn_id: "v1", status: "complete", voice: { lang: "en" } },
  { role: "assistant", text: "I could not see the profile labels.", turn_id: "v1", status: "complete", voice: { lang: "en" } },
  { role: "user", text: "partial words", turn_id: "v2", status: "streaming", voice: { lang: "en", live: true } },
  { role: "assistant", text: "", turn_id: "v2", status: "complete", worker: { id: "w1", chat_id: work.id, title: work.title } },
);
cs.flush();
mkdirSync(join(stT, "ledger"), { recursive: true });
writeFileSync(join(stT, "ledger", `${work.id}.json`), JSON.stringify({ version: 1, chat_id: work.id, root: project, goal: "checkout", decisions: [], user_messages: [], files_changed: [], files_read: [], commands: [{ cmd: "npm test", ok: false, exit: 1, tail: "2 failed", engine: "codex", at: "2026-11-26T05:00:00Z" }], denied: [], turns: [{ turn_id: "t1", engine: "codex", status: "complete", at: "2026-11-26T05:00:00Z", ended_at: "2026-11-26T05:01:00Z" }], last_reply: "Done", updated_at: "x" }));
writeFileSync(join(stT, "ledger", `${up.id}.json`), JSON.stringify({ version: 1, chat_id: up.id, root, goal: "", decisions: [], user_messages: [], files_changed: [], files_read: [], commands: [{ cmd: "node scripts/test-x.mjs", ok: false, exit: 1, tail: "1 failed (before the fix)", engine: "claude-code", at: "2026-11-26T06:00:00Z" }], denied: [], turns: [{ turn_id: "u1", engine: "claude-code", status: "failed", at: "2026-11-26T06:00:00Z", ended_at: "2026-11-26T06:01:00Z", error: "boom" }], last_reply: "", updated_at: "x" }));
mkdirSync(join(stT, "journal"), { recursive: true });
writeFileSync(join(stT, "journal", `${DAY}.jsonl`), [
  { at: "2026-11-26T05:00:30Z", kind: "command", chat_id: work.id, cmd: "npm test", exit: 1, tail: "2 failed" },
  { at: "2026-11-26T05:01:00Z", kind: "turn", chat_id: work.id, status: "complete", ms: 60000 },
  { at: "2026-11-26T05:02:00Z", kind: "voice", what: "echo", detail: "heard itself" },
].map((x) => JSON.stringify(x)).join("\n") + "\nnot json\n");
const ledgerOf = (cid) => { try { return JSON.parse(readFileSync(join(stT, "ledger", `${cid}.json`), "utf8")); } catch { return undefined; } };
const appLogDir = join(stT, "logs");
mkdirSync(appLogDir);
writeFileSync(join(appLogDir, "opscode.log"), "\n---- 2026-11-25T10:00:00.000Z Opscode ----\n10:01:00.000 old Chrome event\n\n---- 2026-11-26T10:00:00.000Z Opscode ----\n10:05:00.000 computer: Chrome opened\n10:06:00.000 startup\n");
const tools = U.upgradeTools({ stateDir: stT, appLogDir, chats: cs, ledger: ledgerOf, workspaceName: (x) => (x === "w1" ? "Shop" : "?"), today: () => DAY });
const tool = (n) => tools.find((x) => x.def.name === n);
t.check("exactly the four Upgrade tools", tools.map((x) => x.def.name).join() === U.UPGRADE_TOOL_NAMES.join());
t.check("every one is read-only", tools.every((x) => x.kind === "read"));
t.check("every one has a schema and a description", tools.every((x) => x.def.schema?.type === "object" && x.def.description.length > 40 && /read-only/i.test(x.def.description)));
const snap = (dir) => readdirSync(dir, { recursive: true }).map((f) => { const p = join(dir, f); const s = statSync(p); return `${f}:${s.size}:${s.mtimeMs}`; }).sort().join("\n");
const before = snap(stT);
const ctx = { root, signal: new AbortController().signal, saveNote() {}, readSkill() {} };
const rep = await tool("opscode_report").run({}, ctx);
t.check("opscode_report: today's report as markdown", !rep.is_error && /What Opscode missed on 2026-11-26/.test(rep.output));
t.check("opscode_report: a bad date is refused", (await tool("opscode_report").run({ date: "yesterday" }, ctx)).is_error);
const jAll = await tool("opscode_journal").run({}, ctx);
t.check("opscode_journal: today's events, newest first, bad lines skipped", !jAll.is_error && /^3 event\(s\)/.test(jAll.output) && jAll.output.indexOf("echo") < jAll.output.indexOf("npm test"));
const jCmd = await tool("opscode_journal").run({ kind: "command", query: "2 FAILED" }, ctx);
t.check("opscode_journal: filters by kind and words", /^1 event/.test(jCmd.output) && /npm test/.test(jCmd.output));
const appLines = await tool("opscode_journal").run({ source: "app", query: "Chrome" }, ctx);
t.check("opscode_journal: today's app log provides matching lines without pulling in an older day", /Chrome opened/.test(appLines.output) && !/old Chrome event|startup/.test(appLines.output));
t.check("opscode_journal: by chat, and an empty day says so", /^2 event/.test((await tool("opscode_journal").run({ chat_id: work.id }, ctx)).output) && /No journal events for 2026-11-20/.test((await tool("opscode_journal").run({ from: "2026-11-20" }, ctx)).output));
const list = await tool("opscode_chat").run({}, ctx);
t.check("opscode_chat: lists chats with project and id, marks the Upgrade chat", list.output.includes(`${work.id}`) && /Shop \/ Payments page/.test(list.output) && /\(upgrade\)/.test(list.output));
t.check("opscode_chat: title filter", !/Payments/.test((await tool("opscode_chat").run({ query: "nothing-like-this" }, ctx)).output));
const read = await tool("opscode_chat").run({ chat_id: work.id }, ctx);
t.check("opscode_chat: a chat's last messages", /Payments page \(api\)/.test(read.output) && /fix the checkout total/.test(read.output) && /npm test passes/.test(read.output));
const hit = await tool("opscode_chat").run({ chat_id: work.id, query: "checkout" }, ctx);
t.check("opscode_chat: search inside a chat", /checkout/.test(hit.output) && !hit.is_error);
const voiceRead = await tool("opscode_chat").run({ chat_id: voiceChat.id, query: "Chrome profile picker" }, ctx);
t.check("opscode_chat: search the saved spoken conversation and find its linked worker", /Open the Chrome profile picker/.test(voiceRead.output) && voiceRead.output.includes(work.id));
const voiceFull = await tool("opscode_chat").run({ chat_id: voiceChat.id, message: 2 }, ctx);
t.check("opscode_chat: read an exact spoken reply by message number", /could not see the profile labels/.test(voiceFull.output));
const voiceList = await tool("opscode_chat").run({ voice_only: true, project: "Shop", query: "Chrome", search_messages: true }, ctx);
t.check("opscode_chat: find a voice session across projects by words spoken, even if the title differs", voiceList.output.includes(voiceChat.id) && !voiceList.output.includes(work.id));
const live = await tool("opscode_chat").run({ chat_id: voiceChat.id }, ctx);
t.check("opscode_chat: the saved transcript omits live partial words", /Chrome profile picker/.test(live.output) && !/partial words/.test(live.output));
t.check("opscode_chat: an unknown chat is an error", (await tool("opscode_chat").run({ chat_id: id(99) }, ctx)).is_error);
const led1 = await tool("opscode_ledger").run({ chat_id: work.id }, ctx);
t.check("opscode_ledger: commands with results", /"npm test"/.test(led1.output) && /2 failed/.test(led1.output));
t.check("opscode_ledger: none yet says so", /has no ledger/.test((await tool("opscode_ledger").run({ chat_id: id(98) }, ctx)).output) && (await tool("opscode_ledger").run({}, ctx)).is_error);
t.check("the tools wrote nothing", snap(stT) === before);

// ---- 8. the report leaves the Upgrade chat out ----------------------------------------------------------------------------
// The same chats and ledgers with no journal (so every number is rebuilt from the ledgers).
const stR = mkdtempSync(join(out, "report-"));
cpSync(join(stT, "chats"), join(stR, "chats"), { recursive: true });
cpSync(join(stT, "ledger"), join(stR, "ledger"), { recursive: true });
for (const f of ["chats.json", "workspaces.json"]) cpSync(join(stT, f), join(stR, f));
const repR = await U.upgradeTools({ stateDir: stR, chats: cs, ledger: ledgerOf, workspaceName: () => "Shop", today: () => DAY })[0].run({}, ctx);
t.check("the Upgrade chat's failing test is not counted", /Failing commands: 1 \(7-day avg 0\) of 1 run/.test(repR.output) && !/test-x\.mjs/.test(repR.output), (repR.output.match(/Failing commands[^\n]*/) ?? [""])[0]);
t.check("the Upgrade chat's failed turn is not counted", /- Turns: 1 \(avg 0\): 1 finished, 0 failed/.test(repR.output), (repR.output.match(/- Turns[^\n]*/) ?? [""])[0]);

// ---- 9. the renderer ----------------------------------------------------------------------------------------------------
const md = await import(pathToFileURL(join(root, "src/renderer/markdown.js")).href);
t.check("opscode://chat/<id> is a chat link", JSON.stringify(md.linkTarget(`opscode://chat/${id(9)}`)) === JSON.stringify({ chat: id(9) }));
t.check("other opscode:// links are not", md.linkTarget("opscode://settings") === null && md.linkTarget(`opscode://chat/../x`) === null);
t.check("web and file links unchanged", md.linkTarget("https://x.dev").web === "https://x.dev" && md.linkTarget("/a/b.ts").file === "/a/b.ts");
const app = src("src/renderer/app.js");
const foot = app.slice(app.indexOf('h("div", { class: "sidebar-foot sb-foot" }'), app.indexOf('h("div", { class: "sidebar-foot sb-foot" }') + 900);
const iName = foot.indexOf("sidebar-label grow"), iUp = foot.indexOf("upgradeButton("), iSet = foot.indexOf('"Settings (⌘,)"');
t.check("the button sits between the name and Settings", iName > 0 && iUp > iName && iSet > iUp);
t.check("⌘U opens it", /key === "u" && !e\.shiftKey\) \{ e\.preventDefault\(\); void openUpgrade\(\); \}/.test(app));
t.check("the command palette has it", /label: state\.upgrade\?\.led \? `Upgrade Opscode:/.test(app) && /icon: "upgrade", hint: "⌘U", run: \(\) => void openUpgrade\(\)/.test(app));
t.check("the LED is asked after start, on focus and every 10 minutes", /setTimeout\(\(\) => void refreshUpgrade\(\), 4000\)/.test(app) && /addEventListener\("focus"/.test(app) && /setInterval\(\(\) => void refreshUpgrade\(\), 10 \* 60_000\)/.test(app));
t.check("chat links open the chat", /a\.op-chat/.test(app) && /selectChat\(a\.dataset\.chat\)/.test(app));
t.check("the header and the sidebar row mark an Upgrade chat", /meta\?\.upgrade \? \[upgradeTag\(\)\]/.test(app) && /c\.upgrade \? h\("span", \{ class: "sb-voice sb-upg"/.test(src("src/renderer/sidebar.js")));
t.check("Settings → General has the Upgrade chat model row", /row\("Upgrade chat model"/.test(src("src/renderer/settings.js")) && /upgrade_engine: v\.engine/.test(src("src/renderer/settings.js")));
const css = src("src/renderer/styles.css");
t.check("design: light hover is black with white inside, dark keeps the surface step", /\.sb-upgrade \{ --upg-bg-h: #000; --upg-fg-h: #fff;/.test(css) && /:root\[data-theme="dark"\] \.sb-upgrade \{ --upg-bg-h: hsl\(var\(--sidebar-accent\)\)/.test(css) && /:root:not\(\[data-theme\]\) \.sb-upgrade \{ --upg-bg-h/.test(css));
t.check("design: the LED is a square ember mark, blink in steps, no motion when reduced", /\.sb-upgrade-led \{[^}]*border-radius: 2px; background: #ff6a3d/.test(css) && /steps\(2\)/.test(css) && /prefers-reduced-motion: reduce\) \{ \.sb-upgrade > canvas\.pxfx \{ display: none; \} \.sb-upgrade-led \{ animation: none; \}/.test(css));
const upjs = src("src/renderer/upgrade.js");
t.check("design: the notch palette and timings for the wave", /"#000", "#050101", "#0d0302", "#1a0604", "#2b0905"/.test(upjs) && /strong \? 170 : 230/.test(upjs) && /strong \? 0\.3 : 0\.11/.test(upjs) && /reduced\(\)/.test(upjs));

// The built-in agent (API models) used to drop a chat's first message when Opscode wrote it: it now goes in as context.
const tm = A.toMessages([{ role: "assistant", text: "## What Opscode missed on X", turn_id: "r", status: "complete" }], "fix the first one");
t.check("API agent: the report reaches the model as context in the first user message", tm.length === 1 && tm[0].role === "user" && /opened with this message from Opscode/.test(tm[0].blocks[0].text) && /What Opscode missed/.test(tm[0].blocks[0].text) && tm[0].blocks.at(-1).text === "fix the first one");
const tm2 = A.toMessages([{ role: "user", text: "hi", turn_id: "a", status: "complete" }, { role: "assistant", text: "hello", turn_id: "a", status: "complete" }], "next");
t.check("API agent: an ordinary chat's messages are unchanged", tm2.length === 3 && tm2[0].blocks[0].text === "hi" && tm2[1].role === "assistant" && tm2[2].blocks[0].text === "next");

// ---- 10. the wiring -------------------------------------------------------------------------------------------------------
const turns = src("src/runtime/turns.ts");
t.check("turns: an Upgrade chat gets the rules as its brain, with the guard on", /if \(meta\?\.upgrade\) \{[\s\S]{0,400}return \{ brain: upgradeBrain\(b\), noShip: true \};/.test(turns));
t.check("turns: the rules come before the 'no brain source' exit", turns.indexOf("if (meta?.upgrade) {") < turns.indexOf("if (!this.deps.brainSource) return {};"));
t.check("every engine reads the brain (Claude Code, Codex, ACP, API)", /host\.brain\?\.text/.test(src("src/runtime/engines/claude.ts")) && /host\.brain/.test(src("src/runtime/engines/codex.ts")) && /host\.brain\?\.text/.test(src("src/runtime/engines/acp.ts")) && /host\.brain\?\.text/.test(src("src/runtime/agent/agent.ts")));
t.check("every engine runs the guard (Claude Code, Codex, ACP, API)", /guardBranch\(host, id, request\.command/.test(src("src/runtime/engines/claude.ts")) && /guarded\(host, cmd,/.test(src("src/runtime/engines/codex.ts")) && /guarded\(host, command,/.test(src("src/runtime/engines/acp.ts")) && /host\.noShip && tool\.kind === "command" \? shipBlocked/.test(src("src/runtime/agent/agent.ts")));
t.check("turns: an Upgrade chat is never auto-continued (it waits for the OK)", /meta\.review \|\| meta\.upgrade \|\| !isAgentEngine\(engineId\)\) return;/.test(turns) && turns.indexOf("meta.upgrade || !isAgentEngine") > turns.indexOf("private maybeContinue("));
t.check("index: the four tools only in an Upgrade chat", /\.\.\.\(chats\.get\(scope\.chatId\)\?\.upgrade \? upgradeTools\(upgradeToolDeps, scope\) : \[\]\)/.test(src("src/runtime/index.ts")));
t.check("methods: upgrade.status and upgrade.open", /def\("upgrade\.status"/.test(src("src/runtime/methods.ts")) && /def\("upgrade\.open"/.test(src("src/runtime/methods.ts")));

rmSync(out, { recursive: true, force: true });
process.exit(t.finish());
