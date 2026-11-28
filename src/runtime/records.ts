// Small measurements shared by the runtime paths. No model or persisted state of their own.
import { unwrapCommand } from "./ledger";

export function approvalPrefix(tool: string, command?: string): string {
  if (!command || !/^(?:Bash|shell|shell_command|command|exec_command|run_command)$/i.test(tool)) return tool;
  const cmd = unwrapCommand(command).replace(/^\s*(?:Run|Execute)\s+/i, "").replace(/^cd\s+\S+\s*&&\s*/, "");
  return cmd.trim().split(/\s+/).slice(0, 2).join(" ") || tool;
}

export class StreamTiming {
  private first?: number;
  private last: number;
  private gap = 0;
  constructor(private readonly sent: number) { this.last = sent; }
  event(now = Date.now(), visible = true): void {
    if (visible) this.first ??= now - this.sent;
    this.gap = Math.max(this.gap, now - this.last);
    this.last = now;
  }
  end(now = Date.now()): { first_ms?: number; longest_gap_ms: number } {
    return { ...(this.first !== undefined ? { first_ms: this.first } : {}), longest_gap_ms: Math.max(this.gap, now - this.last) };
  }
}

export function helperCrashed(code: number | null, signal: string | null): boolean { return code !== 0 || !!signal; }
