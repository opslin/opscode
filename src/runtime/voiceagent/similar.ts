// Spotting that a "new" piece of work is one a worker already has (speech recognition says the same job two ways).

const STOP = new Set(["the", "and", "for", "with", "from", "into", "that", "this", "new", "add", "fix", "make", "work", "task", "update", "app", "page", "screen"]);

/** The words of a title that carry its meaning: lower case, no filler, and plurals folded ("toggles" = "toggle"). */
export function titleWords(title: string): Set<string> {
  const out = new Set<string>();
  for (const w of title.toLowerCase().split(/[^a-z0-9\u0900-\u097f]+/)) {
    if (w.length < 3 || STOP.has(w)) continue;
    out.add(w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w);
  }
  return out;
}

/** Two titles name the same job when one holds the other's key words, or they share most of theirs. */
export function sameWork(a: string, b: string): boolean {
  const x = titleWords(a);
  const y = titleWords(b);
  if (x.size < 2 || y.size < 2) return false;
  const shared = [...x].filter((w) => y.has(w)).length;
  const small = Math.min(x.size, y.size);
  return shared === small || shared / (x.size + y.size - shared) >= 0.5;
}
