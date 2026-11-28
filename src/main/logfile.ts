// The app's log file, one per day (docs/self-improve-plan.md, part 1): <app data>/logs/opscode.log is always today's, and on the
// first write of a new day it is renamed to opscode-YYYY-MM-DD.log (the day it was written). Kept LOG_KEEP_DAYS days.
// No symlinks (a packaged Windows app), so readers of opscode.log keep working. Logging never throws.

import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const LOG_KEEP_DAYS = 14;
/** Past this size a day's log stops growing (one note says so): a runaway loop cannot fill the disk. */
export const LOG_DAY_MAX_BYTES = 20_000_000;
export const LOG_NAME = "opscode.log";

const DAY_FILE = /^opscode-(\d{4}-\d{2}-\d{2})\.log$/;

export function localDay(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Moves `src` to `dst`; when `dst` already exists, the two are joined (older first) instead of one replacing the other. */
function moveJoin(src: string, dst: string, srcIsOlder: boolean): void {
  let existing: string | undefined;
  try { existing = readFileSync(dst, "utf8"); } catch { /* no such file */ }
  if (existing === undefined) { renameSync(src, dst); return; }
  const mine = readFileSync(src, "utf8");
  writeFileSync(dst, srcIsOlder ? mine + existing : existing + mine);
  rmSync(src, { force: true });
}

/** Deletes day logs older than `keepDays` days (by the date in the name). */
export function pruneLogs(dir: string, keepDays = LOG_KEEP_DAYS, today: Date = new Date()): number {
  let gone = 0;
  try {
    const oldest = localDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (keepDays - 1)));
    for (const name of readdirSync(dir)) {
      const m = DAY_FILE.exec(name);
      if (m && m[1]! < oldest) { try { rmSync(join(dir, name), { force: true }); gone++; } catch { /* next time */ } }
    }
  } catch { /* no folder */ }
  return gone;
}

/**
 * A log writer for `dir`. `header()` is written at the top of each session and each new day's file. `now` is for tests.
 * Old files from before day logs (opscode.log of another day, opscode.log.1) are moved to their day on the first write.
 */
export function dailyLog(dir: string, header: () => string, now: () => Date = () => new Date()): (line: string) => void {
  const live = join(dir, LOG_NAME);
  let day: string | undefined;
  let full = false;
  const rollIfOld = (today: string): void => {
    // The live file belongs to the day it was last written.
    try {
      const was = localDay(statSync(live).mtime);
      if (was !== today) moveJoin(live, join(dir, `opscode-${was}.log`), false);
    } catch { /* no live file yet */ }
  };
  return (line: string): void => {
    try {
      const d = now();
      const today = localDay(d);
      if (day === undefined) {
        mkdirSync(dir, { recursive: true });
        // The old "one older copy" of the size-based log: it goes to its own day.
        try { const old = join(dir, `${LOG_NAME}.1`); moveJoin(old, join(dir, `opscode-${localDay(statSync(old).mtime)}.log`), true); } catch { /* none */ }
        rollIfOld(today);
        pruneLogs(dir, LOG_KEEP_DAYS, d);
        day = today;
        appendFileSync(live, `\n---- ${d.toISOString()} ${header()} ----\n`);
      } else if (today !== day) {
        moveJoin(live, join(dir, `opscode-${day}.log`), false);
        pruneLogs(dir, LOG_KEEP_DAYS, d);
        day = today;
        full = false;
        appendFileSync(live, `\n---- ${d.toISOString()} ${header()} (new day) ----\n`);
      }
      if (full) return;
      try { if (statSync(live).size > LOG_DAY_MAX_BYTES) { full = true; appendFileSync(live, `${d.toISOString().slice(11, 23)} (log full for today; more lines are dropped)\n`); return; } } catch { /* new file */ }
      appendFileSync(live, `${d.toISOString().slice(11, 23)} ${line}\n`);
    } catch { /* logging must never break the app */ }
  };
}
