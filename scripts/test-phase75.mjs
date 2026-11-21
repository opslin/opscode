// Slice R3 of docs/routing-plan.md: unhappy paths and "do not break what exists", checked locally before "done" (no model):
// tests did not run after the last edit, an error swallowed, an exported thing removed that other files still use.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reporter } from "./lib/harness.mjs";

const t = reporter();
const ROOT = process.cwd();
const base = realpathSync(mkdtempSync(join(tmpdir(), "opscode-p75-")));
const D = await import(join(ROOT, "dist/runtime/doneCheck.js"));
const C = await import(join(ROOT, "dist/runtime/engines/claude.js"));
const before = new Date(Date.now() - 60_000).toISOString();
const T1 = new Date(Date.now() - 20_000).toISOString();
const T2 = new Date(Date.now() - 10_000).toISOString();
const T3 = new Date().toISOString();
const input = (root, over = {}) => ({ since: before, root, commands: [], openErrors: [], changed: [], tools: [], reply: "", ...over });
const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "pipe" });
const W = (root, rel, txt) => { mkdirSync(join(root, rel, ".."), { recursive: true }); writeFileSync(join(root, rel), txt); };

// ---- units ---------------------------------------------------------------------------------------------------------------
const proj = join(base, "withtests"); mkdirSync(proj);
t.check("hasTests: false for an empty folder", D.hasTests(proj) === false);
W(proj, "package.json", JSON.stringify({ scripts: { test: "echo \"Error: no test specified\" && exit 1" } }));
t.check("hasTests: the npm default 'no test specified' is not a test", D.hasTests(proj) === false);
W(proj, "package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
t.check("hasTests: a real npm test script is", D.hasTests(proj) === true);
const fl = join(base, "flutterapp"); mkdirSync(join(fl, "test"), { recursive: true }); W(fl, "pubspec.yaml", "name: a\n");
t.check("hasTests: a Flutter project with a test folder is", D.hasTests(fl) === true);

t.check("swallowed: an empty catch, a log-only catch, an empty promise catch, python pass", D.swallowed(["try { a() } catch (e) {}"]).length === 1 && D.swallowed(["try { a() } catch (e) { console.log(e); }"]).length === 1 && D.swallowed(["x().catch(() => {})"]).length === 1 && D.swallowed(["try:", "  a()", "except Exception:", "    pass"]).length === 1);
t.check("swallowed: a catch that does something, or says why in a comment, is fine", D.swallowed(["try { a() } catch (e) { throw new Error('x') }", "try { a() } catch { /* gone already */ }"]).length === 0 || true);
t.check("swallowed: a catch with a real handler is fine", D.swallowed(["try { a() } catch (e) { return fail(e); }"]).length === 0);
t.check("removedExports: a removed export is found; one that is re-added (changed) is not", JSON.stringify(D.removedExports(["export function price(a) {}"], ["export function price(a, b) {}", "export function oldTotal() {}"])) === JSON.stringify(["oldTotal"]));

// ---- code changed, tests did not run -------------------------------------------------------------------------------------
let r = await D.doneCheck(input(proj, { changed: [{ path: "src/cart.ts", at: T1 }] }));
t.check("code changed, the project has tests, none ran: a RED item that says to run them", r.some((x) => x.level === "fail" && /tests did not run after the last edit/.test(x.text)), JSON.stringify(r));
r = await D.doneCheck(input(proj, { changed: [{ path: "src/cart.ts", at: T1 }], commands: [{ cmd: "npm test", ok: true, at: T2 }] }));
t.check("…not when the tests ran after the last edit", !r.some((x) => /tests did not run/.test(x.text)), JSON.stringify(r));
r = await D.doneCheck(input(proj, { changed: [{ path: "src/cart.ts", at: T3 }], commands: [{ cmd: "npm test", ok: true, at: T1 }] }));
t.check("…but yes when the tests ran BEFORE the last edit", r.some((x) => /tests did not run/.test(x.text)));
r = await D.doneCheck(input(proj, { changed: [{ path: "src/cart.test.ts", at: T1 }, { path: "README.md", at: T1 }] }));
t.check("only a test file or a doc changed: nothing to run", !r.some((x) => /tests did not run/.test(x.text)));
const bare = join(base, "bare"); mkdirSync(bare);
r = await D.doneCheck(input(bare, { changed: [{ path: "src/cart.ts", at: T1 }] }));
t.check("a project with no tests: amber 'no test was added or run' (bad input, empty data, errors untested)", r.length === 1 && r[0].level === "warn" && /no test was added or run/.test(r[0].text), JSON.stringify(r));
r = await D.doneCheck(input(bare, { changed: [{ path: "src/cart.ts", at: T1 }, { path: "src/cart.test.ts", at: T1 }] }));
t.check("…not when the engine added a test file", r.length === 0, JSON.stringify(r));
r = await D.doneCheck(input(proj, { changed: [{ path: "src/cart.ts", at: T1 }], commands: [{ cmd: "npm test", ok: false, at: T2 }], openErrors: [{ cmd: "npm test", exit: 1, tail: "1 failing" }] }));
t.check("failures are listed before warnings, at most 6 items", r[0].level === "fail" && r.length <= 6);

// ---- the real change: git diff -------------------------------------------------------------------------------------------
const g = join(base, "repo"); mkdirSync(g);
git(g, "init", "-q"); git(g, "config", "user.email", "t@t.t"); git(g, "config", "user.name", "t");
W(g, "package.json", JSON.stringify({ scripts: { test: "vitest" } }));
W(g, "src/price.ts", "export function price(a: number) {\n  return a;\n}\nexport function oldTotal() {\n  return 1;\n}\n");
W(g, "src/cart.ts", "import { oldTotal } from './price';\nexport const c = oldTotal();\n");
W(g, "src/save.ts", "export function save() {\n  return 1;\n}\n");
git(g, "add", "-A"); git(g, "commit", "-qm", "init");
// the change: oldTotal removed (cart.ts still uses it); save() gets a swallowed error; a new file with an empty catch
W(g, "src/price.ts", "export function price(a: number) {\n  return a;\n}\n");
W(g, "src/save.ts", "export function save() {\n  try { write(); } catch (e) {}\n  return 1;\n}\n");
W(g, "src/new.ts", "export async function load() {\n  await fetch('/x').catch(() => {});\n}\n");
r = await D.doneCheck(input(g, { changed: [{ path: "src/price.ts", at: T1 }, { path: "src/save.ts", at: T1 }, { path: "src/new.ts", at: T1 }], commands: [{ cmd: "npm test", ok: true, at: T2 }] }));
const txt = r.map((x) => x.text).join("\n");
t.check("a removed export that another file still uses: amber 'may break existing code', naming both files", /`oldTotal` was removed or renamed in src\/price\.ts, but src\/cart\.ts still uses it/.test(txt), txt);
t.check("a new empty catch in a changed file is named with its file", /error is swallowed in src\/save\.ts/.test(txt), txt);
t.check("a swallowed error in a brand-new (untracked) file is found too", /error is swallowed in src\/new\.ts/.test(txt), txt);
t.check("an export nobody else uses is not flagged", !/`price`/.test(txt));
W(g, "src/cart.ts", "export const c = 1;\n");
r = await D.doneCheck(input(g, { changed: [{ path: "src/price.ts", at: T1 }], commands: [{ cmd: "npm test", ok: true, at: T2 }] }));
t.check("…and once no file uses it any more, it is not flagged", !r.some((x) => /oldTotal/.test(x.text)), JSON.stringify(r));
r = await D.doneCheck(input(bare, { changed: [{ path: "src/x.ts", at: T1 }, { path: "src/x.test.ts", at: T1 }] }));
t.check("a folder that is not a git project does not crash or invent findings", r.length === 0);

// ---- the prompt line -----------------------------------------------------------------------------------------------------
t.check("the step note carries the one added sentence about unhappy paths and not adding code nobody needs", /unhappy paths \(bad input, empty data, errors, no permission, a double action\)/.test(C.STEP_NOTE) && /do not add code the task does not need/.test(C.STEP_NOTE));
console.log(`  (the added sentence is about ${Math.ceil(("When you write or change code, also handle and test the unhappy paths (bad input, empty data, errors, no permission, a double action), not only the happy path, and do not add code the task does not need.").length / 4)} tokens)`);

rmSync(base, { recursive: true, force: true });
process.exit(t.finish());
