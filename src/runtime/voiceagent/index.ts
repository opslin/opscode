import type { ResumeVoice } from "../resume";
// Voice mode: a front agent you talk to, and a worker it briefs.
//
//   window mic (echo-cancelled) -> voiceagent.audio -> Whisper Large-v3 Turbo Q5 -> utterance
//   utterance -> the front agent (a hidden chat, any Claude Code / API model, only its own tools) -> sentences -> Kitten TTS -> window
//   the front agent starts / checks / stops the worker (the visible chat) with tools and is told when the worker finishes
//
// One session at a time (one microphone). Plan: docs/voice-mode-plan.md.

import { randomBytes, randomUUID } from "node:crypto";
import type { ChatMessage, ChatMeta, PermissionMode, RpcNotification, Settings, TurnEvent, Workspace } from "../../shared/protocol";
import type { Tool } from "../agent/tools";
import type { ChatStore } from "../chats";
import { listDir } from "../files";
import { KITTEN_LANGUAGES } from "../tts/kitten";
import { sameWork } from "./similar";
import { jot, repeatOf, type JournalInput } from "../journal";
import { hindiAnswer, replyGuide, spokenKind, voiceHint, type Spoken } from "./language";
import { askedForTrust, spokenTrust } from "./trust";
import { SentenceStream } from "../tts/speakable";
import type { TtsService } from "../tts";
import type { ChiefBrain, TurnManager } from "../turns";
import { BUDGET_STOPPED } from "../handoff";
import type { VoiceService } from "../voice";
import { joinPieces } from "../voice/endpoint";
import { countWords, echoShare, isEcho } from "./echo";
import { voiceBrowserTools } from "./browser";
import { voicePrompt } from "./prompt";
import { doneCheck as runDoneCheck, type CheckItem } from "../doneCheck";
import { projectHistory, savedChatHistory, summaryTitle, type HistoryNote } from "./projectHistory";
import { ResearchBudget, researchTools } from "./research";
import { VERIFY_ROUNDS, verdictOf } from "./verify";
import type { WebHost } from "../webTools";
import { voiceTools, type WorkerApi, type WorkerSpec } from "./tools";
import { describeProject, findFolders, findProjects, lookFolder, type ProjectFacts } from "./projects";
import type { EngineInfo } from "../engines/detect";
import { decide, taskGrantAsked, taskGrantOnly, type PermissionStore } from "../permissions";
import type { PermissionOffer } from "../../shared/protocol";
import { riskOf, type Risk } from "../engines/safety";
import { buildPack } from "../handoff";
import { decide as routeWork } from "../router";
import { blockedCommand } from "../envBlock";
import { SKIP_SAY_BACK } from "../lessons";
import type { GateEvent } from "../selfchange";
import type { UpgradeTalk } from "../upgradeTalk";
import { shipWords, UpgradeConversation, type ShipAction } from "./upgradeVoice";


export type AgentState = "starting" | "listening" | "hearing" | "thinking" | "speaking";
/** What the voice agent can run on: every engine that can take it over MCP (the model you talk to; the worker has its own). */
export type BrainEngine = "api" | "claude-code" | "codex" | "antigravity" | "qoder";
export const BRAIN_ENGINES: readonly string[] = ["claude-code", "codex", "antigravity", "qoder", "api"];
export interface Pick { engine?: string; model?: string; effort?: string; account_id?: string }
export interface StartOpts { workspace_id?: string; chat_id?: string; record_id?: string; muted?: boolean; brain?: Pick; worker?: Pick & { mode?: PermissionMode } }

/** The person's Mac, for the voice agent (src/runtime/hands.ts through the runtime). */
export interface VoiceComputer {
  /** Computer use is on and Accessibility is allowed. */
  ready(): Promise<boolean>;
  /** What is missing for clicking and typing in apps (opening apps needs neither). */
  status(): Promise<{ on: boolean; accessibility: boolean }>;
  /** After the person's yes: turns Computer use on and opens System Settings → Accessibility (they tick Opscode themselves). */
  setup(): Promise<string>;
  /** The computer_* tools for one session (each step's live line and its record for learning). */
  tools(o: { key: string; onAct(summary: string): void; onStep(step: unknown, ok: boolean): void }): Tool[];
  /** A plain command done with no AI ("open chrome"); null = not one. */
  instant(text: string): Promise<{ ok: boolean; say: string } | null>;
  /** A task learned before, replayed with no AI; null = none learned for these words. */
  replay(text: string, onAct: (what: string) => void): Promise<{ ok: boolean; say: string } | null>;
  /** Keeps a finished task's steps for next time (only plain, confirmed steps; see ReplayStore.learn). */
  learn(text: string, steps: { step: unknown; ok: boolean }[]): boolean;
}

export interface VoiceAgentDeps {
  resumeNote?(note?: ResumeVoice): void;
  shipWord?(chatId: string, session: string, action: ShipAction): void;
  /** The live Upgrade conversation: summary, "fix it", "Ship?", cleanup by talk (../upgradeTalk.ts). */
  upgrade?: UpgradeTalk;
  permissions?: PermissionStore;
  learnLessons?(workspaceId: string, chatId: string, text: string): void;
  /** What was learned for a project, in words: "don't ask before starting" turns the say-back off there. */
  lessonTexts?(workspaceId: string): string[];
  broadcast(n: RpcNotification): void;
  log(line: string): void;
  voice: VoiceService;
  tts: TtsService;
  turns: TurnManager;
  chats: ChatStore;
  workspace(id: string): Workspace | undefined;
  rootOf(w: Workspace): string;
  /** Every project (the voice agent can work in any of them). */
  workspaces?(): Workspace[];
  /** Adds a folder as a project (and tells the windows). */
  addWorkspace?(path: string): Workspace;
  /** The engines found on this Mac with their models (the cached list), or null before the first look. */
  engines?(): EngineInfo[] | null;
  /** The API key's model, when one is set up. */
  apiModel?(): string | undefined;
  /** The home folder the voice agent may look in (tests use a temporary one). */
  home?(): string;
  /** The person's Mac (computer use); absent where it is not available. */
  computer?: VoiceComputer;
  settings(): Settings;
  mcpUrl(): string;
  memory?(workspaceId: string): string;
  /** The engine a new chat starts on. */
  defaultEngine(): { engine: string; model?: string; effort?: string };
  /** Why an engine cannot run right now (not installed, not signed in), or undefined. */
  engineProblem(engine: string): string | undefined;
  /** The Browser panel's tools for this project (devices/browser.ts), or undefined when the window has no browser. */
  browser?(workspaceId: string, chatId: string): Tool[] | undefined;
  /** Opscode's saved-session diagnostics, exposed without shell access. */
  diagnostics?(): Tool[];
  /** The web host the chats use (web_search / web_read over Firecrawl or TinyFish), or undefined. */
  web?(): WebHost | undefined;
  /** Saved notes that apply to a project (its own and the global ones). */
  notes?(workspaceId: string): HistoryNote[];
  /** Saves (or replaces) the project summary note as a draft; throws when memory is off. */
  saveSummary?(workspaceId: string, title: string, body: string, chatId: string): void;
  /** One line about the project's rules files (CLAUDE.md …). */
  rules?(root: string): string;
  /** The local proof-before-done check (tests replace it). */
  doneCheck?: typeof runDoneCheck;
}

interface Approval { call_id: string; turn_id?: string; permission?: PermissionOffer; branch?: boolean; choices?: boolean; tool: string; summary: string; detail?: string; /** The agent has told the person about it (a plain spoken yes/no may now answer it). */ asked?: boolean }

/** A short, plain spoken yes or no ("okay, do it", "yes go ahead", "no, don't"); anything else is left to the agent. */
export function spokenAnswer(text: string): "yes" | "no" | null {
  const hindi = hindiAnswer(text);
  if (hindi) return hindi;
  const t = text.toLowerCase().replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.split(" ").length > 9) return null;
  if (/\b(but|wait|first|what|why|how|which|before|instead|later|maybe|not sure)\b/.test(t)) return null;
  if (/^(no|nope|nah|don't|do not|dont|stop|deny|denied|refuse|reject|cancel|not now|never)\b/.test(t)) return "no";
  if (/\b(no|don't|dont|not)\b/.test(t)) return null;
  if (/^(yes|yeah|yep|yup|ok|okay|sure|go ahead|go for it|do it|approve|approved|allow|allowed|confirm|confirmed|fine|alright|all right|right now do|please do|proceed)\b/.test(t)) return "yes";
  return null;
}
export { spokenTrust } from "./trust";

/** How risky a waiting approval looks from its card (the engines already let low-risk steps through in auto mode). */
export function approvalRisk(p: { tool: string; summary: string; detail?: string }): Risk {
  const text = `${p.tool} ${p.summary} ${p.detail ?? ""}`;
  if (/\b(delet|remov|rm\b|rmdir|drop|migrat|truncate|push|deploy|publish|release|reset --hard|--force|force[- ]push|sudo|wipe|destroy|purge|prune|clean -|unlink|db:)/i.test(text)) return "high";
  const cmd = (p.detail || p.summary).replace(/^Run\s+/i, "");
  return riskOf(cmd) === "high" ? "high" : "medium";
}

interface Worker {
  /** w1, w2, … in the order they were started. */
  id: string;
  chatId: string;
  /** The project it works in (each worker can be in a different one). */
  workspaceId: string;
  project: string;
  title: string;
  turnId?: string;
  status: "none" | "running" | "complete" | "failed" | "interrupted";
  startedAt?: number;
  endedAt?: number;
  current?: string;
  recent: string[];
  pending: Approval[];
  text: string;
  error?: string;
  /** Turns the front agent stopped itself (it already knows; no news). */
  stoppedByAgent: Set<string>;
  /** Messages for the worker that wait for its turn to end (work_tell). */
  later: string[];
  /** Times Opscode itself told the worker to carry on after it hit its step limit. */
  continues: number;
  /** Times Opscode sent it back by itself because its work was not proven (reset by the agent's own messages). */
  verifies: number;
  /** Why it is being re-checked now (shown in its status), while it is. */
  checking?: string;
  /** Where the agent's last instruction began, and every tool the worker used since: what the local check looks at. */
  chainStart: string;
  chainTools: { tool: string; summary: string }[];
  /** It may only read and report: no automatic fix rounds. */
  readonly?: boolean;
  /** The existing Upgrade chat owns its plan and approvals. */
  upgrade?: boolean;
}

interface Sess {
  lastIgnoredAt?: number;
  id: string;
  workspaceId: string;
  workspaceName: string;
  root: string;
  brainChat: string;
  /** The saved chat of this conversation: what is said appears there and stays after voice mode ends (display only for workers). */
  record: string;
  /** The line being heard / said right now (shown live in the record, then final). */
  liveUser: ChatMessage | null;
  liveAgent: ChatMessage | null;
  /** The person's last final line (a second piece said before any answer is joined into it). */
  lastUser: ChatMessage | null;
  /** This conversation continues an earlier one: the first agent turn gets a recap of it. */
  resumeRecap: boolean;
  /** What the hidden agent chat runs on (a fresh one is made from it every few turns). */
  brainPick: { engine: BrainEngine; model?: string; effort?: string; account_id?: string };
  brainTurns: number;
  /** The conversation in short (what the person said, what the agent said): carried into a fresh agent chat. */
  convo: { who: "person" | "you"; text: string }[];
  /** What the agent has said in the current turn. */
  saidNow: string;
  /** The chat the window shows (voice mode was opened in it); the first worker runs there if it is empty. */
  viewChat: string | null;
  workerPick: NonNullable<StartOpts["worker"]>;
  state: AgentState;
  hearing: boolean;
  brainTurn: string | null;
  ignoreTurn: string | null;
  pumping: boolean;
  ended: boolean;
  /** "say" is a line Opscode itself speaks, with no model; `after` runs once it is said. */
  queue: { kind: "heard" | "note" | "say"; text: string; after?: () => void }[];
  /** Voice mode in the Upgrade chat. */
  talk?: UpgradeConversation;
  /** This talk was brought back after a restart. */
  cameBack: boolean;
  /** When the person's latest speech began, and whether the agent's voice was still audible then. */
  speechAt: number;
  overAudio: boolean;
  buf: SentenceStream;
  /** The latest voice session (kept after it ends so a cut-off can say what was planned). */
  ttsId: string | null;
  /** True while that session still takes sentences (the reply is being written). */
  ttsOpen: boolean;
  ttsProblem?: boolean;
  playing: boolean;
  lastAudioEnd: number;
  spoken: { text: string; at: number }[];
  cutOff?: { said: string; partial: string; unsaid: string };
  files: string[];
  filesToBrain: Set<string>;
  filesToWorker: Set<string>;
  workers: Worker[];
  /** The person said "allow it yourself": workers' medium-risk steps go ahead; high-risk ones still ask. */
  trusted: boolean;
  tokens: Set<string>;
  tools: Tool[];
  /** Folders the agent looked at with folder_look (only those can be added as projects). */
  looked: Set<string>;
  /** The person's latest words (a risky step on the Mac needs a yes in them). */
  lastHeard: string;
  /** The person's latest final line, spoken or typed, whatever answered it: what work_trust checks. */
  latestWords: string;
  /** The latest line was typed: a spoken piece after it is its own message. */
  lastTyped?: boolean;
  /** When the agent last got words from the person: a new piece soon after, before any answer, belongs to the same message. */
  lastHeardAt: number;
  /** What the person last spoke, read from the words: Hindi, English or a mix. */
  heardLanguage?: Spoken;
  /** Steps on the Mac in the current reply, kept for learning when it worked. */
  compSteps: { step: unknown; ok: boolean }[];
  /** The words that started those steps. */
  compAsk: string;
  /** Research looks left for the brief being written. */
  budget: ResearchBudget;
}

const SPOKEN_KEEP = 8;
/** What a saved voice chat is called until the first words name it. */
const VOICE_TITLE = "Voice chat";
/** The agent's hidden chat is replaced by a fresh one (with a recap) after this many turns, so each turn stays small. */
export const BRAIN_ROTATE = 6;
const CONVO_KEEP = 12;
/** Workers that may run at the same time. */
export const MAX_RUNNING = 4;
/** A follow-up to a worker whose chat is this big (tokens) continues in a fresh chat with a short handoff: every step re-reads the whole chat. */
export const FRESH_CHAT_AT = 100_000;
const ECHO_WINDOW_MS = 1500;
/** Speech that began this long after the agent's voice ended is the person's, not the end of its own sentence. */
const SPEECH_GAP_MS = 300;
/** A second piece of speech within this long of the first, before any answer, is joined to it. */
const JOIN_WINDOW_MS = 30_000;
/** A read of the words slower than this is a journal event (voice feels stuck). */
const SLOW_DECODE_MS = 4000;
const BOOST_WHILE_SPEAKING = 2.4;
const clip = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n)}…` : t);
const tail = (t: string, n: number): string => (t.length > n ? `…${t.slice(-n)}` : t);

/** "40 seconds", "2 minutes", "1 hour 5 minutes". */
export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} second${s === 1 ? "" : "s"}`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.floor(m / 60);
  return `${h} hour${h === 1 ? "" : "s"}${m % 60 ? ` ${m % 60} minutes` : ""}`;
}

export class VoiceAgentService {
  private s: Sess | null = null;
  private readonly tokens = new Map<string, Tool[]>();
  private readonly unsubscribeTts?: () => void;

  constructor(private readonly d: VoiceAgentDeps) {
    this.unsubscribeTts = d.tts?.onProblem?.((problem) => {
      const s = this.s;
      if (!s || s.ended || s.ttsId !== problem.session) return;
      s.ttsProblem = true; s.ttsOpen = false; s.playing = false; s.lastAudioEnd = 0;
      this.d.voice.vad(s.id, 1);
      this.emit(s, "stop_audio");
      this.emit(s, "tts_problem", { code: problem.code, message: problem.message });
      this.setState(s, s.hearing ? "hearing" : "listening");
      this.wake(s);
    });
    // A crash can leave hidden chats behind; they are never listed, so nothing else would remove them.
    for (const id of d.chats.voiceChatIds()) { try { d.turns.deleteChat(id); } catch { /* gone */ } }
  }

  // ---- status / session --------------------------------------------------------------------------------------------------------

  async status(): Promise<{ helper: boolean; available: boolean; mic: string; voice_installed: boolean; speech_installed: boolean; running: string | null }> {
    const v = await this.d.voice.status();
    return { helper: v.helper, available: v.available, mic: v.mic, voice_installed: this.d.tts.status(this.d.settings().tts_engine).installed, speech_installed: v.installed !== false || v.download_bytes === undefined, running: this.s?.id ?? null };
  }

  private emit(s: Sess, ev: string, extra: Record<string, unknown> = {}): void {
    this.d.broadcast({ method: "voiceagent.event", params: { session: s.id, ev, ...extra } });
  }

  private setState(s: Sess, state: AgentState): void {
    if (s.state === state || s.ended) return;
    s.state = state;
    this.saveResume(s);
    this.emit(s, "state", { state });
  }

  private starting = false;
  private restarting = false;
  private shipQuestion?: string;
  private muted = false;

  hasWork(): boolean { return this.starting || !!this.s; }

  pauseForRestart(on: boolean): void { this.restarting = on; }

  private saveResume(s?: Sess): void {
    this.d.resumeNote?.(s ? { workspace_id: s.workspaceId, chat_id: s.viewChat ?? s.record, record_id: s.record,
      brain: s.brainPick, worker: s.workerPick, state: s.state, muted: this.muted } : undefined);
  }

  setMuted(session: string, muted: boolean): void {
    const s = this.require(session);
    this.muted = muted;
    this.saveResume(s);
  }

  sayForShip(session: string, text: string, ask: boolean): void {
    const s = this.require(session);
    this.shipQuestion = ask ? session : undefined;
    if (!text) return;
    s.ttsProblem = false;
    this.sayNow(s, [text]);
    this.closeVoice(s);
  }

  async start(o: StartOpts): Promise<{ session: string; chat_id: string | null; picks: Record<string, unknown> }> {
    if (this.restarting) throw new Error("Opscode is restarting.");
    if (this.hasWork()) throw new Error("Voice mode is already running.");
    this.starting = true;
    try { return await this.startSession(o); }
    finally { this.starting = false; }
  }

  private async startSession(o: StartOpts): Promise<{ session: string; chat_id: string | null; picks: Record<string, unknown> }> {
    const d = this.d;
    const ws = o.workspace_id ? d.workspace(o.workspace_id) : this.latestWorkspace();
    if (!ws) throw new Error(o.workspace_id ? "No such project." : "Add a project in Opscode first.");
    const root = d.rootOf(ws);
    const v = await d.voice.status();
    if (!v.helper || !v.available) throw new Error(v.error ?? "Voice mode is unavailable in this build.");
    if (v.installed === false && v.download_bytes !== undefined) throw new Error("Download Whisper in Settings → General → Voice before starting Voice Mode.");
    if (!d.tts.status(d.settings().tts_engine).installed) throw new Error("The voice is not installed yet. Install it first (Settings → General → Voice).");

    // What the front agent runs on: the pick from the window, else the saved setting, else the chat default.
    const set = d.settings();
    const def = d.defaultEngine();
    const engine = o.brain?.engine || set.voice_brain_engine || def.engine;
    // Not chosen: understanding and briefing is the deciding part, so Claude Code runs it on Sonnet.
    const model = o.brain?.model || set.voice_brain_model || (engine === "claude-code" ? "claude-sonnet-5-5" : engine === def.engine ? def.model : undefined);
    const effort = o.brain?.effort || set.voice_brain_effort || (engine === def.engine ? def.effort : undefined);
    if (!BRAIN_ENGINES.includes(engine)) throw new Error("Pick a model for the voice agent in the Voice button.");
    const problem = d.engineProblem(engine);
    if (problem) throw new Error(problem);

    // The saved chat of this conversation. The window's chat when it is empty (or already a saved voice chat: the talk continues
    // there); a chat that already has work stays a worker (w1) and the talk gets a chat of its own. Workers never run in the
    // saved chat: each gets its own, shown there as a box.
    let record: ChatMeta | undefined;
    let workChat: string | null = null;
    if (o.chat_id) {
      const c = d.chats.get(o.chat_id);
      if (!c || c.workspace_id !== ws.id || c.voice || c.chief || c.origin) throw new Error("That chat cannot be used for voice mode.");
      const hasWork = !!d.turns.ledger(c.id)?.turns.length || d.turns.runningChats().includes(c.id) || d.chats.transcript(c.id).some((m) => !m.voice && !m.worker);
      if (c.upgrade) workChat = c.id;
      else if (c.voice_record || !hasWork) record = c; else workChat = c.id;
    }
    if (o.record_id) {
      const saved = d.chats.get(o.record_id);
      if (saved?.workspace_id === ws.id && saved.voice_record && !saved.voice && !saved.chief && !saved.origin) record = saved;
    }
    let madeRecord = false;
    if (!record) {
      madeRecord = true;
      const dm = set.default_mode;
      let c = d.chats.create(ws.id, dm === "full" || dm === "read" ? dm : "auto");
      if (def.engine !== "api" || def.model || def.effort) c = d.chats.setEngine(c.id, { engine: def.engine as "api" | "claude-code" | "codex" | "antigravity" | "qoder", ...(def.model ? { model: def.model } : {}), ...(def.effort ? { effort: def.effort } : {}) }) ?? c;
      d.chats.rename(c.id, VOICE_TITLE);
      record = c;
    }
    const resumed = d.chats.transcript(record.id).filter((m) => m.voice && !m.voice.live && m.text.trim());
    d.chats.markVoiceRecord(record.id);
    // The list first: the window can only show a chat it knows.
    d.broadcast({ method: "chat.changed", params: { chats: d.chats.list() } });
    const viewChat = workChat && d.chats.get(workChat)?.upgrade ? workChat : null;

    // Names the recogniser should keep whole: the project and what is in its top folder.
    const words = [ws.name, ...(d.workspaces?.() ?? []).map((w) => w.name).filter((n) => n !== ws.name).slice(0, 40)];
    try { for (const e of listDir(root, "").entries.slice(0, 40)) words.push(e.name.replace(/\.[a-z0-9]+$/i, "")); } catch { /* unreadable */ }
    let s!: Sess;
    const early: Record<string, unknown>[] = [];
    const { session: id } = d.voice.converse({ locale: set.voice_locale, words, endMs: set.voice_end_ms, onlyMe: set.voice_only_me, strictness: set.voice_strictness }, (e) => {
      if (s && this.s === s) this.onHelper(s, e);
      else if (!s?.ended) early.push(e);
    });
    const brainPick = { engine: engine as BrainEngine, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(o.brain?.account_id ? { account_id: o.brain.account_id } : {}) };
    let chat: ChatMeta;
    try {
      chat = this.makeBrainChat(ws.id, id, brainPick);
    } catch (e) {
      d.voice.stop(true);
      // The chat made for this talk goes again (nothing was said in it).
      if (madeRecord) { d.chats.remove(record.id); d.broadcast({ method: "chat.changed", params: { chats: d.chats.list() } }); }
      throw e;
    }
    s = {
      id, workspaceId: ws.id, workspaceName: ws.name, root, brainChat: chat.id, record: record.id, liveUser: null, liveAgent: null, lastUser: null, resumeRecap: resumed.length > 0, brainPick, brainTurns: 0, convo: resumed.slice(-CONVO_KEEP).map((m) => ({ who: m.role === "user" ? "person" as const : "you" as const, text: clip(m.text, 600) })), saidNow: "", viewChat, workerPick: o.worker ?? {},
      state: "starting", hearing: false, brainTurn: null, ignoreTurn: null, pumping: false, ended: false, queue: [], buf: new SentenceStream(),
      ttsId: null, ttsOpen: false, playing: false, lastAudioEnd: 0, spoken: [], files: [], filesToBrain: new Set(), filesToWorker: new Set(),
      workers: [], trusted: this.d.permissions?.trusted(ws.id) ?? false, tokens: new Set(), tools: [], looked: new Set(), lastHeard: "", latestWords: "", lastHeardAt: 0, compSteps: [], compAsk: "", budget: new ResearchBudget(), speechAt: 0, overAudio: false, cameBack: !!o.record_id,
    };
    s.tools = [...voiceTools(this.api(s)), ...researchTools({ budget: s.budget, rootOf: (p) => (p ? d.rootOf(this.projectNamed(p)) : s.root), chatId: chat.id, workspaceId: ws.id, ...(d.web?.() ? { web: d.web() } : {}), used: (tool, what) => this.emit(s, "act", { kind: tool.startsWith("web") ? "browse" : "peek", tool, path: what, what }) }), ...voiceBrowserTools(d.browser?.(ws.id, chat.id) ?? [], (tool, what) => this.emit(s, "act", { kind: "browse", tool, what })), this.showWorkersTool(s)];
    if (d.diagnostics) s.tools.push(...d.diagnostics().map((t): Tool => ({ ...t, kind: "chief" })));
    // The person's Mac: the agent opens apps, reads them and clicks itself (no worker), when computer use is on.
    // Opening apps and websites always works (it is only the person's own command); clicking and typing need Computer use and
    // Accessibility, and until then the agent can offer to set them up.
    if (d.computer) {
      const full = await d.computer.ready().catch(() => false);
      s.tools.push(...this.computerTools(s, full ? undefined : ["computer_open", "computer_apps"]));
      if (!full) s.tools.push(this.computerSetupTool(s));
    }
    if (this.restarting) {
      this.s = s;
      this.end(s, "shutdown");
      throw new Error("Opscode is restarting.");
    }
    this.s = s;
    this.muted = !!o.muted;
    this.saveResume(s);
    // Restore saved workers before listening, so their running turns and replies
    // still reach the same voice conversation.
    const savedWorkers = o.record_id ? d.chats.transcript(record.id).flatMap((m) => m.worker ? [m.worker] : []) : [];
    const workerChats = new Set(savedWorkers.map((w) => w.chat_id));
    if (workChat) workerChats.add(workChat);
    for (const id of workerChats) {
      const meta = d.chats.get(id);
      const project = meta && d.workspace(meta.workspace_id);
      if (!meta || !project) continue;
      const l = d.turns.ledger(id);
      const lastTurn = l?.turns.at(-1);
      const running = d.turns.runningChats().includes(id);
      if (!running && !lastTurn && !meta.upgrade) continue;
      const saved = savedWorkers.find((w) => w.chat_id === id);
      const w = this.addWorker(s, id, saved?.title || meta.title || "This chat", project);
      if (saved && !s.workers.some((other) => other !== w && other.id === saved.id)) w.id = saved.id;
      if (meta.upgrade) w.upgrade = true;
      if (!saved) this.noteWorker(s, w);
      if (running) Object.assign(w, { status: "running", startedAt: Date.now() });
      else if (lastTurn) Object.assign(w, { status: lastTurn.status === "running" ? "interrupted" : lastTurn.status, endedAt: Date.parse(lastTurn.ended_at ?? l!.updated_at), text: l!.last_reply ?? "" });
    }
    for (const w of s.workers) this.emit(s, "worker", this.workerInfo(s, w));
    const upgrade = d.upgrade && s.workers.find((w) => w.upgrade);
    if (upgrade) s.talk = this.upgradeConversation(s, upgrade, d.upgrade!);
    const picks = this.picksInfo(s);
    this.emit(s, "picks", picks);
    // Load the voice now (and keep it loaded while voice mode is on), so the first reply is heard from its first word.
    d.tts.warm(true, d.settings().tts_engine);
    for (const e of early) this.onHelper(s, e);
    return { session: id, chat_id: viewChat ?? record.id, picks };
  }

  /** The project worked in last (its newest chat), else the first one. */
  private latestWorkspace(): Workspace | undefined {
    const d = this.d;
    const all = d.workspaces?.() ?? [];
    const last = d.chats.list().filter((c) => !c.voice).sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];
    return (last && d.workspace(last.workspace_id)) || all[0];
  }

  /** A plain command or a learned task, done with no model; false = let the agent handle it. */
  private async fast(s: Sess, text: string): Promise<boolean> {
    const c = this.d.computer;
    if (!c) return false;
    try {
      const inst = await c.instant(text);
      const r = inst ?? await c.replay(text, (what) => this.emit(s, "act", { kind: "computer", what }));
      // Nothing quick, a replay that no longer fits, or a quick command that failed (no such app…): the agent handles it.
      if (!r || !r.ok) return false;
      if (s.ended) return true;
      this.emit(s, "act", { kind: "computer", what: r.say, fast: true });
      this.remember(s, "person", text);
      this.remember(s, "you", r.say);
      s.ttsProblem = false;
      this.sayNow(s, [r.say]);
      this.closeVoice(s);
      return true;
    } catch { return false; }
  }

  /** "Show my workers": the mini screens of every worker in the middle of the screen. */
  private showWorkersTool(s: Sess): Tool {
    return {
      def: { name: "workers_show", description: "Show (on=true) or hide (on=false) a live preview of every worker in the middle of the person's screen: what each is doing, its project and model. Use it when they ask to see their workers or projects at work.", schema: { type: "object", properties: { on: { type: "boolean" } }, required: ["on"] } },
      kind: "chief",
      describe: (i) => ({ summary: i.on === false ? "Hide the workers" : "Show the workers" }),
      run: async (i) => {
        this.emit(s, "show_workers", { on: i.on !== false, workers: s.workers.map((w) => this.workerInfo(s, w)) });
        return { output: i.on === false ? "Hidden." : s.workers.length ? `Showing ${s.workers.length} worker${s.workers.length === 1 ? "" : "s"}.` : "Showing the workers view; no worker has started yet in this conversation (it also shows chats at work).", is_error: false };
      },
    };
  }

  /**
   * The Mac tools for the voice agent. A risky step (buy, send, delete, ⌘Q…) is not done until the person said yes: the tool
   * answers "ask first", and runs only when called again with confirmed=true right after a spoken yes.
   */
  private computerTools(s: Sess, only?: string[]): Tool[] {
    const c = this.d.computer!;
    const all = c.tools({ key: `voice-${s.id}`, onAct: (what) => this.emit(s, "act", { kind: "computer", what }), onStep: (step, ok) => { s.compSteps.push({ step, ok }); } });
    const raw = only ? all.filter((t) => only.includes(t.def.name)) : all;
    return raw.map((t) => ({
      ...t,
      def: { ...t.def, schema: { ...t.def.schema, properties: { ...((t.def.schema as { properties?: Record<string, unknown> }).properties ?? {}), confirmed: { type: "boolean", description: "true only when the person said yes to this exact risky step in their latest words." } } } },
      kind: "chief" as const,
      gate: undefined,
      run: async (i: Record<string, unknown>, ctx: Parameters<Tool["run"]>[1]) => {
        const g = t.gate ? await t.gate(i) : { rule: "auto" as const, summary: "" };
        if (g.rule === "deny") return { output: g.reason ?? "Not allowed.", is_error: true };
        if (g.rule === "ask" && !(i.confirmed === true && spokenAnswer(s.lastHeard) === "yes")) {
          return { output: `ASK FIRST: ${g.detail ?? g.summary}. Ask the person in one short question. Only after a clear yes, call again with confirmed true.`, is_error: true };
        }
        try {
          return await t.run(i, { ...ctx, approvedApp: g.app });
        } catch (e) {
          return { output: e instanceof Error ? e.message : String(e), is_error: true };
        }
      },
    }));
  }

  /** Clicking and typing in apps are not set up yet: after the person's yes, turn Computer use on and open Accessibility. */
  private computerSetupTool(s: Sess): Tool {
    return {
      def: { name: "computer_setup", description: "Set up clicking and typing in the person's apps: turns on Computer use in Opscode and opens System Settings → Accessibility, where the person must tick Opscode themselves. Only after they said yes to setting it up (confirmed true).", schema: { type: "object", properties: { confirmed: { type: "boolean", description: "true only when the person said yes to setting it up in their latest words." } }, required: ["confirmed"] } },
      kind: "chief",
      describe: () => ({ summary: "Set up computer use" }),
      run: async (i) => {
        if (!(i.confirmed === true && spokenAnswer(s.lastHeard) === "yes")) return { output: "ASK FIRST: ask the person if you should set up clicking and typing in their apps.", is_error: true };
        const said = await this.d.computer!.setup();
        return { output: said, is_error: false };
      },
    };
  }

  /** What the agent talks with and what new workers run on, for the window / notch to show. */
  private picksInfo(s: Sess): Record<string, unknown> {
    const def = this.d.defaultEngine();
    const w = s.workerPick;
    return {
      brain: { engine: s.brainPick.engine, ...(s.brainPick.model ? { model: s.brainPick.model } : {}), ...(s.brainPick.effort ? { effort: s.brainPick.effort } : {}) },
      worker: w.engine || w.model || w.effort ? { engine: w.engine || def.engine, ...(w.model ? { model: w.model } : {}), ...(w.effort ? { effort: w.effort } : {}) } : { engine: def.engine, ...(def.model ? { model: def.model } : {}), ...(def.effort ? { effort: def.effort } : {}), default: true },
    };
  }

  /**
   * Changes, mid-conversation, what the agent talks with (from its next reply: a fresh hidden chat on the new model that
   * starts with a recap, so nothing is forgotten) or what new workers run on (workers already running keep theirs).
   * worker {} = back to the default for new chats.
   */
  pick(session: string, p: { brain?: Pick; worker?: Pick }): Record<string, unknown> {
    const s = this.require(session);
    if (p.brain) {
      const engine = p.brain.engine || s.brainPick.engine;
      if (!BRAIN_ENGINES.includes(engine)) throw new Error("That engine cannot be the voice agent.");
      const problem = this.d.engineProblem(engine);
      if (problem) throw new Error(problem);
      // An API-key chat always uses the key's own model; a model only applies to the agent engines.
      s.brainPick = { engine: engine as BrainEngine, ...(p.brain.model && engine !== "api" ? { model: p.brain.model } : {}), ...(p.brain.effort ? { effort: p.brain.effort } : {}), ...(p.brain.account_id && engine === s.brainPick.engine ? { account_id: p.brain.account_id } : {}) };
      // The next turn starts a fresh hidden chat on the new model, with a recap of the conversation.
      s.brainTurns = BRAIN_ROTATE;
    }
    if (p.worker) {
      const engine = p.worker.engine;
      if (engine) { const problem = this.d.engineProblem(engine); if (problem) throw new Error(problem); }
      s.workerPick = { ...(s.workerPick.mode ? { mode: s.workerPick.mode } : {}), ...(engine ? { engine } : {}), ...(p.worker.model && engine !== "api" ? { model: p.worker.model } : {}), ...(p.worker.effort ? { effort: p.worker.effort } : {}) };
    }
    this.saveResume(s);
    const info = this.picksInfo(s);
    this.emit(s, "picks", info);
    return info;
  }

  /** A hidden chat for the agent, on the engine and account the person picked. */
  private makeBrainChat(workspaceId: string, session: string, p: Sess["brainPick"]): ChatMeta {
    const d = this.d;
    let chat = d.chats.create(workspaceId, "read");
    chat = d.chats.setEngine(chat.id, { engine: p.engine, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}) }) ?? chat;
    if (p.account_id && p.engine !== "api") chat = d.chats.pinAccount(chat.id, p.engine, p.account_id) ?? chat;
    d.chats.setVoice(chat.id, { session });
    return chat;
  }

  /** The window's microphone, 16 kHz mono Int16, base64. */
  audio(session: string, pcm: string): void {
    const s = this.s;
    if (s && s.id === session && !s.ended) this.d.voice.audio(s.id, pcm);
  }

  attach(session: string, paths: string[]): void {
    const s = this.require(session);
    for (const p of paths) if (!s.files.includes(p)) { s.files.push(p); s.filesToBrain.add(p); s.filesToWorker.add(p); }
    this.emit(s, "attached", { paths: s.files });
  }

  /** Typed words instead of speech (the keyboard fallback, and what tests use). */
  say(session: string, text: string): void {
    const s = this.require(session);
    const t = text.trim();
    if (!t) return;
    this.interrupt(session);
    s.heardLanguage = undefined;
    if (!this.permissionByVoice(s, t, { typed: true })) this.heard(s, t, { typed: true });
  }

  /** The agent is answering: thinking, or its voice is being made or played. */
  private busyTalking(s: Sess): boolean { return !!(s.playing || s.ttsOpen || s.brainTurn); }

  /** Recognised words that are the person, not the agent's own voice coming back: enough of them, and mostly not its words. */
  private realWords(s: Sess, text: string, min: number): boolean {
    const audible = s.playing || s.ttsOpen || Date.now() - s.lastAudioEnd < ECHO_WINDOW_MS;
    return countWords(text) >= min && !(audible && echoShare(text, s.spoken.map((x) => x.text)) >= 0.6);
  }

  /** The window started or finished playing the agent's voice. */
  playback(session: string, playing: boolean): void {
    const s = this.s;
    if (!s || s.id !== session || s.ended) return;
    if (playing && s.ttsProblem) return;
    s.playing = playing;
    this.d.voice.vad(s.id, playing ? BOOST_WHILE_SPEAKING : 1);
    if (playing) { this.setState(s, "speaking"); return; }
    s.lastAudioEnd = Date.now();
    if (!s.brainTurn && !s.pumping && !s.ttsOpen) { this.setState(s, s.hearing ? "hearing" : "listening"); this.wake(s); }
  }

  /** Cut the agent off now (the person spoke over it, or tapped). */
  interrupt(session: string): void {
    const s = this.s;
    if (!s || s.id !== session || s.ended) return;
    this.bargeIn(s);
  }

  stop(session: string): { stopped: boolean } {
    const s = this.s;
    if (!s || s.id !== session) return { stopped: false };
    this.end(s, "stopped");
    return { stopped: true };
  }

  close(): void { if (this.s) this.end(this.s, "shutdown"); this.unsubscribeTts?.(); }

  private require(session: string): Sess {
    const s = this.s;
    if (!s || s.id !== session || s.ended) throw new Error("Voice mode is not running.");
    return s;
  }

  private end(s: Sess, why: string): void {
    if (s.ended) return;
    s.ended = true;
    this.s = null;
    this.shipQuestion = undefined;
    this.saveResume();
    try { this.d.voice.stop(true); } catch { /* not listening */ }
    if (s.ttsId) { try { this.d.tts.stop(s.ttsId); } catch { /* gone */ } }
    try { this.d.tts.release(); } catch { /* gone */ }
    if (s.brainTurn) { try { this.d.turns.interrupt(s.brainTurn); } catch { /* gone */ } }
    for (const t of s.tokens) this.tokens.delete(t);
    for (const w of s.workers) this.d.turns.setTrusted?.(w.chatId, false);
    // The hidden chat is only the agent's memory of this talk; the saved chat and the worker chats stay.
    setTimeout(() => { try { this.d.turns.deleteChat(s.brainChat); } catch { /* gone */ } }, 300).unref?.();
    this.dropLive(s);
    this.finishAgent(s, "complete");
    this.d.chats.touch(s.record);
    this.d.chats.flush();
    this.d.broadcast({ method: "chat.changed", params: { chats: this.d.chats.list() } });
    this.emit(s, "ended", { why, chat_id: s.record });
  }

  // ---- the helper (microphone side) ---------------------------------------------------------------------------------------------

  /** Journal: a voice event of this talk (counted by the daily report). Never changes what voice mode does. */
  private jotVoice(s: Sess, what: Extract<JournalInput, { kind: "voice" }>["what"], extra: { ms?: number; detail?: string; score?: number; threshold?: number; closest?: string } = {}): void {
    jot({ kind: "voice", what, workspace_id: s.workspaceId, chat_id: s.record, ...extra });
  }

  /** Journal: a worker event (auto-continue, auto-verify, blocked, duplicate). */
  private jotWorker(s: Sess, what: Extract<JournalInput, { kind: "worker" }>["what"], w: { id: string; chatId?: string; workspaceId?: string } | undefined, detail?: string): void {
    jot({ kind: "worker", what, workspace_id: w?.workspaceId ?? s.workspaceId, chat_id: w?.chatId ?? s.record, ...(w ? { worker: w.id } : {}), ...(detail ? { detail } : {}) });
  }

  private onHelper(s: Sess, e: Record<string, unknown>): void {
    if (s.ended) return;
    const ev = String(e.ev ?? "");
    // Journal: a very slow read of the words (> 4 s), and a sentence held back because it sounded unfinished.
    if (typeof e.decode_ms === "number" && e.decode_ms > SLOW_DECODE_MS) this.jotVoice(s, "slow_decode", { ms: e.decode_ms });
    if (ev === "partial" && e.held === true) this.jotVoice(s, "held_unfinished");
    switch (ev) {
      case "ready": break;
      case "asset": this.emit(s, "asset", { progress: e.progress }); break;
      case "started": this.setState(s, "listening"); this.emit(s, "ready", { locale: e.locale, engine: e.engine }); s.talk?.begin(s.cameBack); break;
      case "speech":
        s.hearing = true;
        s.speechAt = Date.now();
        s.overAudio = s.playing || (s.lastAudioEnd > 0 && s.speechAt - s.lastAudioEnd < SPEECH_GAP_MS);
        // A sound is not yet a person: the agent's own voice coming back through the speakers starts "speech" too.
        // It is cut off only once real words are recognised (partial below, or the utterance).
        if (!this.busyTalking(s)) this.setState(s, "hearing");
        break;
      case "partial": {
        const text = String(e.text ?? "");
        this.emit(s, "partial", { text });
        const real = !this.busyTalking(s) || this.realWords(s, text, 2);
        if (this.busyTalking(s) && real) { this.bargeIn(s); this.setState(s, "hearing"); }
        // Shown live in the saved chat (the agent's own voice coming back is not).
        if (real) this.liveHeard(s, text);
        break;
      }
      case "ignored":
        // Another voice (the TV, a person nearby): nothing was heard, nothing is said back.
        s.hearing = false;
        this.dropLive(s);
        s.lastIgnoredAt = Date.now();
        this.jotVoice(s, "ignored_voice", { score: typeof e.score === "number" ? e.score : undefined, threshold: typeof e.threshold === "number" ? e.threshold : undefined, closest: typeof e.closest === "string" ? e.closest : undefined, ...(typeof e.ms === "number" ? { ms: e.ms } : {}), detail: String(e.why ?? "other_voice") });
        this.emit(s, "ignored", { why: e.why, score: e.score });
        this.setState(s, s.brainTurn ? "thinking" : s.playing ? "speaking" : "listening");
        break;
      case "voice_print": this.d.log(`voice: voiceprint ${String(e.state)}${e.message ? `: ${String(e.message)}` : ""}`); this.emit(s, "voice_print", { state: e.state }); break;
      case "noise":
        this.jotVoice(s, "noise", typeof e.ms === "number" ? { ms: e.ms } : {});
        s.hearing = false;
        this.dropLive(s);
        this.setState(s, s.brainTurn ? "thinking" : s.playing ? "speaking" : "listening");
        this.wake(s);
        break;
      case "utterance": {
        s.hearing = false;
        let text = String(e.text ?? "").trim();
        if (!text) { this.dropLive(s); this.setState(s, "listening"); this.wake(s); break; }
        // The agent's own words coming back through the speakers: not the person.
        const audible = s.playing || Date.now() - s.lastAudioEnd < ECHO_WINDOW_MS;
        if (audible && isEcho(text, s.spoken.map((x) => x.text))) { this.jotVoice(s, "echo"); this.dropLive(s); this.emit(s, "ignored", { text, why: "echo" }); this.setState(s, s.playing ? "speaking" : "listening"); this.wake(s); break; }
        // A word that fixes, ships or turns self-approval on is too short or too risky for the check above: heard over the agent's own voice saying it, it does not count.
        if ((s.talk?.isCommand(text, this.shipQuestion === s.id) || spokenTrust(text) === "on") && this.ownVoice(s, text)) {
          this.jotVoice(s, "echo");
          this.dropLive(s);
          this.emit(s, "ignored", { text, why: "echo" });
          this.setState(s, s.playing ? "speaking" : "listening");
          this.sayLater(s, "I heard that over my own voice. Please say it again.");
          break;
        }
        if (s.lastIgnoredAt !== undefined) {
          const gap = Date.now() - s.lastIgnoredAt;
          if (gap <= 10_000) this.jotVoice(s, "false_reject_guess", { ms: gap });
          s.lastIgnoredAt = undefined;
        }
        // Said again while the agent was still thinking and has not said a word: one message in two pieces, answered once.
        const more = !!s.brainTurn && !s.playing && !s.ttsOpen && !s.saidNow.trim() && !!s.lastHeard && !s.lastTyped && Date.now() - s.lastHeardAt < JOIN_WINDOW_MS;
        if (this.busyTalking(s)) this.bargeIn(s);
        if (this.shipAction(s, text)) { this.heard(s, text); break; }
        if (this.permissionByVoice(s, text)) break;
        if (more) this.jotVoice(s, "joined_pieces");
        if (more) { const at = s.convo.length - 1; if (at >= 0 && s.convo[at]!.who === "person" && s.convo[at]!.text === clip(s.lastHeard, 600)) s.convo.splice(at, 1); text = joinPieces(s.lastHeard, text); }
        s.heardLanguage = spokenKind(text);
        this.heard(s, text, { join: more });
        break;
      }
      case "done": case "cancelled": if (!s.ended) this.end(s, ev); break;
      case "error": {
        const code = String(e.code ?? "");
        this.jotVoice(s, "error", { detail: `${code}: ${String(e.message ?? "")}` });
        this.emit(s, "error", { code, message: String(e.message ?? "The microphone helper failed.") });
        if (["mic_denied", "locale", "asset", "audio", "unavailable", "helper_exit"].includes(code)) this.end(s, code);
        break;
      }
    }
  }

  // ---- the saved chat -------------------------------------------------------------------------------------------------------------
  // Everything said is written into the voice chat as it happens, in the language it was said in. These lines are for the screen only:
  // no engine reads them as history (ChatMessage.voice), so a worker never sees the Hindi conversation, only the English brief.

  private pushLine(s: Sess, msg: ChatMessage): void {
    const t = this.d.chats.transcript(s.record);
    t.push(msg);
    const keep = this.d.chats.historyMax(s.record);
    if (t.length > keep) t.splice(0, t.length - keep);
    this.d.chats.save(s.record);
    this.showLine(s, msg);
  }

  /** Tells the windows about a new or changed line of the saved chat. */
  private showLine(s: Sess, msg: ChatMessage): void {
    this.d.broadcast({ method: "chat.voice", params: { workspace_id: s.workspaceId, chat_id: s.record, message: { ...msg, ...(msg.voice ? { voice: { ...msg.voice } } : {}) } } });
  }

  private removeLine(s: Sess, msg: ChatMessage): void {
    const t = this.d.chats.transcript(s.record);
    const i = t.indexOf(msg);
    if (i >= 0) t.splice(i, 1);
    this.d.chats.save(s.record);
    this.d.broadcast({ method: "chat.voice", params: { workspace_id: s.workspaceId, chat_id: s.record, removed: msg.turn_id } });
  }

  private newLine(role: "user" | "assistant", text: string, voice: NonNullable<ChatMessage["voice"]>, status: ChatMessage["status"] = "complete"): ChatMessage {
    return { role, text, turn_id: `v-${randomUUID()}`, status, voice };
  }

  /** The words being heard right now (a partial): shown live; the final words replace them. */
  private liveHeard(s: Sess, text: string): void {
    const t = text.trim();
    if (!t || s.ended) return;
    const lang = spokenKind(t);
    if (s.liveUser) { s.liveUser.text = t; s.liveUser.voice = { lang, live: true }; this.showLine(s, s.liveUser); return; }
    s.liveUser = this.newLine("user", t, { lang, live: true }, "streaming");
    this.pushLine(s, s.liveUser);
  }

  /** What was heard turned out not to be for the agent (another voice, noise, the agent's own echo): the live line goes away. */
  private dropLive(s: Sess): void {
    if (!s.liveUser) return;
    const m = s.liveUser;
    s.liveUser = null;
    this.removeLine(s, m);
  }

  /** The final words of the person: the live line becomes the message (or joins the one before it). */
  private emitHeard(s: Sess, text: string, o: { join?: boolean; typed?: boolean } = {}): void {
    this.emit(s, "heard", { text });
    s.latestWords = text;
    const lang = spokenKind(text);
    // Typed while a sentence is still being heard: that live line stays for the spoken words.
    const live = o.typed ? null : s.liveUser;
    if (!o.typed) s.liveUser = null;
    const prev = s.lastUser;
    if (o.join && prev && this.d.chats.transcript(s.record).includes(prev)) {
      // A second piece said before any answer: one message.
      if (live) this.removeLine(s, live);
      prev.text = text;
      prev.voice = { lang, ...(prev.voice?.typed ? { typed: true } : {}) };
      this.d.chats.save(s.record);
      this.showLine(s, prev);
      return;
    }
    this.finishAgent(s, "complete");
    const m = live ?? this.newLine("user", text, { lang });
    m.text = text;
    m.status = "complete";
    m.voice = { lang, ...(o.typed ? { typed: true } : {}) };
    if (live) { this.d.chats.save(s.record); this.showLine(s, m); } else this.pushLine(s, m);
    s.lastUser = m;
    // The first words name the chat; later ones only bring it to the top.
    const c = this.d.chats.get(s.record);
    const unnamed = !c?.title || c.title === VOICE_TITLE;
    if (c?.title === VOICE_TITLE) this.d.chats.rename(s.record, text.replace(/\s+/g, " ").trim().slice(0, 50));
    this.d.chats.touch(s.record, text);
    if (unnamed) this.d.broadcast({ method: "chat.changed", params: { chats: this.d.chats.list() } });
  }

  /** What the agent says (sentences going to the voice) is added to its line in the saved chat. */
  private sayLine(s: Sess, text: string): void {
    const t = text.trim();
    if (!t) return;
    if (s.liveAgent) {
      s.liveAgent.text = `${s.liveAgent.text} ${t}`;
      s.liveAgent.voice = { lang: spokenKind(s.liveAgent.text), live: true };
      this.showLine(s, s.liveAgent);
      return;
    }
    s.liveAgent = this.newLine("assistant", t, { lang: spokenKind(t), live: true }, "streaming");
    this.pushLine(s, s.liveAgent);
  }

  /** The agent's line is complete (or it was cut off by the person). */
  private finishAgent(s: Sess, status: "complete" | "interrupted"): void {
    const m = s.liveAgent;
    if (!m) return;
    s.liveAgent = null;
    m.status = status;
    m.voice = { lang: spokenKind(m.text) };
    this.d.chats.save(s.record);
    this.showLine(s, m);
  }

  /** A worker started: a marker in the saved chat where its box goes (the worker has its own chat; this is display only). */
  private noteWorker(s: Sess, w: Worker): void {
    if (w.chatId === s.record) return;
    this.finishAgent(s, "complete");
    this.pushLine(s, { role: "assistant", text: "", turn_id: `v-${randomUUID()}`, status: "complete", worker: { id: w.id, chat_id: w.chatId, title: w.title } });
  }

  // ---- approvals answered by voice ---------------------------------------------------------------------------------------------

  private openApprovals(w: Worker): Approval[] {
    const lookup = this.d.turns.pendingApprovals;
    if (!lookup) return w.pending;
    const turn = lookup.call(this.d.turns, w.chatId);
    return turn?.cards.map((card) => ({
      call_id: card.call_id, turn_id: turn.turnId, tool: card.tool, summary: card.summary,
      ...(card.detail ? { detail: card.detail } : {}), ...(card.permission ? { permission: card.permission } : {}),
      ...(card.branch ? { branch: true } : {}), ...(card.choices?.length ? { choices: true } : {}),
      asked: w.pending.some((p) => p.call_id === card.call_id && p.turn_id === turn.turnId && p.asked),
    })) ?? [];
  }

  /** A spoken answer can select the only open request, even before the worker's question was read aloud. */
  private askedApproval(s: Sess): { w: Worker; p: Approval } | undefined {
    const open = s.workers.flatMap((w) => this.openApprovals(w).map((p) => ({ w, p })));
    const asked = open.filter(({ p }) => p.asked);
    return asked.length === 1 ? asked[0] : open.length === 1 ? open[0] : undefined;
  }

  private setTrust(s: Sess, on: boolean): string {
    this.d.permissions?.setTrusted(s.workspaceId, on);
    s.trusted = on;
    this.emit(s, "trust", { on });
    if (!on) return `Self-approval is off in ${s.workspaceName}.`;
    for (const w of s.workers) for (const p of this.openApprovals(w)) {
      if (this.relayAllows(s, w, p)) this.quietApprove(s, w, p);
    }
    const left = s.workers.reduce((n, w) => n + this.openApprovals(w).length, 0);
    const waiting = !left ? "" : ` ${left === 1 ? "One step is" : `${left} steps are`} still waiting for your yes.`;
    // Say only what happens: the hard floor (permissionFloor.ts) still asks, also for most commands on another server.
    return `Self-approval is on in ${s.workspaceName}. In Auto mode, everyday steps go ahead. Risky steps and changes on other servers still ask you.${waiting}`;
  }

  /** Self-approval for the session's project: the saved choice, which survives a restart. */
  private selfApproval(s: Sess): boolean { return this.d.permissions?.trusted(s.workspaceId) ?? s.trusted; }

  /** The agent's work_trust tool: off at any time; on only when the person's own latest words asked for it. */
  private workTrust(s: Sess, on: boolean): string {
    if (on && !this.selfApproval(s) && !askedForTrust(s.latestWords)) {
      throw new Error('Self-approval is still off: the person\'s latest words did not ask for it. Do not say it is on. Ask them to say or type "self approval on". There is no Settings switch for it.');
    }
    return this.setTrust(s, on);
  }

  private relayAllows(s: Sess, w: Worker, p: Approval): boolean {
    if (w.upgrade || p.branch || p.choices || w.workspaceId !== s.workspaceId) return false;
    const turnId = p.turn_id ?? w.turnId;
    if (!turnId) return false;
    const request = this.d.turns.pendingPermission?.(w.chatId, turnId, p.call_id);
    // Device tools, branch decisions and install choices have their own gates.
    if (request?.command === undefined) return false;
    const mode = this.d.chats.get(w.chatId)?.mode;
    return !!mode && mode !== "read" && decide(request, { id: w.workspaceId, root: s.root,
      ...(this.d.permissions ? { store: this.d.permissions } : {}) }, mode, !this.d.permissions && s.trusted) === "allow";
  }

  private permissionByVoice(s: Sess, text: string, o: { typed?: boolean } = {}): boolean {
    const upgrade = s.workers.some((w) => w.upgrade);
    if (!upgrade && this.d.permissions && taskGrantAsked(text)) {
      let note: string;
      try {
        note = this.d.permissions.grant({ id: s.workspaceId, root: s.root, name: s.workspaceName },
          `You asked on ${new Date().toLocaleDateString()} in chat ${s.record}.`);
        for (const w of s.workers) for (const p of this.openApprovals(w)) {
          if (this.relayAllows(s, w, p)) this.quietApprove(s, w, p);
        }
      } catch (e) {
        this.d.log(`permission grant failed: ${String(e)}`);
        note = "Could not save the task grant. Approvals still ask.";
      }
      this.permissionReply(s, text, note, o);
      // A longer message can carry the task in addition to the grant.
      return taskGrantOnly(text);
    }
    const always = /^(?:yes[, ]+)?(?:please )?(?:next time (?:approve|allow)(?: it| this)? yourself|(?:don['’]?t|do not) ask (?:me )?again (?:for|about) (?:this|it)|always (?:allow|approve) (?:this|it))[.!]?$/i.test(text.trim());
    if (!upgrade && always) {
      const a = this.askedApproval(s);
      if (!a?.p.permission) {
        this.permissionReply(s, text, "There is no single rule to save. Use the approval card to answer the request.", o);
      } else {
        this.emitHeard(s, text, o);
        this.remember(s, "person", text);
        this.resolveApproval(s, a.w, a.p, true, `The person chose ${a.p.permission.label}`, "voice", "allow");
      }
      return true;
    }
    const trust = upgrade ? null : spokenTrust(text);
    if (trust) {
      let note: string;
      try { note = this.setTrust(s, trust === "on"); }
      catch (e) {
        this.d.log(`project self-approval save failed: ${String(e)}`);
        note = "Could not save self-approval.";
      }
      // A short line is only about this: Opscode answers it. A longer one goes on to the agent too, which says the note
      // itself, so the line is written down once.
      if (text.trim().split(/\s+/).length > 14) {
        s.queue.push({ kind: "note", text: `<self_approval>Opscode already did this: ${note} Tell the person in a few words, then answer the rest of what they said.</self_approval>` });
        return false;
      }
      this.permissionReply(s, text, note, o);
      return true;
    }
    return this.answerByVoice(s, text, o);
  }

  private permissionReply(s: Sess, text: string, note: string, o: { typed?: boolean }): void {
    this.emitHeard(s, text, o);
    this.remember(s, "person", text);
    this.sayNow(s, [note]);
    this.closeVoice(s);
  }

  /** Approves without telling the agent (no tokens spent): self-approval, or a step the person already allowed. */
  private quietApprove(s: Sess, w: Worker, p: Approval): void {
    const turnId = p.turn_id ?? w.turnId;
    if (!turnId) return;
    try { if (!this.d.turns.approve(turnId, p.call_id, true, undefined, undefined, "auto").resolved) return; } catch { return; }
    w.pending = w.pending.filter((x) => x.call_id !== p.call_id);
    this.emit(s, "worker", this.workerInfo(s, w));
    this.emit(s, "approval", { worker: w.id, call_id: p.call_id, allow: true, auto: true });
  }

  /** A plain spoken yes/no to the approval the agent just asked about: answered at once, the agent only confirms. */
  private answerByVoice(s: Sess, text: string, o: { typed?: boolean } = {}): boolean {
    const a = this.askedApproval(s);
    const said = a ? spokenAnswer(text) : null;
    if (!a || !said) return false;
    // With an unread card, a bare answer is deliberate. A new instruction may start with "yes" too.
    if (!a.p.asked && !/^(?:yes|no|approve|approved|deny|allow|go ahead|yes go ahead|do it|refuse|proceed)[.!]?$/i.test(text.trim())) return false;
    this.emitHeard(s, text, o);
    this.remember(s, "person", text);
    this.resolveApproval(s, a.w, a.p, said === "yes", `The person said "${clip(text, 120)}"`);
    return true;
  }

  /** Answers a worker's approval (spoken yes/no, or the box's Allow/Deny) and tells the agent so it confirms in a few words. */
  private resolveApproval(s: Sess, w: Worker, p: Approval, allow: boolean, why: string, who: "user" | "voice" = "voice", remember?: "allow"): boolean {
    const turnId = p.turn_id ?? w.turnId;
    if (!turnId) return false;
    this.emit(s, "act", { kind: "visit", worker: w.id });
    let done = false;
    try { done = this.d.turns.approve(turnId, p.call_id, allow, remember, undefined, who).resolved; } catch { /* the turn ended */ }
    w.pending = w.pending.filter((x) => x.call_id !== p.call_id);
    this.emit(s, "worker", this.workerInfo(s, w));
    this.emit(s, "approval", { worker: w.id, call_id: p.call_id, allow });
    s.queue.push({ kind: "heard", text: `<approval_answered worker="${w.id}" title="${w.title}">${why}. ${done ? (allow ? "It was approved" : "It was refused") : "It had already been answered"}: ${clip(p.summary, 200)}. Confirm in a few words (for example "Done, it's going ahead."). Do not call work_approve.</approval_answered>` });
    this.setState(s, "thinking");
    void this.pump(s);
    return done;
  }

  /** The Allow / Deny buttons on a worker's box. */
  approve(session: string, callId: string, allow: boolean, remember?: "allow", chatId?: string): { ok: boolean } {
    const s = this.require(session);
    const matches = s.workers.filter((w) => !chatId || w.chatId === chatId)
      .flatMap((w) => this.openApprovals(w).filter((p) => p.call_id === callId).map((p) => ({ w, p })));
    const a = matches.length === 1 ? matches[0] : undefined;
    if (!a) return { ok: false };
    return { ok: this.resolveApproval(s, a.w, a.p, allow, `The person pressed ${allow ? "Allow" : "Deny"} on the worker's box`, "user", remember) };
  }

  // ---- the front agent ----------------------------------------------------------------------------------------------------------

  private shipAction(s: Sess, text: string): ShipAction | undefined {
    if (this.muted || !this.d.shipWord || !s.workers.some((w) => w.upgrade)) return undefined;
    return shipWords(text, { asking: !!s.talk?.asking, restart: this.shipQuestion === s.id });
  }

  /** The agent's voice saying these words can come back through the microphone. */
  private ownVoice(s: Sess, text: string): boolean {
    const justEnded = Date.now() - s.lastAudioEnd < ECHO_WINDOW_MS && !(s.speechAt > s.lastAudioEnd + SPEECH_GAP_MS);
    return (s.playing || s.overAudio || justEnded) && echoShare(text, s.spoken.map((x) => x.text)) >= 0.6;
  }

  private upgradeConversation(s: Sess, w: Worker, talk: UpgradeTalk): UpgradeConversation {
    return new UpgradeConversation({
      talk, chatId: w.chatId,
      say: (line, after) => this.sayLater(s, line, after),
      running: () => this.running(w),
      spoke: () => s.lastHeardAt > 0,
      alive: () => !s.ended,
      submit: (text, engineText) => { this.sendToWorker(s, w, text, false, engineText); this.setState(s, "thinking"); },
      log: (line) => this.d.log(line),
    });
  }

  /** The Upgrade copy's test gate began or ended. */
  upgradeGate(chatId: string, event: GateEvent): void {
    const s = this.s;
    if (s && !s.ended && s.talk?.chatId === chatId) s.talk.gate(event);
  }

  /** A line from Opscode itself: spoken when the person is not talking, after anything already waiting. */
  private sayLater(s: Sess, text: string, after?: () => void): void {
    if (s.ended) return;
    s.queue.push({ kind: "say", text, ...(after ? { after } : {}) });
    this.wake(s);
  }

  private heard(s: Sess, text: string, o: { join?: boolean; typed?: boolean } = {}): void {
    // "Delete that lesson" in Upgrade is done by Opscode at once, and is not itself something to learn from.
    if (s.talk && !shipWords(text, { asking: s.talk.asking, restart: this.shipQuestion === s.id })) {
      const done = s.talk.cleanup(text);
      if (done !== undefined) {
        this.emitHeard(s, text, o);
        s.lastHeard = text;
        s.lastHeardAt = Date.now();
        this.remember(s, "person", text);
        s.talk.offer = undefined;
        s.talk.asking = false;
        this.sayLater(s, done);
        return;
      }
    }
    // Journal: the person had to say it again (close to one of their last 5 lines in this talk, or "phir se", "नहीं"…).
    try {
      this.d.learnLessons?.(s.workspaceId, s.record, text);
      const rp = repeatOf(text, s.convo.filter((c) => c.who === "person").map((c) => c.text));
      if (rp) jot({ kind: "repeat", workspace_id: s.workspaceId, chat_id: s.record, text, ...rp });
    } catch { /* never breaks voice */ }
    this.emitHeard(s, text, o);
    s.lastHeard = text;
    s.lastHeardAt = Date.now();
    s.lastTyped = !!o.typed;
    const upgrade = s.workers.find((w) => w.upgrade);
    if (upgrade) {
      this.remember(s, "person", text);
      const action = o.typed ? undefined : this.shipAction(s, text);
      if (action) {
        if (action !== "ship") this.shipQuestion = undefined;
        if (s.talk) { s.talk.asking = false; s.talk.offer = undefined; }
        this.d.shipWord?.(upgrade.chatId, s.id, action);
        return;
      }
      if (s.talk?.heard(text)) return;
      if (this.running(upgrade)) {
        this.news(s, `<upgrade_status>The Upgrade chat is still working. The latest request was not submitted. Tell the person they can see progress in the Upgrade chat and can speak again after its reply.</upgrade_status>`);
      } else {
        try {
          this.sendToWorker(s, upgrade, text);
          this.setState(s, "thinking");
        } catch (e) { this.emit(s, "error", { code: "upgrade", message: e instanceof Error ? e.message : String(e) }); }
      }
      return;
    }
    // "Open Chrome" or a task done before: straight away, with no model at all.
    if (this.d.computer && !s.queue.length && !s.brainTurn) {
      void this.fast(s, text).then((done) => { if (!done && !s.ended) this.enqueue(s, text); });
      return;
    }
    this.enqueue(s, text);
  }

  private enqueue(s: Sess, text: string): void {
    s.queue.push({ kind: "heard", text });
    this.setState(s, "thinking");
    void this.pump(s);
  }

  /** Something other than speech happened (the worker has news): the agent speaks up unless the person is talking. */
  private wake(s: Sess): void {
    if (s.queue.length && !s.hearing && !s.pumping && !s.ended) void this.pump(s);
  }

  private async pump(s: Sess): Promise<void> {
    if (s.pumping || s.ended) return;
    s.pumping = true;
    try {
      while (s.queue.length && !s.ended) {
        if (s.hearing) break; // never talk over the person; their utterance (or the quiet) wakes this again
        // Do not start while the previous reply is still audible, unless the person spoke (they already cut it off).
        // News (no new words from the person) waits until the previous reply has been heard, so it is not talked over.
        if (s.queue[0]?.kind === "say" || !s.queue.some((i) => i.kind === "heard")) await this.quiet(s);
        if (s.ended || s.hearing) continue;
        if (s.queue[0]?.kind === "say") { this.speakLine(s, s.queue.shift()!); continue; }
        const next = s.queue.findIndex((i) => i.kind === "say");
        const items = s.queue.splice(0, next < 0 ? s.queue.length : next);
        if (items.length) await this.runBrain(s, items);
      }
    } finally {
      s.pumping = false;
    }
    if (!s.ended && !s.brainTurn && !s.playing && !s.ttsOpen) this.setState(s, s.hearing ? "hearing" : "listening");
  }

  private speakLine(s: Sess, line: Sess["queue"][number]): void {
    s.ttsProblem = false;
    this.sayNow(s, line.text.split(/(?<=[.?!])\s+/).filter(Boolean));
    this.closeVoice(s);
    this.remember(s, "you", line.text);
    line.after?.();
  }

  /** Resolves when the agent's voice is not playing (at most 25 s). */
  private async quiet(s: Sess): Promise<void> {
    for (const end = Date.now() + 25_000; (s.playing || s.ttsOpen || (s.ttsId !== null && this.d.tts.busy(s.ttsId))) && Date.now() < end && !s.ended && !s.hearing; ) await new Promise((r) => setTimeout(r, 60));
  }

  private async runBrain(s: Sess, items: Sess["queue"]): Promise<void> {
    s.budget.reset();
    const heard = items.filter((i) => i.kind === "heard").map((i) => i.text);
    const notes = items.filter((i) => i.kind === "note").map((i) => i.text);
    // Keep each turn small: after a few turns the agent continues in a fresh chat that starts with a short recap,
    // instead of re-reading the whole conversation every time.
    let recap = "";
    if (s.brainTurns >= BRAIN_ROTATE) {
      try {
        const old = s.brainChat;
        s.brainChat = this.makeBrainChat(s.workspaceId, s.id, s.brainPick).id;
        s.brainTurns = 0;
        setTimeout(() => { try { this.d.turns.deleteChat(old); } catch { /* gone */ } }, 300).unref?.();
        recap = this.recap(s);
        s.resumeRecap = false;
      } catch (e) { this.d.log(`voice: fresh agent chat failed: ${e instanceof Error ? e.message : String(e)}`); }
    }
    // A talk continued from an earlier one: the agent starts with a short recap of it.
    if (!recap && s.resumeRecap) { recap = this.recap(s); s.resumeRecap = false; }
    const selected = this.d.settings().tts_locale;
    const languageGuide = replyGuide(s.heardLanguage, selected === "hinglish" || KITTEN_LANGUAGES.includes(selected) ? selected : undefined);
    const parts: string[] = [this.workerLine(s), `<speech_language>${languageGuide}</speech_language>`, ...(recap ? [recap] : []), ...notes];
    if (s.cutOff) {
      const c = s.cutOff;
      parts.push(`<cut_off>You were interrupted.${c.said ? ` You had said: "${clip(c.said, 400)}".` : ""}${c.partial ? ` You were partway through: "${clip(c.partial, 300)}".` : ""}${c.unsaid ? ` You had not yet said: "${clip(c.unsaid, 400)}".` : ""}</cut_off>`);
      s.cutOff = undefined;
    }
    const newFiles = [...s.filesToBrain];
    if (newFiles.length) parts.push(`<attached>${newFiles.join(", ")}</attached>`);
    if (heard.length) parts.push(`<heard>${heard.join(" ")}</heard>`);
    if (heard.length) this.remember(s, "person", heard.join(" "));
    s.filesToBrain.clear();
    s.saidNow = "";
    s.ttsProblem = false;
    s.buf = new SentenceStream();

    let turnId: string;
    try {
      const r = this.d.turns.submit(s.workspaceId, s.brainChat, parts.join("\n"), { event: heard.length === 0, ...(newFiles.length ? { attachments: newFiles } : {}) });
      turnId = r.turn_id;
    } catch (e) {
      this.emit(s, "error", { code: "brain", message: e instanceof Error ? e.message : String(e) });
      return;
    }
    s.brainTurn = turnId;
    s.brainTurns++;
    if (heard.length) { s.compSteps = []; s.compAsk = heard.join(" "); }
    this.setState(s, "thinking");
    const res = await this.d.turns.whenDone(turnId);
    if (s.brainTurn === turnId) s.brainTurn = null;
    this.emit(s, "act", { kind: "home" });
    if (s.ended) return;
    if (s.ignoreTurn === turnId) { s.ignoreTurn = null; if (s.saidNow.trim()) this.remember(s, "you", `${s.saidNow.trim()} (cut off)`); return; } // cut off by the person: nothing more to say from it
    const rest = s.buf.flush();
    if (rest.length) this.sayNow(s, rest);
    // It did something on the Mac and every step was confirmed: next time these words replay it with no model.
    if (res.status === "complete" && s.compSteps.length && s.compAsk && this.d.computer) {
      try { if (this.d.computer.learn(s.compAsk, s.compSteps)) this.emit(s, "act", { kind: "learned", what: s.compAsk }); } catch { /* not kept */ }
      s.compSteps = [];
    }
    if (s.saidNow.trim()) this.remember(s, "you", s.saidNow.trim());
    // The agent has now told the person about these approvals: a plain spoken yes/no can answer them.
    const told = notes.join("\n");
    if (s.saidNow.trim()) for (const w of s.workers) for (const p of w.pending) if (told.includes(p.call_id)) p.asked = true;
    this.closeVoice(s);
    if (res.status === "failed") {
      this.emit(s, "error", { code: "brain", message: res.error ?? "The voice agent's model failed." });
      this.sayNow(s, ["Sorry, I couldn't reach my model just now. Try again in a moment."]);
      this.closeVoice(s);
    }
    if (!s.playing && !s.ttsOpen) this.setState(s, s.hearing ? "hearing" : "listening");
  }

  private remember(s: Sess, who: "person" | "you", text: string): void {
    s.convo.push({ who, text: clip(text, 600) });
    if (s.convo.length > CONVO_KEEP) s.convo.splice(0, s.convo.length - CONVO_KEEP);
  }

  /** What a fresh agent chat needs to carry on: the conversation in short and the workers (the <workers> line follows). */
  private recap(s: Sess): string {
    const lines = s.convo.map((c) => `${c.who === "person" ? "Person" : "You"}: ${clip(c.text, 300)}`);
    let text = lines.join("\n");
    if (text.length > 3000) text = `…${text.slice(-3000)}`;
    const briefs = s.workers.map((w) => `${w.id} "${w.title}"`).join(", ");
    return `<recap>This is a continuing voice conversation; earlier turns were summarised to keep things fast. Carry on naturally; do not mention the recap.\n${text || "(nothing said yet)"}${briefs ? `\nWorkers so far: ${briefs}.` : ""}</recap>`;
  }

  /** The reply is complete: the voice session ends after its last sentence. */
  private closeVoice(s: Sess): void {
    if (s.ttsId && s.ttsOpen) this.d.tts.finish(s.ttsId);
    s.ttsOpen = false;
    this.finishAgent(s, "complete");
  }

  /** Feeds sentences to the voice; the first one opens a live voice session (and the window starts playing). */
  private sayNow(s: Sess, sentences: string[]): void {
    if (s.ended || !sentences.length) return;
    try {
      if (!s.ttsProblem && (!s.ttsId || !s.ttsOpen)) {
        const settings = this.d.settings();
        const r = this.d.tts.speakLive({ engine: settings.tts_engine, voice: settings.tts_engine === "sarvam" ? settings.sarvam_voice : settings.voice_tts_voice || settings.tts_voice, language: settings.tts_locale, hint: voiceHint(s.heardLanguage) });
        s.ttsId = r.session;
        s.ttsOpen = true;
        this.d.voice.vad(s.id, BOOST_WHILE_SPEAKING);
        this.emit(s, "say_start", { tts: r.session });
      }
      if (!s.ttsProblem && s.ttsId) this.d.tts.feed(s.ttsId, sentences);
    } catch (e) {
      s.ttsProblem = true; s.ttsOpen = false; s.playing = false;
      this.d.voice.vad(s.id, 1);
      this.emit(s, "error", { code: "tts", message: e instanceof Error ? e.message : String(e) });
      this.setState(s, s.hearing ? "hearing" : "listening");
    }
    const now = Date.now();
    for (const t of sentences) s.spoken.push({ text: t, at: now });
    if (s.spoken.length > SPOKEN_KEEP) s.spoken.splice(0, s.spoken.length - SPOKEN_KEEP);
    s.saidNow += ` ${sentences.join(" ")}`;
    this.sayLine(s, sentences.join(" "));
    this.emit(s, "say", { text: sentences.join(" ") });
    if (!s.ttsProblem) this.setState(s, "speaking");
  }

  private bargeIn(s: Sess): void {
    this.jotVoice(s, "cut_off", { detail: s.playing || s.ttsOpen ? "while speaking" : "while thinking" });
    const snap = s.ttsId ? this.d.tts.snapshot(s.ttsId) : undefined;
    if (s.ttsId) { this.d.tts.stop(s.ttsId); s.ttsId = null; }
    s.ttsOpen = false;
    this.finishAgent(s, "interrupted");
    if (snap && snap.sentences.length) {
      const k = Math.max(0, Math.min(snap.played, snap.sentences.length));
      s.cutOff = { said: snap.sentences.slice(0, Math.max(0, k - 1)).join(" "), partial: k > 0 ? snap.sentences[k - 1] : "", unsaid: snap.sentences.slice(k).join(" ") };
    }
    if (s.brainTurn) { s.ignoreTurn = s.brainTurn; try { this.d.turns.interrupt(s.brainTurn); } catch { /* ended */ } }
    s.buf = new SentenceStream();
    if (s.playing) { s.playing = false; s.lastAudioEnd = Date.now(); }
    this.d.voice.vad(s.id, 1);
    this.emit(s, "stop_audio");
  }

  // ---- the front agent's brain (called by TurnManager for its hidden chat) ------------------------------------------------------

  /** Prompt, tools and where Claude Code reaches them, for one turn of the agent's own chat. */
  brain(chat: ChatMeta, _turnId: string): ChiefBrain | undefined {
    const s = this.s;
    if (!s || !chat.voice || chat.id !== s.brainChat) return undefined;
    const token = randomBytes(24).toString("hex");
    this.tokens.set(token, s.tools);
    s.tokens.add(token);
    const system = voicePrompt({ project: s.workspaceName, today: new Date().toDateString(), memory: this.d.memory?.(s.workspaceId) ?? "", browser: s.tools.some((t) => t.def.name === "browser_search"), computer: s.tools.some((t) => t.def.name === "computer_see") ? "full" : s.tools.some((t) => t.def.name === "computer_open") ? "open" : undefined, screen: s.tools.some((t) => t.def.name === "computer_screenshot"), diagnostics: s.tools.some((t) => t.def.name === "opscode_chat"), upgrade: s.workers.some((w) => w.upgrade), sayBack: this.saysBack(s.workspaceId) });
    return { system, tools: s.tools, mcp: { url: this.d.mcpUrl(), token } };
  }

  /** Say back what was understood, and wait for yes, before real work starts (Settings, and "don't ask" lessons). */
  private saysBack(workspaceId: string): boolean {
    return this.d.settings().voice_say_back === true && !(this.d.lessonTexts?.(workspaceId) ?? []).some((t) => SKIP_SAY_BACK.test(t));
  }

  /** Tools reachable with an MCP token. */
  toolsFor(token: string): Tool[] | undefined { return this.tokens.get(token); }

  // ---- turn events ---------------------------------------------------------------------------------------------------------------

  /** True for a chat that works for the voice agent right now (a question card there would wait for nobody). */
  isWorkerChat(chatId: string): boolean {
    const s = this.s;
    return !!s && !s.ended && s.workers.some((w) => w.chatId === chatId);
  }

  /** Every turn event in the runtime passes through here. */
  observe(ev: TurnEvent): void {
    const s = this.s;
    if (!s || s.ended) return;
    if (ev.chat_id === s.brainChat) this.onBrainEvent(s, ev);
    else { const w = s.workers.find((x) => x.chatId === ev.chat_id); if (w) this.onWorkerEvent(s, w, ev); }
  }

  private onBrainEvent(s: Sess, ev: TurnEvent): void {
    if (ev.turn_id === s.ignoreTurn) return;
    if (ev.type === "delta" && ev.text) {
      const sentences = s.buf.push(ev.text);
      if (sentences.length) this.sayNow(s, sentences);
    } else if (ev.type === "tool_start") {
      this.emit(s, "tool", { tool: ev.tool, summary: ev.summary });
    }
  }

  private onWorkerEvent(s: Sess, w: Worker, ev: TurnEvent): void {
    if (w.upgrade) s.talk?.event(ev);
    switch (ev.type) {
      case "started":
        if (w.turnId !== ev.turn_id) Object.assign(w, { turnId: ev.turn_id, status: "running", startedAt: Date.now(), endedAt: undefined, current: undefined, recent: [], pending: [], text: "", error: undefined });
        this.emit(s, "worker", this.workerInfo(s, w));
        break;
      case "delta": w.text += ev.text ?? ""; if (w.text.length > 20_000) w.text = w.text.slice(-12_000); break;
      case "tool_start":
        w.current = ev.summary ?? ev.tool ?? "working";
        w.recent.push(w.current);
        if (w.recent.length > 8) w.recent.shift();
        w.chainTools.push({ tool: ev.tool ?? "", summary: ev.summary ?? "" });
        if (w.chainTools.length > 200) w.chainTools.shift();
        this.emit(s, "worker", this.workerInfo(s, w));
        break;
      case "tool_end": w.current = undefined; break;
      case "approval_request": {
        // The summary comes with the card; fall back to the tool name.
        const summary = ev.summary ?? w.current ?? ev.tool ?? "a tool";
        const ap: Approval = { call_id: String(ev.call_id ?? ""), turn_id: ev.turn_id, tool: String(ev.tool ?? ""), summary,
          ...(ev.detail ? { detail: ev.detail } : {}), ...(ev.permission ? { permission: ev.permission } : {}),
          ...(ev.branch ? { branch: true } : {}), ...(ev.choices?.length ? { choices: true } : {}) };
        w.pending = [...w.pending.filter((p) => p.call_id !== ev.call_id), ap];
        this.emit(s, "worker", this.workerInfo(s, w));
        this.news(s, `<worker_update worker="${w.id}" title="${w.title}" status="waiting_for_approval">Wants to: ${clip(summary, 160)}${ev.detail && ev.detail !== summary ? ` (${clip(ev.detail, 160)})` : ""}. call_id ${ev.call_id}. Ask the person yes or no in one short sentence, no explanation.</worker_update>`);
        break;
      }
      case "approval_resolved": w.pending = w.pending.filter((p) => p.call_id !== ev.call_id || (p.turn_id ?? w.turnId) !== ev.turn_id); this.emit(s, "worker", this.workerInfo(s, w)); break;
      case "completed": case "failed": case "interrupted": {
        w.status = ev.type === "completed" ? "complete" : ev.type;
        w.endedAt = Date.now();
        w.current = undefined;
        w.pending = [];
        w.checking = undefined;
        if (ev.error) w.error = ev.error;
        this.emit(s, "worker", this.workerInfo(s, w));
        const mine = !!ev.turn_id && w.stoppedByAgent.delete(ev.turn_id);
        if (w.upgrade) {
          if (!mine && !s.talk?.turnEnded(ev)) {
            this.reportWorker(s, w, ev);
            s.talk?.afterReport(ev);
          }
          break;
        }
        // Messages queued with work_tell go to the worker now.
        if (w.later.length && ev.type !== "failed") {
          const msg = w.later.splice(0).join("\n\n");
          setImmediate(() => { try { this.sendToWorker(s, w, msg); } catch (e) { this.d.log(`voice: queued message failed: ${e instanceof Error ? e.message : String(e)}`); } });
          break;
        }
        if (mine) break;
        // An engine that stops after a fixed number of steps says so at the end of its turn. That is not news: carry on.
        if (ev.type === "completed" && /_\(Stopped after \d+ steps/.test(w.text.slice(-300)) && w.continues < 4) {
          w.continues++;
          this.jotWorker(s, "auto_continue", w, `step limit, continue ${w.continues}`);
          const more = "You stopped at your step limit. Carry on with the same task from where you stopped. Do not repeat reading you already did. Work in small pieces and finish each before reading more.";
          setImmediate(() => { try { this.sendToWorker(s, w, more, true); } catch (e) { this.d.log(`voice: continue failed: ${e instanceof Error ? e.message : String(e)}`); } });
          break;
        }
        // Opscode paused the turn at its context limit: the work is not finished. Carry on (the next turn starts fresh), unless
        // Opscode's own continue got there first.
        if (ev.type === "completed" && w.text.slice(-600).includes(`_(${BUDGET_STOPPED}`) && w.continues < 4) {
          w.continues++;
          this.jotWorker(s, "auto_continue", w, `context limit, continue ${w.continues}`);
          const more = "Opscode paused your last turn to keep the chat small. This is a fresh session with a hand-off: carry on with the same task from where it stopped. Check the real files first, and do not redo work that is done.";
          setImmediate(() => setImmediate(() => { if (s.ended || this.running(w)) return; try { this.sendToWorker(s, w, more, true); } catch (e) { this.d.log(`voice: continue failed: ${e instanceof Error ? e.message : String(e)}`); } }));
          break;
        }
        // Proof before done: Opscode checks locally (no model) and sends the worker back by itself when the work is not proven.
        if (ev.type === "completed" && !w.readonly) { w.checking = "checking the work"; void this.verifyThenReport(s, w, ev); break; }
        this.reportWorker(s, w, ev);
        break;
      }
    }
  }

  /** The local check after a worker's turn: not proven -> a silent fix-and-verify round (at most VERIFY_ROUNDS); else the outcome goes to the agent. */
  private async verifyThenReport(s: Sess, w: Worker, ev: TurnEvent): Promise<void> {
    let extra = "";
    try {
      const items = await this.checkWork(s, w);
      jot({ kind: "proof", workspace_id: w.workspaceId, chat_id: w.chatId, ...(ev.turn_id ? { turn_id: ev.turn_id } : {}), fails: items.filter((x) => x.level === "fail").map((x) => x.code ?? x.text), warns: items.filter((x) => x.level === "warn").map((x) => x.code ?? x.text) });
      // The person (or a queued message) sent the worker on while the check ran: that turn will report by itself.
      if (s.ended || w.turnId !== ev.turn_id || this.running(w)) { w.checking = undefined; return; }
      const tails = (this.d.turns.ledger(w.chatId)?.open_errors ?? []).slice(0, 3).map((c) => c.tail);
      const blocked = blockedCommand(this.d.turns.ledger(w.chatId)?.commands ?? [], w.chainStart);
      const v = verdictOf({ items, reply: w.text, tails, round: w.verifies, ...(blocked ? { blocked } : {}) });
      if (v.kind === "retry") {
        w.verifies++;
        w.checking = `round ${w.verifies} of ${VERIFY_ROUNDS}: ${clip(v.reasons[0] ?? "not proven", 140)}`;
        this.d.log(`voice: ${w.id} not proven (${v.reasons.join(" | ")}); round ${w.verifies}`);
        this.jotWorker(s, "auto_verify", w, `round ${w.verifies}: ${v.reasons[0] ?? "not proven"}`);
        this.sendToWorker(s, w, v.message, true);
        return;
      }
      if (v.kind === "report" && v.blocker) this.jotWorker(s, "blocked", w, v.blocker);
      if (v.kind === "report") extra = `Opscode's own check${w.verifies ? ` (after sending it back ${w.verifies} time${w.verifies === 1 ? "" : "s"} to fix and verify)` : ""} still finds this NOT proven: ${v.open.join("; ")}.${v.blocker ? ` The blocker, in its words: ${v.blocker}` : ""}\nThis is NOT done. Tell the person plainly what is not proven${v.blocker ? " and the exact blocker" : ""}, and what you suggest next. Do not say it works.`;
      else if (w.verifies) extra = `Opscode sent the worker back ${w.verifies} time${w.verifies === 1 ? "" : "s"} to fix and verify, and its local check now passes.`;
    } catch (e) { this.d.log(`voice: done check failed: ${e instanceof Error ? e.message : String(e)}`); }
    w.checking = undefined;
    if (!s.ended) this.reportWorker(s, w, ev, extra);
  }

  /** Runs doneCheck on everything the worker did since the agent's last instruction. */
  private async checkWork(s: Sess, w: Worker): Promise<CheckItem[]> {
    const l = this.d.turns.ledger(w.chatId);
    if (!l) return [];
    const ws = this.d.workspace(w.workspaceId);
    const check = this.d.doneCheck ?? runDoneCheck;
    return check({ since: w.chainStart, root: ws ? this.d.rootOf(ws) : s.root, commands: l.commands, openErrors: l.open_errors, changed: l.files_changed, tools: w.chainTools, reply: w.text, ...(l.plan?.steps?.length ? { plan: l.plan.steps } : {}) });
  }

  /** Tells the agent a worker's turn ended (it speaks when the person is not talking). */
  private reportWorker(s: Sess, w: Worker, ev: TurnEvent, extra = ""): void {
    const files = this.filesChanged(w);
    const took = w.startedAt ? span(Date.now() - w.startedAt) : "a while";
    const open = this.openErrors(w);
    const others = s.workers.filter((x) => x !== w && x.status === "running").length;
    this.news(s, `<worker_update worker="${w.id}" title="${w.title}" status="${w.status}" took="${took}">\n${ev.type === "completed" ? "The worker's own report (its last words):" : `The worker ${ev.type === "failed" ? "failed" : "was stopped"}${w.error ? `: ${clip(w.error, 300)}` : ""}. Its last words:`}\n${tail(w.text.trim(), 1800) || "(it said nothing)"}${files.length ? `\nFiles changed: ${files.join(", ")}` : ""}${open.length ? `\nCommands that still fail: ${open.join("; ")}` : ""}${extra ? `\n${extra}` : ""}\nTell the person the result in one to three sentences${s.workers.length > 1 ? `, naming the work ("${w.title}")` : ""}. Do not claim anything was verified that the worker did not say it verified.${others ? ` ${others} other worker${others === 1 ? " is" : "s are"} still running.` : ""}\n</worker_update>`);
  }

  /** News for the agent: it speaks up as soon as the person is not talking. */
  private news(s: Sess, text: string): void {
    s.queue.push({ kind: "note", text });
    this.wake(s);
  }

  // ---- the workers (each its own visible chat) ----------------------------------------------------------------------------------

  private filesChanged(w: Worker): string[] {
    const l = this.d.turns.ledger(w.chatId);
    return (l?.files_changed ?? []).slice(-12).map((f) => f.path.split("/").pop() ?? f.path);
  }
  private openErrors(w: Worker): string[] {
    const l = this.d.turns.ledger(w.chatId);
    return (l?.open_errors ?? []).slice(0, 3).map((c) => `${clip(c.cmd, 80)} (exit ${c.exit ?? "?"})`);
  }

  private workerInfo(s: Sess, w: Worker): Record<string, unknown> {
    const ask = w.pending[0];
    const meta = this.d.chats.get(w.chatId);
    return { engine: meta?.engine ?? "api", ...(meta?.model ? { model: meta.model } : {}), ...(meta?.effort ? { effort: meta.effort } : {}), project: w.project, workspace_id: w.workspaceId, id: w.id, title: w.title, status: w.status, started_at: w.startedAt, ended_at: w.endedAt, current: w.current, files: this.filesChanged(w).length, waiting: w.pending.length, chat_id: w.chatId, view: w.chatId === s.viewChat, ...(ask ? { ask: { call_id: ask.call_id, summary: clip(ask.summary, 160), ...(ask.detail ? { detail: clip(ask.detail, 240) } : {}), ...(ask.permission ? { permission: ask.permission } : {}) } } : {}) };
  }

  private addWorker(s: Sess, chatId: string, title: string, ws: Workspace): Worker {
    let number = s.workers.length + 1;
    while (s.workers.some((w) => w.id === `w${number}`)) number++;
    const w: Worker = { id: `w${number}`, chatId, workspaceId: ws.id, project: ws.name, title: clip(title.trim() || "Work", 60), status: "none", recent: [], pending: [], text: "", stoppedByAgent: new Set(), later: [], continues: 0, verifies: 0, chainStart: new Date().toISOString(), chainTools: [] };
    s.workers.push(w);
    const active = this.d.turns.pendingApprovals?.(chatId);
    if (active) {
      w.status = "running";
      w.turnId = active.turnId;
      w.pending = active.cards.map((p) => ({ call_id: p.call_id, turn_id: active.turnId, tool: p.tool, summary: p.summary,
        ...(p.detail ? { detail: p.detail } : {}), ...(p.permission ? { permission: p.permission } : {}),
        ...(p.branch ? { branch: true } : {}), ...(p.choices?.length ? { choices: true } : {}) }));
    }
    return w;
  }

  /** The worker a tool means: the one named, else the latest. */
  private pickWorker(s: Sess, id: string | undefined): Worker {
    if (!s.workers.length) throw new Error("There is no worker yet. Use work_start with a full brief.");
    if (!id) return s.workers[s.workers.length - 1];
    const w = s.workers.find((x) => x.id === id.trim().toLowerCase());
    if (!w) throw new Error(`No worker ${id}. Workers: ${s.workers.map((x) => `${x.id} "${x.title}"`).join(", ")}.`);
    return w;
  }

  private stateOf(w: Worker): string {
    if (w.pending.length) return `waiting for the person's approval: ${w.pending.map((p) => `${clip(p.summary, 120)} (call_id ${p.call_id})`).join("; ")}`;
    if (w.checking && !w.pending.length && (w.status as string) === "complete") return "finished its turn; Opscode is checking the work";
    if (w.status === "running") return [`running for ${span(Date.now() - (w.startedAt ?? Date.now()))}${w.checking ? ` (sent back by Opscode to fix and verify, ${w.checking})` : ""}`, w.current ? `now: ${clip(w.current, 100)}` : "thinking"].join(" · ");
    if (w.status === "none") return "not started";
    return `${w.status === "complete" ? "finished" : w.status} ${w.endedAt ? `${span(Date.now() - w.endedAt)} ago` : ""}`.trim();
  }

  /** One line the agent sees with everything the person says. */
  private workerLine(s: Sess): string {
    const mark = this.selfApproval(s) ? "[self-approval on] " : "";
    if (!s.workers.length) return `<workers>${mark}none yet. Nothing has been handed over.</workers>`;
    const shown = s.workers.filter((w, i) => w.status === "running" || w.pending.length || i >= s.workers.length - 4);
    return `<workers>${mark}${shown.map((w) => { const f = this.filesChanged(w).length; return `${w.id} "${w.title}"${w.workspaceId !== s.workspaceId ? ` [${w.project}]` : ""}: ${this.stateOf(w)}${f ? ` · ${f} file${f === 1 ? "" : "s"} changed` : ""}`; }).join(" | ")}</workers>`;
  }

  /** The full picture of one worker for work_status. */
  private statusReport(w: Worker): string {
    const l = this.d.turns.ledger(w.chatId);
    const meta = this.d.chats.get(w.chatId);
    const lines: string[] = [`${w.id} "${w.title}"`, `state: ${this.stateOf(w)}`, `project: ${w.project} · runs on ${meta?.engine ?? "api"}${meta?.model ? ` ${meta.model}` : ""}${meta?.effort ? ` (${meta.effort} effort)` : ""}`];
    if (w.recent.length) lines.push(`recent steps: ${w.recent.slice(-6).join(" → ")}`);
    const files = (l?.files_changed ?? []).map((f) => f.path);
    if (files.length) lines.push(`files changed (${files.length}): ${files.slice(-15).join(", ")}`);
    if (l?.plan?.steps.length) lines.push(`plan: ${l.plan.steps.map((p) => `[${p.status}] ${clip(p.step, 90)}`).join("; ")}`);
    const bad = l?.open_errors ?? [];
    if (bad.length) lines.push(`commands still failing: ${bad.slice(0, 3).map((c) => `${clip(c.cmd, 80)} (exit ${c.exit ?? "?"}): ${clip(c.tail.trim().split("\n").slice(-3).join(" / "), 200)}`).join(" | ")}`);
    for (const p of w.pending) lines.push(`needs approval (call_id ${p.call_id}): ${p.summary}${p.detail ? ` — ${clip(p.detail, 300)}` : ""}`);
    if (w.error) lines.push(`error: ${clip(w.error, 300)}`);
    const text = w.text.trim() || l?.last_reply || "";
    if (text) lines.push(`its last words: ${tail(text, 1500)}`);
    return lines.join("\n");
  }

  /** A fresh chat for new work: the window's chat if nothing has run in it yet, else a new one (no old history to pay for). */
  private newWorkerChat(s: Sess, ws: Workspace, spec: WorkerSpec = {}): string {
    const d = this.d;
    const custom = !!(spec.engine || spec.model || spec.effort);
    const def = d.defaultEngine();
    // What the person asked for this worker wins over the voice-mode pick, which wins over the default.
    const p = custom ? { ...s.workerPick, engine: spec.engine ?? s.workerPick.engine, model: spec.model, effort: spec.effort ?? s.workerPick.effort, account_id: spec.engine && spec.engine !== s.workerPick.engine ? undefined : s.workerPick.account_id } : s.workerPick;
    const engine = (p.engine || def.engine) as "api" | "claude-code" | "codex" | "antigravity" | "qoder";
    const dm = d.settings().default_mode;
    // Voice workers run on their own: Auto (only risky steps ask) unless the person picked a mode, or Full access / Read-only is the default.
    let chat = d.chats.create(ws.id, spec.readonly ? "read" : p.mode ?? (dm === "full" || dm === "read" ? dm : "auto"));
    const model = p.model || (p.engine ? undefined : def.model);
    const effort = p.effort || (p.engine ? undefined : def.effort);
    if (engine !== "api" || model || effort) chat = d.chats.setEngine(chat.id, { engine, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }) ?? chat;
    if (p.account_id && engine !== "api") chat = d.chats.pinAccount(chat.id, engine, p.account_id) ?? chat;
    // The list first: the window can only show a chat it knows.
    d.broadcast({ method: "chat.changed", params: { chats: d.chats.list() } });
    return chat.id;
  }

  /**
   * The worker's chat has grown long: move it to a fresh chat and return the handoff (goal, decisions, files changed, last reply) to put
   * before the next message. Undefined when the chat is still small or nothing was recorded.
   */
  private freshChatIfLong(s: Sess, w: Worker): string | undefined {
    const d = this.d;
    const old = d.chats.get(w.chatId);
    const ctx = old?.usage?.context_tokens ?? 0;
    const l = d.turns.ledger(w.chatId);
    if (!old || ctx < FRESH_CHAT_AT || !l || !l.turns.length) return undefined;
    const engine = old.model ? `${old.engine ?? "api"}/${old.model}` : old.engine ?? "api";
    const pack = buildPack(l, w.chatId, { kind: "full", from: engine, to: engine }, { withMessages: true })
      .replace(/^<handoff[^>]*>\n[^\n]*/, `<handoff fresh="true">\nThis continues earlier work from a chat that had grown long (about ${Math.round(ctx / 1000)}k tokens); it was moved to this fresh chat so each step stays small. Opscode recorded what happened. Trust it, but check the real files before you change anything.`);
    const was = w.chatId;
    let chat = d.chats.create(w.workspaceId, old.mode);
    if (old.engine && old.engine !== "api") chat = d.chats.setEngine(chat.id, { engine: old.engine, ...(old.model ? { model: old.model } : {}), ...(old.effort ? { effort: old.effort } : {}) }) ?? chat;
    d.chats.rename(chat.id, w.title);
    w.chatId = chat.id;
    if (!d.permissions && s.trusted) d.turns.setTrusted?.(chat.id, true);
    // The list first: the window can only show a chat it knows.
    d.broadcast({ method: "chat.changed", params: { chats: d.chats.list() } });
    if (s.viewChat === was) { s.viewChat = chat.id; this.emit(s, "bind", { chat_id: chat.id }); }
    return pack;
  }

  private sendToWorker(s: Sess, w: Worker, text: string, auto = false, engineText?: string): string {
    // A new instruction from the agent starts a new chain for the local check; Opscode's own fix rounds and step-limit nudges continue the old one.
    if (!auto) Object.assign(w, { verifies: 0, checking: undefined, chainStart: new Date().toISOString(), chainTools: [] });
    const files = [...s.filesToWorker];
    const fresh = !this.d.chats.get(w.chatId)?.title;
    // Attached files live in the session's own project; a worker in another project gets them named in the message instead.
    const here = w.workspaceId === s.workspaceId;
    const note = !here && files.length ? `\n\nFiles the person attached (in the project ${s.workspaceName}, folder ${s.root}): ${files.join(", ")}` : "";
    const r = this.d.turns.submit(w.workspaceId, w.chatId, text + note, { ...(here && files.length ? { attachments: files } : {}), ...(engineText ? { engineText: engineText + note, event: true } : {}) });
    s.filesToWorker.clear();
    // The first message names a chat after its first words; the agent's own short title is better.
    if (fresh) { this.d.chats.rename(w.chatId, w.title); this.d.broadcast({ method: "chat.changed", params: { chats: this.d.chats.list() } }); }
    if (w.turnId !== r.turn_id) Object.assign(w, { turnId: r.turn_id, status: "running", startedAt: Date.now(), endedAt: undefined, current: undefined, recent: [], pending: [], text: "", error: undefined });
    this.emit(s, "worker", this.workerInfo(s, w));
    return r.turn_id;
  }

  private running(w: Worker): boolean { return this.d.turns.runningChats().includes(w.chatId); }

  private home(): string { return this.d.home?.() ?? process.env.HOME ?? "/"; }

  private facts = new Map<string, { at: number; f: ProjectFacts }>();
  private factsOf(root: string, name: string): ProjectFacts {
    const hit = this.facts.get(root);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.f;
    const f = describeProject(root, name);
    this.facts.set(root, { at: Date.now(), f });
    return f;
  }

  private projectFolder(ws: Workspace): { root: string; error?: undefined } | { root?: undefined; error: string } {
    try { return { root: this.d.rootOf(ws) }; }
    catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  }

  private matchProjects(all: Workspace[], query: string) {
    return findProjects(all, query, (w) => {
      const folder = this.projectFolder(w);
      return folder.root ? this.factsOf(folder.root, w.name) : { name: w.name, path: w.path, what: "", kind: [], git: false, top: [] };
    });
  }

  /** The project named in spoken words: its id, its exact name, or the one clearly best match. */
  private projectNamed(name: string): Workspace {
    const all = this.d.workspaces?.() ?? [];
    const exact = all.find((w) => w.id === name || w.name.toLowerCase() === name.toLowerCase());
    if (exact) return exact;
    const m = this.matchProjects(all, name);
    if (m.length && m[0].score >= 0.7 && (m.length === 1 || m[0].score - m[1].score >= 0.15)) return all.find((w) => w.id === m[0].id)!;
    throw new Error(m.length ? `"${name}" could be: ${m.map((x) => x.name).join(", ")}. Ask the person which one.` : `No project called "${name}". Projects: ${all.map((w) => w.name).join(", ") || "none"}.`);
  }

  private projectsList(): string {
    const d = this.d;
    const all = d.workspaces?.() ?? [];
    if (!all.length) return "No projects yet.";
    const last = new Map<string, number>();
    for (const c of d.chats.list()) if (!c.voice) last.set(c.workspace_id, Math.max(last.get(c.workspace_id) ?? 0, Date.parse(c.updated_at) || 0));
    return all
      .sort((a, b) => (last.get(b.id) ?? 0) - (last.get(a.id) ?? 0))
      .map((w) => {
        const folder = this.projectFolder(w);
        const f = folder.root ? this.factsOf(folder.root, w.name) : undefined;
        const t = last.get(w.id);
        return [w.name, w.path, folder.error, f?.kind.join(", "), f?.what && clip(f.what, 120), t && `last worked on ${span(Date.now() - t)} ago`].filter(Boolean).join(" — ");
      })
      .join("\n");
  }

  private projectFind(q: string): string {
    const all = this.d.workspaces?.() ?? [];
    const m = this.matchProjects(all, q);
    const lines = m.map((x) => `project "${x.name}" (${x.path}) — match ${Math.round(x.score * 100)}% by ${x.why}`);
    if (!m.length || m[0].score < 0.7) {
      const roots = new Set(all.map((w) => w.path));
      const folders = findFolders(q, this.home(), 4).filter((f) => !roots.has(f.path));
      for (const f of folders) lines.push(`folder (not a project yet) ${f.path} — match ${Math.round(f.score * 100)}%`);
    }
    return lines.length ? lines.join("\n") : `Nothing matches "${q}". Ask the person for another name, or where the folder is.`;
  }

  /** Checks a worker spec against what is installed; the engine/model/effort the worker will get. */
  private checkSpec(spec: WorkerSpec): WorkerSpec {
    const out: WorkerSpec = {};
    if (spec.engine) {
      const e = spec.engine.toLowerCase().replace(/\s+/g, "-").replace(/^claude$/, "claude-code").replace(/^openai$|^chatgpt$/, "codex").replace(/^(api|key|provider)$/, "api");
      if (!["api", "claude-code", "codex", "antigravity", "qoder"].includes(e)) throw new Error(`Unknown engine "${spec.engine}". Use models_list.`);
      const problem = this.d.engineProblem(e);
      if (problem) throw new Error(problem);
      out.engine = e;
    }
    if (spec.model) {
      const engine = out.engine ?? this.d.defaultEngine().engine;
      const info = this.d.engines?.()?.find((x) => x.id === engine);
      if (info?.models.length) {
        const want = spec.model.toLowerCase();
        const m = info.models.find((x) => x.id.toLowerCase() === want) ?? info.models.find((x) => x.label.toLowerCase() === want) ?? info.models.find((x) => x.id.toLowerCase().includes(want) || x.label.toLowerCase().includes(want));
        if (!m) throw new Error(`${info.label} has no model "${spec.model}". It has: ${info.models.map((x) => x.label).join(", ")}.`);
        out.model = m.id;
        if (spec.effort && m.efforts?.length && !m.efforts.includes(spec.effort)) throw new Error(`${m.label} takes effort ${m.efforts.join(", ")}.`);
      } else out.model = spec.model;
      if (!out.engine) out.engine = engine;
    }
    if (spec.effort) {
      if (!["low", "medium", "high", "xhigh", "max"].includes(spec.effort)) throw new Error("Effort is low, medium, high, xhigh or max.");
      out.effort = spec.effort;
    }
    if (spec.readonly) out.readonly = true;
    return out;
  }

  private modelsList(): string {
    const d = this.d;
    const def = d.defaultEngine();
    const lines = [`default for new workers: ${def.engine}${def.model ? ` ${def.model}` : ""}${def.effort ? `, ${def.effort} effort` : ""}`];
    for (const e of d.engines?.() ?? []) {
      if (!e.found) continue;
      lines.push(`${e.id} (${e.label}${e.version ? ` ${e.version}` : ""}): ${e.models.length ? e.models.slice(0, 12).map((m) => `${m.label} [${m.id}]${m.efforts?.length ? ` efforts ${m.efforts.join("/")}` : ""}`).join("; ") : "its own default model"}`);
    }
    const api = d.apiModel?.();
    if (api && !d.engineProblem("api")) lines.push(`api (your API key): ${api}`);
    return lines.join("\n");
  }

  /** The tools' view of the session. */
  private api(s: Sess): WorkerApi {
    return {
      root: s.root,
      workStart: (brief, title, spec = {}) => {
        const busy = s.workers.filter((w) => this.running(w));
        if (busy.length >= MAX_RUNNING) throw new Error(`${busy.length} workers are already running (${busy.map((w) => `${w.id} "${w.title}"`).join(", ")}). Wait for one to finish, add to one with work_tell, or stop one.`);
        const ws = spec.project ? this.projectNamed(spec.project) : this.d.workspace(s.workspaceId);
        if (!ws) throw new Error("The current project is gone. Name one from projects_list.");
        if (!spec.separate) {
          const named = (title || brief.split("\n")[0]).replace(/^Goal:\s*/i, "");
          const same = s.workers.find((w) => w.workspaceId === ws.id && w.status !== "none" && (this.running(w) || Date.now() - (w.endedAt ?? 0) < 3 * 3600_000) && sameWork(w.title, named));
          if (same) this.jotWorker(s, "duplicate_blocked", same, named);
          if (same) throw new Error(`${same.id} "${same.title}" already has this work (${this.stateOf(same)}). Send the follow-up to it with work_tell worker "${same.id}" instead of starting another. Call work_start again with separate true only if the person clearly asked for a second, separate worker.`);
        }
        // A small, easy change or a look-only worker starts at once; anything more is said back first.
        const asked = routeWork({ text: s.lastHeard || title || "", openErrors: 0, lastCheckRed: false, hasHistory: false });
        if (!spec.confirmed && !spec.readonly && this.saysBack(ws.id) && !(asked.role === "chore" && !asked.sensitive)) {
          throw new Error("Not started yet. Say back in one short sentence what you understood and ask \"Shall I start?\". After a clear yes in their latest words, call work_start again with confirmed true.");
        }
        const pick = this.checkSpec(spec);
        const w = this.addWorker(s, this.newWorkerChat(s, ws, pick), title || brief.split("\n")[0].replace(/^Goal:\s*/i, ""), ws);
        if (spec.readonly) w.readonly = true;
        s.budget.reset();
        this.emit(s, "act", { kind: "start", worker: w.id });
        this.sendToWorker(s, w, brief);
        this.noteWorker(s, w);
        const meta = this.d.chats.get(w.chatId);
        const on = `${meta?.engine ?? "api"}${meta?.model ? ` ${meta.model}` : ""}${meta?.effort ? `, ${meta.effort} effort` : ""}`;
        return `Started ${w.id} ("${w.title}") in project ${ws.name}, on ${on}, in its own chat. It will report when it finishes; you will be told.${busy.length ? ` ${busy.length} other worker${busy.length === 1 ? " is" : "s are"} still running.` : ""}`;
      },
      projectRoot: (name) => { const ws = this.projectNamed(name); return this.d.rootOf(ws); },
      projectsList: () => this.projectsList(),
      projectFind: (q) => this.projectFind(q),
      folderLook: (path) => {
        const f = lookFolder(path, this.home());
        s.looked.add(f.path);
        const known = (this.d.workspaces?.() ?? []).find((w) => w.path === f.path);
        this.emit(s, "act", { kind: "peek", path: f.path });
        return [
          `folder: ${f.path}${known ? ` (already the project "${known.name}")` : " (not a project yet)"}`,
          f.kind.length ? `looks like: ${f.kind.join(", ")}${f.git ? ", a git repository" : ""}` : f.git ? "a git repository" : "",
          f.what ? `what it says about itself: ${f.what}` : "",
          `inside (${f.entries.length}${f.truncated ? "+" : ""}): ${f.entries.map((e) => (e.dir ? `${e.name}/` : e.name)).join(", ")}`,
          f.readme ? `README start: ${f.readme}` : "",
        ].filter(Boolean).join("\n");
      },
      folderFind: (name) => {
        const hits = findFolders(name, this.home());
        if (!hits.length) return `No folder named like "${name}" in the usual places. Ask the person where it is.`;
        const roots = new Set((this.d.workspaces?.() ?? []).map((w) => this.d.rootOf(w)));
        return hits.map((h) => `${h.path}${roots.has(h.path) ? " (already a project)" : ""}`).join("\n");
      },
      projectAdd: (path) => {
        if (!this.d.addWorkspace) throw new Error("Projects cannot be added from voice mode here.");
        const real = [...s.looked].find((p) => p === path.trim() || p.endsWith(`/${path.trim().replace(/^\/+|\/+$/g, "")}`));
        if (!real) throw new Error("Look at the folder with folder_look first, tell the person what it is, and ask.");
        const ws = this.d.addWorkspace(real);
        return `Added. The project is called "${ws.name}" (${real}). Workers can now work in it: pass project "${ws.name}" to work_start.`;
      },
      modelsList: () => this.modelsList(),
      workTell: async (id, message, interrupt) => {
        s.budget.reset();
        const w = this.pickWorker(s, id);
        if (w.upgrade) throw new Error("Only the person's own words can continue the Upgrade chat. Do not send an approval on their behalf.");
        this.emit(s, "act", { kind: "visit", worker: w.id });
        if (!this.running(w)) {
          const fresh = this.freshChatIfLong(s, w);
          this.sendToWorker(s, w, fresh ? `${fresh}\n\n${message}` : message);
          return `Sent to ${w.id}. It is on it.${fresh ? " (Its chat had grown long, so it continues in a fresh chat with a short summary.)" : ""}`;
        }
        if (!interrupt) { w.later.push(message); return `${w.id} is busy; your message reaches it as soon as its current turn ends.`; }
        const t = w.turnId;
        if (t) { w.stoppedByAgent.add(t); this.d.turns.interrupt(t); await this.d.turns.whenDone(t); }
        this.sendToWorker(s, w, message);
        return `Stopped what ${w.id} was doing and sent the new direction.`;
      },
      workStatus: (id) => {
        if (!s.workers.length) return "No worker has been started. Nothing has been handed over.";
        if (id) { const w = this.pickWorker(s, id); this.emit(s, "act", { kind: "visit", worker: w.id }); return this.statusReport(w); }
        const show = s.workers.filter((w) => w.status === "running" || w.pending.length).concat(s.workers.slice(-2)).filter((w, i, a) => a.indexOf(w) === i);
        for (const w of show) this.emit(s, "act", { kind: "visit", worker: w.id });
        return show.map((w) => this.statusReport(w)).join("\n\n");
      },
      workStop: (id) => {
        const w = this.pickWorker(s, id);
        if (!this.running(w) || !w.turnId) return `${w.id} is not running.`;
        this.emit(s, "act", { kind: "visit", worker: w.id });
        w.stoppedByAgent.add(w.turnId);
        w.later = [];
        this.d.turns.interrupt(w.turnId);
        return `Stopped ${w.id}.`;
      },
      workApprove: (callId, allow) => {
        const candidates = s.workers.flatMap((w) => this.openApprovals(w).filter((p) => p.call_id === callId).map((p) => ({ w, p })));
        const a = candidates.length === 1 ? candidates[0] : undefined;
        const turnId = a?.p.turn_id ?? a?.w.turnId;
        if (!a || !turnId) throw new Error("No worker is waiting on that approval.");
        if (!allow || !this.relayAllows(s, a.w, a.p)) throw new Error("Ask the person to say yes or no, or use the approval card.");
        this.emit(s, "act", { kind: "visit", worker: a.w.id });
        const r = this.d.turns.approve(turnId, a.p.call_id, allow, undefined, undefined, "auto");
        return r.resolved ? (allow ? "Approved." : "Refused.") : "That approval had already been answered.";
      },
      workTrust: (on) => this.workTrust(s, on),
      budget: () => s.budget.take(),
      projectHistory: (project, count, savedChats, query) => {
        const ws = project ? this.projectNamed(project) : this.d.workspace(s.workspaceId);
        if (!ws) throw new Error("The current project is gone. Name one from projects_list.");
        this.emit(s, "act", { kind: "peek", path: `${ws.name} history` });
        const d = this.d;
        const history = { chats: (wid: string) => d.chats.list(wid), transcript: (id: string) => d.chats.transcript(id) };
        if (savedChats || query) return savedChatHistory(history, { workspaceId: ws.id, name: ws.name, count, query });
        const folder = this.projectFolder(ws);
        return projectHistory({ ...history, ledger: (id) => d.turns.ledger(id), notes: (wid) => d.notes?.(wid) ?? [], ...(d.rules ? { rules: d.rules } : {}) }, { workspaceId: ws.id, name: ws.name, root: folder.root, count });
      },
      projectSummarySave: (project, text) => {
        if (!this.d.saveSummary) throw new Error("Notes cannot be saved from voice mode here.");
        const ws = project ? this.projectNamed(project) : this.d.workspace(s.workspaceId);
        if (!ws) throw new Error("The current project is gone. Name one from projects_list.");
        this.d.saveSummary(ws.id, summaryTitle(ws.name), text.trim(), s.brainChat);
        return `Saved the summary of ${ws.name} as a note. It is a draft until the person keeps it in Memory; project_history shows it from now on.`;
      },
      peeked: (path) => this.emit(s, "act", { kind: "peek", path }),
      browsed: (tool) => this.emit(s, "act", { kind: "browse", tool }),
    };
  }
}
