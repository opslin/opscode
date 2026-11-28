// Voice mode inside the Upgrade chat (docs/self-improve-v2-plan.md, Part G): what Opscode itself says and hears there,
// with no model: the opening summary, "yes, fix it", short progress lines at step borders, "Ship?" and "later", and
// lesson / rule cleanup. Everything else the person says still goes to the Upgrade chat.

import type { TurnEvent } from "../../shared/protocol";
import { hindiAnswer } from "./language";
import type { GateEvent } from "../selfchange";
import type { UpgradeItem, UpgradeTalk } from "../upgradeTalk";

export type ShipAction = "ship" | "wait" | "now" | "cancel";

const flat = (text: string): string => text.toLowerCase().replace(/[.,!?।]+/g, " ").replace(/\s+/g, " ").trim();

const SHIP_YES = /^(?:(?:yes|yeah|yep|ok|okay|sure|haan|han|ha|हाँ|हां) )*(?:please )?(?:ship(?: it)?(?: now| please)?|ship kar ?(?:do|den?)|शिप कर ?(?:दो|दें))$/;
const RESTART: [RegExp, ShipAction][] = [
  [/^(?:please )?(?:wait|wait for (?:them|it)(?: to finish)?|wait until (?:they|it) (?:finish|finishes|(?:are|is) done)|let (?:them|it) finish)$/, "wait"],
  [/^(?:please )?(?:restart now(?: and continue(?: them)?(?: after)?)?|restart and continue(?: them)?(?: after)?)$/, "now"],
  [/^(?:cancel|stop|no|not now|later)$/, "cancel"],
];

/**
 * A spoken answer about shipping. "Ship it" works at any time; a bare "ship" only right after Opscode asked "Ship?";
 * wait / restart now only answer the restart question. Anything longer or unsure is not a ship word.
 */
export function shipWords(text: string, o: { asking: boolean; restart: boolean }): ShipAction | undefined {
  const said = flat(text);
  if (said === "ship it") return "ship";
  if (o.asking && SHIP_YES.test(said)) return "ship";
  if (!o.restart) return undefined;
  return RESTART.find(([re]) => re.test(said))?.[1];
}

const DECLINE = /^(?:(?:no|nope|nah)(?: (?:thanks|thank you|not now|not yet|later))?|later|not now|not yet|maybe later|(?:do not|don't|dont) ship(?: it)?|ship (?:it )?later|(?:abhi )?(?:nahi|nahin)|baad (?:mein|me)|rehne do|बाद में|रहने दो|नहीं|अभी नहीं)$/;
const YES = "(?:yes|yeah|yep|ok|okay|sure|haan|han|ha|हाँ|हां)";
/** A yes and nothing else: "okay, what changed" is a question, not a yes. */
const BARE_YES = new RegExp(`^(?:${YES}(?: ${YES})*(?: (?:please|go ahead|do it|go for it|kar do|कर दो|theek hai|ठीक है))?|go ahead|do it|go for it|please do|kar do|कर दो)(?: please)?$`);
const FIX_IT = new RegExp(`^(?:${YES} )*(?:please )?(?:go ahead(?: and)? )?fix (?:it|that|this)(?: please| now)?(?: and .+)?$`);
/** "haan fix kar do", "theek kar do", "हाँ ठीक कर दो" */
const FIX_HI = /^(?:(?:haan|han|ha|ok|okay|ji|theek hai|thik hai) )*(?:(?:isko|ise|isse|usko|use|ye|yeh) )?(?:fix|theek|thik|sahi) (?:kar ?do|karo|kar den|kar dijiye)(?: abhi| please)?$|^(?:(?:हाँ|हां|हा|ओके|जी|ठीक है) )*(?:(?:इसे|इसको|उसे|ये|यह) )?(?:ठीक|फिक्स|सही|fix) (?:कर ?दो|करो|कर दें|कर दीजिए)(?: अभी)?$/;
/** Words that make it a question or a delay. */
const HEDGE = /(?:^| )(?:but|first|before|wait|why|what|how|which|later|not|don't|dont|explain|instead|maybe|lekin|magar|pehle|kya|kyun|kaise|shayad|baad|mat|nahi|nahin|लेकिन|पहले|क्या|क्यों|कैसे|शायद|बाद|मत|नहीं)(?: |$)/;
const bareYes = (said: string): boolean => !HEDGE.test(said) && (BARE_YES.test(said) || hindiAnswer(said) === "yes");
const accepts = (said: string): boolean => bareYes(said) || !HEDGE.test(said) && (FIX_IT.test(said) || FIX_HI.test(said));
const declines = (said: string): boolean => DECLINE.test(said) || hindiAnswer(said) === "no";

export interface UpgradeVoiceHost {
  talk: UpgradeTalk;
  chatId: string;
  /** Speaks a line when the person is not talking; `after` runs once it is said. */
  say(line: string, after?: () => void): void;
  running(): boolean;
  /** The person has said something in this session. */
  spoke(): boolean;
  alive(): boolean;
  /** Sends the person's approved work to the Upgrade chat. */
  submit(text: string, engineText: string): void;
  log(line: string): void;
}

export class UpgradeConversation {
  /** The item Opscode just asked about; any other words close the question. */
  offer?: UpgradeItem;
  /** Opscode asked "Ship?" and waits for the answer. */
  asking = false;
  private gatePassed = false;
  /** Why it cannot ship yet was said: not again after every later turn. */
  private warned = false;
  private readonly testCalls = new Set<string>();
  private testSaid = false;
  /** The talk came back after an update while the chat carries on: offer the next item once it reports. */
  private offerNext = false;

  constructor(private readonly h: UpgradeVoiceHost) {}

  get chatId(): string { return this.h.chatId; }

  begin(resumed: boolean): void {
    const working = this.h.running();
    void this.h.talk.greeting(this.h.chatId, { resumed, working }).then((g) => {
      if (!g || !this.h.alive()) return;
      // The person started talking first: do not talk over them with a summary.
      if (this.h.spoke() && !g.news) return;
      if (g.carryOn) this.offerNext = true;
      this.h.say(g.say, () => { if (g.offer) this.offer = g.offer; });
    }).catch((e) => this.h.log(`voice: upgrade summary failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** "Delete that lesson": done and said back at once. */
  cleanup(text: string): string | undefined {
    try { return this.h.talk.cleanup(this.h.chatId, text); }
    catch (e) { return `I could not delete it. ${e instanceof Error ? e.message : String(e)}`; }
  }

  /** Words that would start or ship something: these must never come from the agent's own voice. */
  isCommand(text: string, restart: boolean): boolean {
    const said = flat(text);
    return !!shipWords(text, { asking: true, restart }) || FIX_IT.test(said) || FIX_HI.test(said) || (!!this.offer && accepts(said));
  }

  /** True when the words answered Opscode's own question; false = they go to the Upgrade chat. */
  heard(text: string): boolean {
    const said = flat(text);
    const offer = this.offer;
    if (offer) {
      if (accepts(said)) { this.startFix(offer, text); return true; }
      this.offer = undefined;
      if (declines(said)) { this.h.say("Okay, not now."); return true; }
      return false;
    }
    if (this.asking) {
      if (declines(said)) {
        this.asking = false;
        const branch = this.h.talk.branch(this.h.chatId);
        this.h.say(`Okay, not shipped. The fix stays on ${branch ? `branch ${branch}` : "its Upgrade branch"}.`);
        return true;
      }
      // A yes is not the word that ships.
      if (bareYes(said)) { this.h.say("To ship, say the words ship it. Or say later."); return true; }
      this.asking = false;
    }
    return false;
  }

  private startFix(item: UpgradeItem, words: string): void {
    if (this.h.running()) { this.h.say("The Upgrade chat is still working. Say fix it again when it has finished."); return; }
    this.offer = undefined;
    try {
      const f = this.h.talk.fix(this.h.chatId, item, words);
      this.gatePassed = false;
      this.testSaid = false;
      this.asking = false;
      this.h.submit(f.text, f.engineText);
      this.h.talk.took(item.id);
      this.h.say("On it. I am working on a separate copy of Opscode.");
    } catch (e) {
      this.h.say(`I could not start the fix. ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** The Upgrade chat's tool steps: the first test file written is a step border. */
  event(ev: TurnEvent): void {
    if (ev.type === "started") { this.asking = false; return; }
    if (!ev.call_id) return;
    if (ev.type === "tool_start" && /edit|write|patch|create/i.test(ev.tool ?? "") && /scripts\/test-[\w.-]+\.mjs/.test(ev.summary ?? "")) this.testCalls.add(ev.call_id);
    if (ev.type === "tool_end" && this.testCalls.delete(ev.call_id) && !ev.is_error && !this.testSaid) {
      this.testSaid = true;
      this.h.say("Test written.");
    }
  }

  gate(e: GateEvent): void {
    this.asking = false;
    if (e.phase === "start") { this.gatePassed = this.warned = false; this.h.say("Gate running."); return; }
    const r = e.result;
    this.gatePassed = !!r?.ok;
    if (!r) { this.h.say("The test gate stopped before it finished."); return; }
    if (!r.ok) {
      const failed = r.steps.find((s) => s.status === "fail")?.name;
      this.h.say(`Gate failed${failed ? ` at ${failed.toLowerCase()}` : ""}.`);
      return;
    }
    const before = r.counts.reduce((n, c) => n + c.before, 0);
    const after = r.counts.reduce((n, c) => n + c.after, 0) + (r.added ?? 0);
    this.h.say(before || after ? `Gate passed: ${before} before, ${after} after.` : "Gate passed.");
  }

  /** True when Opscode asked "Ship?" itself, so the agent need not report this turn. */
  turnEnded(ev: TurnEvent): boolean {
    this.testCalls.clear();
    if (ev.type !== "completed" || !this.gatePassed) return false;
    const r = this.h.talk.ready(this.h.chatId);
    if (!r.ready) {
      if (!this.warned) this.h.say(`The gate passed, but ${r.why}. I cannot ask to ship yet.`);
      this.warned = true;
      return false;
    }
    this.gatePassed = false;
    this.offerNext = false;
    this.h.say("The fix is ready. Ship? Say ship it, or later.", () => { this.asking = true; });
    return true;
  }

  /** After the agent's report of a turn that carried on after an update: the next item. */
  afterReport(ev: TurnEvent): void {
    if (!this.offerNext || ev.type !== "completed") return;
    this.offerNext = false;
    void this.h.talk.next(this.h.chatId).then((n) => { if (n && this.h.alive()) this.h.say(n.say, () => { this.offer = n.offer; }); })
      .catch((e) => this.h.log(`voice: next upgrade item failed: ${e instanceof Error ? e.message : String(e)}`));
  }
}
