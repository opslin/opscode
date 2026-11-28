# Caching plan: use the providers' KV cache fully, and add Opscode's own caches

Status: plan only, 2026-11-27. Nothing built. This is Part H of [self-improve-v2-plan.md](self-improve-v2-plan.md), and it changes how that plan's Part B (lessons) must deliver its text.

## 1. What KV caching is, in one paragraph

To answer, a model first reads the whole prompt and turns every token into "keys and values" (the KV cache). The provider keeps that work for a few minutes. When the next request **starts with exactly the same text**, the provider reuses it. Those tokens then cost about 5-10% of the normal price and arrive faster.

One changed token means everything **after** it is read again at full price, plus a 25% surcharge to store it again. The order is fixed: tools, then system prompt, then messages.

**Important:** the KV cache lives on Anthropic's and OpenAI's computers. Opscode cannot hold it for Claude or Codex. What Opscode controls is:
1. keeping the prompt's start identical, so the provider's cache hits;
2. sending fewer tokens in the first place;
3. its own caches for work that needs no model at all.

A true "own KV cache" is only possible for a model running on your Mac (Part 5).

## 2. What the providers and the best agent teams say

| Source | Key facts |
|---|---|
| **Anthropic prompt caching docs** | Cache read = **0.05×** the input price on Opus 5.5 and Sonnet 5.5. Cache write = 1.25× (5-minute life) or 2× (1-hour life). Minimum 512 tokens. At most 4 breakpoints, with a 20-block lookback. Order: tools → system → messages. **The cache breaks when** tools change, `tool_choice` changes, images are added or removed, thinking settings change, or **the effort setting changes**. A cache belongs to one model. |
| **OpenAI prompt caching docs (Codex)** | Automatic from 1,024 tokens. Cached reads cost 0.05× on gpt-6.1/6.2 Sol and Terra. The whole prefix must match. In-memory life is 5-10 minutes, extended up to 24 h. More than about 15 requests a minute on one key can spill to another machine and miss. Keep tools stable. |
| **Claude Code team, "Prompt caching is everything"** (Apr 2026) | They alert on hit rate and treat a drop as an incident. Static first, dynamic last. **Send changing info as a `<system-reminder>` inside the next message, never by editing the system prompt.** Never switch models mid-session; use a hand-off to a sub-agent instead. Never add or remove tools: use deferred tool stubs, and make plan mode a tool. Compaction reuses the parent's exact prefix. |
| **Manus, "Context engineering"** (2025) | KV-cache hit rate is the number one metric for an agent: input outweighs output about 100:1. No timestamps in the prompt start. Append-only context. Stable JSON key order. Mask tools instead of removing them. Use files as memory: drop a page's text but keep its path or URL, so it can be read back. Keep errors in the context. |
| **JetBrains Research, "The Complexity Trap"** (2025) | For coding agents, simply hiding old tool outputs ("observation masking") cut cost about in half and matched LLM summarisation in solve rate. |

## 3. What Opscode's real data shows (26-27 Nov, 24 chats)

| | Fresh input (includes cache writes) | Cache reads | Hit rate |
|---|---|---|---|
| Claude Code chats | 0.9 M | 36.1 M | 97-98% |
| Codex chats | 1.1 M | 39.5 M | 97-99% |
| **All** | **2.0 M** | **75.7 M** | **97.4%** |

**So the cache already works inside a chat.** Claude Code and Codex do it well by themselves. The money goes elsewhere:

1. **Re-reading big contexts.** At 0.05× each, 75.7 M cache reads still equal about 3.8 M full-price tokens. That is **about 60-65% of the whole input cost, more than the fresh tokens.**
   - Every step of a 200k-token chat re-reads 200k. Chat `00521316` alone re-read 17 M.
   - So the biggest lever is **a smaller context per step**, not more cache hits.
2. **Places where Opscode breaks the cache:**
   - **Auto model switches.** Every router switch (Sonnet → Opus → Codex) starts a cold cache and re-writes the whole chat at 1.25×. A switch of **effort** alone also breaks it.
   - **The system prompt changes on every message.** `turns.ts:606` recalls memory notes for *each message* and passes them through `--append-system-prompt` (`engines/claude.ts:151`). On a resumed session, a different note set changes the system prompt, and the **whole conversation behind it** misses the cache.
     - Today this rarely happens, because the 68 notes are unreviewed drafts and recall is mostly empty.
     - **Once the lesson loop (Part B) goes live it would break the cache on almost every message.** This must be fixed first.
     - The project brain is also rebuilt from files every turn and sits in the same place.
   - **Waits longer than 5 minutes.** Approvals waited 180 s, 619 s and 845 s, and voice-led workers sit idle while you talk. After 5 minutes the cache is gone and the next step pays the full write again.
   - **Tool lists that change per turn.** The devices / browser MCP is added only when a device is present. The Godot server is switched off per project; that is good, as long as it stays the same within a chat.
3. **Work that needs no model at all.** Voice questions such as "anything pending?" or "what did the worker do?" go to the Haiku brain: 113 turns, 4.3 M tokens today. The ledger already knows the answer.

## 4. The plan

### Step 1. Measure cache like uptime (small, first)

- Per turn, record fresh input, **cache read**, **cache write**, the model, and the effort. Add one event per **cache break** with its cause: model switch, effort switch, system prompt change, tool list change, idle over 5 min, or fresh session.
- Daily report: hit rate, cost in "full-price token equivalents" per role, and the top cache breakers. **Alert in the Upgrade chat when a chat's hit rate drops below 90%.**
- **Test:** replay a recorded chat with a forced model switch: one break, with cause "model switch".

### Step 2. Stop breaking the cache (Opscode-side fixes)

- **Stable system prompt:** the project brain, the rules and `repoNote` go in once per session.
  - **Recalled notes, lessons, time and plan state move into the user message as a `<system-reminder>` block** (the Claude Code way). Codex gets the same through its message, not its instructions.
  - The brain changes only when its files really change. A brain change waits for the next fresh session, unless it is a safety rule.
- **Fixed tool list per chat:** decided once when the chat starts, never added or removed mid-chat. A tool that is not wanted right now stays listed and is refused by Opscode with a short reason.
- **Fewer model switches:**
  - the router switches at most once per task, at the step border (plan → build), never per message;
  - an effort change only happens together with a model change;
  - a switch to another model **always** starts a fresh session with the hand-off pack (about 5-10k tokens) instead of re-reading the whole chat cold. Today that only happens above 40k tokens.
- **Deterministic text:** sorted JSON keys in everything Opscode injects, no clock times or random ids in prompts, stable file order.
- **Test:** for each of these, a unit test that the prefix stays byte-for-byte the same between two turns of the same chat.

### Step 2b. Worker-to-worker hand-off with a librarian (your idea, built first)

**Status: first version BUILT 2026-11-27, not installed, not tried with real engines.** Test: `scripts/test-handoff-talk.mjs` (25 checks, fake engines).

- **Brief:** the existing hand-off pack (`handoff.ts`, no model call), plus a note the planning model saves in the same turn. A chat with a past reply but no task record keeps its model ("no brief, no switch").
- **Questions:** when Auto changes model and the new worker gets a brief, Opscode first runs a questions turn (`turns.ts`, `handoffTalk`), then the real step in the same session with the answers in front. The talk shows as a card in the reply. If the questions turn fails, the step runs with the brief alone.
- **Librarian:** `handoffTalk.ts` searches the chat's record (no model, quoted word for word). "Why" questions and ones the search cannot answer go to one hidden read-only Sonnet (low) chat; its answer counts only when its quote is really in the record.
- **Journal:** `handoff` events (`brief`, `question`, `answer`, `skipped`, `plan_stop`).
- **Not built yet:** the cheap-model librarian (the first pass is a plain search); escalation when the worker says an answer did not help; the 2 extra questions later in a step (`history_search` is there for that); the done-check flag "you guessed"; the counts in the Upgrade chat; the 30-question Hinglish set.
- **Limit:** a switch between Claude models under 40k tokens of context resumes the same session, so there is nothing to ask. The always-fresh switch is Step 2.

The design:

When Auto switches model, the new worker should not re-read the old chat cold (100-200k tokens). It also should not start from a thin summary and miss things. Instead, the workers talk to each other, without you, in four parts.

1. **The brief is automatic.** At the switch, the old worker must write a brief:
   - the goal;
   - decisions made, and why;
   - what failed, and why;
   - open questions;
   - the files it touched;
   - the next step.

   **Opscode refuses the switch until the brief exists.** It is 5-10k tokens, saved in the ledger.
2. **Questions come before work.** The new worker's first step is fixed: "List what you don't know from this brief." Opscode sends that list to the librarian **before any code is written**. This is a step of the flow, not an optional tool. An optional tool would go unused: the skills.sh tool was called 0 times.
3. **The librarian searches; it does not hold everything.** The old chat is kept as files: transcript, ledger, plan and diffs.
   - A cheap model (Haiku, or Codex luna) **searches** those files and answers each question in at most about 300 words.
   - **Every answer must quote the transcript** (message or file and line). There is no answer without a quote.
   - This is cheaper than keeping the old Opus session alive: its cache expires after about 5 minutes, and Haiku holding the full 200k would still cost a full read.
4. **Escalation by rules, not by the small model's own judgement.** The question goes to **Sonnet**, which reads only the relevant part of the files, when:
   - no quote was found; or
   - the question asks *why* (a design reason, a trade-off); or
   - the asking worker says the answer did not help.

**Limits, so the talk does not burn more than it saves:**
- at most 5 questions per step, plus 2 more later in the step when the worker gets stuck;
- answers stay short;
- every question and answer is saved in the ledger, so you can read the conversation afterwards.

**Proving it is really used:**
- the journal records `handoff_brief`, `handoff_question`, `handoff_answer` (quoted or escalated) and `handoff_skipped`;
- the done-check flags a new worker that broke a decision written in the brief, or retried something the brief says failed: "you guessed; the old worker knew";
- the Upgrade chat shows per day: switches, briefs, questions asked, answers with a quote, and escalations.

**Builds on:** the hand-off pack (`handoff.ts`), the chat-history tool, the task ledger.

**Tests:**
- **Replay `f45a1d72`:** switch from Opus to Codex after its plan. The new worker must ask about the Gradle cache and signing, get quoted answers, and finish with fewer tokens than a cold re-read.
- **No brief, no switch.**
- **No quote:** an answer without a quote goes up to Sonnet.
- **Limit:** the 6th question is refused.
- **Hinglish:** a 30-question set from your real chats. The librarian must find the right quote for at least 85% of them, or it is not used for that kind of question.

This makes decision 1 below cheap: switching models only at step borders costs one brief and a few small answers, not a full re-read.

### Step 3. Smaller context per step (the biggest saving)

- **Hide old tool outputs** (JetBrains result, Manus "files as memory"). For the built-in API agent, Opscode controls the context directly: outputs older than the last N steps become one line, such as "read src/x.ts (210 lines), see file". Done in blocks, so the cache breaks only at a block border, about every 20 steps, never every turn. For Claude Code and Codex, use their own limits: the `tool_output_token_limit` and auto-compact settings already exist; tune them per level.
- **Earlier fresh sessions** for long work: a step that starts above about 120k context (Saver) begins a fresh session with the hand-off pack instead of re-reading 200k on every step. The code already exists ("fresh session"); this sets the threshold by level and applies it to fix turns too.
- **Exploration in a sub-agent:** big reads (a log, a codebase search) run in a short cheap child chat, which returns a digest of at most 2k tokens. The main chat never holds the raw output.
- **Opscode-ctx** (Rust, Step 5) replaces bursts of `rg` / `cat` with one compact answer.
- **Test:** replay chat `00521316`'s task: cache reads must drop by at least 40% with the same check result.

### Step 4. Keep the cache warm while waiting, where it is worth it

- **API agent:** use the **1-hour cache** (2× write) for the system prompt and tools of long-lived chats such as the voice brain and Upgrade.
- **Claude Code and Codex:** Opscode cannot set their TTL. When a worker waits on you for more than 4 minutes, show "answer soon to keep it cheap" in the approval card. Approvals that are pre-granted (self-improve Part D) also remove most of these waits.
- **Test:** the cost model picks 1 h only when a chat is expected to wait more than 5 minutes more than twice.

### Step 5. Opscode's own caches (no model, 0 tokens)

| Cache | Key | Kept | Saves |
|---|---|---|---|
| **Answer cache for status questions** | ledger state | until the ledger changes | Voice "what's pending / what did the worker do / did it pass" is answered from the ledger and journal with no model call. Many of the 113 voice turns today were questions like this; Step 1 counts them exactly. |
| **Read cache** for files, outlines and code search | path + file hash | until the file changes | The same file read by 3 workers in a row is read once by `opscode-ctx`. The model gets "unchanged since your last read" when it asks again in the same chat. |
| **Lookup cache** for web_read, skills.sh search and docs | URL / query | 24 h (web), 7 days (skills, docs) | Repeated research across chats and projects. |
| **Project facts card** (self-improve Part B) | project | until a fact changes | Every worker starts knowing Flutter path, signing and Docker state, instead of rediscovering them in 10-20 steps. |
| **Brief cache** | task text hash | 1 day | A worker restarted on the same task gets the same brief, so its cache prefix matches the last run. |

Code and plans are **never** answered from a cache: only lookups whose source can be checked (a hash, a URL, the ledger).

### Step 6. Rust: `opscode-ctx` with caches built in

One small binary, as planned in [context-architecture.md](context-architecture.md), now with the caches above:
- **code_search** (agentgrep: grep + files + outline in one call), with results trimmed to what the agent has not seen yet in this chat;
- **read cache:** a content-hash store (blake3) on disk. It is rebuilt by a file watcher (the `notify` crate), so a cache is never stale;
- **deterministic prompt pieces:** stable sorting and serialisation of everything Opscode injects;
- **token counting:** a local tokenizer, so Opscode knows a prompt's size before sending it and can choose "fresh session" or "trim" in time.

Why Rust here: it runs on almost every step and must take milliseconds on Dealker's 4 repos, with low memory. The router, lessons and rules stay in TypeScript, because rewriting them saves no tokens.

### Step 7. A true own KV cache: a small model on your Mac (later, optional)

For small, frequent jobs only:
- the voice brain's routing ("is this a status question, a new task, or an approval?");
- titles, short summaries, the status-question answers.

Opscode would run a small local model (llama.cpp or mistral.rs in Rust, or MLX on Apple Silicon) with **prefix caching and saved KV slots**. The fixed prompt is computed once and kept on disk, so each call only reads the new words: no cloud tokens, under 1 s.

- Plans, code and reviews stay on Claude and Codex.
- **Test first:** a 50-sentence set of your real voice lines (Hinglish included). The local model must classify at least 95% right before it replaces Haiku for routing.
- Your Mac's disk is nearly full (36 warnings), so a 2-4 GB model needs space freed first.

## 5. Expected effect (to be proven by Step 1's numbers)

| Change | Saves |
|---|---|
| No per-message system-prompt change (Step 2) | Avoids a future cache break on every message once lessons go live. This is protection, not a saving today. |
| Fewer model and effort switches, hand-off on switch (Step 2) | Each avoided cold switch saves one full re-write of the chat (100-200k tokens at 1.25×). |
| Hidden old outputs, earlier fresh sessions, sub-agent reads (Step 3) | Target **40% fewer cache reads**, the biggest cost bucket (about 60% of input cost). |
| Status answers without a model (Step 5) | The voice-brain turns that only ask for status (counted by Step 1). |
| Facts card and read cache (Step 5) | 10-20 rediscovery steps per new worker. |

## 6. Order

1. **Start here: Step 2b** (worker-to-worker hand-off with a librarian), together with the router fix in self-improve v2 Part C, because both change how a model switch happens. It brings along the part of **Step 1** it needs: cost per turn and the hand-off events, so the saving is proven with before and after numbers.
2. The rest of **Step 1** (measure) and **Step 2** (stop breaking the cache). Do them **before** the lesson loop, because lessons in the system prompt would break the cache on every message.
3. **Step 3** (smaller context) and the status-answer cache from Step 5.
4. **Step 6** (Rust `opscode-ctx` with the read cache), then the rest of Step 5.
5. **Step 4** (TTL) where the numbers show long waits.
6. **Step 7** (local model) only after disk space is freed and the 50-sentence test passes.

## 7. Decisions for you

1. Should the router switch models only at step borders, never mid-task, accepting that a cheap model may finish a step it found hard? (Recommended: yes.)
2. For long tasks, should Opscode start a fresh session (with the hand-off pack) at about 120k context in Saver? (Recommended: yes. Today it is 100k with fixed rules.)
3. Should the local-model step wait until you free disk space? (Recommended: yes.)
