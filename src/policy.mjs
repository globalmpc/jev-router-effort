import { TIER_NAMES, THRESHOLDS, OVERRIDE_PATTERNS, ALIAS_END, rankOf, validConfidence } from "./config.mjs";

// Reading model instructions. "Use opus" is an override only when nothing in the same instruction, or in the line that
// introduces its list, hints at a negation; there is no attempt to work out what the negation applies to. Anything
// doubtful is not an override: Jev then routes the turn, and the task runtime keeps every turn that names a model local
// (mentionsModel), so a misread never hands a task off. Quoted text and code are data, not instructions.
const GAP = "(?:[ \\t]+|[ \\t]*\\r?\\n[ \\t]*)"; // words of one phrase may wrap onto the next line
const NEGATION = new RegExp(
  "\\b(?:not|never|cannot|avoid|without|stop|neither|nor|dont|didnt|doesnt|cant|wont|shouldnt|wouldnt|couldnt|isnt|" +
    `wasnt|arent|werent|havent|hasnt|mustnt|neednt|forbidden|prohibited|banned|rather${GAP}than|instead${GAP}of|used${GAP}to|` +
    `no(?=${GAP}|:))\\b|\\b[a-z]+ ?n['\\u2019\\u02bc\`]ts?\\b`, // "no haiku", but "No, use opus" corrects
  "i",
);
// Where the next instruction starts: "use opus, not haiku", "use opus and don't touch the tests".
const NEXT_INSTRUCTION = /(?:,\s*(?:(?:and|but)\s+)?|\s(?:and|but)\s+)(?=(?:not|never|no|do not|don['\u2019\u02bc`]?t|without|avoid)\b)/i;
// "Use opus to avoid regressions", "use sonnet without changing the tests", "use opus for the parser that does not
// compile": in a plain command, a negation in its purpose, manner or description does not take the command back.
const COMMAND = /^\W*(?:(?:please|now|then|so|ok|okay|and|but|also|just|actually|instead|first|next|yes|no)\W+)*(?:use|switch to)\s+(?:haiku|sonnet|opus|fable|luna|terra|sol|astra|fast|balanced|strong|long)\b/i;
const REASON = /\b(?:because|since|that|which)\b[^]*$/i;
const ASIDE = /\bto\s+(?:avoid|not|never)\b|\bwithout\b/gi;
const CONDITION = /\b(?:if|unless|when|whenever|once|until|in\s+case|provided|as\s+long\s+as)\b|\b(?:only\s+)?after\b(?!\s+all\b)/i; // not yet: "use opus if the tests fail"
const isNegated = (instruction) => {
  const command = COMMAND.exec(instruction)?.[0];
  const rest = command ? instruction.slice(command.length).replace(REASON, "") : instruction; // "use opus for the test that fails when run"
  return CONDITION.test(rest) || NEGATION.test(command ? rest.replace(ASIDE, " ") : rest);
};
const NOT_NOW = /^(?:not|never)\s+(?:now|yet|until|unless|here|today|this time|any ?more|for (?:this|now))\b/i; // "use opus, but not now"
const ALIAS = "(?:(fast)|(balanced)|(strong)|(long))"; // everyday words, so only where they can stand for a model
const NAMES = new RegExp("\\b(?:(haiku|luna)|(sonnet|terra)|(opus|(?<!\\w\\.)sol)|(fable|astra))\\b(?!\\.[a-z])|" +
  `(?=fast|balanced|strong|long)(?<=\\b(?:avoid|not|no|use)\\s+)${ALIAS}\\b${ALIAS_END}|(?<!\\bhow )\\b${ALIAS}(?=\\s+(?:model|tier|is|was|will|would|can|could|does|did|should|must|may|might|(?:is|was|wo|would|ca|could|does|should)n|cannot)\\b)`, "gi");
const HANDOFF = /\b(?:delegat\w*|hand-?(?:off|over)s?|(?:another|external|different|other)\s+(?:cli|agent))\b/i;
const HAND = /\bhand(?:s|ed|ing)?\b/i; // "hand ... off" or "hand ... to", however long what is between
const speaksOfHandoff = (text) => HANDOFF.test(text) || /\s(?:off|over|to)\b/i.test(text.slice(HAND.exec(text)?.index ?? text.length));
const CLI_NAME = /\b(?:to|on|in|into|with|via|through|use|using)\s+(?:the\s+)?(?:codex|claude|antigravity|agy|gemini|glm|zai)\b(?![-.\/\w])/i; // "do not send this to Codex"
const KEEP_HERE = new RegExp(`\\b(?:keep|stay|remain)\\w*\\b[^.!?\\n]{0,40}\\b(?:local(?:ly)?|here|in${GAP}(?:this${GAP}(?:cli|session|window)|claude|codex|antigravity|agy))\\b`, "i");
const USE_IT = /\b(?:(?:us(?:e|ing)|switch to|with|on)\s+(?:it|that|this)|avoid(?:ing)?\s+it)\b/i; // "use opus, but do not use it for tests"
// Fenced code (never closed: to the end of the prompt), a quoted paragraph, inline code, quoted text and the image
// placeholders Claude Code and Codex put in a prompt, whose file name is not an instruction.
const DATA = new RegExp([
  "^[ \\t]*(`{3,}|~{3,})[\\s\\S]*?(?:^[ \\t]*\\1[`~]*[ \\t]*\\r?$|(?![\\s\\S]))", "^[ \\t]*>.*(?:\\n(?![ \\t]*(?:#{1,6}[ \\t]|[-*+][ \\t]|\\d+[.)][ \\t]|`{3}|~{3})).*\\S.*)*",
  "(?<!`)(?!(?<=n)`t\\b)(`{1,4})(?!`)[\\s\\S]*?(?:(?<!`)\\2(?!`)|(?![\\s\\S]))", "\\[[Ii]mage\\b[^\\[\\]\\n]*\\]",
  "(?<!\\w)'(?:[^']|(?<=\\w)'(?=\\w))*'(?!\\w)", '"[^"]*"', "\\u201c[^\\u201c\\u201d]*\\u201d", "\\u2018(?:[^\\u2018\\u2019]|(?<=\\w)\\u2019(?=\\w))*\\u2019(?!\\w)",
].join("|"), "gm");
const EMPHASIS = /(?<![\w*])[*_]{1,3}(?=\w)|(?<=\w)[*_]{1,3}(?![\w*])/g; // "use **opus**"
// Blanks the data but keeps its place, so the words around it stay one sentence. A lone "not" or model name and a short handoff phrase stay.
const STAYS = /^\W*(?:not|never|no|don['\u2019\u02bc]t|fast|balanced|strong|long|[\w.-]{0,40}(?:haiku|sonnet|opus|fable|luna|terra|sol|astra)[\w.-]{0,40})\W*$/i;
const stays = (data) => STAYS.test(data) || (data.length < 80 && speaksOfHandoff(data) && !NEGATION.test(data));
// Only a refusal to hand off reads the handoff phrases: kept for a model request, they would bring quoted text with them.
const withoutData = (prompt, handoff) => prompt.replace(EMPHASIS, "").replace(DATA, (data) =>
  (handoff ? stays(data) : STAYS.test(data)) ? data.replace(/[`~"\u201c\u201d]|^['\u2018]|['\u2019]$/g, " ") : data.replace(/[^\n]/g, "\u25a1"));
const HEADING = /^ {0,3}#{1,6}[ \t]/;
const LIST_ITEM = /^[ \t]*(?:[-*+\u2022\u2013\u2014]|\(?(?:\d+|[a-z])[.)])[ \t]+/i;
const ABBREVIATION = /(?:^|[^a-z])(?:(?:[a-z]\.){2,}|(?:etc|vs|cf|incl|approx|viz|esp|resp|mr|mrs|ms|dr|prof|st|no|fig)\.)$/i;
// Well-known names, with or without a verb before them ("Avoid Opus for this task"). Vault.sol is a file.
const MODEL_NAME = /\b(?:haiku|sonnet|opus|fable|luna|terra|astra|gemini|glm|gpt)\b(?!\.[a-z])|(?<!\w\.)\bsol\b/i;

/** The sentences of one paragraph or list item. */
function sentencesOf(text) {
  const out = [];
  let start = 0;
  for (const m of text.matchAll(/[.!?](?=\s|$)|;/g)) {
    // A period in an ellipsis or an abbreviation ("e.g.", "Dr.") does not end a sentence.
    if (m[0] === "." && (text[m.index - 1] === "." || ABBREVIATION.test(text.slice(Math.max(0, m.index - 10), m.index + 1)))) continue;
    out.push(text.slice(start, m.index));
    start = m.index + 1;
  }
  if (text.slice(start).trim()) out.push(text.slice(start));
  return out;
}

/**
 * The prompt as sentences, each with `negated` set when the line introducing its list is a negation ("Do not:",
 * "Never do the following."). An item or an indented paragraph inherits from the last sentence of the paragraph or
 * shallower item above it, and a plain paragraph after a blank line from nothing.
 */
function readSentences(prompt, handoff = false) {
  const sentences = [];
  let above = []; // the paragraph and items the current line can belong to: { indent, content, inherited, own }
  let block = null; // { lines, inherited, entry }
  let blank = true; // the line before was blank
  const flush = () => {
    if (!block) return;
    const read = sentencesOf(block.lines.join("\n"));
    for (const text of read) sentences.push({ text, negated: block.inherited });
    if (block.entry) block.entry.own = NEGATION.test(read.at(-1) ?? "");
    block = null;
  };
  for (const line of withoutData(prompt, handoff).split(/\r?\n/)) {
    if (!line.trim()) { flush(); blank = true; continue; }
    const afterBlank = blank;
    blank = false;
    const heading = HEADING.test(line); // a new section
    if (heading) flush();
    const item = LIST_ITEM.exec(line);
    if (!item && block) { block.lines.push(line); continue; } // a wrapped line
    flush();
    const indent = /^[ \t]*/.exec(line)[0].replace(/\t/g, "    ").length;
    if (above.length === 0 && indent >= 4) continue; // indented code before any text
    if (!item && (heading || indent === 0 || above.length === 0)) {
      above = [{ indent: -1, content: 0, inherited: false, own: false }];
      block = { lines: [line], inherited: false, entry: above[0] };
      continue;
    }
    while (above.length && above.at(-1).indent >= indent) above.pop();
    const parent = above.at(-1);
    if (afterBlank && parent && indent >= parent.content + 4) { blank = true; continue; } // indented code
    const inherited = Boolean(parent?.inherited || parent?.own);
    const entry = item ? { indent, content: indent + item[0].trimStart().length, inherited, own: false } : null;
    if (entry) above.push(entry);
    block = { lines: [item ? line.slice(item[0].length) : line], inherited, entry };
  }
  flush();
  return sentences;
}

/**
 * The tier the user named explicitly in the prompt, or null. The last instruction wins ("Use haiku. No, use opus"),
 * unless the prompt also refuses that tier ("Use haiku. Actually, avoid haiku").
 */
export function detectOverride(prompt) {
  const refused = new Set();
  let wanted = null;
  for (const { text, negated } of readSentences(prompt ?? "")) {
    let doubtful = negated;
    for (const instruction of text.split(NEXT_INSTRUCTION)) {
      if (NOT_NOW.test(instruction.trimStart())) refused.add(wanted);
      doubtful ||= isNegated(instruction); // and it carries on: "don't use opus and avoid haiku"
      if (doubtful) {
        if (wanted && USE_IT.test(instruction)) refused.add(wanted);
        for (const match of instruction.matchAll(NAMES)) refused.add(TIER_NAMES[match.slice(1).findIndex(Boolean) % 4]);
        for (const { tier, mention } of OVERRIDE_PATTERNS) if (mention.test(instruction)) refused.add(tier);
        continue;
      }
      let last = -1;
      for (const { tier, re } of OVERRIDE_PATTERNS) {
        for (const match of (COMMAND.test(instruction) ? instruction.replace(REASON, "") : instruction).matchAll(new RegExp(re.source, "gi"))) {
          if (match.index > last) [last, wanted] = [match.index, tier];
        }
      }
    }
  }
  return refused.has(wanted) ? null : wanted;
}

/** The parts of the prompt with no negation before them in the same instruction. */
export const affirmed = (prompt) => readSentences(prompt ?? "").flatMap(({ text, negated }) => {
  const parts = negated ? [] : text.split(NEXT_INSTRUCTION);
  const end = parts.findIndex((part) => NEGATION.test(part));
  return end < 0 ? parts : parts.slice(0, end);
}).join("\n");

/**
 * Whether the user asked not to hand the task to another CLI: a handoff word or the name of a CLI with a negation near it,
 * or a request to keep the work here.
 */
export const refusesHandoff = (prompt) => readSentences(prompt ?? "", true).some(({ text, negated }) =>
  KEEP_HERE.test(text) || ((speaksOfHandoff(text) || CLI_NAME.test(text)) && (negated || NEGATION.test(text))));

/** Whether `text` contains the model id, with any of "-", "_", "." or a space between its parts. */
const namesId = (text, id) => {
  const parts = String(id ?? "").split(/[-_. ]+/).filter(Boolean).map((part) => part.replace(/[^\w]/g, "\\$&"));
  return parts.length > 0 && new RegExp(`(?<!\\w)${parts.join("[-_. ]")}(?!\\w)`, "i").test(text);
};

/**
 * Whether the prompt names a model at all, negated or not, with or without a verb before the name. `ids` are the
 * exact models of the local and external catalogs, so a model with no well-known name is recognised too.
 */
export function mentionsModel(prompt, ids = []) {
  const text = (prompt ?? "").replace(/[`"\u201c\u201d]/g, "").replace(EMPHASIS, "");
  return ids.some((id) => namesId(prompt ?? "", id)) || MODEL_NAME.test(text) || text.search(NAMES) >= 0 ||
    OVERRIDE_PATTERNS.some(({ mention }) => mention.test(text));
}

/**
 * Nearest tier the account can actually run. Prefers stepping up rather than down so we
 * never silently hand a hard task to a weaker model, but never steps up into `fable`
 * (which bills extra usage credits) unless that is what was asked for.
 */
export function clampToAvailable(tier, available) {
  if (available.includes(tier)) return tier;
  const rank = rankOf(tier);
  const up = TIER_NAMES.filter(
    (t, i) => i > rank && available.includes(t) && (t !== "fable" || tier === "fable"),
  );
  if (up.length) return up[0];
  const down = TIER_NAMES.filter((t, i) => i < rank && available.includes(t));
  return down.length ? down[down.length - 1] : null;
}

/**
 * Turns a Jev answer into the model we will actually run. Pure and total: any missing,
 * malformed, or unavailable input falls back to the model already in use.
 *
 * @param {object} input
 * @param {string} input.prompt        raw user prompt, for explicit-override detection
 * @param {?{choice: string, confidence: number}} input.jev  null when Jev failed
 * @param {string} input.current       tier currently active in the session
 * @param {string[]} input.available   tier names the account can run
 * @param {number} input.contextTokens approximate size of the conversation so far
 * @returns {{tier: string, reason: string, changed: boolean}}
 */
export function decide({ prompt, jev, current, available, contextTokens = 0 }) {
  const settle = (tier, reason) => {
    const final = clampToAvailable(tier, available) ?? current;
    const why = final === tier ? reason : `${reason}+unavailable`;
    return { tier: final, reason: final === current ? `${why}/no-change` : why, changed: final !== current };
  };

  // A tier the account lacks cannot be honoured, so a validated replacement beats the nearest tier to it.
  const override = detectOverride(prompt);
  if (override && (available.includes(override) || jev?.evidence?.enforced !== true)) return settle(override, "override");

  if (!jev || !TIER_NAMES.includes(jev.choice)) return settle(current, "jev-unavailable");

  // The task runtime validates exact model/effort support and evidence before setting this.
  if (jev.evidence?.enforced === true) return settle(jev.choice, "evidence");

  let target = jev.choice;

  // A missing or malformed confidence gets the same safeguards as a low one.
  const confidence = validConfidence(jev.confidence);
  if (confidence === null || confidence < THRESHOLDS.minConfidence) {
    // Under low confidence nothing moves down from the current tier or up past the ceiling, and only a tier the
    // account can run is picked (settle() would step an unavailable one up, past the ceiling). The pick is the
    // highest runnable tier in that range; if the current tier cannot run, the highest runnable tier below the
    // limit; and if only tiers above the ceiling can run, the lowest of them, since a model the account lacks
    // cannot run at all. Like settle(), it never steps into fable unless Jev chose fable or the conversation is
    // already on it; with nothing else runnable it keeps the current tier.
    const ceiling = Math.max(rankOf(current), rankOf(THRESHOLDS.uncertainCeiling));
    const downgrade = rankOf(target) < rankOf(current);
    const limit = downgrade ? rankOf(current) : Math.min(rankOf(target), ceiling);
    const runnable = TIER_NAMES.filter((tier) => available.includes(tier) && (tier !== "fable" || target === "fable" || current === "fable"));
    const within = runnable.filter((tier) => rankOf(tier) <= limit);
    const pick = within.filter((tier) => rankOf(tier) >= rankOf(current)).at(-1) ?? within.at(-1) ?? runnable[0];
    const reason = downgrade ? "low-confidence-no-downgrade" : rankOf(target) > ceiling ? "low-confidence-capped" : "jev";
    // No pick means not even the current tier is runnable.
    if (!pick) return { tier: current, reason: `${reason}+unavailable/no-change`, changed: false };
    // The tier the rules aimed for has rank `limit`; landing anywhere else means it was not in the catalog.
    return settle(pick, rankOf(pick) === limit ? reason : `${reason}+unavailable`);
  }

  if (rankOf(target) < rankOf(current) && contextTokens > THRESHOLDS.downgradeMaxContextTokens) {
    return settle(current, "downgrade-not-worth-cache-rebuild");
  }

  return settle(target, "jev");
}
