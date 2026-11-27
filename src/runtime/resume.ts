// Keep the last active work on disk. A restart claims a turn before starting it again.
import { join } from "node:path";
import { readJson, writeJsonAtomic } from "./jsonFile";
import type { StartOpts } from "./voiceagent";

export const CONTINUE_AFTER_RESTART = "Opscode restarted while you were working. Continue where you stopped; check what was already done first.";

export interface ResumeTurn {
  chatId: string;
  turnId: string;
  engine: string;
  session?: string;
  model?: string;
  lastMessage: string;
  midTool: boolean;
  resumed: boolean;
}

export interface ResumeVoice extends StartOpts {
  workspace_id: string;
  chat_id: string;
  record_id: string;
  state: string;
  muted: boolean;
}

interface ResumeNotes { turns: ResumeTurn[]; voice?: ResumeVoice }

export class ResumeStore {
  private readonly file: string;
  private readonly turns = new Map<string, ResumeTurn>();
  private voiceNote?: ResumeVoice;
  private voiceOffered = false;
  private frozen = false;

  constructor(stateDir: string) {
    this.file = join(stateDir, "resume.json");
    const saved = readJson(this.file) as Partial<ResumeNotes> | undefined;
    for (const turn of Array.isArray(saved?.turns) ? saved.turns : []) {
      if (typeof turn?.chatId === "string" && typeof turn.turnId === "string") this.turns.set(turn.chatId, turn);
    }
    if (typeof saved?.voice?.workspace_id === "string" && typeof saved.voice.chat_id === "string") this.voiceNote = saved.voice;
  }

  pendingTurns(): ResumeTurn[] { return [...this.turns.values()]; }

  update(turn: ResumeTurn): void {
    this.turns.set(turn.chatId, turn);
    if (!this.frozen) this.save();
  }

  finish(chatId: string, turnId: string): void {
    if (this.turns.get(chatId)?.turnId !== turnId) return;
    this.turns.delete(chatId);
    if (!this.frozen) this.save();
  }

  setVoice(voice?: ResumeVoice): void {
    this.voiceOffered = true; // This process started the session itself.
    this.voiceNote = voice;
    if (!this.frozen) this.save();
  }

  offerVoice(): ResumeVoice | undefined {
    if (this.voiceOffered || this.frozen) return undefined;
    this.voiceOffered = true;
    const voice = this.voiceNote;
    if (voice) {
      // Claimed once: if the microphone cannot start, a later launch must not turn it on by itself.
      this.voiceNote = undefined;
      this.save();
    }
    return voice;
  }

  freeze(): void {
    if (this.frozen) return;
    this.save();
    this.frozen = true;
  }

  thaw(): void {
    if (!this.frozen) return;
    this.save();
    this.frozen = false;
  }

  private save(): void {
    writeJsonAtomic(this.file, { turns: this.pendingTurns(), ...(this.voiceNote ? { voice: this.voiceNote } : {}) });
  }
}
