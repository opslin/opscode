# Quality audit, 2026-11-27: what is going wrong, why, and the plan

Read-only analysis of your real Opscode data on this Mac: 66 chats (756 messages, 3,000+ tool calls), the task ledgers, 69 memory notes, the settings, the app log, and the new journal (804 events from 26 and 27 Nov). Plus outside research. Nothing was changed.

**Honesty first.** Some of your complaints cannot be measured yet, because Opscode never wrote the data down: approvals asked, why a voice clip was ignored, and what the screen felt like. Those are marked "not measured". Fixing that comes first (Part 1b), so the next audit has real numbers.

## 1. What the data shows

| # | Your complaint | Evidence (real numbers) | Verdict |
|---|---|---|---|
| 1 | "I say approve once, next time it asks again" | You said some version of "next time approve yourself / permission granted" **10+ times** on 26-27 Nov (repeats at 14:42-14:44 UTC, 16:04-16:09, 03:52-03:56). Self-approval is stored **only for the current voice session** (`Sess.trusted = false` at every start). "Remember" is kept per turn only (`running.remembered`). Nothing is saved. | **Confirmed bug / missing feature** |
| 2 | "Too many permissions, I already granted lots" | Not measured: approvals are never recorded, only waits over 2 min (3 of them: 180 s, 619 s, 845 s). 12 tool calls died with "Tool permission request failed: AbortError: Stream closed" in 4 chats (a Claude Code permission prompt that broke). | **Partly measured** |
| 3 | "Opscode learns nothing from me" | 69 memory notes, **68 are auto-learned drafts nobody reviewed, all with empty titles**, so none is applied. The journal shows 33 "had to say it again" events. | **Confirmed: learning exists, applying does not** |
| 4 | "Takes so much time" | 249 turns: median 6.6 s, but **11 turns over 5 minutes** (up to 22.7 min), 25 interrupted. Workers lose time on the same environment problems: Docker not running (3x), `flutter: command not found`, Dart SDK too old for `video_player` (3x), **36 "disk almost full" warnings**, no emulator, image generation paused (accounts out of usage). | **Confirmed. Mostly environment facts nobody remembered** |
| 5 | "It does not understand me / wording problem" | Real transcripts: "release a paper" and "release a pica" (= release APK), "S-E-L-L-P-H-O-N" (sell phone), "views को सर्वाइड रॉल्डो", "wue" for "we". You repeated yourself 33 times. The agent started a worker before understanding ("You start that worker, but you not understand what I say", 03:53). The voice agent's speech hint holds only the word "Opscode". | **Confirmed** |
| 6 | "Voice agent cannot research (token limit)" | The voice agent runs on **`claude-haiku-5-5`** (`voice_brain_model`). It can only `peek` at a file. Step 7 added research tools yesterday, but a small model still skips them. | **Confirmed: wrong default model** |
| 7 | "It said no release key, but I have the debug key" | The workers did find it: both dealker apps sign release builds with the debug key, and they said so. The real loss: each worker rediscovers this and then fights Flutter and Gradle for many steps. The fact "release = debug key is fine here, Flutter 3.50.1 in fvm" is written nowhere that workers read. | **Cause: no project facts** |
| 8 | "Worker stopped, not done, not tested" | `auto_verify` ran 30 times, `blocked` 12. But it retries the same failing command blindly (twice, same error) even when the cause is the environment (no Docker, no emulator). 53 of 127 proof checks failed; 17 "done while a command still failed" in one day. | **Works, but wastes rounds** |
| 9 | "UI refresh a lot / UI psychology not good" | Not measured. One thing I know and caused: **my installs closed and reopened Opscode about six times** on 26-27 Nov. Each restart ends any running turn and voice session, and nothing resumes. Others: "auto-continue failed: a turn is already running" appears 8 times in the log; the journal wrongly counts "voice helper exited (code 0)" (a normal idle shutdown) as a crash 6 times. | **Partly confirmed** |
| 10 | "He ignores my voice" (new, from my step 2) | **211 "ignored voice" events** (114 under 1 s, 18 over 5 s), a burst of about 35 in 3.5 minutes at 14:46 UTC while you were talking. The journal did not record the score, so I cannot tell your voice from the TV. Your voiceprint is weak: it was made from 15 s, with a lowest self-match of 0.497, and one taught "other" voice (the rule: closer to it than to you by 0.05 means reject). | **Not proven, suspicious** |

## 2. Root causes

1. **Preferences are never stored.** Approvals, trust, model choice and "don't say okay" live in memory for one session or one turn.
2. **Learning is not applied.** Drafts are created but wait for a review that never happens.
3. **No project facts layer.** Each worker starts cold, so Docker, Flutter paths, signing, disk and servers are rediscovered every time.
4. **Weak model in the front seat.** Haiku decides what to research and how to brief.
5. **Speech has no personal vocabulary.** Technical words are misheard, and nothing corrects them or learns from your repeats.
6. **Self-measurement gaps.** Approvals, ignore scores and UI timing are not recorded. The restart path destroys running work.

## 3. What others do (research)

- **Codex rules:** approving a command can write a **prefix rule** (`allow`, `prompt` or `forbidden`) with inline tests (`match` / `not_match`). Known pitfall (an open Codex issue): the saved prefix must be exactly the one shown to the person, never a different one.
- **Claude Code:** "always allow" is scoped, auto mode uses a classifier, and many users still complain about approval fatigue. Lesson: learn narrow rules, show them, let the person delete them.
- **Whisper vocabulary:** the `initial_prompt` has a hard **224 token** limit; keep it **under about 150 words** and only for words that are *repeatedly* misheard. A long glossary makes it worse. An LLM correction pass can fix badly heard words using sentence context, but may over-correct, so it must only swap near-sounding words.
- **Self-improving agents (earlier research):** keep a change only if it passes a fixed test set; archive versions; health check and rollback.

## 4. The plan

New order. Each part has acceptance tests, so "done" means proven.

### Part 1b: fix the measuring (small, first, 1 session)
- Record **every approval** (tool, command prefix, project, risk, decision, seconds waited, who: you / voice / auto).
- Record the **score, threshold and closest taught voice** on every ignored voice clip, and a "false reject" guess when you speak again within 10 s of an ignore.
- Do not count "voice helper exited (code 0)" as a crash.
- Fix "auto-continue failed: a turn is already running" (wait for the turn to end, then continue once).
- Record screen timing: time to first feedback per turn, how long the longest "thinking" lasted, and refreshes.
- Review the 68 draft notes: give them titles and show them in the Upgrade chat to keep or delete in one pass.
- **Test:** replay fixtures of these cases; the report shows the new numbers.

### Part 4: Safe self-change (as in the self-improve plan, plus lessons)
- Git worktree, file-to-test map, test per bug, launch test in a throwaway profile, before/after numbers.
- **New:** a "can it go back" check, and tests that reproduce *today's* problems: auto-continue collision, Stream closed, ignored-voice false rejects.

### Part 5: Ship, restart, resume (as planned, plus lessons)
- Updater outside the app, `Opscode-previous.app`, 60 s health check, rollback.
- **New (the "refresh" fix):** before restarting, list what is running ("2 workers, 1 voice session") and ask **wait / continue**; save a resume note for every running turn and the voice session; after restart, running chats show "continuing" and resume automatically (the same mechanism fixes the interrupted turns after any crash).

### Part 6: Permission taste (your biggest ask)
- A file `runtime/permissions.json` of rules like Codex prefix rules: pattern, decision (`allow` / `ask` / `forbid`), scope (this project or all), where it came from ("you said yes on 27 Nov"), match and not-match examples, last used, use count.
- **Learn:** when you say "next time approve yourself" or press "Always for this project", Opscode saves **exactly the rule it showed you**. After 2 identical approvals it offers once ("Always allow `flutter test` in dealker?").
- **Hard floor, never learned:** deleting outside the project, `rm -rf`, production database writes and migrations, push and deploy to production, secrets and keys, spending money, ssh writes to the production server. These always ask, or need an exact one-time yes.
- **Self-approval becomes a saved project setting,** not a per-session toggle. Voice, workers, Codex and Claude Code all read the same rules.
- **Cleanup:** the Upgrade chat lists rules you never used or that are too broad, and you delete them in one pass. Also fix the "Stream closed" permission failure.
- **Tests:** 40 or more commands (safe, risky, tricky prefixes like `git push` vs `git pushx`), plus "saved rule equals shown rule".

### Part 7: Research first, and the right model
- **Voice agent default model:** Sonnet or better, never Haiku, as the default. Researching and briefing is the decision-making part.
- **Scout:** for any non-trivial request the voice agent first sends a **read-only scout** (Sonnet). The scout reads the code and history, runs the checks (is Docker up, is Flutter here, how much disk), and returns a short digest. The brief is then written from the digest. This removes the "token limit" excuse, because the scout does the reading.
- **Understand first:** for sensitive or unclear work the agent says back what it understood in one sentence and waits for "yes" before starting. Turn off per project when you say "don't ask".
- **Model policy from your words,** saved as taste: for example "sensitive backend work: Sonnet or Opus, not the cheaper Codex model"; "research: Sonnet"; "mechanical edits: cheap model". Shown in the Upgrade chat, editable.
- **Stop blind retries:** when a failure is environmental (Docker off, no emulator, disk full, wrong SDK), stop after one try and report the exact blocker and the fix, instead of two identical rounds.

### Part 8: Words and project facts (voice and context)
- **Personal vocabulary:** a short list (under 150 words) built from your project names, folders and features, passed to Whisper's `initial_prompt`; plus a learned list from your own corrections ("release a paper" to "release APK"), added only after it was corrected twice.
- **Careful LLM clean-up:** the agent gets the list and may only swap a word for a listed term when it sounds alike and fits the sentence.
- **Project facts card** (built from worker chats and the scout, kept fresh): how to build, signing (debug key is fine for this project), Flutter path and version, servers, Docker state, disk, "never touch" notes. Every worker starts with it, so "no release key / Flutter not found" stops happening.
- **Voice filter self-calibration:** if you speak again within 10 s of an ignore, show a quick "that was me" action, relax the threshold, and log it. Remake your voiceprint from at least 30 s of speech, and report weak ones in the Upgrade chat.

### Part 9: Screen feel and waiting (needs your input)
- Measure first (from Part 1b): time to first feedback, longest wait, refresh count.
- Show the state in plain words with a clock: "Researching 0:40", "Waiting for your OK 2:10", "Stuck: no output for 3 min". One approval inbox. A notch or voice nudge when an approval waits over 60 s.
- Then a usability pass with screenshots (design skill) of the screens you find worst. **Tell me which 3 screens feel worst, and I will review those first.**

### Order
1. Part 1b (alone, small).
2. Parts 4 and 5 together, in two sessions, after 1b.
3. Parts 6, 7 and 8 in parallel after 4/5 can ship them safely.
4. Part 9 after the new numbers exist.

## 5. What to prevent from parts 1-3 (so you do not face them again)

| Problem seen | Prevention |
|---|---|
| Install closed Opscode while work was running | Part 5: ask wait/continue, save and resume. Until then I will ask you before every install. |
| Journal calls a normal voice-helper exit a crash | Part 1b |
| Approvals and ignore scores invisible | Part 1b |
| Auto-continue collision (8x in the log) | Part 1b |
| 68 draft notes never applied | Part 1b (review once) and Part 6 |
| Report said "17 done while failing": mostly heredoc test commands | Part 1b: group by project and command, link the failing line |

## 6. Start prompt for a new session (Parts 1b, then 4 and 5)

Paste this as the first message of a fresh session in `/Users/sayan/Documents/opscode` (branch `opscode-v2`):

> Read `docs/quality-audit-2026-11-27.md` and `docs/self-improve-plan.md`. Do Part 1b first (record approvals, ignore scores, screen timing; fix the code-0 crash miscount and the auto-continue collision; title the 68 draft memory notes). Commit it with tests. Then do Part 4 (worktree, test map, test per bug, launch test) and Part 5 (updater, health check, rollback, resume of running turns and voice, wait/continue question before restart) as two parallel sessions. Follow `/Users/sayan/Documents/opscode-design/SKILL.md` for any UI. Never run `npm run install-app` or restart Opscode yourself; Part 5 is what will do that safely. Every bug fixed gets a test. Report with numbers.

## 7. Decisions for you

1. Is the order right (1b, then 4 and 5, then 6-8, then 9)?
2. Voice agent default model: Sonnet (recommended) or Opus?
3. "Understand first" before starting sensitive work: on by default (recommended) or off?
4. Which 3 screens feel worst, for Part 9?
