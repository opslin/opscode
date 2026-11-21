# Normal mode: the right model for each step, unhappy paths tested, a second-model review

Written 2026-11-20. The person said "Write the plan". Nothing here is built yet. Each slice needs the person's "Start slice X".

## What the person wants (their words, short)

- Build features in their own projects (first: project_opslin) in **Normal mode**.
- The engine must understand the architecture, write high-quality code and never break existing code.
- A plan when the task needs one. Then the build.
- **Multi-model routing:** the plan on Opus, and each step on the model its difficulty needs (Opus, Codex, Sonnet, Haiku). There must be no context break and no "it forgot what comes next".
- Quality must never drop. Bad input, errors and wrong user actions must be handled and tested, not only the happy path.
- Spend tokens where they help the outcome, not on extra code nobody needs.
- Missing skills come from skills.sh when needed (already built, never tested for real).

## What already exists (reuse, do not rebuild)

| Piece | Where | What it gives us |
|---|---|---|
| Model tiers per mode (fast / base / frontier / opus / review), Claude and Codex ids | `chief/modes.ts` | The table of which model fits which kind of work. GODMODE, WARLORD and SHINOBI become the three cost levels of Auto. |
| Opus limits and the daily Opus count | `modes.ts pickFor`, `chief/route.ts` | Opus falls back to Sonnet when the weekly Opus window is nearly full. |
| Engine switch in the middle of a chat, with context carried over | `autoswitch.ts`, `handoff.ts`, ledger | Claude ↔ Codex inside one chat already works (today only when a limit is hit). |
| Fresh session with zero loss | `turns.ts`, `history.ts`, `handoff.ts` | All user messages word for word, the handover note, and `history_search`. |
| Live plan checklist | Slice C | The plan's steps and their status are known to Opscode. |
| Done check | Slice E (`doneCheck.ts`) | Local checks before "done". |
| Project brain, memory, taste | `brain.ts`, `memory.ts` | The same project knowledge for every engine. |
| Code tools | `codeTools.ts` | Cheap reading. |

So the new work is mainly **deciding** (which model, when), plus two checks. The moving of context between models is already there.

## The honest cost of switching models (it decides the design)

- Each model has its own prompt cache. When a chat changes model, the whole chat history is read again at the full price once. On a 60k-token chat that is about 60k uncached tokens.
- So switching after **every** message wastes tokens. Switching is only cheap at natural breaks:
  1. **Plan done → build starts.** This is one switch.
  2. **At the fresh-session reset.** The new session starts from the small pack (≤16k), so the new model pays almost nothing extra.
  3. **For the review.** The reviewer gets only the plan, the diff and the checks, never the whole chat.
- **Rule:** at most one model switch per message. No switch back and forth for small things. When the chat is big (over 40k) and a switch is needed, it goes through the fresh-session pack instead of re-reading the whole chat.

## Slice R1: Auto model in Normal mode (the router)

**What the person sees**
- In the chat's model picker, a new first choice: **Auto**, with a level (Max / Balanced / Saver), which are GODMODE / WARLORD / SHINOBI's tier tables.
- A small chip on each reply: "Opus · plan", "Sonnet · build", "Haiku · chore", "Codex · build". A click shows why ("3 asks, touches payments → hard").
- Picking a model by hand turns Auto off for that chat. The person always wins.

**How it decides (local, no model call, 0 tokens)**
- For each message, a score from things Opscode already knows:
  - the asks in the message (`asks.ts`) and how many there are;
  - hard words: payment, auth, security, migration, database schema, concurrency, architecture, refactor, "the whole app";
  - easy words: rename, typo, text, colour, run the tests, explain, what is;
  - the state: is there an open plan? Is this a build step of it? Are there open errors? Was the last done check red?
  - a follow-up such as "it still fails": one tier up from the last model.
- The result is a **role** and a **tier**:
  - `plan` (new big task, ≥3 asks, or hard words) → opus tier
  - `build` hard step → frontier tier
  - `build` normal step → base tier (Sonnet, or Codex when the person prefers Codex for code)
  - `chore` (rename, text, run, explain) → fast tier (Haiku)
  - `fix` after a failure → one tier above the model that failed
- Engine choice: Claude Code by default. A build step goes to Codex when the person turns on "Codex for building", or when Claude is near its limit (the existing route bands).
- **Safety:** if the score is unsure, it picks the higher tier. Quality first.

**Without a context break**
- The same engine changing model (Opus → Sonnet in Claude Code; luna → sol in Codex) keeps the same session: Claude `--resume` with `--model`, Codex `thread/resume` with `model`. Nothing is lost; only the cache is paid again.
- A change of engine (Claude ↔ Codex) uses the existing hand-off pack plus `history_search`, the same as the limit switch that already works.
- The plan, the open steps and the decisions sit in the ledger, which every model gets. That is how the build model knows "what comes next".

**Tests (fake engines):** the scores for typical messages; the role of plan → build; one switch per message at most; the person's pick wins; a big chat switches through the pack; Opus limits fall back; the chip shows the model and the reason.

**Tokens:** 0 for deciding. One short line in the prompt says the model's role ("You are building step 2 of the plan"), about 30 tokens.

## Slice R2: Plan with Opus, build with the step's model

- For a `plan` message, Opus is asked for a plan in the existing checklist form, and for each step:
  - **hard / normal / chore** (that feeds R1);
  - **"Done when"**: how to check it;
  - **"What can go wrong"**: bad input, empty data, network or API error, no permission, double click, offline, slow response. Only the ones that apply.
- The plan is saved through `task_checkpoint`, as today. The person sees it as the checklist card and can say "go" or change it.
- Then each step runs on its tier's model. Auto-continue (Slice D) moves to the next step. The build model gets the plan from the ledger, not the whole planning chat.
- **Tokens:** Opus pays only for the plan, which is short. The build steps run on cheaper models. Compared to "everything on Opus" this should save about half on a typical feature. I will measure it, not guess.

## Slice R3: unhappy paths must be tested

- **The prompt (only on build steps, about 60 tokens):** "Handle and test the cases listed under 'What can go wrong' for this step, not only the happy path. Do not add code the step does not need."
- **The done check (local, 0 tokens), new warnings:**
  - code changed but no test file changed and no test command ran → "Not tested";
  - the plan listed "what can go wrong" cases and no test or command mentions them → "Unhappy paths not shown as tested", with the list;
  - a new `catch` that is empty or only logs → "An error is swallowed here" (file:line);
  - a removed or changed exported function that other files still use (found with `code_find`) → "May break callers: X used in Y".
- The red/amber card with "Fix these" already exists (Slice E). These are new items on it.
- **Also against breaking existing code:** before "done" the project's own test command must have run once after the last edit. The done check already knows the commands. This becomes a red item when tests exist and did not run.

## Slice R4: a second model reviews (a senior check)

- When a build is "done" on a model below the top (Sonnet, Haiku or Codex) and the change is not tiny (over about 40 changed lines, or it touches a hard area), Opscode runs **one review turn on another model**: Opus in Max, Sonnet-high or Codex in Balanced and Saver.
- The reviewer gets only: the plan step, the diff, the done-check result and the project rules. It is **read-only**. Cost: about the size of the diff, usually 3-10k tokens, not the whole chat.
- It answers with findings in a fixed form (file:line, what is wrong, how sure). They show on the same check card with "Fix these", which goes back to the build model.
- Setting: Off / Auto (only for non-tiny changes) / Always. Default: Auto.
- At most one review per message, and no review of a review.

## Slice R5: real tests (needs the limits back, Nov 23 or later)

1. In project_opslin (with the person's yes, read mode first): one real feature from plan to done with Auto Balanced. Check that the models switch where expected, that no context is lost (the build model names the plan's next step correctly), and the real token count against the same feature on one model.
2. A skills.sh install for real: a task that needs a missing skill, installed as "this task", then removed after.
3. The unhappy-path checks on a real diff: how often the warnings are right or wrong.
4. One review turn for real: are the findings useful, and what does it cost?

## Measuring (so we tune with numbers, not feelings)

- Per message, Opscode already logs engine, model and tokens. Added: role, tier, the reason, whether a switch happened, the done-check result, and whether the person later said it was broken ("not working", "still fails", or a fix message right after).
- A small table in Settings → Usage: tokens and "broken after done" per model and role. If a cheap tier often leads to "broken", its steps move up a tier.

## What I will not do

- No switch in the middle of a turn. No more than one per message.
- No hidden model change: the chip always shows it.
- Nothing outside Opscode. Your Codex and Claude configs are not edited.
- No prompt text beyond the lines written above. Any change to them comes back to you first.

## Order and size

| Slice | What | Size | Needs real engines to finish |
|---|---|---|---|
| R1 | Auto model router + chip + safe switching | Big | Yes, for the real switch check |
| R2 | Plan → build with each step's model | Medium | Yes |
| R3 | Unhappy-path and "do not break" checks | Small-medium | No (fakes are enough, real check later) |
| R4 | Second-model review | Medium | Yes |
| R5 | Real tests | - | Yes (after Nov 23) |

My suggested order: **R3 first** (no limits needed, and it protects quality at once in every chat), then **R1**, **R2** and **R4**. R5 when the limits are back.
