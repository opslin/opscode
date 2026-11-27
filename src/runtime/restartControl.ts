import type { ChatStore } from "./chats";
import type { ResumeStore } from "./resume";
import type { SelfChange } from "./selfchange";
import type { TurnManager } from "./turns";
import type { VoiceAgentService } from "./voiceagent";
import type { VoiceService } from "./voice";
import type { ShipResult } from "../main/shipUpdater";

export interface RestartControlDeps {
  key?: string;
  startupPending: boolean;
  turns: TurnManager;
  resume: ResumeStore;
  chats: ChatStore;
  selfChange: SelfChange;
  voiceAgent: VoiceAgentService;
  voice: VoiceService;
  root(chatId: string): string | undefined;
  flush(): void;
  /** How an update ended: voice mode in Upgrade says it once. */
  shipped?(result: ShipResult): void;
  /** Starts timed work (automations, Conductors) that was held back while an update was being checked. */
  onStarted?(): void;
}

export class RestartControl {
  private pending: boolean;
  private openChat?: string;

  constructor(private readonly d: RestartControlDeps) {
    this.pending = d.startupPending;
    if (this.pending) {
      d.turns.pauseForRestart(true);
      d.voiceAgent.pauseForRestart(true);
    }
  }

  checkKey(key: string): void {
    if (!this.d.key || key !== this.d.key) throw new Error("This action belongs to the app.");
  }

  source(chatId: string, callId?: string) {
    if (this.pending) return undefined;
    const root = this.d.root(chatId);
    if (!root) return undefined;
    return this.d.selfChange.shipSource(root, chatId, callId);
  }

  work() {
    return { workers: this.d.turns.runningChats().filter((id) => !this.d.chats.get(id)?.voice).length,
      voice: this.d.voiceAgent.hasWork() || this.d.voice.isRecording() };
  }

  freeze(ifIdle: boolean): boolean {
    const work = this.work();
    if (ifIdle && (work.workers > 0 || work.voice)) return false;
    this.preserve();
    return true;
  }

  preserve(): void {
    this.d.flush();
    this.d.resume.freeze();
    this.d.turns.pauseForRestart(true);
    this.d.voiceAgent.pauseForRestart(true);
  }

  thaw(): void {
    if (this.pending) return;
    try { this.d.resume.thaw(); }
    finally {
      this.d.turns.pauseForRestart(false);
      this.d.voiceAgent.pauseForRestart(false);
    }
  }

  announce(chatId: string, text: string, id: string): void {
    if (this.d.chats.get(chatId)?.upgrade) this.d.turns.restartNotice(chatId, text, id);
  }

  async health(): Promise<void> { await this.d.voice.checkHelper(); }

  say(session: string, text: string, ask: boolean): void { this.d.voiceAgent.sayForShip(session, text, ask); }

  resume(result?: ShipResult): void {
    const held = this.pending;
    this.pending = false;
    this.thaw();
    const chat = result && this.d.chats.get(result.chatId);
    const id = result && `ship-${result.id}`;
    const hadCutTurn = !!chat && this.d.resume.pendingTurns().some((turn) => turn.chatId === chat.id);
    const newResult = !!chat && !!id && !this.d.chats.transcript(chat.id).some((m) => m.turn_id === id);
    if (result && chat?.upgrade && id) {
      this.openChat = chat.id;
      if (newResult) try { this.d.shipped?.(result); } catch { /* the chat still shows the result */ }
      this.announce(chat.id, result.message, id);
    }
    this.d.turns.resumeCutTurns();
    if (held) this.d.onStarted?.();
    if (result?.ok && chat?.upgrade && newResult && !hadCutTurn) {
      try {
        this.d.turns.submit(chat.workspace_id, chat.id,
          "Opscode restarted and passed its health check. Continue with any remaining steps from the approved Upgrade plan, or report that it is done.", { event: true });
      } catch (e) {
        this.announce(chat.id, `Could not continue the Upgrade chat. ${e instanceof Error ? e.message : String(e)}`, `${id}-continue`);
      }
    }
  }

  takeStartup() {
    if (this.pending) return { pending: true };
    const chatId = this.openChat;
    this.openChat = undefined;
    return { pending: false, chatId, voice: this.d.resume.offerVoice() };
  }
}
