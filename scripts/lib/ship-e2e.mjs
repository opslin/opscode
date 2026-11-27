// The whole Ship path with the real ShipManager: a fake runtime socket, a fake package step, fake apps in temp folders.
// The "old app" is a child process that quits when Ship asks it to; the real updater then runs on its own.
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { WebSocketServer } from "ws";
import { ROOT, sleep, waitFor } from "./harness.mjs";

const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const write = (file, text, mode) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode }); };
const git = (cwd, ...args) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export async function shipEndToEnd({ t, temp, repo, SelfChange, RestartControl }) {
  const base = dirname(repo);
  const lib = join(base, "lib");
  // CommonJS side by side, as in dist/main: ship.js copies the shipUpdater.js beside it.
  await build({ entryPoints: [join(ROOT, "src/main/ship.ts")], bundle: true, platform: "node", format: "cjs", outfile: join(lib, "ship.js"), external: ["ws"], logLevel: "silent" });
  await build({ entryPoints: [join(ROOT, "src/main/shipUpdater.ts")], bundle: false, platform: "node", format: "cjs", outfile: join(lib, "shipUpdater.js"), logLevel: "silent" });
  write(join(lib, "package.json"), '{"type":"commonjs"}');
  const { ShipManager } = createRequire(import.meta.url)(join(lib, "ship.js"));

  const runtime = join(base, "runtime");
  const updaterDir = join(base, "updater");
  const applications = join(base, "Applications");
  mkdirSync(runtime, { recursive: true });
  write(join(applications, "Fixture.app/Contents/MacOS/Fixture"), "#!/usr/bin/env node\n", 0o755);
  write(join(applications, "Fixture.app/version"), "2.0.0");

  const selfChange = new SelfChange(runtime, () => false, () => {}, async () => ({ ok: true, steps: [], counts: [], summary: "Pass" }));
  const work = selfChange.start(repo, "upgrade", "whole");
  write(join(work.path, "fix.txt"), "fixed\n");
  git(work.path, "add", "fix.txt");
  git(work.path, "commit", "-m", "Fix the whole path");

  const seen = { actions: [], notes: [], results: [], spoken: [], frozen: 0, thawed: 0 };
  let onQuestion;
  let busyChecks = 0;
  const control = new RestartControl({
    key: "unused", startupPending: false, selfChange, root: () => repo, flush: () => {}, chats: { get: () => undefined },
    resume: { freeze: () => seen.frozen++, thaw: () => seen.thawed++, pendingTurns: () => [] },
    turns: { runningChats: () => (busyChecks++ < 2 ? ["worker"] : []), pauseForRestart: () => {}, resumeCutTurns: () => {} },
    voiceAgent: { hasWork: () => false, pauseForRestart: () => {} }, voice: { isRecording: () => false },
  });
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1", handleProtocols: (set) => [...set][0] });
  await once(server, "listening");
  server.on("connection", (socket) => socket.on("message", (data) => {
    const m = JSON.parse(data.toString());
    let result = {};
    if (m.method === "ship.control") {
      const p = m.params;
      seen.actions.push(p.action);
      if (p.action === "source") result = control.source(p.chat_id, p.call_id) ?? null;
      else if (p.action === "work") result = control.work();
      else if (p.action === "freeze") result = control.freeze(p.idle === true);
      else if (p.action === "thaw") control.thaw();
      else if (p.action === "note") {
        seen.notes.push(p.text);
        if (/Building/.test(p.text)) busyChecks = 0; // new work starts while the update builds
      } else if (p.action === "voice") {
        if (p.text) seen.spoken.push(p.text);
        if (p.ask) setImmediate(() => onQuestion?.(p.session));
      }
      else if (p.action === "resume") seen.results.push(p.result);
    }
    socket.send(JSON.stringify({ id: m.id, result }));
  }));
  const endpoint = { url: `ws://127.0.0.1:${server.address().port}`, token: "fixture" };
  await selfChange.gate(work, "upgrade", undefined, "turn:gate");

  const supervisor = { endpoint, waitReady: async () => {}, finishShipStartup: () => seen.finished = (seen.finished ?? 0) + 1 };
  const options = { runtime, updaterDir, applications, appName: "Fixture", version: "2.0.0", supported: true,
    supervisor: () => supervisor, ask: async () => "cancel", close: () => {}, log: () => {} };

  const cancelled = new ShipManager(options);
  busyChecks = 0;
  await cancelled.request("upgrade", "turn:gate");
  t.check("Cancel in the question builds and starts nothing", !existsSync(join(updaterDir, "job.json")) && !seen.actions.includes("freeze"));
  const spoken = new ShipManager(options);
  onQuestion = (session) => spoken.word({ type: "ship-word", chatId: "upgrade", session, action: "cancel" });
  busyChecks = 0;
  await spoken.request("upgrade", undefined, "voice-session");
  t.check("by voice the question is spoken, and cancel is answered out loud", /1 worker is running/.test(seen.spoken[0]) &&
    seen.spoken.at(-1) === "Okay, I did not ship." && !existsSync(join(updaterDir, "job.json")), seen.spoken.join(" | "));
  let refused = "";
  await new ShipManager(options).request("upgrade", "turn:earlier").catch((e) => refused = e.message);
  t.check("Ship without a current passed gate is refused", /Run the Upgrade test gate/.test(refused), refused);
  refused = "";
  await new ShipManager({ ...options, supported: false }).request("upgrade", "turn:gate").catch((e) => refused = e.message);
  t.check("Ship is refused outside the installed app", /installed macOS app/.test(refused), refused);

  // A failed package keeps the running app and lets work go on.
  const broken = new ShipManager(options);
  broken.package = async () => { throw new Error("packager broke"); };
  refused = "";
  busyChecks = 99; // nothing running, so there is no question
  await broken.request("upgrade", "turn:gate").catch((e) => refused = e.message);
  t.check("a failed build reports why and leaves the app alone", /packager broke/.test(refused) && !existsSync(join(updaterDir, "job.json")) &&
    readFileSync(join(applications, "Fixture.app/version"), "utf8") === "2.0.0" && seen.thawed === 0 && seen.frozen === 0, refused);

  // The old app, as its own process: Ship, choose Wait, and quit when told to.
  const candidate = `#!/usr/bin/env node
const fs = require("node:fs");
const id = (process.argv[2] || "").split("=")[1];
const file = ${JSON.stringify(join(runtime, "health.json"))};
fs.writeFileSync(file + ".tmp", JSON.stringify({ id, version: "2.0.1", ok: true }));
fs.renameSync(file + ".tmp", file);
setTimeout(() => {}, 1500);
`;
  const oldApp = join(base, "old-app.cjs");
  write(oldApp, `const fs = require("node:fs");
const path = require("node:path");
const { ShipManager } = require(${JSON.stringify(join(lib, "ship.js"))});
const supervisor = { endpoint: ${JSON.stringify(endpoint)}, waitReady: async () => {} };
const manager = new ShipManager({ ...${JSON.stringify({ runtime, updaterDir, applications, appName: "Fixture", version: "2.0.0", supported: true })},
  supervisor: () => supervisor, ask: async (q) => { fs.writeFileSync(${JSON.stringify(join(base, "question"))}, q); return "wait"; },
  close: () => process.exit(0), log: (m) => console.error(m) });
manager.package = async (root) => {
  const app = path.join(root, "out/Fixture.app");
  fs.mkdirSync(path.join(app, "Contents/MacOS"), { recursive: true });
  fs.writeFileSync(path.join(app, "Contents/MacOS/Fixture"), ${JSON.stringify(candidate)}, { mode: 0o755 });
  fs.writeFileSync(path.join(app, "version"), JSON.parse(fs.readFileSync(path.join(root, "package.json"))).version);
};
manager.request("upgrade", "turn:gate").catch((e) => { console.error(e.message); process.exit(1); });
`);
  busyChecks = 0;
  seen.actions.length = 0;
  const child = spawn(process.execPath, [oldApp], { stdio: ["ignore", "ignore", "pipe"] });
  let errors = "";
  child.stderr.on("data", (d) => errors += d);
  const [code] = await once(child, "exit");
  const resultFile = join(runtime, "ship-result.json");
  const shipped = await waitFor(() => existsSync(resultFile), 20000);
  const result = shipped ? json(resultFile) : undefined;
  t.check("Ship asks, waits for the worker, builds, hands over to the updater and quits", code === 0 &&
    /1 worker is running/.test(readFileSync(join(base, "question"), "utf8")) && busyChecks >= 3 && seen.actions.includes("freeze") && seen.frozen > 0 &&
    seen.notes.some((n) => /Waiting for work/.test(n)) && seen.notes.some((n) => /Building/.test(n)), errors.slice(-500));
  t.check("work started during the build is waited for, and the chat says so", seen.notes.some((n) => /update is built\. Waiting/.test(n)) && busyChecks >= 3);
  t.check("the updater started by Ship installs the tested build with the new version", result?.ok === true && result.chatId === "upgrade" &&
    readFileSync(join(applications, "Fixture.app/version"), "utf8") === "2.0.1" &&
    readFileSync(join(applications, "Fixture-previous.app/version"), "utf8") === "2.0.0", result?.message ?? errors.slice(-500));
  t.check("nothing is merged before the new app reports health", json(join(repo, "package.json")).version === "2.0.0");

  // The new app starts: it writes health, saves the release and resumes work.
  const id = json(join(updaterDir, "job.json")).id;
  const startNew = async (extra, version = "2.0.1") => {
    process.argv.push(`--opscode-candidate=${id}`);
    try { return new ShipManager({ ...options, version, ...extra }); }
    finally { process.argv.pop(); }
  };
  await (await startNew({})).startup(Promise.resolve());
  t.check("the new app merges the release, writes the changelog and resumes the Upgrade chat", seen.results.at(-1)?.ok === true &&
    json(join(repo, "package.json")).version === "2.0.1" && /2\.0\.1 — Fix the whole path/.test(readFileSync(join(repo, "CHANGELOG.md"), "utf8")) &&
    seen.finished === 1 && json(join(updaterDir, "job.json")).acknowledged === true, seen.results.at(-1)?.message);

  // The updater disappears: the app must not hold back work for ever.
  const lost = { ...json(join(updaterDir, "job.json")), acknowledged: false, finalized: undefined };
  const noAnswer = async (windowLoaded) => {
    write(join(updaterDir, "job.json"), JSON.stringify(lost));
    write(resultFile, "{}");
    seen.results.length = 0;
    seen.finished = 0;
    await (await startNew({ startupWait: { windowMs: 100, resultMs: 150, releaseMs: 10 } })).startup(windowLoaded);
    await sleep(20);
    return seen.results.at(-1)?.ok === false && /did not finish/.test(seen.results.at(-1).message) && seen.finished === 1 &&
      json(join(runtime, "health.json")).ok === false;
  };
  t.check("with no updater answer, held work is released and the reason is shown", await noAnswer(Promise.resolve()));
  t.check("a window that never loads reports bad health and does not hold work for ever", await noAnswer(new Promise(() => {})));
  server.close();
  for (const socket of server.clients) socket.terminate();
}
