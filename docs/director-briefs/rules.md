## Rules for every job (from the director)

You are the builder. A reviewer checks your diff, runs the tests and sends work back if it is not right.

- Repo: /Users/sayan/Documents/opscode (Electron + TypeScript desktop agent app called Opscode). Branch `self-improve-v2`. Stay on it.
- Do NOT: commit, switch branches, stash, reset, run `npm run install-app`, `npm run package`, start/kill/restart the Opscode app, install npm packages, or write anything under `~/Library/Application Support/Opscode` (reading it is fine). No network calls to model APIs.
- Read before writing: `docs/self-improve-v2-plan.md`, `docs/quality-audit-2026-11-27.md`, `docs/caching-plan.md` describe the design. Match the existing code style (small focused modules, comments that say why, no new dependencies).
- Tests: add a script `scripts/test-<name>.mjs` in the style of `scripts/test-handoff-talk.mjs` (bundle the sources with esbuild into a temp folder, `reporter()` from `scripts/lib/harness.mjs`, fake engines, never a real model). Every bug fixed or feature added gets checks.
- Before you finish run: `npm run typecheck`, your new test script(s), and the existing tests that cover files you touched (find them with `grep -l <module> scripts/test-*.mjs`). Tests that bundle with esbuild need no build; `test-phase*` scripts need `npm run build` first. For test-phase8 set `OPSCODE_FAKE_FREE_BYTES_FILE` to a file containing `999999999999` (the disk is small). Known, not yours: `scripts/test-upgrade.mjs` has 3 failures ("the LED's report is cached", "fresh asks at once build once", "invalidate builds again") unless your job says to fix them.
- User-facing text in the app: plain, short English (the user is not a native speaker).
- Finish with a short report: files changed, what each change does, tests added and their pass counts, typecheck result, anything you could not do or are unsure about. Do not claim something works unless a test showed it.
