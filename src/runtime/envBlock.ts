// A failure of this computer, not of the code: Docker is off, a tool is not installed, the disk is full, the SDK is old,
// there is no emulator. Running the same thing again cannot pass, so Opscode stops after one try and says what to fix.
// The lessons loop learns the same lines (lessons.ts).

import { countsAsFailure } from "./ledger";

export interface Blocker { line: string; fix: string }
export interface Blocked extends Blocker { cmd: string }

const KINDS: { re: RegExp; fix(match: RegExpExecArray): string; key(match: RegExpExecArray): string | undefined }[] = [
  { re: /docker.*(?:not running|cannot connect)|cannot connect.*docker/i, fix: () => "Start Docker, then ask again.", key: () => "docker" },
  {
    // Only the shell's own line (it starts the line): a test that merely prints these words is not a missing tool.
    re: /^(?:[\w./-]+:\s*(?:line \d+:\s*|\d+:\s*)?)?(?:command not found[:\s]+["'`]?([\w.+-]+)?|([\w.+-]+): command not found)/i,
    fix: (m) => `Install ${m[1] ?? m[2] ?? "the missing tool"}, or say where it is.`,
    key: (m) => m[1] ?? m[2],
  },
  { re: /no space left|disk (?:is )?full/i, fix: () => "Free some disk space, then ask again.", key: () => undefined },
  { re: /sdk.*(?:too old|requires|older)/i, fix: () => "Update the SDK to the version in that message.", key: () => undefined },
  { re: /no (?:available )?(?:emulator|device)/i, fix: () => "Start an emulator or connect a device, then ask again.", key: () => undefined },
];

function match(line: string): { blocker: Blocker; key?: string } | undefined {
  for (const kind of KINDS) {
    const m = kind.re.exec(line);
    if (m) return { blocker: { line: line.length > 200 ? `${line.slice(0, 200)}…` : line, fix: kind.fix(m) }, key: kind.key(m) };
  }
  return undefined;
}

/** The first line of a command's output that says this computer is the problem. */
export function envBlocker(output: string): Blocker | undefined {
  for (const raw of output.split("\n")) {
    const found = match(raw.trim());
    if (found) return found.blocker;
  }
  return undefined;
}

interface Ran { cmd: string; ok: boolean; tail: string; at?: string }
const program = (cmd: string): string => cmd.replace(/^\s*(?:cd\s+[^;&]+(?:&&|;)\s*)*(?:\w+=\S+\s+)*/, "").split(/\s+/)[0]?.split("/").pop() ?? "";
const mentions = (cmd: string, word: string): boolean => new RegExp(`(^|[\\s/;&|])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[\\s;&|])`).test(cmd);

/**
 * The environment failure still standing after these commands. A later command that passed with the same tool (found
 * somewhere else, started another way) means it was solved.
 */
export function blockedCommand(commands: readonly Ran[], since = ""): Blocked | undefined {
  const rows = commands.filter((c) => !c.at || c.at >= since);
  for (let i = rows.length - 1; i >= 0; i--) {
    const c = rows[i]!;
    if (c.ok || !countsAsFailure(c)) continue;
    let found: ReturnType<typeof match>;
    for (const raw of c.tail.split("\n")) if ((found = match(raw.trim()))) break;
    if (!found) continue;
    const tool = found.key ?? program(c.cmd);
    if (rows.slice(i + 1).some((later) => later.ok && (later.cmd === c.cmd || (!!tool && mentions(later.cmd, tool))))) continue;
    return { ...found.blocker, cmd: c.cmd };
  }
  return undefined;
}

export const blockedText = (b: Blocker): string => `Blocked: ${b.line.replace(/[.\s]+$/, "")}. Fix: ${b.fix}`;
