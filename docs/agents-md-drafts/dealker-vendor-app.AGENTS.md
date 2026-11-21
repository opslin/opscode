# Dealker Vendor App: agent instructions

The project rules are in `CLAUDE.md` in this folder. Read it first, and follow it. It applies to every coding agent, not only Claude. Rules shared with the customer app are in `../dealker-app/CLAUDE.md`.

In short: test against the real API (ask before any write), never invent endpoints (read `../dealker-backend/src/modules/*`), check every UI change in the iOS Simulator, no EMI, money math comes from the server, and keep `flutter analyze --no-pub` clean.
