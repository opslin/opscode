# Dealker App: agent instructions

The project rules are in `CLAUDE.md` in this folder. Read it first, then `PROGRESS.md`, at the start of every session, and follow it. It applies to every coding agent, not only Claude.

The most important rules, in short (the full text is in `CLAUDE.md`):
- Test against the real API and real data; ask before writing to it.
- Check every UI change in the iOS Simulator against the design image, and say plainly when you could not.
- Real data only; no EMI anywhere; the shown product name is "Dealkr".
- Do not re-architect; do not touch the running Docker stack; never print or commit keys.
