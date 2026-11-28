// Which language the person just spoke, read from the words themselves (not from the recogniser's guess).

export type Spoken = "hi" | "mix" | "en";

/** Share of letters in Devanagari: all Hindi is near 1, Hinglish in between, English 0. */
export function devanagariShare(text: string): number {
  let letters = 0;
  let deva = 0;
  for (const ch of text) {
    if (!/\p{L}/u.test(ch)) continue;
    letters++;
    if (ch >= "ऀ" && ch <= "ॿ") deva++;
  }
  return letters ? deva / letters : 0;
}

export function spokenKind(text: string): Spoken {
  const share = devanagariShare(text);
  return share >= 0.6 ? "hi" : share >= 0.1 ? "mix" : "en";
}

/** The reply-language line for the agent. `fixed` is a language the person pinned in settings. */
export function replyGuide(kind: Spoken | undefined, fixed?: string): string {
  if (fixed === "en") return "Reply in plain, simple English even when the person spoke Hindi or a mix. Say software terms, file names, commands and product names in English exactly as written; never translate them into Hindi.";
  if (fixed === "hinglish") return "Reply in Hindi written in Devanagari, but write every software term, file name, command, product name and number-with-unit in English letters, exactly as an Indian software engineer speaks.";
  if (fixed) {
    const name = new Intl.DisplayNames(["en"], { type: "language" }).of(fixed) ?? fixed;
    return `Reply in ${name}, using its native script.`;
  }
  if (kind === "hi") return "Reply in Hindi, in Devanagari. Keep product and code words in English.";
  if (kind === "mix") return "Reply in the same mix of Hindi (Devanagari) and English words that the person used.";
  if (kind === "en") return "Reply in English.";
  return "Reply in the language of the person's latest request, using its native script.";
}

/** The speaking language to prefer for a reply (the voice engine only knows whole languages). */
export function voiceHint(kind: Spoken | "hinglish" | undefined): string | undefined {
  return kind === "hi" || kind === "mix" || kind === "hinglish" ? "hi" : kind === "en" ? "en" : undefined;
}

const DEV = "ऀ-ॿ";
const clean = (t: string): string => t.toLowerCase().replace(new RegExp(`[^a-z${DEV}' ]+`, "g"), " ").replace(/\s+/g, " ").trim();
// Words that turn a short "yes" into a question or a condition: leave those to the agent.
const HOLD_HI = /(^| )(लेकिन|पर|मगर|पहले|क्या|क्यों|कैसे|कौन|कब|कहाँ|कहां|शायद|बाद में|lekin|magar|pehle|kya|kyun|kaise|shayad)( |$)/;
const YES_HI = /^(?:हाँ|हां|हा|जी|जी हाँ|जी हां|जी हा|ठीक|ठीक है|ठीक है जी|ओके|ओके ठीक है|बिल्कुल|सही है|चलो|चलिए|कर दो|कर दीजिए|करो|कर दे|कर दीजिये|आगे बढ़ो|आगे बढ़िए|अप्रूव|अप्रूव कर दो|approve कर दो|मंज़ूर है|मंजूर है|haan|han|ha|haa|haanji|ji|ji haan|theek hai|thik hai|kar do|karo|chalo|bilkul|approve kar do)(?: (?:हाँ|हां|हा|जी|ठीक है|कर दो|करो|ha|haan|ji|kar do))*$/;
const NO_HI = /^(?:नहीं|नही|ना|नहीं नहीं|मत करो|मत कर|रुको|रुक जाओ|रुकिए|रहने दो|मना|कैंसल|nahi|nahin|na|mat karo|ruko|rehne do|cancel)(?: (?:नहीं|नही|मत करो|रुको|nahi|mat karo|ruko))*$/;

/** A short plain Hindi (or Hinglish) yes or no, including laughs the recogniser hears for "हाँ हाँ हाँ". null: neither. */
export function hindiAnswer(text: string): "yes" | "no" | null {
  const t = clean(text);
  if (!t || t.split(" ").length > 9 || !new RegExp(`[${DEV}]|\\b(haan|han|ha|haa|ji|theek|thik|kar|karo|nahi|nahin|na|mat|ruko|chalo|bilkul)\\b|^(ha)+$`).test(t)) return null;
  if (/^(ha)+$/.test(t.replace(/ /g, ""))) return "yes"; // "hahaha", "ha ha ha"
  if (HOLD_HI.test(t)) return null;
  if (NO_HI.test(t)) return "no";
  if (YES_HI.test(t)) return "yes";
  return null;
}

// "पूछ" as the recogniser writes it: पूछ, पूच, पूझ (and with a short vowel).
const ASK_HI = "(?:पू|पु)(?:छ|च|झ)";
const APPROVE_HI = "(?:approve|अप्रूव)";
const TRUST_OFF_HI = new RegExp([
  `पहले (?:मुझसे |मुझे )?${ASK_HI}`, `मुझसे ${ASK_HI} ?कर`, "pehle (?:mujhse )?p(?:oo|u)ch",
  // "approve मत करो", "तुम मत approve करना", "approve करना बंद करो"
  `${APPROVE_HI} (?:मत|mat) (?:कर|kar)`, `(?:तुम|खुद|अपने आप|tum|khud) (?:मत|mat) ${APPROVE_HI}`, `${APPROVE_HI} (?:करना|karna) (?:मत|mat|बंद|band)`,
].join("|"));
const TRUST_ON_HI = new RegExp([
  "पूछो मत", "मत पूछो", "पूछने की (?:ज़रूरत|जरूरत) नहीं", "खुद (?:ही )?(?:approve|अप्रूव|कर लो|allow|देख लो)", "अपने आप (?:approve|अप्रूव|कर लो)",
  `(?:तुम|tum|tumhi) (?:ही |hi )?(?:खुद |khud )?${APPROVE_HI} (?:कर (?:दो|लो|देना|लेना|दीजिए)|करना|करो|kar (?:do|dena|lo)|karo|karna)`,
  "khud approve", "apne aap approve", "(?:puchho|poocho|pucho) mat", "mat (?:puchho|poocho|pucho)", "mujh(?:se|e) mat p(?:oo|u)ch",
  // "कोई भी approval आये … approve भी कर देना": any approval, approve it (not "tell me first", which stops the gap).
  // It must be about approvals that will come, not one that is waiting ("कोई approval हो तो approve कर दो").
  "(?:कोई भी|कोई|हर|koi bhi|koi|har|any|every) (?:approval|अप्रूवल|approve) (?:\\S+ ){0,3}?(?:आये|आए|आ जाये|आ जाए|आएगा|आयेगा|आता|aaye|aae|aaega|aayega|aata)(?:(?!बता|दिखा|पूछ|bata|dikha|pooch|puch).){0,50}(?:approve|अप्रूव) (?:भी |bhi )?(?:कर (?:देना|दो|दीजिए|दीजिये|लेना|लो)|kar (?:dena|do|lena|lo))",
  // "next time से कोई approval आये तो तुम कर दो"
  "(?:next time|अगली बार).{0,80}(?:approv|अप्रूव|permission).{0,60}(?:तुम|खुद|tum|khud) (?:ही |hi )?(?:approve )?(?:कर (?:दो|लो|देना|लेना)|kar (?:do|dena|lo|lena))",
].join("|"));
// The looser spellings ("मत पूझना", "पूचो मत", "mat poochna") count only when approving or "next time" is also in the sentence.
const DONT_ASK_HI = new RegExp(`${ASK_HI}\\S* मत|मत (?:मुझे |मुझसे )?${ASK_HI}|mat p(?:oo|u)ch|p(?:oo|u)ch\\S* mat`);
const ABOUT_APPROVALS = /approv|proval|अप्रूव|प्रूव|पूबल|next time|नेक्स्ट टाइम|अगली बार/;

/** "मुझसे मत पूछो" and "खुद approve कर लो" turn self-approval on; "पहले मुझसे पूछो" turns it off. */
export function hindiTrust(text: string): "on" | "off" | null {
  const t = clean(text);
  if (!t) return null;
  if (TRUST_OFF_HI.test(t)) return "off";
  if (TRUST_ON_HI.test(t) || (DONT_ASK_HI.test(t) && ABOUT_APPROVALS.test(t))) return "on";
  return null;
}
