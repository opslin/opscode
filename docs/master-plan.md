# Master plan: Claude-level quality from every engine, at a fraction of the tokens (2026-11-20)

This is based on all 119 Codex sessions on this Mac (`~/.codex/sessions`, 3.6 GB, Oct 3 to Nov 20), your Opscode chats, jcode, the research in `docs/context-architecture.md`, and the two Cactus models. Details of each part: `docs/agent-quality-plan.md` and `docs/context-architecture.md`.

---

## 1. What the Codex logs show (measured, not guessed)

| # | Problem | Evidence from your sessions | Effect you felt |
|---|---|---|---|
| 1 | **One endless chat for many different jobs** | The Opscode session of Nov 19 holds 25 unrelated requests in one chat: TTS swap, STT, relay worker in Rust, Cloudflare domain, mobile background bug, Caveman-style UI, GODMODE/WARLORD/SHINOBI on mobile, emulator, release APK. | Old jobs mix into new ones, and it "does not understand what I say". |
| 2 | **The context was kept almost full** | That session: median context **278k tokens per step**, max 450k; **446 of 1,089 steps were above 300k**. The other big Opscode sessions were the same (median 261k and 202k). Only 2 compactions each. | The research's "context rot": every model gets worse as context grows. This is the main reason for wrong and "dumb" code. |
| 3 | **Token burn** | That one session used **298 million input tokens** (1,060 tool calls × about 280k each). All Codex sessions together: **973 million**, 639 million of them in Opscode work. 98% were cached (cheaper), but each step still costs time and plan quota. | "A billion tokens a minute", and slow replies. |
| 4 | **Codex never got your rules** | "AGENTS.md seen: False" in every session checked. Opscode has no AGENTS.md; Dealker has only CLAUDE.md. Claude has 10 memory notes about Opscode and 31 about Dealker; Codex has none of them. | It doesn't know your taste: Dealkr look, "real API only", "no EMI", how Opscode is built. |
| 5 | **It re-reads the same files** | `methods.ts` read 27 times, `turns.ts` 14, `notch.ts` 10 in one session; about **1.6 million tokens** of tool output went into the context. | More tokens, more noise. |
| 6 | **A hidden reviewer doubles the cost** | 29 "codex-auto-review" sessions used **107 million** input tokens. Codex's auto-reviewer re-reads the whole chat to judge each risky command. | Extra quota burn, and waiting. |
| 7 | **Too many tools loaded every step** | Your Codex setup loads about 13 plugins and 8 tool servers (godot-ai, playwright, firecrawl, github, boardui, basic-memory...) in every project. A fresh chat starts at about 20-35k tokens before you type. | Every step pays for tools the task never uses. |
| 8 | **It stops and you repeat yourself** | The oldest session (Oct 3, disk cleanup): you sent **the same message 7 times**. | Unfinished work. |
| 9 | **Voice-typed messages are not turned into a clear task** | Your messages are long and spoken, mixing several asks ("...and also...and then..."). Codex takes them literally and misses parts. Claude is better at guessing what you mean, but it misses parts too. | "Not understand my requirement." |

The model itself is not bad. In public tests it solves about as many tasks as Claude. **It is overloaded, uninformed and never reset.**

---

## 2. The fix for each problem

| # | Fix | Where |
|---|---|---|
| 1, 2 | **One job per chat, automatically.** When a new message is a different job, Opscode offers "start a fresh chat with a hand-off". The hand-off is the short task record Opscode already keeps (plan, decisions, changed files), not 300k tokens of history. **Context cap:** at about 120k Opscode compacts or hands off by itself; the cap can be set per engine. | Phase 2 (uses the existing hand-off code) |
| 3, 5 | **Smaller reads:** a `code_search` tool (jcode's agentgrep, Rust, MIT) that returns only the matching function, not the whole file. A "seen files" memory, so a file not changed since the last read is not resent. Build and test output trimmed to errors and the summary. | Phase 2 |
| 4 | **The project brain for every engine.** Built from AGENTS.md / CLAUDE.md / Claude's memory / Opscode notes; about 2.5k tokens; conflicts shown to you. A real AGENTS.md in each project, with your review. | **Phase 1 (next)** |
| 6 | Turn Codex's own auto-reviewer off inside Opscode. Opscode already judges command risk itself (Slice A), so the two are doing the same job twice. | Phase 1 (one setting) |
| 7 | **Only the tools a project needs:** per-project tool sets. For example, Godot tools only in Godot projects, the browser only for web work. In Phase 3, Needle picks the tool groups per message. | Phase 1 (list), Phase 3 (automatic) |
| 8 | Slice D (finish the job, auto-continue) + Slice B (the question card, built). | Slices B (done), D |
| 9 | **Message → brief.** Before work starts, Opscode turns your spoken message into a short checklist: the goal, every separate ask, the apps involved, the "don't" rules. You see it on the live plan (Slice C), and every point must be ticked at the end. Needle (local, free) makes the first draft; the engine checks it. | Slice C + Phase 3 |
| taste | **"Your taste" file:** your design and coding preferences, collected once from Claude's notes and your feedback (Dealkr UI: white, navy + yellow, big rounded corners; "real data only"; "don't re-architect"). It is part of the brain for every engine and grows when you correct an engine. | Phase 1 |
| quality | **Check before "done"** (Slice E): build, open the app, screenshot. **Mirage** compares the screenshot with your design image locally first: black screen? missing button? wrong colours? The big model looks only when Mirage finds something. **Cross-review:** Claude writes → Codex reviews, or the reverse. | Slice E, Phase 1 (review), Phase 3 (Mirage) |

---

## 3. What Needle and Mirage do in this plan (and what they don't)

They are tiny local models: free, offline, and answering in milliseconds. **They do not write code.** They make the big models' jobs smaller and safer:

| Model | Job | Gain |
|---|---|---|
| **Needle** (29-121M) | Split your message into a list of asks (structured extraction) | Nothing you said gets lost |
| Needle | Rank which memory notes and skills match this message (embeddings) | The brain sends the 3 notes that matter, not 30 |
| Needle | Pick which tool groups this message needs | Fewer tool definitions per step, fewer wrong tools |
| Needle | "Is this message a new job or the same one?" | Triggers the fresh-chat offer (fix 1) |
| **Mirage** (22 MB vision) | Read the app screenshot: black screen, error text, which buttons are on screen | Fast checks before saying "done" |
| Mirage | Compare a screenshot with your design image (objects, text, colours) | A quality gate for UI work; sending only differences to the big model saves image tokens |

Limits: English-first; Mirage reads only Latin-script text. So we **measure first**: 50 of your real messages for Needle and 30 of your real screenshots for Mirage. Each is used only where it's right at least 90% of the time; otherwise a cheap cloud model does that job.

---

## 4. How it fits together

```
your message (voice or typed)
   │
   ├─► Needle: list of asks + "new job?" + which notes/tools        (local, ms)
   ▼
Opscode prepares ONE small, focused context:
   project brain (rules + your taste, ~2.5k)  +  3 best notes  +  needed tools only
   + hand-off record (if a fresh chat)        +  your message + checklist
   │
   ▼
engine (Claude / Codex / Antigravity / Qoder / API)
   uses code_search (Rust), doc_read, ask_user (question card)
   │
   ▼
before "done": build/tests (short output) → app screenshot → Mirage check
   → cross-review by the other engine (optional) → every ask on the checklist ticked
```

---

## 5. Build order, and how each step is tested

| Step | What | Test that proves it |
|---|---|---|
| **1. Phase 1** | Project brain for all engines; "your taste" file; drafts of AGENTS.md for Opscode and Dealker, which you review; Codex auto-reviewer off inside Opscode; per-project tool list; cross-review button | Ask Codex 3 rule questions before and after; rerun 1 real task; count tokens |
| **2. Slice C** | Message → checklist on a live plan; every ask ticked at the end | 10 of your real long messages: no ask missed |
| **3. Slice D** | Finish-the-job rule; auto-continue while plan steps are open | The Oct 3 case: one message is enough |
| **4. Phase 2** | Context cap + fresh chat with hand-off; `code_search` (agentgrep, Rust); seen-files memory; short build/test output | Same 5 Dealker/Opscode tasks: tokens per task and median context (target: under 80k instead of 278k) |
| **5. Slice E** | Check before "done": build, open, screenshot | A broken build or black screen can't be reported as done |
| **6. Phase 3** | Needle (asks, notes, tools, new-job) and Mirage (screen check), after measuring them | Accuracy on your 50 messages and 30 screenshots |
| **7. Phase 4** | Move the brain compiler and doc reader into the Rust helper, if Node is too slow | Timings on Dealker's 4 repos |

After each step: install, you use it for a day, and we read the new logs the same way as today and compare.

### Targets
- Median context per step: **under 80k** (now 200-280k with Codex).
- Tokens per finished task: **at least 60% fewer**.
- No missed asks in your messages; no rule breaks found in review.
- "Done" only with proof (build, screenshot, tests).

### What needs your OK along the way
- Writing AGENTS.md files into your repos (I show you the drafts first).
- Turning off Codex's auto-reviewer for chats inside Opscode.
- Building agentgrep (third-party code; blocked by the safety check until you say so).
- Real tests that use your Claude or Codex accounts.

---

## Phase 2, step 1 in detail: a fresh session with a short hand-off (the biggest token saving)

### The problem, in numbers (your Codex logs)
Every step re-sends the whole conversation, so the cost of a chat is about *steps × context size*. Your big chats ran at 200-280k tokens per step. The Nov 19 chat used 299 million input tokens; the three next biggest used 117 to 146 million each.

### What the replay shows
I replayed your four biggest Codex chats step by step and asked: "what if Opscode had started a fresh session at the first message after the context passed N tokens?" A fresh session starts at about 28k (project brain + hand-off pack + skills list + tools), and then grows exactly as the real chat grew.

| Chat | Real | Reset at 80k | Reset at 120k | Reset at 160k |
|---|---|---|---|---|
| Nov 19 (25 jobs in one chat) | 299.5M | 119M (**-60%**) | 141M (**-53%**) | 146M (-51%) |
| Nov 18 evening | 146.5M | 53M (**-64%**) | 63M (**-57%**) | 74M (-50%) |
| Nov 18 afternoon | 126.4M | 55M (**-57%**) | 64M (**-50%**) | 70M (-44%) |
| Nov 1 | 117.6M | 65M (-45%) | 62M (-47%) | 77M (-35%) |

So about **half the tokens** go away, and the other half of the gain is quality: the model works at 30-100k instead of 280k, where research says it is far more accurate. This is an estimate from a replay (real chats would behave a little differently), not a promise.

### How it works
1. **When:** at the **start of a message** (never in the middle of a task), if the context of the last turn is over the limit. The limit is **100,000 tokens** (you can change it in Settings, from 50k to 400k, or turn it off). Both Claude Code and Codex already tell Opscode their context size after each turn (`usage.context_tokens`); other engines are not touched.
2. **What happens:** Opscode forgets that engine's session id for this chat (the chat itself, its messages and the screen stay exactly as they are). The next message starts a fresh engine session.
3. **What the fresh session is given:**
   - the project brain (rules, taste, the notes that match) and the skills list, as for any new chat;
   - a **hand-off pack** from Opscode's own task record: your goal in your own words, the plan with ticks, the decisions already made ("do not redo"), your latest messages word for word, the files changed, the commands run and what still fails, git status, the engine's last reply (the end of it), and the next step. Opscode already builds this when you switch engines (`buildPack`, limited to about 6k tokens); the new part is using it for the *same* engine.
   - your new message.
4. **What you see:** one line in the chat: "Context was 142k tokens. Started a fresh session with a short hand-off (about 31k). The chat stays the same." So it is never hidden.
5. **Protection against losing the thread:**
   - Before the reset, the engine is asked in the last turn's instructions to save its plan with `task_checkpoint` (it is already asked to do this).
   - The pack also carries the files changed and your own words, which do not depend on the engine remembering anything.
   - A reset never happens while a question card or an approval is open, or right after a failed turn that left something half done (the pack would say so, but the person decides first).
   - If you do not like it, "Settings → Fresh session at: off" restores today's behaviour.

### What it does not do
- It does not summarize with a model (no extra tokens, no invented facts): the pack is built from what Opscode recorded.
- It does not touch Antigravity, Qoder or the built-in agent (they do not report context size the same way); they can follow later.
- It does not delete anything: chat history stays in Opscode.

### Risks, honestly
- **A detail only in the old session is lost.** The pack keeps the goal, the decisions, the files and your latest 4 messages, but not everything. Mitigation: the threshold is high enough (100k) that short chats are never reset, and "Do not redo" decisions are kept. Test: a long chat, then ask about a decision made at the start; the answer must come from the pack.
- **The model's prompt cache restarts** after a reset (one more expensive first message). The replay already counts the fresh start at 28k, and the savings are net of that.
- **Codex can compact itself.** Codex compacted at about 450k in your chats, which is too late; ours happens at 100k.

### Build steps and tests
1. Settings: `fresh_session_tokens` (default 100,000; 0 = off) + a line in the Settings page.
2. `turns.ts`: before a turn, if the chat's engine is Claude Code or Codex, `usage.context_tokens` is over the limit, no card is open and the last turn did not fail, then clear that engine's session (`chats.forgetSession`) and mark the turn as a **reset hand-off** (`planHandoff` returns a "full" plan for the same engine).
3. `handoff.ts`: wording of the pack for a reset ("You are continuing the same task in a fresh session; Opscode recorded what happened").
4. A `session_reset` event, and the line in the chat; the Overview panel shows the context meter with the limit.
5. Tests (`scripts/test-phase67.mjs`) with the fake engines: no reset under the limit; reset over the limit with the pack in the first message; the plan, decisions, changed files and the user's latest words are in the pack; no reset with a card open or after a failure; off switch; works for Claude and Codex; the chat history is unchanged; the line is shown.
6. Real check (uses your Claude plan; I ask first): a scratch chat grown past the limit, then a follow-up question about an early decision.

### Decision I need from you
- The default limit: **100,000 tokens** (my suggestion), or lower (80k saves a little more but resets more often).

---

## Phase 2, step 2 in detail: smaller reads and a mid-message backstop (2026-11-20)

### What fills the context (measured in your four biggest Codex chats; image data left out)
- Tool output added about **2.4M tokens** to those chats. Each token is re-sent at every later step, which is why 973M input tokens were used in total.
- **File reads were 50%** (589 calls, about 1.2M tokens), **searches 23%** (466 calls, 0.55M), build/test only 3%, git 2%.
- **120 single outputs over 5k tokens made up 40%** of all tool output (951k tokens).
- 41% of file reads were of a file already read earlier in the same chat (421 reads, 172 on a file seen before; different line ranges count too, so the real waste is smaller. I cannot measure exact repeats from these logs, so I will not promise a number for this).
- The most-read files: `methods.ts` 18 times, `turns.ts` 11, `main/index.ts` 11, `PROGRESS.md` 11, `AGENTS.md` 8.

### What Opscode can enforce without a prompt (checked)
| Engine | Setting | Checked how |
|---|---|---|
| Codex | `tool_output_token_limit` (cap on one tool output) and `model_auto_compact_token_limit` (when Codex compacts its own context) | The installed Codex accepted both in `thread/start` config and refused a wrong type (`expected usize`), so the keys are real. How it behaves in a long turn is not testable without credits. |
| Claude Code | env `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS`, `BASH_MAX_OUTPUT_LENGTH`, `MAX_MCP_OUTPUT_TOKENS`, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | The names exist in the installed Claude Code (found in the program). Their exact behaviour is NOT checked yet: it needs one tiny real Claude run. |

### Why the backstop matters most
The fresh session I built resets only **between your messages**. But one message can run 40+ steps (your Nov 19 chat: 1,089 steps for 25 messages), and the context kept growing inside a message, up to 450k. Replaying your chats again:

| Chat | Real | Reset between messages (installed) | Plus a compact inside the message, same size |
|---|---|---|---|
| Nov 19 | 299.5M | 141M (-53%) | **78M (-74%)** |
| Nov 18 evening | 146.5M | 63M (-57%) | **43M (-71%)** |
| Nov 18 afternoon | 126.4M | 64M (-50%) | **40M (-68%)** |
| Nov 1 | 117.6M | 62M (-47%) | **37M (-69%)** |

(An estimate. Codex's own compaction keeps a summary, so a real run will save somewhat less than this.)

### What I build now (no prompt change, nothing hidden)
1. Codex gets `model_auto_compact_token_limit` = 1.5 × your fresh-session limit (150k at the default), so a long message cannot grow past it. It is left out when the fresh-session limit is off.
2. Codex gets `tool_output_token_limit` = **8,000** tokens (a setting; 0 = Codex's own default), so one huge output cannot flood the context.
3. Both go in with the Codex thread config (the same place the Opscode tools are added). Not for a Chief's own brain thread.

### What comes next, after you look at the first results
- **A small `code_outline` / `code_read` tool in Opscode (Node, no third-party build):** outline of a file (functions and line ranges, about 300 tokens instead of 5-20k) and reading only a named function or a line range, with "unchanged since you read it" for a repeat. Every engine can use it through Opscode's tool connection. It only helps if the engines choose it, so it comes with a one-line note (needs your yes) and is measured on 5 real tasks before I call it a win.
- **The Claude Code limits above**, after one tiny real Claude run to check what they do.
- The jcode search tool (Rust) only if the Node version proves too slow.

---

## A fresh session without losing anything ("zero loss") (2026-11-20)

### How the others do it (checked)
| Tool | What it keeps when the context is shrunk |
|---|---|
| **jcode** (code read) | A summary written by the model itself (sections: what we work on and why, what we did, current state, the user's preferences) + **the last 10 turns word for word** + a **conversation search tool**: "You can search the full conversation later if you need exact error messages or code snippets." |
| **Claude Code** (read in the installed program) | A model-written summary that must "capture all of the user's explicit requests and intents in detail" (sections: primary request, technical concepts, files and code, errors and fixes, pending tasks, current work, next step). The full old transcript stays on disk. |
| **Codex** | Compacts on OpenAI's side ("remote compaction"); the prompt is not visible. |
| **Research** (JetBrains, NeurIPS 2025 workshop, SWE-bench Verified) | Simply hiding **old tool outputs** while keeping the agent's reasoning and actions **halves the cost and solves as many tasks** as a model summary, sometimes more. Summaries can even make agents run longer. A mix of both was cheapest. |

### What Opscode's hand-off misses today
It is built from Opscode's record only (no model). It keeps the goal, the plan, decisions, the files changed, commands, open errors and **only your last 4 messages**. Lost: your messages in the middle, exact error text and code the engine read, and what the engine had worked out but not written down.

### The zero-loss design (nothing is deleted; details come back when needed)
1. **The full old conversation stays, and is searchable.** A new tool for every engine, `history_search`: it searches this chat's whole past (your messages, replies, commands, tool outputs, errors) and returns the exact lines. The fresh session is told: "If you need an exact detail from before (an error, a value, a decision), search it; never guess." So any detail can be recovered word for word, like jcode.
2. **All your messages, word for word** (not only the last 4), up to about 8k tokens; if longer, the oldest are listed by first line and are searchable.
3. **A handover note written by the engine itself, before the reset.** When a turn ends past the limit, Opscode asks the same session one short question (it is mostly served from cache, so it costs little): "Write a handover: what we are doing and why, what is done, current state, exact open errors, files and line ranges that matter, decisions, the user's preferences, the next step." This is what Claude Code and jcode do; it keeps what the engine figured out.
4. **The last 2 exchanges word for word** (your message and the engine's final reply).
5. **Where it looked:** the files read and changed, with line ranges, so it does not explore again.
6. **First move after a reset:** check the note against `git status` and the open errors before changing anything (already in the pack).

Later, if the engines allow it: hide old tool outputs inside a session (the research's cheapest method). Claude Code and Codex do not expose this to Opscode today, so it is not in this step.

### How it is proven (before you rely on it)
- **A recall test:** a long chat with facts planted at different places: a decision in message 2, a preference in message 3, an exact error string inside a tool output in the middle, a value in a file read early. After the reset, ask about each. Pass = all answered correctly (from the note or by `history_search`), never guessed.
- With the fake engines in the test suite, then **once with real Claude** (asks first).

### Your questions
- **Raising the Codex output cap:** fine. A cut output is not lost: the file or log is still there and the engine can read the part it needs. A bigger cap costs a little more and cuts less.
- **Setting the fresh session to 200k:** no technical problem (Claude's window is 1M, Codex's about 475k). It means fewer resets, each step costs up to about 2x more in the 100-200k zone, and quality drops slowly as the context grows (your chats were at 280k). With the zero-loss design, 100k is safe for normal work; use 150-200k for one hard task if you prefer fewer resets.
- **Language:** Node. The archive is small text per chat and searching it takes milliseconds. Rust is not needed here.

---

## Slice C: the live checklist (2026-11-20, the person said "Start Slice C")

Why: long spoken messages hold several asks and engines miss some, or stop with steps still open. The plan every engine already makes (Claude's to-do list, Codex's plan, `task_checkpoint`) all ends in Opscode's task record, so one card can show it for every engine, with no prompt change.

1. **Live checklist card** under the work of the reply: "Plan 3/6", each step done / in progress / pending, updated as the engine ticks steps. It stays in the chat afterwards.
2. **Your asks against the plan (local, no model):** from messages with 3 or more asks, Opscode extracts the asks (sentences with a request in them, split at "and also", "then", "one more thing"). If an ask shares almost no words with any plan step, the card says "May be missing from the plan: ..." in a soft colour. It can be wrong (the engine may word things differently), so it only asks you to look.
3. **Not finished:** if the reply ends and steps are still open, the card says "N steps are not done" with a **Continue** button that sends "Continue with the remaining steps, and finish all of them."
4. Only plans with 2 or more steps are shown. Nothing is sent to any engine by this slice.

---

## Slice D: finish the whole job (2026-11-20, the person said "Start Slice D first")

Why: in your Codex logs the engine often ended a message with plan steps still open (the Oct 3 chat: the same message 7 times; plans stuck at 0 of 4). Slice C now shows that, with a Continue button. Slice D does the continuing by itself, with limits.

1. **Auto-continue.** When a reply of Claude Code, Codex, Antigravity or Qoder ends normally and its plan (2 or more steps) still has open steps, Opscode sends one short note as a message in the same chat: "Your plan still has N open steps: ... Continue with them now and finish all of them. If you are blocked or need a decision from the user, ask with ask_user, or say exactly what blocks you, instead of stopping silently." It shows in the chat as an Opscode note.
2. **Safe limits (all must hold):**
   - at most **2** auto-continues per message of yours (a setting: Models & keys, 0 = off, up to 3); your next message starts the count again;
   - it **stops if the last continue made no progress** (the number of done steps did not go up);
   - it does **not** continue when the reply ends with a question mark, when a question card was shown, after a failed or stopped turn, or for a Chief, its workers, automation steps and the voice agent;
   - it needs a plan of 2 or more steps (so a one-line job never gets extra turns).
3. **One line for the models** (a prompt change; this is the exact text, added at the end of the skills note that every engine already gets): "Finish the whole task in one go. Stop only for a real blocker or a decision you cannot make yourself, and then ask with ask_user."
4. **Cost.** A continue is one more message with your cached context, and only when a plan really has open steps. It replaces you typing "continue", and the fresh-session limit still protects a big context.

---

## Slice E: proof before "done" (2026-11-20, the person said "Start Slice E")

Why (from your real chats): a vendor APK shipped without its `.env` and opened to a black screen; many replies said "not tested on screen"; "done" was said with a test still failing. The skills already ask engines to prove their work. Slice E checks it **itself**, locally, with no model and no tokens, when a reply ends, and shows the result as a card.

**The checks** (only after a reply that ended normally, only for chats of the person):
1. **Still failing.** A command in the task record failed and no later run of it passed (build, test, lint). Shown as a red item with the command.
2. **UI changed, not seen.** A screen file changed in this reply (`.dart .tsx .jsx .vue .svelte .css .scss .html .swift .kt` under lib/ src/ app/ pages/ components/ screens/ public/) and nothing in the reply ran the app or looked at it (a screenshot, the simulator, the browser, `flutter run`, a dev server). Amber item.
3. **APK without its `.env`.** A Flutter app that uses `flutter_dotenv` and an APK or AAB built in this reply (found in `build/app/outputs`, checked by listing the file's contents) that has no `.env` inside: it would open to a black screen. Red item, with the fix ("add .env to the assets in pubspec.yaml and rebuild").
4. **Says tested, ran nothing.** Files changed, the reply says "tested / verified / all pass / works", and no test, build or run command was run in this reply. Amber item.

**The card** ("Check before done") shows only when something was found, with a **Fix these** button that sends the list back to the engine. A setting (Models & keys) switches it off.
Nothing is sent to any engine unless you press the button.

---

## Phase 2, step 3: three small code-reading tools (2026-11-20, the person said "File outline tool")

Why: file reads are 50% of the tool output that fills your Codex chats and searches 23% (measured). A model that needs one function often reads the whole file.

Three read-only tools, written in Node (no third-party code), given to every engine through Opscode's tool connection:
1. **`code_outline {path}`**: the structure of one file with line numbers: classes, functions, methods, interfaces, types, headings (TypeScript/JavaScript, Dart, Python, Swift, Kotlin/Java, Go, Rust, Markdown, YAML, CSS). A 1,000-line file becomes about 40 lines.
2. **`code_read {path, symbol | from-to}`**: only the named function or the line range, with line numbers. With no symbol or range, a small file comes whole and a big file comes as its outline. Capped at 400 lines per call. If the same lines of an unchanged file were already returned **in the same message**, it says so instead of sending them again (only within one message: across messages the engine may have lost them, so it sends them again).
3. **`code_find {query}`**: search the project, grouped by file, each match with the function it is in and its line range (like agentgrep, which I did not copy: this is my own small version). Skips node_modules, .git, build folders, binary and huge files.

Safety: read-only, inside the project only (symlinks followed and checked), nothing is written, no commands run.

**The one-line note** (a prompt change; this is the exact text, added to the tool note that every engine already gets when these tools exist): "To read code cheaply: use code_find to locate something, code_outline to see a file's structure with line numbers, and code_read to read only the function or lines you need. Avoid reading whole large files."

The test reports real numbers: the tokens of the outline and of one function against the whole file, for Opscode's own big files.
