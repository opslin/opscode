# Self-improve v2: the learning loop, the right model for each job, and a live Upgrade chat

Status: plan written 2026-11-27. **Step 1 of section 6 BUILT 2026-11-27, not installed** (see below); the rest is not built.

### Step 1 as built

- **Saver never picks Opus** (`router.ts` `chooseModel`): a plan or fix that asks for it runs on Sonnet, with a note on the chip. Saver also does not stay on Opus for a short follow-up. This takes decision 2 for Saver as "yes"; the short Opus "advisor" call is not built, so Saver uses no Opus at all.
- **Balanced counts Opus chats per day** (4), seeded from today's journal after a restart.
- **A fix never starts on Opus because the last model was Opus.**
- **A planning turn ends at the first build action** (a code edit, or a high-risk command) once a sized plan is saved and auto-continue is on; the steps then run one by one. In Auto edits and Full access, Claude Code or Codex may already have applied that first edit.
- **False failures do not count** (`ledger.ts` `countsAsFailure`): tool-blocked commands, commands that only look (`grep`, `ls`, `du`…), and `ls x && …` where the look said no. Tests, builds, deploys and scripts still count.
- **Cost per turn:** the journal's turn line now has `fresh`, `cache_read`, `cache_write` (Claude Code), `role` and `tier`. `tokens_in` is unchanged.
- **Worker hand-off:** see [caching-plan.md](caching-plan.md) Step 2b.
- **Not built from Part A:** % of the weekly window per turn, cost by role in the daily report, recording approvals.
- **Known limits:** `flutter build` and Gradle are not high-risk commands, so a planning turn that builds without editing is only held back by the prompt note. A plan saved without sizes (Claude Code's own to-do list) never ends the turn. The daily report still counts probe failures: only the "still failing" list (proof card, router, hand-off) is filtered. Each model switch now adds a questions turn, and each escalation a fresh Claude Code session; whether this saves more than it costs is not measured yet.
- **Tests (2026-11-27):** typecheck and build pass; 27 related suites pass; `test-upgrade` has 3 failures ("the LED's report is cached" and two more) that happen the same without this change.

This plan **revises** Parts 6, 7 and 8 of [quality-audit-2026-11-27.md](quality-audit-2026-11-27.md) and adds what is new. It does not replace Parts 1b, 4, 5 and 9 there, or Parts 1-3 of [self-improve-plan.md](self-improve-plan.md) (built).

Sources: your Dealker session of 27 Nov (15 worker chats, 6 saved voice records, 534 journal events), the code, and outside research.

---

## 1. What went wrong today (27 Nov, Dealker), with numbers

### 1.1 Tokens by model today

| Model | Turns | Input tokens | Time |
|---|---|---|---|
| Claude Opus 5.5 | 5 | **28.3 M** | 85 min |
| Claude Sonnet 5.5 | 49 | 32.8 M | 109 min |
| Codex gpt-6.2-sol | 7 | 15.9 M | 28 min |
| Claude Haiku 5.5 (voice brain) | 113 | 4.3 M | 13 min |

You were on **Auto · Saver + Codex** ("Sonnet for almost everything"). Opus still took a third of all tokens in 5 turns.

Caution: the journal's `tokens_in` mixes fresh tokens with cached re-reads, which cost far less. So these numbers show *where* tokens went, not the real bill. Part A fixes that measurement.

### 1.2 Why Saver mode ran Opus (root cause found)

Three bugs stack up in `src/runtime/router.ts` and `src/runtime/turns.ts`:

1. **Every plan goes to Opus, whatever the level.** `decide()` returns `tier: "opus"` for any message with the word "plan", 3 or more asks, or a long hard request.
   - Saver's own rules (`chief/modes.ts`) say plans go to Sonnet and Opus at most once a day.
   - That daily cap never works in normal chats: `routeAuto` (`turns.ts:1083`) calls `chooseModel` without `opusToday`, so the count is always 0. Today two chats got Opus: `00521316` at 04:50 and `f45a1d72` at 09:06.
2. **The plan turn did not stop after the plan.** In chat `f45a1d72` ("first problem that product listing time…"), the Opus "plan" turn built the plan's steps too: backend, both apps, deploy, APKs. It ran **72 minutes and 23.8 M tokens**, all on Opus. The plan note only asks the model to save the plan; nothing makes it stop and hand over to the builder.
3. **Once on Opus, it stays on Opus.**
   - A "fix" goes one tier above the last model, and one above Opus is Opus.
   - Short follow-ups keep the last model.
   - The "fix" was false: the failing commands were an `ls` of a Gradle cache folder that had already been deleted (exit 1 is expected), and a `sleep 240` the tool had blocked. Opscode counted both as "a command still fails", so both automatic checks and 3 more Opus turns went to nothing.

### 1.3 Other problems in the session

| # | What happened (real example) | Cause |
|---|---|---|
| a | You said in voice: "any server related, database, deploy… properly you approve, autopilot mode ok, don't ask any time". The voice agent then asked **4 more times** for live-server commands (backup, docker compose, restart). | The hard floor (deploy, live server) beats your words. There is no way to give a grant for one task. Needs your decision (section 5). |
| b | "The lint check is approved, but the approval didn't register on the worker's side. Twice I got back 'no worker is waiting'." | **A real bug**, not covered by the audit: the approval relay from voice to worker lost the pending request. |
| c | "You start that worker, but you not understand what I say". You repeated yourself 15 times today (journal `repeat`). | The voice brain is Haiku and starts work before reading the request back to you (audit Part 7). |
| d | "Sensitive thing, backend inside changes, so I need you Sonnet use, not Terra". Also "I not need sonnet, I need lower model, Terra codex medium and high". | You state a model policy in words. It is never saved, so next session it is forgotten. |
| e | 24 automatic checks, 6 workers ended blocked. Many reruns repeated a command that could not pass (deleted folder, blocked sleep, `grep` with no match = exit 1). | The proof check cannot tell an expected or blocked failure from a real one. |
| f | **`skill_find` (skills.sh) was called 0 times in any chat, ever.** | It is offered to every engine and the search works (tested today, it returns Flutter skills). Nothing ever prompts it: the voice brief never asks for it and no rule triggers it. |
| g | 8 "crash" events today with no detail. | Journal bug (code-0 exits, audit Part 1b). |

---

## 2. Research: what the best systems do

| System | Idea | What we take |
|---|---|---|
| **ACE**, Agentic Context Engineering (Stanford + SambaNova, Oct 2025) | The agent keeps a "playbook" of small rules. A *reflector* writes lessons from each success and failure. A *curator* merges them as small edits, never a full rewrite (full rewrites lose detail: "context collapse"). About +10% on agent benchmarks, with no fine-tuning. | Our lesson loop (Part B): small scoped items with counts, merged automatically, retrieved only when relevant. |
| **Aider architect / editor** | A strong model plans the change and a cheap model writes the edits. This set the state of the art in 2024, and costs 30-50% less than the strong model alone. | Chief and worker (Part C): Claude plans and reviews, Codex or Sonnet writes code. |
| **Anthropic advisor pattern** (this session runs on it) | A cheaper executor does the work. A stronger model is asked only at decision points: before starting, when stuck, before "done". | The Opus "advisor" call (Part C) replaces whole Opus turns. |
| **RouteLLM / FrugalGPT** (LMSYS, Stanford) | Route each request to the cheapest model likely to succeed, and escalate only on a *real* failure signal. | Escalate only on real failures (Part C), never on false ones. |
| **Darwin Gödel Machine, SICA** | Keep a self-change only if it passes a fixed test set, and archive every version. | Already planned in Parts 4 and 5 of the self-improve plan. |
| **Voyager** (skill library) | Skills found to work are saved and reused. | skills.sh plus our own learned skills (Part E). |
| **Codex prefix rules** | An approval saves a narrow `allow` / `ask` / `forbid` rule, with test examples. | Permission memory (Part D), as in audit Part 6. |

---

## 3. Where Rust fits (honest answer)

Tokens are spent by the model reading context. The language our runtime is written in does not change that, so a full "Rust AGI agent" rewrite would **not** lower token use. It would also cost weeks and break working code.

Rust does help in one place, already planned in [context-architecture.md](context-architecture.md): **`opscode-ctx` / agentgrep**, one fast binary that does search, outline and trace in a single call. It replaces the first burst of `rg` / `ls` / `cat` calls, the biggest token cost we measured (about 258k tokens of file reads in your chats).

So the plan is: Rust for that helper (Part F), and TypeScript for the loop, the router and the rules.

---

## 4. The plan

Every part has tests that must pass before it counts as done. Order is in section 6.

### Part A. Measure cost properly (small, first)

- Split `tokens_in` into **fresh input / cache read / cache write** per turn (Claude Code and Codex both report these).
- Add a cost unit you actually run out of: **% of the Claude weekly window** and **% of the Codex window** used per turn, from the limits Opscode already reads.
- Daily report: tokens and window % **by role** (plan, build, fix, review, voice), so "Opus spent 28 M on building" shows up by itself.
- The proof check learns **expected and blocked failures**, so they stop counting as "still failing":
  - `grep` / `rg` exit 1 with no output;
  - `ls` / `test -e` of a path the turn itself deleted;
  - a command the tool blocked (`<tool_use_error>Blocked`);
  - a command superseded by a later passing one.
- Record every approval: tool, prefix, project, who decided, seconds waited. This is audit Part 1b, kept here because Part D needs it.
- **Test:** replay chat `f45a1d72`. Its 3 false failures must give "proven"; the old numbers must reappear exactly from the replay.

### Part B. The lesson loop: Opscode learns by itself, across all projects

This replaces the "68 drafts wait for a review" design, which failed because nobody reviews.

1. **Signals (no AI, free):** from the journal: you repeated yourself, "I told you before", a blocked worker, an environment failure (Docker off, Flutter not found, disk full), an approval you gave, a model you asked for, a false failure, and a fix that needed two rounds.
2. **Reflect (cheap model, once a day, plus on demand from the Upgrade chat):** each group of signals becomes **one short lesson** (at most 2 lines), with:
   - scope: this project or all projects;
   - kind: environment fact, how you like it, avoid this, permission, or model choice;
   - one real example (chat link);
   - counts: seen, used, helped.
3. **Curate (code, not AI):** merge a lesson into an existing one when it is the same, never rewrite the whole list (the ACE rule). A lesson is applied **at once**: no review gate.
   - Lessons not used in 30 days fade out.
   - A lesson that was used and the turn still failed loses weight.
4. **Use:** each turn gets only the lessons that match its project and words, **capped at 600 tokens**, and placed in the cached part of the prompt so repeats are cheap.
   - Workers get the project facts card (audit Part 8), built from the same lessons.
5. **You stay in control:** the Upgrade chat lists new lessons each day ("learned 4 things"), and you delete a wrong one in one tap. The 68 old drafts are imported once as lessons, titled automatically.
6. **Across projects:** a lesson starts in one project. If the same lesson appears in a second project, it becomes "all projects". For example: "ask before starting work when the request has 3+ asks", "grep exit 1 is not a failure".

- **Tests:**
  - replay today's journal: it must produce the lessons "release = debug key is fine (dealker)", "Flutter in fvm", "don't count deleted-path ls as failure", "Sonnet for sensitive backend";
  - the token cap holds;
  - a deleted lesson never comes back;
  - a lesson from project A does not appear in project B until it has been seen in both.

### Part C. Model choice: Claude thinks, cheaper models type

**First, fix the three routing bugs in 1.2:**
- pass the real Opus-today count;
- Saver and Balanced plans go to **Sonnet**, not Opus;
- a "plan" turn **stops after saving the plan**, and the steps go to the builder;
- a fix never starts on Opus because the last model was Opus;
- false failures never trigger a fix.

**Then the chief-and-worker split** (your ask, and the Aider / advisor research):

| Job | Model (Saver) | Model (Balanced) | Why |
|---|---|---|---|
| Understand your request and say it back | Sonnet | Sonnet | Wrong understanding is the most expensive mistake today (15 repeats). |
| Plan, with each step's "done when" and its risks | Sonnet | Opus (big, hard to undo) | Quality matters most here, and it is short. |
| Write code for a normal step | **Codex** (low/medium) | Codex or Sonnet | Typing code is token-heavy and cheaper models do it well with a clear brief. |
| Sensitive step (backend money logic, migrations, auth, deploy) | Sonnet | Sonnet | Your rule from today. Learned as a lesson, editable. |
| Chores: search, read a log, run a check | Haiku / Codex luna | same | Cheap. |
| Review the diff before "done" | the **other family** from the writer | same | Already built (R4). |
| Stuck: second failed fix in a row | **Advisor call**: Opus reads the transcript and answers in a few hundred words, the worker continues | same | One short Opus answer instead of a 72-minute Opus turn. |

- **The brief is the guidance.** The chief's brief to the worker always holds:
  - what to do;
  - what *not* to do;
  - the mistakes made before in this project (from Part B);
  - the exact checks that prove it done.

  This is how a cheap model gives good output.
- **Your model words become rules:** "sensitive backend: Sonnet", "use Terra/Codex for normal work". They are saved as lessons and shown on the model chip ("Sonnet: your rule for backend").
- **The chip tells the truth:** when Auto picks a dearer model than the level promises, the chip says why, and one click says "not for this".
- **Tests:**
  - router unit tests for every case in 1.2 (Saver never gives Opus to a plan; a fix after Opus is not Opus; a false failure is not a fix);
  - replay `f45a1d72`'s messages: Opus turns = 0 in Saver;
  - a budget test: a recorded 8-ask request in Saver must stay under a set % of the weekly window.

### Part D. Permissions that stick (revises audit Part 6)

Everything in audit Part 6 stays: saved prefix rules, exact rule shown equals rule saved, a hard floor, cleanup. New from today:
- **Fix the relay bug** (1.3 b): a voice approval must reach the worker's pending request. Test: replay of the "no worker is waiting" case.
- **Task grant** (needs your decision, section 5): when you say "deploy ok, don't ask" for a task, Opscode states exactly what it covers. For example: "For this task, until 18:00: live-server commands and deploy to `api.dealker…` are allowed. Database deletes and dropping tables still ask." It then stops asking for that class.
- Grants and rules are shared by voice, Claude Code, Codex and the API agent, and survive a restart.

### Part E. Skills that actually get used (skills.sh)

- **Trigger:** before a worker starts a specialised task (a framework, a file format, a tool such as Flutter, Gradle, Razorpay or UPI), the chief does **one** skills.sh search (free, about 1 s) and names the best match in the brief.
- **Ask once per skill, not per task.** Installed skills stay for the project, and the "removed after the task" rule becomes "removed after 30 days unused".
- **Measure:** journal event `skill_used` plus whether the turn passed its check, so the report shows which skills help.
- **Tests:** a Flutter brief must name a skill; a repo whose skill lives in another folder layout still previews; and a regression check that `skill_find` is offered to Claude Code, Codex and the API agent.

### Part F. Fewer tokens per turn

- **`opscode-ctx` in Rust** (from context-architecture): one `code_search` call instead of many `rg` / `cat` calls.
- **Long turns get a budget:** a turn that passes N tokens (set per level) stops, writes a hand-off, and continues fresh. This already exists as "fresh session"; Part F applies it to plan and fix turns too.
- **No reruns of the same failing command:** an environment failure stops after one try with the exact blocker (audit Part 7).
- **Test:** the before and after token numbers on the same replayed tasks, from Part A.

### Part G. The live Upgrade conversation (your first ask)

The Upgrade chat exists (part 3). What you asked for is to **talk** with it, live:
- **Voice Mode inside Upgrade** sends your words to that day's Upgrade chat (built). New: the Upgrade agent can start a **worker in the Opscode worktree** (Part 4), report its progress by voice, and ask "Ship?".
- **It opens with what it learned:** "Today: Saver used Opus for 28 M tokens because of a plan bug; I learned 4 lessons; 2 permission rules are new. Want me to fix the router?"
- **Self-fix flow:** you say yes, a worker fixes it on a branch with a test, the gate passes, you say Ship. Part 5 (updater, health check, rollback, resume) carries the conversation over the restart. **Ship stays your yes** until Part 5 is proven.

---

### Part H. Caching

See [caching-plan.md](caching-plan.md). The cache already hits about 97% inside a chat. The cost is cache re-reads of big contexts, model switches, and a system prompt that changes per message. **Part B's lessons must go into the message as a `<system-reminder>`, never into the system prompt.**

## 5. Decisions for you

1. **Task grants:** when you say "deploy ok, don't ask" for a task, may Opscode allow live-server and deploy commands for **that task, for a few hours**, while database deletes and dropped tables still ask? (Recommended: yes.)
2. **Saver plans:** in Saver, plans on Sonnet always, with Opus only through a short "advisor" call when stuck? (Recommended: yes.) Or keep one Opus plan a day?
3. **Lessons without review:** apply learned lessons at once and let you delete them, instead of waiting for your review? (Recommended: yes. Waiting is why 68 drafts did nothing.)
4. **Rust:** only the `opscode-ctx` search helper now, not a full Rust agent? (Recommended: yes, for the reason in section 3.)

## 6. Order

| Order | Part | Size | You get |
|---|---|---|---|
| 1 | **C-fix** (the three router bugs) + **A** (cost by role, false failures) + **worker hand-off with a librarian** ([caching plan](caching-plan.md) Step 2b) | medium | Saver stops using Opus. True cost numbers. A model switch becomes a short brief plus questions between workers. |
| 2 | Audit **1b**, then **4** and **5** (safe self-change, ship and resume) | large | Opscode can fix itself without killing running work. |
| 3 | **B** (lesson loop) + **D** (permissions) | medium | Learns from you and stops re-asking. |
| 4 | **C-split** (chief / worker / advisor) + **E** (skills) | medium | Lower tokens with Claude-level output. |
| 5 | **F** (Rust `opscode-ctx`, turn budgets) + **G** (live Upgrade with ship) | large | Fewer tokens per turn, and you fix Opscode by talking to it. |

Step 1 can start in this session; it touches `router.ts`, `turns.ts`, `handoff.ts`, `history.ts`, `doneCheck.ts` and the journal, plus tests. As before, nothing is installed and Opscode is not restarted without your yes.
