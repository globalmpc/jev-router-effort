import test from "node:test";
import assert from "node:assert/strict";
import { affirmed, decide, detectOverride, mentionsModel, refusesHandoff } from "../src/policy.mjs";
import { QUESTIONS, shouldUseExactModel } from "../src/config.mjs";

const ALL = ["haiku", "sonnet", "opus", "fable"];
const sure = (choice) => ({ choice, confidence: 0.95 });
const unsure = (choice) => ({ choice, confidence: 0.2 });
const base = { prompt: "refactor the parser", current: "sonnet", available: ALL, contextTokens: 0 };

test("score rubrics contain only API-valid descriptions", () => {
  for (const question of Object.values(QUESTIONS).filter((q) => q.type === "score")) {
    assert(question.criteria.every((description) => typeof description === "string"));
    assert(question.criteria.length <= 10);
  }
});

test("follows a confident Jev answer", () => {
  assert.deepEqual(decide({ ...base, jev: sure("opus") }), {
    tier: "opus",
    reason: "jev",
    changed: true,
  });
});

test("an explicit user override beats Jev", () => {
  const out = decide({ ...base, prompt: "use haiku to fix this typo", jev: sure("opus") });
  assert.equal(out.tier, "haiku");
  assert.equal(out.reason, "override");
});

test("detectOverride only fires on a real instruction", () => {
  assert.equal(detectOverride("switch to opus"), "opus");
  assert.equal(detectOverride("use luna"), "haiku");
  assert.equal(detectOverride("use strong"), "opus");
  assert.equal(detectOverride("the opus of his career"), null);
});

test("detectOverride ignores a negated mention and keeps the affirmative one", () => {
  for (const prompt of ["Do not use haiku for this task", "Don't switch to Haiku.", "Never use Haiku for this review",
    "please don\u2019t use haiku", "you cannot use haiku here", "rather than use haiku, think it through"]) {
    assert.equal(detectOverride(prompt), null, prompt);
  }
  assert.equal(detectOverride("Do not use Haiku; use Opus"), "opus");
  assert.equal(detectOverride("Don't overthink it. Use haiku."), "haiku");
  assert.equal(detectOverride("No, use opus"), "opus");
  assert.equal(detectOverride("Use Haiku for this task"), "haiku");
});

test("a negation earlier in the sentence leaves the turn to Jev", () => {
  for (const prompt of ["Do not delegate, use opus", "Do not, under any circumstances, use Haiku",
    "Instead of delegating use Opus.", "Do not delegate \u2014 use Opus. Refactor the parser", "don't use haiku but use opus",
    "Don't forget to use Opus for this task", "Do not\nuse haiku for this task", "Please do not\n  switch to haiku",
    "a re-run should not use haiku", "Don't, e.g. here, use haiku"]) {
    assert.equal(detectOverride(prompt), null, prompt);
    assert.equal(mentionsModel(prompt), true, prompt);
  }
});

test("a new sentence, a blank line or a new list item starts fresh", () => {
  assert.equal(detectOverride("Don't use haiku\n\nuse opus"), "opus");
  assert.equal(detectOverride("- don't use haiku\n- use opus"), "opus");
  assert.equal(detectOverride("Do not delegate. Use Opus."), "opus");
  assert.equal(detectOverride("use gemini 3.8 with opus"), "opus");
  assert.equal(mentionsModel("refactor the parser"), false);
});

test("a period ends a sentence before a lowercase word too, but not after an abbreviation", () => {
  assert.equal(detectOverride("Do not edit any files. use opus for the review"), "opus");
  assert.equal(detectOverride("Why not? use opus"), "opus");
  assert.equal(detectOverride("Do not touch the tests! switch to sonnet"), "sonnet");
  for (const prompt of ["Don't, e.g. here, use haiku", "Do not, i.e. never, use haiku", "Avoid the docs, tests etc. and use haiku",
    "Do not compare A vs. B with haiku", "Don't, E.g. here, use haiku"]) {
    assert.equal(detectOverride(prompt), null, prompt);
  }
});

test("common negations, ellipses, abbreviations and negated list headings keep the negation", () => {
  for (const prompt of ["I didn't ask you to use haiku", "You shouldn't have switched; I didn't say switch to haiku",
    "No need to use opus for this", "There is no reason to switch to opus", "Neither use haiku nor sonnet",
    "Don\u02bct use haiku", "don`t use haiku", "do n't use haiku", "Don't... use haiku", "Do not:\n- use haiku\n- touch tests",
    "Never do these:\n1. switch to haiku", "Do not:\n- touch tests.\n- use haiku", "Don't ask Dr. Lee to use haiku",
    "Don't run it after 5 p.m. with haiku", "Do not use the U.S. region with haiku", "Do not:\r\n- use haiku"]) {
    assert.equal(detectOverride(prompt), null, JSON.stringify(prompt));
  }
  assert.equal(detectOverride("Rules:\n- use opus"), "opus");
  assert.equal(detectOverride("Do not:\n- touch tests\n\nuse opus"), "opus");
  assert.equal(mentionsModel("Fix the reentrancy bug in contracts/Vault.sol"), false);
});

test("a negated heading covers its items across blank lines, and a plain heading hides nothing", () => {
  for (const prompt of ["Do not:\n\n- use haiku\n- touch tests", "Never do the following:\n\n1. switch to haiku",
    "Do not:\n\n* use haiku", "Do not:\n- touch tests\n\n- use haiku", "Do not:\n- touch tests.\n- use haiku",
    "Do not:\n\n- touch tests\n\n  Tests are slow.\n\n- use haiku", "Do not:\n\n      10. use haiku", "Do not:\n\n1000. use haiku",
    "Do not:\n\n   1. a\n\n      10. use haiku", "Do not:\n\n\t\t\t\t\t\t\t1. use haiku", "**Do not:**\n- use haiku",
    "Don'ts:\n- use haiku", "Don\u2019ts:\n- use haiku", "Dos and Don'ts:\n- use haiku",
    "Do not:\n\n- touch tests\n\n  use haiku either", "Do not:\n\n             14. use haiku"]) {
    assert.equal(detectOverride(prompt), null, JSON.stringify(prompt));
  }
  for (const prompt of ["Problem:\n- tests don't pass\nPlease fix it. Use opus.", "Rules:\n- don't touch the tests\n- use opus for the review",
    "Plan:\r\n- don't refactor\r\n- use opus", "Steps: \n- build\n- deploy\nAlso, never skip lint.\nUse opus",
    "steps:\n  - run: npm test # do not skip\nFix the CI. Use opus.", "Do not:\n- touch tests\n\nUse opus"]) {
    assert.equal(detectOverride(prompt), "opus", JSON.stringify(prompt));
  }
  assert.equal(mentionsModel("Done.Opus please"), true);
  assert.equal(mentionsModel("Thoughts...opus?"), true);
});

test("a bare model name is a mention, so the turn stays local", () => {
  for (const prompt of ["Do not delegate. Avoid Opus for this task.", "Sonnet is too slow here", "compare claude-opus-5-5 and gpt",
    "leave this to haiku"]) {
    assert.equal(mentionsModel(prompt), true, prompt);
    assert.equal(detectOverride(prompt), null, prompt);
  }
});

test("a negation phrase wrapped onto the next line is still a negation, but not across a blank line", () => {
  for (const prompt of ["Rather\nthan use haiku, review the migration", "Instead\r\n  of delegating use opus", "There is no\nneed to use opus",
    "no  reason\tto switch to opus"]) assert.equal(detectOverride(prompt), null, JSON.stringify(prompt));
  assert.equal(detectOverride("I would rather\n\nthan use haiku"), "haiku");
});

test("a sentence may end in a single letter", () => {
  assert.equal(detectOverride("Do not modify file A. Use Opus for the review."), "opus");
  assert.equal(detectOverride("Do not use the U.S. region with haiku"), null);
});

test("an exact model id from a catalog is a mention, however its parts are joined", () => {
  const ids = ["gemini-4-argon-high", "glm-5.3", "o9-mini", undefined];
  for (const prompt of ["Avoid gemini-4-argon-high for this task", "Use GLM 5.3.", "not o9 mini please"]) assert.equal(mentionsModel(prompt, ids), true, prompt);
  assert.equal(mentionsModel("not o9 mini please"), false);
  for (const prompt of ["foo9-mini", "refactor the parser"]) assert.equal(mentionsModel(prompt, ids), false, prompt);
});

/** Fails when 8 times the input takes far more than 8 times as long: quadratic work is near 64 times. The best of a
 * few runs counts, and the margin is wide, so a slow or busy machine does not fail it. */
function assertLinear(read, prompt) {
  const time = (n) => {
    const text = prompt(n);
    const start = performance.now();
    read(text);
    return performance.now() - start;
  };
  let small = Infinity;
  let large = Infinity;
  for (let run = 0; run < 5; run++) {
    small = Math.min(small, time(15000));
    large = Math.min(large, time(120000));
    if (large < small * 30 + 100) return;
  }
  assert.fail(`${JSON.stringify(prompt(24))}: 15000 characters took ${small.toFixed(1)} ms, 120000 took ${large.toFixed(1)} ms`);
}

test("override detection time grows linearly with the prompt", () => {
  assertLinear(detectOverride, (n) => "Do not use haiku. ".repeat(n / 18));
});

test("a negated mention leaves routing to Jev", () => {
  const out = decide({ ...base, current: "opus", prompt: "Do not use haiku for this task", jev: sure("opus") });
  assert.deepEqual(out, { tier: "opus", reason: "jev/no-change", changed: false });
});

test("keeps the current model when Jev is unreachable", () => {
  const out = decide({ ...base, jev: null });
  assert.equal(out.tier, "sonnet");
  assert.equal(out.changed, false);
  assert.match(out.reason, /jev-unavailable/);
});

test("ignores a tier name Jev invented", () => {
  assert.equal(decide({ ...base, jev: sure("gpt-9") }).tier, "sonnet");
});

test("never downgrades on a low-confidence answer", () => {
  const out = decide({ ...base, jev: unsure("haiku") });
  assert.equal(out.tier, "sonnet");
  assert.match(out.reason, /low-confidence-no-downgrade/);
});

test("caps a low-confidence upgrade at the safe ceiling", () => {
  const out = decide({ ...base, current: "haiku", jev: unsure("fable") });
  assert.equal(out.tier, "sonnet");
  assert.equal(out.reason, "low-confidence-capped");
});

test("a missing or malformed confidence gets the low-confidence safeguards", () => {
  for (const confidence of [undefined, null, NaN, Infinity, -0.5, 1.5, "0.95"]) {
    const down = decide({ ...base, current: "opus", jev: { choice: "haiku", confidence } });
    assert.equal(down.tier, "opus", String(confidence));
    assert.match(down.reason, /low-confidence-no-downgrade/);
    assert.equal(decide({ ...base, current: "haiku", jev: { choice: "fable", confidence } }).reason, "low-confidence-capped");
  }
  assert.equal(decide({ ...base, current: "opus", jev: { choice: "haiku", confidence: 1 } }).tier, "haiku");
});

test("a low-confidence answer never steps past the ceiling on a sparse catalog", () => {
  const sparse = { ...base, current: "haiku", available: ["haiku", "opus"] };
  for (const choice of ["opus", "sonnet"]) {
    const out = decide({ ...sparse, jev: { choice, confidence: "0.95" } });
    assert.equal(out.tier, "haiku", choice);
    assert.equal(out.changed, false, choice);
  }
  assert.equal(decide({ ...sparse, jev: sure("opus") }).tier, "opus");
});

test("a low-confidence answer never picks a tier the account cannot run", () => {
  // The current tier came from a cold-start default and is not in the account catalog.
  const noOpus = decide({ ...base, current: "opus", available: ["haiku", "sonnet"], jev: { choice: "haiku" } });
  assert.equal(noOpus.tier, "sonnet");
  const held = decide({ ...base, current: "sonnet", available: ["haiku", "opus"], jev: { choice: "haiku" } });
  assert.equal(held.tier, "haiku");
  // Only a tier above the ceiling can run, so the lowest of those runs rather than a model the account lacks.
  const above = decide({ ...base, current: "haiku", available: ["opus", "fable"], jev: { choice: "opus" } });
  assert.equal(above.tier, "opus");
  assert.match(above.reason, /\+unavailable/); // not reported as a plain cap: it ran above the ceiling
  assert.equal(decide({ ...base, current: "haiku", available: ["opus", "fable"], jev: { choice: "fable" } }).tier, "opus");
  // Fable bills extra, so an uncertain answer never steps up into it unless Jev chose it.
  assert.equal(decide({ ...base, current: "haiku", available: ["fable"], jev: { choice: "sonnet" } }).tier, "haiku");
  const order = ["haiku", "sonnet", "opus", "fable"];
  for (const available of [["haiku"], ["sonnet"], ["opus"], ["haiku", "opus"], ["sonnet", "fable"], ["haiku", "fable"], order]) {
    for (const current of order) {
      for (const choice of order) {
        const out = decide({ ...base, current, available, jev: { choice, confidence: "0.9" } });
        assert.ok(available.includes(out.tier), `${current} ${choice} ${available}: ${out.tier}`);
        // A tier the account can run is never left for a lower one on an uncertain answer.
        if (available.includes(current)) assert.ok(order.indexOf(out.tier) >= order.indexOf(current), `${current} ${choice} ${available}: ${out.tier}`);
      }
    }
  }
  // A conversation already on fable stays there.
  assert.deepEqual(decide({ ...base, current: "fable", available: order, jev: { choice: "opus", confidence: 0.1 } }).tier, "fable");
});

test("still allows a confident upgrade to fable", () => {
  assert.equal(decide({ ...base, jev: sure("fable") }).tier, "fable");
});

test("refuses a downgrade once the cache rebuild costs more than it saves", () => {
  const out = decide({ ...base, current: "opus", jev: sure("haiku"), contextTokens: 80000 });
  assert.equal(out.tier, "opus");
  assert.match(out.reason, /cache-rebuild/);
});

test("allows the same downgrade early in a conversation", () => {
  assert.equal(decide({ ...base, current: "opus", jev: sure("haiku") }).tier, "haiku");
});

test("substitutes upward when the chosen tier is unavailable", () => {
  const out = decide({ ...base, current: "haiku", available: ["haiku", "opus"], jev: sure("sonnet") });
  assert.equal(out.tier, "opus");
  assert.match(out.reason, /unavailable/);
});

test("never substitutes upward into paid fable", () => {
  const out = decide({ ...base, current: "haiku", available: ["haiku", "fable"], jev: sure("opus") });
  assert.equal(out.tier, "haiku");
});

test("accepts exact model changes within the same tier", () => {
  assert.equal(shouldUseExactModel("jev/no-change", "opus", "opus"), true);
  assert.equal(shouldUseExactModel("low-confidence-no-downgrade/no-change", "opus", "opus"), false);
});

test("a list inherits the negation that introduces it, whatever its markers and spacing", () => {
  for (const prompt of [
    "Do not:\n- edit files\n- run it. Use opus", "Never:\n+ use opus", "Never:\n\u2022 use opus", "Never:\na) use opus",
    "Never:\n1. use opus", "Do not do these\n\n- use opus\n- use haiku", "Never:\n- touch tests\n  use opus there",
    "Never:\n- group\n  - use opus", "Do not use the following:\n\n1. use opus\n\n2. use haiku", "# Never\n- use opus",
    "Do not do any of the following.\n- use opus", "- Do not:\n\n  use opus", "Never:\n\n(1) use opus",
  ]) assert.equal(detectOverride(prompt), null, prompt);
  assert.equal(detectOverride("- Never:\n  - use opus\n- use haiku"), "haiku");
  assert.equal(detectOverride("Tests don't pass. Please:\n\n- use opus"), "opus");
  assert.equal(detectOverride("Do not:\n- change files\n## Allowed\n- use opus"), "opus", "a heading starts a new section");
});

test("a negation after the mention counts, and the last instruction wins", () => {
  for (const prompt of ["using it with haiku is not allowed", "use opus isn't an option", "with haiku cannot work", "no longer use opus",
    "Working with haiku for this task is not allowed.", "with haiku might not work", "Using it with haiku is definitely not allowed.",
    "Working with haiku, even temporarily, is not allowed.", "Use Haiku. Actually, avoid Haiku.",
    "Use haiku. Haiku is not allowed.", "Working with haiku as the primary model is not allowed.", "Working with haiku or sonnet is not allowed.",
    "Use haiku. Actually, no haiku.", "There is no way we should use haiku.", "Use strong. Actually, avoid strong.",
    "I used to use haiku for this; choose a model.", `Working with haiku ${"during the migration ".repeat(20)}is not allowed.`]) {
    assert.equal(detectOverride(prompt), null, prompt);
  }
  assert.equal(detectOverride("use opus, not haiku"), "opus");
  assert.equal(detectOverride("use opus, don't touch the tests"), "opus");
  assert.equal(detectOverride("use opus and do not change the tests"), "opus");
  assert.equal(detectOverride("use opus because haiku is not good"), "opus");
  assert.equal(detectOverride("Use haiku. Correction: use opus"), "opus");
  assert.equal(detectOverride("use opus. Don't use haiku"), "opus");
  assert.equal(detectOverride("Use haiku. Actually, do not use haiku."), null, "a refusal is not undone by the earlier request");
});

test("quoted text and code are not instructions, but still name a model", () => {
  for (const prompt of ["```\nuse opus\n```\nfix it", 'the button says "use opus"', "`use opus` fails", "it reads \u201cuse opus\u201d",
    "the docs say 'use opus'", "> use opus\n\nexplain this", "~~~\nuse opus\n~~~\nfix it"]) {
    assert.equal(detectOverride(prompt), null, prompt);
    assert.equal(mentionsModel(prompt), true, prompt);
  }
  assert.equal(detectOverride("don`t use haiku; don`t use opus"), null);
  assert.equal(detectOverride('Explain this:\n"use opus\nfor every request"'), null, "a quote over two lines");
  assert.equal(detectOverride("````md\n```\nuse opus\n```\nuse haiku\n````\nexplain"), null, "a fence inside a longer fence");
  assert.equal(detectOverride("Do not\n`under any circumstances`\nuse haiku."), null);
  assert.equal(detectOverride("Do `not` use haiku."), null);
  assert.equal(detectOverride("```js\nconst marker = \"```\";\n// use opus\n```\nexplain"), null, "a fence marker inside the code");
  assert.equal(detectOverride("Explain:\n> the instruction is\nuse opus"), null, "a quoted paragraph that wraps");
  assert.equal(detectOverride('fix "module not found", use opus'), "opus");
  assert.equal(detectOverride("don't touch 'a.js'. use opus"), "opus");
});

test("a validated replacement beats the nearest tier to one the account lacks", () => {
  const jev = { choice: "sonnet", evidence: { enforced: true } };
  const available = ["haiku", "sonnet", "opus"];
  assert.equal(decide({ ...base, prompt: "use fable", available, jev }).tier, "sonnet");
  assert.equal(decide({ ...base, prompt: "use haiku", available, jev }).tier, "haiku");
  assert.equal(decide({ ...base, prompt: "use fable", available, jev: sure("sonnet") }).tier, "opus");
});

test("formatting, contractions and long quotes do not hide or leak an instruction", () => {
  for (const prompt of [
    "Use haiku. Actually, do not use `haiku`.", 'Use haiku. Actually, do not use "haiku".', "The log says 'it's okay to use haiku'; explain it.",
    "Explain this snippet:\n\n    use haiku", "Use fast. Fast is not allowed for this task.", "Use opus, but not now.", "Explain x`use haiku`.",
    "Explain ``a ` use haiku``", "Fix this. [Image: source: /tmp/use haiku.png]",
    "Explain this list:\n- Example:\n\n      use haiku", "Explain:\n\n    - use haiku", "Use fast. Do not switch to fast.", "Use strong. Strong cannot work.",
    "Use opus. Not now.", 'Use fast. Actually, do not use "fast".', "Use fast. Avoid `fast`.", "No:\n- use haiku",
    "Use haiku, but do not use it for this task.", "    use haiku\n\nExplain this snippet.", "Use opus; not now.",
  ]) assert.equal(detectOverride(prompt), null, prompt);
  assert.equal(detectOverride("Use opus.\n\n    use haiku"), "opus");
  assert.equal(detectOverride("> quoted example\n## Actual instructions\nUse opus."), "opus");
  assert.equal(detectOverride("Do not:\n\n   ## Allowed\n- use opus"), "opus");
  assert.equal(detectOverride("Please:\n- first\n\n  - use opus"), "opus", "a nested list is no code");
});

test("a refusal to hand the task off is read with the same doubt", () => {
  for (const prompt of ["Do not delegate this", "Do not hand\nthis off", "No delegation.", "No:\n- delegate this", "No handover to another CLI.", "Do not hand this entire refactoring task off.", "Never:\n- delegate the task", "Delegating this is not allowed",
    "Do not do any of the following.\n- hand it over"]) assert.equal(refusesHandoff(prompt), true, prompt);
  for (const prompt of ["delegate this", "fix the tests", 'the docs say "do not delegate"', undefined]) assert.equal(refusesHandoff(prompt), false, String(prompt));
});

test("reading a prompt takes linear time, whatever it repeats", () => {
  const tick = "`";
  const pieces = ["hand x ", "hand it ", "do not hand x ", "[image ", "<image ", "' ", "'a ", " 'a", '"', "\u201c", "\u2018a ", tick, `${tick}a `, `a${tick}`, "> a\n", "- a\n", "    a\n\n",
    "# a\n", "not ", "not use opus ", "use opus and ", ", not ", ", and ", "no ", "avoid fast ", "a.b.", "e.g. ", "n 't ", "**", "*a", "a_", "use strong ", "use strong for this ", "use long model ", "hand to ", "x ", "\t", "~~~\n", "(a) ", "rather\n", "used\n"];
  const prompts = pieces.map((piece) => (n) => `not a ${piece.repeat(n / piece.length)} use`);
  prompts.push((n) => `not a${" ".repeat(n)}b`, (n) => `a ${tick.repeat(n)}\n${(tick.repeat(n - 1) + "x").repeat(3)}`, (n) => `not ${"a".repeat(n)}`,
    (n) => `use opus ${"to avoid ".repeat(n / 9)}`, (n) => "now ".repeat(n / 4), (n) => `use opus ${"that ".repeat(n / 5)}`);
  for (const prompt of prompts) {
    assertLinear((text) => { detectOverride(text); refusesHandoff(text); mentionsModel(text, ["gemini-4-argon"]); }, prompt);
  }
});

test("an everyday word is a model only where nothing else can follow", () => {
  for (const prompt of ["Implement the workflow with strong password validation.", "use fast sorting", "Build it with long lines", "with balanced trees", "use long-running jobs"])
    assert.equal(detectOverride(prompt), null, prompt);
  for (const [prompt, tier] of [["use strong", "opus"], ["Use fast.", "haiku"], ["use strong for this", "opus"], ["switch to balanced, then fix it", "sonnet"], ["go with strong.", "opus"], ["use fast model", "haiku"]])
    assert.equal(detectOverride(prompt), tier, prompt);
});

test("an everyday word followed by ordinary words asks for no model, and long needs model or tier", () => {
  for (const prompt of ["use long for the counter", "Use long for ids in the schema", "switch to long on this one", "use fast for the cache", "use strong for hashing",
    "Use strong for emphasis, not b.", "use fast on mobile", "use strong to store the hash", "use strong here in the header", "use strong for this heading",
    "For ids, use long.", "use long", "switch to long, then cast it", "use long here", "use long model names", "Handle configs with long model names.",
    "Use strong model names.", "Use balanced model weights.", "Build it with strong model guarantees.", "Run tests on opus-router.mjs.", "Run it on fable-notes.md."])
    assert.equal(detectOverride(prompt), null, prompt);
  for (const [prompt, tier] of [["use strong for this one", "opus"], ["switch to fast on this task", "haiku"], ["use balanced for now", "sonnet"], ["use strong here, please", "opus"],
    ["use fast now", "haiku"], ["use strong instead", "opus"], ["Use strong for this, then run the tests.", "opus"], ["use fast model for the parser", "haiku"],
    ["use long model", "fable"], ["Switch to long tier for this.", "fable"], ["use long model for the parser", "fable"], ["Use long model and migrate the repo.", "fable"],
    ["use strong model and fix the bug", "opus"], ["use fast tier for this", "haiku"], ["go with strong model.", "opus"]])
    assert.equal(detectOverride(prompt), tier, prompt);
  // Taking a request back still counts, whatever follows the word.
  for (const prompt of ["Use fast. Do not switch to fast for the cache.", "Use strong. Actually, avoid strong for the migration.", "Use long model. Actually, avoid long for this."])
    assert.equal(detectOverride(prompt), null, prompt);
});

test("formatting around a model or a handoff word does not hide the instruction", () => {
  for (const prompt of ["Use **opus**.", "Use _opus_.", "Use `strong`. Build it.", "**Use opus**"]) assert.equal(detectOverride(prompt), "opus", prompt);
  for (const prompt of ["Do **not** use opus", "**Do not** use _opus_"]) assert.equal(detectOverride(prompt), null, prompt);
  for (const prompt of ["Do not `delegate` this task.", 'Do not "hand off" this.', "Do **not** delegate", "Do not hand this task to another CLI.", "Never use another CLI."])
    assert.equal(refusesHandoff(prompt), true, prompt);
  assert.equal(mentionsModel("never `strong` or _opus_"), true);
});

test("taking a request back cancels it, also by \"it\" or by the everyday name", () => {
  for (const prompt of ["Use haiku, but avoid it for this task.", "Use haiku. Stop using it.", "Use fast. Actually, avoid the fast model.", "Use haiku. Avoid using it."])
    assert.equal(detectOverride(prompt), null, prompt);
  assert.equal(detectOverride("Use haiku. Avoid breaking the tests."), "haiku");
});

test("file names, plain adjectives and deferred requests choose no model", () => {
  for (const prompt of ["Run tests on haiku.test.ts.", "Use sol.js for the build.", "Use opus, but not until I approve."]) assert.equal(detectOverride(prompt), null, prompt);
  for (const prompt of ["Build it with strong password validation.", "use fast sorting", "Run tests on haiku.test.ts."]) assert.equal(mentionsModel(prompt), false, prompt);
  assert.equal(detectOverride("Use opus."), "opus");
  assert.equal(affirmed("Do not implement anything. Continue, but don't fix it."), " Continue");
});

test("quoted model ids and handoff phrases still count, and longer names of everyday things do not", () => {
  assert.equal(refusesHandoff('Do not "hand this task off". Implement it.'), true);
  assert.equal(refusesHandoff('The docs say "do not delegate this".'), false);
  assert.equal(detectOverride("Use haiku. Actually, do not use `claude-haiku-4-5-20251001`."), null);
  for (const prompt of ["Use fast.js to implement the parser.", "Run tests on strong.test.ts.", "Use `opus.md`."]) assert.equal(detectOverride(prompt), null, prompt);
  assert.equal(mentionsModel("Review it. How long will this take?"), false);
});

test("coordinated adjectives, conditions and directories choose no model", () => {
  for (const prompt of ["Use fast and stable sorting for the list.", "Implement login with strong, unique passwords.", "Use opus, but not unless I approve.", "Run the tests on haiku/src/router.ts."])
    assert.equal(detectOverride(prompt), null, prompt);
});

test("a negation in what the work is for, or how to do it, does not take a plain request back", () => {
  for (const [prompt, tier] of [["Use opus to avoid regressions in the parser", "opus"], ["Use sonnet without changing the tests", "sonnet"],
    ["Please use opus for the parser that does not compile.", "opus"], ["Use opus because haiku is not good enough.", "opus"], ["No, use haiku to not waste money", "haiku"], ["Use opus because I do not want you to use haiku.", "opus"]])
    assert.equal(detectOverride(prompt), tier, prompt);
  for (const prompt of ["Use opus to avoid regressions is not allowed", "Use haiku without tests? Never use haiku.", "Do not use opus to avoid regressions",
    "Use opus is not an option", "Use opus only if I approve.", "Use haiku after I approve.", "Never use sonnet without changing the tests", "I would not use opus because it is slow"])
    assert.equal(detectOverride(prompt), null, prompt);
});

test("a model request with a condition is not a request yet", () => {
  for (const prompt of ["Use Opus if the tests fail.", "Use opus if needed.", "Use opus when the build breaks.", "Use opus unless it is slow.", "Use opus once CI is green.", "If this is hard, use opus."])
    assert.equal(detectOverride(prompt), null, prompt);
  for (const prompt of ["Use opus. Fix the test that fails when the token expires.", "Use opus for the test that fails when run.", "Use opus after all."]) assert.equal(detectOverride(prompt), "opus", prompt);
});

test("a quoted handoff phrase does not let a quoted model request through", () => {
  for (const prompt of ['Explain the message "delegate this and use opus".', "Explain `hand off and use haiku`."]) assert.equal(detectOverride(prompt), null, prompt);
  assert.equal(refusesHandoff('Do not "hand off" this.'), true);
});

test("a refusal that names another CLI, or a request to keep the work here, keeps the task local", () => {
  for (const prompt of ["Do not send this to Codex. Implement the plugin approval workflow.", "Don't pass this to codex.", "Never run this on Antigravity.", "Keep this in Claude.", "Keep the work local.", "Stay here for this task."])
    assert.equal(refusesHandoff(prompt), true, prompt);
  for (const prompt of ["Send this to Codex.", "Implement the Codex adapter.", "Keep the tests green.", "The Claude proxy does not start. Fix it.", "Do not break src/codex-proxy.mjs."]) assert.equal(refusesHandoff(prompt), false, prompt);
});
