// Window errors go to the runtime's journal (docs/self-improve-plan.md, part 1), so the daily report can count them.
// Throttled here (the same message once, at most 10 a minute) and again in the runtime; errors before the runtime is ready are dropped.

const seen = new Set();
let windowStart = 0;
let sent = 0;

/** Starts forwarding window.onerror and unhandled promise rejections. `client()` gives the RPC client when it is ready, else null. */
export function reportWindowErrors(client) {
  const send = (message, stack) => {
    try {
      const c = client();
      if (!c) return;
      const msg = String(message || "unknown error").slice(0, 1000);
      if (seen.has(msg)) return;
      const now = Date.now();
      if (now - windowStart > 60_000) { windowStart = now; sent = 0; }
      if (sent >= 10) return;
      sent++;
      seen.add(msg);
      if (seen.size > 200) seen.clear();
      void c.call("journal.window_error", { message: msg, ...(stack ? { stack: String(stack).slice(0, 4000) } : {}) }).catch(() => {});
    } catch { /* reporting must never cause another error */ }
  };
  window.addEventListener("error", (e) => {
    // A failed <img> or <script> load is an "error" event too, without a message: not a code error.
    if (!e.message && !e.error) return;
    send(e.message || String(e.error), e.error?.stack);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    send(`unhandled rejection: ${r instanceof Error ? r.message : String(r)}`, r instanceof Error ? r.stack : undefined);
  });
}
