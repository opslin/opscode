// The skills a Claude Code or Codex chat can use: one line each (name, when to use it, where the
// file is). The AI opens a skill's file only when a task matches, so unused skills cost one line.

export function skillsNote(files: readonly { name: string; description: string; path: string }[]): string {
  if (!files.length) return "";
  return [
    "Skills: short how-to files for common jobs. Match the effort to the task, tokens are costly. A small, clear task: skip the skill files and do one quick check. A big or risky task (several asks, many files, login, money, data, a live server): first read the file of each skill that matches it and follow it (plan-the-work, plus new-project, change-existing-code or fix-bug), and read verify-before-done before you say it is done. Finish the whole task in one go. Stop only for a real blocker or a decision you cannot make yourself, and then ask with ask_user.",
    ...files.map((f) => `- ${f.name}: ${f.description.replace(/\s+/g, " ").slice(0, 200)} (${f.path})`),
  ].join("\n");
}
