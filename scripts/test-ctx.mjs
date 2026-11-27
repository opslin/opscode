// Job 7 (docs/self-improve-v2-plan.md Part F, docs/caching-plan.md Steps 3, 5, 6): fewer tokens per turn. No app, no build
// step of Opscode: the sources are bundled into a temp folder; the Rust helper is built with cargo (skipped, and said so,
// when cargo is not installed). Fake engines and fake engine programs, never a real model. Checks:
//   - opscode-ctx: .gitignore'd, dependency, binary and huge files never come back; matches grouped by file and function;
//     outlines of TypeScript, Dart and Swift; words, globs, files by change time; the character budget; bad requests
//   - the code tools: the helper and the Node fallback give the same text; fallback when the helper is missing or broken;
//     lines already shown in this chat are skipped (until the file, the session or the compaction changes that)
//   - turn budgets: a plan or fix turn ends between two steps and the next message starts a fresh session with the hand-off
//   - both engines report the context while a turn runs
//   - the journal's search events, the daily report line and scripts/measure-tokens.mjs
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { reporter, sleep } from "./lib/harness.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const t = reporter();
const out = realpathSync(mkdtempSync(join(tmpdir(), "ctx-test-")));
await build({
  entryPoints: { code: join(root, "src/runtime/codeTools.ts"), journal: join(root, "src/runtime/journal.ts"), report: join(root, "src/runtime/report.ts"), turns: join(root, "src/runtime/turns.ts"), chats: join(root, "src/runtime/chats.ts"), ledger: join(root, "src/runtime/ledger.ts"), claude: join(root, "src/runtime/engines/claude.ts"), codex: join(root, "src/runtime/engines/codex.ts") },
  bundle: true, splitting: true, platform: "node", format: "esm", outdir: out, logLevel: "silent", external: ["sherpa-onnx-node", "node-pty", "ws", "electron"], outExtension: { ".js": ".mjs" },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
const CT = await import(join(out, "code.mjs"));
const J = await import(join(out, "journal.mjs"));
const Rep = await import(join(out, "report.mjs"));
const { TurnManager, TURN_BUDGET } = await import(join(out, "turns.mjs"));
const { ChatStore } = await import(join(out, "chats.mjs"));
const { LedgerStore } = await import(join(out, "ledger.mjs"));
const { ClaudeCodeEngine } = await import(join(out, "claude.mjs"));
const { CodexEngine } = await import(join(out, "codex.mjs"));

// ---- build the helper -------------------------------------------------------------------------------------------------------------
const cargo = ["cargo", join(homedir(), ".cargo/bin/cargo")].find((bin) => spawnSync(bin, ["--version"]).status === 0);
let BIN = "";
if (!cargo) console.log("SKIP  cargo is not installed: the helper's own checks are skipped; only the Node fallback is tested");
else {
  const manifest = join(root, "native/opscode-ctx/Cargo.toml");
  const flags = ["--offline", "--locked", "--manifest-path", manifest, "--target-dir", join(root, "native/opscode-ctx/target")];
  const unit = spawnSync(cargo, ["test", ...flags], { encoding: "utf8" });
  t.check("cargo test passes", unit.status === 0, /test result: [^\n]*/.exec(unit.stdout ?? "")?.[0] ?? unit.stderr.slice(-600));
  const made = spawnSync(cargo, ["build", "--release", ...flags], { encoding: "utf8" });
  t.check("the helper builds with no network and no crates", made.status === 0, made.stderr.slice(-300));
  if (made.status === 0) BIN = join(root, "native/opscode-ctx/target/release/opscode-ctx");
}

// ---- a fixture project --------------------------------------------------------------------------------------------------------------
const proj = join(out, "shop");
const W = (rel, text) => { mkdirSync(dirname(join(proj, rel)), { recursive: true }); writeFileSync(join(proj, rel), text); };
const TS = "import { x } from \"./x\";\n\nexport class Cart {\n  total(items: number[]) {\n    const needleValue = items.length;\n    return needleValue;\n  }\n}\n\nexport function helper() {\n  return \"needleValue\";\n}\n";
const DART = "class SellScreen extends StatelessWidget {\n  @override\n  Widget build(BuildContext context) {\n    final needleValue = 1;\n    return Text('$needleValue');\n  }\n}\n\nvoid main() {\n  runApp(SellScreen());\n}\n";
const SWIFT = "final class Store {\n  func load() -> Int {\n    let needleValue = 2\n    return needleValue\n  }\n}\n";
W("clean/src/cart.ts", TS);
W("clean/lib/sell_screen.dart", DART);
W("clean/ios/Store.swift", SWIFT);
W("clean/words.py", "def price():\n    return rate_for_total  # total first, rate second\n\ndef other():\n    return total\n");
W(".gitignore", "ignored-dir/\n*.snap\nsecret.env\n");
W("sub/.gitignore", "*.log\n");
for (const rel of ["ignored-dir/x.ts", "a.snap", "secret.env", "sub/b.log", "node_modules/m/i.js", "build/o.js", "dist/o.js", ".git/config", "Pods/p.m", ".dart_tool/d.dart"]) W(rel, "needleValue HIDDEN\n");
W("sub/kept.ts", "export const kept = \"needleValue\";\n");
writeFileSync(join(proj, "bin.dat"), Buffer.from("needleValue HIDDEN\0\0\0"));
W("huge.txt", "needleValue HIDDEN\n".repeat(70_000));
writeFileSync(join(proj, "weird.ts"), Buffer.concat([Buffer.from("export function odd() {\n\treturn \"needleValue \\\\ \" + '"), Buffer.from([0xff, 0xfe, 0xc3]), Buffer.from("\u0001';\n}\n")]));

const ac = new AbortController();
const ctx = { root: proj, signal: ac.signal };
const useHelper = (on) => { process.env.OPSCODE_CTX_BIN = on ? BIN : ""; };
let chatNo = 0;
const tools = (scope = {}, options) => { const [outline, read, find] = CT.codeTools({ workspaceId: "w1", chatId: `c${++chatNo}`, turn: "t1", mode: () => "read", ...scope }, options); return { outline, read, find }; };
const find = async (input, on = true, scope) => { useHelper(on); return (await tools(scope).find.run(input, ctx)).output; };
const ask = (request) => JSON.parse(execFileSync(BIN, [], { input: JSON.stringify(request), encoding: "utf8" }));

if (BIN) {
  let r = ask({ cmd: "search", root: proj, query: "needlevalue", max_files: 20 });
  const found = r.files.map((f) => f.path).sort();
  t.check("search: ignored, dependency, build, binary and huge files never come back; the rest does", JSON.stringify(found) === JSON.stringify(["clean/ios/Store.swift", "clean/lib/sell_screen.dart", "clean/src/cart.ts", "sub/kept.ts", "weird.ts"]) && !JSON.stringify(r).includes("HIDDEN"), found.join());
  const cart = r.files.find((f) => f.path === "clean/src/cart.ts");
  t.check("search: grouped by file and by the enclosing function", cart.total === 3 && cart.groups.map((g) => g.symbol?.name).join() === "total,helper" && cart.groups[0].lines.filter((l) => l.match).length === 2, JSON.stringify(cart.groups));
  t.check("search: invalid UTF-8, tabs, quotes and control characters still give valid JSON", r.files.some((f) => f.path === "weird.ts" && f.groups[0].lines.some((l) => l.text.includes("needleValue"))));
  r = ask({ cmd: "search", root: proj, query: "needleValue", path: "x", start: join(proj, "ignored-dir") });
  t.check("search: a folder asked for by name is searched even when ignored", r.files.length === 1 && r.files[0].path === "ignored-dir/x.ts", JSON.stringify(r.files.map((f) => f.path)));
  r = ask({ cmd: "search", root: proj, words: ["total", "rate"], include: "*.py" });
  t.check("search: words match a line in any order; include narrows", r.files.length === 1 && r.files[0].total === 1, JSON.stringify(r));
  r = ask({ cmd: "search", root: proj, query: "needleValue", context: 0, seen: { "clean/src/cart.ts": [[1, 6]] }, include: "src/**,clean/src/**".split(",") });
  t.check("search: ranges already shown are skipped and listed", r.files[0].seen.join() === "5,6" && r.files[0].groups.flatMap((g) => g.lines.map((l) => l.n)).join() === "11", JSON.stringify(r.files[0]));
  const many = join(out, "many");
  mkdirSync(many, { recursive: true });
  for (let i = 0; i < 40; i++) writeFileSync(join(many, `f${i}.ts`), Array.from({ length: 30 }, (_, k) => `export const budgetWord${k} = "${"y".repeat(120)}";`).join("\n"));
  r = ask({ cmd: "search", root: many, query: "budgetWord", max_files: 40, max_chars: 2000 });
  t.check("search: the character budget holds and says it cut", r.cut === true && r.matched === 40 && JSON.stringify(r.files).length < 4000, `${r.files.length} files, ${JSON.stringify(r.files).length} chars`);
  utimesSync(join(many, "f7.ts"), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
  r = ask({ cmd: "files", root: many, glob: "*.ts", max: 3 });
  t.check("files: newest change first, capped, with the total", r.total === 40 && r.files.length === 3 && r.files[0].path === "f7.ts", JSON.stringify(r.files));
  const outlineNames = (rel) => ask({ cmd: "outline", path: join(proj, rel) }).symbols.map((s) => `${s.kind} ${s.name} ${s.start + 1}-${s.end + 1}`);
  t.check("outline: TypeScript", outlineNames("clean/src/cart.ts").join("|") === "class Cart 3-8|method total 4-7|function helper 10-12", outlineNames("clean/src/cart.ts").join("|"));
  t.check("outline: Dart", outlineNames("clean/lib/sell_screen.dart").join("|") === "class SellScreen 1-7|method build 3-6|function main 9-11", outlineNames("clean/lib/sell_screen.dart").join("|"));
  t.check("outline: Swift", outlineNames("clean/ios/Store.swift").join("|") === "class Store 1-6|method load 2-5", outlineNames("clean/ios/Store.swift").join("|"));
  const bad = spawnSync(BIN, [], { input: "{not json", encoding: "utf8" });
  t.check("a bad request is an error answer, not a crash", bad.status === 1 && JSON.parse(bad.stdout).ok === false, bad.stdout);

  // The two implementations on this repository's own sources.
  const sources = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(ts|tsx|js|mjs|swift|rs|md)$/.test(e.name)) sources.push(p); } };
  for (const dir of ["src", "scripts", "native/opscode-ctx/src", "native/opscode-voice", "docs"]) walk(join(root, dir));
  const shape = (list) => list.map((s) => `${s.depth} ${s.kind} ${s.name} ${s.start}-${s.end}`).join("\n");
  const differ = sources.filter((p) => shape(CT.outlineOf(p, readFileSync(p, "utf8"))) !== shape(ask({ cmd: "outline", path: p }).symbols));
  t.check(`outline: the helper and Node agree on all ${sources.length} source files of this repo`, differ.length === 0, differ.slice(0, 5).join(", "));

  // ---- the tools: same text from both, and the fallbacks ----------------------------------------------------------------------------
  const cases = [
    { query: "needleValue", path: "clean" }, { query: "needleValue", path: "clean", context: 2, max_files: 2 }, { query: "return", path: "clean", context: 0 },
    { query: "total rate", path: "clean", words: true }, { query: "needleValue", path: "clean", include: "*.{ts,dart}", exclude: "lib" }, { query: "needleValue", path: "clean/src/cart.ts" }, { query: "zzz-none", path: "clean" },
  ];
  const unlike = [];
  for (const input of cases) { const a = await find(input, true); const b = await find(input, false); if (a !== b) unlike.push(`${JSON.stringify(input)}\n--- helper\n${a}\n--- node\n${b}`); }
  t.check(`code_find: the helper and the Node fallback give exactly the same text (${cases.length} searches)`, unlike.length === 0, unlike[0] ?? "");
  const both = [];
  for (const rel of ["clean/src/cart.ts", "clean/lib/sell_screen.dart", "clean/ios/Store.swift"]) { useHelper(true); const a = await tools().outline.run({ path: rel }, ctx); useHelper(false); const b = await tools().outline.run({ path: rel }, ctx); if (a.output !== b.output || a.is_error) both.push(`${rel}: ${a.output} / ${b.output}`); }
  t.check("code_outline: the same text from both", both.length === 0, both.join(" ; "));
  useHelper(true);
  const o = await tools().outline.run({ path: "bin.dat" }, ctx);
  t.check("code_outline: a binary file is still refused in plain words", o.is_error === true && /binary file/.test(o.output), o.output);
  const outside = await tools().find.run({ query: "x", path: "../" }, ctx);
  t.check("code_find: a path outside the project is refused", outside.is_error === true);
}

const nodeText = await find({ query: "needleValue", path: "clean" }, false);
t.check("code_find without the helper: grouped by file, with the function and a line of context", /clean\/src\/cart\.ts \(3 matches\)/.test(nodeText) && /\[in method total 4-7\]/.test(nodeText) && /  4- total\(items: number\[\]\) \{/.test(nodeText), nodeText);
process.env.OPSCODE_CTX_BIN = join(out, "no-such-helper");
t.check("a missing helper is not used", CT.ctxBinary() === undefined && (await tools().find.run({ query: "needleValue", path: "clean" }, ctx)).output === nodeText);
for (const [what, body] of [["fails", "process.exit(3)"], ["answers nonsense", "console.log('hello')"], ["says it could not", "console.log('{\"ok\":false}')"]]) {
  const fake = join(out, "broken-helper.mjs");
  writeFileSync(fake, `#!${process.execPath}\n${body}\n`); chmodSync(fake, 0o755);
  process.env.OPSCODE_CTX_BIN = fake;
  const x = tools();
  const a = await x.find.run({ query: "needleValue", path: "clean" }, ctx);
  const b = await x.outline.run({ path: "clean/src/cart.ts" }, ctx);
  t.check(`a helper that ${what}: both tools fall back to Node`, a.output === nodeText && b.output.includes("method total"), a.output.slice(0, 120));
}

// Lines already shown in this chat.
for (const on of BIN ? [true, false] : [false]) {
  const label = on ? "helper" : "Node";
  useHelper(on);
  let session = "s1", turn = "t1";
  const scope = { workspaceId: "w1", chatId: `seen-${label}`, mode: () => "read", get turn() { return turn; }, get session() { return session; } };
  const [, read, search] = CT.codeTools(scope);
  const q = { query: "needleValue", path: "clean/src" };
  const first = (await search.run(q, ctx)).output;
  turn = "t2";
  const second = (await search.run(q, ctx)).output;
  t.check(`${label}: lines already shown in this session are listed, not sent again`, /return needleValue/.test(first) && /\(already shown\) lines 5, 6, 11/.test(second) && !/return needleValue/.test(second), second);
  session = "s2";
  t.check(`${label}: a fresh session is shown everything again`, (await search.run(q, ctx)).output === first);
  CT.forgetShown(scope.chatId);
  t.check(`${label}: after the engine compacted, everything is sent again`, (await search.run(q, ctx)).output === first);
  session = "s3";
  await read.run({ path: "clean/src/cart.ts", from: 1, to: 8 }, ctx);
  const afterRead = (await search.run(q, ctx)).output;
  t.check(`${label}: lines read with code_read count as shown`, /\(already shown\) lines 5, 6: code_read them if you no longer have them/.test(afterRead) && /11: return/.test(afterRead), afterRead);
  const later = new Date(Date.now() + 90_000 + (on ? 0 : 5000));
  utimesSync(join(proj, "clean/src/cart.ts"), later, later);
  t.check(`${label}: a changed file is sent again`, (await search.run(q, ctx)).output === first);
}
t.check("shown ranges are kept joined", JSON.stringify(CT.mergeRanges([[7, 7], [1, 3], [4, 4], [2, 2], [9, 12], [10, 10]])) === "[[1,4],[7,7],[9,12]]", JSON.stringify(CT.mergeRanges([[7, 7], [1, 3], [4, 4], [2, 2], [9, 12], [10, 10]])));
useHelper(false);
{
  let turn = "a";
  const [, , search] = CT.codeTools({ workspaceId: "w1", chatId: "api", mode: () => "read", get turn() { return turn; } });
  const q = { query: "needleValue", path: "clean/src" };
  const first = (await search.run(q, ctx)).output;
  const again = (await search.run(q, ctx)).output;
  turn = "b";
  t.check("with no engine session, lines count as shown for one message only", /already shown/.test(again) && (await search.run(q, ctx)).output === first);
  const [, , voice] = CT.codeTools({ workspaceId: "w1", chatId: "voice", turn: "v", mode: () => "read" }, { seen: false });
  await voice.run(q, ctx);
  t.check("with seen switched off (voice research), nothing is skipped", (await voice.run(q, ctx)).output === first);
}
const big = join(out, "bigout");
mkdirSync(big, { recursive: true });
for (let i = 0; i < 20; i++) writeFileSync(join(big, `f${i}.ts`), Array.from({ length: 30 }, (_, k) => `export const budgetWord${k} = "${"y".repeat(140)}";`).join("\n"));
for (const on of BIN ? [true, false] : [false]) {
  useHelper(on);
  const r = await tools().find.run({ query: "budgetWord", max_files: 20, context: 2 }, { root: big, signal: ac.signal });
  t.check(`code_find (${on ? "helper" : "Node"}): the answer stays within about 7000 characters and says what it left out`, r.output.length < 7600 && /more files cut/.test(r.output), `${r.output.length}`);
}
useHelper(false);
t.check("globs: * stays in a folder, ** crosses, braces and classes work", CT.globRe("src/**/*.ts").test("src/a.ts") && CT.globRe("src/**/*.ts").test("src/x/y.ts") && !CT.globRe("*.ts").test("src/a.ts") && CT.globFilter(["*.{ts,tsx}"], ["docs/", "te?t"])("a/b.tsx") && !CT.globFilter([], ["docs/"])("docs/a.md") && !CT.globFilter([], ["te?t"])("a/test/b.ts") && CT.globRe("a.[!o]").test("a.c") && !CT.globRe("a.[!o]").test("a.o"));
t.check("the note every worker gets says to search with code_find before rg and cat", /code_find \(code search\) before rg, grep or cat/.test(CT.CODE_NOTE), CT.CODE_NOTE);

// ---- turn budgets -------------------------------------------------------------------------------------------------------------------
t.check("budgets: Saver 120k, Balanced 160k, Max 200k", TURN_BUDGET.saver === 120_000 && TURN_BUDGET.balanced === 160_000 && TURN_BUDGET.max === 200_000);
const state = join(out, "state");
mkdirSync(state, { recursive: true });
J.initJournal(state, () => {});
const ws = { id: "w1", name: "Shop", path: proj };
const chats = new ChatStore(state);
const ledger = new LedgerStore(state);
const calls = [];
let script = async (_input, say) => say("ok");
let sessions = 0;
let freshTokens = 100_000;
const engine = (id) => ({ id, run: async (input, say, host) => {
  const call = { engine: id, text: input.text, handoff: input.handoff, session: host.chat.engine_session, limits: host.limits };
  calls.push(call);
  if (input.handoff) host.handoffSent("message", input.handoff.text.length);
  if (!host.chat.engine_session) host.setEngineState({ engine_session: `sess-${++sessions}` });
  await script(input, say, host, call);
} });
const claude = engine("claude-code");
const tm = new TurnManager({
  engine: () => claude, workspace: (id) => (id === ws.id ? ws : undefined), chats, defaultMode: () => "auto", rootOf: () => proj,
  broadcast: () => {}, log: () => {}, ledger, doneCheckOn: () => true, autoContinue: () => 0, freshSessionTokens: () => freshTokens,
  autoModel: { codexModelIds: () => [], opusBlocked: () => false, codexInstalled: () => false },
});
const send = async (chatId, text, opts) => { const s = tm.submit(ws.id, chatId, text, opts); await tm.whenDone(s.turn_id); await sleep(20); return tm.history(chatId).filter((m) => m.turn_id === s.turn_id && m.role === "assistant")[0]; };
const newChat = (level, extra = {}) => { const c = chats.create(ws.id, "auto", { engine: "claude-code", model: "claude-sonnet-5-5", ...extra }); if (level) chats.setAuto(c.id, { level }); return c.id; };
const BIG = "Please plan the whole app: payments, login, database migration and deploy. Add tests too, and make the APK.";
/** A turn that reports `context` and then tries a step. */
const grows = (context, step = { call_id: "step-1", tool: "Bash", summary: "Run npm test" }, seen = {}) => async (input, say, host) => {
  say("Working on it.");
  host.contextUsed(context);
  host.toolStart(step, false);
  seen.aborted = input.signal.aborted;
  if (!input.signal.aborted) { host.toolEnd(step.call_id, { output: "ok", is_error: false }); say(" Done."); }
  else { seen.asked = await host.askApproval(step.call_id); host.toolEnd(step.call_id, { output: "The user denied this action.", is_error: true, denied: true }); }
};

let id = newChat("saver");
const seen = {};
script = grows(130_000, undefined, seen);
let reply = await send(id, BIG);
const card = reply.parts.find((p) => p.call_id === "step-1");
t.check("saver plan turn past 120k: the next step is not run, the turn ends complete and says why", reply.parts.find((p) => p.kind === "route").role === "plan" && seen.aborted === true && seen.asked === false && reply.status === "complete" && card.status === "denied" && /context limit/.test(card.output) && /grew to 130k tokens \(limit 120k\)/.test(reply.text) && /Run npm test/.test(reply.text) && !/Done\./.test(reply.text), JSON.stringify(reply).slice(0, 500));
t.check("…it is not recorded as something the user refused, and no done-check card is added", (ledger.get(id).denied ?? []).length === 0 && !reply.parts.some((p) => p.kind === "check"));
t.check("…the next message is marked to start fresh", chats.get(id).fresh_next?.context === 130_000 && chats.get(id).fresh_next?.engine === "claude-code");
t.check("…the planning turn was told to keep its notes current", /keep your task_checkpoint notes current/.test(calls.at(-1).text));
t.check("…and the journal records the stop", J.todaysEvents().some((e) => e.kind === "handoff" && e.what === "budget_stop" && e.tokens === 130_000));
script = async (_i, say) => say("Carrying on.");
await send(id, "continue");
let c = calls.at(-1);
t.check("the next message runs in a fresh session with the hand-off pack", c.session === undefined && /fresh-session/.test(c.handoff?.text ?? "") && /130k tokens/.test(c.handoff.text) && /Run npm test|Opscode paused here/.test(c.handoff.text), String(c.handoff?.text).slice(0, 300));
t.check("…once: the mark is cleared and the message after it resumes the new session", chats.get(id).fresh_next === undefined);
await send(id, "thanks, now show me the list");
t.check("the message after that resumes the new session with no hand-off", calls.at(-1).handoff === undefined && calls.at(-1).session === `sess-${sessions}`, JSON.stringify(calls.at(-1)).slice(0, 200));

id = newChat("saver");
script = grows(130_000);
await send(id, BIG);
script = async (_i, say) => say("ok");
await send(id, "Your plan still has 2 open steps. Continue with them now.", { event: true });
t.check("a message Opscode writes itself (auto-continue) also starts fresh", calls.at(-1).session === undefined && !!calls.at(-1).handoff);

for (const [level, context, stops] of [["saver", 119_000, false], ["balanced", 130_000, false], ["balanced", 170_000, true], ["max", 190_000, false], ["max", 210_000, true]]) {
  id = newChat(level);
  const s = {};
  script = grows(context, undefined, s);
  const r = await send(id, BIG);
  t.check(`${level} plan turn at ${context / 1000}k ${stops ? "ends" : "goes on"}`, s.aborted === stops && !!chats.get(id).fresh_next === stops && r.status === "complete", JSON.stringify({ s, f: chats.get(id).fresh_next }));
}

id = newChat("saver");
script = async (_i, say) => say("Here is a first answer.");
await send(id, "add a share button to the cart screen");
const s2 = {};
script = grows(130_000, undefined, s2);
reply = await send(id, "still not working");
t.check("a fix turn has the budget too", reply.parts.find((p) => p.kind === "route").role === "fix" && s2.aborted === true, JSON.stringify(reply.parts.find((p) => p.kind === "route")));

id = newChat("saver");
const s3 = {};
script = grows(400_000, undefined, s3);
reply = await send(id, "add a share button to the cart screen");
t.check("a build turn has no budget", reply.parts.find((p) => p.kind === "route").role === "build" && s3.aborted === false && !chats.get(id).fresh_next && !/keep your task_checkpoint notes/.test(calls.at(-1).text));
id = newChat(null);
const s4 = {};
script = grows(400_000, undefined, s4);
await send(id, BIG);
t.check("a chat without Auto has no budget", s4.aborted === false && !chats.get(id).fresh_next);
freshTokens = 0;
id = newChat("saver");
const s5 = {};
script = grows(400_000, undefined, s5);
await send(id, BIG);
t.check("fresh sessions switched off: no budget", s5.aborted === false && !chats.get(id).fresh_next);
freshTokens = 100_000;

id = newChat("saver");
const order = [];
script = async (input, say, host) => {
  host.toolStart({ call_id: "long", tool: "Bash", summary: "Run the build" }, false);
  host.contextUsed(130_000);
  host.toolStart({ call_id: "beside", tool: "Read", summary: "Read a.ts" }, false);
  order.push(["while another step runs", input.signal.aborted]);
  host.toolEnd("long", { output: "built", is_error: false });
  host.toolEnd("beside", { output: "text", is_error: false });
  for (const tool of ["mcp__opscode_devices__task_checkpoint", "AskUserQuestion", "mcp__opscode_devices__ask_user", "TodoWrite"]) { host.toolStart({ call_id: tool, tool, summary: "saves or asks" }, false); order.push([tool, input.signal.aborted]); host.toolEnd(tool, { output: "ok", is_error: false }); }
  host.toolStart({ call_id: "next", tool: "Edit", summary: "Edit a.ts" }, false);
  order.push(["the next step", input.signal.aborted]);
};
reply = await send(id, BIG);
t.check("the turn never ends in the middle of a step: only at the next step with nothing else running", order[0][1] === false && order.at(-1)[1] === true && reply.parts.find((p) => p.call_id === "long").status === "done" && reply.parts.find((p) => p.call_id === "beside").status === "done", JSON.stringify(order));
t.check("saving the work and asking the person are never what it ends at", order.slice(1, -1).every((x) => x[1] === false), JSON.stringify(order));

id = newChat("saver");
script = async (_i, say, host) => { say("Working."); host.contextUsed(140_000); say(" All done."); };
reply = await send(id, BIG);
t.check("a turn that finishes by itself over the budget keeps its answer, and the next message starts fresh", /All done/.test(reply.text) && !/Opscode paused/.test(reply.text) && chats.get(id).fresh_next?.context === 140_000);
id = newChat("saver");
script = async (_i, _say, host) => { host.contextUsed(140_000); throw new Error("boom"); };
reply = await send(id, BIG);
t.check("a failed turn marks nothing", reply.status === "failed" && !chats.get(id).fresh_next);
id = newChat("saver");
script = async (_i, say, host) => { say("ok"); host.setEngineState({ usage: { input_tokens: 1, output_tokens: 1, cached_tokens: 0, context_tokens: 150_000 } }); };
freshTokens = 250_000;
await send(id, "add a share button to the cart screen");
script = async (_i, say) => say("fine");
await send(id, "still not working");
t.check("a fix message whose session is already past the budget starts fresh instead of ending at its first step", calls.at(-1).session === undefined && /fresh-session/.test(calls.at(-1).handoff?.text ?? ""), String(calls.at(-1).session));
freshTokens = 100_000;
id = newChat("max");
await send(id, BIG);
const planLimit = calls.at(-1).limits.compactTokens;
await send(id, "add a share button to the cart screen");
t.check("Codex compacts itself only above a plan turn's budget (250k on Max); other turns as before (150k)", planLimit === 250_000 && calls.at(-1).limits.compactTokens === 150_000, `${planLimit} / ${calls.at(-1).limits.compactTokens}`);

id = newChat("max", { engine: "claude-code" });
script = async (_i, say, host) => { say("ok"); host.setEngineState({ usage: { input_tokens: 1, output_tokens: 1, cached_tokens: 0, context_tokens: 1000, context_window: 258_400 } }); };
await send(id, BIG);
await send(id, BIG);
t.check("…and never above 90% of a smaller model's window", calls.at(-1).limits.compactTokens === 232_560, String(calls.at(-1).limits.compactTokens));

// The scope tools get carries the engine's session.
let scopeSession;
const tm2 = new TurnManager({ engine: () => claude, workspace: () => ws, chats, defaultMode: () => "auto", rootOf: () => proj, broadcast: () => {}, log: () => {}, ledger, doneCheckOn: () => false, extraTools: async (scope) => { scopeSession = scope; return []; } });
id = newChat(null);
script = async (_i, say) => say("ok");
await tm2.whenDone(tm2.submit(ws.id, id, "hello").turn_id);
t.check("the code tools of a turn know the engine session", scopeSession?.session === chats.get(id).engine_session && !!scopeSession.session, String(scopeSession?.session));

// ---- the engines report the context while a turn runs -------------------------------------------------------------------------------
const program = (name, body) => { const p = join(out, name); writeFileSync(p, `#!${process.execPath}\n${body}\n`); chmodSync(p, 0o755); return p; };
const hostFor = (extra) => ({ root: proj, workspaceName: "Shop", memory: "", extraTools: [], skills: [], skillFiles: [], mode: () => "auto", chat: { id: "e", workspace_id: "w1", mode: "auto", engine: "claude-code" }, log: () => {}, toolEnd: () => {}, approve: async () => false, askApproval: async () => false, ...extra });
const fakeClaude = program("fake-claude-usage.mjs", `
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
process.stdin.once("data", () => {
  say({ type: "system", subtype: "init", session_id: "real-1" });
  say({ type: "assistant", parent_tool_use_id: "task", message: { id: "h", usage: { input_tokens: 999999 }, content: [] } });
  say({ type: "assistant", message: { id: "m1", usage: { input_tokens: 10, cache_read_input_tokens: 100000, cache_creation_input_tokens: 20000, output_tokens: 5 }, content: [{ type: "text", text: "a" }] } });
  say({ type: "assistant", message: { id: "m1", usage: { input_tokens: 10, cache_read_input_tokens: 100000, cache_creation_input_tokens: 20000, output_tokens: 5 }, content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "ls" } }] } });
});
setInterval(() => {}, 1000);`);
{
  const log = [];
  let usage;
  const stop = new AbortController();
  const host = hostFor({ contextUsed: (n) => log.push(`context ${n}`), toolStart: (x) => { log.push(`tool ${x.call_id}`); stop.abort(); }, setEngineState: (p) => { if (p.usage) usage = p.usage; } });
  await new ClaudeCodeEngine({ claudePath: () => fakeClaude, settings: () => ({}) }).run({ text: "go", history: [], signal: stop.signal }, () => {}, host);
  t.check("Claude Code: the context of each request is reported before its tool call, and a helper's is not", log.join("|") === "context 120015|context 120015|tool u1", log.join("|"));
  t.check("Claude Code: a turn ended before its total still counts what it read (once per request)", usage?.context_tokens === 120_015 && usage.cached_tokens === 100_000 && usage.input_tokens === 20_010 && usage.cache_write === 20_000, JSON.stringify(usage));
}
{
  // A request that asked the advisor reports the sum of its passes: the context is the last pass of the chat's model.
  const pass = (type, read) => ({ type, input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: 0, output_tokens: 0 });
  const usageOf = { input_tokens: 0, cache_read_input_tokens: 310_000, cache_creation_input_tokens: 0, output_tokens: 0, iterations: [pass("message", 70_000), pass("advisor_message", 165_000), pass("message", 75_000)] };
  const advised = program("fake-claude-advisor.mjs", `
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
process.stdin.once("data", () => { say({ type: "assistant", message: { id: "m1", usage: ${JSON.stringify(usageOf)}, content: [] } }); say({ type: "result", subtype: "success", result: "ok", usage: ${JSON.stringify(usageOf)} }); });
process.stdin.on("end", () => process.exit(0));`);
  const log = [];
  let usage;
  await new ClaudeCodeEngine({ claudePath: () => advised, settings: () => ({}) }).run({ text: "go", history: [], signal: new AbortController().signal }, () => {}, hostFor({ contextUsed: (n) => log.push(n), toolStart: () => {}, setEngineState: (p) => { if (p.usage) usage = p.usage; } }));
  t.check("Claude Code: with the advisor, the context is the last pass of the model, not the sum of all passes", log.join() === "75000" && usage?.context_tokens === 75_000, `${log.join()} / ${usage?.context_tokens}`);
}
const fakeCodex = program("fake-codex-usage.mjs", `
const say = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let buf = "";
process.stdin.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.id === undefined) continue;
  say({ id: m.id, result: m.method === "thread/start" ? { thread: { id: "th" } } : m.method === "turn/start" ? { turn: { id: "tu" } } : {} });
  if (m.method === "turn/start") { say({ method: "thread/tokenUsage/updated", params: { tokenUsage: { total: { inputTokens: 500000 }, last: { totalTokens: 131000 } } } }); say({ method: "turn/completed", params: { turn: { status: "completed" } } }); }
} });
process.stdin.on("end", () => process.exit(0));`);
{
  const log = [];
  const host = hostFor({ contextUsed: (n) => log.push(n), toolStart: () => {}, setEngineState: () => {}, chat: { id: "e", workspace_id: "w1", mode: "auto", engine: "codex" } });
  await new CodexEngine({ codexPath: () => fakeCodex, settings: () => ({}) }).run({ text: "go", history: [], signal: new AbortController().signal }, () => {}, host);
  t.check("Codex: the context of the latest request (not the thread's total) is reported while the turn runs", log.join() === "131000", log.join());
}

// ---- journal, report, measure ------------------------------------------------------------------------------------------------------
J._stopJournal();
const state2 = join(out, "state2");
mkdirSync(state2, { recursive: true });
J.initJournal(state2, () => {});
useHelper(!!BIN);
const answer = await tools({ chatId: "j1" }).find.run({ query: "needleValue", path: "clean" }, ctx);
await tools({ chatId: "j1" }).find.run({ query: "zzz-none", path: "clean" }, ctx);
const events = J.todaysEvents().filter((e) => e.kind === "search");
const shownBytes = ["clean/src/cart.ts", "clean/lib/sell_screen.dart", "clean/ios/Store.swift"].reduce((n, rel) => n + readFileSync(join(proj, rel)).length, 0);
t.check("journal: each search, with the size of the files shown and of the answer", events.length === 2 && events[0].files === 3 && events[0].bytes === shownBytes && events[0].out === answer.output.length && events[0].native === !!BIN && events[1].files === 0, JSON.stringify(events));
J.jot({ kind: "search", workspace_id: "w1", chat_id: "j1", files: 1, bytes: 400_000, out: 2000, native: true });
const report = await Rep.buildReport(state2, { recheck: false });
const expected = Math.round((Math.max(0, shownBytes - answer.output.length) + 398_000) / 4);
t.check("report: counts the searches and estimates the reading saved", report.records.search.used === 3 && report.records.search.saved_tokens === expected, JSON.stringify(report.records.search));
t.check("report: one plain line", Rep.reportMarkdown(report).includes(`- code_search (code_find) used 3 times, ~${Math.round(expected / 1000)}k tokens of file reads saved (estimate`), Rep.reportMarkdown(report).split("\n").find((l) => l.includes("code_search")));
J._stopJournal();

const jdir = join(out, "journal-fixture");
mkdirSync(jdir, { recursive: true });
const lines = (list) => list.map((e) => JSON.stringify({ at: "2026-11-01T10:00:00.000Z", ...e })).join("\n") + "\nnot json\n";
writeFileSync(join(jdir, "2026-11-01.jsonl"), lines([{ kind: "turn", role: "plan", tokens_in: 300_000, tokens_out: 1000 }, { kind: "turn", role: "plan", tokens_in: 100_000, tokens_out: 3000, fresh: 5000, cache_read: 90_000, cache_write: 5000 }, { kind: "turn", role: "fix", tokens_in: 50_000 }, { kind: "turn", status: "interrupted" }]));
writeFileSync(join(jdir, "2026-11-02.jsonl"), lines([{ kind: "turn", role: "plan", tokens_in: 100_000, tokens_out: 1000 }, { kind: "turn", voice: true, tokens_in: 8000 }, { kind: "search", files: 2, bytes: 42_000, out: 2000 }, { kind: "handoff", what: "budget_stop" }]));
const measure = (...extra) => execFileSync(process.execPath, [join(root, "scripts/measure-tokens.mjs"), "--journal", jdir, ...extra], { encoding: "utf8" });
const m = JSON.parse(measure("--date", "2026-11-02", "--json"));
t.check("measure: tokens per turn by role, before and from the date", m.before.roles.plan.turns === 2 && m.before.roles.plan.per_turn.tokens_in === 200_000 && m.after.roles.plan.per_turn.tokens_in === 100_000 && m.before.roles.fix.turns === 1 && m.after.roles.voice.turns === 1 && m.before.roles.all.turns === 3, JSON.stringify(m));
t.check("measure: a number only some lines have is averaged over those; turns without tokens are counted apart", m.before.roles.plan.per_turn.cache_read === 90_000 && m.after.roles.plan.per_turn.cache_read === null && m.before.turns_without_tokens === 1);
t.check("measure: searches, tokens saved and budget stops", m.after.searches === 1 && m.after.saved_tokens === 10_000 && m.after.budget_stops === 1 && m.before.searches === 0);
const table = measure("--date", "2026-11-02");
t.check("measure: a readable table with the change", /plan \| 2\/1 \| 200\.0k → 100\.0k \| -50%/.test(table) && /code search used 1 time/.test(table), table);
t.check("measure: no date is a clear error", spawnSync(process.execPath, [join(root, "scripts/measure-tokens.mjs")], { encoding: "utf8" }).stderr.includes("--date"));
t.check("packaging copies the helper with dist/ and the build script builds it", existsSync(join(root, "native/opscode-ctx/Cargo.lock")) && /opscode-ctx/.test(readFileSync(join(root, "scripts/package-mac.mjs"), "utf8")) && /--offline", "--locked/.test(readFileSync(join(root, "scripts/build-native.mjs"), "utf8")));

delete process.env.OPSCODE_CTX_BIN;
ledger.flush?.();
chats.flush();
rmSync(out, { recursive: true, force: true });
process.exit(t.finish());
