export interface RestartWork { workers: number; voice: boolean }
export type RestartChoice = "wait" | "now" | "cancel";

export function busy(work: RestartWork): boolean { return work.workers > 0 || work.voice; }

export function restartQuestion({ workers, voice }: RestartWork): string {
  const active = [workers ? `${workers} worker${workers === 1 ? "" : "s"}` : "", voice ? "1 voice session" : ""].filter(Boolean).join(" and ");
  return `${active} ${workers + Number(voice) === 1 ? "is" : "are"} running. Wait until they finish, or restart now and continue them after?`;
}

export const RESTART_WAIT_MS = 30 * 60_000;
export const WAIT_TIMEOUT = "Still working after 30 minutes. Shipping stopped. Press Ship again when ready.";

export async function waitForRestart(o: {
  freeze(ifIdle: boolean): Promise<boolean>;
  choice: RestartChoice;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<boolean> {
  if (o.choice === "cancel") return false;
  if (o.choice === "now") return o.freeze(false);
  const until = Date.now() + (o.timeoutMs ?? RESTART_WAIT_MS);
  for (;;) {
    if (await o.freeze(true)) return true;
    const left = until - Date.now();
    if (left <= 0) throw new Error(WAIT_TIMEOUT);
    await new Promise((resolve) => setTimeout(resolve, Math.min(left, o.pollMs ?? 1000)));
  }
}
