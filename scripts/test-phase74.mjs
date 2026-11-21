// The Godot tool server is switched off for Codex in projects that are not Godot projects (docs/master-plan.md, per-project tools).
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p74-")));
const web = join(base, "webshop"), game = join(base, "game"), nested = join(base, "mono");
for (const d of [web, game, join(nested, "client/godot")]) mkdirSync(d, { recursive: true });
writeFileSync(join(game, "project.godot"), "config_version=5\n");
writeFileSync(join(nested, "client/godot/project.godot"), "config_version=5\n");
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

const X = await import(join(ROOT, "dist/runtime/engines/codex.js"));
t.check("a folder with project.godot is a Godot project", X.isGodotProject(game) === true);
t.check("so is one with it two levels down (a monorepo)", X.isGodotProject(nested) === true);
t.check("a web project is not", X.isGodotProject(web) === false);
t.check("a missing folder is not (and does not crash)", X.isGodotProject(join(base, "nope")) === false);

const env = { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const rt = await startRuntime({ env, stateDir: join(base, "state"), keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  await C.call("settings.set", { patch: { auto_continue: 0 } });
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const run = async (dir) => {
    const wid = (await C.call("workspace.add", { path: dir })).result.workspace.id;
    const chat = (await C.call("chat.create", { workspace_id: wid, engine: "codex" })).result.chat;
    writeFileSync(logFile, "");
    const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chat.id, text: "hello" });
    const id = sr.result.turn_id;
    await waitFor(() => C.find("turn.event", (p) => p.turn_id === id && ["completed", "failed", "interrupted"].includes(p.type)).length, 15000);
    return L().find((l) => "godot_config" in l);
  };
  const w = await run(web);
  t.check("Codex in a web project: the Godot server is sent as disabled", w?.godot_config?.enabled === false, JSON.stringify(w));
  const g = await run(game);
  t.check("Codex in a Godot project: nothing is changed, the server stays as the person set it", g?.godot_config === null, JSON.stringify(g));
  const n = await run(nested);
  t.check("Codex in a monorepo with a Godot folder: stays on", n?.godot_config === null, JSON.stringify(n));
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
