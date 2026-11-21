// Three small read-only tools that let an engine read code cheaply (docs/master-plan.md, Phase 2 step 3): code_outline (a file's
// structure with line numbers), code_read (only a named function or a line range; an unchanged repeat in the same message is not
// sent again), code_find (search grouped by file, with the function each match is in). Node only, nothing is written.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import type { Tool, ToolCtx } from "./agent/tools";
import { resolveExisting } from "./paths";
import type { ToolScope } from "./turns";

export interface Sym { start: number; end: number; depth: number; kind: string; name: string }

const MAX_FILE = 2 * 1024 * 1024;
const READ_LINES = 400;
const WHOLE_FILE_LINES = 200;
const WHOLE_FILE_CHARS = 9_000;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", ".dart_tool", "Pods", ".next", ".nuxt", "coverage", "target", "__pycache__", "venv", ".venv", ".gradle", ".idea", ".vscode", "DerivedData", ".opscode"]);
const CONTROL = new Set(["if", "for", "while", "switch", "catch", "else", "return", "function", "new", "await", "throw", "do", "try", "with", "elif", "when", "super", "this", "typeof", "constructor_"]);

type Lang = "ts" | "dart" | "py" | "swift" | "jvm" | "go" | "rust" | "md" | "yaml" | "css" | "none";
const LANG: Record<string, Lang> = {
  ".ts": "ts", ".tsx": "ts", ".js": "ts", ".jsx": "ts", ".mjs": "ts", ".cjs": "ts", ".vue": "ts", ".svelte": "ts",
  ".dart": "dart", ".py": "py", ".swift": "swift", ".kt": "jvm", ".kts": "jvm", ".java": "jvm", ".scala": "jvm", ".go": "go", ".rs": "rust",
  ".md": "md", ".markdown": "md", ".yml": "yaml", ".yaml": "yaml", ".css": "css", ".scss": "css",
};
export const langOf = (path: string): Lang => LANG[extname(path).toLowerCase()] ?? "none";
const indentOf = (line: string): number => { let n = 0; for (const ch of line) { if (ch === " ") n++; else if (ch === "\t") n += 2; else break; } return n; };

/**
 * Brace and parenthesis depth at the start and end of every line (strings, comments and template literals skipped), so a
 * symbol's end is where its braces close, also for signatures over several lines. `ok` is false when the braces do not balance
 * (a regex or string the scanner could not follow): then the outline falls back to indentation.
 */
export function scanDepth(lines: string[]): { bs: number[]; be: number[]; bm: number[]; ps: number[]; pe: number[]; tp: boolean[]; ok: boolean } {
  const bs: number[] = [], be: number[] = [], bm: number[] = [], ps: number[] = [], pe: number[] = [], tp: boolean[] = [];
  let brace = 0, paren = 0, block = false, tplOpen = false;
  const tplStack: number[] = []; // brace depth at each open "${" inside a template literal
  for (const l of lines) {
    // Self-heal: well formatted code declares things at column 0 outside every brace. If the scanner was thrown off earlier
    // (an apostrophe in JSX text, an odd regex), it starts again here instead of carrying the mistake to the end of the file.
    if (!tplOpen && !block && (brace !== 0 || paren !== 0) && /^(?:export |function |class |const |let |var |interface |type |enum |import |async function |abstract class |declare )/.test(l)) { brace = 0; paren = 0; tplStack.length = 0; }
    bs.push(brace); ps.push(paren);
    let maxb = brace; // the deepest brace level reached on this line (a declaration can open and close on one line)
    let quote: string = tplOpen ? "`" : ""; // only a template literal runs over lines; other strings end with the line
    let prev = ""; // the last character that was code (not space, not inside a string): tells a regex literal from a division
    for (let c = 0; c < l.length; c++) {
      const ch = l[c]!;
      if (block) { if (ch === "*" && l[c + 1] === "/") { block = false; c++; } continue; }
      if (!quote && ch === "/" && l[c + 1] !== "/" && l[c + 1] !== "*" && (prev === "" || "(,=:[!&|?{;+-*%<>~^".includes(prev))) {
        // A regex literal: skip to its closing slash (a "/" inside [...] does not close it); if there is none on the line it was a division.
        let k = c + 1, cls = false, closed = -1;
        for (; k < l.length; k++) { const x = l[k]!; if (x === "\\") { k++; continue; } if (x === "[") cls = true; else if (x === "]") cls = false; else if (x === "/" && !cls) { closed = k; break; } }
        if (closed > 0) { c = closed; prev = ")"; continue; }
      }
      if (quote === "`") {
        if (ch === "\\") { c++; continue; }
        if (ch === "`") { quote = ""; continue; }
        if (ch === "$" && l[c + 1] === "{") { tplStack.push(brace); brace++; quote = ""; c++; continue; }
        continue;
      }
      if (quote) { if (ch === "\\") c++; else if (ch === quote) quote = ""; continue; }
      if (ch === "/" && l[c + 1] === "/") break;
      if (ch === "/" && l[c + 1] === "*") { block = true; c++; continue; }
      if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
      if (ch !== " " && ch !== "\t") prev = ch;
      if (ch === "{") { brace++; if (brace > maxb) maxb = brace; }
      else if (ch === "}") { brace--; if (tplStack.length && tplStack[tplStack.length - 1] === brace) { tplStack.pop(); quote = "`"; } }
      else if (ch === "(") paren++;
      else if (ch === ")") paren--;
    }
    tplOpen = quote === "`";
    be.push(brace); pe.push(paren); bm.push(maxb); tp.push(tplOpen);
  }
  return { bs, be, bm, ps, pe, tp, ok: brace === 0 && paren === 0 && !tplOpen };
}

const CONTAINER = new Set(["class", "interface", "enum", "mixin", "extension", "struct", "protocol", "object", "actor", "trait", "impl", "mod", "namespace", "record", "union"]);

/** The symbols of a file (start, end, nesting depth, kind, name). */
export function outlineOf(path: string, text: string): Sym[] {
  const lang = langOf(path);
  const lines = text.split("\n");
  if (lang === "none") return [];
  if (lang === "md" || lang === "yaml" || lang === "py" || lang === "css") return outlineByIndent(lang, lines);
  const d = scanDepth(lines);
  if (!d.ok) return outlineByIndent(lang, lines); // the scanner lost track: use indentation, less exact but never wrong in kind
  const syms: Sym[] = [];
  // A symbol ends where its braces close; a declaration without a body ends at its ";" (an overload, an abstract method, a type
  // alias, a constant), also over several lines.
  const NEEDS_BODY = new Set(["function", "func", "fn", "class", "interface", "enum", "namespace", "method", "constructor", "struct", "impl", "protocol", "extension", "mixin", "object", "record", "union", "mod", "trait", "actor", "section"]);
  const endOf = (i: number, base: number, kind: string): number => {
    let opened = false;
    for (let j = i; j < lines.length; j++) {
      if (d.bm[j]! > base) opened = true;
      if (d.pe[j]! > 0 || d.tp[j]!) continue; // inside parentheses or a template literal
      if (d.be[j]! > base) continue;
      if (opened) return j;
      if (/;\s*(?:\/\/.*)?$/.test(lines[j]!)) return j;
      if (NEEDS_BODY.has(kind)) continue; // its braces come later (a long signature)
      // A constant or type without a semicolon (or one the line does not end): it goes on while the line ends with an operator or the next line continues it.
      let k = j + 1;
      while (k < lines.length && !lines[k]!.trim()) k++;
      const goes = /[=,(&|?:+\-*>]\s*$/.test(lines[j]!) || (k < lines.length && /^\s*[.&|?:+\-*)\]}]|^\s*(?:\|\||&&|\?\?)/.test(lines[k]!));
      if (!goes) return j;
    }
    return lines.length - 1;
  };
  const top = (t: string, next?: string): { kind: string; name: string } | undefined => {
    let m: RegExpExecArray | null;
    if (lang === "ts") {
      if ((m = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([\w$]+)/.exec(t))) return { kind: "function", name: m[1]! };
      if ((m = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([\w$]+)/.exec(t))) return { kind: "class", name: m[1]! };
      if ((m = /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?(interface|type|enum|namespace)\s+([\w$]+)/.exec(t))) return { kind: m[1]!, name: m[2]! };
      if ((m = /^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:<[^>]*>\s*)?(?:\(|[\w$]+\s*=>|function\b)/.exec(t))) return { kind: "function", name: m[1]! };
      if (next !== undefined && (m = /^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*$/.exec(t)) && /^\s*(?:async\s*)?(?:<[^>]*>\s*)?\(/.test(next)) return { kind: "function", name: m[1]! };
      if ((m = /^(?:export\s+)?const\s+([A-Z][A-Z0-9_]{2,})\s*=/.exec(t))) return { kind: "const", name: m[1]! };
    } else if (lang === "dart") {
      if ((m = /^(?:abstract\s+|final\s+|base\s+|sealed\s+|interface\s+)*(class|mixin|extension|enum|typedef)\s+([\w$]+)/.exec(t))) return { kind: m[1]!, name: m[2]! };
      if ((m = /^(?:@\w+(?:\([^)]*\))?\s+)*(?:static\s+|external\s+)*(?:[\w<>?,.\[\]]+\s+)+([A-Za-z_]\w*)\s*(?:<[^>]*>)?\s*\(/.exec(t)) && !CONTROL.has(m[1]!) && !/^(?:return|await|throw|if|for|while|switch|else|final|const|var)\b/.test(t)) return { kind: "function", name: m[1]! };
    } else if (lang === "swift") {
      if ((m = /^(?:public\s+|private\s+|internal\s+|fileprivate\s+|open\s+|final\s+)*(class|struct|enum|protocol|extension|actor)\s+([\w$.]+)/.exec(t))) return { kind: m[1]!, name: m[2]! };
      if ((m = /^(?:@\w+\s+)*(?:public\s+|private\s+|internal\s+|fileprivate\s+|open\s+|static\s+)*func\s+([\w$]+)/.exec(t))) return { kind: "function", name: m[1]! };
    } else if (lang === "jvm") {
      if ((m = /^(?:(?:public|private|protected|internal|abstract|final|open|data|sealed|static|inner)\s+)*(class|interface|object|enum|record)\s+([\w$]+)/.exec(t))) return { kind: m[1]!, name: m[2]! };
      if ((m = /^(?:(?:public|private|protected|internal|override|open|suspend|inline)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.<>?]+\.)?([\w$]+)\s*\(/.exec(t))) return { kind: "function", name: m[1]! };
    } else if (lang === "go") {
      if ((m = /^func\s+(?:\([^)]*\)\s*)?([\w$]+)/.exec(t))) return { kind: "func", name: m[1]! };
      if ((m = /^type\s+([\w$]+)\s+(struct|interface)/.exec(t))) return { kind: m[2]!, name: m[1]! };
    } else if (lang === "rust") {
      if ((m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+(\w+)/.exec(t))) return { kind: "fn", name: m[1]! };
      if ((m = /^(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|mod|union)\s+(\w+)/.exec(t))) return { kind: m[1]!, name: m[2]! };
      if ((m = /^impl(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?([\w:]+)/.exec(t))) return { kind: "impl", name: m[1]! };
    }
    return undefined;
  };
  const member = (t: string, container: string): { kind: string; name: string } | undefined => {
    let m: RegExpExecArray | null;
    if (container === "interface" || container === "enum" || container === "protocol" || container === "trait") return undefined;
    if (lang === "ts") {
      if ((m = /^(?:(?:public|private|protected|static|async|get|set|readonly|override|abstract|declare)\s+)*\*?(#?[\w$]+)\s*(?:<[^>]*>)?\s*\(/.exec(t)) && !CONTROL.has(m[1]!)) return { kind: "method", name: m[1]! };
      if ((m = /^(?:(?:public|private|protected|static|readonly|override)\s+)*(#?[\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?\(/.exec(t))) return { kind: "method", name: m[1]! };
    } else if (lang === "dart") {
      if ((m = /^(?:@\w+(?:\([^)]*\))?\s+)*(?:static\s+|external\s+|factory\s+)*(?:[\w<>?,.\[\]]+\s+)*([A-Za-z_][\w.]*)\s*(?:<[^>]*>)?\s*\(/.exec(t)) && !CONTROL.has(m[1]!) && !/^(?:return|await|throw|final|const|var|late)\b/.test(t) && !/^\s*[a-z]\w*\s*\(/.test("") ) return { kind: /^[A-Z]/.test(m[1]!) ? "constructor" : "method", name: m[1]! };
    } else if (lang === "swift") {
      if ((m = /^(?:@\w+\s+)*(?:public\s+|private\s+|internal\s+|fileprivate\s+|open\s+|static\s+|class\s+|override\s+|mutating\s+)*func\s+([\w$]+)/.exec(t))) return { kind: "method", name: m[1]! };
      if (/^(?:public\s+|private\s+)?init\s*[?(]/.test(t)) return { kind: "method", name: "init" };
    } else if (lang === "jvm") {
      if ((m = /^(?:(?:public|private|protected|internal|override|open|suspend|inline|static|final|abstract|synchronized)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.<>?]+\.)?([\w$]+)\s*\(/.exec(t))) return { kind: "method", name: m[1]! };
      if ((m = /^(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)+(?:<[^>]*>\s+)?[\w<>\[\],.?\s]+?\s+([\w$]+)\s*\(/.exec(t)) && !CONTROL.has(m[1]!)) return { kind: "method", name: m[1]! };
    } else if (lang === "rust") {
      if ((m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+(\w+)/.exec(t))) return { kind: "fn", name: m[1]! };
    }
    return undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t || t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue;
    if (d.ps[i]! !== 0) continue; // inside a multi-line signature or call
    if (d.bs[i]! === 0) {
      const s0 = top(t, lines[i + 1]);
      if (s0) syms.push({ start: i, end: endOf(i, 0, s0.kind), depth: 0, kind: s0.kind, name: s0.name });
      else if (lang === "ts" && /^<(script|template|style)\b/.test(t)) syms.push({ start: i, end: i, depth: 0, kind: "section", name: (/^<(\w+)/.exec(t) ?? [])[1] ?? "section" });
    } else if (d.bs[i]! === 1) {
      // A member of the container (class, impl, ...) whose braces we are in.
      const parent = [...syms].reverse().find((s) => s.depth === 0 && s.start < i && s.end >= i && (CONTAINER.has(s.kind) || s.kind === "function" || s.kind === "func" || s.kind === "fn"));
      if (!parent) continue;
      // A class or impl lists its members; a big function lists the functions declared inside it (createChat, buildMethods, ...).
      const m0 = CONTAINER.has(parent.kind) ? member(t, parent.kind) : ((): { kind: string; name: string } | undefined => { const x = top(t); return x && (x.kind === "function" || x.kind === "func" || x.kind === "fn") ? { kind: "function", name: x.name } : undefined; })();
      if (m0) syms.push({ start: i, end: endOf(i, 1, m0.kind), depth: 1, kind: m0.kind, name: m0.name });
    }
  }
  return syms;
}

/** Indentation-based outline (Python, Markdown, YAML, CSS, and the fallback when braces cannot be followed). */
function outlineByIndent(lang: Lang, lines: string[]): Sym[] {
  const found: { line: number; indent: number; kind: string; name: string }[] = [];
  const add = (line: number, indent: number, kind: string, name: string): void => { if (name && !CONTROL.has(name)) found.push({ line, indent, kind, name }); };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const indent = indentOf(l);
    const t = l.trim();
    if (!t) continue;
    let m: RegExpExecArray | null;
    if (lang === "py") {
      if ((m = /^(?:async\s+)?def\s+(\w+)/.exec(t))) add(i, indent, indent === 0 ? "function" : "method", m[1]!);
      else if ((m = /^class\s+(\w+)/.exec(t))) add(i, indent, "class", m[1]!);
    } else if (lang === "md") {
      if ((m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(t))) add(i, m[1]!.length - 1, "heading", m[2]!.slice(0, 90));
    } else if (lang === "yaml") {
      if (indent === 0 && (m = /^([\w.-]+):(?:\s|$)/.exec(t))) add(i, indent, "key", m[1]!);
    } else if (lang === "css") {
      if (indent === 0 && t.endsWith("{")) add(i, indent, "rule", t.slice(0, -1).trim().slice(0, 80));
    } else {
      // The fallback for a brace language: only top-level looking declarations (no indentation).
      if (indent === 0 && (m = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(class|function\*?|interface|enum|struct|protocol|func|fn|def)\s+([\w$]+)/.exec(t))) add(i, indent, m[1]!.replace("*", ""), m[2]!);
    }
  }
  const syms: Sym[] = [];
  const stack: { indent: number }[] = [];
  for (let k = 0; k < found.length; k++) {
    const f = found[k]!;
    if (lang === "md") {
      let end = lines.length - 1;
      for (let j = k + 1; j < found.length; j++) if (found[j]!.indent <= f.indent) { end = found[j]!.line - 1; break; }
      while (end > f.line && !lines[end]!.trim()) end--;
      syms.push({ start: f.line, end, depth: f.indent, kind: f.kind, name: f.name });
      continue;
    }
    while (stack.length && stack[stack.length - 1]!.indent >= f.indent) stack.pop();
    const depth = stack.length;
    stack.push({ indent: f.indent });
    let end = lines.length - 1;
    for (let j = k + 1; j < found.length; j++) if (found[j]!.indent <= f.indent) { end = found[j]!.line - 1; break; }
    while (end > f.line && !lines[end]!.trim()) end--;
    syms.push({ start: f.line, end, depth, kind: f.kind, name: f.name });
  }
  return syms;
}

const numbered = (lines: string[], from: number, to: number): string => lines.slice(from - 1, to).map((l, i) => `${String(from + i).padStart(5)}| ${l}`).join("\n");

function load(ctx: ToolCtx, rel: unknown): { abs: string; rel: string; text: string; sig: string } | { error: string } {
  if (typeof rel !== "string" || !rel.trim()) return { error: "Give path (a file in this project)." };
  let r: { abs: string; rel: string };
  try { r = resolveExisting(ctx.root, rel.trim()); } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  let st;
  try { st = statSync(r.abs); } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  if (!st.isFile()) return { error: `${r.rel} is a folder: use code_find, or list_dir.` };
  if (st.size > MAX_FILE) return { error: `${r.rel} is ${Math.round(st.size / 1024)} KB, too big to read here: use code_find to find the part you need.` };
  const buf = readFileSync(r.abs);
  if (buf.subarray(0, 1024).includes(0)) return { error: `${r.rel} is a binary file.` };
  return { ...r, text: buf.toString("utf8"), sig: `${st.mtimeMs}:${st.size}` };
}

export function renderOutline(rel: string, text: string): string {
  const lines = text.split("\n");
  const syms = outlineOf(rel, text);
  const head = `${rel} · ${lines.length} lines · ${Math.round(text.length / 1024)} KB`;
  if (!syms.length) return `${head}\nNo functions or headings found. Read it in ranges with code_read (from, to).`;
  const rows = syms.slice(0, 250).map((s) => `${"  ".repeat(Math.min(s.depth, 4))}${s.start + 1}-${s.end + 1}  ${s.kind} ${s.name}`);
  return `${head}\n${rows.join("\n")}${syms.length > 250 ? `\n… ${syms.length - 250} more` : ""}`;
}

/** What was returned in each message, so an unchanged repeat is not sent again: key = chat + turn, then file. */
const seen = new Map<string, Map<string, { sig: string; ranges: [number, number][] }>>();
function seenFor(scope: ToolScope): Map<string, { sig: string; ranges: [number, number][] }> | undefined {
  const turn = scope.turn;
  if (!turn) return undefined;
  const key = `${scope.chatId}:${turn}`;
  let m = seen.get(key);
  if (!m) { m = new Map(); seen.set(key, m); if (seen.size > 60) seen.delete(seen.keys().next().value as string); }
  return m;
}

const clipLine = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

export function codeTools(scope: ToolScope): Tool[] {
  const outline: Tool = {
    def: { name: "code_outline", description: "The structure of one code file with line numbers: classes, functions, methods, types, headings. Far cheaper than reading the file. Then use code_read for the part you need.", schema: { type: "object", properties: { path: { type: "string", description: "File path inside the project" } }, required: ["path"] } },
    kind: "read",
    describe: (i) => ({ summary: `Outline ${String(i.path ?? "")}` }),
    async run(i, ctx) {
      const f = load(ctx, i.path);
      if ("error" in f) return { output: f.error, is_error: true };
      return { output: renderOutline(f.rel, f.text), is_error: false };
    },
  };

  const read: Tool = {
    def: {
      name: "code_read",
      description: "Read only what you need of a file: a named function/class/heading (symbol), or lines (from, to). With neither: a small file comes whole, a big one comes as its outline. Lines are numbered. Max 400 lines per call.",
      schema: { type: "object", properties: { path: { type: "string" }, symbol: { type: "string", description: "Name from code_outline" }, from: { type: "number", description: "First line (1-based)" }, to: { type: "number", description: "Last line" } }, required: ["path"] },
    },
    kind: "read",
    describe: (i) => ({ summary: `Read ${String(i.path ?? "")}${typeof i.symbol === "string" ? ` · ${i.symbol}` : typeof i.from === "number" ? ` · lines ${i.from}-${i.to ?? "…"}` : ""}` }),
    async run(i, ctx) {
      const f = load(ctx, i.path);
      if ("error" in f) return { output: f.error, is_error: true };
      const lines = f.text.split("\n");
      let a = 1;
      let b = Math.min(lines.length, READ_LINES);
      let label = "";
      if (typeof i.symbol === "string" && i.symbol.trim()) {
        const want = i.symbol.trim().toLowerCase();
        const syms = outlineOf(f.rel, f.text);
        const hits = syms.filter((s) => s.name.toLowerCase() === want);
        const pick = hits[0] ?? syms.filter((s) => s.name.toLowerCase().includes(want))[0];
        if (!pick) return { output: `No "${i.symbol}" in ${f.rel}. ${syms.length ? `Names there: ${[...new Set(syms.map((s) => s.name))].slice(0, 40).join(", ")}` : "No symbols found: use from/to."}`, is_error: true };
        a = pick.start + 1; b = Math.min(pick.end + 1, a + READ_LINES - 1);
        label = ` (${pick.kind} ${pick.name}${hits.length > 1 ? `; ${hits.length - 1} more with this name: ${hits.slice(1, 4).map((s) => `${s.start + 1}-${s.end + 1}`).join(", ")}` : ""})`;
      } else if (typeof i.from === "number") {
        a = Math.max(1, Math.floor(i.from));
        b = Math.min(lines.length, typeof i.to === "number" ? Math.floor(i.to) : a + 199, a + READ_LINES - 1);
        if (a > lines.length) return { output: `${f.rel} has only ${lines.length} lines.`, is_error: true };
      } else if (lines.length > WHOLE_FILE_LINES || f.text.length > WHOLE_FILE_CHARS) {
        return { output: `${renderOutline(f.rel, f.text)}\n\n(Big file: showing its outline. Read a part with code_read symbol=<name> or from/to.)`, is_error: false };
      } else { b = lines.length; }
      // The same unchanged lines already returned in this message are not sent again.
      const mem = seenFor(scope);
      const prev = mem?.get(f.rel);
      if (prev && prev.sig === f.sig && prev.ranges.some(([x, y]) => x <= a && y >= b)) {
        return { output: `Lines ${a}-${b} of ${f.rel} were already returned earlier in this message and the file is unchanged. Not sent again.`, is_error: false };
      }
      if (mem) { if (prev && prev.sig === f.sig) prev.ranges.push([a, b]); else mem.set(f.rel, { sig: f.sig, ranges: [[a, b]] }); }
      const more = typeof i.symbol === "string" && b < (outlineOf(f.rel, f.text).find((s) => s.start + 1 === a)?.end ?? 0) + 1 ? `\n… (cut at ${READ_LINES} lines: read on with from=${b + 1})` : "";
      return { output: `${f.rel} lines ${a}-${b} of ${lines.length}${label}\n${numbered(lines, a, b)}${more}`, is_error: false };
    },
  };

  const find: Tool = {
    def: {
      name: "code_find",
      description: "Search the project for text or a regex, grouped by file; each match shows the function it is in with its line range. Skips node_modules, build folders, binary and huge files. Use it to locate code, then code_outline / code_read.",
      schema: { type: "object", properties: { query: { type: "string" }, path: { type: "string", description: "Folder or file to search (default: the whole project)" }, regex: { type: "boolean" }, max_files: { type: "number", description: "Default 8" } }, required: ["query"] },
    },
    kind: "read",
    describe: (i) => ({ summary: `Find ${String(i.query ?? "").slice(0, 80)}` }),
    async run(i, ctx) {
      const q = typeof i.query === "string" ? i.query : "";
      if (!q.trim()) return { output: "Give query (text or a regex).", is_error: true };
      let re: RegExp;
      try { re = new RegExp(i.regex === true ? q : q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); } catch (e) { return { output: `Not a valid regex: ${e instanceof Error ? e.message : String(e)}`, is_error: true }; }
      let start = ctx.root;
      if (typeof i.path === "string" && i.path.trim()) { try { start = resolveExisting(ctx.root, i.path.trim()).abs; } catch (e) { return { output: e instanceof Error ? e.message : String(e), is_error: true }; } }
      const maxFiles = Math.max(1, Math.min(20, typeof i.max_files === "number" ? Math.floor(i.max_files) : 8));
      const hits: { file: string; lines: { n: number; text: string }[]; total: number }[] = [];
      let scanned = 0;
      const walk = (dir: string, depth: number): void => {
        if (scanned > 4000 || depth > 12) return;
        let entries: import("node:fs").Dirent[];
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (ctx.signal.aborted) return;
          const p = join(dir, e.name);
          if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(p, depth + 1); continue; }
          if (!e.isFile() || scanned > 4000) continue;
          scanTextFile(p);
        }
      };
      const scanTextFile = (p: string): void => {
        let st;
        try { st = statSync(p); } catch { return; }
        if (st.size > 1_500_000 || st.size === 0) return;
        scanned++;
        let buf: Buffer;
        try { buf = readFileSync(p); } catch { return; }
        if (buf.subarray(0, 1024).includes(0)) return;
        const ls = buf.toString("utf8").split("\n");
        const m: { n: number; text: string }[] = [];
        let total = 0;
        for (let n = 0; n < ls.length; n++) if (re.test(ls[n]!)) { total++; if (m.length < 40) m.push({ n: n + 1, text: ls[n]! }); }
        if (total) hits.push({ file: p, lines: m, total });
      };
      try { if (statSync(start).isFile()) scanTextFile(start); else walk(start, 0); } catch { /* unreadable */ }
      if (!hits.length) return { output: `No match for "${q.slice(0, 80)}" in ${scanned} files.`, is_error: false };
      hits.sort((x, y) => y.total - x.total || x.file.localeCompare(y.file));
      const out: string[] = [`${hits.length} file${hits.length === 1 ? "" : "s"} match "${q.slice(0, 80)}" (searched ${scanned}). Top ${Math.min(maxFiles, hits.length)}:`];
      let used = 0;
      for (const h of hits.slice(0, maxFiles)) {
        const rel = relative(ctx.root, h.file);
        let syms: Sym[] = [];
        try { syms = outlineOf(rel, readFileSync(h.file, "utf8")); } catch { /* none */ }
        const block: string[] = [`\n${rel} (${h.total} match${h.total === 1 ? "" : "es"})`];
        for (const m of h.lines.slice(0, 4)) {
          const inside = syms.filter((s) => s.start + 1 <= m.n && s.end + 1 >= m.n).sort((p, q2) => q2.depth - p.depth)[0];
          block.push(`  ${m.n}: ${clipLine(m.text.trim(), 150)}${inside ? `   [in ${inside.kind} ${inside.name} ${inside.start + 1}-${inside.end + 1}]` : ""}`);
        }
        if (h.total > 4) block.push(`  … ${h.total - 4} more in this file`);
        const text = block.join("\n");
        if (used + text.length > 7000) { out.push(`\n… more files cut (narrow the query or give path)`); break; }
        out.push(text);
        used += text.length;
      }
      return { output: out.join("\n"), is_error: false };
    },
  };
  return [outline, read, find];
}

export const CODE_NOTE = "To read code cheaply: use code_find to locate something, code_outline to see a file's structure with line numbers, and code_read to read only the function or lines you need. Avoid reading whole large files.";
