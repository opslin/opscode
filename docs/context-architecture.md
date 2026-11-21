# One knowledge layer for every engine: architecture (2026-11-20)

Your problem: when you switch a project from Claude to Codex (or Antigravity, Qoder, an API model), quality drops, because each engine reads different files and none sees what the others learned. You also want fewer tokens and faster answers. This document says what we build, what we copy from jcode, and where Rust fits.

---

## 1. What the research says (short)

| Finding | Source | What it means for us |
|---|---|---|
| **AGENTS.md is the open standard.** OpenAI gave it to the Agentic AI Foundation (Linux Foundation) in Dec 2025. Codex, Gemini CLI, Devin, Cursor, VS Code, Aider, Junie and Factory read it. | agents.md, linuxfoundation.org | **Don't invent a new file format.** Use AGENTS.md as the one source of truth. |
| **Claude Code reads AGENTS.md too now.** Its `instructionFiles` setting: `claude-md-or-agents-md` (the default: AGENTS.md when there is no CLAUDE.md) or `claude-md-and-agents-md` (both). | Checked in your installed Claude Code; devops.com | With the right setting, one file reaches Claude and every other engine. |
| **Skills (SKILL.md) are also an open standard.** Anthropic donated them to the same foundation. | anthropic.com | One skill folder can serve every engine. |
| **More context makes answers worse ("context rot").** All 18 frontier models tested got worse as input grew. A fact in the middle of a long context is used up to 30% less. Claude 3.5's accuracy on a long-repo coding test fell from 29% to 3% between 32k and 256k tokens. | Chroma 2025; Stanford "Lost in the Middle" (TACL/MIT Press 2024); LongCodeBench | **A short, focused context gives better code than a big one.** Saving tokens and raising quality are the same goal. |
| **Auto-generated rules files can hurt.** One study found long LLM-written AGENTS.md files lowered success by about 3%. Short human-checked ones cut tokens by about 17% and time by about 29%. | arXiv 2601.20404; readme.com | The brain must be short and checked. We don't dump every note in. |
| **What the big tools still don't solve:** (1) Each vendor's memory stays inside its own tool; Claude's memory is invisible to Codex. (2) Nobody keeps the rules in sync across engines. (3) Nobody measures whether a rule is followed. | Reddit, Hacker News, vendor docs | **This is the gap Opscode fills.** It is the one app that runs all four engines. |

---

## 2. What jcode is, and what we take from it

jcode (github.com/1jehuang/jcode, **MIT licence, so we may copy and change its code** while keeping its copyright notice) is a Rust coding agent: about 1 million lines, 90 crates, its own terminal UI, and direct API providers for Claude, OpenAI, Gemini, Antigravity and more. Its strengths are speed and low memory (3.3 MB per extra session, against 169 MB for Claude Code), plus a few clever token tricks.

| jcode part | Take it? | How |
|---|---|---|
| **agentgrep** (separate repo, MIT, 7.7k lines of Rust, no index and no daemon): one call does grep + find files + outline + trace, returning matches grouped by file and function, trimmed by what the agent has already seen | **Yes: the biggest token win.** | Ship it as a small binary inside Opscode. Offer it to every engine as one `code_search` tool. It replaces the first burst of `rg` + `ls` + `cat` + `sed -n` calls (our biggest token cost: about 258k tokens of file reads in your chats). |
| **Prompt size breakdown** (`prompt.rs`: tokens per part: AGENTS.md, skills, tools) | **Yes, the idea** | Our "What every engine knows" page shows the same breakdown for each engine. |
| **AGENTS.md snapshot per session** (taken once, so the prompt start stays the same and stays cached) | **Yes, the idea** | The brain is fixed per chat. A change goes in as one small "rules changed" note, never a rewrite of the start. |
| **KV-cache miss monitor** (sees when the cache stopped working) | **Yes, later** | We already record cached tokens. Add a warning when the cache share drops (a cache miss costs about 10× more). |
| **"Hill-climbable" checks** (a todo records how the work was verified and how directly) | **Yes, the idea** | Becomes Slice E (check before "done"). |
| **Swarm file-conflict notice** (tells agent B when agent A edits a file B has read) | **Later** | Useful when a Manager runs workers in parallel. |
| **Memory recall via a paid "decisions" API (Jev)** | **No** | Costs money per call and needs an outside account. We do the same job locally (Needle) or with a cheap model. |
| **Its own Claude/OpenAI OAuth providers** (calls the APIs with your subscription login) | **No** | Risky under the vendors' terms. Opscode keeps running the official `claude`, `codex`, `agy` and `qoder` programs. |
| **Its terminal UI, self-dev mode, 1M lines** | **No** | Opscode already has its own app; taking it would double the code to maintain. |

---

## 3. The architecture

```
          YOUR PROJECT (the files stay as they are)
  AGENTS.md / CLAUDE.md / GEMINI.md        skills (SKILL.md)
  Claude memory notes                      Opscode notes and decisions
                       │
                       ▼
   ┌─────────────────────────────────────────────────┐
   │ opscode-ctx (Rust helper; one small binary)     │
   │  1. Brain compiler: reads all sources, removes  │
   │     duplicates, flags conflicts, builds one     │
   │     short "project brain" (≤2.5k tokens)        │
   │  2. code_search (agentgrep): grep/find/outline/ │
   │     trace in one call, smallest useful answer   │
   │  3. doc_read: PDF/MD/DOCX → outline → section,  │
   │     cached by file hash                         │
   │  4. File watcher: brain and index stay fresh    │
   └─────────────────────────────────────────────────┘
                       │  (local calls, about 5 ms)
                       ▼
   Opscode runtime (Node, as today): sends the same brain and the same tools to
     Claude Code  │  Codex  │  Antigravity  │  Qoder  │  API models
   (each gets it in its own format: system prompt, developer instructions, first
    message, or MCP tools)
```

Key decisions:
1. **One standard file format, many readers.** The source of truth is AGENTS.md + SKILL.md, the open standards. Opscode's brain is a compiled, short view of it. You never write a special Opscode format.
2. **Short brain, details on demand.** Rules go in full. Notes, docs and code are listed with paths, and the engine opens them only when needed. This also helps quality, not just tokens.
3. **Same tools for every engine.** `code_search`, `doc_read`, `ask_user` (built in Slice B) and the browser tools are served through Opscode's tool connection, which all four engines already use. Every engine then searches and reads the same way, so a Claude task and a Codex task see the same information.
4. **A stable start for caching.** The brain and the tool list stay the same during a chat, so providers serve them from cache at about 1/10 of the price.
5. **Measure everything.** The brain's size per engine, the cache share, the tokens per task, and the rule checks.

## 4. Where Rust fits (and where it doesn't)

| Part | Language | Why |
|---|---|---|
| Code search, outline, file walking, watching | **Rust** (agentgrep + `ignore`/`notify` crates) | Called on almost every step; must take milliseconds even on Dealker's 4 repos; one binary like our Swift helpers. |
| Document reader (PDF/DOCX → text) | **Rust** | CPU-heavy; caching keeps it fast. |
| Brain compiler | Rust (in the same binary), **Node first** | Small text work. Node is enough to start; moved into the binary once it exists. |
| Runtime, engines, UI | **Stay Node/TypeScript** | They wait on the network and the models, not on CPU. A rewrite would cost months and gain nothing you'd notice. |
| Small local models (Needle, Mirage) | C library from Cactus, called from the Rust binary | Later (Phase 3), after measurement. |

Speed you'll notice comes from **fewer steps and a smaller context** (each model step takes seconds), not from making Node faster. Rust matters for the tools that run on every step.

---

## 5. Build order

**Step A: Phase 1, adjusted to the standard** (the next build)
1. Brain compiler (Node first): reads AGENTS.md, CLAUDE.md, GEMINI.md, Claude's memory index, Opscode notes and skills. It removes duplicate rules, flags conflicts (like the outdated "no git repo" rule in `dealker-app/CLAUDE.md`), and keeps the size budget.
2. Send it to every engine in that engine's format. Claude Code gets only what it doesn't read by itself.
3. A "What every engine knows" page with token counts per part and a list of conflicts.
4. Optional, with your yes: write a real `AGENTS.md` in each Dealker app (the standard file). Opscode drafts it from the CLAUDE.md files; you review it; Opscode then sets Claude's `instructionFiles` so both are read. After that, every tool outside Opscode reads the same rules too.
5. Skills cleanup (the Godot skills out of Dealker chats), with your yes.
6. "Review with the other engine" button.

**Step B: `opscode-ctx` with agentgrep** (Phase 2 core)
- Copy agentgrep's code into `native/opscode-ctx/` (MIT, notice kept), build it with our native build script, and offer `code_search` to every engine.
- Measure on 5 Dealker tasks: tokens and steps, before and after.
- **This needs your OK:** building third-party code was blocked by the safety check in this session. I read agentgrep's source (MIT; dependencies: clap, regex, ignore, globset, serde) but did not compile or run it. Once you allow it, I build and test it first in a scratch folder.

**Step C: doc_read in the same binary**, and output filtering for builds and tests.

**Step D: small local models** (Needle for picking notes, Mirage for screenshot checks), after measuring them.

---

## 6. What we will not do
- Invent our own rules-file format: the industry already settled on AGENTS.md and SKILL.md.
- Rewrite Opscode in Rust: it gives no speed you'd notice, at months of cost.
- Send everything to every engine: context rot makes that worse, not better.
- Use subscription logins to call model APIs directly (as jcode does): this risks your accounts.
