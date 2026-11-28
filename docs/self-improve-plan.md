# Opscode improves Opscode: plan

Status: parts 1, 2 and 3 built 2026-11-26 (all three installed); parts 4-6 not started.

> **2026-11-27 v2:** [self-improve-v2-plan.md](self-improve-v2-plan.md) adds the lesson loop, the model-routing fixes (Saver ran Opus: 28 M tokens), chief/worker/advisor split, skills.sh trigger and a live Upgrade conversation; it revises audit Parts 6-8.
>
> **2026-11-27 update:** a real-data audit found more problems and changed the order. See [quality-audit-2026-11-27.md](quality-audit-2026-11-27.md): new Part 1b (fix the measuring), Parts 4-5 with the restart/resume lessons, and new Parts 6-9 (permission taste, research-first and model policy, words and project facts, screen feel).

## What you asked for

An **Upgrade** button at the bottom of the sidebar, between your name and the Settings button. Pressing it opens a chat where Opscode:

1. Tells you what went wrong today: what it missed, what it forgot (recall), what you had to say twice, where a worker stopped before finishing, voice mistakes, crashes.
2. Talks with you about it, and about any new function you want.
3. Builds the fix or the new function, tests it properly, then on your "Ship" rebuilds, installs, restarts itself, and carries on the same conversation after the restart.

So you fix Opscode using Opscode, and later add bigger things (marketing agent, video editing) the same way, with high-quality output and real testing.

## What exists today (checked 2026-11-26)

| Piece | Today | Problem |
|---|---|---|
| App log `logs/opscode.log` | 1,064 lines, all days mixed, mostly engine and voice-load lines | Too little to find bugs from. Voice mistakes, repeats and "stopped" are not recorded. |
| Task ledger `runtime/ledger/<chat>.json` | Per chat: goal, decisions, every command and whether it passed, files changed, denied steps, plan | Good raw material. Nobody reads it across chats. |
| Chats `runtime/chats/*.json` | Every message, turn status (complete / failed / interrupted), "Stopped after 25 steps" text | Good raw material. Voice brain chats are deleted (step 4 now keeps the voice record). |
| Proof check `doneCheck.ts` | Finds "said tested, ran nothing", failing commands, screens never looked at | Result is shown once and then lost. |
| Install `npm run install-app` | Builds, copies over `/Applications/Opscode.app` | No previous copy kept, no health check, no rollback, must be run from outside the app. |
| Restart | None (`app.relaunch` is never called) | A turn that was running when the app quits is not resumed. |
| Tests | ~80 `scripts/test-phase*.mjs` suites plus voice real-tests | No map from "file changed" to "tests to run"; full run is slow. |

## How others do it (research)

- **Claude Code `/insights`**: reads the last 30 days of sessions and writes a "friction" report: each kind of friction ranked by how often it happened, with real examples, plus suggested rules. Lesson: rank problems by frequency and always show the real example.
- **Darwin Gödel Machine (Sakana, 2025) and SICA (Robeyns et al., 2025)**: coding agents that edit their own code. Key safety idea: an edit is **kept only if it scores better on a fixed benchmark**, and **every version is archived** so a bad one can be dropped. Lesson: no self-change ships without passing a fixed test set, and the old version is always kept.
- **App updaters (Chrome, Electron/Squirrel)**: install the new version beside the old one, start it, check it is healthy, switch back automatically if not. Lesson: health check plus automatic rollback.

## The plan: six parts

### Part 1. The journal: record what actually happens

A daily file `runtime/journal/2026-11-26.jsonl`, one line per event, local only, kept 30 days. Recorded with no AI, so it costs nothing.

- **Turns:** finished / failed / interrupted / "stopped after N steps", how long, which engine and model, tokens.
- **Proof:** every `doneCheck` result (it is lost today).
- **Commands:** failures, and the same failing command repeated 3+ times (a loop).
- **You had to repeat yourself:** a new message very close in meaning to one of your last few (reuse `similar.ts`), or words like "again", "still not working", "नहीं", "galat", "phir se".
- **Recall:** memory notes recalled per message and whether the reply used them; you saying "I told you before" / "पहले बताया था".
- **Voice:** noise turns, ignored voices, echo, cut-offs, very slow decodes, answers in the wrong language, held unfinished sentences, joined pieces.
- **Workers:** auto-continues, auto-verify rounds (step 7), approvals that waited long, workers that ended blocked (no Docker, wrong SDK).
- **Crashes:** runtime fatal errors (for example the disk-full `ENOSPC` crash of Nov 23), window errors (`window.onerror`), helper exits.
- **Upgrades:** version, what changed, test results, health check, rollbacks.

The log file also gets proper rotation (one file per day) instead of one mixed file.

**Status: BUILT 2026-11-26, not installed.** `src/runtime/journal.ts` (writer `jot()` that never throws and pauses 60 s after a failed write such as ENOSPC; `readJournal(stateDir, from, to)` for part 2; repeat / "I told you" cues in English, Hinglish and Devanagari). Hooks: turn end, recall, repeat and approvals waiting > 2 min in `turns.ts`; proof in `turns.ts` and the voice agent's verify; failing commands and loops (3rd failure of the same command in a chat) in `ledger.ts`; voice events and worker events in `voiceagent/index.ts` (the whisper helper only adds `decode_ms` / `held` to events it already sends); helper exits in `voice.ts` and `tts/index.ts`; runtime crashes via `uncaughtExceptionMonitor` (crash behaviour unchanged) and the runtime dying seen from `main/runtime.ts`; window errors over RPC `journal.window_error` (`renderer/errorreport.js`). App log: `src/main/logfile.ts`, `logs/opscode.log` is today's, earlier days `opscode-YYYY-MM-DD.log`, 14 days. Tests: `scripts/test-journal.mjs` (79 checks). A bare "nahi"/"नहीं" counts as a repeat cue only in messages of 6 words or fewer.

### Part 2. The daily report: "What Opscode missed today"

Built from the journal, the ledger and the chats.

**Status: BUILT 2026-11-26, not installed.** `src/runtime/report.ts`, read only (plain file reads, never the stores, which create folders). `buildReport(stateDir, { date? })` covers a local day plus the 7 days before. For each kind and day the journal is used when it has events of that kind; otherwise the numbers are rebuilt: turns from the ledgers (a "running" turn older than 2 h = interrupted; "Stopped after N steps" = step limit), proof from the check card saved in each reply (`doneCheck` re-run, at most 10 turns / 8 s, on finished turns with no card, keeping only the checks that do not depend on today's files), failing commands and loops from the ledgers, repeats and "I told you before" with the journal's own `repeatOf` / `recallComplaint` (skipping worker briefs, hand-off packs and Chief/automation chats), and workers left with open plan steps. Voice errors and crashes come only from the journal (null = no data, not 0). Hidden review and voice-brain chats never count.

- **Quality score** 0-100 = 50 × finished share + 20 × proven share + 15 × (1 − repeats / turns) + 15 × (1 − failing commands / commands run) − 5 per crash (max 20) − 1 per voice error (max 10). null on a day with no turns; the 7-day average uses only days with turns.
- **Problems** are grouped (same error text, same command, same proof finding, same kind) and ranked by count. Each group has an id, the files seen, and 2 real examples (chat id, chat title, project, time, the exact short line).
- **Optional AI step** `aiSummary`: at most 5 items (problem, cause, fix), prompt clipped to 6,000 characters, examples marked as data. Uses the configured API provider (`makeComplete`), else a hidden one-off chat on the default engine (like the second-model review). Any failure gives `items: []` with a reason.
- **RPC:** `report.today { ai? }` and `report.day { date?: "YYYY-MM-DD", ai? }` return `{ report, markdown }` (about 7-10 KB). Types in `src/shared/protocol.ts`.
- **Journal as written by part 1:** on a day with a journal file, rebuilt events count only before its first line (the install day is half and half, never double counted). The voice agent's own turns (`voice: true`) are not counted as turns; a failed one is a voice error. Journal proof lines hold check codes; the example shown is the saved card's text. Workers left with open plan steps always come from the ledger; the journal's worker `blocked` is its own group.
- **Tests:** `scripts/test-report.mjs` (54 checks, plus a read-only run on the real data).
- **Limit:** the ledger keeps the last 20 turns and 12 commands per chat, so until the journal has a week of data the 7-day baseline is low for busy chats (the report says so in its notes).

- **Numbers first, no AI:** turns finished vs failed, times you repeated yourself, workers stopped before finishing, unproven "done" claims, voice errors, crashes, average wait. Each compared with the last 7 days.
- **Then a short AI summary:** the top 5 problems ranked by how often they happened. Each comes with the real example (chat name and the exact line), a likely cause (file and function), and a suggested fix.
- **A quality score per day,** so you can see whether upgrades actually helped.

### Part 3. The Upgrade button and its chat

- **The button:** at the bottom of the sidebar, in your design system: neutral, with an ember dot only when today's report has new problems. Shortcut ⌘U.
- **The chat:** a special chat that always works in the Opscode project folder. It opens with today's report.
- **Its tools:** read the journal, search chats and ledgers, run the proof check, read the Opscode code (the step 7 research tools), web search with Firecrawl, and REA when it needs to look inside a built app or another product you want to learn from (as was done for Caveman Code).
- **The conversation:** you talk ("fix the voice repeating", "add a marketing agent"). It proposes the change in plain words, with which tests will prove it, and waits for your OK.

**Status: BUILT 2026-11-26, not installed.**
- **Runtime** `src/runtime/upgrade.ts`. RPC `upgrade.status { fresh? }` returns the LED state (report cached 5 min). RPC `upgrade.open` makes or reuses today's chat and returns `{ chat, workspace, created, workspace_created, report_added, status }`.
- **The Opscode project.** An existing project whose folder is this repository (package name `opscode` plus `src/runtime/turns.ts`) is reused. Otherwise `OPSCODE_SOURCE_DIR` or `~/Documents/opscode` is added as a project, with no question. Anything else is refused with the reason.
- **One chat per day.** `ChatMeta.upgrade = { day }`, titled `Upgrade · YYYY-MM-DD`, in the person's default permission mode (never Full access: it becomes Auto, so Opscode is always asked). It is never auto-continued: a reply that ends with an open plan waits for the person. Its first message is the report (`reportMarkdown(r, { chatLinks: true })`). Each example chat is a link `opscode://chat/<id>`; clicking it opens the chat, and the agent reads the id from it. A second press the same day reuses the chat. If new problems came up since the last look, it first adds a "New since you last looked" message.
- **LED.** It lights when today's report has a problem group that is new or whose count went up since the person last opened the chat. The "seen" state is stored in `runtime/upgrade.json`. The renderer asks 4 s after connecting, on window focus (at most every 2 min) and every 10 min.
- **Button.** `src/renderer/upgrade.js`, styles `.sb-upgrade` in `styles.css`. It is neutral at rest. On hover it uses the notch pixel wave (a port of the gallery's `pxBurst`): pure black with white inside in light mode, the surface step in dark mode. The LED is a 7px ember square on the corner that blinks 3 times in steps, then holds. It respects reduced motion. Also ⌘U, a command palette entry, an icon on the chat's sidebar row and an "Upgrade" tag in its header.
- **Agent.** `UPGRADE_PROMPT` goes first in the chat's brain, which every engine reads (Claude Code, Codex, ACP, API agent). Voice Mode started in Upgrade sends the user's words to the existing Upgrade chat and reads its results aloud. Voice Mode and Upgrade can search saved voice transcripts, read the app log and journal, and open linked worker ledgers. The prompt tells the agent to:
  - explain each problem with the real example and read the chat first;
  - find the cause in the code;
  - propose a short plan with the exact tests;
  - **wait for the OK**;
  - then check `git status`, work on a branch `upgrade/<date>-<name>` and never stash or reset;
  - add a test per bug that fails before the fix;
  - run `npm run typecheck` and the affected scripts (not `npm test`);
  - commit on the branch and report real results.
- **Ship guard.** `shipBlocked`, run through `guardBranch` / `guarded` in Claude Code, Codex and ACP and in the API agent's `runTool`, refuses:
  - `install-app`, `package` and `package-mac/win.mjs`;
  - `npm start`, `npm run dev` and `electron .`;
  - `killall`, `pkill`, `kill $(pgrep)` and `osascript quit` aimed at Opscode or Electron;
  - opening `/Applications/Opscode.app`;
  - writes under `/Applications`.

  Limits: the guard only sees commands the engine asks Opscode about. If the person switches the chat to Full access, or has a user-level Claude Code allow rule that covers the command (for example `Bash(npm run:*)`), Claude Code runs it without asking, and the prompt is the only guard. Proven end to end for the API agent only; Claude Code, Codex and ACP share the same `guardBranch` call, checked by unit test and source check.
- **Tools only in Upgrade chats** (all `read`): `opscode_report` (any day), `opscode_journal` (filter by days, kind, chat and words), `opscode_chat` (list, search or read other chats) and `opscode_ledger`. They come on top of the code tools, `web_search` / `web_read` and the person's MCP servers (REA included when enabled).
- **Model.** Settings → General → Chats has "Upgrade chat model" (`upgrade_engine` / `upgrade_model` / `upgrade_effort`). Auto means Claude Code with its first Opus model at high effort when Claude Code is installed, else the default engine.
- **Report.** Upgrade chats are left out of the daily report, like review and voice-brain chats: they run failing tests on purpose.
- **API agent fix.** The built-in agent used to drop a chat's opening message when Opscode wrote it. That text now goes into the first user message as context, so the report reaches every engine.
- **Tests.** `scripts/test-upgrade.mjs` (106 checks, esbuild-bundled, no build). An end-to-end run against the built runtime with a mock model confirmed that:
  - the chat is made, then reused;
  - the report is its first message;
  - the rules are in the system prompt;
  - the four tools are offered and the report tool runs;
  - `npm run install-app` is refused;
  - a normal chat gets neither the rules nor the tools.
- **Not verified.** Inside the installed app (by hand), and with a real Claude Code / Codex session.

### Part 4. Safe self-change: build and test away from the running app

- **Its own copy:** all work happens on a git branch in a separate folder (a git worktree), never in the files of the app you are using. *This needs the current uncommitted work committed once as a starting point (your OK needed).*
- **Every fix comes with its test:** every bug found becomes a test (a test script or a recorded replay, like the voice clips). So the same bug can never come back unseen. This is the "fixed benchmark" idea from DGM and SICA.
- **The test gate, run in order; any failure stops the ship:**
  1. Type check.
  2. The tests for the files that changed: a map from source files to test suites, kept up to date.
  3. The real tests when voice changed (`realtest-voice-*`).
  4. A **launch test:** start the built app in a throwaway profile, check the runtime comes up, the window shows no errors, open a chat and voice mode, and take a screenshot.
  5. The new test for this bug.
- **A score before and after:** the gate prints the before and after numbers, and a change that makes any number worse is not shipped.

### Part 5. Ship: rebuild, install, restart, carry on

On your "Ship" (a button in the chat, or by voice):

1. **Build** the app from the branch into `out/`.
2. **Save the conversation:** Opscode saves a resume note (which chat, what was being done, what is next).
3. **Hand over to an updater:** a small helper program (it lives outside the app bundle) takes over.
   - It waits for Opscode to quit, keeps the current app as `Opscode-previous.app`, moves the new one in, and opens it.
4. **Health check (60 s):** the runtime is ready, no fatal error, the window loaded, and the voice helper starts.
   - **Healthy:** the Upgrade chat reopens by itself, says "Restarted on version N, health OK", and continues with the next step.
   - **Not healthy:** the updater puts back the previous app, opens it, and the chat says what failed. Your work is never lost.
5. **Merge:** the branch is merged and the change is written to a changelog, with a version number shown in Settings.

The same mechanism also resumes ordinary turns that were cut by a restart.

### Part 6. Ready for big new features

For the marketing agent, video editing and similar, every new capability is built the same way:

- It is its own module and skill.
- It writes its own journal events, so the report can measure it.
- It comes with its own tests and a launch-test step.

That is what lets the Upgrade chat add features "easily" without breaking old ones.

## Order (each part is usable on its own)

| Order | Part | Size | You get |
|---|---|---|---|
| 1 | Journal + log rotation | medium | Real data on what goes wrong. Starts collecting from day one. |
| 2 | Daily report | medium | "What Opscode missed today", ranked, with examples. |
| 3 | Upgrade button + chat (talk and plan, no shipping yet) | medium | Talk about problems, get exact fix proposals. |
| 4 | Safe self-change (worktree, test map, launch test, test per bug) | large | Fixes built and proven without touching the running app. |
| 5 | Ship: updater, health check, rollback, resume | large | Press Ship, it rebuilds, restarts and carries on. |
| 6 | Feature pattern | small, ongoing | New agents added the same safe way. |

Parts 1 and 2 can be built in parallel (different files). Part 3 needs 2. Parts 4 and 5 can be built in parallel once 3 exists.

## Open decisions for you

1. **Baseline commit:** self-change needs git. Today there are many uncommitted changes (voice steps 1-7). OK to commit them once as the starting point?
2. **Ship confirmation:** always press Ship yourself (recommended), or let small fixes that pass every test ship by themselves?
3. **Which model runs the Upgrade chat:** the default worker model, or a fixed strong one (for example Claude Opus) because it edits Opscode itself?
4. **Report time:** report ready when you open the Upgrade chat (recommended), or also a notch notice once a day?
