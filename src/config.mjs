// Every routing decision knob lives here, so the whole policy is reviewable in one file.
import { choice, score } from "@typesafe-ai/sdk";

/**
 * Model tiers, cheapest first. `id` is what goes into the API request body; `family` is the
 * substring used to recognise whatever model Claude Code asked for, which may be an older
 * version within the same tier such as `claude-sonnet-4-6`. The capability flags come from
 * the Agent SDK's model catalogue: Haiku supports neither adaptive thinking nor effort, so
 * those fields have to be stripped when routing down to it.
 */
export const TIERS = [
  { name: "haiku", id: "claude-haiku-4-5-20251001", family: "haiku", thinking: false, effort: false },
  { name: "sonnet", id: "claude-sonnet-5-5", family: "sonnet", thinking: true, effort: true },
  { name: "opus", id: "claude-opus-5-5", family: "opus", thinking: true, effort: true },
  { name: "fable", id: "claude-fable-5-1", family: "fable", thinking: true, effort: true },
];

export const TIER_NAMES = TIERS.map((t) => t.name);

export const rankOf = (name) => TIER_NAMES.indexOf(name);

export const idOf = (name) => TIERS.find((t) => t.name === name)?.id;

export const tierSpec = (name) => TIERS.find((t) => t.name === name);

/**
 * Sentinel model id offered as an extra row in Claude Code's /model picker. Claude Code
 * sends it verbatim because it does not validate model names behind a custom base URL, so
 * its presence in a request is an exact signal that the user wants this turn routed. Any
 * other model means the user picked one themselves and it must be passed straight through.
 */
export const AUTO_MODEL = "jev-router";

/** Whether a request should be routed, or passed through as the user's own choice. */
export const isAuto = (model) => model === AUTO_MODEL;

/** Tier name for a model string Claude Code sent, or null if we don't recognise it. */
export const tierOf = (model) =>
  TIERS.find((t) => typeof model === "string" && model.includes(t.family))?.name ?? null;

/**
 * Fable bills extra usage credits, so it is opt-in. Everything else is covered by a normal
 * subscription.
 */
export const availableTiers = () =>
  TIER_NAMES.filter((n) => n !== "fable" || process.env.JEV_ALLOW_FABLE === "1");

export const THRESHOLDS = {
  /** Below this Jev confidence we refuse to downgrade and cap upgrades at `uncertainCeiling`. */
  minConfidence: 0.3,
  /** Safest tier to land on when Jev is unsure. */
  uncertainCeiling: "sonnet",
  /**
   * Switching models invalidates the prompt cache; the next turn re-sends the whole
   * conversation. Measured at ~23.6k cache-creation tokens switching into Opus, so a
   * downgrade only pays off while the conversation is still small.
   */
  downgradeMaxContextTokens: 20000,
  /**
   * Per-attempt Jev HTTP timeout and the hard wall-clock deadline for the whole routing
   * call. Measured: ~300-350ms warm, ~900-1000ms on the first call (TLS handshake), so the
   * deadline leaves room for one retry after a cold-start timeout.
   */
  jevTimeoutMs: 1500,
  jevDeadlineMs: 3000,
  jevMaxRetries: 1,
};

/** A Jev confidence is a number from 0 to 1. Anything else (missing, NaN, a string) counts as no confidence. */
export const validConfidence = (value) => (typeof value === "number" && value >= 0 && value <= 1 ? value : null);

/**
 * Jev's answer with a malformed model or effort confidence cleared, so every caller can compare and format it, and
 * without `evidence`: only the task runtime may mark a choice as validated.
 */
export const withValidConfidence = (answer) => {
  if (!answer) return answer;
  const { evidence, ...rest } = answer;
  return { ...rest, confidence: validConfidence(rest.confidence), effortConfidence: validConfidence(rest.effortConfidence) };
};

export const CONTEXT_WINDOW_TOKENS = 200000;

const COMPLEXITY_SCALE = [
  "None",
  "Very low",
  "Low",
  "Some",
  "Moderate",
  "Moderate to high",
  "High",
  "Very high",
  "Severe",
  "Extreme",
];

export const COMPLEXITY_MAX_SCORE = COMPLEXITY_SCALE.length - 1;

// Everyday words. Naming one with a verb is enough to refuse it or to keep the turn local (ALIAS_END, `mention`).
const PHRASE_END = "$|(?!\\.[a-z])[^\\w\\s,-]|(?:model|tier)\\b";
const NEXT_CLAUSE = ",\\s*(?:but|and|then|please|not|no)\\b";
export const ALIAS_END = `(?=\\s*(?:${PHRASE_END}|${NEXT_CLAUSE}|(?:mode|for|on|to|but|here|now|please|instead|again|then)\\b))`;
const mention = (word) => `(?:(?:use|switch to)\\s+${word}${ALIAS_END}|(?:with|on)\\s+${word}(?=\\s*(?:${PHRASE_END})))`;
// Asking for one is stricter: nothing else may follow in the clause but "model", "tier", "mode" or words about this turn
// (THIS_TURN). "use strong", "use strong for this one", not "use strong for emphasis" or "use fast on mobile".
const THIS_TURN = "(?:please|instead|again|now|here|for\\s+now|(?:for|on)\\s+(?:this|that|it)(?:\\s+(?:one|task|turn))?)\\b";
const CLAUSE_END = `(?:\\s+${THIS_TURN}){0,2}\\s*(?:$|(?!\\.[a-z])[^\\w\\s,-]|${NEXT_CLAUSE}|(?:but|then)\\b)`;
// After "model" or "tier" a noun may still follow ("use strong model names"), so only the end of the clause or what the model is for.
const AFTER_MODEL = `(?=\\s*(?:for|on|to|and)\\b|${CLAUSE_END})`;
const request = (word) => `(?:(?:use|switch to)\\s+${word}(?:(?=${CLAUSE_END})|\\s+(?:model|tier|mode)\\b${AFTER_MODEL})|(?:with|on)\\s+${word}(?:\\s+(?:model|tier)\\b)?(?=\\s*(?:$|(?!\\.[a-z])[^\\w\\s,-])))`;
// "long" is also a type ("use long for ids") and its tier bills extra usage, so it is asked for only as "long model" or
// "long tier".
const LONG_REQUEST = `(?:use|switch to)\\s+long\\s+(?:model|tier)\\b${AFTER_MODEL}`;

/** The marker the jev-explain skill puts on a line of its own. A prompt that only mentions it is routed as usual. */
export const EXPLAIN_REQUEST = /^[ \t]*<jev-explain>[ \t]*\r?$/m;

/**
 * Per tier: `re` matches a request for it ("the human already decided") and `mention` matches it named with a verb.
 * Both are applied to one instruction at a time, after quotes and code are blanked (detectOverride in policy.mjs).
 */
export const OVERRIDE_PATTERNS = TIERS.map((t) => {
  const [names, word] = {
    haiku: ["haiku|luna", "fast"],
    sonnet: ["sonnet|terra", "balanced"],
    opus: ["opus|sol", "strong"],
    fable: ["fable|astra", "long"],
  }[t.name];
  const named = `(?:use|switch to|with|on)\\s+(?:${names})\\b(?!\\.[a-z]|[/\\\\]|-[\\w-]*\\.[a-z])`; // not opus.md, opus/src or opus-router.mjs
  const pattern = (alias) => new RegExp(`\\b(?:${named}|${alias})`, "i");
  return { tier: t.name, re: pattern(word === "long" ? LONG_REQUEST : request(word)), mention: pattern(mention(word)) };
});

export const QUESTIONS = {
  task_complexity: score(
    "How complex is the coding task overall, including ambiguity, scope, and blast radius?",
    COMPLEXITY_SCALE,
  ),
  reasoning_required: score(
    "How much reasoning is required to complete the request correctly in one pass?",
    COMPLEXITY_SCALE,
  ),
  tool_complexity: score(
    "How complex is the tool use required, from no tools to many coordinated or stateful operations?",
    COMPLEXITY_SCALE,
  ),
};

const GUIDANCE = {
  haiku: {
    what: "Trivial, mechanical, or purely factual work.",
    signals: ["Rename, reformat, comment, or run one obvious command"],
    not_for: "Design judgement or multi-file reasoning.",
  },
  sonnet: {
    what: "Ordinary day-to-day engineering with a clear, bounded shape.",
    signals: ["Implement a specified function, test existing behaviour, or fix an understood local bug"],
    not_for: "Open-ended architecture, subtle concurrency, or unknown-cause debugging.",
  },
  opus: {
    what: "Hard reasoning, ambiguity, or high blast radius.",
    signals: ["Unknown-cause debugging, cross-module design, security, auth, concurrency, or migrations"],
    not_for: "Routine work with a clear implementation.",
  },
  fable: {
    what: "Very large or long-running work beyond a normal focused session.",
    signals: ["Whole-repo migration, unusually large context, or multi-hour autonomous execution"],
    not_for: "Anything a strong model can finish in one focused session.",
  },
};

/** Build a Jev choice from the exact models available to this account and CLI. */
export const questionForModels = (models) =>
  choice(
    [
      "Pick the cheapest exact model that can fully complete this coding request in one pass, without retrying on a stronger model.",
      "Treat different model versions as separate choices. Judge required reasoning, not requested reply length.",
    ],
    Object.fromEntries(
      models.map(({ id, tier, description }) => [
        id,
        { model: description ?? id, ...GUIDANCE[tier] },
      ]),
    ),
  );

/** Build an effort choice from the levels the signed-in Codex account actually exposes. */
export const questionForEfforts = (efforts) =>
  choice(
    [
      "Pick the lowest reasoning effort that can fully complete this coding request in one pass.",
      "Use higher effort only when the task's ambiguity, reasoning depth, or blast radius requires it.",
    ],
    Object.fromEntries(
      efforts.map((effort, index) => [
        effort,
        {
          effort,
          guidance: `Reasoning level ${index + 1} of ${efforts.length}, ordered from least to most intensive by the Codex model catalog.`,
        },
      ]),
    ),
  );

/** Whether policy accepted Jev's exact model, including a version change within one tier. */
export const shouldUseExactModel = (reason, chosenTier, finalTier) =>
  ["jev", "jev/no-change", "evidence", "evidence/no-change"].includes(reason) && chosenTier === finalTier;
