// Self-approval in the person's own words: when their words turn it on or off, and whether their latest words let the
// agent's work_trust tool turn it on. Turning it off is always safe; turning it on needs a clear request, never a question,
// a quote, a pasted block or words about the say-back. High-risk steps ask either way (permissionFloor.ts).

import { hindiTrust } from "./language";

/** "Don't ask me before starting" is about the say-back, not leave to approve risky steps. */
const ABOUT_STARTING = /\b(?:before|prior to)\s+(?:you\s+)?(?:start\w*|begin\w*)|\bstart\w*\b[^.]{0,30}\bwithout asking\b|shuru (?:karne )?se pehle|शुरू (?:करने )?से पहले/i;
/** Talk about permission, not a request for it: "why did you approve?", "क्यों approve किया", "how to turn it on". */
const ABOUT_IT = /^\s*(?:["“`]|(?:what|why|how|explain|suppose|imagine|repeat|quote|did|does|was|were|is|are|who|which|where|has it|have you|do you)\b|क्या(?![\p{L}\p{M}])|kya\b)|\b(?:why|how (?:to|do|can)|kyun|kyu|kyon|kaise)\b|क्यों|क्यूँ|क्यूं|कैसे|(?:क्या|\bkya)\s*[?？]?\s*$/iu;
/** "If…" / "When…" may be a story or an order: the words alone never switch it on; the agent may judge (work_trust). */
const IF_WHEN = /^\s*(?:if|when)\b/i;
/** Words somebody else said or a label on screen, between quote marks. */
const QUOTED = /["“«`][^"“”«»`]*["”»`]|‘[^‘’]*’/g;

/** A question mark with no "please do it" is a question about the switch, not an order. */
const isQuestion = (said: string): boolean => /[?？]\s*$/.test(said) && !/ (?:karo|kar do|करो|कर दो|please|can you|could you) /u.test(words(said));
/** Lower case words only, with spaces around, so patterns can ask for whole words in any script. */
const words = (text: string): string => ` ${text.toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{M}' ]+/gu, " ").replace(/\s+/g, " ").trim()} `;

// "Self approval", and how the recogniser hears it: "silp", "selp", "sell approval", "proval".
const SELF = "(?:self|silp|selp|sell|silf|सेल्फ|सिल्फ|सिल्प) ?(?:a?ppro?v(?:al|e)|proval|अप्रूवल|अप्रूव|एप्रूवल)";
const ON_WORD = "(?:on|chalu|chaalu|enable|start|ऑन|ओन|चालू|शुरू)";
const OFF_WORD = "(?:off|band|bandh|disable|stop|ऑफ|बंद)";
const FILL = "(?: (?:ko|mode|abhi|wapas|please|को|मोड|अभी|वापस))*";
const NOT = "(?:mat|nahi|nahin|na|not|मत|नहीं|ना)";
const toggle = (word: string): RegExp => new RegExp(` ${SELF}${FILL} ${word} | ${word}(?: the| my)? ${SELF} `, "u");
const TOGGLE_ON = toggle(ON_WORD);
const TOGGLE_OFF = toggle(OFF_WORD);
const TOGGLE_NOT = new RegExp(` (?:don't|dont|do not|never|not) (?:\\S+ ){0,3}?${SELF} | ${SELF}${FILL} (?:${ON_WORD} )?${NOT} | ${SELF}${FILL} ${ON_WORD} (?:है|hai) `, "u");

/** The self-approval switch named outright: "self approval on", "self approval band karo". */
function switchTrust(t: string, asking: boolean): "on" | "off" | "no" | null {
  if (TOGGLE_OFF.test(t)) return "off";
  if (TOGGLE_NOT.test(t)) return "no";
  return TOGGLE_ON.test(t) && !asking ? "on" : null;
}

/** The English ways of saying it. */
function englishTrust(text: string): "on" | "off" | "no" | null {
  const t = text.toLowerCase().replace(/’/g, "'").replace(/[^a-z' -]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t) return null;
  // "Don't ask me again" is leave to go ahead, not "ask me again".
  if (/\b((?<!(?:don't|dont|do not|never|no need to) )ask me (first|before|each time|every ?time|again)|stop (auto[- ]?approving|approving (it |things )?yourself)|(don't|dont|do not) (allow|approve|decide) (it |that |things )?(by )?yourself|turn off auto[- ]?(approve|allow))\b/.test(t)) return "off";
  if (/\b(don't|dont|do not) (want|let) you\b/.test(t)) return "no";
  if (/\b(allow|approve|decide|handle|accept|permit|grant)( it| that| this| them| those| everything| all| the permissions?| permissions?)?( by)? (yourself|your own)\b/.test(t)) return "on";
  if (/\b(you (can |may |should )?(decide|allow it|approve it|handle (it|the permissions?|approvals?)))\b/.test(t)) return "on";
  if (/\b((don't|dont|do not|no need to|stop) ask(ing)? me|auto[- ]?(approve|allow)|(allow|approve) (everything|all)( of (it|them))?)\b/.test(t)) return "on";
  return null;
}

/**
 * "Allow it yourself" / "don't ask me" / "self approval on" turns self-approval on; "ask me first" turns it off. null: neither.
 * With it on, workers stop asking for medium-risk steps in Auto; high-risk steps (deleting, migrations, push, deploy) still ask.
 */
export function spokenTrust(text: string): "on" | "off" | null {
  if (ABOUT_STARTING.test(text) || ABOUT_IT.test(text) || IF_WHEN.test(text)) return null;
  const said = text.replace(QUOTED, " ");
  const found = [switchTrust(words(said), isQuestion(said)), hindiTrust(said), englishTrust(said)];
  // Off wins over everything, then a refusal; a pasted block of text never turns it on.
  if (found.includes("off")) return "off";
  return !found.includes("no") && found.includes("on") && !/\n/.test(text.trim()) ? "on" : null;
}

const APPROVAL = /approv|aprov|proval|permission|अप्रूव|पूबल|मंज़ूर|मंजूर/u;
const SELF_CUE = / (?:self|silp|selp|yourself|your own|next time|don't ask|dont ask|do not ask|khud|खुद|अपने आप|अगली बार|सेल्फ|mat p(?:oo|u)chh?\S*|p(?:oo|u)chh?\S* mat|मत (?:\S+ )?पू[छचझ]\S*|पू[छचझ]\S* मत|you (?:approve|allow) (?:it|them)) /u;
const REFUSAL = / (?:don't|dont|do not|never|not)(?: \S+){0,3}? (?:approv\S*|allow|self) | (?:approve|approval|अप्रूव) (?:mat|nahi|nahin|मत|नहीं) | (?:i|i'll|i will|मैं|main|mai)(?: \S+){0,2}? (?:approv\S*|अप्रूव) | (?<!(?:don't|dont|do not|never|no need to) )ask me | (?:मुझसे|मुझे|mujhse|mujhe) (?:पू[छचझ]|p(?:oo|u)ch)\S* /u;

/** "Self-approval is off in this project": telling, not asking (unless "on" follows). */
const SAID_OFF = new RegExp(` ${SELF}(?: \\S+){0,2}? (?:off|band|बंद) (?!.* (?:on|ऑन) )`, "u");

/**
 * May the agent's work_trust tool switch self-approval on after these words? Looser than spokenTrust (the agent understood
 * the sentence; this only proves the person was asking), so the model alone can never switch it on.
 */
export function askedForTrust(latest: string): boolean {
  const spoken = spokenTrust(latest);
  if (spoken) return spoken === "on";
  if (ABOUT_STARTING.test(latest) || ABOUT_IT.test(latest) || /\n/.test(latest.trim())) return false;
  const said = latest.replace(QUOTED, " ");
  const t = words(said);
  return !isQuestion(said) && APPROVAL.test(t) && SELF_CUE.test(t) && ![REFUSAL, TOGGLE_NOT, SAID_OFF].some((r) => r.test(t));
}
