#!/usr/bin/env node
// Tokens per turn by role, before and from a date, read from Opscode's journal (docs/caching-plan.md, Step 1 and 3).
// Read only: it opens the journal files and writes nothing.
//
//   node scripts/measure-tokens.mjs --date 2026-11-28
//   node scripts/measure-tokens.mjs --date 2026-11-28 --journal <folder of YYYY-MM-DD.jsonl files, or one file> [--json]
//
// "before" = days earlier than --date, "after" = that day and later (local days, as the journal files are named).
// Only turns that reported tokens are counted (Claude Code and Codex); the others are listed as "no token numbers".

import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const fail = (text) => { console.error(text); process.exit(1); };

const date = option("date");
if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) fail("Give the date that splits before and after: --date YYYY-MM-DD");
const defaultDir = process.platform === "darwin" ? join(homedir(), "Library/Application Support/Opscode/runtime/journal") : join(process.env.APPDATA ?? join(homedir(), ".config"), "Opscode/runtime/journal");
const source = option("journal") ?? defaultDir;

const localDay = (at) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

let files;
try {
  files = statSync(source).isDirectory() ? readdirSync(source).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().map((name) => ({ path: join(source, name), day: name.slice(0, 10) })) : [{ path: source }];
} catch (e) { fail(`Cannot read the journal at ${source}: ${e.message}`); }

const NUMBERS = ["tokens_in", "fresh", "cache_read", "cache_write", "tokens_out"];
const side = () => ({ days: new Set(), roles: {}, untracked: 0, searches: 0, saved_tokens: 0, budget_stops: 0 });
const sides = { before: side(), after: side() };

for (const file of files) {
  for (const line of readFileSync(file.path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; } // a torn line
    if (!e || typeof e.kind !== "string") continue;
    const day = file.day ?? localDay(e.at);
    const s = sides[day < date ? "before" : "after"];
    if (e.kind === "search") { s.searches++; s.saved_tokens += Math.max(0, (e.bytes ?? 0) - (e.out ?? 0)) / 4; }
    else if (e.kind === "handoff" && e.what === "budget_stop") s.budget_stops++;
    else if (e.kind === "turn") {
      s.days.add(day);
      if (typeof e.tokens_in !== "number") { s.untracked++; continue; }
      const role = e.voice ? "voice" : e.role ?? "other";
      for (const name of [role, "all"]) {
        const r = (s.roles[name] ??= { turns: 0, sum: {}, with: {} });
        r.turns++;
        // Older lines have no cache split: each number is averaged over the turns that reported it.
        for (const n of NUMBERS) if (typeof e[n] === "number") { r.sum[n] = (r.sum[n] ?? 0) + e[n]; r.with[n] = (r.with[n] ?? 0) + 1; }
      }
    }
  }
}

const result = { date, journal: source };
for (const [name, s] of Object.entries(sides)) {
  result[name] = {
    days: s.days.size, turns_without_tokens: s.untracked, searches: s.searches, saved_tokens: Math.round(s.saved_tokens), budget_stops: s.budget_stops,
    roles: Object.fromEntries(Object.entries(s.roles).map(([role, r]) => [role, { turns: r.turns, per_turn: Object.fromEntries(NUMBERS.map((n) => [n, r.with[n] ? Math.round(r.sum[n] / r.with[n]) : null])) }])),
  };
}

if (args.includes("--json")) { console.log(JSON.stringify(result, null, 2)); process.exit(0); }

const short = (n) => (n === null ? "-" : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const ORDER = ["plan", "build", "fix", "chore", "voice", "other", "all"];
const roles = [...new Set([...Object.keys(result.before.roles), ...Object.keys(result.after.roles)])].sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));
console.log(`Tokens per turn by role, before and from ${date} (journal: ${source})\n`);
console.log(["role", "turns before/after", "input before → after", "change", "fresh", "cache read", "cache write", "output"].join(" | "));
for (const role of roles) {
  const a = result.before.roles[role];
  const b = result.after.roles[role];
  const pair = (n) => `${a ? short(a.per_turn[n]) : "-"} → ${b ? short(b.per_turn[n]) : "-"}`;
  const change = a && b && a.per_turn.tokens_in ? `${Math.round((b.per_turn.tokens_in / a.per_turn.tokens_in - 1) * 100)}%` : "-";
  console.log([role, `${a?.turns ?? 0}/${b?.turns ?? 0}`, pair("tokens_in"), change, pair("fresh"), pair("cache_read"), pair("cache_write"), pair("tokens_out")].join(" | "));
}
if (!roles.length) console.log("No turns with token numbers.");
for (const name of ["before", "after"]) {
  const s = result[name];
  console.log(`\n${name}: ${s.days} day(s), ${s.turns_without_tokens} turn(s) with no token numbers; code search used ${s.searches} time(s), ~${short(s.saved_tokens)} tokens of file reads saved (estimate); ${s.budget_stops} turn(s) ended at the context budget.`);
}
