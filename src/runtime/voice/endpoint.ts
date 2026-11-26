// "Has the person finished?" Decided from the words so far: a sentence that stops on "and", "because", "और" or a comma is
// almost never the end, so the microphone waits a little longer before the turn is handed to the agent.

const OPEN_ENDERS = new Set([
  // English: joiners, prepositions and articles that cannot end a sentence ("it", "that", "on", "is" can, so they are left out)
  "and", "but", "because", "so", "or", "also", "with", "to", "the", "a", "an", "of", "for", "if", "which", "while",
  "from", "by", "as", "than", "into", "my", "your", "um", "uh", "basically", "actually", "plus",
  // Hindi (Devanagari)
  "और", "लेकिन", "कि", "तो", "क्योंकि", "या", "पर", "में", "का", "की", "के", "को", "से", "फिर", "जो", "जब", "अगर", "तब", "मतलब", "ताकि", "जैसे", "एक",
  // Hindi in English letters
  "aur", "lekin", "ki", "toh", "kyunki", "ya", "par", "mein", "ka", "ke", "ko", "se", "phir", "jo", "jab", "agar", "matlab",
]);

/** True when the text sounds like it stops in the middle of a thought. */
export function unfinished(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/[,;:…—-]$|\.\.\.$/.test(t)) return true;
  if (/[.?!।]["')\]]*$/.test(t)) return false;
  const last = t.toLowerCase().split(/\s+/).pop()?.replace(/[^\p{L}\p{N}ऀ-ॿ']/gu, "") ?? "";
  return OPEN_ENDERS.has(last);
}

/** Joins two pieces of one sentence spoken with a pause between. */
export function joinPieces(a: string, b: string): string {
  return [a.trim(), b.trim()].filter(Boolean).join(" ");
}

/** A long turn is cut here, at a pause, so the part so far is decoded in the background while the person keeps talking. */
export const SOFT_SPLIT_SECONDS = 15;
export const SOFT_SPLIT_PAUSE_SECONDS = 0.5;
/** Waiting for the rest of an unfinished sentence: at least this long in all, and always a bit more than the normal pause. */
export const HOLD_MS = 2500;
/** Even when the words took long to read, an unfinished sentence waits at least this much longer. */
export const MIN_HOLD_AFTER_MS = 700;
export const holdFor = (endMs: number): number => Math.max(HOLD_MS, endMs + 800);
