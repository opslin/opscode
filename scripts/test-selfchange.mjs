// Upgrade worktree, gate, and launch checks. The Git fixtures live in a temp folder.
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once, EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { build } from "esbuild";
import { ROOT, reporter, waitFor } from "./lib/harness.mjs";

const t = reporter();
const temp = realpathSync(mkdtempSync(join(tmpdir(), "opscode-selfchange-test-")));
const out = join(temp, "bundle");
const testDir = join(temp, "state");
mkdirSync(testDir);
const git = (cwd, ...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (root, file, text) => {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const turnFile = "src/runtime/turns.ts";
const appFile = "src/renderer/app.js";
const turnTest = "scripts/test-turns.mjs";
const appTest = "scripts/test-app.mjs";
const newTest = "scripts/test-bug.mjs";

try {
  await build({
    entryPoints: Object.fromEntries(["selfchange", "selfchangeTestMap", "selfchangeLaunch", "turns", "chats", "journal", "upgrade", "devices/mcp", "agent/tools"].map((n) => [n.replaceAll("/", "-"), join(ROOT, `src/runtime/${n}.ts`)])),
    bundle: true, splitting: true, platform: "node", format: "esm", outdir: out, logLevel: "silent",
    external: ["electron", "ws", "sherpa-onnx-node", "node-pty"], outExtension: { ".js": ".mjs" },
  });
  const load = (n) => import(join(out, `${n}.mjs`));
  const { SelfChange, gate, diffStat } = await load("selfchange");
  const { testMap } = await load("selfchangeTestMap");
  const { launchSelfChange } = await load("selfchangeLaunch");
  const { TurnManager } = await load("turns");
  const { ChatStore } = await load("chats");
  const { initJournal, readJournal } = await load("journal");
  const { upgradeTools } = await load("upgrade");
  const { DeviceGrants, devicesMcpHandler } = await load("devices-mcp");
  initJournal(testDir);

  const repo = join(temp, "opscode");
  mkdirSync(join(repo, "node_modules"), { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Upgrade fixtures");
  git(repo, "config", "user.email", "fixtures@example.invalid");
  write(repo, ".gitignore", "node_modules\ndist/\n/.cache/\n");
  write(repo, "package.json", JSON.stringify({ name: "opscode", scripts: { typecheck: "node --version", build: "node --version" } }));
  write(repo, turnFile, "export const ready = true;\n");
  write(repo, appFile, "export const loaded = true;\n");
  // The gate reads these same literal paths for the test map.
  const fixtureTest = (file) => `import { readFileSync } from "node:fs";
const source = readFileSync("${file}", "utf8");
const ok = source.includes("true");
console.log(ok ? "2 passed, 0 failed" : "1 passed, 1 failed");
process.exitCode = ok ? 0 : 1;
`;
  write(repo, turnTest, fixtureTest(turnFile));
  write(repo, appTest, fixtureTest(appFile));
  git(repo, "add", ".");
  git(repo, "commit", "-m", "Base fixture");
  const base = git(repo, "rev-parse", "HEAD");
  const now = Date.now();
  const manager = new SelfChange(testDir);
  write(repo, "unsaved.txt", "work in progress");
  let refusal = "";
  try { manager.start(repo, "dirty", "check", now); } catch (e) { refusal = e.message; }
  t.check("dirty repo is refused before Git creates another worktree", /Your Opscode folder has unsaved changes/.test(refusal) && !existsSync(join(temp, "opscode-upgrade")));
  rmSync(join(repo, "unsaved.txt"));
  const w = manager.start(repo, "fix", "Turn Ready", now);
  t.check("creates a sibling worktree on its own branch at current HEAD", w.path.startsWith(join(temp, "opscode-upgrade") + "/") && /^upgrade\/\d{4}-\d\d-\d\d-turn-ready-/.test(w.branch) && git(w.path, "branch", "--show-current") === w.branch && git(w.path, "rev-parse", "HEAD") === base && git(repo, "branch", "--show-current") === "main");
  t.check("worktree uses installed dependencies and saved base after restart", realpathSync(join(w.path, "node_modules")) === join(repo, "node_modules") && new SelfChange(testDir).get(repo, "fix").base === base);
  t.check("start is idempotent per chat", manager.start(repo, "fix").path === w.path);

  const cache = join(temp, "test-map.json");
  const files = [turnFile, appFile];
  t.check("test map links a source reference to its test", testMap(w.path, files, cache)[turnFile].join() === turnTest);
  write(w.path, newTest, 'import { build } from "esbuild";\nconst entry = "src/runtime/turns.ts";\n');
  t.check("map cache rebuilds when a script is added", testMap(w.path, files, cache)[turnFile].join() === [newTest, turnTest].join());
  write(w.path, newTest, 'const moduleName = "app";\n');
  t.check("map cache rebuilds when a script changes a module name", testMap(w.path, files, cache)[appFile].includes(newTest) && !testMap(w.path, files, cache)[turnFile].includes(newTest));
  write(w.path, newTest, 'const entryPoints = ["turns"];\n');
  t.check("runtime shorthand maps once when it matches both the module and the basename", testMap(w.path, files, cache)[turnFile].includes(newTest));
  rmSync(join(w.path, newTest));

  const did = [];
  const launch = async () => { did.push("launch"); return { ok: true, output: "Fake window loaded" }; };
  write(w.path, "src/runtime/missing.ts", "export const newFeature = true;");
  const missing = await gate(w, { launch });
  t.check("an uncovered source stops at the changed-files step", !missing.ok && /no test covers src\/runtime\/missing.ts/.test(missing.summary) && missing.steps[0].status === "pass" && did.length === 0);
  t.check("the gate writes its map cache in the worktree", existsSync(join(w.path, ".cache", "opscode-test-map.json")));
  t.check("diff stat includes untracked source", diffStat(w).includes("src/runtime/missing.ts"));
  rmSync(join(w.path, "src/runtime/missing.ts"));

  // Committed and uncommitted changes both reach the gate.
  write(w.path, turnFile, "export const ready = false;\n");
  git(w.path, "add", turnFile);
  git(w.path, "commit", "-m", "Example regression");
  const regression = await gate(w, { launch });
  t.check("regression shows base to worktree pass counts and stops before launch", !regression.ok && regression.counts[0]?.before === 2 && regression.counts[0]?.after === 1 && regression.summary.includes("2 → 1") && did.length === 0);
  t.check("temporary base checkout is removed after a test failure", git(repo, "worktree", "list").split("\n").length === 2);
  write(w.path, turnFile, "export const ready = true;\n// fix\n");
  write(w.path, appFile, "export const loaded = true;\n// change\n");
  write(w.path, newTest, fixtureTest(turnFile));
  const result = await gate(w, { launch });
  t.check("gate reports counts for both changed files and runs the new test after launch", result.ok && result.counts.length === 2 && result.counts.every(({ before, after }) => before === 2 && after === 2) && result.steps.map((s) => s.status).join() === "pass,pass,skip,pass,pass" && did.join() === "launch", result.summary.slice(0, 230));
  t.check("worktree edits never change the source checkout", readFileSync(join(repo, turnFile), "utf8") === "export const ready = true;\n");

  const steps = [];
  const firstFail = await gate(w, { run: async (_cwd, _bin, args) => { steps.push(args.join(" ")); return { ok: false, output: "Type error" }; }, launch });
  t.check("typecheck failure stops the gate immediately", !firstFail.ok && steps.join() === "run typecheck" && firstFail.steps.slice(1).every((s) => s.status === "skip"));
  write(w.path, newTest, 'const covered = "src/runtime/turns.ts";\nprocess.exit(1);\n');
  const lastFail = await gate(w, { launch });
  t.check("the bug's test can fail the last step", !lastFail.ok && lastFail.steps.at(-1).status === "fail" && lastFail.steps[3].status === "pass");
  write(w.path, newTest, fixtureTest(turnFile));

  const lower = await gate(w, {
    run: async (cwd, _bin, [arg]) => ({ ok: true, output: arg === appTest ? (cwd === w.path ? "1 passed, 0 failed" : "2 passed, 0 failed") : "" }),
    launch,
  });
  t.check("a drop in passed checks fails even with exit code zero", !lower.ok && lower.counts[0]?.after < lower.counts[0]?.before && lower.steps[1].status === "fail");

  git(w.path, "add", ".");
  git(w.path, "commit", "-m", "Fixture fix");
  git(repo, "merge", "--ff-only", w.branch);
  const active = new SelfChange(testDir, (id) => id === "fix");
  t.check("cleanup leaves an active worktree in place", active.cleanup(repo, now + 15 * 86_400_000).length === 0 && existsSync(w.path));
  t.check("cleanup removes a merged worktree but preserves its branch", manager.cleanup(repo, now + 15 * 86_400_000).includes(w.path) && !existsSync(w.path) && git(repo, "rev-parse", w.branch) === git(repo, "rev-parse", "HEAD"));
  t.check("cleanup records an Upgrade journal event", readJournal(testDir, new Date()).some((e) => e.kind === "upgrade" && e.what === "cleaned" && e.chat_id === "fix"));

  const old = manager.start(repo, "old", "old", now - 16 * 86_400_000);
  write(old.path, "unsaved.txt", "keep");
  t.check("age cleanup keeps unsaved work", manager.cleanup(repo, now).length === 0 && existsSync(old.path));
  rmSync(join(old.path, "unsaved.txt"));
  t.check("age cleanup removes an unused copy after 14 days", manager.cleanup(repo, now).includes(old.path) && !existsSync(old.path));

  const fakeLaunch = async (events, timeoutMs = 60) => {
    let profile;
    let isolated = false;
    const result = await launchSelfChange(repo, {
      timeoutMs,
      spawn: (_bin, args, opts) => {
        profile = opts.env.OPSCODE_SMOKE_PROFILE;
        isolated = opts.cwd === repo && args.includes(`--user-data-dir=${profile}`) && profile.startsWith(realpathSync(tmpdir())) && opts.env.OPSCODE_SELFCHANGE_LAUNCH === "1";
        const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
        setImmediate(() => events(child));
        return child;
      },
    });
    return { ...result, isolated: isolated && !existsSync(profile) };
  };
  const ready = await fakeLaunch((p) => { p.stdout.write("OPSCODE_SELF"); p.stdout.write("CHANGE: ready\n"); p.emit("close", 0); });
  t.check("launch accepts split ready marker, clean exit and throwaway profile", ready.ok && ready.isolated);
  const error = await fakeLaunch((p) => { p.stderr.write("OPSCODE_SELFCHANGE: error renderer crashed\n"); p.stdout.write("OPSCODE_SELFCHANGE: ready\n"); p.emit("close", 0); });
  t.check("renderer errors fail a launch that reached ready", !error.ok && error.output.includes("renderer crashed"));
  const notReady = await fakeLaunch((p) => p.emit("close", 0));
  t.check("clean exit alone fails without ready", !notReady.ok);
  const timeout = await fakeLaunch((p) => setTimeout(() => p.emit("close", 0), 30), 10);
  t.check("timeout fails the launch and removes its profile", !timeout.ok && timeout.timedOut && timeout.isolated);

  const supervisorModule = join(out, "supervisor.cjs");
  await build({
    entryPoints: [join(ROOT, "src/main/runtime.ts")], bundle: true, platform: "node", format: "cjs", outfile: supervisorModule,
    plugins: [{
      name: "fake-launch-process",
      setup(build) {
        build.onResolve({ filter: /^node:child_process$/ }, () => ({ path: "child-process", namespace: "fake" }));
        build.onLoad({ filter: /.*/, namespace: "fake" }, () => ({ contents: `
import { EventEmitter } from "node:events";
export function spawn(_command, _args, options) {
  const child = Object.assign(new EventEmitter(), { pid: 2147483647, stdio: [], exitCode: null, signalCode: null });
  globalThis.supervisorCalls.push(options.detached);
  child.kill = (signal) => {
    globalThis.supervisorCalls.push(signal);
    child.emit("exit", 0, null);
  };
  return child;
}` }));
      },
    }],
  });
  const { RuntimeSupervisor } = await import(supervisorModule);
  globalThis.supervisorCalls = [];
  const supervisor = await RuntimeSupervisor.create({
    command: "fake-runtime", args: [], stateDir: temp, env: process.env, appVersion: "test", log: () => {}, sharedProcessGroup: true,
  });
  supervisor.start();
  await supervisor.stop();
  t.check("isolated launch shares its process group and stops its own runtime", globalThis.supervisorCalls.join() === "false,SIGTERM");
  delete globalThis.supervisorCalls;

  const chats = new ChatStore(testDir);
  const workspace = { id: "ops", name: "Opscode fixture", path: repo };
  const chat = chats.create(workspace.id, "auto");
  chats.setEngine(chat.id, { engine: "codex" });
  chats.setUpgrade(chat.id, { day: "2026-11-27" });
  const calls = [];
  const upgradeDeps = { stateDir: testDir, selfChange: manager, chats, ledger: () => null, workspaceName: () => workspace.name };
  const grants = new DeviceGrants();
  const server = createServer(devicesMcpHandler(grants, "test"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = () => `http://127.0.0.1:${server.address().port}`;
  const tm = new TurnManager({
    selfChange: manager, chats, workspace: () => workspace, rootOf: () => repo, log: console.log, broadcast: () => {},
    doneCheckOn: () => false, defaultMode: () => "auto",
    extraTools: (scope) => upgradeTools(upgradeDeps, scope),
    devices: { tools: (scope) => upgradeTools(upgradeDeps, scope), grants, url },
    engine: (meta) => ({ id: "codex", run: async (_input, say, host) => {
      calls.push({ root: host.root, mode: host.mode(), noShip: host.noShip, session: meta.engine_session });
      if (calls.length === 1) {
        const ctx = { root: host.root, signal: _input.signal };
        host.setEngineState({ engine_session: "old-root" });
        const early = await host.extraTools.find((tool) => tool.def.name === "selfchange_gate").run({}, ctx);
        t.check("planning turn cannot run a gate in the main checkout", early.is_error);
        const started = await host.extraTools.find((tool) => tool.def.name === "selfchange_start").run({ short: "fake" }, ctx);
        t.check("start tool gives a branch and tells the planner to hand off", !started.is_error && started.output.includes("next turn"));
        host.setEngineState({ engine_session: "late-main-root" });
        t.check("starting the copy clears the saved main session before the planner ends", !chats.get(chat.id).engine_session);
      } else {
        host.toolStart({ call_id: "gate", tool: "mcp__opscode_devices__selfchange_gate", summary: "Run Upgrade tests" }, false);
        const response = await fetch(url(), {
          method: "POST", headers: { authorization: `Bearer ${host.devices.token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "selfchange_gate" } }),
        }).then((res) => res.json());
        t.check("MCP gate sends its step results to the engine", response.result.isError && response.result.content[0].text.includes("No changes to test"));
        host.toolEnd("gate", { output: "Done", is_error: false });
      }
      say("Done.");
    } }),
  });
  const message = tm.submit(workspace.id, chat.id, "Go ahead with the approved fix");
  await tm.whenDone(message.turn_id);
  await waitFor(() => calls.length === 2 && !tm.isRunning(chat.id));
  await new Promise((resolve) => server.close(resolve));
  t.check("Upgrade work hands off from read-only planning to a fresh guarded turn in the copy", calls.length === 2 && calls[0].root === repo && calls[0].mode === "read" && calls[1].root === manager.get(repo, chat.id).path && calls[1].mode === "auto_edits" && calls[1].noShip && !calls[1].session, JSON.stringify(calls));

  const card = chats.transcript(chat.id).flatMap((m) => m.parts ?? []).find((p) => p.call_id === "gate");
  t.check("gate card keeps step results after the engine reports completion", card?.status === "error" && card.output.includes("- Fail — Changed files"));
  chats.flush();
  t.check("gate failure is journaled", readJournal(testDir, new Date()).some((e) => e.kind === "upgrade" && e.what === "tested" && e.ok === false));

  // Render the card through the same message island that handles streaming and saved chat turns.
  const ui = join(out, "gate-card.cjs");
  await build({
    stdin: {
      contents: `import React from "react"; import { renderToStaticMarkup } from "react-dom/server"; import { Message } from "./src/islands/message";
export const render = (card) => renderToStaticMarkup(React.createElement(Message, { m: { turnId: "fixture", status: "complete", parts: [card] }, on: {} }));`,
      resolveDir: ROOT,
    },
    tsconfig: join(ROOT, "tsconfig.islands.json"),
    bundle: true, platform: "node", format: "cjs", outfile: ui, logLevel: "silent",
  });
  const html = (await import(ui)).render(card);
  t.check("message island displays the gate card and every step", html.includes('data-slot="upgrade-test-gate"') && ["Type check", "Changed files", "Voice tests", "Launch", "New tests", "Fail", "Pass", "Skip"].every((name) => html.includes(name)));

  if (process.argv.includes("--real-launch")) {
    const real = await launchSelfChange(ROOT);
    t.check("isolated Electron launch against this build", real.ok, real.output);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
process.exitCode = t.finish();
