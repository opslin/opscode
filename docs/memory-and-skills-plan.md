# Opscode memory and Opscode skills (2026-11-20)

Goal: every engine inside Opscode (Claude, Codex, Antigravity, Qoder, API models) works on **every project, new or old** like a senior engineer who knows you. It should use few tokens and should not depend on CLAUDE.md or AGENTS.md being there.

---

## Part A: Opscode memory (being built now)

### What exists today
Opscode already has a notes store (`memory.json`). Each note has a title, a body, a scope ("global" or one project), a state (draft or kept) and a pin. **All** kept notes go into every chat, up to 6,000 characters. Nothing writes notes by itself.

### What changes
| | Today | New |
|---|---|---|
| What goes into a chat | All kept notes (up to 6k chars) | **Pinned notes, rules, taste and your hand-written notes always**, then the **few notes that match this message** (ranked by the words they share, field-weighted). The rest are counted, not sent. |
| Kinds of note | Plain text | `rule` (always followed), `taste` (your style), `decision`, `howto` (steps such as server login), `fact` |
| Where a note came from | Unknown | Source: you, or the chat it was learned from, with a date |
| Out-of-date notes | Stay forever | `checked_at` date; notes not checked for 60 days are marked "still true?" in the Knowledge view |
| Learning from chats | Never | Each turn already ends with a task record (decisions and corrections). From it, Opscode **proposes draft notes**. Drafts never go to an engine until you keep them (one tap in the Knowledge view). |
| Taste | Empty | A short **global taste** note, pinned, every project. A first version is offered for you to edit. |

All engines get exactly the same notes for the same message. So knowledge you gave Claude is in Codex's next chat too.

**Why not save everything automatically:** research found that long auto-written rule files make agents slightly worse (stale or wrong facts, and a longer context). Small, checked and relevant beats big.

**Language:** Node (plain JSON plus Markdown text you can read). Ranking a few hundred notes takes under 1 ms. Rust is not needed here; it is planned only for code search.

---

## Part B: Opscode skills (plan; built after Part A)

### What I looked at
- **superpowers** (MIT, on your Mac through Codex): 14 skills, among them brainstorming, writing plans, systematic debugging, test-driven development, verification before completion, and code review. Very good method, but **138 KB (about 35k tokens)** in total, and long per skill (brainstorming alone is 15 KB).
- **jcode:** one skill, `optimization` (measure first, find the real bottleneck, big wins before small ones).
- **Opscode's own:** `fix-bug`, `check-on-screen`, `server-change` (short, in your style), plus the Dealker UI skills.

### The Opscode way
- **Every skill is short:** under about 600 tokens each, written as steps, in plain words.
- **Only a one-line list is always sent** (about 30 tokens per skill). The full skill is opened only when the task matches. Phase 3 can make Needle pick it.
- **Shipped with Opscode, on in every project.** A new project gets the same senior method on its first message.
- Ideas from superpowers and jcode, rewritten short, with credit kept in `THIRD_PARTY_NOTICES.md` (MIT).

### The starter set (global, every project)
| Skill | When | Core steps |
|---|---|---|
| `new-project` | You start a new project | Discuss first (a few questions on the question card); write `GOAL.md`, `PLAN.md`, `PHASES.md`, `STYLE.md`, `PROGRESS.md` in the project; you approve; then build phase by phase |
| `plan-the-work` | A message with several asks, or a big change | Turn every ask into a checklist item; order them; tick each one at the end; nothing silently skipped |
| `change-existing-code` | An upgrade or change in an existing project | Read before writing; follow the patterns already there; reuse; smallest change that does it; no re-architecture unless asked |
| `fix-bug` (upgraded) | A bug or failing test | Reproduce first; find the real cause (not a symptom); one change at a time; a test that fails before and passes after |
| `code-quality` | Writing any non-trivial code | A senior's checklist: clear names, errors handled, edge cases, input checked, no secrets, no dead code, types, small functions |
| `verify-before-done` | Before saying "done" | Build, run tests, open the app, check on screen; show the proof; say plainly what was not checked |
| `review-my-diff` | After a change, before "done" | Read your own diff like a reviewer: bugs, broken rules, missed asks, unrelated changes |
| `performance` (from jcode) | Slow, heavy or costly | Measure first; find the real bottleneck; biggest win first; measure again |
| `update-progress` | At the end of a phase | Update `PROGRESS.md`: done, decisions, what is left |
| `check-on-screen`, `server-change` | as today | as today |

Project skills (like `dealker-ui`) stay per project and are added on top.

### How it reaches every engine
Opscode already sends the skill list to every engine, and they open the file when needed. The starter set simply joins that list for every project.

### How we test it
1. Same first task on a fresh project (for example "make a todo app with login"): Claude and Codex, with and without the starter skills. We compare tokens, steps, whether it planned and verified, and the quality of the code (reviewed by the other engine).
2. Same for one Dealker bug fix.
3. Keep only what helps.
