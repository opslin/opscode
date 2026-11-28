// Research for the voice agent (voice mode step 7): before it briefs a worker it looks, a little, at the real project: code_find /
// code_outline / code_read (the same read-only tools the chats use, on the named project's folder) and web_search / web_read (the same
// web host the chats use). Everything is capped: a few calls per brief, short output, so voice stays fast.

import type { Tool, ToolCtx } from "../agent/tools";
import { codeTools } from "../codeTools";
import type { ToolScope } from "../turns";
import { webTools, type WebHost } from "../webTools";

/** Research calls (code and web, peek too) the agent may make before it must brief with what it has. */
export const RESEARCH_CAP = 6;
/** The most characters of one code_read the voice agent gets (a screen's relevant part, not a whole file). */
export const READ_CHARS = 5_000;
const FIND_CHARS = 3_500;
const WEB_CHARS = 3_500;

/** One budget per voice session; reset when the person speaks again or a brief goes out. */
export class ResearchBudget {
  used = 0;
  /** Changes on every reset: the tools' per-message memory (code_read repeats, web count) starts again with it. */
  round = 1;
  constructor(readonly cap = RESEARCH_CAP) {}
  reset(): void { this.used = 0; this.round++; }
  /** Takes one call; a sentence to give back instead of running when the budget is gone. */
  take(): string | undefined {
    if (this.used >= this.cap) return `Research limit reached (${this.cap} looks for this brief). Write the brief now with what you have. Say in it what you could not check, and tell the worker to find it first.`;
    this.used++;
    return undefined;
  }
  left(): number { return Math.max(0, this.cap - this.used); }
}

const cut = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n)}\n… (cut: narrow the search, or read a smaller part)` : t);

export interface ResearchOpts {
  budget: ResearchBudget;
  /** The folder of a project named by the agent (its name or id), or the session's project when none is named. */
  rootOf(project?: string): string;
  /** The brain chat of the session (the tools' per-message memory is keyed by it). */
  chatId: string;
  workspaceId: string;
  web?: WebHost;
  /** For the window's animation. */
  used?(tool: string, what: string): void;
}

export function researchTools(o: ResearchOpts): Tool[] {
  // A scope whose "turn" follows the budget's round: the repeat check of code_read and the web call count start again with each round.
  const scope: ToolScope = { workspaceId: o.workspaceId, chatId: o.chatId, mode: () => "read", get turn() { return `voice-${o.budget.round}`; } };
  const project = { type: "string", description: "Which project (a name or id from projects_list). Leave out for the current project." };

  const wrap = (t: Tool, o2: { project: boolean; limit: number; hint: string }): Tool => {
    const schema = t.def.schema as { type: "object"; properties?: Record<string, unknown>; required?: string[] };
    return {
      ...t,
      kind: "chief",
      def: { ...t.def, description: `${t.def.description} ${o2.hint}`, schema: { ...schema, properties: { ...(schema.properties ?? {}), ...(o2.project ? { project } : {}) } } },
      async run(i: Record<string, unknown>, ctx: ToolCtx) {
        const no = o.budget.take();
        if (no) return { output: no, is_error: false };
        let root = ctx.root;
        if (o2.project) {
          try { root = o.rootOf(typeof i.project === "string" && i.project.trim() ? i.project.trim() : undefined); } catch (e) { return { output: e instanceof Error ? e.message : String(e), is_error: true }; }
        }
        o.used?.(t.def.name, String(i.path ?? i.query ?? i.url ?? ""));
        const r = await t.run(i, { ...ctx, root });
        return { ...r, output: `${cut(r.output, o2.limit)}\n(${o.budget.left()} research looks left for this brief)` };
      },
    };
  };

  // These answers are cut shorter after the tool, so a search never counts a line as already shown.
  const code = codeTools(scope, { seen: false }).map((t) => wrap(t, { project: true, limit: t.def.name === "code_read" ? READ_CHARS : FIND_CHARS, hint: "Read-only. Each call counts toward your research limit for this brief: make it count." }));
  const web = o.web ? webTools(scope, o.web).map((t) => wrap(t, { project: false, limit: WEB_CHARS, hint: "Only for outside facts (an API, a library, a price). Counts toward your research limit." })) : [];
  return [...code, ...web];
}
