// Temp repositories, fake apps and fake engines. No app is installed or opened.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { productionPackages } from "./lib/package-deps.mjs";
import { ROOT, reporter, sleep, waitFor } from "./lib/harness.mjs";
import { shipEndToEnd } from "./lib/ship-e2e.mjs";

const t = reporter();
const temp = realpathSync(mkdtempSync(join(tmpdir(), "opscode-test-ship-")));
const out = join(temp, "bundle");
const git = (cwd, ...args) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, text, mode) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode }); };
const rejects = async (f, why) => { try { await f(); return false; } catch (e) { return why.test(e.message); } };

try {
  symlinkSync(join(ROOT, "node_modules"), join(temp, "node_modules"));
  const entries = {
    restart: "main/restart", updater: "main/shipUpdater", ship: "main/ship", control: "runtime/restartControl",
    turns: "runtime/turns", chats: "runtime/chats", ledger: "runtime/ledger", resume: "runtime/resume", voice: "runtime/voiceagent/index", helper: "runtime/voice",
    selfchange: "runtime/selfchange", source: "runtime/shipSource", upgrade: "runtime/upgrade",
  };
  await build({
    entryPoints: Object.fromEntries(Object.entries(entries).map(([name, file]) => [name, join(ROOT, "src", file + ".ts")])),
    bundle: true, splitting: true, platform: "node", format: "esm", outdir: out, logLevel: "silent",
    external: ["electron", "node-pty", "sherpa-onnx-node", "ws"], outExtension: { ".js": ".mjs" },
  });
  const load = (name) => import(join(out, name + ".mjs"));
  const { TurnManager } = await load("turns");
  const { ChatStore } = await load("chats");
  const { LedgerStore } = await load("ledger");
  const { ResumeStore, CONTINUE_AFTER_RESTART } = await load("resume");
  const { VoiceAgentService } = await load("voice");
  const { VoiceService } = await load("helper");
  const { RestartControl } = await load("control");
  const { SelfChange } = await load("selfchange");
  const { releaseFor, buildRelease, finalizeRelease, sourceTree } = await load("source");
  const { restartQuestion, waitForRestart, WAIT_TIMEOUT } = await load("restart");
  const { shipBlocked, upgradeTools } = await load("upgrade");
  const { update } = await load("updater");
  const { pendingShipStartup } = await load("ship");

  // Check the pieces of the desktop wiring that need Electron or the renderer.
  const source = (path) => readFileSync(join(ROOT, path), "utf8");
  const main = source("src/main/index.ts");
  const preload = source("src/preload/index.ts");
  const ipc = source("src/shared/ipc.ts");
  t.check("Ship IPC is exposed through preload and accepts only the main app frame",
    preload.includes("invoke(CH.SHIP, chatId, callId)") && ipc.includes('"opscode:ship"') &&
    /ipcMain.handle\(CH.SHIP,[\s\S]+?event.senderFrame !== event.sender.mainFrame/.test(main));
  const app = source("src/renderer/app.js");
  const voiceChat = source("src/renderer/voicechat.js");
  t.check("the renderer reports its startup and routes saved voice back to microphone capture",
    app.includes("bridge?.shipReady?.()") && app.includes("resumeVoice?.(voice)") &&
    voiceChat.includes("startCapture({") && voiceChat.includes("record_id: resume.record_id"));
  const mac = source("scripts/package-mac.mjs");
  const voiceBuild = source("scripts/build-local-voice.mjs");
  const whisper = source("src/runtime/voice/whisper-helper.ts");
  t.check("build-only packaging reuses the specified voice cache and the packaged helper answers health pings",
    mac.includes('process.argv.includes("--no-install")') && mac.includes("prepareLocalVoice(undefined, cache)") &&
    voiceBuild.includes("cache = defaultCache") && whisper.includes('case "ping": out({ ev: "pong" })'));

  // Simulate losing the first process by reopening the same files with a new turn manager.
  const state = join(temp, "state");
  mkdirSync(state);
  const workspace = { id: "work", name: "Work", path: temp };
  const calls = [];
  const contexts = new Map();
  const blockers = [];
  function runFromDisk() {
    const chats = new ChatStore(state);
    const notes = new ResumeStore(state);
    const ledger = new LedgerStore(state);
    const turns = new TurnManager({
      resume: notes, chats, ledger, workspace: () => workspace, rootOf: () => temp, defaultMode: () => "auto",
      doneCheckOn: () => false, log: () => {}, broadcast: () => {},
      engine: () => ({ id: "codex", run: async (input, say, host) => {
        const chatId = host.chat.id;
        calls.push({ chatId, text: input.text, session: host.chat.engine_session, model: host.chat.model });
        if (input.text === CONTINUE_AFTER_RESTART && host.chat.title !== "cut twice") { say("Back at work."); return; }
        if (!host.chat.engine_session) host.setEngineState({ engine_session: "same-" + chatId });
        host.toolStart({ call_id: "one", tool: "Read", summary: "Read file" }, false);
        contexts.set(chatId, host);
        await new Promise((resolve) => blockers.push(resolve));
      } }),
    });
    return { chats, notes, turns, ledger };
  }
  const first = runFromDisk();
  const chat = first.chats.create(workspace.id, "auto", { engine: "codex", model: "fixture-model" });
  const twice = first.chats.create(workspace.id, "auto", { engine: "codex", model: "fixture-model" });
  const originalTurn = first.turns.submit(workspace.id, chat.id, "add a receipt").turn_id;
  first.turns.submit(workspace.id, twice.id, "cut twice");
  await waitFor(() => contexts.size === 2);
  const file = join(state, "resume.json");
  const running = () => json(file).turns.find((r) => r.chatId === chat.id);
  t.check("turn notes capture engine, session, model, last message and an active tool",
    running().engine === "codex" && running().model === "fixture-model" && running().session === "same-" + chat.id && running().lastMessage === "add a receipt" && running().midTool);
  const host = contexts.get(chat.id);
  host.toolStart({ call_id: "two", tool: "Read", summary: "Read a second file" }, false);
  host.toolEnd("one", { output: "read", is_error: false });
  t.check("finishing one of two tools keeps the mid-tool flag", running().midTool);
  host.toolEnd("two", { output: "read", is_error: false });
  t.check("finishing both tools clears the flag on disk", !running().midTool);

  let hear;
  let voiceId = 0;
  const words = [];
  const spoken = [];
  const makeVoice = (p) => new VoiceAgentService({
    chats: p.chats, turns: p.turns, workspace: () => workspace, rootOf: () => temp,
    defaultEngine: () => ({ engine: "codex", model: "fixture-model" }), engineProblem: () => undefined,
    broadcast: () => {}, log: () => {}, settings: () => ({ default_mode: "auto" }),
    mcpUrl: () => "http://localhost/unused",
    resumeNote: (note) => p.notes.setVoice(note),
    shipWord: (chatId, session, action) => words.push({ chatId, session, action }),
    voice: {
      status: async () => ({ helper: true, available: true }), stop: () => {}, vad: () => {},
      converse: (_o, events) => { hear = events; return { session: "voice-" + ++voiceId }; },
    },
    tts: { status: () => ({ installed: true }), warm: () => {}, release: () => {},
      speakLive: () => ({ session: "fake-tts" }), feed: (_id, rest) => spoken.push(...rest), stop: () => {}, finish: () => {}, snapshot: () => undefined },
  });
  const upgrade = first.chats.create(workspace.id, "auto", { engine: "codex", model: "fixture-model" });
  first.chats.setUpgrade(upgrade.id, { day: "2026-11-27" });
  const voice = makeVoice(first);
  const original = await voice.start({ workspace_id: workspace.id, chat_id: upgrade.id });
  hear({ ev: "started" });
  const say = (text) => hear({ ev: "utterance", text });
  say("ship it.");
  t.check("only the exact spoken Ship command in Upgrade reaches the app", words.length === 1 && words[0].action === "ship" && words[0].chatId === upgrade.id);
  voice.sayForShip(original.session, restartQuestion({ workers: 2, voice: true }), true);
  say("restart now");
  t.check("the same restart question is spoken and the direct answer reaches the app", spoken[0] === "2 workers and 1 voice session are running. Wait until they finish, or restart now and continue them after?" && words[1]?.action === "now");
  voice.say(original.session, "ship it");
  t.check("typing ship it does not authorize shipping", words.length === 2);
  // The typed line is an ordinary request. Drop the fake turn before the crash.
  await waitFor(() => contexts.has(upgrade.id));
  first.turns.interrupt(first.turns.history(upgrade.id).at(-1).turn_id);
  blockers.pop()?.();
  await waitFor(() => !first.turns.isRunning(upgrade.id));
  voice.setMuted(original.session, true);
  const savedVoice = json(file).voice;
  t.check("voice notes save workspace, view, record, current state and mute", savedVoice.workspace_id === workspace.id && savedVoice.chat_id === upgrade.id && !!savedVoice.state && savedVoice.muted && !!savedVoice.record_id);
  first.notes.freeze();
  voice.close();
  t.check("voice shutdown preserves a frozen note", json(file).voice.record_id === savedVoice.record_id);

  await sleep(320); // Let the closed fake voice session remove its hidden chat.
  first.ledger.flush();
  const second = runFromDisk();
  second.turns.resumeCutTurns();
  second.turns.resumeCutTurns();
  t.check("a crash closes the old running ledger entry before resuming", second.ledger.get(chat.id).turns.find((r) => r.turn_id === originalTurn)?.status === "interrupted");
  const bootVoice = second.notes.offerVoice();
  const restoredVoice = makeVoice(second);
  await restoredVoice.start(bootVoice);
  hear({ ev: "started" });
  t.check("voice resumes once in the saved workspace and keeps the same record", second.notes.offerVoice() === undefined && json(file).voice.record_id === savedVoice.record_id && json(file).voice.muted);
  t.check("cut turn displays Continuing while it is running", second.turns.history(chat.id).at(-1).text.startsWith("Continuing…"));
  await waitFor(() => !second.turns.isRunning(chat.id) && calls.filter((c) => c.text === CONTINUE_AFTER_RESTART).length === 2);
  const resumed = calls.filter((c) => c.chatId === chat.id && c.text === CONTINUE_AFTER_RESTART);
  t.check("cut turn uses exactly one continue message on the same engine session and model", resumed.length === 1 && resumed[0].session === "same-" + chat.id && resumed[0].model === "fixture-model");
  t.check("a completed continuation removes its saved note", !running());
  second.notes.freeze();
  restoredVoice.close();

  await sleep(320);
  const third = runFromDisk();
  third.turns.resumeCutTurns();
  third.turns.resumeCutTurns();
  t.check("a twice-cut turn gets a single stopped notice and is not started again", !third.turns.isRunning(twice.id) &&
    third.turns.history(twice.id).filter((m) => m.text === "Stopped by a restart.").length === 1 &&
    calls.filter((c) => c.chatId === twice.id && c.text === CONTINUE_AFTER_RESTART).length === 1);
  for (const unblock of blockers) unblock(); // fake engines from the abandoned processes

  // Work owned by a Conductor or an automation is not started twice; the person's own chats and a Conductor chat are.
  const fourth = runFromDisk();
  const ownedChats = [fourth.chats.create(workspace.id, "auto", { engine: "codex", model: "fixture-model" }),
    fourth.chats.create(workspace.id, "auto", { engine: "codex", model: "fixture-model" })];
  fourth.chats.setOrigin(ownedChats[0].id, { automation: "nightly", run_id: "r1", step: "build" });
  fourth.chats.get(ownedChats[1].id).chief = { id: "c1", role: "build" };
  const noSession = fourth.chats.create(workspace.id, "auto", { engine: "codex", model: "fixture-model" });
  for (const c of [...ownedChats, noSession]) {
    fourth.notes.update({ chatId: c.id, turnId: "cut-" + c.id, engine: "codex", model: "fixture-model", lastMessage: "make the report", midTool: false, resumed: false });
  }
  fourth.turns.resumeCutTurns();
  await waitFor(() => calls.some((c) => c.chatId === noSession.id));
  t.check("Conductor workers and automation steps are left to their owner", ownedChats.every((c) => !fourth.turns.isRunning(c.id) &&
    !calls.some((call) => call.chatId === c.id) && !fourth.notes.pendingTurns().some((r) => r.chatId === c.id)));
  t.check("a turn with no engine session is told what the last message asked", calls.find((c) => c.chatId === noSession.id).text ===
    `${CONTINUE_AFTER_RESTART}\n\nPrevious message: make the report`);
  const voiceOnce = join(temp, "voice-once");
  mkdirSync(voiceOnce);
  new ResumeStore(voiceOnce).setVoice({ workspace_id: "work", chat_id: "c", record_id: "r", state: "listening", muted: false });
  const claimed = new ResumeStore(voiceOnce).offerVoice();
  t.check("a saved voice session is offered once, even if it then fails to start", claimed?.record_id === "r" && new ResumeStore(voiceOnce).offerVoice() === undefined);

  let checks = 0;
  t.check("Wait starts the restart only once everything is idle", await waitForRestart({ choice: "wait", pollMs: 1, timeoutMs: 100,
    freeze: async (idle) => idle && ++checks === 3 }) && checks === 3);
  t.check("Restart now saves without waiting", await waitForRestart({ choice: "now", freeze: async (idle) => !idle }));
  t.check("Wait stops at its deadline with a note", await rejects(() => waitForRestart({ choice: "wait", timeoutMs: 5, pollMs: 1, freeze: async () => false }), /Shipping stopped/) && WAIT_TIMEOUT.includes("30 minutes"));
  t.check("Cancel never saves or restarts", !await waitForRestart({ choice: "cancel", freeze: async () => { throw new Error("called"); } }));
  t.check("running-work wording handles singular and plural", /1 worker is running/.test(restartQuestion({ workers: 1, voice: false })) && /1 voice session is running/.test(restartQuestion({ workers: 0, voice: true })));

  // Real git, isolated fixtures. The gate's build and launch steps stand in for the app.
  const repo = join(temp, "repo");
  mkdirSync(join(repo, "node_modules"), { recursive: true });
  git(repo, "init", "-b", "original");
  git(repo, "config", "user.name", "Ship fixtures");
  git(repo, "config", "user.email", "fixture@example.invalid");
  write(join(repo, ".gitignore"), "node_modules\nout/\n");
  write(join(repo, "package.json"), '{"name":"fixture","version":"1.2.3"}\n');
  write(join(repo, "package-lock.json"), '{"name":"fixture","version":"1.2.3","packages":{"":{"version":"1.2.3"}}}\n');
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Fixture base");
  let gateOK = true;
  const manager = new SelfChange(state, () => false, () => {}, async () => ({ ok: gateOK, steps: [], counts: [], summary: gateOK ? "Pass" : "Fail" }));
  const work = manager.start(repo, upgrade.id, "receipt");
  const control = new RestartControl({ key: "main-only", startupPending: false, turns: third.turns,
    resume: third.notes, chats: third.chats, selfChange: manager, voiceAgent: { hasWork: () => false }, voice: { isRecording: () => false },
    root: (id) => id === upgrade.id ? repo : undefined, flush: () => {} });
  t.check("Ship stays disabled until a gate has passed", !control.source(upgrade.id) && !control.source(chat.id));
  write(join(work.path, "receipt.txt"), "tested contents\n");
  await manager.gate(work, upgrade.id, undefined, "passed");
  const tested = control.source(upgrade.id, "passed");
  t.check("only the passing gate card can ship", tested?.callId === "passed" && !control.source(upgrade.id, "earlier") && !control.source(chat.id));
  const reopened = new SelfChange(state);
  t.check("a passed gate is saved across a runtime restart", reopened.shipSource(repo, upgrade.id)?.callId === "passed");
  t.check("a passing snapshot can be committed after the gate before it ships", await rejects(() => releaseFor(tested, "1.2.3"), /Commit the tested/));
  git(work.path, "add", "receipt.txt");
  git(work.path, "commit", "-m", "Add receipts");
  const release = releaseFor(tested, "1.2.4");
  t.check("the patch is bumped above both source and installed versions", release.version === "1.2.5");
  t.check("the app builds in an isolated checkout with bumped metadata", await (async () => {
    let matches = false;
    await buildRelease(release, async (path) => {
      matches = path !== work.path && git(path, "rev-parse", "HEAD") === release.head &&
        json(join(path, "package.json")).version === "1.2.5" && json(join(work.path, "package.json")).version === "1.2.3";
    });
    return matches;
  })());
  t.check("a failed package leaves the working copy clean", await rejects(() => buildRelease(release, async () => { throw new Error("packager failed"); }), /packager failed/) && sourceTree(work.path) === tested.tree);
  t.check("release is saved and fast-forwarded with the version and one changelog line", finalizeRelease(release) === undefined &&
    json(join(repo, "package.json")).version === "1.2.5" && json(join(repo, "package-lock.json")).packages[""].version === "1.2.5" &&
    readFileSync(join(repo, "CHANGELOG.md"), "utf8").trim().endsWith("- 1.2.5 — Add receipts") &&
    git(repo, "rev-parse", "HEAD") === git(work.path, "rev-parse", "HEAD") && git(repo, "branch", "--show-current") === "original");
  t.check("release recovery is idempotent after the branch was already merged", finalizeRelease(release) === undefined &&
    readFileSync(join(repo, "CHANGELOG.md"), "utf8").match(/1\.2\.5/g).length === 1);
  t.check("editing after a pass invalidates that tested snapshot", !control.source(upgrade.id));
  await manager.gate(work, upgrade.id, undefined, "new-pass");
  gateOK = false;
  await manager.gate(work, upgrade.id, undefined, "failed");
  t.check("a newer failed gate disables Ship even for an earlier pass", !control.source(upgrade.id, "new-pass"));
  gateOK = true;
  const indexFile = git(work.path, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const indexBefore = readFileSync(indexFile);
  write(join(work.path, "untracked.txt"), "new\n");
  const withNew = sourceTree(work.path);
  rmSync(join(work.path, "untracked.txt"));
  t.check("checking the source sees new files and leaves the real git index alone", withNew !== sourceTree(work.path) &&
    sourceTree(work.path) === git(work.path, "rev-parse", "HEAD^{tree}") && indexBefore.equals(readFileSync(indexFile)));
  write(join(work.path, "receipt.txt"), "second tested change\n");
  git(work.path, "commit", "-am", "Second receipt fix");
  await manager.gate(work, upgrade.id, undefined, "second");
  const secondRelease = releaseFor(control.source(upgrade.id), "1.2.5");
  write(join(repo, "local.txt"), "diverged\n");
  git(repo, "add", "local.txt");
  git(repo, "commit", "-m", "Parallel change");
  const originalHead = git(repo, "rev-parse", "HEAD");
  t.check("a divergent target is left alone and the version stays on the Upgrade branch", /Could not fast-forward/.test(finalizeRelease(secondRelease)) &&
    git(repo, "rev-parse", "HEAD") === originalHead && json(join(work.path, "package.json")).version === "1.2.6");
  t.check("the Upgrade chat is told to commit tested files, so Ship can use them", /after the gate passes and without changing them: Ship builds only committed, tested files/.test(source("src/runtime/upgrade.ts")));
  t.check("shipping methods reject clients without the private app key", await rejects(() => control.checkKey("agent"), /belongs to the app/));
  t.check("agents still cannot run the packager, installer or detached updater", [
    "npm run install-app", "node scripts/package-mac.mjs --no-install",
    "node /tmp/updater/shipUpdater.js job.json", "mv out/Opscode.app /Applications/Opscode.app",
  ].every(shipBlocked) && !upgradeTools({ chats: third.chats }, { upgrade: {} }).some((tool) => /(^|_)ship($|_)/.test(tool.def.name)));

  const fakeHelper = join(temp, "voice-helper");
  write(fakeHelper, `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).cmd === "status") console.log(JSON.stringify({ ev: "status", available: true }));
});
`, 0o755);
  const oldHelper = process.env.OPSCODE_VOICE_HELPER;
  try {
    process.env.OPSCODE_VOICE_HELPER = fakeHelper;
    const helper = new VoiceService(() => {}, () => {}, state);
    try {
      await helper.checkHelper();
      t.check("health requires a real response from the started helper process", true);
    } finally { helper.close(); }
    process.env.OPSCODE_VOICE_HELPER = join(temp, "missing-helper");
    const badHelper = new VoiceService(() => {}, () => {}, state);
    try {
      t.check("health reports when the helper cannot start", await rejects(() => badHelper.checkHelper(), /helper.*stopped/i));
    } finally { badHelper.close(); }
  } finally {
    if (oldHelper === undefined) delete process.env.OPSCODE_VOICE_HELPER;
    else process.env.OPSCODE_VOICE_HELPER = oldHelper;
  }

  const savedResult = { id: "1".repeat(32), chatId: upgrade.id, version: "1.2.5", ok: false, message: "Update failed. Voice helper failed." };
  let started = 0;
  const startup = new RestartControl({ onStarted: () => started++, key: "main-only", startupPending: true, turns: third.turns, resume: third.notes,
    chats: third.chats, selfChange: manager, voiceAgent: { pauseForRestart: () => {} }, voice: {},
    root: () => repo, flush: () => {} });
  t.check("a candidate keeps work paused until the updater reports health", startup.takeStartup().pending &&
    await rejects(() => third.turns.submit(workspace.id, chat.id, "Do more"), /restarting/));
  const heldBefore = started;
  startup.resume(savedResult);
  startup.resume(savedResult);
  t.check("timed work waits for the health result and then starts once", heldBefore === 0 && started === 1);
  const reopenedChat = startup.takeStartup();
  t.check("rollback opens the Upgrade chat once with the saved failure and voice", reopenedChat.chatId === upgrade.id &&
    reopenedChat.voice.record_id === savedVoice.record_id && startup.takeStartup().chatId === undefined &&
    third.turns.history(upgrade.id).some((m) => m.text === savedResult.message));

  const ui = join(out, "ship-ui.cjs");
  await build({
    stdin: { contents: `import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Message } from "./src/islands/message";
export const render = (status, shipCallId, tool = "selfchange_gate") => renderToStaticMarkup(React.createElement(Message, {
  m: { turnId: "t", status: "complete", shipCallId: "t:" + shipCallId, parts: [{ kind: "tool", tool, call_id: "gate", summary: "Gate", status }] },
  on: { ship: () => {} } }));`, resolveDir: ROOT },
    tsconfig: join(ROOT, "tsconfig.islands.json"), bundle: true, platform: "node", format: "cjs", outfile: ui, logLevel: "silent",
  });
  const { render } = createRequire(import.meta.url)(ui);
  const disabled = (html) => /<button[^>]+disabled=""[^>]*>Ship<\/button>/.test(html);
  t.check("the actual Gate card disables Ship on failed, running and stale cards", disabled(render("error", "gate")) && disabled(render("running", "gate")) && disabled(render("done", "other")));
  t.check("the actual Gate card enables Ship for the current pass", !disabled(render("done", "gate")) && /<button[^>]*>Ship<\/button>/.test(render("done", "gate")));
  const bridged = render("done", "gate", "mcp__opscode_devices__selfchange_gate"); // how Claude Code and Codex name the tool
  t.check("Ship also shows on the gate card of Claude Code and Codex", !disabled(bridged) && /<button[^>]*>Ship<\/button>/.test(bridged));
  t.check("the updater runs on the same program as the runtime", source("src/main/index.ts").includes("node: runtimeCommand(),"));

  t.check("Settings shows the version of the installed app", /row\("Version"[\s\S]{0,80}rt\.appVersion/.test(source("src/renderer/settings.js")) &&
    source("src/main/ipc.ts").includes("appVersion: app.getVersion()") && mac.includes('plist(info, "CFBundleShortVersionString", pkg.version)'));
  t.check("macOS packaging uses the verified production dependency helper", mac.includes("./lib/package-deps.mjs") && existsSync(join(ROOT, "scripts/lib/package-deps.mjs")));
  const deps = join(temp, "deps");
  const linked = join(temp, "linked");
  const packageJson = { name: "fixture", version: "1.0.0", dependencies: { "fake-prod": "2.0.0" } };
  const lock = { packages: { "node_modules/fake-prod": { version: "2.0.0" } } };
  for (const root of [deps, linked]) {
    write(join(root, "package.json"), JSON.stringify(packageJson));
    write(join(root, "package-lock.json"), JSON.stringify(lock));
  }
  write(join(deps, "node_modules/fake-prod/package.json"), '{"name":"fake-prod","version":"2.0.0"}');
  symlinkSync(join(deps, "node_modules"), join(linked, "node_modules"));
  t.check("the macOS packager finds production packages through linked node_modules",
    productionPackages(linked)[0]?.path === "node_modules/fake-prod");
  write(join(linked, "package-lock.json"), JSON.stringify({ packages: { "node_modules/fake-prod": { version: "2.1.0" } } }));
  t.check("the macOS packager rejects linked packages at a different version", await rejects(() => productionPackages(linked), /version.*differs/));

  // Real git again, for the whole Ship path.
  async function freshRepo(name) {
    const dir = join(temp, name, "repo");
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    git(dir, "init", "-b", "original");
    git(dir, "config", "user.name", "Ship fixtures");
    git(dir, "config", "user.email", "fixture@example.invalid");
    write(join(dir, ".gitignore"), "node_modules\nout/\n");
    write(join(dir, "package.json"), '{"name":"fixture","version":"2.0.0"}\n');
    git(dir, "add", ".");
    git(dir, "commit", "-m", "Fixture base");
    return dir;
  }

  // The updater swaps directories and starts only the scripts in these temporary fake bundles.
  const cli = join(out, "copied-ship-updater.js");
  await build({ entryPoints: [join(ROOT, "src/main/shipUpdater.ts")], bundle: false, platform: "node", format: "cjs", outfile: cli, logLevel: "silent" });
  t.check("the updater needs nothing but Node: it can run alone outside the app",
    [...readFileSync(cli, "utf8").matchAll(/require\("([^"]+)"\)/g)].every((m) => m[1].startsWith("node:")));
  async function fakeUpdate(kind) {
    const runtime = join(temp, "update-" + kind);
    const apps = join(runtime, "apps");
    const old = join(apps, "Fixture.app");
    const previous = join(apps, "Fixture-previous.app");
    const builtApp = join(runtime, "out", "Fixture.app");
    const version = "1.2.5";
    const id = ({ ok: "a", timeout: "b", fatal: "c" })[kind].repeat(32);
    const stamp = join(runtime, "opened-previous");
    const executable = (app, source) => write(join(app, "Contents/MacOS/Fixture"), "#!/usr/bin/env node\n" + source, 0o755);
    executable(old, `require("node:fs").writeFileSync(${JSON.stringify(stamp)}, process.argv[2]);`);
    write(join(old, "version"), "old");
    write(join(previous, "version"), "older");
    const oldLog = join(runtime, `ship-${"9".repeat(32)}.log`);
    write(oldLog, "an earlier update");
    write(join(builtApp, "version"), "new");
    const healthFile = join(runtime, "health.json");
    write(healthFile, JSON.stringify({ id: "stale", version, ok: true }));
    executable(builtApp, `
const fs = require("node:fs");
const kind = ${JSON.stringify(kind)};
console.log("fake app boot log"); // before health, so a rollback has it to report
if (kind !== "timeout") {
  const file = ${JSON.stringify(healthFile)};
  fs.writeFileSync(file + ".tmp", JSON.stringify({ id: process.argv[2].split("=")[1], version: "1.2.5", ok: kind === "ok", error: "Voice helper failed" }));
  fs.renameSync(file + ".tmp", file);
}
setTimeout(() => {}, kind === "ok" ? 3000 : 10000);
`);
    const oldProcess = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
    await once(oldProcess, "spawn");
    const job = { id, chatId: upgrade.id, version, pid: oldProcess.pid, applications: apps, appName: "Fixture", runtime, builtApp };
    const jobFile = join(runtime, "updater", "job.json");
    write(jobFile, JSON.stringify(job));
    let pending;
    if (kind === "ok") {
      const updater = spawn(process.execPath, [cli, jobFile], { stdio: "ignore" });
      pending = once(updater, "exit").then(() => json(join(runtime, "ship-result.json")));
    } else {
      pending = update(job, { pollMs: 5, healthMs: kind === "timeout" ? 400 : 5000, exitMs: 5000 });
    }
    const ready = await waitFor(() => existsSync(join(runtime, "ship-ready.json")));
    const waited = readFileSync(join(old, "version"), "utf8") === "old";
    oldProcess.stdin.end();
    const result = await pending;
    const recovery = pendingShipStartup(runtime, dirname(jobFile), result.ok ? version : "1.2.4", []);
    write(jobFile, JSON.stringify({ ...job, acknowledged: true }));
    const acknowledged = !pendingShipStartup(runtime, dirname(jobFile), result.ok ? version : "1.2.4", []);
    const restored = result.ok ? false : await waitFor(() => existsSync(stamp));
    return { result, ready, waited, restored, recovery, acknowledged, oldLog: existsSync(oldLog), old: readFileSync(join(old, "version"), "utf8"),
      backup: existsSync(previous) && readFileSync(join(previous, "version"), "utf8"), saved: json(join(runtime, "ship-result.json")) };
  }
  const healthy = await fakeUpdate("ok");
  t.check("updater waits for the old PID, swaps bundles and keeps the previous app", healthy.ready && healthy.waited && healthy.old === "new" && healthy.backup === "old", healthy.result.ok ? "" : healthy.result.message);
  t.check("a matching healthy app stays installed and records the version and chat", healthy.result.ok && healthy.saved.chatId === upgrade.id && /version 1.2.5, health OK/.test(healthy.saved.message));
  t.check("a manual relaunch finds an unreported outcome and ignores it after acknowledgement", healthy.recovery?.recover && healthy.recovery.candidate && healthy.acknowledged);
  t.check("older update logs are removed", !healthy.oldLog);
  const timedOut = await fakeUpdate("timeout");
  t.check("stale health is ignored and timeout restores and opens the previous app", !timedOut.saved.ok && timedOut.old === "old" && timedOut.restored && /in time/.test(timedOut.saved.message));
  const fatal = await fakeUpdate("fatal");
  t.check("fatal health restores the previous app and reports the health reason and log tail", fatal.old === "old" && fatal.restored && /Voice helper failed/.test(fatal.saved.message) && /fake app boot log/.test(fatal.saved.message));

  await shipEndToEnd({ t, temp, repo: await freshRepo("e2e"), SelfChange, RestartControl });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
process.exitCode = t.finish();
