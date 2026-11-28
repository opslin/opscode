// Read quoted source references used by the esbuild suites, direct imports, and dist-based suites.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { readJson, writeJsonAtomic } from "./jsonFile";

export const testScript = /^scripts\/test-[\w.-]+\.mjs$/;

export function scriptsIn(root: string, pattern: RegExp): string[] {
  try { return readdirSync(join(root, "scripts")).map((name) => `scripts/${name}`).filter((name) => pattern.test(name)).sort(); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
}

type TestMap = Record<string, string[]>;

export function testMap(root: string, files: string[], cache: string): TestMap {
  const scripts = scriptsIn(root, testScript).map((path) => [path, readFileSync(join(root, path), "utf8")] as const);
  const sources = [...new Set(files)].sort();
  const key = createHash("sha256").update(JSON.stringify([sources, scripts])).digest("hex");
  const saved = readJson(cache) as { key?: string; map?: TestMap } | undefined;
  if (saved?.key === key && saved.map) return saved.map;
  const moduleName = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, "");
  const names = new Map<string, Set<string>>();
  const add = (name: string, path: string) => {
    let matches = names.get(name);
    if (!matches) names.set(name, matches = new Set());
    matches.add(path);
  };
  for (const path of sources) {
    const module = moduleName(path);
    add(module, path);
    if (module.startsWith("src/")) add(module.slice(4), path);
    if (module.startsWith("src/runtime/")) add(module.slice(12), path);
    if (basename(module) !== module) add(basename(module), path);
  }
  const map: TestMap = Object.fromEntries(sources.map((path) => [path, []]));
  for (const [script, content] of scripts) {
    const covered = new Set<string>();
    for (const match of content.matchAll(/(['"`])([\w./@-]+)\1/g)) {
      const raw = match[2]!.replace(/^(?:\.\.?\/)+/, "").replace(/^dist\//, "src/");
      const paths = names.get(moduleName(raw));
      if (paths?.size === 1) for (const path of paths) covered.add(path);
    }
    for (const path of covered) map[path]!.push(script);
  }
  writeJsonAtomic(cache, { key, map });
  return map;
}
