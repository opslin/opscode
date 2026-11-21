// Phase 2 step 3 of docs/master-plan.md: three small code-reading tools (code_outline, code_read, code_find) for every engine.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, utimesSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { reporter, session, startRuntime, sleep } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p73-")));
const proj = join(base, "shop");
mkdirSync(join(proj, "src"), { recursive: true });
mkdirSync(join(proj, "node_modules/x"), { recursive: true });
const W = (rel, txt) => writeFileSync(join(proj, rel), txt);

const CT = await import(join(ROOT, "dist/runtime/codeTools.js"));
const names = (path, text) => CT.outlineOf(path, text).map((s) => `${s.kind}:${s.name}:${s.start + 1}-${s.end + 1}`);

// ---- unit: outline per language -----------------------------------------------------------------------------------------
const ts = `import { a } from "./a";
export interface Cart { items: string[] }
export class Shop {
  private n = 0;
  constructor(x: number) {
    this.n = x;
  }
  async total(
    a: number,
    b: number,
  ): Promise<number> {
    return a + b;
  }
}
export function add(a: number, b: number) {
  const s = \`line
  } fake brace {
  \`;
  return a + b;
}
export const ok = <T>(value: T): T =>
  value;
const re = /["'{]/;
export const mul = (a: number) => a * 2;
`;
let o = names("a.ts", ts);
t.check("TypeScript: interface, class with a multi-line method, function, generic arrow, plain arrow", ["interface:Cart:2-2", "class:Shop:3-14"].every((x) => o.includes(x)) && o.some((x) => /^method:total:8-13$/.test(x)) && o.includes("function:add:15-20") && o.some((x) => x.startsWith("function:ok:21")) && o.some((x) => x.startsWith("function:mul:24")), o.join(" | "));
t.check("a brace inside a template literal or a regex does not break the ranges", o.includes("function:add:15-20") && o.some((x) => x.startsWith("function:mul:24")));
const py = `import os\n\nclass Cart:\n    def total(self):\n        return 1\n\n    def add(self, x):\n        return x\n\ndef helper():\n    pass\n`;
o = names("a.py", py);
t.check("Python by indent: class, its methods, function", o.some((x) => x.startsWith("class:Cart:3-")) && o.some((x) => x.includes(":total:")) && o.some((x) => x.includes(":helper:10")), o.join(" | "));
o = names("a.md", "# Title\ntext\n## Part one\nmore\n## Part two\nend\n");
t.check("Markdown: headings with ranges", o.length === 3 && o[0].endsWith(":1-6") && o[1].endsWith(":3-4"), o.join(" | "));
o = names("a.dart", "class Cart {\n  int total() {\n    return 1;\n  }\n}\nvoid main() {\n  print(1);\n}\n");
t.check("Dart: class, method, function", o.some((x) => x.includes("Cart:1-5")) && o.some((x) => x.includes("total:2-4")) && o.some((x) => x.includes("main:6-8")), o.join(" | "));
o = names("a.rs", "pub struct Cart { n: u32 }\nimpl Cart {\n    pub fn total(&self) -> u32 {\n        self.n\n    }\n}\nfn main() {\n}\n");
t.check("Rust: struct, impl with method, fn", o.some((x) => x.includes("Cart")) && o.some((x) => x.includes("total:3-5")) && o.some((x) => x.includes("main:7-8")), o.join(" | "));
t.check("an unknown file type gives a clear hint, not a crash", /No functions or headings found/.test(CT.renderOutline("a.bin", "abc\ndef")));

// ---- accuracy: against the TypeScript compiler's own parser -------------------------------------------------------------
const requireC = createRequire(join(ROOT, "package.json"));
const tsc = requireC("typescript");
const files = [];
const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts")) files.push(p); } };
walk(join(ROOT, "src"));
let expected = 0, exact = 0;
for (const f of files) {
  const text = readFileSync(f, "utf8");
  const sf = tsc.createSourceFile(f, text, tsc.ScriptTarget.Latest, true, f.endsWith("x") ? tsc.ScriptKind.TSX : tsc.ScriptKind.TS);
  const ours = new Set(CT.outlineOf(f, text).filter((s) => s.depth === 0).map((s) => `${s.name}:${s.start + 1}-${s.end + 1}`));
  for (const st of sf.statements) {
    let name = null;
    if ((tsc.isFunctionDeclaration(st) || tsc.isClassDeclaration(st) || tsc.isInterfaceDeclaration(st) || tsc.isTypeAliasDeclaration(st) || tsc.isEnumDeclaration(st)) && st.name) name = st.name.text;
    else if (tsc.isVariableStatement(st) && st.declarationList.declarations.length === 1 && tsc.isIdentifier(st.declarationList.declarations[0].name)) { const init = st.declarationList.declarations[0].initializer; if (init && (tsc.isArrowFunction(init) || tsc.isFunctionExpression(init))) name = st.declarationList.declarations[0].name.text; }
    if (!name) continue;
    expected++;
    const a = sf.getLineAndCharacterOfPosition(st.getStart(sf)).line + 1;
    const b = sf.getLineAndCharacterOfPosition(st.getEnd()).line + 1;
    if (ours.has(`${name}:${a}-${b}`)) exact++;
  }
}
const pct = (exact / expected) * 100;
t.check(`the outline agrees with TypeScript's parser on ${expected} top-level symbols of this project (${pct.toFixed(2)}%)`, pct >= 99, `${exact}/${expected}`);

// ---- unit: the tools ----------------------------------------------------------------------------------------------------
const body = Array.from({ length: 20 }, (_, k) => `  const v${k} = a * ${k} + helper(${k}); // step ${k} of the calculation`).join("\n");
const big = Array.from({ length: 60 }, (_, i) => `export function fn${i}(a: number) {\n${body}\n  const x = a + ${i};\n  return x * 2;\n}\n`).join("\n");
W("src/big.ts", big);
W("src/small.ts", "export function hello() {\n  return 1;\n}\n");
W("node_modules/x/skip.js", "function needleHere() {}\n");
W("src/uses.ts", "import { hello } from './small';\nexport function run() {\n  return hello() + needleHere();\n}\n");
const ac = new AbortController();
const ctx = { root: proj, signal: ac.signal };
const sc = { workspaceId: "w", chatId: "c", turn: "turn-1", mode: "act" };
const [outline, read, find] = CT.codeTools(sc);
const call = async (tool, input, c = ctx) => tool.run(input, c);
let r = await call(outline, { path: "src/big.ts" });
const bigTok = Math.ceil(big.length / 4), outTok = Math.ceil(r.output.length / 4);
console.log(`  (big.ts: ${bigTok} tokens whole, ${outTok} as outline)`);
t.check("code_outline of a big file is tiny next to the file and lists the functions with ranges", r.is_error === false && outTok < bigTok / 10 && r.output.includes("1-24  function fn0") && r.output.includes("fn59"), r.output.slice(0, 200));
r = await call(read, { path: "src/big.ts", symbol: "fn7" });
t.check("code_read symbol: only that function, numbered, with its real lines", r.output.includes("lines 176-199 of") && /176\|.*fn7/.test(r.output), r.output.slice(0, 200));
sc.turn = "turn-2";
r = await call(read, { path: "src/big.ts", from: 10, to: 12 });
t.check("code_read from/to gives exactly those lines", r.output.includes("lines 10-12 of 1") && r.output.split("\n").length <= 5, r.output);
r = await call(read, { path: "src/big.ts" });
t.check("code_read with no range on a big file returns the outline, not the file", /Big file: showing its outline/.test(r.output) && r.output.length < big.length / 8);
r = await call(read, { path: "src/small.ts" });
t.check("a small file comes whole", r.output.includes("return 1;") && r.is_error === false);
r = await call(read, { path: "src/big.ts", from: 1, to: 5000 });
t.check("never more than 400 lines in one call", r.output.split("\n").length <= 405, String(r.output.split("\n").length));
r = await call(read, { path: "src/big.ts", symbol: "nope" });
t.check("an unknown symbol says what names exist", r.is_error === true && /Names there: fn0/.test(r.output));
sc.turn = "turn-3";
const first = await call(read, { path: "src/big.ts", symbol: "fn20" });
const again = await call(read, { path: "src/big.ts", symbol: "fn20" });
t.check("the same lines read twice in one message are sent once", first.output.includes("fn20") && /already returned earlier in this message/.test(again.output) && again.output.length < 200);
W("src/big.ts", big.replace("fn20(a: number)", "fn20(a: string)"));
const t0 = new Date(Date.now() + 5000); utimesSync(join(proj, "src/big.ts"), t0, t0);
const changed = await call(read, { path: "src/big.ts", symbol: "fn20" });
t.check("if the file changed in between, the fresh lines are sent", changed.output.includes("a: string"));
sc.turn = "turn-4";
const other = await call(read, { path: "src/big.ts", symbol: "fn20" });
t.check("a new message starts fresh (no stub)", other.output.includes("fn20") && !/already returned/.test(other.output));
r = await call(read, { path: "../outside.txt" });
t.check("a path outside the project is refused", r.is_error === true);
r = await call(outline, { path: "src/missing.ts" });
t.check("a missing file gives an error, not a crash", r.is_error === true);
r = await call(find, { query: "needleHere" });
t.check("code_find finds the match, shows the function it is in, and skips node_modules", r.output.includes("src/uses.ts") && /\[in function run 2-4\]/.test(r.output) && !r.output.includes("node_modules"), r.output);
r = await call(find, { query: "fn1\\d\\(", regex: true, max_files: 1 });
t.check("code_find with a regex, grouped by file, with the count of matches", /src\/big\.ts \(\d+ matches\)/.test(r.output) && r.output.length < 1500, r.output.slice(0, 300));
r = await call(find, { query: "zzzznothing" });
t.check("no match says so", /No match for/.test(r.output));
r = await call(find, { query: "(", regex: true });
t.check("a broken regex is an error message", r.is_error === true);

// ---- end to end through Claude Code and Codex ---------------------------------------------------------------------------
const logFile = join(base, "engines.log");
writeFileSync(logFile, "");
const L = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const env = { OPSCODE_CLAUDE_BIN: join(ROOT, "scripts/lib/fake-claude.mjs"), OPSCODE_CODEX_BIN: join(ROOT, "scripts/lib/fake-codex.mjs"), OPSCODE_FAKE_ENGINE_LOG: logFile, OPSCODE_FAKE_REAL_HOME: process.env.HOME ?? homedir(), OPSCODE_CLAUDE_HOME: join(base, "claude-home") };
const rt = await startRuntime({ env, stateDir: join(base, "state"), keepState: true });
t.check("runtime starts", rt.ready, rt.ready ? "" : rt.output().trim());
if (!rt.ready) process.exit(1);
try {
  const C = await session(rt);
  await C.call("settings.set", { patch: { auto_continue: 0 } });
  const waitFor = async (fn, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) { const v = await fn(); if (v) return v; } return null; };
  const wid = (await C.call("workspace.add", { path: proj })).result.workspace.id;
  const say = async (chatId, txt) => { const sr = await C.call("turn.submit", { workspace_id: wid, chat_id: chatId, text: txt }); if (!sr.result) throw new Error(JSON.stringify(sr.error)); const id = sr.result.turn_id; await waitFor(() => C.find("turn.event", (p) => p.turn_id === id && ["completed", "failed", "interrupted"].includes(p.type)).length, 15000); };
  const newChat = async (engine) => (await C.call("chat.create", { workspace_id: wid, engine })).result.chat;
  const cc = await newChat("claude-code");
  await say(cc.id, `look\nFAKE_DEVICE code_outline {"path":"src/small.ts"}\nFAKE_DEVICE code_read {"path":"src/big.ts","symbol":"fn5"}\nFAKE_DEVICE code_read {"path":"src/big.ts","symbol":"fn5"}\nFAKE_DEVICE code_find {"query":"needleHere"}`);
  const dev = L().filter((l) => l.bin === "claude" && l.device_tool);
  t.check("Claude Code is offered the three tools", (L().find((l) => l.device_tools)?.device_tools ?? []).filter((n) => n.startsWith("code_")).sort().join() === "code_find,code_outline,code_read");
  t.check("Claude Code: outline, symbol read, the repeat as a stub, and find all work through Opscode", dev.length === 4 && dev.every((d) => d.is_error === false) && dev[0].result.includes("hello") && dev[1].result.includes("fn5") && /already returned/.test(dev[2].result) && dev[3].result.includes("src/uses.ts"), JSON.stringify(dev).slice(0, 400));
  const prompt = L().find((l) => l.bin === "claude" && l.prompt)?.prompt ?? "";
  C.close();
} finally {
  await rt.stop();
  rmSync(base, { recursive: true, force: true });
}
process.exit(t.finish());
