import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import type { PermissionMode, PermissionOffer, PermissionRule } from "../shared/protocol";
import { policy, type ToolKind } from "./agent/tools";
import { autoAsks, classifyCommand, commandParts, commandWords, isDeploy, isLiveServer, permissionFor, riskOf, toolRisk } from "./engines/safety";
import { ensurePrivateDir, readJson, writeJsonAtomic } from "./jsonFile";
import { commandText, hardFloor, type PermissionRequest } from "./permissionFloor";

export { hardFloor, type PermissionRequest } from "./permissionFloor";

export interface PermissionWorkspace { id: string; root: string; name?: string; store?: PermissionStore }
type Verdict = "allow" | "ask" | "deny";

const DAY = 86400_000;
const prefixMatches = (pattern: string[], words: string[]): boolean => pattern.every((word, i) => words[i] === word);

// Only simple words can become saved executable prefixes. A chained command can use existing
// prefixes, but a single Always button does not grant multiple commands or shell expansions.
function simpleParts(command: string): string[][] {
  if (/[\\$<>(){}`]/.test(command)) return [];
  return commandParts(command).map(commandWords).filter((words) => words.length > 0);
}

const NO_ASK = "(?:don['’]?t|do not) ask(?: me)?|no need to ask|without (?:asking|approval)|no approval needed";
const GRANT_ACTION = "(?:deploy(?:ment)?s?|live[ -]server(?: commands?)?)";
const GRANT_REQUEST = new RegExp(
  `^(?:for (?:this|the) task[, ]+)?(?:please )?(?:${GRANT_ACTION}(?:\\s+(?:is\\s+)?(?:ok(?:ay)?|allowed))?[, ]+(?:${NO_ASK})|(?:${NO_ASK}) (?:for|about) ${GRANT_ACTION})(?=$|[.!;,\\s])`, "i",
);

/** Only a direct instruction from the person can create a grant. */
export function taskGrantAsked(text: string): boolean {
  return GRANT_REQUEST.test(text.trim()) && !/\b(?:unless|but (?:still )?ask|only if|never deploy|do not deploy|don['’]?t deploy)\b/i.test(text);
}

export function taskGrantOnly(text: string): boolean {
  return taskGrantAsked(text) && /^[.!\s]*$/.test(text.trim().replace(GRANT_REQUEST, ""));
}

export class PermissionStore {
  private readonly file: string;
  private rules: PermissionRule[];
  private projects: Record<string, boolean>;
  private readonly approvals: Record<string, { count: number; offered?: boolean }>;

  constructor(private readonly dir: string, private readonly now: () => number = Date.now) {
    this.file = join(dir, "permissions.json");
    const data = readJson(this.file) as { rules?: PermissionRule[]; projects?: Record<string, boolean>; approvals?: Record<string, { count: number; offered?: boolean }> } | undefined;
    this.rules = Array.isArray(data?.rules) ? data.rules.filter((r) => r && Array.isArray(r.pattern) && r.pattern.length &&
      r.pattern.every((w) => typeof w === "string" && w.length > 0) && ["allow", "ask", "forbid"].includes(r.decision) &&
      ["command", "tool", "deploy", "server"].includes(r.target) && typeof r.id === "string" && typeof r.scope === "string" &&
      Array.isArray(r.match) && Array.isArray(r.not_match) && typeof r.created === "string" && Number.isFinite(r.uses)) : [];
    this.projects = data?.projects ?? {};
    this.approvals = data?.approvals ?? {};
    this.pruneExpired();
  }

  private persist(rules = this.rules, projects = this.projects): void {
    ensurePrivateDir(this.dir);
    writeJsonAtomic(this.file, { rules, projects, approvals: this.approvals });
    this.rules = rules;
    this.projects = projects;
  }

  private persistStats(): void {
    // A full disk must not block the current decision or revive an expired grant.
    try { this.persist(); } catch { /* keep stats in memory until a later save */ }
  }

  list(): PermissionRule[] {
    this.pruneExpired();
    return this.rules.map((r) => ({ ...r, pattern: [...r.pattern], match: [...r.match], not_match: [...r.not_match] }));
  }

  private pruneExpired(): void {
    const now = this.now();
    const live = this.rules.filter((r) => !r.expires || Date.parse(r.expires) > now);
    if (live.length === this.rules.length) return;
    this.rules = live;
    this.persistStats();
  }

  delete(id: string): boolean {
    const i = this.rules.findIndex((r) => r.id === id);
    if (i < 0) return false;
    this.persist(this.rules.filter((r) => r.id !== id));
    return true;
  }

  trusted(id: string): boolean { return this.projects[id] === true; }

  setTrusted(id: string, on: boolean): void {
    this.persist(this.rules, { ...this.projects, [id]: on });
  }

  private key(id: string, offer: PermissionOffer): string { return JSON.stringify([id, offer.target, offer.pattern]); }

  offer(workspace: PermissionWorkspace, req: PermissionRequest): PermissionOffer | undefined {
    if (hardFloor(req, workspace.root)) return undefined;
    if (req.profile === "acp" && req.command === undefined && req.kind === req.tool) return undefined;
    const parts = req.command === undefined ? [[req.tool]] : simpleParts(commandText(req.command));
    if (parts.length !== 1 || !parts[0]!.length) return undefined;
    const words = parts[0]!;
    if (req.command !== undefined && (words[0]!.includes("=") ||
        /^(?:sh|bash|zsh|dash|ksh|env|exec|eval|time|timeout|nice|nohup|xargs|command|source|\.)$/.test(basename(words[0]!)))) return undefined;
    const [program = "", sub] = words;
    const script = /^(?:npm|pnpm|yarn|bun)$/.test(basename(program)) && /^(?:run|run-script)$/.test(sub ?? "");
    const compose = basename(program) === "docker" && sub === "compose";
    const pattern = words.slice(0, req.command === undefined ? 1 : script || compose ? 3 : 2);
    if ((script || compose) && pattern.length !== 3) return undefined;
    // Arguments can be paths or data. Only offer a readable, literal executable/subcommand prefix.
    if (!pattern.every((w) => /^[\w./:@+-]+$/.test(w))) return undefined;
    const offer: PermissionOffer = { pattern, target: req.command === undefined ? "tool" : "command",
      label: `Always allow ${pattern.join(" ")} in ${workspace.name ?? workspace.id}`, suggested: false };
    const previous = this.approvals[this.key(workspace.id, offer)];
    if (previous && previous.count >= 2 && !previous.offered) {
      offer.suggested = true;
      previous.offered = true;
      this.persistStats();
    }
    return offer;
  }

  approved(scope: string, offer: PermissionOffer): void {
    const key = this.key(scope, offer);
    const old = this.approvals[key] ?? { count: 0 };
    if (old.count >= 2) return;
    this.approvals[key] = { ...old, count: old.count + 1 };
    this.persistStats();
  }

  save(scope: string, offer: PermissionOffer, source: string, decision: PermissionRule["decision"] = "allow"): PermissionRule {
    const existing = this.rules.find((r) => !r.expires && r.scope === scope && r.target === offer.target &&
      r.pattern.length === offer.pattern.length && prefixMatches(r.pattern, offer.pattern));
    if (existing) {
      const updated = { ...existing, decision, source };
      this.persist(this.rules.map((r) => r === existing ? updated : r));
      return updated;
    }
    const prefix = offer.pattern.join(" ");
    const rule: PermissionRule = { id: randomUUID(), pattern: [...offer.pattern], target: offer.target, decision, scope, source,
      match: [prefix], not_match: [`${prefix}x`], created: new Date(this.now()).toISOString(), last_used: null, uses: 0 };
    this.persist([...this.rules, rule]);
    return rule;
  }

  grant(workspace: PermissionWorkspace, source: string): string {
    const now = this.now();
    const expires = new Date(now + 4 * 3600_000).toISOString();
    const next = this.rules.filter((r) => r.scope !== workspace.id || (r.target !== "deploy" && r.target !== "server"));
    for (const target of ["deploy", "server"] as const) {
      next.push({ id: randomUUID(), target, pattern: [target === "deploy" ? "Deploy commands" : "Live-server commands"],
        decision: "allow", scope: workspace.id, source, match: target === "deploy" ? ["vercel --prod", "npm run deploy"] : ["pm2 restart api", "docker compose up -d"],
        not_match: ["ssh host 'systemctl restart api'", "psql -c 'DROP TABLE orders'"], created: new Date(now).toISOString(), last_used: null, uses: 0, expires });
    }
    this.persist(next);
    const time = new Date(expires).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
    return `Until ${time} in ${workspace.name ?? workspace.id}, deploy and live-server commands are allowed. Database deletes, dropped tables, and SSH changes still ask.`;
  }

  match(workspace: string, req: PermissionRequest): Verdict | undefined {
    this.pruneExpired();
    const parts = req.command === undefined ? [[req.tool]] : simpleParts(commandText(req.command));
    if (!parts.length) return undefined;
    const scoped = this.rules.filter((r) => r.scope === workspace || r.scope === "all");
    const matches = parts.map((words) => {
      const [exe, ...args] = words;
      const program = basename(exe!);
      const line = args.join(" ");
      return scoped.filter((r) => {
        if (req.command === undefined) return r.target === "tool" && r.pattern.length === 1 && r.pattern[0] === exe;
        if (r.target === "command") return prefixMatches(r.pattern, words);
        if (/\b(?:delete|destroy|prune|uninstall|terminate|remove|rm|migrate|migration|rollback)\b|(?:^|\s)(?:--volumes|--remove-orphans|-v)(?:\s|$)/i.test(line)) return false;
        // Some CLI risk patterns include unrelated account and repository changes. The grant only covers deployments.
        if (program === "gh" && !/^release\s+(?:create|upload|edit)\b/.test(line)) return false;
        if (["aws", "az", "gcloud"].includes(program) && !/\b(?:deploy|update-service|update-function-code|rollout)\b/.test(line)) return false;
        if (program === "vercel" && line && !/^(?:-|deploy\b)/.test(line)) return false;
        return r.target === "deploy" ? isDeploy(program, line) : r.target === "server" && isLiveServer(program, line);
      }).sort((a, b) => rank[b.decision] - rank[a.decision] || Number(b.scope === workspace) - Number(a.scope === workspace) || b.pattern.length - a.pattern.length)[0];
    });
    const deny = matches.find((r) => r?.decision === "forbid");
    const ask = matches.find((r) => r?.decision === "ask");
    const allAllowed = matches.every((r) => r?.decision === "allow");
    const used = deny ? [deny] : ask ? [ask] : allAllowed ? matches : [];
    if (used.length) {
      for (const picked of new Set(used)) {
        picked!.uses++;
        picked!.last_used = new Date(this.now()).toISOString();
      }
      this.persistStats();
    }
    return deny ? "deny" : ask || (!allAllowed && matches.some(Boolean)) ? "ask" : allAllowed ? "allow" : undefined;
  }

  cleanupText(workspaceName: (id: string) => string): string {
    const candidates = this.list().flatMap((r) => {
      const reasons = [];
      if (this.now() - Date.parse(r.last_used ?? r.created) >= 30 * DAY) reasons.push("unused for 30 days");
      if (r.target === "command" && r.pattern.length === 1) reasons.push("single-word command prefix");
      return reasons.length ? [`- ${r.pattern.join(" ")} · ${r.decision} · ${r.scope === "all" ? "All projects" : workspaceName(r.scope)} · ${reasons.join(", ")} · rule ${r.id}`] : [];
    });
    return candidates.length ? ["### Permission rules to review", ...candidates].join("\n") : "";
  }
}

const rank = { allow: 0, ask: 1, forbid: 2 } as const;

function fallback(req: PermissionRequest, mode: PermissionMode, root: string | undefined, trusted: boolean): Verdict {
  const { command, tool, kind, profile } = req;
  if (profile === "api") {
    const base = policy(mode, kind as ToolKind);
    if (base === "hide") return "deny";
    if (mode === "auto" && (kind === "command" || kind === "mcp")) {
      return autoAsks(command === undefined ? toolRisk(tool) : riskOf(command, root), trusted) ? "ask" : "allow";
    }
    return base === "auto" ? "allow" : "ask";
  }
  if (profile === "acp") {
    if (mode === "full") return "allow";
    if (command === undefined && ["read", "search", "think"].includes(kind ?? "")) return "allow";
    if (mode === "read") return "deny";
    if (command === undefined && kind !== "execute") {
      if (mode === "auto" && kind !== "delete") return "allow";
      if (mode === "auto_edits" && (kind === "edit" || kind === "fetch")) return "allow";
      return "ask";
    }
  }
  if (profile === "codex" || profile === "acp") {
    if (mode === "read") return command && classifyCommand(command, root, false) === "safe" ? "allow" : "deny";
    if (mode === "full") return "allow";
    if (mode === "auto" && command === undefined && profile === "codex") return "allow";
    if (mode === "auto" && command && !autoAsks(riskOf(command, root), trusted)) return "allow";
    if (mode === "auto_edits" && command && classifyCommand(command, root) === "safe") return "allow";
    return "ask";
  }
  if (mode === "full") return "allow";
  return permissionFor(mode, command === undefined ? tool : "Bash", command === undefined ? req.input ?? {} : { command }, root, trusted);
}

/** Engine adapters supply their tool metadata. The hard floor and saved policy are shared. */
export function decide(request: PermissionRequest, workspace: PermissionWorkspace, mode: PermissionMode, trusted = false): Verdict {
  const req = request.command === undefined ? request : { ...request, command: commandText(request.command) };
  if (hardFloor(req, workspace.root)) return mode === "read" ? "deny" : "ask";
  if (req.kind === "execute" && !req.command?.trim()) return mode === "read" ? "deny" : "ask";
  const self = trusted || workspace.store?.trusted(workspace.id) === true;
  const rule = mode === "read" ? undefined : workspace.store?.match(workspace.id, req);
  if (rule === "deny" || rule === "ask") return rule;
  const base = rule ?? fallback(req, mode, workspace.root, self);
  return req.gate && base !== "deny" ? (req.gate === "auto" ? "allow" : "ask") : base;
}

export function decideForHost(host: Pick<import("./turns").TurnHost, "root" | "mode" | "trusted" | "permissions">, request: PermissionRequest): Verdict {
  return decide(request, host.permissions ?? { id: "", root: host.root }, host.mode(), host.trusted?.());
}
