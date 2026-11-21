// Slice E of docs/master-plan.md: proof before "done". When a reply ends, Opscode checks itself (local, no model): a command
// that still fails, screen files changed but never looked at, an APK built without its .env, "tested" with nothing run.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p72-")));
const D = await import(join(ROOT, "dist/runtime/doneCheck.js"));
const NOW = new Date().toISOString();
const before = new Date(Date.now() - 60_000).toISOString();
const input = (over = {}) => ({ since: before, root: base, commands: [], openErrors: [], changed: [], tools: [], reply: "", ...over });

// ---- unit ---------------------------------------------------------------------------------------------------------------
let r = await D.doneCheck(input({ openErrors: [{ cmd: "npm test", exit: 1, tail: "Expected 12 but got 10" }] }));
t.check("a command that still fails is a red item with the command and the last line", r.length === 1 && r[0].level === "fail" && r[0].text.includes("`npm test`") && r[0].text.includes("exit 1") && r[0].text.includes("Expected 12 but got 10"), JSON.stringify(r));
r = await D.doneCheck(input({ changed: [{ path: "lib/screens/home.dart", at: NOW }] }));
t.check("a screen file changed and nothing looked at the app: amber item", r.length === 1 && r[0].level === "warn" && /home\.dart/.test(r[0].text) && /not run or looked at/.test(r[0].text), JSON.stringify(r));
t.check("…not when a screenshot, the simulator, the browser or a dev server was used", (await D.doneCheck(input({ changed: [{ path: "lib/screens/home.dart", at: NOW }], tools: [{ tool: "mcp__opscode_devices__browser_screenshot", summary: "Screenshot" }] }))).length === 0 && (await D.doneCheck(input({ changed: [{ path: "src/App.tsx", at: NOW }], commands: [{ cmd: "npm run dev", ok: true, at: NOW }] }))).length === 0);
t.check("…not for a test file, a config file or a file changed in an earlier reply", (await D.doneCheck(input({ changed: [{ path: "lib/screens/home_test.dart", at: NOW }, { path: "package.json", at: NOW }, { path: "lib/screens/old.dart", at: "2020-01-01T00:00:00.000Z" }] }))).length === 0);
r = await D.doneCheck(input({ changed: [{ path: "src/cart.ts", at: NOW }], reply: "Fixed and tested. It works correctly now." }));
t.check("'tested' said, files changed, nothing ran: amber item", r.length === 1 && /no test, build or run command ran/.test(r[0].text), JSON.stringify(r));
t.check("…not when a test ran, or when the reply says plainly it was not tested", (await D.doneCheck(input({ changed: [{ path: "src/cart.ts", at: NOW }], reply: "Fixed and tested.", commands: [{ cmd: "npm test", ok: true, at: NOW }] }))).length === 0 && (await D.doneCheck(input({ changed: [{ path: "src/cart.ts", at: NOW }], reply: "Fixed. I verified the logic but it is not tested." }))).length === 0);
t.check("nothing changed in this reply: no claim check (a plain answer is left alone)", (await D.doneCheck(input({ reply: "Yes, it is tested and works correctly." }))).length === 0);

// APK files (zip fixtures)
const app = join(base, "vendor-app");
mkdirSync(join(app, "build/app/outputs/flutter-apk"), { recursive: true });
writeFileSync(join(app, "pubspec.yaml"), "name: vendor\ndependencies:\n  flutter_dotenv: ^5.0.0\nflutter:\n  assets:\n    - .env\n");
const pack = (name, files) => { const w = join(base, `w-${name}`); mkdirSync(join(w, "assets/flutter_assets"), { recursive: true }); for (const f of files) writeFileSync(join(w, f), "x"); execFileSync("zip", ["-qr", join(app, "build/app/outputs/flutter-apk", `${name}.apk`), "."], { cwd: w }); };
pack("app-release", ["assets/flutter_assets/AssetManifest.json", "classes.dex"]);
r = await D.doneCheck(input({ root: base }));
t.check("an APK of a flutter_dotenv app with no .env inside is a red item that says black screen and how to fix it", r.length === 1 && r[0].level === "fail" && /app-release\.apk/.test(r[0].text) && /black screen/.test(r[0].text) && /assets in pubspec\.yaml/.test(r[0].text), JSON.stringify(r));
rmSync(join(app, "build/app/outputs/flutter-apk/app-release.apk"));
pack("app-release", ["assets/flutter_assets/AssetManifest.json", "assets/flutter_assets/.env"]);
t.check("an APK that has its .env is fine", (await D.doneCheck(input({ root: base }))).length === 0);
writeFileSync(join(app, "pubspec.yaml"), "name: vendor\ndependencies:\n  http: ^1.0.0\n");
rmSync(join(app, "build/app/outputs/flutter-apk/app-release.apk"));
pack("app-release", ["classes.dex"]);
t.check("an app that does not use flutter_dotenv is not checked for .env", (await D.doneCheck(input({ root: base }))).length === 0);
t.check("an old APK (built before this reply) is not looked at", (await D.doneCheck(input({ root: base, since: new Date(Date.now() + 3_600_000).toISOString() }))).length === 0);

// ---- end to end ---------------------------------------------------------------------------------------------------------
const proj = join(base, "shop");
mkdirSync(proj, { recursive: true });
const stateDir = join(base, "state");
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const env = { OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const rt = await startRuntime({ env, stateDir, keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  await C.call("settings.set", { patch: { auto_continue: 0 } }); // one reply at a time here
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const events = (id) => C.find("turn.event", (p) => p.turn_id === id).map((n) => n.params);
  const say = async (chatId, txt) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(JSON.stringify(sr.error)); const id = sr.result.turn_id; await waitFor(() => events(id).find((e) => ["completed", "failed", "interrupted"].includes(e.type)), 15000); await sleep(400); return id; };
  const newChat = async (engine) => (await C.call("chat.create", { workspace_id: wid, engine })).result.chat;
  const history = async (id) => (await C.call("turn.history", { chat_id: id })).result.messages;
  const checkOf = (id) => events(id).find((e) => e.type === "check")?.check;

  const cx = await newChat("codex");
  let id = await say(cx.id, "update the home screen FAKE_DONE=ui");
  let c = checkOf(id);
  t.check("a reply that changed a screen file and claimed 'tested' shows both items", c?.items.length === 2 && c.items.some((x) => /home\.dart/.test(x.text)) && c.items.some((x) => /no test, build or run command/.test(x.text)), JSON.stringify(c));
  t.check("the card is saved on the reply (it stays in the chat)", (await history(cx.id)).at(-1).parts.some((p) => p.kind === "check" && p.items.length === 2));
  id = await say(cx.id, "update the home screen again FAKE_DONE=ui_seen");
  t.check("the same change with the app run (flutter run) has no card", !checkOf(id));
  id = await say(cx.id, "fix the totals FAKE_DONE=fail");
  c = checkOf(id);
  t.check("'All done' with a test that failed shows the failing command in red", c?.items.some((x) => x.level === "fail" && /`npm test`/.test(x.text) && /exit 1/.test(x.text) && /Expected 12 but got 10/.test(x.text)), JSON.stringify(c));
  id = await say(cx.id, "fix the totals properly FAKE_DONE=clean");
  t.check("a fix whose test passed has no card (nothing to say)", !checkOf(id));
  id = await say(cx.id, "tweak the home screen FAKE_DONE=honest");
  t.check("a reply that says plainly 'not tested on screen' still gets the screen warning (the claim check stays quiet)", checkOf(id)?.items.length === 1 && /home\.dart/.test(checkOf(id).items[0].text), JSON.stringify(checkOf(id)));
  id = await say(cx.id, "just a question about the project");
  t.check("a plain reply has no card", !checkOf(id));

  // An APK built in this reply, without its .env.
  mkdirSync(join(proj, "build/app/outputs/flutter-apk"), { recursive: true });
  writeFileSync(join(proj, "pubspec.yaml"), "name: shop\ndependencies:\n  flutter_dotenv: ^5.0.0\n");
  const w = join(base, "w-shop"); mkdirSync(join(w, "assets/flutter_assets"), { recursive: true }); writeFileSync(join(w, "assets/flutter_assets/AssetManifest.json"), "x");
  execFileSync("zip", ["-qr", join(proj, "build/app/outputs/flutter-apk/app-release.apk"), "."], { cwd: w });
  id = await say(cx.id, "build the release apk FAKE_DONE=clean");
  t.check("a release APK without .env is a red item at the end of the reply", checkOf(id)?.items.some((x) => x.level === "fail" && /app-release\.apk/.test(x.text) && /black screen/.test(x.text)), JSON.stringify(checkOf(id)));

  // Off.
  await C.call("settings.set", { patch: { done_check: false } });
  id = await say(cx.id, "update the home screen FAKE_DONE=ui");
  t.check("with 'Check before done' off there is no card", !checkOf(id));
  t.check("done_check must be true or false", !!(await C.call("settings.set", { patch: { done_check: "yes" } })).error);
  await C.call("settings.set", { patch: { done_check: true } });

  // The card is in the history search too, and every reply still ends normally.
  const hs = (await history(cx.id)).filter((m) => m.role === "assistant");
  t.check("every reply still ended normally (the new event does not end or break a turn)", hs.every((m) => m.status === "complete"));
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
