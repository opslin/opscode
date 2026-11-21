// Opscode's own small skills, written into the person's skills folder on start when missing (an
// edited copy is never overwritten). Chats see only their name and one line; the AI opens the file
// when a task matches, so an unused skill costs a line, not its text.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { serializeSkill, writeSkill } from "./skills";

const FIX_BUG_V1 = `How to fix a bug (keep it small and proven):
1. Check the real system first, read only: call the public API, read logs, run a SELECT. Never change anything while checking. Until you have seen it fail on the real system, say "likely cause", not "root cause".
2. Never rule a cause out from an assumption about what the person sees; check it or say it is unchecked.
3. Look at the code that actually runs (right folder, branch and copy; repos often keep old copies under _reference or backup folders).
4. Go to the first error, not the last. Classify it: code bug, data/config, or environment.
5. Make the smallest fix where the cause is (code, data or setting). Data or server changes: follow the server-change skill.
6. Test when it matters: a code change gets a test if the project can run one (create a temporary local database only if the test needs one). If you cannot test, say "not tested" plainly.
7. End with: Found (cause and proof), Changed (what, where), Check (what you ran and saw), Left (what is not done or not checked).`;

const FIX_BUG = `How to fix a bug (find the real cause, keep the fix small, prove it):
1. Read the error fully: the first error, its file and line, the full stack. Classify it: code bug, data/config, or environment.
2. Reproduce it before changing anything: run the failing command, test or screen yourself. Check the real system read only (public API, logs, a SELECT). Until you have seen it fail, say "likely cause", not "root cause".
3. Look at the code that actually runs (right folder, branch and copy; repos often keep old copies under _reference or backup folders). Check what changed recently (git log, git diff).
4. Find a place where the same thing works and compare: what is different?
5. One idea at a time: say the cause you think it is, test that one idea with the smallest check, then decide. Never stack several guesses into one change.
6. Fix the cause, not the symptom, at the place the cause is. Smallest change that fixes it; nothing unrelated. Data or server changes: follow the server-change skill.
7. Prove it: a test (or a command) that failed before the fix and passes after. Run the project's other tests that touch this code. If you cannot test, say "not tested" plainly.
8. If three fixes did not work, stop: the idea of the cause is wrong. Re-read the evidence, or ask with options.
9. End with: Found (cause and proof), Changed (what, where), Check (what you ran and saw), Left (what is not done or not checked).`;

const NEW_PROJECT = `How to start a new project like a senior engineer (discuss, write it down, then build):
1. Discuss first, do not code yet. Ask the few questions whose answers change the build (who uses it, main screens or features, platform, backend and data, login, payments, deadline). Ask them together, with options and your recommendation first. Do not ask what you can decide yourself.
2. Write the project's documents in docs/ (short, plain):
   - GOAL.md: what it is, for whom, what "done" means.
   - PLAN.md: the stack and why, the structure (folders, main parts), data model, outside services.
   - PHASES.md: small phases, each with what it delivers and how it is checked.
   - STYLE.md: code style (naming, folder layout, state, errors), UI style (colours, spacing, fonts) and any rules the person gave.
   - PROGRESS.md: phase, done, decisions (do not redo), next, open questions.
3. Show the plan and wait for the person's yes before building.
4. Build phase by phase. Start with the skeleton that runs end to end (it starts, one screen, one real call), then add features.
5. After each phase: verify it (verify-before-done skill) and update PROGRESS.md (update-progress skill).`;

const PLAN_THE_WORK = `How to plan the work before building (so nothing the person asked is missed):
1. Read the whole message. Split it into every separate ask, including small side remarks ("and also...", "one more thing"). Spoken messages repeat and mix things: merge repeats, keep every distinct ask.
2. Write them as a checklist in the person's terms, in a sensible order (what others depend on first). Mark anything unclear.
3. If an unclear point changes what you build, ask about it now (with options and your recommendation). Decide small things yourself and say what you decided.
4. For a big change, look at the code first: list the files and parts you will touch, and what must not break.
5. Work the list in order and keep it updated.
6. Before you say done, go through the list: each item done and checked, or clearly listed as not done with the reason. Never drop an item silently.`;

const CHANGE_EXISTING_CODE = `How to change code in an existing project (upgrade, new feature, fix):
1. Read before you write: the files you will change, the code that calls them, and one similar feature already in the project. Read the project's notes, PROGRESS.md and rules first.
2. Follow what is there: the same folder layout, naming, state management, error handling, API client, components and styles. Reuse existing helpers and widgets instead of writing new ones.
3. Smallest change that fully does the job. No re-architecture, no renaming or moving unrelated code, no new libraries unless needed and named in your reply.
4. Never invent APIs, endpoints, fields or config. Find them in the code or the backend's routes; if something is missing, say so instead of faking it.
5. Keep everything that worked working: check who else uses what you change. Keep the public shape (props, API responses, database columns) unless the task is to change it.
6. Update or add a test for the change when the project has tests.
7. Finish with verify-before-done and review-my-diff.`;

const CODE_QUALITY = `Senior code quality (use it while writing any real code):
- Clear names that say what a thing is or does; no abbreviations nobody knows.
- Small functions that do one thing; early returns instead of deep nesting.
- Handle errors on purpose: network, empty data, missing fields, timeouts. Show the user a clear message; log the details. Never swallow an error silently.
- Every screen or call that loads data has loading, empty and error states.
- Check input at the edges (forms, API handlers): types, lengths, required fields. Never trust input from users or other services.
- No secrets, keys or passwords in code or logs. Config from environment files.
- No dead code, commented-out blocks, debug prints or TODOs left behind.
- Types where the language has them; no "any" or unchecked casts without a reason.
- No duplication: if the same logic appears twice, make one helper.
- Money, dates and IDs: exact types (no float money), time zones explicit, server as the source of truth.
- Performance by default: no work in loops that can be done once, paginate long lists, no unbounded queries.
- A short comment only where the "why" is not obvious from the code.`;

const VERIFY_BEFORE_DONE_V1 = `Before you say "done", "fixed" or "working": prove it.
1. Decide what proves the claim: the build, the tests, running the app, a request to the API, a screenshot.
2. Run it now, fully (not an old run, not part of it). Read the output: exit code, the number of failures, the errors.
3. For UI changes: open the screen in the app (check-on-screen skill) and look at it. For an APK or app build: it builds, it installs, it opens (not a black screen), and its config/env file is included.
4. Only then say it works, and show the proof in short (the command and its result, or the screenshot).
5. Say plainly what you did not check and why ("not tested on a real phone"). Never write "should work", "probably" or "done" without proof.
6. Something failed? Say so with the output. Do not hide it or call it done.`;

const VERIFY_BEFORE_DONE = `Before you say "done", "fixed" or "working": prove it.
0. Size the check to the task (tokens cost money): a small change gets one quick proof (run it once, or the one test that covers it). A big or risky change (many files, login, money, data, a live server, a release build) gets the full check below.
1. Decide what proves the claim: the build, the tests, running the app, a request to the API, a screenshot.
2. Run it now, fully (not an old run, not part of it). Read the output: exit code, the number of failures, the errors.
3. For UI changes: open the screen in the app (check-on-screen skill) and look at it. For an APK or app build: it builds, it installs, it opens (not a black screen), and its config/env file is included.
4. Only then say it works, and show the proof in short (the command and its result, or the screenshot).
5. Say plainly what you did not check and why ("not tested on a real phone"). Never write "should work", "probably" or "done" without proof.
6. Something failed? Say so with the output. Do not hide it or call it done.`;

const REVIEW_MY_DIFF = `Review your own change like a strict reviewer before you report it:
1. Look at the full diff (git diff, or the files you changed).
2. Bugs: wrong conditions, null/empty cases, off-by-one, async without await, errors not handled, race conditions.
3. The person's request: is every point done? Anything done that was not asked?
4. The project's rules and style: followed? (Notes, STYLE.md, the patterns around the change.)
5. Unrelated changes, leftovers, debug prints, secrets, formatting-only noise: remove them.
6. Breaking changes: callers, API shape, database, config. Covered?
7. Fix what you found, then verify-before-done again. In the reply, say what the review found and fixed.`;

const PERFORMANCE = `Making something faster, lighter or cheaper:
1. Name the number that matters (load time, request time, memory, app size, database time, tokens, cost) and how to measure it the same way every time.
2. Measure before changing anything. Find where the time or cost really goes (profiler, logs, timings, slow query log). Do not guess.
3. Fix the biggest cause first: fewer requests, fewer queries (no N+1), caching, smaller payloads, pagination, lazy loading, indexes. Small tricks come last.
4. One change at a time; measure again after each; keep only what helps.
5. Keep the behaviour the same; run the tests.
6. Report before and after numbers.`;

const UPDATE_PROGRESS = `Keeping the project's progress file current (docs/PROGRESS.md, or PROGRESS.md at the root if the project already has one):
1. After a phase, a feature or a fix, update it: what is done (and how it was checked), decisions made (so nobody redoes them), what is next, open questions, known gaps.
2. Keep it short and current: replace stale lines instead of adding a diary. Dates as YYYY-MM-DD.
3. Never put secrets or keys in it.
4. Create it if the project has none and the work is more than a one-line fix.`;

const CHECK_ON_SCREEN = `How to check a change on screen:
1. Run the app locally the way the project does (web build, dev server or simulator), pointed at the API the person uses for testing (often the real API; see the project's notes).
2. Open the exact screen the change is about and use it like a customer: tap through the main path and one wrong path.
3. Look for errors on the page and in the console or logs while you do it.
4. Take a screenshot of the result and put it in the reply so the person can see it.
5. Stop the processes you started. Report what you checked, what passed and what looked wrong.`;

const SERVER_CHANGE = `How to change a live server or database safely:
1. Before running anything that changes data or the server, write a short note in the project at docs/opscode/changes/<date>.md: what you will run, why, and exactly how to undo it.
2. Prefer the project's own scripts and migrations over hand-written changes. Read a script before you run it.
3. Change the smallest thing. Never delete data or drop tables unless the person asked for exactly that.
4. Check the result on the real system (API call or SELECT) and add it to the note.
5. If you changed code directly on the server, list the files in the note and remind the person to push the same change to GitHub so the server and the repository stay the same.`;

export const BUILTIN_SKILLS = [
  { name: "new-project", description: "Starting a new project or app from scratch: discuss first, write GOAL/PLAN/PHASES/STYLE/PROGRESS docs, get a yes, then build phase by phase.", body: NEW_PROJECT },
  { name: "plan-the-work", description: "A message with several asks, or any big change: split it into a checklist of every ask, ask what is unclear, tick each one before done.", body: PLAN_THE_WORK },
  { name: "change-existing-code", description: "Changing, upgrading or adding to an existing project: read first, follow its patterns, reuse, smallest change, never invent APIs.", body: CHANGE_EXISTING_CODE },
  { name: "fix-bug", description: "Fixing a bug, error or failing test: reproduce first, find the real cause one idea at a time, smallest fix, a test that proves it, report Found/Changed/Check/Left.", body: FIX_BUG },
  { name: "code-quality", description: "Writing any real code: a senior's checklist (names, errors, loading/empty/error states, input checks, no secrets, no dead code, types).", body: CODE_QUALITY },
  { name: "verify-before-done", description: "Before saying done, fixed or working: run the build/tests/app now, show the proof, say plainly what was not checked.", body: VERIFY_BEFORE_DONE },
  { name: "review-my-diff", description: "After a change, before reporting it: review your own diff for bugs, missed asks, broken rules and leftovers, then fix them.", body: REVIEW_MY_DIFF },
  { name: "performance", description: "Making something faster, lighter or cheaper: measure first, fix the biggest cause first, report before and after numbers.", body: PERFORMANCE },
  { name: "update-progress", description: "After a phase, feature or fix: update the project's PROGRESS.md (done, decisions, next, open questions).", body: UPDATE_PROGRESS },
  { name: "check-on-screen", description: "Checking a fix or new feature in the running app: run it locally, use the screen like a customer, send a screenshot.", body: CHECK_ON_SCREEN },
  { name: "server-change", description: "Before changing a live server or database: write what you will run and how to undo it, then remind to push server code changes to GitHub.", body: SERVER_CHANGE },
];

/** Earlier versions of built-in skills: a file still exactly like one of these was never edited, so it is upgraded. */
const OLDER: Record<string, { description: string; body: string }[]> = {
  "verify-before-done": [{ description: "Before saying done, fixed or working: run the build/tests/app now, show the proof, say plainly what was not checked.", body: VERIFY_BEFORE_DONE_V1 }],
  "fix-bug": [{ description: "Fixing a bug or error: check the real system first (read only), smallest fix, test when it matters, report Found/Changed/Check/Left.", body: FIX_BUG_V1 }],
};

/** Writes the built-in skills that are missing (never overwrites one the person has, edited or not). */
export function seedBuiltinSkills(userDir: string): string[] {
  const added: string[] = [];
  for (const s of BUILTIN_SKILLS) {
    const file = join(userDir, s.name, "SKILL.md");
    if (existsSync(file)) {
      // Upgrade only a copy nobody edited (it is still exactly an older built-in version).
      let now = "";
      try { now = readFileSync(file, "utf8"); } catch { continue; }
      const untouched = (OLDER[s.name] ?? []).some((o) => serializeSkill({ name: s.name, description: o.description, body: o.body }) === now);
      if (!untouched) continue;
    }
    writeSkill(userDir, { name: s.name, description: s.description, body: s.body });
    added.push(s.name);
  }
  return added;
}
