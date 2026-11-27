import { CONTINUE_AFTER_RESTART, type ResumeStore, type ResumeTurn } from "./resume";
// Chat turns. A turn is one user message and the streamed assistant reply,
// broadcast to every session as `turn.event`:
//   started -> delta* -> completed | interrupted | failed
// One turn may run per workspace at a time.
//
// The Engine interface is the seam for Phase 5 (real agent + providers).
// EchoEngine is a deliberate STUB so the streaming contract can be built and
// tested now. Transcripts are in memory only for this phase.

import { approvalPrefix, StreamTiming } from "./records";
import type { ApprovalEvent } from "./journalTypes";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { isAgentEngine, type AgentEngineId, type ApprovalChoice, type AskAnswer, type AskQuestion, type ChatMessage, type ChatMeta, type PermissionMode, type MessagePart, type RpcNotification, type TurnEvent, type TurnEventType, type Workspace } from "../shared/protocol";
import { fail } from "./rpc";
import type { Tool } from "./agent/tools";
import { attachedNote, resolveAttached } from "./attachments";
import { currentBranch, type BranchHost, type BranchRule } from "./engines/branchGuard";
import { upgradeBrain } from "./upgrade";
import type { SelfChange, SelfChangeWorktree } from "./selfchange";
import type { DeviceGrants } from "./devices/mcp";
import { devicesNote } from "./engines/claude";
import type { ChatStore } from "./chats";
import { countsAsFailure, pathsOf, unwrapCommand, WRITE_TOOLS, type LedgerStore, type LedgerView } from "./ledger";
import { taskGrantAsked, type PermissionRequest, type PermissionStore, type PermissionWorkspace } from "./permissions";
import { riskOf, toolRisk } from "./engines/safety";
import { answerQuestions, formatAnswers, parseQuestions, questionsAsk } from "./handoffTalk";
import { buildPack, gitSummary, planHandoff, recentMessages, tokensOf, type HandoffPlan, BUDGET_STOPPED } from "./handoff";
import { isLimitError, lastModelOn, type AutoSwitch } from "./autoswitch";
import { chooseModel, decide, sizeTier, tierOfModel, type RouteTier } from "./router";
import { applyRule, matchRule } from "./modelRules";
import { buildBrief, specialtyOf } from "./brief";
import { adviceReminder, advisorPick, advisorPrompt, STUCK_AFTER } from "./advisor";
import { blockedCommand, blockedText, envBlocker, type Blocker } from "./envBlock";
import { findingItems, parseFindings, pickReviewer, reviewPrompt, workingDiff, worthReviewing, type ReviewSetting } from "./review";
import { isAuthError } from "./engines/accounts";
import { lowDiskCard } from "./disk";
import { asksIn, missingAsks } from "./asks";
import { forgetShown } from "./codeTools";
import { doneCheck } from "./doneCheck";
import { jot, localDay, recallComplaint, repeatOf, todaysEvents } from "./journal";
import { brainFor } from "./brain";
import { answerMessage, answerText, checkAnswers, parseQuestionBlock, questionSummary, type AskResult } from "./ask";

/** Nobody watches a Manager's worker or an automation's step: a question there is answered at once. */
function defaultNoAsk(chat: ChatMeta | undefined): string | undefined {
  if (chat?.origin) return "Nobody can answer now: this chat is a step of an automation.";
  if (chat?.chief && chat.chief.role !== "home") return "Nobody can answer now: this chat is a Manager's worker. Put the open question in your report.";
  return undefined;
}

/** Added to the message of the person when a Claude Code or Codex chat is close to the fresh-session limit. */
const HANDOVER_ASK = "\n\n(Opscode note: this chat will start a fresh session soon, to keep it fast. Before you finish this reply, save a handover with task_checkpoint: notes = what we are doing and why, the current state, the exact open errors, the files and line ranges that matter, the decisions and the user's preferences, and the next step. Keep it under 3,000 characters.)";

/** Context tokens a plan or fix turn may reach on each Auto level, before it ends between two steps (docs/caching-plan.md, Step 3). */
export const TURN_BUDGET = { saver: 120_000, balanced: 160_000, max: 200_000 } as const;
/** Added to a turn that has a budget, so the record it leaves behind is good enough to continue from. */
const BUDGET_NOTE = "\n\n(Opscode note: keep your task_checkpoint notes current. If this turn's context grows very large, Opscode ends it between steps and the work goes on in a fresh session with a short hand-off.)";
/** Calls that save the work or ask the person (and Opscode's own disk card): a turn over its budget is never ended at one of these. */
const SAVES_OR_ASKS = /(?:^|__)(?:task_checkpoint|ask_user)$|^(?:AskUserQuestion|request_user_input|TodoWrite|disk_space)$/;
const thousands = (n: number): string => `${Math.round(n / 1000)}k`;
const budgetText = (used: number, budget: number, next: string): string => `\n\n_(${BUDGET_STOPPED}: it grew to ${thousands(used)} tokens (limit ${thousands(budget)}). Not done yet: ${next.slice(0, 100)}. The next message goes on in a fresh session. Send "continue" if nothing starts by itself.)_`;

/** Added to a planning message that Opscode will follow with the steps: stop after the plan, and leave a brief for the builder. */
const PLAN_ONLY_NOTE = "\n\n(Opscode note: this message is for planning only. After you save the plan, stop. Do not change code or run builds, deploys or migrations: Opscode sends each step next, on the model that step needs. In the same task_checkpoint, save notes = a brief for whoever builds it: the goal, what you decided and why, what you tried that failed, open questions, the files that matter. Under 3,000 characters.)";
const PLAN_STOPPED = "\n\n_(Opscode ended the planning turn here. The steps are built one by one, each on the model it needs.)_";

/** Whether a tool call starts building: a code file of the project changes, or a command with high risk. A plan document does not count. */
export function startsBuilding(c: { tool: string; summary: string; detail?: string }, root: string): boolean {
  if (WRITE_TOOLS.has(c.tool)) {
    const paths = pathsOf(c.summary);
    return !paths.length || paths.some((p) => !/\.(md|mdx|txt)$/i.test(p) && !p.startsWith("~") && (!isAbsolute(p) || p.startsWith(`${root}/`)));
  }
  if (c.tool === "Bash" || c.tool === "run_command") return riskOf(unwrapCommand(c.detail ?? c.summary.replace(/^Run\s+/, "")), root) === "high";
  return false;
}

/** What a fresh session of the same engine gets besides the record: every message of the person, the last exchanges, the handover note. */
function resetExtras(history: readonly ChatMessage[], handover?: string): { users: string[]; exchanges: { user: string; reply: string }[]; handover?: string } {
  const users = history.filter((m) => m.role === "user" && !m.event).map((m) => m.text);
  const exchanges: { user: string; reply: string }[] = [];
  for (let i = history.length - 1; i >= 1 && exchanges.length < 2; i--) {
    const a = history[i]!;
    const u = history[i - 1]!;
    if (a.role === "assistant" && u.role === "user" && !u.event && a.text.trim()) exchanges.unshift({ user: u.text, reply: a.text });
  }
  return { users, exchanges, ...(handover ? { handover } : {}) };
}

/** How often a running turn checks free disk space. */
const DISK_CHECK_MS = Number(process.env.OPSCODE_DISK_CHECK_MS) || 10 * 60_000;

export interface EngineInput {
  text: string;
  /** Absolute paths of reference images inside the project (engines that can see images attach them). */
  images?: string[];
  history: readonly ChatMessage[];
  signal: AbortSignal;
  /**
   * Set when this turn takes over from another engine (H3). `text` is the pack with the user's recent
   * words; `bare` is the same without them, for an engine that gets `messages` as real history (Codex).
   * The engine delivers it and calls host.handoffSent(); it then skips the old priorContext text.
   */
  handoff?: { kind: "full" | "update"; text: string; bare: string; messages: { role: "user" | "assistant"; text: string }[] };
}

/** What an engine can do besides streaming text: run tools and ask for approval. */
export interface TurnHost {
  recordApproval?(tool: string, command: string | undefined, decision: ApprovalEvent["decision"], who: ApprovalEvent["who"]): void;
  /** Absolute, verified project root. */
  root: string;
  workspaceName: string;
  permissions?: PermissionWorkspace;
  /** Notes to put in the system prompt ("" when none or memory is off). */
  memory: string;
  /** Recalled note lines this chat has not been given yet; delivered in the user message. */
  memoryNew?: string;
  /** The chat's permission mode right now (it can change mid-turn). */
  mode(): PermissionMode;
  /** Auto mode only: the person said "decide yourself" (voice mode), so only high-risk steps ask (engines/safety.ts autoAsks). */
  trusted?(): boolean;
  /** Tools beyond the built-ins (MCP servers). */
  extraTools: Tool[];
  saveNote(title: string, body: string): void;
  /** Skills this chat can use, and their steps by name. */
  skills: { name: string; description: string }[];
  /** The same skills with their files, for Claude Code and Codex (they open a skill's file when a task matches). */
  skillFiles: { name: string; description: string; path: string }[];
  readSkill(name: string): string | undefined;
  /** Sub-agents this chat can hand tasks to, and one's definition by name. */
  agents: { name: string; description: string }[];
  getAgent(name: string): { name: string; access: "read" | "edit" | "full"; body: string } | undefined;
  toolStart(call: { permissionRequest?: PermissionRequest; call_id: string; tool: string; summary: string; detail?: string; choices?: ApprovalChoice[] }, needsApproval: boolean): void;
  /** For engines that ask after a tool card is already shown: marks it awaiting approval, then resolves with the decision. */
  askApproval(callId: string, card?: { summary?: string; detail?: string; choices?: ApprovalChoice[]; permissionRequest?: PermissionRequest }): Promise<boolean>;
  failApproval?(callId: string): void;
  /** The choice the person picked on the last card that offered choices (undefined: none offered). */
  choiceOf?(callId: string): string | undefined;
  /** The project's branch rule, for engines that guard branch creation (engines/branchGuard.ts). */
  branch?: BranchHost;
  /** The Upgrade chat: commands that install, package, restart Opscode or write under /Applications are refused (upgrade.ts shipBlocked). */
  noShip?: boolean;
  /** Asks about creating a new git branch with the branch card; the answer may ask to remember it. */
  askBranch?(callId: string, info: { names: string[]; current: string }): Promise<{ allow: boolean; remember?: "allow" | "current" }>;
  /** The chat this turn belongs to (engine, model, effort, the engine's session). */
  chat: import("../shared/protocol").ChatMeta;
  /** The account this turn runs on (Claude Code / Codex): "default" is the Mac's own sign-in. */
  account?: string;
  /** Limits Opscode sets on the engine itself (Codex): the most one tool output may add, and the context size where it compacts itself. */
  limits?: { toolOutputTokens: number; compactTokens: number };
  /** The project brain for this engine: what it should know that it does not read by itself (rules, notes, taste). */
  brain?: { text: string; version: string; tokens: number };
  /** Saves the engine's session id and token usage on the chat. */
  setEngineState(patch: { brain?: string; engine_session?: string; usage?: import("../shared/protocol").ChatUsage; connectors?: import("../shared/protocol").ChatConnector[] }): void;
  /** Resolves with the user's decision; false if denied or the turn is stopped. */
  approve(callId: string): Promise<boolean>;
  /** Turns the call's card into a question card and waits for the person's answer (skipped when nobody can answer or the turn stops). */
  askUser?(callId: string, questions: AskQuestion[], card?: { tool?: string; summary?: string }): Promise<AskResult>;
  /** Set for a Chief's own chat: its prompt and its only tools (MCP endpoint for Claude Code). */
  chief?: ChiefBrain;
  /** Device tools (browser) for engines that run outside the runtime (MCP over HTTP, this turn's token). */
  devices?: { url: string; token: string; note: string; describe(name: string, input: Record<string, unknown>): { summary: string; detail?: string } | undefined };
  toolEnd(callId: string, r: { output: string; is_error: boolean; denied?: boolean; authoritative?: boolean }): void;
  /** The engine's own plan changed (Codex turn/plan/updated, Claude TodoWrite): kept in the task ledger. */
  planUpdated?(steps: { step: string; status: unknown }[], explanation?: string): void;
  log?(line: string): void;
  /** The size of the context at the engine's latest request, as it reports it while the turn runs (Claude Code, Codex). */
  contextUsed?(tokens: number): void;
  /** The engine delivered input.handoff: how, and how many characters. */
  handoffSent?(via: "inject" | "message", chars: number): void;
}

export interface ChiefBrain {
  system: string;
  tools: Tool[];
  /** Where Claude Code reaches the same tools (MCP over HTTP, this turn's token). */
  mcp: { url: string; token: string };
}

export interface Engine {
  readonly id: string;
  /** Streams the reply through emit(); resolves when done or aborted. */
  run(input: EngineInput, emit: (delta: string) => void, host: TurnHost): Promise<void>;
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

/** STUB engine: streams the user's text back, word by word. */
export class EchoEngine implements Engine {
  readonly id = "echo";
  constructor(private readonly delayMs = 15) {}
  async run({ text, signal }: EngineInput, emit: (delta: string) => void): Promise<void> {
    const reply = `Echo (no provider is set up — add one in Settings): ${text}`;
    for (const piece of reply.split(/(\s+)/)) {
      if (!piece) continue;
      await sleep(this.delayMs, signal);
      if (signal.aborted) return;
      emit(piece);
    }
  }
}

/** The person's words for how a stuck fix is helped, kept with the route so the turn can run it. */
interface Advise { model: string; effort: string; label: string; step: string }

interface Running {
  turnId: string;
  /** Skills this turn read, installed or was told to use. */
  skills: Set<string>;
  /** Commands that failed because of this computer (Docker off, tool missing): running one again cannot pass. */
  envFailed: Map<string, Blocker>;
  /** Set when Opscode ended the turn instead of letting such a command run again. */
  envStop?: Blocker;
  envStopCall?: string;
  resume?: ResumeTurn;
  activeTools: Set<string>;
  sentMs: number;
  decider?: ApprovalEvent["who"];
  approvalFailed?: boolean;
  controller: AbortController;
  /** Pending approval decisions by call id. */
  approvals: Map<string, (allowed: boolean, remember?: "allow" | "current") => void>;
  permissionRequests: Map<string, PermissionRequest>;
  /** What the person asked to remember with a branch answer, by call id. */
  remembered: Map<string, "allow" | "current">;
  /** Which of a card's choices the person picked, by call id. */
  chosen: Map<string, string>;
  /** The choices each open card offered, by call id (only these ids are accepted). */
  offered: Map<string, ApprovalChoice[]>;
  /** Open question cards by call id. */
  questions: Map<string, { questions: AskQuestion[]; resolve: (r: AskResult) => void }>;
  /** The context tokens this plan or fix turn may reach (0 or unset: no limit), the latest the engine reported, and the
   *  size that passed the limit. */
  budget?: number;
  context?: number;
  over?: number;
  /** Set when Opscode ended the turn there: the call that was not run (its card keeps Opscode's words). */
  budgetStop?: { call: string };
  /** What the call that was not run would have done. */
  budgetNext?: string;
  /** A planning turn of an Auto chat: once the plan is saved, the first building call ends it. */
  planTurn?: boolean;
  planSaved?: boolean;
  planStopped?: boolean;
  /** The call that ended it: the engine's own "denied" answer must not rewrite its card. */
  planStopCall?: string;
}

/** A question card shown after a turn ended (an agent that asked in its reply): its answer starts the next turn. */
interface LateCard { turnId: string; chatId: string; workspaceId: string; questions: AskQuestion[] }

export interface TurnDeps {
  resume?: ResumeStore;
  permissions?: PermissionStore;
  lessons?: import("./lessons").LessonStore;
  lessonsOn?(): boolean;
  /** Chosen per turn from the chat's engine, so a change applies to the next message. */
  engine(chat: ChatMeta): Engine;
  workspace(id: string): Workspace | undefined;
  chats: ChatStore;
  defaultMode(): PermissionMode;
  /** Memory notes for the prompt, and a way for the agent to save a draft. */
  memory?: {
    enabled?(): boolean;
    /** The notes a chat is given; with a query, pinned notes, rules and taste plus the ones that match the message best. */
    prompt(workspaceId: string, query?: string): string;
    stable?(workspaceId: string): string;
    saveDraft(workspaceId: string, title: string, body: string): void;
    /** A rule the person stated in their message ("from now on…") becomes a draft note to keep or forget. */
    learn?(workspaceId: string, chatId: string, text: string): void;
  };
  skills?: { catalog(workspaceId: string): { name: string; description: string }[]; read(workspaceId: string, name: string): string | undefined; files?(workspaceId: string): { name: string; description: string; path: string }[] };
  agents?: { catalog(workspaceId: string): { name: string; description: string }[]; get(workspaceId: string, name: string): { name: string; access: "read" | "edit" | "full"; body: string } | undefined };
  /** Extra tools (e.g. MCP, browser), resolved per turn for the built-in agent. */
  extraTools?: (scope: ToolScope) => Promise<Tool[]>;
  /** Device tools offered to outside engines (Claude Code, Codex) over MCP; none when no device is available. */
  devices?: { tools(scope: ToolScope): Tool[]; grants: DeviceGrants; url(): string };
  rootOf(w: Workspace): string;
  selfChange?: SelfChange;
  /** The reply when a message typed in an Upgrade chat is one Opscode handles itself (lesson / rule cleanup). */
  localReply?(chatId: string, text: string): string | undefined;
  broadcast(n: RpcNotification): void;
  /** Sees every turn event (the Chief follows its workers this way). */
  observe?(ev: TurnEvent): void;
  /** A Chief's prompt and tools for a turn in its own chat; called once per turn. */
  chiefBrain?(chat: ChatMeta, turnId: string): ChiefBrain | undefined;
  /** Per-project branch rules (ask / stay on the current branch / allow new ones). */
  branches?: { get(workspaceId: string): BranchRule; set(workspaceId: string, rule: BranchRule): void };
  /** A chat's turn ended (any way): the place to remove skills it installed for that task. */
  turnEnded?(chatId: string): void;
  /** A chat was deleted. */
  chatDeleted?(chatId: string): void;
  /** The project brain of a folder (rules files, notes, taste); built from the files each turn. */
  brainSource?(root: string): import("./brain").Brain;
  /** Tokens of context after which a Claude Code or Codex chat starts a fresh session (0 = off). */
  freshSessionTokens?(): number;
  /** The most tokens one tool output may add to a Codex context (0 = Codex's own default). */
  toolOutputTokens?(): number;
  /** How many times Opscode asks an engine to continue after a reply that left plan steps open (0 = never). */
  autoContinue?(): number;
  /** Whether the done check runs when a reply ends. */
  doneCheckOn?(): boolean;
  /** Whether a second model (the other family) reviews finished work: off, auto (Auto chats) or always. */
  secondReview?(): ReviewSetting;
  /** Why nobody can answer a question card in this chat right now (a reason), or undefined when the person can. */
  noAsk?(chat: ChatMeta): string | undefined;
  /** The task ledger (what happened in each chat, kept by Opscode for hand-offs between engines). */
  ledger?: LedgerStore;
  /** H4: move a chat to the other engine when one runs out of its plan limit. */
  autoSwitch?: AutoSwitch;
  /** Auto model (docs/routing-plan.md): the Codex models this Mac has, and whether the plan's Opus window is nearly full. */
  autoModel?: { codexModelIds(): string[]; opusBlocked(): boolean; codexInstalled?(): boolean; claudeOut?(): boolean };
  /** One skills.sh search before a specialised step: the line for the worker's brief (skillFinder.suggest). */
  skillSearch?(term: string, workspaceId: string): Promise<{ line: string; name?: string } | undefined>;
  skillUsed?(name: string): void;
  /** A worker another agent briefs (voice mode): its first message gets a skill line too. */
  briefedWorker?(chat: ChatMeta): boolean;
  /** Which account a chat runs on (Claude Code / Codex), and what to do when a failure says "sign in again". */
  accounts?: { resolve(engine: AgentEngineId, chat: ChatMeta): string; touch(engine: AgentEngineId, id: string): void; authFailed(engine: AgentEngineId, id: string): void };
  log(line: string): void;
}

/** Which chat a turn's tools act for. */
export interface ToolScope {
  workspaceId: string;
  chatId: string;
  mode(): PermissionMode;
  /** The message (turn) these tools belong to. */
  turn?: string;
  /** The engine session that keeps tool results between messages (Claude Code, Codex); undefined for the built-in agent. */
  readonly session?: string;
  upgrade?: { repo: string; worktree?: SelfChangeWorktree; start(short: string): SelfChangeWorktree };
}

/** Added to a message Auto sends to the strongest model to make a plan (docs/routing-plan.md, R2): what the build steps need to know. */
export const PLAN_NOTE = "\n\n(When you plan, save it with task_checkpoint and give every step: size = hard, normal or chore; done_when = how to check it; risks = what can go wrong (bad input, empty data, errors, no permission), only those that apply. Keep steps small.)";

/** Tools that run a command, whatever the engine calls them. */
const isCommandTool = (tool: string): boolean => /^(?:Bash|shell|run_command|exec_command|shell_command)$/i.test(tool);
const commandKey = (cmd: string): string => cmd.trim().replace(/\s+/g, " ");

/** The built-in agent's last words when it stops at its step limit (agent.ts). */
const STEP_LIMIT = /_\(Stopped after \d+ steps/;
/** An approval that waited longer than this is a journal event. */
const APPROVAL_WAIT_MS = 2 * 60_000;

export class TurnManager {
  private restarting = false;
  private readonly running = new Map<string, Running>(); // by chat
  private readonly known = new Map<string, string>(); // turn -> chat
  /** Chats whose person said "decide yourself" (voice mode): in auto mode only high-risk steps ask. */
  private readonly trustedChats = new Set<string>();

  /** Voice mode's "allow it yourself": in auto mode, medium-risk steps of this chat stop asking. */
  setTrusted(chatId: string, on: boolean): void { if (on) this.trustedChats.add(chatId); else this.trustedChats.delete(chatId); }
  private readonly done = new Map<string, { status: string; text: string; error?: string }>();
  /** Note lines each chat was already given (so a session-keeping engine never gets the same note twice). */
  private readonly givenLessons = new Map<string, Set<string>>();
  private readonly fixedNotes = new Map<string, string>();
  private readonly givenNotes = new Map<string, Set<string>>();
  /** Auto-continues of a chat since the person's last message: how many, and the done steps at the last one. */
  private readonly autoContinues = new Map<string, { n: number; done: number }>();
  /** The chats Auto ran on Opus today (a level allows only so many a day). */
  private opusDay = { day: "", chats: new Set<string>() };
  /** The running turn's way to show a plan update, by chat. */
  private readonly planSinks = new Map<string, (plan: { steps: import("./ledger").PlanStep[]; by: string }) => void>();
  /** Question cards from ended turns, by call id. */
  private readonly late = new Map<string, LateCard>();
  private readonly waiters = new Map<string, ((r: { status: string; text: string; error?: string }) => void)[]>();

  /** Resolves when the turn ends: completed, failed or interrupted, with the reply text. */
  whenDone(turnId: string): Promise<{ status: string; text: string; error?: string }> {
    const d = this.done.get(turnId);
    if (d) return Promise.resolve(d);
    return new Promise((resolve) => this.waiters.set(turnId, [...(this.waiters.get(turnId) ?? []), resolve]));
  }

  isRunning(chatId: string): boolean { return this.running.has(chatId); }

  constructor(private readonly deps: TurnDeps) {
    // A plan set for a chat that is working now (by the engine itself or by task_checkpoint) reaches the screen.
    if (deps.ledger) deps.ledger.onPlan = (chatId, plan) => this.planSinks.get(chatId)?.(plan);
  }

  pauseForRestart(on: boolean): void { this.restarting = on; }

  private saveResume(f: (store: ResumeStore) => void): void {
    try { if (this.deps.resume) f(this.deps.resume); }
    catch (e) { this.deps.log(`resume notes: ${String(e)}`); }
  }

  resumeCutTurns(): void {
    for (const note of this.deps.resume?.pendingTurns() ?? []) {
      if (this.running.has(note.chatId)) continue;
      const chat = this.deps.chats.get(note.chatId);
      const old = chat && this.deps.chats.transcript(chat.id).find((m) => m.turn_id === note.turnId && m.role === "assistant");
      // A Conductor's workers and automation steps are restarted (or marked stopped) by their owner. Resuming them here too would run the work twice.
      const owned = !!chat?.origin || (!!chat?.chief && chat.chief.role !== "home");
      if (!chat || chat.review || chat.voice || owned || (old && (old.status === "complete" || old.status === "failed"))) {
        this.saveResume((store) => store.finish(note.chatId, note.turnId));
        continue;
      }
      this.led((ledger) => {
        if (ledger.get(chat.id)?.turns.some((turn) => turn.turn_id === note.turnId && turn.status === "running")) {
          ledger.turnEnd(chat.id, { turn_id: note.turnId, status: "interrupted", reply: old?.text ?? "" });
        }
      });
      for (const part of old?.parts ?? []) {
        if (part.kind !== "tool") continue;
        if (part.status === "awaiting_answer") { part.status = "done"; part.skipped = true; }
        else if (part.status === "running" || part.status === "awaiting_approval") part.status = "error";
      }
      if (!note.resumed) {
        try {
          // An outside engine without a saved session knows nothing about the work: tell it what was asked. The built-in
          // agent reads the chat history, so it needs that only when the message itself was not saved.
          const knows = !!note.session || (!isAgentEngine(note.engine) && this.deps.chats.transcript(chat.id).some((m) => m.turn_id === note.turnId && m.role === "user"));
          const engineText = knows ? undefined : `${CONTINUE_AFTER_RESTART}\n\nPrevious message: ${note.lastMessage}`;
          this.submit(chat.workspace_id, chat.id, CONTINUE_AFTER_RESTART, { event: true, resume: note, engineText });
          continue;
        } catch (e) { this.deps.log(`resume ${chat.id}: ${String(e)}`); }
      }
      this.restartNotice(chat.id, "Stopped by a restart.", `restart-${note.turnId}`);
      this.saveResume((store) => store.finish(note.chatId, note.turnId));
    }
  }

  restartNotice(chatId: string, text: string, id: string): void {
    const messages = this.deps.chats.transcript(chatId);
    if (messages.some((m) => m.turn_id === id)) return;
    const message: ChatMessage = { role: "assistant", turn_id: id, text, status: "complete", event: true };
    messages.push(message);
    this.deps.chats.save(chatId);
    this.deps.chats.flush();
    this.deps.broadcast({ method: "chat.restart_notice", params: { chat_id: chatId, workspace_id: this.deps.chats.get(chatId)?.workspace_id, message } });
    this.chatsChanged();
  }

  /** Ledger updates never break a turn. */
  private led(f: (l: LedgerStore) => void): void {
    const l = this.deps.ledger;
    if (!l) return;
    try { f(l); } catch (e) { this.deps.log(`ledger: ${e instanceof Error ? e.message : String(e)}`); }
  }

  /** The chat's task ledger, or undefined when nothing has happened in it yet. */
  ledger(chatId: string): LedgerView | undefined {
    return this.deps.ledger?.get(chatId);
  }

  private chatsChanged(): void {
    this.deps.broadcast({ method: "chat.changed", params: { chats: this.deps.chats.list() } });
  }

  /**
   * Starts a turn. Without chat_id it continues the project's most recent chat
   * (creating one if there is none).
   */
  submit(workspaceId: string, chatId: string | undefined, text: string, opts: { fromPerson?: boolean; engineText?: string; event?: boolean; images?: string[]; attachments?: string[]; attachNote?: string; limitFrom?: string; requestId?: string; routeSteps?: import("./ledger").PlanStep[]; resume?: ResumeTurn } = {}): { turn_id: string; chat_id: string; engine: string } {
    if (this.restarting) throw fail.conflict("Opscode is restarting.");
    const sentMs = Date.now();
    const workspace = this.deps.workspace(workspaceId);
    if (!workspace) throw fail.notFound("no such workspace");
    let chat: ChatMeta | undefined;
    if (chatId !== undefined) {
      chat = this.deps.chats.get(chatId);
      if (!chat || chat.workspace_id !== workspaceId) throw fail.notFound("no such chat");
    } else {
      chat = this.deps.chats.latest(workspaceId) ?? this.deps.chats.create(workspaceId, this.deps.defaultMode());
    }
    const requestHash = opts.requestId ? createHash("sha256").update(JSON.stringify([text, opts.attachments ?? []])).digest("hex") : undefined;
    if (opts.requestId) {
      const prior = this.deps.chats.transcript(chat.id).find((message) => message.role === "user" && message.request_id === opts.requestId);
      if (prior) {
        if (prior.request_hash !== requestHash) throw fail.conflict("This request was already used for a different message.");
        return { turn_id: prior.turn_id, chat_id: chat.id, engine: chat.engine ?? "api" };
      }
    }
    if (this.running.has(chat.id)) throw fail.conflict("a turn is already running in this chat");
    // "Delete that lesson" typed in the Upgrade chat: Opscode does it itself, with no model.
    if (opts.fromPerson && !opts.event && chat.upgrade && !opts.attachments?.length) {
      let done: string | undefined;
      try { done = this.deps.localReply?.(chat.id, text); }
      catch (e) { done = `I could not delete it. ${e instanceof Error ? e.message : String(e)}`; }
      if (done !== undefined) return this.localTurn(chat, text, done, opts.requestId, requestHash);
    }
    const repo = this.deps.rootOf(workspace); // throws if the folder vanished or was swapped
    const upgrade = chat.upgrade && this.deps.selfChange ? { repo, worktree: this.deps.selfChange.get(repo, chat.id) } : undefined;
    const root = upgrade?.worktree?.path ?? repo;
    // H4: the chat's engine is already at its plan limit: this turn starts on the other engine.
    let limitFrom = opts.limitFrom;
    if (!opts.event && !limitFrom) {
      try {
        const to = this.deps.autoSwitch?.beforeTurn(chat);
        if (to && chat.engine) {
          limitFrom = chat.engine;
          chat = this.switchEngine(chat, to);
        }
      } catch (e) { this.deps.log(`auto-switch check failed: ${String(e)}`); }
    }
    // Learned before routing, so a message that states a rule ("backend: Sonnet") is already routed by it.
    // Not a worker the voice agent briefs: its messages are the agent's brief, not the person's own words.
    if (!opts.event && !chat.chief && !chat.origin && !chat.voice && !this.deps.briefedWorker?.(chat)) {
      try { if (this.deps.lessonsOn?.() ?? true) this.deps.lessons?.learn(workspaceId, chat.id, text); this.deps.memory?.learn?.(workspaceId, chat.id, text); } catch (e) { this.deps.log(`memory learn failed: ${String(e)}`); }
    }
    // Auto model: pick the model for this message (a switch costs one uncached re-read, so it happens at most once, here).
    let routePart: Extract<MessagePart, { kind: "route" }> | undefined;
    let routeFresh = false;
    let planNote = "";
    let advise: Advise | undefined;
    if (chat.auto && (!opts.event || opts.routeSteps?.length) && !limitFrom && !chat.chief && !chat.origin && !chat.voice && (chat.engine === "claude-code" || chat.engine === "codex")) {
      try { const r = this.routeAuto(chat, text, opts.routeSteps); chat = r.chat; routePart = r.part; routeFresh = r.fresh; advise = r.advise; planNote = r.part.role === "plan" ? PLAN_NOTE : ""; } catch (e) { this.deps.log(`auto model failed: ${String(e)}`); }
    }
    // Planning only: when Opscode will send the steps itself (auto-continue on), the planning model stops after the plan.
    const planTurn = routePart?.role === "plan" && !chat.upgrade && (this.deps.autoContinue?.() ?? 0) > 0;
    if (planTurn) planNote += PLAN_ONLY_NOTE;
    // A plan or fix turn of an Auto chat has a context limit by level. Not when fresh sessions are off, and not for the chats
    // the between-message fresh session leaves alone.
    const budget = chat.auto && (routePart?.role === "plan" || routePart?.role === "fix") && !chat.upgrade && !chat.chief && !chat.origin && !chat.voice && !chat.review
      && this.deps.ledger && (this.deps.freshSessionTokens?.() ?? 0) > 0 ? TURN_BUDGET[chat.auto.level] : 0;
    if (budget) planNote += BUDGET_NOTE;
    // The account this chat runs on is pinned on its first message with an engine and kept: later switches of the
    // active account apply to new chats only.
    const eng = chat.engine;
    if (this.deps.accounts && isAgentEngine(eng)) {
      try {
        const acct = this.deps.accounts.resolve(eng, chat);
        if (chat.accounts?.[eng] !== acct) chat = this.deps.chats.pinAccount(chat.id, eng, acct) ?? chat;
        this.deps.accounts.touch(eng, acct);
      } catch (e) { this.deps.log(`account pin failed: ${String(e)}`); }
    }
    if (opts.resume) {
      if (opts.resume.engine !== this.deps.engine(chat).id || opts.resume.model !== chat.model) throw new Error("The saved engine or model changed.");
      if (opts.resume.session) chat = this.deps.chats.setEngineState(chat.id, { engine_session: opts.resume.session }) ?? chat;
    }
    const engine = this.deps.engine(chat);

    const turnId = randomUUID();
    const controller = new AbortController();
    const attached = opts.attachments?.length ? resolveAttached(root, opts.attachments) : [];
    const transcript = this.deps.chats.transcript(chat.id);
    // Spoken lines of voice mode are for the screen only: no engine reads them as history.
    const history = transcript.filter((m) => !m.voice && !m.worker);
    // Journal: the person said the same thing again (close to one of their last 5 messages, or "again", "phir se", "नहीं"…).
    // Not for a voice agent's worker: its messages are the agent's briefs (the person's own words are checked in voice mode).
    if (!opts.event && !chat.chief && !chat.origin && !chat.voice && !chat.review && !this.deps.noAsk?.(chat)) {
      try {
        const rp = repeatOf(text, history.filter((m) => m.role === "user" && !m.event).slice(-5).map((m) => m.text));
        if (rp) jot({ kind: "repeat", workspace_id: workspaceId, chat_id: chat.id, turn_id: turnId, text, ...rp });
      } catch { /* the journal never breaks a message */ }
    }
    transcript.push({ role: "user", text, turn_id: turnId, status: "complete", ...(opts.requestId ? { request_id: opts.requestId, request_hash: requestHash } : {}), ...(opts.event ? { event: true } : {}), ...(attached.length ? { attachments: attached.map((a) => ({ path: a.path, name: a.name, kind: a.kind, ...(a.files !== undefined ? { files: a.files } : {}), ...(a.ref ? { ref: true } : {}) })) } : {}) });
    const reply: ChatMessage = { role: "assistant", text: "", turn_id: turnId, status: "streaming", parts: routePart ? [routePart] : [] };
    if (opts.resume) {
      reply.text = "Continuing…\n\n";
      reply.parts?.push({ kind: "text", text: reply.text });
    }
    transcript.push(reply);
    const keep = this.deps.chats.historyMax(chat.id);
    if (transcript.length > keep) {
      transcript.splice(0, transcript.length - keep);
    }
    this.deps.chats.touch(chat.id, opts.event ? undefined : text);
    if (!opts.event) { this.autoContinues.delete(chat.id); this.pendingContinues.delete(chat.id); }
    this.deps.chats.save(chat.id);
    const started = chat;
    // A hand-off: the chat's last turn was by another engine (decided before this turn is recorded).
    let handoff: HandoffPlan | null = null;
    try { handoff = !opts.resume && this.deps.ledger ? planHandoff(this.deps.ledger.get(chat.id), engine.id, !!chat.engine_session) : null; } catch (e) { this.deps.log(`hand-off check failed: ${String(e)}`); }
    let handoverAsk = false;
    // A long session costs more with every step and gets less accurate: past the limit, the next message starts a fresh
    // engine session with the hand-off pack (docs/master-plan.md, Phase 2). Only between messages, only Claude Code and
    // Codex (they report their context), never after a turn that stopped half way, never for runtime-written messages, and not for
    // a Chief, its workers (a Conductor already starts a fresh worker when one gets big), automation steps or the voice agent.
    try {
      const limit = this.deps.freshSessionTokens?.() ?? 0;
      const used = chat.usage?.context_tokens ?? 0;
      const l = this.deps.ledger?.get(chat.id);
      const lastOk = l?.turns.filter((x) => x.status !== "running").at(-1)?.status === "complete";
      // A plan or fix turn passed its budget: this message goes on in a fresh session, also when Opscode wrote it.
      const over = chat.fresh_next;
      if (!opts.resume && limit > 0 && over && over.engine === engine.id && this.deps.ledger) {
        const plan = planHandoff(l, engine.id, true, { context: over.context });
        if (plan) {
          handoff = plan;
          chat = this.deps.chats.forgetSession(chat.id) ?? chat;
          this.deps.log(`fresh session for chat ${chat.id}: the last turn passed its budget at ${over.context} tokens`);
        }
      }
      // Close to the limit (from 80%): ask the engine, in this message, to save a handover note before the reset.
      if (!handoff && !opts.event && !chat.chief && !chat.origin && !chat.voice && limit > 0 && used >= limit * 0.8 && used < limit && chat.engine_session && (engine.id === "claude-code" || engine.id === "codex")) handoverAsk = true;
      // A plan or fix message whose session is already past its budget starts fresh too: it would be ended at its first step.
      const wantsFresh = (!opts.event && (used >= limit || routeFresh)) || (budget > 0 && used >= budget);
      if (!handoff && wantsFresh && !chat.chief && !chat.origin && !chat.voice && limit > 0 && chat.engine_session && (engine.id === "claude-code" || engine.id === "codex") && lastOk && this.deps.ledger) {
        const plan = planHandoff(l, engine.id, true, { context: used });
        if (plan) {
          handoff = plan;
          chat = this.deps.chats.forgetSession(chat.id) ?? chat;
          this.deps.log(`fresh session for chat ${chat.id}: context was ${used} tokens (limit ${limit})`);
        }
      }
    } catch (e) { this.deps.log(`fresh-session check failed: ${String(e)}`); }
    this.led((l) => l.turnStart(started.id, { turn_id: turnId, engine: engine.id, ...(started.model ? { model: started.model } : {}), ...(started.effort ? { effort: started.effort } : {}), text, root, ...(opts.event ? { event: true } : {}) }));
    this.chatsChanged();

    const running: Running = { turnId, sentMs, controller, skills: new Set(), envFailed: new Map(), activeTools: new Set(), approvals: new Map(), permissionRequests: new Map(), remembered: new Map(), chosen: new Map(), offered: new Map(), questions: new Map(), ...(planTurn ? { planTurn: true } : {}), ...(budget ? { budget } : {}), ...(chat.usage?.context_tokens ? { context: chat.usage.context_tokens } : {}) };
    // Stopping a turn denies anything still waiting for approval, and closes open questions.
    controller.signal.addEventListener("abort", () => {
      for (const resolve of running.approvals.values()) resolve(false);
      running.approvals.clear();
      for (const q of running.questions.values()) q.resolve({ skipped: true, reason: "The turn was stopped." });
      running.questions.clear();
    }, { once: true });
    // A new message answers a question card left open by the last turn (the agent asked in its reply).
    for (const [id, late] of this.late) if (late.chatId === chat.id) this.late.delete(id);
    this.running.set(chat.id, running);
    if (!chat.review && !chat.voice) {
      const lastMessage = opts.resume?.lastMessage ?? (opts.event ? [...history].reverse().find((m) => m.role === "user" && !m.event)?.text ?? text : text);
      running.resume = { chatId: chat.id, turnId, engine: engine.id, session: chat.engine_session, model: chat.model, lastMessage, midTool: false, resumed: !!opts.resume };
      this.saveResume((store) => store.update(running.resume!));
      this.deps.chats.flush();
    }
    this.known.set(turnId, chat.id);
    const chatIdFinal = chat.id;
    let permissionNote: string | undefined;
    if (opts.fromPerson && !opts.event && !chat.upgrade && !chat.chief && chat.mode !== "read" && taskGrantAsked(text)) {
      try {
        permissionNote = this.deps.permissions?.grant({ id: workspace.id, root, name: workspace.name },
          `You asked on ${new Date().toLocaleDateString()} in chat ${chat.id}.`);
      } catch (e) {
        this.deps.log(`permission grant failed: ${String(e)}`);
        permissionNote = "Could not save the task grant. Approvals still ask.";
      }
    }
    // Start after this call's response is sent, so clients learn the turn_id first.
    const engineText = (opts.engineText ?? text) + planNote + (handoverAsk ? HANDOVER_ASK : "") + (attached.length ? (opts.attachNote ?? attachedNote(attached)) : "");
    const images = [...new Set([...(opts.images ?? []).filter((x) => x.startsWith(root + "/")), ...attached.filter((a) => a.kind === "image").map((a) => a.abs)])].slice(0, 12);
    setImmediate(() => void this.run({ engine, workspace, chatId: chatIdFinal, root, upgrade, running, turnId, text: engineText, rawText: text, history, reply, images, handoff, ...(permissionNote ? { permissionNote } : {}), event: !!opts.event, ...(limitFrom ? { limitFrom } : {}), ...(opts.routeSteps?.length ? { steps: opts.routeSteps } : {}), ...(advise ? { advise } : {}), ...(routePart?.rule ? { ruleId: routePart.rule.id } : {}) }));
    return { turn_id: turnId, chat_id: chat.id, engine: engine.id };
  }

  /** A message Opscode answers itself: saved and shown like any reply; no engine, session or task record is touched. */
  private localTurn(chat: ChatMeta, text: string, reply: string, requestId?: string, requestHash?: string): { turn_id: string; chat_id: string; engine: string } {
    const turnId = randomUUID();
    const engine = chat.engine ?? "api";
    const transcript = this.deps.chats.transcript(chat.id);
    transcript.push({ role: "user", text, turn_id: turnId, status: "complete", ...(requestId ? { request_id: requestId, request_hash: requestHash } : {}) },
      { role: "assistant", text: reply, turn_id: turnId, status: "complete", parts: [{ kind: "text", text: reply }] });
    const keep = this.deps.chats.historyMax(chat.id);
    if (transcript.length > keep) transcript.splice(0, transcript.length - keep);
    this.deps.chats.touch(chat.id, text);
    this.deps.chats.save(chat.id);
    this.chatsChanged();
    this.known.set(turnId, chat.id);
    // After this call's response, so the window knows the turn id before its events.
    setImmediate(() => {
      const events: [TurnEventType, Partial<TurnEvent>][] = [["started", { engine }], ["delta", { text: reply }], ["completed", { text: reply }]];
      events.forEach(([type, extra], seq) => this.deps.broadcast({ method: "turn.event", params: { turn_id: turnId, chat_id: chat.id, workspace_id: chat.workspace_id, seq, type, ...extra } }));
      const result = { status: "complete", text: reply };
      this.done.set(turnId, result);
      if (this.done.size > 200) this.done.delete(this.done.keys().next().value as string);
      for (const resolve of this.waiters.get(turnId) ?? []) resolve(result);
      this.waiters.delete(turnId);
    });
    return { turn_id: turnId, chat_id: chat.id, engine };
  }

  pendingApprovals(chatId: string): { turnId: string; cards: Extract<MessagePart, { kind: "tool" }>[] } | undefined {
    const turn = this.running.get(chatId);
    if (!turn) return undefined;
    const reply = this.deps.chats.transcript(chatId).find((m) => m.role === "assistant" && m.turn_id === turn.turnId);
    const cards = (reply?.parts ?? []).filter((p): p is Extract<MessagePart, { kind: "tool" }> => p.kind === "tool" && turn.approvals.has(p.call_id));
    return { turnId: turn.turnId, cards };
  }

  pendingPermission(chatId: string, turnId: string, callId: string): PermissionRequest | undefined {
    const turn = this.running.get(chatId);
    if (turn?.turnId === turnId && turn.approvals.has(callId)) return turn.permissionRequests.get(callId);
    return undefined;
  }

  /** The user's decision on a tool call that asked for approval. */
  approve(turnId: string, callId: string, allow: boolean, remember?: "allow" | "current", choice?: string, who: ApprovalEvent["who"] = "user"): { resolved: boolean } {
    const chatId = this.known.get(turnId);
    if (chatId === undefined) throw fail.notFound("no such turn");
    const r = this.running.get(chatId);
    const resolve = r?.turnId === turnId ? r.approvals.get(callId) : undefined;
    if (!r || !resolve) return { resolved: false };
    const offered = r.offered.get(callId);
    if (allow && offered?.length) {
      // Only a choice the card offered counts. An answer with none picked takes the narrowest one (a task-only install).
      const pick = choice !== undefined ? offered.find((c) => c.id === choice) : (offered.find((c) => c.id === "temp") ?? offered[0]);
      if (!pick) throw fail.invalid(`this card offers: ${offered.map((c) => c.id).join(", ")}`);
      r.chosen.set(callId, pick.id);
    }
    r.offered.delete(callId);
    r.approvals.delete(callId);
    r.permissionRequests.delete(callId);
    r.decider = who;
    resolve(allow, remember);
    return { resolved: true };
  }

  /**
   * The person's answer to a question card: answers per question, or skip. A card from a turn that already ended
   * (the agent asked in its reply) is answered by sending the answer as the chat's next message.
   */
  answer(turnId: string, callId: string, answers: AskAnswer[] | undefined, skip: boolean): { resolved: boolean; turn_id?: string; text?: string } {
    const chatId = this.known.get(turnId);
    if (chatId === undefined) throw fail.notFound("no such turn");
    const r = this.running.get(chatId);
    const open = r?.turnId === turnId ? r.questions.get(callId) : undefined;
    const late = open ? undefined : this.late.get(callId);
    const questions = open?.questions ?? (late?.turnId === turnId ? late.questions : undefined);
    if (!questions) return { resolved: false };
    if (!skip) {
      if (!answers?.length) throw fail.invalid("give answers, or skip");
      const bad = checkAnswers(questions, answers);
      if (bad) throw fail.invalid(bad);
    }
    const result: AskResult = skip ? { skipped: true, reason: "The user skipped the question." } : { answers: answers ?? [] };
    if (open && r) {
      r.questions.delete(callId);
      open.resolve(result);
      return { resolved: true };
    }
    if (!late) return { resolved: false };
    this.late.delete(callId);
    this.markAnswered(late.chatId, callId, result);
    if (this.running.has(late.chatId)) throw fail.conflict("a turn is already running in this chat");
    const text = answerMessage(questions, result);
    const next = this.submit(late.workspaceId, late.chatId, text);
    return { resolved: true, turn_id: next.turn_id, text };
  }

  /** Records an answer on the card in the chat's transcript (for a card from an ended turn). */
  private markAnswered(chatId: string, callId: string, result: AskResult): void {
    for (const m of this.deps.chats.transcript(chatId)) {
      const p = m.parts?.find((x): x is Extract<MessagePart, { kind: "tool" }> => x.kind === "tool" && x.call_id === callId);
      if (!p) continue;
      p.status = "done";
      if ("skipped" in result) p.skipped = true; else p.answers = result.answers;
      p.output = "skipped" in result ? "Skipped" : result.answers.map(answerText).join("; ");
      this.deps.chats.save(chatId);
      return;
    }
  }

  /** Stops a running turn. False if it had already finished. */
  interrupt(turnId: string): { interrupted: boolean } {
    const chatId = this.known.get(turnId);
    if (chatId === undefined) throw fail.notFound("no such turn");
    const r = this.running.get(chatId);
    if (!r || r.turnId !== turnId) return { interrupted: false };
    r.controller.abort();
    return { interrupted: true };
  }

  /** Chat ids with a turn in progress. */
  runningChats(): string[] {
    return [...this.running.keys()];
  }

  history(chatId: string): ChatMessage[] {
    return this.deps.chats.transcript(chatId).map((m) => ({ ...m, ...(m.parts ? { parts: m.parts.map((p) => ({ ...p })) } : {}) }));
  }

  /** Stops the chat's turn (if any) and deletes it. */
  deleteChat(chatId: string): boolean {
    this.running.get(chatId)?.controller.abort();
    this.fixedNotes.delete(chatId);
    this.givenNotes.delete(chatId);
    this.givenLessons.delete(chatId);
    this.pendingContinues.delete(chatId);
    const ok = this.deps.chats.remove(chatId);
    if (ok) { this.led((l) => l.remove(chatId)); this.chatsChanged(); try { this.deps.chatDeleted?.(chatId); } catch (e) { this.deps.log(`chat delete hook failed: ${String(e)}`); } }
    return ok;
  }

  /** Workspace removed: stop its turns and drop its chats. */
  forget(workspaceId: string): void {
    for (const c of this.deps.chats.list(workspaceId)) this.running.get(c.id)?.controller.abort();
    this.deps.chats.removeWorkspace(workspaceId);
    this.chatsChanged();
  }

  abortAll(): void {
    for (const r of this.running.values()) r.controller.abort();
    this.deps.chats.flush();
  }

  private async run(o: {
    engine: Engine;
    workspace: Workspace;
    chatId: string;
    root: string;
    running: Running;
    turnId: string;
    text: string;
    history: ChatMessage[];
    reply: ChatMessage;
    images?: string[];
    handoff?: HandoffPlan | null;
    event?: boolean;
    /** The person's own words (without notes added for the engine): the asks in it are checked against the plan. */
    rawText?: string;
    permissionNote?: string;
    /** H4: this turn runs here because that engine ran out of its limit. */
    limitFrom?: string;
    upgrade?: { repo: string; worktree?: SelfChangeWorktree };
    /** The plan steps Opscode sends with this message: the worker gets a full brief (brief.ts). */
    steps?: import("./ledger").PlanStep[];
    /** A fix failed twice: ask a stronger model for short advice first. */
    advise?: Advise;
    /** The person's model rule that chose this turn's model. */
    ruleId?: string;
  }): Promise<void> {
    const { engine, workspace, chatId, root, running, turnId, text, history, reply, images } = o;
    const asks = o.event || !o.rawText ? [] : asksIn(o.rawText);
    const turnStartedAt = new Date().toISOString();
    const turnStartedMs = running.sentMs;
    const timing = new StreamTiming(turnStartedMs);
    const usageAtStart = this.deps.chats.get(chatId)?.usage;
    const signal = running.controller.signal;
    const parts = (reply.parts ??= []);
    let seq = 0;
    const emit = (type: TurnEventType, extra: Partial<TurnEvent> = {}): void => {
      const params: TurnEvent = { turn_id: turnId, chat_id: chatId, workspace_id: workspace.id, seq: seq++, type, ...extra };
      if (!["started", "completed", "failed", "interrupted"].includes(type)) timing.event(Date.now(), type === "delta" || type === "tool_start");
      this.deps.broadcast({ method: "turn.event", params });
      try { this.deps.observe?.(params); } catch (e) { this.deps.log(`turn observer failed: ${e instanceof Error ? e.message : String(e)}`); }
    };
    // The engine's plan, as a live checklist in this reply (every engine's plan ends in the task record).
    this.planSinks.set(chatId, (plan) => {
      const steps = plan.steps.map((s) => ({ step: s.step, status: (s.status === "done" || s.status === "in_progress" ? s.status : "pending") as "pending" | "in_progress" | "done", ...(s.size ? { size: s.size } : {}), ...(s.done_when ? { done_when: s.done_when } : {}), ...(s.risks?.length ? { risks: s.risks } : {}) }));
      if (steps.length < 2) return;
      // Sized, open steps are what Opscode can send one by one.
      if (running.planTurn && steps.some((s) => s.size) && steps.some((s) => s.status !== "done")) running.planSaved = true;
      const missing = missingAsks(asks, steps);
      const next: Extract<MessagePart, { kind: "plan" }> = { kind: "plan", steps, by: plan.by, ...(missing.length ? { missing } : {}) };
      const at = parts.findIndex((p) => p.kind === "plan");
      if (at >= 0) parts[at] = next; else parts.push(next);
      this.deps.chats.save(chatId);
      emit("plan", { plan: next });
    });
    const toolPart = (callId: string): Extract<MessagePart, { kind: "tool" }> | undefined =>
      parts.find((p): p is Extract<MessagePart, { kind: "tool" }> => p.kind === "tool" && p.call_id === callId);
    const reportedResults = new Set<string>();
    const clip = (s: string): string => (s.length > 8000 ? `${s.slice(0, 8000)}\n… (output shortened)` : s);

    const meta = this.deps.chats.get(chatId);
    const chief = meta?.chief?.role === "home" || meta?.voice ? this.deps.chiefBrain?.(meta, turnId) : undefined;
    let upgradeStarted = false;
    const mode = (): PermissionMode => {
      const selected = this.deps.chats.get(chatId)?.mode ?? "supervised";
      if (!meta?.upgrade) return selected;
      if (!o.upgrade?.worktree) return "read";
      return selected === "full" || selected === "auto" ? "auto_edits" : selected;
    };
    const sessionOf = (): string | undefined => {
      const c = this.deps.chats.get(chatId);
      return c?.engine === "claude-code" || c?.engine === "codex" ? c.engine_session : undefined;
    };
    const scope: ToolScope = { workspaceId: workspace.id, chatId, turn: turnId, mode, get session() { return sessionOf(); },
      ...(o.upgrade ? { upgrade: { ...o.upgrade, start: (short: string) => {
        if (signal.aborted) throw new Error("The turn stopped.");
        if (meta?.mode === "read") throw new Error("This chat is read only. Change its permission mode first.");
        // Drop sessions before persisting the new cwd, even if Opscode stops during this turn.
        const w = this.deps.selfChange!.start(o.upgrade!.repo, chatId, short, Date.now(), () => {
          this.deps.chats.forgetSession(chatId, true);
          if (running.resume?.session) {
            running.resume = { ...running.resume, session: undefined };
            this.saveResume((store) => store.update(running.resume!));
          }
        });
        upgradeStarted = !o.upgrade!.worktree;
        return w;
      } } } : {}),
    };
    let extraTools: Tool[] = [];
    // A Chief has only its own tools, so it starts no MCP servers.
    if (!chief) {
      try {
        extraTools = (await this.deps.extraTools?.(scope)) ?? [];
      } catch (e) {
        this.deps.log(`extra tools unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const lessonGiven = this.givenLessons.get(chatId) ?? new Set<string>(meta?.lessons_given ?? []);
    const memoryEnabled = this.deps.memory?.enabled?.() !== false;
    let lessonPack = { ids: [] as string[], text: "" };
    const briefing = !!o.steps?.length && !meta?.review && !chief;
    const stepWords = (o.steps ?? []).map((s) => [s.step, s.done_when ?? "", ...(s.risks ?? [])].join(" ")).join(" ");
    // A brief repeats lessons the chat already had (a new worker never saw them), past mistakes first, within the same cap.
    try {
      if (memoryEnabled && !meta?.review && this.deps.lessonsOn?.() !== false) {
        lessonPack = (briefing ? this.deps.lessons?.select(workspace.id, stepWords, new Set(), ["avoid", "env"]) : this.deps.lessons?.select(workspace.id, o.rawText ?? text, lessonGiven)) ?? lessonPack;
      }
    } catch (e) { this.deps.log(`lesson recall failed: ${String(e)}`); }
    let lessonIds: string[] = [];
    const recordApproval = (tool: string, command: string | undefined, decision: ApprovalEvent["decision"], who: ApprovalEvent["who"], seconds = 0): void => {
      jot({ kind: "approval", workspace_id: workspace.id, workspace: root, chat_id: chatId, turn_id: turnId, engine: engine.id, tool, prefix: approvalPrefix(tool, command), risk: /^(?:Bash|shell|run_command|exec_command|shell_command)$/i.test(tool) && command ? riskOf(command, root) : toolRisk(tool), decision, who, seconds });
    };
    const permissions: PermissionWorkspace = { id: workspace.id, root, name: workspace.name,
      ...(!meta?.upgrade && !chief && !meta?.review && this.deps.permissions ? { store: this.deps.permissions } : {}) };
    const offerPermission = (request?: PermissionRequest) => {
      if (!request || request.gate || request.kind === "computer" || request.kind === "browser") return undefined;
      return permissions.store?.offer(permissions, request);
    };
    const host: TurnHost = {
      recordApproval,
      permissions,
      root,
      workspaceName: workspace.name,
      mode,
      trusted: () => !meta?.upgrade && !chief && !meta?.review && this.trustedChats.has(chatId),
      ...(() => {
        const recalled = memoryEnabled ? this.deps.memory?.prompt(workspace.id, text) ?? "" : "";
        if (memoryEnabled && !this.fixedNotes.has(chatId)) this.fixedNotes.set(chatId, this.deps.memory?.stable?.(workspace.id) ?? "");
        // Settings beat the cached prefix, even in a chat that already received notes.
        const memory = memoryEnabled ? this.fixedNotes.get(chatId) ?? "" : "";
        // Journal: how many notes this message was given, and "I told you before" in the person's own words.
        if (!o.event && meta && !meta.voice && !meta.origin && !meta.review && !chief && !this.deps.noAsk?.(meta) && o.rawText !== undefined) {
          const complaint = recallComplaint(o.rawText);
          jot({ kind: "recall", workspace_id: workspace.id, chat_id: chatId, turn_id: turnId, engine: engine.id, recalled: recalled.split("\n").filter((l) => l.startsWith("- ")).length, ...(complaint ? { complaint } : {}) });
        }
        const given = this.givenNotes.get(chatId) ?? new Set<string>();
        const fixed = new Set(memory.split("\n"));
        const fresh = recalled.split("\n").filter((l) => l.trim() && !fixed.has(l) && !given.has(l));
        for (const l of fresh) given.add(l);
        this.givenNotes.set(chatId, given);
        if (this.givenNotes.size > 500) this.givenNotes.delete(this.givenNotes.keys().next().value as string);
        return { memory, ...(fresh.length ? { memoryNew: fresh.join("\n") } : {}) };
      })(),
      extraTools,
      skills: this.deps.skills?.catalog(workspace.id) ?? [],
      skillFiles: this.deps.skills?.files?.(workspace.id) ?? [],
      readSkill: (name) => {
        const body = this.deps.skills?.read(workspace.id, name);
        if (body !== undefined) running.skills.add(name);
        return body;
      },
      agents: this.deps.agents?.catalog(workspace.id) ?? [],
      getAgent: (name) => this.deps.agents?.get(workspace.id, name),
      saveNote: (title, body) => {
        if (!this.deps.memory) throw new Error("memory is not available");
        this.deps.memory.saveDraft(workspace.id, title, body);
      },
      toolStart: (c, needsApproval) => {
        if (running.planStopped || running.envStop || running.budgetStop) return;
        const again = isCommandTool(c.tool) ? running.envFailed.get(commandKey(c.detail ?? c.summary)) : undefined;
        if (again) {
          // The same command that failed because of this computer is about to run again: stop here and say what to fix.
          running.envStop = again;
          running.envStopCall = c.call_id;
          const output = "Opscode stopped this: it failed because of this computer's setup, and nothing changed since.";
          parts.push({ kind: "tool", call_id: c.call_id, tool: c.tool, summary: c.summary, ...(c.detail ? { detail: c.detail } : {}), status: "denied", output });
          emit("tool_start", { call_id: c.call_id, tool: c.tool, summary: c.summary, ...(c.detail ? { detail: c.detail } : {}) });
          emit("tool_end", { call_id: c.call_id, output, is_error: true, approved: false });
          running.controller.abort();
          return;
        }
        // A skill's steps read straight from its file (Claude Code, Codex).
        const skillRead = /[\\/]skills[\\/](?:[^\\/\s]+[\\/])?([a-z0-9][a-z0-9-]{0,63})[\\/]SKILL\.md/.exec(`${c.summary} ${c.detail ?? ""}`)?.[1];
        if (skillRead) running.skills.add(skillRead);
        if (running.planSaved && startsBuilding(c, root)) {
          // The plan is saved and building starts: end the turn here. Not written to the task record as the person's "no".
          running.planStopped = true;
          running.planStopCall = c.call_id;
          const output = "Opscode ended the planning turn here. The plan's steps do this next.";
          parts.push({ kind: "tool", call_id: c.call_id, tool: c.tool, summary: c.summary, ...(c.detail ? { detail: c.detail } : {}), status: "denied", output });
          emit("tool_start", { call_id: c.call_id, tool: c.tool, summary: c.summary, ...(c.detail ? { detail: c.detail } : {}) });
          emit("tool_end", { call_id: c.call_id, output, is_error: true, approved: false });
          jot({ kind: "handoff", what: "plan_stop", workspace_id: workspace.id, chat_id: chatId, turn_id: turnId, engine: engine.id, text: c.summary });
          running.controller.abort();
          return;
        }
        // Over its budget: end the turn at this step border (nothing else is mid-way), before the next step is paid for.
        if (running.budget && running.over && !running.activeTools.size && !SAVES_OR_ASKS.test(c.tool)) {
          running.budgetStop = { call: c.call_id };
          running.budgetNext = c.summary;
          const output = "Opscode ended the turn here: it passed its context limit. A fresh session goes on from here.";
          parts.push({ kind: "tool", call_id: c.call_id, tool: c.tool, summary: c.summary, ...(c.detail ? { detail: c.detail } : {}), status: "denied", output });
          emit("tool_start", { call_id: c.call_id, tool: c.tool, summary: c.summary, ...(c.detail ? { detail: c.detail } : {}) });
          emit("tool_end", { call_id: c.call_id, output, is_error: true, approved: false });
          jot({ kind: "handoff", what: "budget_stop", workspace_id: workspace.id, chat_id: chatId, turn_id: turnId, engine: engine.id, tokens: running.over, text: c.summary });
          running.controller.abort();
          return;
        }
        running.activeTools.add(c.call_id);
        if (running.resume && !running.resume.midTool) {
          running.resume = { ...running.resume, midTool: true };
          this.saveResume((store) => store.update(running.resume!));
        }
        this.led((l) => l.toolStart(chatId, c));
        if (needsApproval && c.permissionRequest) running.permissionRequests.set(c.call_id, c.permissionRequest);
        const choices = needsApproval && c.choices?.length ? c.choices : undefined;
        if (choices) running.offered.set(c.call_id, choices);
        const permission = needsApproval && !choices ? offerPermission(c.permissionRequest) : undefined;
        parts.push({ kind: "tool", call_id: c.call_id, tool: c.tool, summary: c.summary, ...(c.detail ? { detail: c.detail } : {}), ...(choices ? { choices } : {}), ...(permission ? { permission } : {}), status: needsApproval ? "awaiting_approval" : "running" });
        emit("tool_start", { call_id: c.call_id, tool: c.tool, summary: c.summary, ...(c.detail ? { detail: c.detail } : {}) });
      },
      chat: { ...(this.deps.chats.get(chatId) as ChatMeta) },
      ...(() => {
        // One message can run dozens of steps and grow the context far past the fresh-session limit; the engine compacts itself
        // at 1.5 times the limit, and one huge tool output cannot flood the context (docs/master-plan.md, Phase 2 step 2).
        const fresh = this.deps.freshSessionTokens?.() ?? 0;
        const out = this.deps.toolOutputTokens?.() ?? 0;
        // A turn with a budget should reach it before the engine compacts itself, but never above 90% of the model's window.
        const window = this.deps.chats.get(chatId)?.usage?.context_window;
        const forBudget = Math.min(Math.round((running.budget ?? 0) * 1.25), window ? Math.floor(window * 0.9) : Infinity);
        return fresh > 0 || out > 0 ? { limits: { toolOutputTokens: out, compactTokens: fresh > 0 ? Math.max(100_000, Math.round(fresh * 1.5), forBudget) : 0 } } : {};
      })(),
      ...(() => {
        // The brain is for work chats only: a Chief and the voice agent have their own prompts.
        // The Upgrade chat's rules (upgrade.ts) go first in its brain, so every engine reads them, with or without a project brain.
        if (chief || meta?.voice) return {};
        if (meta?.upgrade) {
          let b: { text: string; version: string; tokens: number } | undefined;
          try { if (this.deps.brainSource) { const x = brainFor(this.deps.brainSource(root), engine.id); if (x.text) b = x; } } catch (e) { this.deps.log(`brain failed: ${e instanceof Error ? e.message : String(e)}`); }
          return { brain: upgradeBrain(b), noShip: true };
        }
        if (!this.deps.brainSource) return {};
        try {
          const b = brainFor(this.deps.brainSource(root), engine.id);
          return b.text ? { brain: { text: b.text, version: b.version, tokens: b.tokens } } : {};
        } catch (e) { this.deps.log(`brain failed: ${e instanceof Error ? e.message : String(e)}`); return {}; }
      })(),
      ...(this.deps.accounts && isAgentEngine(engine.id) ? { account: this.deps.accounts.resolve(engine.id, this.deps.chats.get(chatId) as ChatMeta) } : {}),
      ...(chief ? { chief } : {}),
      setEngineState: (patch) => {
        if (upgradeStarted) {
          const { engine_session: _oldRootSession, brain: _oldRootBrain, ...state } = patch;
          this.deps.chats.setEngineState(chatId, state);
        } else {
          this.deps.chats.setEngineState(chatId, patch);
          if (running.resume && patch.engine_session && patch.engine_session !== running.resume.session) {
            running.resume = { ...running.resume, session: patch.engine_session };
            this.saveResume((store) => store.update(running.resume!));
          }
        }
        this.chatsChanged();
      },
      askApproval: (callId, card) => {
        if (running.planStopped || running.envStop || running.budgetStop) return Promise.resolve(false);
        const part = toolPart(callId);
        if (part) {
          part.status = "awaiting_approval";
          // The engine's card was made from the call's arguments; the tool may know more by now (what it is, where from).
          if (card?.summary) part.summary = card.summary;
          if (card?.detail) part.detail = card.detail;
          if (card?.choices?.length) part.choices = card.choices;
          if (card?.permissionRequest) delete part.branch;
          if (!part.choices?.length && !part.branch && !part.permission) {
            const permission = offerPermission(card?.permissionRequest);
            if (permission) part.permission = permission;
          }
        }
        if (card?.permissionRequest) running.permissionRequests.set(callId, card.permissionRequest);
        if (card?.choices?.length) running.offered.set(callId, card.choices);
        return host.approve(callId);
      },
      failApproval: (callId) => {
        const pending = running.approvals.get(callId);
        if (!pending) return;
        running.approvals.delete(callId);
        running.permissionRequests.delete(callId);
        running.offered.delete(callId);
        running.approvalFailed = true;
        try { pending(false); } finally { running.approvalFailed = false; }
      },
      choiceOf: (callId) => running.chosen.get(callId),
      askUser: async (callId, questions, card) => {
        const nobody = this.deps.noAsk?.(this.deps.chats.get(chatId) ?? (host.chat as ChatMeta)) ?? defaultNoAsk(this.deps.chats.get(chatId));
        let part = toolPart(callId);
        if (!part) {
          host.toolStart({ call_id: callId, tool: card?.tool ?? "ask_user", summary: card?.summary ?? questionSummary(questions) }, false);
          part = toolPart(callId);
        }
        if (nobody || signal.aborted) {
          const reason = signal.aborted ? "The turn was stopped." : nobody!;
          if (part) { part.questions = questions; part.skipped = true; }
          return { skipped: true, reason };
        }
        if (part) { part.status = "awaiting_answer"; part.questions = questions; part.summary = card?.summary ?? questionSummary(questions); }
        this.deps.chats.save(chatId);
        emit("question", { call_id: callId, tool: part?.tool ?? "ask_user", summary: part?.summary ?? questionSummary(questions), questions });
        const result = await new Promise<AskResult>((resolve) => running.questions.set(callId, { questions, resolve }));
        if (part) {
          part.status = "running";
          if ("skipped" in result) part.skipped = true; else part.answers = result.answers;
        }
        this.deps.chats.save(chatId);
        emit("question_answered", { call_id: callId, ...("skipped" in result ? { skipped: true } : { answers: result.answers }) });
        return result;
      },
      branch: {
        policy: () => this.deps.branches?.get(workspace.id) ?? "ask",
        current: () => currentBranch(root),
        remember: (rule) => { try { this.deps.branches?.set(workspace.id, rule); } catch (e) { this.deps.log(`could not save the branch rule: ${String(e)}`); } },
      },
      askBranch: async (callId, info) => {
        const part = toolPart(callId);
        if (part) {
          part.status = "awaiting_approval";
          part.summary = `Create branch ${info.names.join(", ")}`;
          part.branch = info;
        }
        const allow = await host.approve(callId);
        const remember = running.remembered.get(callId);
        running.remembered.delete(callId);
        return { allow, ...(remember ? { remember } : {}) };
      },
      approve: (callId) =>
        new Promise<boolean>((resolve) => {
          if (signal.aborted) {
            const card = toolPart(callId);
            recordApproval(card?.tool ?? "tool", card?.detail ?? card?.summary, "deny", "auto");
            return resolve(false);
          }
          const askedAt = Date.now();
          running.approvals.set(callId, (allowed, remember) => {
            // Journal: an approval that waited more than 2 minutes (the work stood still).
            const waited = Date.now() - askedAt;
            if (waited > APPROVAL_WAIT_MS) jot({ kind: "worker", what: "approval_wait", workspace_id: workspace.id, chat_id: chatId, turn_id: turnId, engine: engine.id, ms: waited, detail: `${allowed ? "allowed" : "denied"}: ${toolPart(callId)?.summary ?? callId}` });
            const card = toolPart(callId);
            let saved = false;
            if (allowed && card?.permission && (running.decider === "user" || running.decider === "voice")) {
              try {
                if (remember === "allow") {
                  permissions.store?.save(workspace.id, card.permission, `You said yes on ${new Date().toLocaleDateString()} in chat ${chatId}.`);
                  saved = !!permissions.store;
                } else permissions.store?.approved(workspace.id, card.permission);
              } catch (e) {
                this.deps.log(`permission save failed: ${String(e)}`);
                if (remember === "allow") say("\nCould not save this permission. Allowed once.\n");
              }
            }
            recordApproval(card?.tool ?? "tool", card?.detail ?? card?.summary, running.approvalFailed ? "failed" : allowed ? (saved || (card?.branch && remember === "allow") ? "always" : "allow") : "deny", running.decider ?? "auto", waited / 1000);
            running.decider = undefined;
            if (remember && card?.branch) running.remembered.set(callId, remember);
            const part = toolPart(callId);
            if (part) part.status = allowed ? "running" : "denied";
            emit("approval_resolved", { call_id: callId, approved: allowed });
            resolve(allowed);
          });
          // A relay can answer synchronously from the notification. Register the request first.
          const card = toolPart(callId);
          emit("approval_request", { call_id: callId, tool: card?.tool ?? "tool",
            summary: card?.summary, detail: card?.detail, branch: card?.branch, choices: card?.choices,
            ...(card?.permission ? { permission: card.permission } : {}) });
        }),
      log: (line) => this.deps.log(line),
      contextUsed: (tokens) => {
        if (!(tokens > 0)) return;
        // A sharp drop: the engine compacted its context, so code search sends lines again.
        if (running.context && tokens < running.context * 0.6) forgetShown(chatId);
        running.context = tokens;
        if (running.budget && tokens >= running.budget) running.over = tokens;
      },
      handoffSent: (via, chars) => {
        if (!o.handoff) return;
        if (o.handoff.reset) this.deps.chats.setFreshNext(chatId, undefined);
        const info = { kind: o.handoff.kind, from: o.handoff.from, to: o.handoff.to, tokens: Math.ceil(chars / 4), via, ...(o.limitFrom ? { reason: "limit" as const } : {}), ...(o.handoff.reset ? { reason: "context" as const, context: o.handoff.reset.context } : {}) };
        reply.handoff = info;
        emit("handoff", { handoff: info });
      },
      planUpdated: (steps, explanation) => this.led((l) => l.setPlan(chatId, steps, explanation)),
      toolEnd: (callId, r) => {
        if (callId === running.planStopCall || callId === running.envStopCall || callId === running.budgetStop?.call || reportedResults.has(callId)) return;
        running.activeTools.delete(callId);
        if (running.resume) {
          running.resume = { ...running.resume, midTool: running.activeTools.size > 0 };
          this.saveResume((store) => store.update(running.resume!));
        }
        if (r.authoritative) reportedResults.add(callId);
        if (/Tool permission request failed:.*(?:AbortError|Stream closed)/i.test(r.output)) {
          const pending = running.approvals.get(callId);
          if (pending) {
            running.approvals.delete(callId);
            running.approvalFailed = true;
            pending(false);
            running.approvalFailed = false;
          } else {
            const card = toolPart(callId);
            recordApproval(card?.tool ?? "tool", card?.detail ?? card?.summary, "failed", "auto");
          }
        }
        this.led((l) => l.toolEnd(chatId, callId, r));
        const part = toolPart(callId);
        const output = clip(r.output);
        if (part) {
          part.status = r.denied ? "denied" : r.is_error ? "error" : "done";
          part.output = output;
        }
        if (part && isCommandTool(part.tool) && !r.denied) {
          const cmd = part.detail ?? part.summary;
          if (r.is_error) {
            const blocker = countsAsFailure({ cmd, tail: r.output }) ? envBlocker(r.output) : undefined;
            if (blocker) running.envFailed.set(commandKey(cmd), blocker);
          } else if (countsAsFailure({ cmd, tail: "" })) running.envFailed.clear(); // something was done since (not only a look): it may pass now
        }
        if (part && !r.is_error && WRITE_TOOLS.has(part.tool)) running.envFailed.clear(); // an edit: the same command may pass now
        const installed = !r.is_error && part?.tool.endsWith("skill_install") ? /^(?:Skill|You already have a skill named) "([a-z0-9][a-z0-9-]*)"/.exec(r.output)?.[1] : undefined;
        if (installed) running.skills.add(installed);
        this.deps.chats.save(chatId);
        emit("tool_end", { call_id: callId, output, is_error: r.is_error, ...(r.denied ? { approved: false } : {}) });
      },
    };

    // Outside engines reach the device tools over MCP with a token that lives for this turn only.
    let deviceToken: string | undefined;
    const devTools = !chief && this.deps.devices ? this.deps.devices.tools(scope) : [];
    if (devTools.length && this.deps.devices) {
      const claimed = new Set<string>();
      deviceToken = this.deps.devices.grants.issue(devTools, {
        root,
        mode: scope.mode,
        claimCall: (name) => {
          for (let i = parts.length - 1; i >= 0; i--) {
            const p = parts[i];
            if (p.kind !== "tool" || p.status !== "running" || claimed.has(p.call_id)) continue;
            if (p.tool === name || p.tool.endsWith(`__${name}`) || (p.tool === "mcp" && p.summary.endsWith(` · ${name}`))) {
              claimed.add(p.call_id);
              return p.call_id;
            }
          }
          return undefined;
        },
        toolStart: host.toolStart,
        toolEnd: host.toolEnd,
        approve: host.approve,
        askApproval: host.askApproval,
        choiceOf: host.choiceOf,
        ...(host.askUser ? { askUser: host.askUser } : {}),
      });
      host.devices = { url: this.deps.devices.url(), token: deviceToken, note: devicesNote(devTools.map((t) => t.def.name)), describe: (name, input) => devTools.find((t) => t.def.name === name)?.describe(input) };
    }

    // The hand-off pack, from the ledger as it was before this turn (the user's new message is the turn itself).
    let handoffInput: EngineInput["handoff"];
    if (o.handoff && this.deps.ledger) {
      try {
        const l = this.deps.ledger.get(chatId);
        if (l) {
          if (!o.event) l.user_messages = l.user_messages.slice(0, -1);
          const git = await gitSummary(root);
          handoffInput = {
            kind: o.handoff.kind,
            text: buildPack(l, chatId, o.handoff, { git, withMessages: true, ...(o.handoff.reset ? { reset: resetExtras(history, l.notes?.text) } : {}) }),
            // A reset needs all of the person's messages, not just recentMessages.
            // Codex injects `bare` as history, so give it the same reset extras as the message fallback.
            bare: buildPack(l, chatId, o.handoff, { git, withMessages: !!o.handoff.reset, ...(o.handoff.reset ? { reset: resetExtras(history, l.notes?.text) } : {}) }),
            messages: o.handoff.kind === "full" && !o.handoff.reset ? recentMessages(history) : [],
          };
          this.deps.log(`hand-off ${o.handoff.kind} ${o.handoff.from} -> ${o.handoff.to}: ~${tokensOf(handoffInput.text)} tokens`);
        }
      } catch (e) { this.deps.log(`hand-off pack failed, using plain history: ${String(e)}`); }
    }

    emit("started", { engine: engine.id });
    { const rp = parts.find((p): p is Extract<MessagePart, { kind: "route" }> => p.kind === "route"); if (rp) emit("route", { route: rp }); }
    // Moved for a limit with nothing to hand over (a new chat): still say why it runs here.
    if (o.limitFrom && !handoffInput) {
      const info = { kind: "full" as const, from: o.limitFrom, to: engine.id, tokens: 0, via: "message" as const, reason: "limit" as const };
      reply.handoff = info;
      emit("handoff", { handoff: info });
    }
    // A nearly full disk breaks builds and saving: say so once per turn, at the start and while it runs.
    let diskWarned = false;
    const checkDisk = (): void => {
      if (diskWarned || signal.aborted) return;
      const card = lowDiskCard(root);
      if (!card) return;
      diskWarned = true;
      const id = `disk-${turnId}`;
      host.toolStart({ call_id: id, tool: "disk_space", summary: card.summary, detail: card.detail }, false);
      host.toolEnd(id, { output: card.detail, is_error: true });
    };
    checkDisk();
    const diskTimer = setInterval(checkDisk, DISK_CHECK_MS);
    diskTimer.unref();
    const say = (delta: string): void => {
      reply.text += delta;
      const last = parts[parts.length - 1];
      if (last?.kind === "text") last.text += delta;
      else parts.push({ kind: "text", text: delta });
      emit("delta", { text: delta });
    };
    if (running.resume?.resumed) emit("delta", { text: "Continuing…\n\n" });
    if (o.permissionNote) say(`${o.permissionNote}\n\n`);
    const finishPlan = (): void => {
      say(PLAN_STOPPED);
      reply.status = "complete";
      emit("completed", { text: reply.text });
    };
    const finishBudget = (): void => {
      say(budgetText(running.over!, running.budget!, running.budgetNext!));
      reply.status = "complete";
      emit("completed", { text: reply.text });
    };
    const finishBlocked = (): void => {
      say(`\n\nOpscode stopped here. ${blockedText(running.envStop!)}`);
      reply.status = "complete";
      emit("completed", { text: reply.text });
    };
    try {
      let base = text;
      const skillWords = briefing ? stepWords : !history.some((m) => m.role === "assistant") && meta && this.deps.briefedWorker?.(meta) ? text : "";
      const skill = skillWords ? await this.skillLine(skillWords, root, workspace.id) : undefined;
      if (skill?.name) running.skills.add(skill.name);
      if (briefing) {
        const chosen = new Set(lessonPack.ids);
        base = buildBrief({ note: text, steps: o.steps!, lessons: (this.deps.lessons?.list(workspace.id) ?? []).filter((l) => chosen.has(l.id)), root, ...(skill ? { skill: skill.line } : {}) });
        lessonPack = { ids: lessonPack.ids, text: "" }; // they are in the brief
      }
      let message = base;
      let pack = handoffInput;
      // Auto moved this chat to another model: the new worker asks what it does not know before it starts (handoffTalk.ts).
      const switched = parts.some((p) => p.kind === "route" && !!p.from);
      if (pack && switched && !o.limitFrom && !chief && (engine.id === "claude-code" || engine.id === "codex")) {
        const talk = await this.handoffTalk({ engine, host, history, handoff: pack, task: briefing ? base : o.rawText ?? text, signal, workspaceId: workspace.id, chatId, turnId });
        if (talk.notes) message = `${talk.notes}\n\n${base}`;
        if (talk.delivered) pack = undefined;
      }
      const advice = o.advise && !signal.aborted ? await this.advise({ advise: o.advise, host, workspaceId: workspace.id, chatId, turnId, engineId: engine.id, root, history, signal }) : undefined;
      if (o.ruleId) lessonPack = { ...lessonPack, ids: [...new Set([...lessonPack.ids, o.ruleId])] };
      const reminders = [host.memoryNew ? `<system-reminder>\nNotes recalled for this message:\n${host.memoryNew}\n</system-reminder>` : "", lessonPack.text,
        skill && !briefing ? `<system-reminder>\n${skill.line}\n</system-reminder>` : "", advice ?? ""].filter(Boolean).join("\n\n");
      delete host.memoryNew; // Delivered here for every engine, including API and worker chats.
      if (reminders) message = `${message}\n\n${reminders}`;
      if (!signal.aborted) {
        for (const id of lessonPack.ids) lessonGiven.add(id);
        this.givenLessons.set(chatId, lessonGiven);
        lessonIds = lessonPack.ids;
        try {
          if (lessonIds.length) this.deps.chats.setLessonsGiven(chatId, [...lessonGiven]);
          this.deps.lessons?.used(chatId, lessonIds);
        } catch (e) { this.deps.log(`lesson use failed: ${String(e)}`); }
        // Stateless engines read prior reminders as history; they are not new recall.
        const user = this.deps.chats.transcript(chatId).find((m) => m.turn_id === turnId && m.role === "user");
        if (user && reminders) user.reminder = reminders;
      }
      const engineHistory = history.map((m) => m.role === "user" && m.reminder && memoryEnabled ? { ...m, text: `${m.text}\n\n${m.reminder}` } : m);
      if (!signal.aborted) await engine.run({ text: message, history: engineHistory, signal, ...(images?.length ? { images } : {}), ...(pack ? { handoff: pack } : {}) }, say, host);
      if (running.planStopped) finishPlan();
      else if (running.envStop) finishBlocked();
      else if (running.budgetStop) finishBudget();
      else if (signal.aborted) {
        reply.status = "interrupted";
        emit("interrupted");
      } else {
        reply.status = "complete";
        emit("completed", { text: reply.text });
      }
    } catch (e) {
      reply.status = signal.aborted ? "interrupted" : "failed";
      if (running.planStopped) finishPlan();
      else if (running.envStop) finishBlocked();
      else if (running.budgetStop) finishBudget();
      else if (signal.aborted) emit("interrupted");
      else {
        let message = e instanceof Error ? e.message : String(e);
        this.deps.log(`turn ${turnId} failed: ${message}`);
        if (/Tool permission request failed:.*(?:AbortError|Stream closed)/i.test(message) && !running.approvals.size) {
          const card = [...parts].reverse().find((p) => p.kind === "tool");
          recordApproval(card?.tool ?? "tool", card?.detail ?? card?.summary, "failed", "auto");
        }
        // "Not logged in" and the like: say where to fix it, and have the account list re-read who is signed in.
        const eid = engine.id;
        if (this.deps.accounts && isAgentEngine(eid) && isAuthError(message) && !isLimitError(message)) {
          message = `${message}\n\nSign in again: Settings → Models & keys.`;
          try { this.deps.accounts.authFailed(eid, this.deps.accounts.resolve(eid, this.deps.chats.get(chatId) as ChatMeta)); } catch { /* best effort */ }
        }
        reply.error = message;
        emit("failed", { error: message });
      }
    } finally {
      running.approvalFailed = reply.status === "failed";
      for (const resolve of running.approvals.values()) resolve(false);
      running.approvals.clear();
      // Not the hidden review chats (second-model review, the daily report's summary): they are deleted and are not the person's work.
      if (!meta?.review) this.journalTurn({ workspaceId: workspace.id, chatId, turnId, engineId: engine.id, reply, startedMs: turnStartedMs, usageAtStart, voice: !!meta?.voice, timing: timing.end() });
      this.planSinks.delete(chatId);
      clearInterval(diskTimer);
      if (deviceToken) this.deps.devices?.grants.revoke(deviceToken);
      this.led((l) => l.turnEnd(chatId, { turn_id: turnId, status: reply.status ?? "failed", reply: reply.text, ...(reply.error ? { error: reply.error } : {}) }));
      try { this.deps.turnEnded?.(chatId); } catch (e) { this.deps.log(`turn end hook failed: ${String(e)}`); }
      // Anything still shown as running/awaiting did not finish.
      for (const p of parts) {
        if (p.kind !== "tool") continue;
        if (p.status === "awaiting_answer") { p.status = "done"; p.skipped = true; }
        else if (p.status === "running" || p.status === "awaiting_approval") p.status = "error";
      }
      const r = this.running.get(chatId);
      if (r?.turnId === turnId) this.running.delete(chatId);
      // The agent asked in its reply (a "Questions:" block, the backup for agents without ask_user): show the same card;
      // its answer is sent as the next message.
      try {
        const asked = parts.some((p) => p.kind === "tool" && !!p.questions);
        const meta = this.deps.chats.get(chatId);
        const qs = reply.status === "complete" && !asked && meta && !(this.deps.noAsk?.(meta) ?? defaultNoAsk(meta)) ? parseQuestionBlock(reply.text) : [];
        if (qs.length) {
          const callId = `ask-${turnId}`;
          const summary = questionSummary(qs);
          parts.push({ kind: "tool", call_id: callId, tool: "ask_user", summary, status: "awaiting_answer", questions: qs });
          this.late.set(callId, { turnId, chatId, workspaceId: workspace.id, questions: qs });
          if (this.late.size > 100) this.late.delete(this.late.keys().next().value as string);
          emit("question", { call_id: callId, tool: "ask_user", summary, questions: qs });
        }
      } catch (e) { this.deps.log(`question block failed: ${String(e)}`); }
      const result = { status: reply.status, text: reply.text, ...(reply.error ? { error: reply.error } : {}) };
      this.done.set(turnId, result);
      if (this.done.size > 200) this.done.delete(this.done.keys().next().value as string);
      for (const w of this.waiters.get(turnId) ?? []) w(result);
      this.waiters.delete(turnId);
      let lessonProofPassed: boolean | undefined;
      // Proof before done: look at what this reply did, locally (no model), and show a card when something is missing.
      // A turn Opscode ended at its budget is not "done": nothing to prove or review yet.
      if (reply.status === "complete" && !running.budgetStop && !chief && !meta?.voice && !meta?.origin && !meta?.review && (this.deps.doneCheckOn?.() ?? true)) {
        try {
          const l = this.deps.ledger?.get(chatId);
          if (l) {
            const items = await doneCheck({
              since: turnStartedAt, root, commands: l.commands, openErrors: l.open_errors, changed: l.files_changed,
              tools: parts.filter((p): p is Extract<MessagePart, { kind: "tool" }> => p.kind === "tool").map((p) => ({ tool: p.tool, summary: p.summary })),
              reply: reply.text, ...(l.plan?.steps?.length ? { plan: l.plan.steps } : {}),
            });
            lessonProofPassed = !items.some((x) => x.level === "fail");
            jot({ kind: "proof", workspace_id: workspace.id, chat_id: chatId, turn_id: turnId, engine: engine.id, fails: items.filter((x) => x.level === "fail").map((x) => x.code ?? x.text), warns: items.filter((x) => x.level === "warn").map((x) => x.code ?? x.text) });
            if (items.length) {
              const part: Extract<MessagePart, { kind: "check" }> = { kind: "check", items };
              const at = parts.findIndex((p) => p.kind === "check");
              if (at >= 0) parts[at] = part; else parts.push(part);
              emit("check", { check: part });
            }
          }
        } catch (e) { this.deps.log(`done check failed: ${e instanceof Error ? e.message : String(e)}`); }
      }
      // A failure of this computer: say what blocks and how to fix it, and send no further work by itself.
      let blocked: Blocker | undefined = running.envStop;
      try {
        if (!blocked && reply.status === "complete" && !chief && !meta?.review) blocked = blockedCommand(this.deps.ledger?.get(chatId)?.commands ?? [], turnStartedAt);
        if (blocked && !meta?.voice && !meta?.review) {
          const at = parts.findIndex((p) => p.kind === "check");
          const prev = at >= 0 ? (parts[at] as Extract<MessagePart, { kind: "check" }>) : undefined;
          const part: Extract<MessagePart, { kind: "check" }> = { ...prev, kind: "check", items: [{ level: "fail", text: blockedText(blocked), code: "env_blocked" }, ...(prev?.items ?? [])] };
          if (at >= 0) parts[at] = part; else parts.push(part);
          emit("check", { check: part });
          lessonProofPassed = false;
        }
      } catch (e) { this.deps.log(`environment check failed: ${String(e)}`); }
      if (!meta?.review) for (const skill of running.skills) {
        jot({ kind: "skill_used", workspace_id: workspace.id, chat_id: chatId, turn_id: turnId, engine: engine.id, skill, ...(lessonProofPassed === undefined ? {} : { passed: lessonProofPassed }) });
        try { this.deps.skillUsed?.(skill); } catch (e) { this.deps.log(`skill use failed: ${String(e)}`); }
      }
      try { this.deps.lessons?.outcome(lessonIds, STEP_LIMIT.test(reply.text.slice(-300)) ? "step_limit" : reply.status ?? "failed", lessonProofPassed); }
      catch (e) { this.deps.log(`lesson outcome failed: ${String(e)}`); }
      // A second model from the other family reviews finished work (in the background; the reply is already complete).
      if (reply.status === "complete" && !blocked && !running.budgetStop && !chief && !meta?.voice && !meta?.origin && !meta?.review && !meta?.upgrade) {
        const checks = (parts.find((p): p is Extract<MessagePart, { kind: "check" }> => p.kind === "check")?.items ?? []).map((x) => x.text);
        void this.maybeReview({ workspaceId: workspace.id, chatId, root, engineId: engine.id, parts, emit, checks });
      }
      if (reply.status === "complete" && running.over) this.deps.chats.setFreshNext(chatId, { engine: engine.id, context: running.over });
      this.deps.chats.touch(chatId);
      this.deps.chats.save(chatId);
      if (running.resume) {
        this.deps.chats.flush();
        this.saveResume((store) => store.finish(chatId, turnId));
      }
      this.chatsChanged();
      setImmediate(() => this.flushContinue(chatId));
      if (upgradeStarted) {
        if (reply.status === "complete") this.queueContinue(chatId, () => {
          try { this.submit(workspace.id, chatId, "The Upgrade copy is ready. Carry out the approved plan here, then run the test gate.", { event: true }); }
          catch (e) { this.deps.log(`Upgrade work could not start: ${String(e)}`); }
        });
      }
      if (reply.status === "complete" && !blocked) this.maybeContinue(workspace.id, chatId, engine.id, reply.text, parts);
      // H4: the turn failed on a plan limit: move the chat to the other engine and carry on there.
      if (reply.status === "failed") {
        try {
          const meta = this.deps.chats.get(chatId);
          const to = this.deps.autoSwitch?.afterFailure(meta, reply.error, !!o.limitFrom && !!o.event);
          if (to && meta?.engine) {
            const from = meta.engine;
            this.switchEngine(meta, to);
            this.deps.log(`auto-switch: ${from} hit its limit in chat ${chatId}; continuing on ${to}`);
            setImmediate(() => {
              try { this.submit(workspace.id, chatId, "Continue the task from where it stopped.", { event: true, limitFrom: from }); }
              catch (e) { this.deps.log(`auto-switch continue failed: ${String(e)}`); }
            });
          }
        } catch (e) { this.deps.log(`auto-switch failed: ${String(e)}`); }
      }
    }
  }

  private static readonly LIBRARIAN_TIMEOUT_MS = 90_000;

  /**
   * Before a model that took the chat over starts (docs/caching-plan.md, Step 2b): it gets the brief and lists what it
   * still does not know; the librarian answers from the chat's record; the answers go in front of the message. Never
   * blocks the work: if anything here fails, the message runs with the brief alone. `delivered` = its session has the brief.
   */
  private async handoffTalk(o: { engine: Engine; host: TurnHost; history: ChatMessage[]; handoff: NonNullable<EngineInput["handoff"]>; task: string; signal: AbortSignal; workspaceId: string; chatId: string; turnId: string }): Promise<{ delivered: boolean; notes?: string }> {
    const at = { kind: "handoff" as const, workspace_id: o.workspaceId, chat_id: o.chatId, turn_id: o.turnId, engine: o.engine.id };
    const before = o.host.chat;
    let sent = false;
    let reply = "";
    // The same tools as the real turn (another tool list would miss the cache), but nothing is shown and nothing risky is allowed.
    const quiet: TurnHost = {
      ...o.host, permissions: { id: "", root: o.host.root }, memoryNew: undefined, mode: () => "supervised", trusted: () => false, toolStart: () => {}, toolEnd: () => {}, planUpdated: () => {}, contextUsed: () => {},
      approve: async () => false, askApproval: async () => false, askBranch: async () => ({ allow: false }),
      askUser: async () => ({ skipped: true, reason: "Put the question in a Q: line." }),
      handoffSent: (via, chars) => { sent = true; o.host.handoffSent?.(via, chars); },
    };
    try {
      jot({ ...at, what: "brief", tokens: tokensOf(o.handoff.text) });
      await o.engine.run({ text: questionsAsk(o.task), history: o.history, signal: o.signal, handoff: o.handoff }, (d) => { reply += d; }, quiet);
    } catch (e) {
      this.deps.log(`hand-off questions failed: ${e instanceof Error ? e.message : String(e)}`);
      jot({ ...at, what: "skipped", text: "the questions turn failed" });
      return { delivered: false };
    }
    const chat = this.deps.chats.get(o.chatId);
    const delivered = sent && !!chat?.engine_session;
    // The real turn resumes the session the questions ran in.
    o.host.chat = delivered ? { ...(chat as ChatMeta) } : before;
    if (o.signal.aborted) return { delivered };
    try {
      const questions = parseQuestions(reply);
      if (!questions.length) return { delivered };
      const answers = await answerQuestions(o.history, questions, (prompt) => this.askLibrarian(o.workspaceId, o.chatId, prompt, o.signal));
      for (const a of answers) {
        jot({ ...at, what: "question", text: a.question });
        jot({ ...at, what: "answer", how: a.how, text: a.answer ?? a.quote ?? a.question });
      }
      const notes = formatAnswers(answers);
      const callId = `handoff-${o.turnId}`;
      const summary = `The new worker asked ${questions.length} question${questions.length === 1 ? "" : "s"} before starting`;
      o.host.toolStart({ call_id: callId, tool: "handoff_talk", summary, detail: questions.map((q) => `Q: ${q}`).join("\n") }, false);
      o.host.toolEnd(callId, { output: notes, is_error: false });
      return { delivered, notes };
    } catch (e) {
      this.deps.log(`hand-off answers failed: ${e instanceof Error ? e.message : String(e)}`);
      return { delivered };
    }
  }

  /** The librarian's second model: one question prompt in a hidden read-only chat that is deleted after (like the review). */
  async askLibrarian(workspaceId: string, of: string, prompt: string, signal: AbortSignal, model = "claude-sonnet-5-5", effort = "low"): Promise<string | undefined> {
    const rc = this.deps.chats.create(workspaceId, "read", { engine: "claude-code", model, effort });
    let turn: string | undefined;
    const stop = (): void => { if (turn) this.interrupt(turn); };
    let timer: NodeJS.Timeout | undefined;
    try {
      this.deps.chats.setReview(rc.id, { of });
      turn = this.submit(workspaceId, rc.id, prompt, { event: true }).turn_id;
      signal.addEventListener("abort", stop, { once: true });
      const late = new Promise<{ status: string; text: string }>((resolve) => { timer = setTimeout(() => { stop(); resolve({ status: "failed", text: "" }); }, TurnManager.LIBRARIAN_TIMEOUT_MS); timer.unref(); });
      const res = await Promise.race([this.whenDone(turn), late]);
      return res.status === "complete" ? res.text : undefined;
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      try { this.deleteChat(rc.id); } catch { /* gone */ }
    }
  }

  /** The skill line for a specialised piece of work: one search, at most a few seconds, and never a reason to fail. */
  private async skillLine(words: string, root: string, workspaceId: string): Promise<{ line: string; name?: string } | undefined> {
    const term = this.deps.skillSearch ? specialtyOf(words, root) : undefined;
    if (!term) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([this.deps.skillSearch!(term, workspaceId), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 4000); })]);
    } catch (e) { this.deps.log(`skill search for ${term} failed: ${String(e)}`); return undefined; }
    finally { clearTimeout(timer); }
  }

  /**
   * Advice for a stuck worker (advisor.ts): a hidden read-only chat reads the task record and the last failure, not the
   * chat. Shown as a card; the answer goes to the same worker as a reminder. Never blocks the work.
   */
  private async advise(o: { advise: Advise; host: TurnHost; workspaceId: string; chatId: string; turnId: string; engineId: string; root: string; history: ChatMessage[]; signal: AbortSignal }): Promise<string | undefined> {
    try {
      const l = this.deps.ledger?.get(o.chatId);
      if (!l) return undefined;
      const last = [...o.history].reverse().find((m) => m.role === "assistant");
      const checks = last?.parts?.flatMap((p) => (p.kind === "check" ? p.items.filter((x) => x.level === "fail").map((x) => x.text) : [])) ?? [];
      const failures = [...l.open_errors.slice(-4).map((c) => `$ ${c.cmd}\n${c.tail}`), ...checks];
      const pack = buildPack(l, o.chatId, { kind: "full", from: o.engineId, to: "claude-code" }, { git: await gitSummary(o.root), withMessages: false });
      const callId = `advice-${o.turnId}`;
      o.host.toolStart({ call_id: callId, tool: "advisor", summary: `Stuck: asking ${o.advise.label} for short advice` }, false);
      const answer = await this.askLibrarian(o.workspaceId, o.chatId, advisorPrompt({ pack, step: o.advise.step, failures, reply: last?.text ?? "" }), o.signal, o.advise.model, o.advise.effort);
      const text = answer ? adviceReminder(o.advise.label, answer) : undefined;
      o.host.toolEnd(callId, { output: answer ?? "No advice came back. The worker carries on without it.", is_error: !answer });
      if (answer) jot({ kind: "handoff", what: "advice", workspace_id: o.workspaceId, chat_id: o.chatId, turn_id: o.turnId, engine: "claude-code", model: o.advise.model, tokens: tokensOf(answer), text: answer });
      return text;
    } catch (e) { this.deps.log(`advice failed: ${String(e)}`); return undefined; }
  }

  /** "Not for this" on the route chip: the rule is not used again in this chat, and counts against it elsewhere. */
  ruleNotForThis(chatId: string, turnId: string): { route: Extract<MessagePart, { kind: "route" }> } {
    const message = this.deps.chats.transcript(chatId).find((m) => m.role === "assistant" && m.turn_id === turnId);
    const at = message?.parts?.findIndex((p) => p.kind === "route") ?? -1;
    const part = at >= 0 ? (message!.parts![at] as Extract<MessagePart, { kind: "route" }>) : undefined;
    if (!part?.rule) throw fail.notFound("no rule chose this reply's model");
    if (part.rule.off) return { route: part };
    const route: Extract<MessagePart, { kind: "route" }> = { ...part, rule: { ...part.rule, off: true } };
    message!.parts![at] = route;
    this.deps.lessons?.weaken(part.rule.id);
    this.deps.chats.save(chatId);
    return { route };
  }

  /** Chats Auto ran on Opus today, without `except` (a chat that already has its Opus turn is not counted against itself). */
  private opusChatsToday(except: string): number {
    const chats = this.opusChats();
    return chats.size - (chats.has(except) ? 1 : 0);
  }

  private opusChats(): Set<string> {
    const day = localDay();
    if (this.opusDay.day !== day) {
      const seen = todaysEvents().flatMap((e) => (e.kind === "turn" && e.role && /opus/i.test(e.model ?? "") && e.chat_id ? [e.chat_id] : []));
      this.opusDay = { day, chats: new Set(seen) };
    }
    return this.opusDay.chats;
  }

  /** Journal: one line per ended turn (how it ended, how long, engine, model, tokens). Never throws. */
  private journalTurn(o: { workspaceId: string; chatId: string; turnId: string; engineId: string; reply: ChatMessage; startedMs: number; usageAtStart?: import("../shared/protocol").ChatUsage; voice: boolean; timing: { first_ms?: number; longest_gap_ms: number } }): void {
    try {
      const chat = this.deps.chats.get(o.chatId);
      const st = o.reply.status === "complete" || o.reply.status === "interrupted" ? o.reply.status : "failed";
      const status = st === "complete" && STEP_LIMIT.test(o.reply.text.slice(-300)) ? "step_limit" : st;
      // Claude Code and Codex report usage for the whole session: this turn's share is the difference (a fresh session starts again at 0).
      const u = chat?.usage;
      let tokens: { tokens_in?: number; tokens_out?: number; fresh?: number; cache_read?: number; cache_write?: number } = {};
      if (u && (o.engineId === "claude-code" || o.engineId === "codex") && u.reported_at && u.reported_at >= new Date(o.startedMs).toISOString()) {
        const a = o.usageAtStart;
        const din = u.input_tokens + u.cached_tokens - (a ? a.input_tokens + a.cached_tokens : 0);
        const dout = u.output_tokens - (a?.output_tokens ?? 0);
        const whole = !(din >= 0 && dout >= 0);
        tokens = whole ? { tokens_in: u.input_tokens + u.cached_tokens, tokens_out: u.output_tokens } : { tokens_in: din, tokens_out: dout };
        // What tokens_in is made of. Claude Code's input_tokens includes what it wrote to the cache.
        const part = (now: number, then: number | undefined): number => Math.max(0, whole ? now : now - (then ?? 0));
        const write = u.cache_write === undefined ? undefined : part(u.cache_write, a?.cache_write);
        tokens.cache_read = part(u.cached_tokens, a?.cached_tokens);
        tokens.fresh = Math.max(0, part(u.input_tokens, a?.input_tokens) - (write ?? 0));
        if (write !== undefined) tokens.cache_write = write;
      }
      const route = o.reply.parts?.find((p): p is Extract<MessagePart, { kind: "route" }> => p.kind === "route");
      const prior = this.deps.ledger?.get(o.chatId)?.turns.filter((t) => t.turn_id !== o.turnId).at(-1);
      // A fresh session on the same model is a hand-off, but did not switch models.
      if (prior && (prior.engine !== o.engineId || (prior.model && chat?.model && prior.model !== chat.model))) {
        jot({ kind: "handoff", what: "model_switch", workspace_id: o.workspaceId, chat_id: o.chatId, turn_id: o.turnId, from: `${prior.engine}/${prior.model ?? ""}`, to: `${o.engineId}/${chat?.model ?? ""}` });
      }
      jot({ kind: "turn", workspace_id: o.workspaceId, chat_id: o.chatId, turn_id: o.turnId, engine: o.engineId, ...(chat?.model ? { model: chat.model } : {}), status, ms: Date.now() - o.startedMs, ...o.timing, ...tokens, ...(route ? { role: route.role, tier: route.tier, ...(chat?.auto ? { level: chat.auto.level } : {}), ...(route.reasons[0] ? { reason: route.reasons[0] } : {}) } : {}), ...(o.reply.error ? { error: o.reply.error } : {}), ...(o.voice ? { voice: true } : {}) });
    } catch { /* the journal never breaks a turn */ }
  }

  /**
   * Slice D, finish the whole job: a reply ended normally but its plan (2+ steps) still has open steps, and the engine did not
   * ask anything: send one short note to carry on, at most `auto_continue` times per message of the person, and only while
   * the done steps keep going up (docs/master-plan.md).
   */
  private readonly pendingContinues = new Map<string, () => void>();

  private queueContinue(chatId: string, send: () => void): void {
    if (this.pendingContinues.has(chatId)) return;
    this.pendingContinues.set(chatId, send);
    setImmediate(() => this.flushContinue(chatId));
  }

  private flushContinue(chatId: string): void {
    if (this.running.has(chatId)) return;
    const send = this.pendingContinues.get(chatId);
    this.pendingContinues.delete(chatId);
    if (send && this.deps.chats.get(chatId)) send();
  }

  private maybeContinue(workspaceId: string, chatId: string, engineId: string, replyText: string, parts: readonly MessagePart[]): void {
    try {
      if (this.pendingContinues.has(chatId)) return;
      const max = this.deps.autoContinue?.() ?? 0;
      const meta = this.deps.chats.get(chatId);
      // The Upgrade chat proposes a plan and waits for the person's OK: never pushed on by itself (upgrade.ts).
      if (max <= 0 || !meta || meta.chief || meta.origin || meta.voice || meta.review || meta.upgrade || !isAgentEngine(engineId)) return;
      const plan = this.deps.ledger?.get(chatId)?.plan;
      if (!plan || plan.steps.length < 2) return;
      const open = plan.steps.filter((s) => s.status !== "done");
      if (!open.length) return;
      // The engine is asking, or waiting for the person: not our place to push on.
      if (/\?\s*$/.test(replyText.trim()) || parts.some((p) => p.kind === "tool" && !!p.questions?.length) || [...this.late.values()].some((c) => c.chatId === chatId)) return;
      const done = plan.steps.length - open.length;
      // Auto model with a sized plan: one step (or the next steps of the same size) per message, each on the model its size needs.
      const stepwise = !!meta.auto && open.some((s) => s.size);
      const so = this.autoContinues.get(chatId) ?? { n: 0, done: -1 };
      if (so.n >= (stepwise ? Math.max(max, Math.min(plan.steps.length + 2, 14)) : max)) return;
      if (so.n > 0 && done <= so.done) { this.deps.log(`auto-continue stopped in chat ${chatId}: no progress since the last one (${done} done)`); return; }
      this.autoContinues.set(chatId, { n: so.n + 1, done });
      const list = open.slice(0, 5).map((s) => `"${s.step.slice(0, 100)}"`).join(", ");
      if (stepwise) {
        const tier = sizeTier(open[0]!.size);
        const group: import("./ledger").PlanStep[] = [];
        for (const st of open) { if (sizeTier(st.size) !== tier || group.length >= 3) break; group.push(st); }
        const many = group.length > 1;
        const bits = group.map((st) => `"${st.step.slice(0, 120)}"${st.done_when ? ` (done when: ${st.done_when.slice(0, 120)})` : ""}${st.risks?.length ? ` (handle and test: ${st.risks.slice(0, 4).join("; ").slice(0, 200)})` : ""}`).join("; ");
        const stepNote = `Next ${many ? "steps" : "step"} of your plan: ${bits}. Do only ${many ? "these" : "this one"}, mark ${many ? "them" : "it"} done with task_checkpoint, then stop and say what you did. The rest of the plan follows. If you are blocked or need a decision, ask with ask_user or say exactly what blocks you.`;
        this.deps.log(`auto-continue (by step) ${so.n + 1} in chat ${chatId}: ${group.length} of ${open.length} open steps, tier ${tier}`);
        this.queueContinue(chatId, () => {
          try { this.submit(workspaceId, chatId, stepNote, { event: true, routeSteps: group }); }
          catch (e) { this.deps.log(`auto-continue failed: ${String(e)}`); }
        });
        return;
      }
      const note = `Your plan still has ${open.length} open step${open.length === 1 ? "" : "s"}: ${list}${open.length > 5 ? ", ..." : ""}. Continue with them now and finish all of them. If you are blocked or need a decision from the user, ask with ask_user, or say exactly what blocks you, instead of stopping silently.`;
      this.deps.log(`auto-continue ${so.n + 1}/${max} in chat ${chatId}: ${open.length} open steps`);
      this.queueContinue(chatId, () => {
        try { this.submit(workspaceId, chatId, note, { event: true }); }
        catch (e) { this.deps.log(`auto-continue failed: ${String(e)}`); }
      });
    } catch (e) { this.deps.log(`auto-continue check failed: ${String(e)}`); }
  }

  private readonly reviewed = new Map<string, string>();
  private readonly reviewing = new Set<string>();
  private static readonly REVIEW_TIMEOUT_MS = Number(process.env.OPSCODE_REVIEW_TIMEOUT_MS) || 5 * 60_000;

  /**
   * Second-model review of finished work (docs/routing-plan.md, R4). Only when the plan has no open steps, the change is not tiny (or touches a hard
   * area), and this exact diff was not reviewed before. The reviewer is from the other family, in a hidden read-only chat that is deleted after.
   */
  private async maybeReview(o: { workspaceId: string; chatId: string; root: string; engineId: string; parts: MessagePart[]; emit: (type: TurnEventType, extra?: Partial<TurnEvent>) => void; checks: string[] }): Promise<void> {
    let reviewChat: string | undefined;
    const setCard = (review: NonNullable<Extract<MessagePart, { kind: "check" }>["review"]>, add: { level: "fail" | "warn"; text: string }[] = []): void => {
      const at = o.parts.findIndex((p) => p.kind === "check");
      const prev = at >= 0 ? (o.parts[at] as Extract<MessagePart, { kind: "check" }>) : undefined;
      const part: Extract<MessagePart, { kind: "check" }> = { kind: "check", items: [...(prev?.items ?? []), ...add], review };
      if (at >= 0) o.parts[at] = part; else o.parts.push(part);
      this.deps.chats.save(o.chatId);
      o.emit("check", { check: part });
    };
    try {
      const mode = this.deps.secondReview?.() ?? "off";
      const meta = this.deps.chats.get(o.chatId);
      if (mode === "off" || !meta || (o.engineId !== "claude-code" && o.engineId !== "codex")) return;
      if (mode === "auto" && !meta.auto) return;
      if (this.reviewing.has(o.chatId)) return;
      const l = this.deps.ledger?.get(o.chatId);
      if (l?.plan?.steps.some((s) => s.status !== "done")) return; // the work is not finished
      const diff = await workingDiff(o.root);
      if (!worthReviewing(diff) || !diff) return;
      if (this.reviewed.get(o.chatId) === diff.sig) return;
      this.reviewed.set(o.chatId, diff.sig);
      this.reviewing.add(o.chatId);
      const level = meta.auto?.level ?? "balanced";
      const who = pickReviewer(level, { engine: o.engineId, ...(meta.model ? { model: meta.model } : {}) }, { codexModelIds: this.deps.autoModel?.codexModelIds() ?? [], opusBlocked: this.deps.autoModel?.opusBlocked() ?? false, codexInstalled: this.deps.autoModel?.codexInstalled?.() ?? false });
      setCard({ state: "running", by: who.label });
      const rc = this.deps.chats.create(o.workspaceId, "read", { engine: who.engine, ...(who.model ? { model: who.model } : {}), ...(who.effort ? { effort: who.effort } : {}) });
      reviewChat = rc.id;
      this.deps.chats.setReview(rc.id, { of: o.chatId });
      const step = l?.plan?.steps.find((s) => s.status === "in_progress") ?? [...(l?.plan?.steps ?? [])].reverse().find((s) => s.status === "done");
      const prompt = reviewPrompt({ goal: l?.goal ?? "", ...(step ? { step } : {}), checks: o.checks, diff });
      const sub = this.submit(o.workspaceId, rc.id, prompt, { event: true });
      const timer = new Promise<{ status: string; text: string; error?: string }>((resolve) => setTimeout(() => { try { this.interrupt(sub.turn_id); } catch { /* ended */ } resolve({ status: "failed", text: "", error: "the review took too long" }); }, TurnManager.REVIEW_TIMEOUT_MS).unref());
      const res = await Promise.race([this.whenDone(sub.turn_id), timer]);
      if (res.status !== "complete") { setCard({ state: "failed", by: who.label, note: res.error ?? "the reviewer did not finish" }); return; }
      const r = parseFindings(res.text);
      if (r.unreadable) { this.deps.log(`review of chat ${o.chatId}: unreadable answer: ${res.text.slice(0, 200).replace(/\n/g, " ")}`); setCard({ state: "failed", by: who.label, note: "the reviewer did not answer in the expected form" }); return; }
      const items = findingItems(who.label, r.findings);
      setCard({ state: "done", by: who.label, count: items.length }, items);
    } catch (e) {
      this.deps.log(`review failed: ${e instanceof Error ? e.message : String(e)}`);
      try { if (reviewChat) setCard({ state: "failed", by: "the reviewer", note: "it could not run" }); } catch { /* best effort */ }
    } finally {
      this.reviewing.delete(o.chatId);
      if (reviewChat) { try { this.deleteChat(reviewChat); } catch { /* gone */ } }
    }
  }

  /** A chat that was on a model big enough that a model change should not re-read all of it (tokens). */
  private static readonly SWITCH_FRESH_TOKENS = 40_000;

  /** Auto model for one message: decides, applies the engine/model/effort to the chat, and says why (the chip on the reply). */
  private routeAuto(chat: ChatMeta, text: string, steps?: import("./ledger").PlanStep[]): { chat: ChatMeta; part: Extract<MessagePart, { kind: "route" }>; fresh: boolean; advise?: Advise } {
    const auto = chat.auto!;
    const l = this.deps.ledger?.get(chat.id);
    const transcript = this.deps.chats.transcript(chat.id);
    const lastReply = [...transcript].reverse().find((m) => m.role === "assistant" && m.status !== "streaming" && !m.voice && !m.worker);
    // A failure of this computer is no reason for a "fix" turn: another try cannot pass until it is set up.
    const lastCheckRed = !!lastReply?.parts?.some((p) => p.kind === "check" && p.items.some((x) => x.level === "fail" && x.code !== "env_blocked") && !p.items.some((x) => x.code === "env_blocked"));
    const failing = (l?.open_errors ?? []).filter((c) => !envBlocker(c.tail));
    const lastTier: RouteTier = auto.last_tier ?? tierOfModel(chat.engine, chat.model, chat.effort, auto.level);
    const since = l?.turns.at(-1)?.at ?? "";
    const paths = (l?.files_changed ?? []).filter((f) => f.at >= since).map((f) => f.path);
    let d = decide({
      text, ...(steps?.length ? { forceStep: steps[0]! } : {}), ...(l?.plan?.steps?.length ? { plan: l.plan.steps } : {}), openErrors: failing.length, lastCheckRed, lastTier, paths,
      hasHistory: transcript.some((m) => m.role === "assistant" && m.status === "complete" && !m.voice && !m.worker),
    });
    const from = { engine: chat.engine, ...(chat.model ? { model: chat.model } : {}) };
    const onOpus = chat.engine === "claude-code" && /opus/i.test(chat.model ?? "");
    // Saver does not stay on Opus just because the message is short.
    if (d.stay && auto.level === "saver" && onOpus) d = { ...d, stay: false, reasons: ["Saver does not stay on Opus"] };
    const step = l?.plan?.steps.find((s) => s.status === "in_progress")?.step.slice(0, 200) ?? "";
    // Fixes in a row on this step before this one: each was followed by another fix, so each of them failed.
    let failedFixes = 0;
    if (d.role === "fix") {
      for (let i = transcript.length - 1; i >= 0; i--) {
        const m = transcript[i]!;
        if (m.role !== "assistant" || m.voice || m.worker) continue;
        const r = m.parts?.find((p): p is Extract<MessagePart, { kind: "route" }> => p.kind === "route");
        if (r?.role !== "fix" || (r.step ?? "") !== step) break;
        failedFixes++;
        if (r.advice) break;
      }
    }
    const keep = (more: Partial<Extract<MessagePart, { kind: "route" }>> = {}): { chat: ChatMeta; part: Extract<MessagePart, { kind: "route" }>; fresh: boolean } => {
      if (onOpus) this.opusChats().add(chat.id);
      return { chat, part: { kind: "route", role: d.role, tier: d.tier, reasons: d.reasons, engine: chat.engine ?? "claude-code", ...(chat.model ? { model: chat.model } : {}), ...(chat.effort ? { effort: chat.effort } : {}), ...(d.role === "fix" ? { step } : {}), ...more }, fresh: false };
    };
    const opusBlocked = this.deps.autoModel?.opusBlocked() ?? false;
    // Stuck: the same worker carries on, with short advice from a stronger model in front of it.
    if (failedFixes >= STUCK_AFTER && l?.turns.length) {
      const who = advisorPick(auto.level, { opusBlocked, opusToday: this.opusChatsToday(chat.id) });
      if (/opus/.test(who.model)) this.opusChats().add(chat.id);
      d = { ...d, reasons: [...d.reasons, "two fixes in a row failed"] };
      return { ...keep({ advice: true, note: `Stuck: ${who.label} gives short advice, the same worker carries on.` }), advise: { ...who, step } };
    }
    if (d.stay) return keep();
    const options = { codexForBuild: !!auto.codex_for_build, codexModelIds: this.deps.autoModel?.codexModelIds() ?? [], opusBlocked, opusToday: this.opusChatsToday(chat.id), claudeOut: this.deps.autoModel?.claudeOut?.() ?? false };
    let c = chooseModel(auto.level, d, options);
    // The person's own words about models win over the table.
    let rule: { id: string; label: string } | undefined;
    if (this.deps.lessonsOn?.() !== false && this.deps.lessons) {
      const off = new Set(transcript.flatMap((m) => m.parts?.flatMap((p) => (p.kind === "route" && p.rule?.off ? [p.rule.id] : [])) ?? []));
      const words = steps?.length ? steps.map((s) => `${s.step} ${s.done_when ?? ""}`).join(" ") : text;
      const found = matchRule(this.deps.lessons.list(chat.workspace_id), d, words, steps?.length ? [] : paths, off);
      if (found) {
        const r = applyRule(auto.level, d, c, found, options);
        c = r.chosen;
        if (r.applied) rule = { id: found.lesson.id, label: found.label };
      }
    }
    const tier = c.tier ?? d.tier;
    const base = { kind: "route" as const, role: d.role, tier, reasons: d.reasons, ...(d.role === "fix" ? { step } : {}), ...(rule ? { rule } : {}) };
    const sameModel = c.engine === chat.engine && (c.model ?? "") === (chat.model ?? "");
    const sameAll = sameModel && (c.effort ?? "") === (chat.effort ?? "");
    // No brief, no switch: a conversation Opscode has no task record of cannot be handed over, so its model stays.
    if (!sameModel && this.deps.ledger && transcript.some((m) => m.role === "assistant" && m.status === "complete" && !m.voice && !m.worker) && !this.deps.ledger.get(chat.id)?.turns.length) {
      jot({ kind: "handoff", what: "skipped", workspace_id: chat.workspace_id, chat_id: chat.id, text: "no task record to brief from: the model was not changed" });
      return keep();
    }
    if (c.engine === "claude-code" && /opus/i.test(c.model ?? "")) this.opusChats().add(chat.id);
    let next = chat;
    let fresh = false;
    if (!sameAll) {
      next = this.deps.chats.setEngine(chat.id, { engine: c.engine, ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}) }) ?? chat;
      // A different model of the same engine would re-read the whole chat uncached: a big chat starts a fresh session with the pack instead.
      if (!sameModel && c.engine === chat.engine && (chat.usage?.context_tokens ?? 0) > TurnManager.SWITCH_FRESH_TOKENS && chat.engine_session) fresh = true;
    }
    next = this.deps.chats.setAuto(chat.id, { ...auto, last_tier: tier }) ?? next;
    if (!sameAll) this.chatsChanged();
    const part: Extract<MessagePart, { kind: "route" }> = { ...base, engine: c.engine, ...(c.model ? { model: c.model } : {}), ...(c.effort ? { effort: c.effort } : {}), ...(!sameModel ? { from } : {}), ...(fresh ? { fresh: true } : {}), ...(c.note ? { note: c.note } : {}) };
    return { chat: next, part, fresh };
  }

  /** Moves a chat to another engine (keeping the model it last used there) and tells the clients. */
  private switchEngine(chat: ChatMeta, to: "claude-code" | "codex"): ChatMeta {
    const model = lastModelOn(this.deps.ledger?.get(chat.id), to);
    const next = this.deps.chats.setEngine(chat.id, { engine: to, ...(model ? { model } : {}) }) ?? chat;
    this.chatsChanged();
    return next;
  }
}
