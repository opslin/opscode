// The live Upgrade conversation (docs/self-improve-v2-plan.md, Part G), the part that outlives one voice session: the
// opening summary, starting an approved fix in the Upgrade copy with a brief, whether that copy is ready to ship, the
// result of the last update (said once after the restart) and lesson / rule cleanup. Nothing here ships: Ship stays the
// person's own word, handled by the app (main/ship.ts).

import { join } from "node:path";
import type { ChatMeta, DailyReport } from "../shared/protocol";
import type { ShipResult } from "../main/shipUpdater";
import { buildBrief } from "./brief";
import { readJson, writeJsonAtomic } from "./jsonFile";
import type { LessonStore } from "./lessons";
import type { PermissionStore } from "./permissions";
import { localDay } from "./report";
import type { SelfChange } from "./selfchange";
import { releaseFor } from "./shipSource";
import { runCleanup, type CleanupFocus } from "./upgradeCleanup";
import { sayable, upgradeSummary, type UpgradeItem, type UpgradeSummary } from "./upgradeSummary";

export type { UpgradeItem } from "./upgradeSummary";

/** "Which one?" is only answered soon after it was asked: a later "first" is about something else. */
const ASK_MS = 3 * 60_000;
/** An update result older than this is no longer news. */
const SHIP_NEWS_MS = 12 * 3600_000;

export interface UpgradeTalkDeps {
  stateDir: string;
  version: string;
  now?(): Date;
  chats: { get(id: string): ChatMeta | undefined; forgetSession(id: string, all?: boolean): unknown };
  /** The Opscode source folder of an Upgrade chat's project. */
  repoOf(chat: ChatMeta): string;
  projectName(workspaceId: string): string;
  selfChange: SelfChange;
  lessons?: LessonStore;
  permissions?: PermissionStore;
  /** Today's report, quickly (no re-check of old turns): voice mode waits for it. */
  report(): Promise<DailyReport>;
}

interface Disk {
  /** Items the person took on today: not offered again. */
  handled?: { date: string; ids: string[] };
  /** The result of the last update, until it has been said. */
  shipped?: { ok: boolean; version: string; at: string };
  focus?: Record<string, CleanupFocus>;
}

export interface FixStart { text: string; engineText: string; branch: string }
export type Ready = { ready: true; branch: string } | { ready: false; why: string };
/** `news`: an update's result, said even if the person spoke first. `carryOn`: offer the next item after the chat reports. */
export interface Greeting { say: string; offer?: UpgradeItem; news?: true; carryOn?: true }

export class UpgradeTalk {
  constructor(private readonly d: UpgradeTalkDeps) {}

  private now(): Date { return this.d.now?.() ?? new Date(); }
  private get file(): string { return join(this.d.stateDir, "upgrade.json"); }
  private raw(): Record<string, unknown> {
    const v = readJson(this.file);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  }
  private read(): Disk { return (this.raw().talk ?? {}) as Disk; }
  /** Keeps the rest of upgrade.json (what the person has seen). A full disk never breaks the conversation. */
  private write(change: (d: Disk) => void): void {
    const raw = this.raw();
    const talk = (raw.talk ?? {}) as Disk;
    change(talk);
    try { writeJsonAtomic(this.file, { ...raw, talk }); } catch { /* said again next time */ }
  }

  private handledIds(date: string): Set<string> {
    const h = this.read().handled;
    return new Set(h?.date === date && Array.isArray(h.ids) ? h.ids : []);
  }

  private focusOf(chatId: string): CleanupFocus {
    const f = this.read().focus?.[chatId];
    return { lessons: f?.lessons ?? [], rules: f?.rules ?? [], ...(f?.asked ? { asked: f.asked } : {}) };
  }

  private saveFocus(chatId: string, focus: CleanupFocus): void {
    this.write((d) => {
      const rest = Object.entries(d.focus ?? {}).filter(([id]) => id !== chatId).slice(-9);
      d.focus = Object.fromEntries([...rest, [chatId, focus]]);
    });
  }

  /** The opening words for a report; what they name can then be deleted by "that lesson". */
  summary(report: DailyReport, chatId?: string): UpgradeSummary {
    const s = upgradeSummary({ report, lessons: this.d.lessons?.list() ?? [], rules: this.d.permissions?.list() ?? [], handled: this.handledIds(report.date) });
    if (chatId) this.saveFocus(chatId, { lessons: s.lessons, rules: s.rules });
    return s;
  }

  /** The app reports how an update ended (after the restart). */
  shipped(result: Pick<ShipResult, "ok" | "version">): void {
    this.write((d) => { d.shipped = { ok: result.ok, version: result.version, at: this.now().toISOString() }; });
  }

  /** The update's result as one spoken line, once. */
  private takeShipped(): { ok: boolean; say: string } | undefined {
    const s = this.read().shipped;
    if (!s) return undefined;
    this.write((d) => { delete d.shipped; });
    if (this.now().getTime() - Date.parse(s.at) > SHIP_NEWS_MS) return undefined;
    return { ok: s.ok, say: s.ok ? `Back on version ${s.version}, health OK.`
      : `Back on version ${this.d.version}. The update to version ${s.version} did not pass its health check.` };
  }

  /**
   * What voice mode says when it opens in the Upgrade chat: the update's result after a restart (then the next item, unless
   * the chat is still carrying on by itself), else the summary. A session that only came back says nothing.
   */
  async greeting(chatId: string, o: { resumed: boolean; working: boolean }): Promise<Greeting | undefined> {
    const shipped = this.takeShipped();
    if (shipped) {
      const news = { say: shipped.say, news: true as const };
      // A failed update is not followed by the next item: the person decides what happens now.
      if (!shipped.ok) return news;
      if (o.working) return { ...news, say: `${shipped.say} I am checking what is left.`, carryOn: true };
      const next = await this.next(chatId).catch(() => undefined);
      return next ? { ...news, say: `${shipped.say} ${next.say}`, offer: next.offer } : news;
    }
    if (o.resumed) return undefined;
    const s = this.summary(await this.d.report(), chatId);
    return { say: s.text, ...(s.items[0] ? { offer: s.items[0] } : {}) };
  }

  /** The next thing to offer. */
  async next(chatId: string): Promise<{ say: string; offer: UpgradeItem } | undefined> {
    const item = this.summary(await this.d.report(), chatId).items[0];
    if (!item) return undefined;
    return { say: `Next: want me to fix ${item.id.startsWith("cost:") ? item.short : `this: ${sayable(item.title, 8)}`}?`, offer: item };
  }

  /**
   * The person said yes: makes the Upgrade copy and returns what to send to the Upgrade chat. The chat shows `text` as a
   * note from Opscode (a report title such as "say it again" must not count as the person repeating); the engine reads the
   * brief, which quotes the person's words. Throws with plain words when a copy cannot be made.
   */
  fix(chatId: string, item: UpgradeItem, words: string): FixStart {
    const chat = this.d.chats.get(chatId);
    if (!chat?.upgrade) throw new Error("This is not an Upgrade chat.");
    if (chat.mode === "read") throw new Error("This chat is read only. Change its permission mode first.");
    const repo = this.d.repoOf(chat);
    const existed = !!this.d.selfChange.get(repo, chatId);
    const slug = item.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").slice(0, 4).join("-");
    // A new copy is a new folder: a saved engine session still points at the old one.
    const w = this.d.selfChange.start(repo, chatId, slug || "fix", this.now().getTime(), () => { this.d.chats.forgetSession(chatId, true); });
    const picked = this.d.lessons?.select(chat.workspace_id, `${item.title} ${item.detail}`, new Set(), ["avoid", "env"]).ids ?? [];
    const lessons = (this.d.lessons?.list(chat.workspace_id) ?? []).filter((l) => picked.includes(l.id));
    const note = [
      `The person approved this fix by voice in the Upgrade chat. Their words: "${words.replace(/\s+/g, " ").slice(0, 400)}".`,
      "This is their OK: do not wait for another one, unless the fix turns out to need something very different from this problem.",
      `The Upgrade copy is ready on branch ${w.branch}${existed ? " (it may already hold earlier work: check it first)" : ""}. Work in the current folder.`,
      "Never ship, install or restart. When the gate has passed and the work is committed, Opscode asks the person whether to ship.",
      "",
      "The problem, from today's report:",
      item.detail,
    ].join("\n");
    const engineText = buildBrief({
      note,
      steps: [
        { step: `Find the cause of: ${item.title}`, status: "pending", done_when: "you can name the file and function and quote the lines that cause it" },
        { step: "Write the test first (a scripts/test-*.mjs check), then fix the cause", status: "pending", done_when: "the new check fails before the change and passes after it" },
        { step: "Run selfchange_gate, then commit only your files on this branch", status: "pending", done_when: "selfchange_gate passes and the tested files are committed with no later edit" },
      ],
      lessons,
      root: w.path,
    });
    return { text: `Fix approved by voice: ${item.title}`, engineText, branch: w.branch };
  }

  /** The work on an item was sent: it is not offered again today. */
  took(itemId: string): void {
    const date = localDay(this.now());
    this.write((d) => {
      const ids = d.handled?.date === date ? d.handled.ids : [];
      d.handled = { date, ids: [...new Set([...ids, itemId])] };
    });
  }

  /** The Upgrade copy's branch, if the chat has one. */
  branch(chatId: string): string | undefined {
    try {
      const chat = this.d.chats.get(chatId);
      return chat ? this.d.selfChange.get(this.d.repoOf(chat), chatId)?.branch : undefined;
    } catch { return undefined; }
  }

  /** True only when Ship would accept the copy now: the gate passed on exactly these files, and they are committed. */
  ready(chatId: string): Ready {
    try {
      const chat = this.d.chats.get(chatId);
      const source = chat && this.d.selfChange.shipSource(this.d.repoOf(chat), chatId);
      if (!source) return { ready: false, why: "the files changed after the test gate, so it has to run again" };
      try { releaseFor(source, this.d.version); }
      catch { return { ready: false, why: "the tested changes are not committed yet" }; }
      return { ready: true, branch: source.branch };
    } catch (e) {
      return { ready: false, why: e instanceof Error ? e.message : String(e) };
    }
  }

  /** "Delete that lesson", "remove the npm rule": the reply when the words were such a request, else undefined. */
  cleanup(chatId: string, text: string): string | undefined {
    const focus = this.focusOf(chatId);
    const had = !!focus.asked;
    const now = this.now();
    if (focus.asked && !(now.getTime() - Date.parse(focus.asked.at ?? "") <= ASK_MS)) delete focus.asked;
    const reply = runCleanup(text, { ...(this.d.lessons ? { lessons: this.d.lessons } : {}), ...(this.d.permissions ? { permissions: this.d.permissions } : {}), projectName: (id) => this.d.projectName(id) }, focus);
    if (focus.asked) focus.asked.at ??= now.toISOString();
    if (reply !== undefined || had) this.saveFocus(chatId, focus);
    return reply;
  }
}
