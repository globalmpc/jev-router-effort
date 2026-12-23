import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createTaskRuntime, RoutingHoldError } from '../src/task-runtime.mjs';
import { taskProfile, selectEvidence, supportedRule } from '../src/evidence-policy.mjs';
import { decide } from '../src/policy.mjs';
import { executionWorkspace } from '../src/execution-workspace.mjs';
import { routingContext } from '../src/router.mjs';
import { startProxy, conversationKey } from '../src/proxy.mjs';
import { startAgyProxy, agyConversationKey } from '../src/agy-proxy.mjs';
import { startCodexProxy, codexConversationKey } from '../src/codex-proxy.mjs';
import { startGlmProxy } from '../src/glm-proxy.mjs';
// Korean keywords are written as \u escapes so the source stays English-only.

const original = '\uAE30\uC874 \uC571\uC5D0 Exporter \uD50C\uB7EC\uADF8\uC778\uC744 \uCD94\uAC00\uD574. \uC2B9\uC778\uACFC \uAC70\uC808 \uD6C4 \uC790\uB3D9 \uBC1C\uD589\uD558\uACE0 \uCE98\uB9B0\uB354\uC5D0 \uC2A4\uCF00\uC904\uC744 \uBCF4\uC5EC\uC918. \uC2AC\uB799 \uBC18\uC751\uC740 \uB9E4\uC77C \uBD84\uC11D\uD558\uACE0 3\uC77C \uB4A4 \uBA48\uCDB0.';
const models = [{ id: 'cheap', tier: 'haiku', efforts: ['low'] }, { id: 'strong-v1', tier: 'opus', efforts: ['high'] }];
const answer = { choice: 'cheap', confidence: 0.8, effort: 'low' };
const now = Date.now();
const rule = { id: 'r1', taskType: 'cross-module-change', cli: 'claude', model: 'strong-v1', effort: 'high', outcome: 'prefer',
  sampleSize: 5, successes: 5, failures: 0, unknown: 0, evidenceIds: ['a', 'b', 'c', 'd', 'e'], status: 'validated' };
const policy = { schemaVersion: 1, version: 'test', generatedAt: new Date(now).toISOString(), rules: [rule] };
function fixture(t, options = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'jev-task-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const policyPath = join(cwd, 'policy.json');
  writeFileSync(policyPath, JSON.stringify(options.policy ?? { ...policy, rules: [] }));
  const config = { enabled: true, schemaVersion: 1, stateDir: join(cwd, 'state'), policyPath,
    externalCatalog: { codex: { models: { 'strong-v1': { efforts: ['high'], evidence: ['test-catalog'], checkedAt: new Date(now).toISOString() } } } }, ...options.config };
  return { cwd, config, runtime: createTaskRuntime({ cli: 'claude', cwd, route: async () => answer, ...options, config }) };
}

test('Exporter is a coupled mutating task; long factual prose alone is not', () => {
  assert.equal(taskProfile(original).taskType, 'cross-module-change');
  assert.equal(taskProfile(original).complex, true);
  assert.equal(taskProfile('Summarize this article. '.repeat(100)).complex, false);
  assert.equal(taskProfile('Rename one file').complex, false);
});

test('checkpoint workspace follows Codex -C/--cd and refuses ambiguous roots', () => {
  for (const args of [['-C', '../target'], ['--cd=../target'], ['-C../target']]) {
    assert.equal(executionWorkspace('codex', args, '/work/source').cwd, '/work/target');
  }
  assert.ok(executionWorkspace('claude', ['--add-dir', '/elsewhere'], '/work').workspaceError);
  assert.ok(executionWorkspace('codex', ['--worktree'], '/work').workspaceError);
  assert.ok(executionWorkspace('antigravity', ['--project', 'another'], '/work').workspaceError);
  assert.equal(executionWorkspace('claude', ['--add-dir', '/work/src'], '/work').workspaceError, null);
});

test('JEV receives bounded task context, not the full private failure corpus', () => {
  const sent = routingContext({ objective: 'o'.repeat(6000), recentRequests: Array(4).fill('r'.repeat(6000)),
    failures: Array(8).fill({ text: 'f'.repeat(6000), source: 'user' }), taskType: 'analysis' });
  assert.equal(sent.objective.length, 3000);
  assert.equal(sent.recentRequests.length, 2);
  assert.equal(sent.failures.length, 2);
  assert.ok(JSON.stringify(sent).length < 6500);
});

test('stale external availability keeps fallback without launching or fencing', async t => {
  let launches = 0;
  const { runtime } = fixture(t, { policy: { ...policy, rules: [{ ...rule, cli: 'codex' }] },
    config: { handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }], externalCatalog: {} },
    handoff: () => { launches++; } });
  assert.equal((await runtime.route({ prompt: original, taskKey: 'a', models })).choice, 'cheap');
  assert.doesNotThrow(() => runtime.assertLocal('a'));
  assert.equal(launches, 0);
});

test('a prelaunch rejection holds this turn without a permanent writer fence', async t => {
  const { runtime } = fixture(t, { policy: { ...policy, rules: [{ ...rule, cli: 'codex' }] },
    config: { handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
    checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
    handoff: async () => { throw Object.assign(new Error('not installed'), { code: 'executor_unavailable' }); } });
  await assert.rejects(runtime.route({ prompt: original, taskKey: 'a', models }), /before launch/);
  assert.doesNotThrow(() => runtime.assertLocal('a'));
});

test('empty evidence preserves the original recommendation; disabled runtime is transparent', async t => {
  const { runtime } = fixture(t);
  const result = await runtime.route({ prompt: original, taskKey: 'a', models });
  assert.equal(result.choice, answer.choice);
  assert.equal(result.evidence, undefined);
  const disabled = route => createTaskRuntime({ route, config: { enabled: false } }).route();
  assert.deepEqual(await disabled(() => answer), { ...answer, effortConfidence: null });
  // A malformed confidence is cleared before any proxy sees it.
  assert.deepEqual(await disabled(() => ({ ...answer, confidence: '0.95', effortConfidence: NaN })), { ...answer, confidence: null, effortConfidence: null });
});

test('minimum support, duplicate evidence, expiry and unsupported effort cause abstention', () => {
  for (const r of [
    { ...rule, sampleSize: 1, successes: 1 }, { ...rule, evidenceIds: ['a', 'a', 'a', 'a', 'a'] },
    { ...rule, status: 'candidate' }, { ...rule, sampleSize: 9 },
    { ...rule, generatedAt: '2020-01-01T00:00:00Z' },
    { ...rule, evidenceAt: '2020-01-01T00:00:00Z', generatedAt: new Date(now).toISOString() },
  ]) assert.equal(supportedRule(r, policy, now), false);
  assert.equal(selectEvidence({ policy, taskType: rule.taskType, cli: 'claude', models, efforts: ['high'], now }).kind, 'local');
  assert.equal(selectEvidence({ policy, taskType: rule.taskType, cli: 'claude', models: [{ id: 'strong-v1', efforts: ['low'] }], now }).kind, 'fallback');
  assert.equal(selectEvidence({ policy, taskType: rule.taskType, cli: 'claude', models, manualEffort: 'low', now }).kind, 'fallback');
});

test('continuation and restart keep original objective and deduplicate reported failures', async t => {
  let observed;
  const { runtime, config, cwd } = fixture(t, { route: async input => { observed = input; return answer; } });
  await runtime.route({ prompt: original, taskKey: 'a', models });
  const restarted = createTaskRuntime({ cli: 'claude', cwd, config, route: async input => { observed = input; return answer; } });
  await restarted.route({ prompt: '\uC9C4\uD589\uD574', taskKey: 'a', models });
  assert.equal(observed.taskContext.objective, original);
  assert.equal(observed.taskContext.complex, true);
  await restarted.route({ prompt: '\uBA54\uB274\uAC00 \uAE68\uC84C\uC5B4. \uBCF5\uAD6C\uD574', taskKey: 'a', models });
  await restarted.route({ prompt: '\uBA54\uB274\uAC00 \uAE68\uC84C\uC5B4. \uBCF5\uAD6C\uD574', taskKey: 'a', models });
  assert.equal(observed.taskContext.failures.length, 1);
  assert.equal(readFileSync(join(config.stateDir, 'feedback.jsonl'), 'utf8').trim().split('\n').length, 1);
});

test('checkpoints precede selected task execution, and failure is never fail-open', async t => {
  const events = [];
  const { runtime } = fixture(t, { config: { checkpoint: true }, checkpoint: async () => {
    events.push('checkpoint'); return { ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' };
  } });
  const result = await runtime.route({ prompt: original, models });
  events.push('ready-to-execute');
  assert.deepEqual(events, ['checkpoint', 'ready-to-execute']);
  assert.equal(result.checkpoint.commit, 'abc');
  const { runtime: broken } = fixture(t, { config: { checkpoint: true }, checkpoint: async () => { throw new Error('locked'); } });
  await assert.rejects(broken.route({ prompt: original, models }), err => err.routingHold && /locked/.test(err.message));
});

test('validated local evidence beats generic choice without falsifying confidence', async t => {
  const { runtime } = fixture(t, { policy });
  const result = await runtime.route({ prompt: original, models, efforts: ['low', 'high'] });
  assert.equal(result.choice, rule.model);
  assert.equal(result.effort, 'high');
  assert.equal(result.confidence, null);
  assert.equal(result.evidence.originalConfidence, 0.8);
  assert.equal(result.evidence.ruleId, rule.id);
  assert.equal(decide({ prompt: original, current: 'haiku', available: ['haiku', 'opus'], jev: { ...result, choice: 'opus' } }).reason, 'evidence');
});

test('external handoff persists local hold across retries, continuations and restarts', async t => {
  let calls = 0;
  const externalRule = { ...rule, cli: 'codex' };
  const { runtime, config, cwd } = fixture(t, { policy: { ...policy, rules: [externalRule] },
    config: { checkpoint: true, handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
    checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
    handoff: async () => { calls++; return { delivery: { accepted: true, turnStarted: true }, state: 'turn_started' }; } });
  await assert.rejects(runtime.route({ prompt: original, taskKey: 'a', models }), /Delegated/);
  await assert.rejects(runtime.route({ prompt: original, taskKey: 'a', models }), /handed off/);
  assert.throws(() => runtime.assertLocal('a'), /handed off/);
  const restarted = createTaskRuntime({ cli: 'claude', route: () => answer, cwd, config });
  assert.throws(() => restarted.assertLocal('a'), /handed off/);
  assert.equal(calls, 1);
  assert.equal(readdirSync(join(config.stateDir, 'tasks')).length, 1);
});

test('a prompt that mentions a model, negated or not, never hands off; one without a mention still does', async t => {
  let launches = 0;
  const { runtime } = fixture(t, { policy: { ...policy, rules: [{ ...rule, cli: 'codex' }] },
    config: { checkpoint: true, handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
    checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
    handoff: async () => { launches++; return { delivery: { accepted: true, turnStarted: true }, state: 'turn_started' }; } });
  const instructions = ['Do not delegate, use opus. ', 'Do not delegate \u2014 use Opus. ', "Don't forget to use Opus. ",
    'Instead of delegating use Opus. ', 'Do not, under any circumstances, use Haiku. ', 'Do not use haiku. '];
  for (const [i, instruction] of instructions.entries()) {
    const result = await runtime.route({ prompt: instruction + original, taskKey: `m${i}`, models });
    assert.equal(result.handoff, undefined, instruction);
  }
  assert.equal(launches, 0);
  await assert.rejects(runtime.route({ prompt: original, taskKey: 'plain', models }), /Delegated/);
  assert.equal(launches, 1);
});

test('a model named only in an image description or annotation neither overrides nor keeps the turn local', async t => {
  let launches = 0;
  const { runtime } = fixture(t, { policy: { ...policy, rules: [{ ...rule, cli: 'codex' }] },
    config: { checkpoint: true, handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
    checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
    handoff: async () => { launches++; return { delivery: { accepted: true, turnStarted: true }, state: 'turn_started' }; } });
  const described = `${original}\n[image 1: a slide that reads "use opus for this"]\n[image attached: opus-chart.png, not described]`;
  await assert.rejects(runtime.route({ prompt: described, userPrompt: original, taskKey: 'img', models }), /Delegated/);
  assert.equal(launches, 1);
  const named = await runtime.route({ prompt: described, userPrompt: 'use haiku. ' + original, taskKey: 'typed', models });
  assert.equal(named.handoff, undefined);
  assert.equal(launches, 1);
});

/** What a proxy does with an answer it follows: route, then check the model before sending. */
const routeAndCheck = async (runtime, input) => {
  const routed = await runtime.route(input);
  runtime.assertModel({ taskKey: input.taskKey ?? 'default', model: routed.choice, effort: routed.effort });
  return routed;
};

const handingOff = t => {
  const state = { launches: 0 };
  return Object.assign(state, fixture(t, { policy: { ...policy, rules: [{ ...rule, cli: 'codex' }] },
    config: { checkpoint: true, handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
    checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
    handoff: async () => { state.launches++; return { delivery: { accepted: true, turnStarted: true }, state: 'turn_started' }; } }));
};

test('continuing after a read-only review is not handed off with the authority to change things', async t => {
  const state = handingOff(t);
  const send = prompt => state.runtime.route({ prompt, taskKey: 'a', models });
  await send(`Use opus. ${original}`);
  await send('Use opus. Review the implementation. Do not edit files.');
  await send('Continue.');
  assert.equal(state.launches, 0);
  await assert.rejects(send('Now implement the changes.'), /Delegated/);
});

test('a new task started while the user picked the model clears what the previous task asked for', async t => {
  const state = handingOff(t);
  const first = 'Do not delegate. Tell me a story.';
  await state.runtime.route({ prompt: first, taskHistory: [first], taskKey: 'a', models });
  // "new task" ran on a model the user picked, so only the history shows it.
  const history = [first, `new task: ${original}`, 'Continue.'];
  await assert.rejects(state.runtime.route({ prompt: 'Continue.', taskHistory: history, taskKey: 'a', models }), /Delegated/);
  assert.equal(state.launches, 1);
});

test('the task and its review stage are read from the history when the runtime missed the turns', async t => {
  const review = 'Review the implementation. Do not edit files.';
  for (const [name, before, prompt, history] of [
    ['first routed turn', [], 'Continue.', [original, 'new task: Tell me a story.', 'Continue.']],
    ['first routed turn, review', [], 'Continue.', [original, `new task: ${review}`, 'Continue.']],
    ['review on a picked model', [`Use opus. ${original}`], 'Continue.', [`Use opus. ${original}`, review, 'Continue.']],
    ['refusing to implement', [`Use opus. ${original}`, `Use opus. ${review}`], 'Do not implement anything. Continue.', undefined],
  ]) {
    const state = handingOff(t);
    for (const text of before) await state.runtime.route({ prompt: text, taskKey: 'a', models });
    await state.runtime.route({ prompt, taskHistory: history, taskKey: 'a', models });
    assert.equal(state.launches, 0, name);
  }
});

test('turns on a model the user picked still count as part of the task', async t => {
  for (const before of [[], ['Explain the repository.']]) {
    let checkpoints = 0;
    const { runtime } = fixture(t, { config: { checkpoint: true }, checkpoint: async () => { checkpoints++; return { ok: true, commit: 'abc', ref: 'r' }; } });
    const history = ['Explain the repository.', 'Implement a plugin approval workflow.', 'Continue.'];
    for (const prompt of before) await runtime.route({ prompt, taskHistory: [prompt], taskKey: 'a', models });
    assert.equal(checkpoints, 0);
    const { taskContext } = await runtime.route({ prompt: 'Continue.', taskHistory: history, taskKey: 'a', models });
    assert.equal(checkpoints, 1);
    assert.deepEqual(taskContext.recentRequests.slice(-2), history.slice(1));
  }
});

test('each failed attempt is reported once, however alike the reports read', async t => {
  const { runtime, config } = fixture(t, {});
  const send = history => runtime.route({ prompt: history.at(-1), taskHistory: history, taskKey: 'a', models });
  await send([original]);
  await send([original, 'That failed.']);
  await send([original, 'That failed.']);
  await send([original, 'That failed.', 'That failed.']);
  assert.equal(readFileSync(join(config.stateDir, 'feedback.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('a report about a build does not end a read-only review', async t => {
  const state = handingOff(t);
  const send = prompt => state.runtime.route({ prompt, taskKey: 'a', models });
  await send(`Use opus. ${original}`);
  await send('Use opus. Review the implementation. Do not edit files.');
  await send('The build failed.');
  await send('Build failed again, look at the change.');
  await send('Explain how to fix the bug.');
  await send('Continue reviewing and change nothing.');
  assert.equal(state.launches, 0);
  await assert.rejects(send('Implement the fixes and explain what changed.'), /Delegated/);
});

test('a review that forbids any kind of change is read-only', async () => {
  const { isEvaluationRequest } = await import('../src/evidence-policy.mjs');
  for (const text of ['Never edit files.', 'Do not commit.', 'Do not delete anything.', 'Do not\nedit any files.', 'Do not edit, commit, or push.', 'Change nothing.', "Don\u2019t edit, commit or push."]) assert.equal(isEvaluationRequest(`Review the implementation. ${text}`), true, text);
  for (const text of ['Do not edit files or commit.', "Don't change the code or push anything.", 'Do not edit files\nor commit.', 'Never modify the tests, delete files and push.']) assert.equal(isEvaluationRequest(`Review the implementation. ${text}`), true, text);
  for (const text of ['Then fix it.', 'Do not commit, but fix it.', 'Do not edit the tests; fix the parser.', 'Do not commit.\n- fix the parser']) assert.equal(isEvaluationRequest(`Review the implementation. ${text}`), false, text);
});

test('a question about finished work asks for no change', async () => {
  const { requestsChange } = await import('../src/evidence-policy.mjs');
  for (const text of ['Did you fix the bug?', 'Did you test and fix it?', 'So did you just update the docs?', 'Has it been deployed, and did you push?']) assert.equal(requestsChange(text), false, text);
  for (const text of ['Can you fix the bug?', 'Could you add a test?', 'Please fix it.', 'Now fix the bug.', 'I did the review. Now fix it.']) assert.equal(requestsChange(text), true, text);
});

test('a question about finished work, or a refusal with an object, does not end a read-only review', async t => {
  const state = handingOff(t);
  const send = prompt => state.runtime.route({ prompt, taskKey: 'a', models });
  await send(`Use opus. ${original}`);
  await send('Use opus. Review the implementation. Do not edit files or commit.');
  await send('Did you fix the bug?');
  await send('Continue.');
  assert.equal(state.launches, 0);
  await assert.rejects(send('Can you implement the fixes?'), /Delegated/);
});

test('a refusal that names the other CLI keeps the task local', async t => {
  const state = handingOff(t);
  await state.runtime.route({ prompt: `Do not send this to Codex. ${original}`, taskKey: 'a', models });
  assert.equal(state.launches, 0);
});

test('Codex holds validated evidence whose effort left the catalog, also when the user picked that effort', async t => {
  const model = 'gpt-5.6-sol';
  const prefer = { ...rule, cli: 'codex', model, effort: 'high' };
  const { cwd, config } = fixture(t, { policy: { ...policy, rules: [prefer] } });
  let levels = ['low', 'high'];
  const sent = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (!req.url.includes('/models')) sent.push(req.url);
    res.end(req.url.includes('/models') ? JSON.stringify({ models: [{ slug: model, visibility: 'list', supported_in_api: true,
      default_reasoning_level: 'high', supported_reasoning_levels: levels.map(effort => ({ effort })) }] }) : '{}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;
  let port;
  const refresh = async () => (await fetch(`http://127.0.0.1:${port}/models?client_version=1`)).text();
  const proxy = await startCodexProxy({ cwd, runtimeConfig: config, chatgptBaseURL: base, apiBaseURL: base, route: async () => {
    levels = ['low'];
    await refresh();
    return { choice: model, confidence: 0.9 };
  } });
  t.after(proxy.close);
  port = proxy.port;
  await refresh();
  const res = await fetch(`http://127.0.0.1:${port}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'jev-router', reasoning: { effort: 'high' }, input: [{ type: 'additional_tools', tools: [{}] }, { role: 'user', content: original }] }) });
  assert.match(await res.text(), /no longer offers gpt-5.6-sol at high effort/);
  assert.equal(res.status, 409);
  assert.equal(sent.length, 0);
});

test('an identical new task is a new task, and sending one again is a retry', async t => {
  const state = handingOff(t);
  const again = `new task: Use opus. ${original}`;
  const refusal = 'Do not delegate this task.';
  await state.runtime.route({ prompt: again, taskHistory: [again], taskKey: 'a', models });
  const id = state.runtime.taskIdFor('a');
  await state.runtime.route({ prompt: again, taskHistory: [again], taskKey: 'a', models });
  assert.equal(state.runtime.taskIdFor('a'), id, 'the same turn, retried');
  await state.runtime.route({ prompt: refusal, taskHistory: [again, refusal], taskKey: 'a', models });
  assert.equal(state.runtime.taskIdFor('a'), id);
  await assert.rejects(state.runtime.route({ prompt: 'Continue.', taskHistory: [again, refusal, again, 'Continue.'], taskKey: 'a', models }), /Delegated/);
});

test('a new task seen once is not started again from the history', async t => {
  const { runtime, config } = fixture(t, {});
  const prompt = `new task: ${original}`;
  await runtime.route({ prompt, taskHistory: [prompt], taskKey: 'a', models });
  const id = runtime.taskIdFor('a');
  await runtime.route({ prompt: 'Continue.', taskHistory: [prompt, 'Continue.'], taskKey: 'a', models });
  assert.equal(runtime.taskIdFor('a'), id);
  const file = join(config.stateDir, 'tasks', readdirSync(join(config.stateDir, 'tasks'))[0]);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).followups.length, 2);
});

test('an image file name does not make a question a change that needs a checkpoint', async t => {
  let checkpoints = 0;
  const { runtime } = fixture(t, { config: { checkpoint: true }, checkpoint: async () => { checkpoints++; return { ok: true, commit: 'abc', ref: 'r' }; } });
  for (const [i, image] of ['[Image: source: /tmp/fix-broken-plugin-workflow.png]', '<image path="/tmp/fix-broken-plugin-workflow.png">',
    '[image attached: fix-broken-plugin-workflow.png, not described]'].entries()) {
    await runtime.route({ prompt: `Explain this. ${image}`, taskKey: `q${i}`, models });
  }
  assert.equal(checkpoints, 0);
  await runtime.route({ prompt: 'Explain this.\n\n[image 1: fix the broken plugin approval workflow]', userPrompt: 'Explain this.', taskKey: 'd', models });
  assert.equal(checkpoints, 1, 'what the image shows is part of the work');
});

test('a model mention keeps an avoided pick local and says why it is held; a file extension is no mention', async t => {
  const prefer = { ...rule, cli: 'codex' };
  const avoid = { ...rule, id: 'r2', model: 'cheap', effort: null, outcome: 'avoid', successes: 0, failures: 5 };
  let launches = 0;
  const { runtime } = fixture(t, { policy: { ...policy, rules: [prefer, avoid] },
    config: { checkpoint: true, handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
    checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
    handoff: async () => { launches++; return { delivery: { accepted: true, turnStarted: true }, state: 'turn_started' }; } });
  await assert.rejects(routeAndCheck(runtime, { prompt: original + ' Avoid Opus for this task.', taskKey: 'named', models }),
    /stayed local because the prompt names a model/);
  assert.equal(launches, 0);
  await assert.rejects(runtime.route({ prompt: original + ' Fix the bug in contracts/Vault.sol too.', taskKey: 'sol', models }), /Delegated/);
  assert.equal(launches, 1);
});

test('a turn that names a catalog model stays local on every CLI and still follows local evidence', async t => {
  for (const [cli, id] of [['antigravity', 'gemini-4-argon-medium'], ['glm', 'glm-5.3'], ['claude', 'o9-mini']]) {
    let launches = 0;
    const { runtime } = fixture(t, { cli, policy: { ...policy, rules: [{ ...rule, cli: 'codex' }] },
      config: { checkpoint: true, handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
      checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
      handoff: async () => { launches++; return { delivery: { accepted: true, turnStarted: true }, state: 'turn_started' }; } });
    const local = [...models, { id, tier: 'sonnet', efforts: ['low'] }];
    for (const [i, text] of [`Use ${id}. `, `Avoid ${id} for this task. `].entries()) {
      assert.equal((await runtime.route({ prompt: text + original, taskKey: `${cli}${i}`, models: local })).handoff, undefined);
    }
    assert.equal(launches, 0, cli);
    await assert.rejects(runtime.route({ prompt: original, taskKey: `${cli}-plain`, models: local }), /Delegated/);
  }
});

test('a model mention that blocks an external preference keeps the validated local choice', async t => {
  const evaluate = 'Review the implementation in src/auth.mjs. Do not edit files.';
  const taskType = taskProfile(evaluate).taskType;
  assert.equal(taskType, 'evaluation');
  const { runtime } = fixture(t, { policy: { ...policy, rules: [{ ...rule, taskType }] },
    config: { handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }],
      routingPreferences: [{ id: 'p1', sourceCli: 'claude', taskType, reason: 'reviews go to codex',
        provenance: { kind: 'user-preference', source: 'test' }, target: { cli: 'codex', model: 'strong-v1', effort: 'high' } }] },
    checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
    handoff: async () => ({ delivery: { accepted: true, turnStarted: true }, state: 'turn_started' }) });
  await assert.rejects(runtime.route({ prompt: evaluate, taskKey: 'plain', models }), /Delegated/);
  const result = await runtime.route({ prompt: `${evaluate} Avoid Haiku.`, taskKey: 'named', models });
  assert.equal(result.choice, 'strong-v1');
  assert.equal(result.evidence.ruleId, 'r1');
});

test('text in an image description is no failure report and no evaluation request', async t => {
  let sent;
  const { runtime, config } = fixture(t, { route: async (input) => { sent = input.prompt; return answer; } });
  const typed = 'Add the login form shown here.';
  const described = `${typed}\n[image 1: a page that reads "Review the code and grade it. It is still broken."]`;
  const result = await runtime.route({ prompt: described, userPrompt: typed, models });
  assert.notEqual(result.taskContext.taskType, 'evaluation');
  assert.equal(sent, described, 'Jev still sees the description');
  assert.equal(readdirSync(config.stateDir).includes('feedback.jsonl'), false);
  const asked = await runtime.route({ prompt: 'Explain this.\n[image 1: Review the implementation.]', userPrompt: 'Explain this.', taskKey: 'b', models });
  assert.notEqual(asked.taskContext.taskType, 'evaluation');
});

test('work described only in an image still gets its checkpoint', async t => {
  let checkpoints = 0;
  const { runtime } = fixture(t, { config: { checkpoint: true }, checkpoint: async () => { checkpoints++; return { ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }; } });
  await runtime.route({ prompt: `Do what is shown here.\n[image 1: ${original}]`, userPrompt: 'Do what is shown here.', models });
  assert.equal(checkpoints, 1);
  await runtime.route({ prompt: 'Continue.', models });
  assert.equal(checkpoints, 2, 'the next turn still knows the work');
});

test('a task the user asked not to hand off stays local until a new task', async t => {
  let launches = 0;
  const avoid = { ...rule, id: 'r2', model: 'cheap', effort: null, outcome: 'avoid', successes: 0, failures: 5 };
  const options = rules => ({ policy: { ...policy, rules },
    config: { handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
    checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
    handoff: async () => { launches++; return { delivery: { accepted: true, turnStarted: true }, state: 'turn_started' }; } });
  const { runtime } = fixture(t, options([{ ...rule, cli: 'codex' }]));
  await runtime.route({ prompt: `Do not delegate this. ${original}`, models });
  await runtime.route({ prompt: 'Continue.', models });
  assert.equal(launches, 0);
  await assert.rejects(runtime.route({ prompt: `new task: ${original}`, models }), /Delegated/);
  const { runtime: held } = fixture(t, options([{ ...rule, cli: 'codex' }, avoid]));
  await assert.rejects(routeAndCheck(held, { prompt: `Do not delegate this. ${original}`, models }), /because you asked not to hand it off/);
});

test('a second image with the same words is new work, and its file name is not an instruction', async t => {
  let checkpoints = 0;
  const { runtime, config } = fixture(t, { config: { checkpoint: true }, checkpoint: async () => { checkpoints++; return { ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }; } });
  const userPrompt = 'This is broken. [Image: source: /tmp/review.png]';
  const taskHistory = [userPrompt];
  const first = await runtime.route({ prompt: `${userPrompt}\n[image 1: a blue circle]`, userPrompt, taskHistory, models });
  assert.notEqual(first.taskContext.taskType, 'evaluation');
  assert.equal(checkpoints, 0);
  await runtime.route({ prompt: `${userPrompt}\n[image 1: ${original}]`, userPrompt, models });
  assert.equal(checkpoints, 1);
  assert.equal(readFileSync(join(config.stateDir, 'feedback.jsonl'), 'utf8').trim().split('\n').length, 1, 'one failure report');
  await runtime.route({ prompt: 'Try something else.', models });
  await runtime.route({ prompt: userPrompt, models });
  assert.equal(readFileSync(join(config.stateDir, 'feedback.jsonl'), 'utf8').trim().split('\n').length, 2, 'failed again after another try');
});

test('a handoff refused earlier in the conversation holds when routing starts later', async t => {
  let launches = 0;
  const { runtime } = fixture(t, { policy: { ...policy, rules: [{ ...rule, cli: 'codex' }] },
    config: { handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
    checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
    handoff: async () => { launches++; return { delivery: { accepted: true, turnStarted: true }, state: 'turn_started' }; } });
  await runtime.route({ prompt: 'Continue.', taskHistory: [`Do not delegate this. ${original}`, 'Continue.'], models });
  await runtime.route({ prompt: 'Continue.', taskKey: 'c', taskHistory: [`new task: Do not delegate this. ${original}`, 'Continue.'], models });
  // Said while the user had picked a model by hand, so the runtime sees it only in the history.
  await runtime.route({ prompt: `Use opus. ${original}`, taskKey: 'd', models });
  await runtime.route({ prompt: 'Continue.', taskKey: 'd', taskHistory: [`Use opus. ${original}`, 'Do not delegate this.', 'Continue.'], models });
  assert.equal(launches, 0);
  await assert.rejects(runtime.route({ prompt: 'Continue.', taskKey: 'b', models,
    taskHistory: [`Do not delegate this. ${original}`, `new task: ${original}`, 'Continue.'] }), /Delegated/);
});

test('an override for a tier that is missing does not exempt what runs instead', async t => {
  const avoid = { ...rule, model: 'cheap', effort: null, outcome: 'avoid', successes: 0, failures: 5 };
  const { runtime } = fixture(t, { policy: { ...policy, rules: [avoid, { ...avoid, id: 'r3', model: 'cheap-v2' }] } });
  await runtime.route({ prompt: `use haiku. ${original}`, taskKey: 'named', models });
  assert.doesNotThrow(() => runtime.assertModel({ taskKey: 'named', model: 'cheap' }));
  assert.throws(() => runtime.assertModel({ taskKey: 'named', model: 'cheap-v2' }), /excluded by validated task evidence/);
  await assert.rejects(routeAndCheck(runtime, { prompt: `use sonnet. ${original}`, taskKey: 'missing', models }), /excluded by validated task evidence/);
  assert.throws(() => runtime.assertModel({ taskKey: 'missing', model: 'cheap' }), /excluded by validated task evidence/);
});

test('explicit model override is preserved', async t => {
  const { runtime } = fixture(t, { policy });
  const result = await runtime.route({ prompt: 'use haiku. ' + original, models, efforts: ['high'] });
  assert.equal(result.evidence, undefined);
  assert.equal(decide({ prompt: 'use haiku', current: 'opus', available: ['haiku', 'opus'], jev: { choice: 'opus', evidence: { enforced: true } } }).tier, 'haiku');
});

test('accepted input is held but never reported as an observed executor start', async t => {
  const { runtime, config } = fixture(t, { policy: { ...policy, rules: [{ ...rule, cli: 'codex' }] },
    config: { handoff: true, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
    checkpoint: async () => ({ ok: true, commit: 'abc', ref: 'refs/jev/checkpoints/test' }),
    handoff: async () => ({ delivery: { accepted: true, turnStarted: false }, state: 'accepted_unverified' }) });
  await assert.rejects(runtime.route({ prompt: original, taskKey: 'a', models }), /start unverified/);
  const task = JSON.parse(readFileSync(join(config.stateDir, 'tasks', readdirSync(join(config.stateDir, 'tasks'))[0]), 'utf8'));
  assert.equal(task.handoff.state, 'accepted_unverified');
  assert.throws(() => runtime.assertLocal('a'), /handed off/);
});

test('unknown effort and conflicting external evidence cannot authorize a handoff', () => {
  const noEffort = { ...rule, effort: null };
  assert.equal(selectEvidence({ policy: { ...policy, rules: [noEffort] }, taskType: rule.taskType, cli: 'claude', models, now }).kind, 'fallback');
  const prefer = { ...rule, cli: 'codex' };
  const avoid = { ...prefer, id: 'avoid', outcome: 'avoid', successes: 1, failures: 4 };
  assert.equal(selectEvidence({ policy: { ...policy, rules: [prefer, avoid] }, taskType: rule.taskType, cli: 'claude', models,
    externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }], now }).kind, 'fallback');
});

test('a second runtime cannot race the same task while the first is classifying', async t => {
  let finish;
  const ready = new Promise(resolve => { finish = resolve; });
  const { runtime, cwd, config } = fixture(t, { route: () => ready });
  const first = runtime.route({ prompt: original, taskKey: 'same', models });
  await new Promise(resolve => setImmediate(resolve));
  const second = createTaskRuntime({ cli: 'claude', cwd, config, route: async () => answer });
  await assert.rejects(second.route({ prompt: original, taskKey: 'same', models }), /holds/);
  finish(answer);
  await first;
  await second.route({ prompt: 'continue', taskKey: 'same', models });
});

test('final-model validation catches generic policy retaining a disallowed model', async t => {
  const avoid = { ...rule, outcome: 'avoid', successes: 1, failures: 4 };
  const { runtime } = fixture(t, { policy: { ...policy, rules: [avoid] } });
  await runtime.route({ prompt: original, taskKey: 'a', models });
  assert.throws(() => runtime.assertModel({ taskKey: 'a', model: 'strong-v1', effort: 'high' }), /excluded by validated task evidence/);
  assert.doesNotThrow(() => runtime.assertModel({ taskKey: 'a', model: 'cheap', effort: 'low' }));
});

test('local evidence remains usable when JEV itself is unavailable', async t => {
  const { runtime } = fixture(t, { policy, route: async () => null });
  const result = await runtime.route({ prompt: original, models, efforts: ['high'] });
  assert.equal(result.choice, 'strong-v1');
  assert.equal(result.confidence, null);
});

test('runtime creates a real checkpoint with an unchanged branch and user index', async t => {
  const { runtime, cwd } = fixture(t, { config: { checkpoint: true } });
  const git = args => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  git(['config', 'user.name', 'runtime test']);
  git(['config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(cwd, '.gitignore'), 'state/\n');
  writeFileSync(join(cwd, 'work.txt'), 'base');
  git(['add', '.']); git(['commit', '-qm', 'base']);
  const head = git(['rev-parse', 'HEAD']);
  writeFileSync(join(cwd, 'work.txt'), 'staged'); git(['add', 'work.txt']);
  const index = readFileSync(join(cwd, '.git/index'));
  writeFileSync(join(cwd, 'work.txt'), 'working');
  writeFileSync(join(cwd, 'untracked.txt'), 'untracked');
  const result = await runtime.route({ prompt: original, taskKey: 'real', models });
  assert.equal(git(['rev-parse', 'HEAD']), head);
  assert.deepEqual(readFileSync(join(cwd, '.git/index')), index);
  assert.equal(git(['show', `${result.checkpoint.commit}:work.txt`]), 'working');
  assert.equal(git(['show', `${result.checkpoint.indexCommit}:work.txt`]), 'staged');
  assert.equal(git(['show', `${result.checkpoint.commit}:untracked.txt`]), 'untracked');
});

// Exercise adapter catch boundaries with a real HTTP upstream: a hold must send zero generation requests.
for (const cli of ['claude', 'codex', 'antigravity', 'glm']) test(`${cli} adapter never forwards a held request`, async t => {
  let generation = 0;
  const catalog = cli === 'codex' ? { models: [{ slug: 'gpt-6-sol', supported_in_api: true, supported_reasoning_levels: [{ effort: 'high' }] }] }
    : { models: { 'gemini-4-argon-medium': { displayName: 'Gemini 4 Argon' } }, defaultAgentModelId: 'gemini-4-argon-medium' };
  const upstream = http.createServer((req, res) => {
    req.resume(); req.on('end', () => {
      if (/models|fetchAvailableModels/.test(req.url)) return res.end(JSON.stringify(catalog));
      generation++; res.end('{}');
    });
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const options = { upstream: base, upstreamURL: base, chatgptBaseURL: base, apiBaseURL: base,
    runtimeConfig: { enabled: false }, route: async () => { throw new RoutingHoldError('checkpoint denied'); } };
  const factory = { claude: startProxy, codex: startCodexProxy, antigravity: startAgyProxy, glm: startGlmProxy }[cli];
  const proxy = await factory(options); t.after(proxy.close);
  const proxyBase = `http://127.0.0.1:${proxy.port}`;
  if (cli === 'antigravity') await fetch(proxyBase + '/v1internal:fetchAvailableModels', { method: 'POST', body: '{}' });
  const bodies = {
    claude: { model: 'jev-router', tools: [{ name: 'read', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: original }] },
    codex: { model: 'jev-router', input: [{ type: 'additional_tools', tools: [{}] }, { role: 'user', content: original }] },
    antigravity: { model: 'jev-router', requestType: 'agent', request: { contents: [{ role: 'user', parts: [{ text: `<USER_REQUEST>${original}</USER_REQUEST>` }] }] } },
    glm: { model: 'glm-5.2', messages: [{ role: 'user', content: original }] },
  };
  const path = { claude: '/v1/messages', codex: '/responses', antigravity: '/v1internal:streamGenerateContent', glm: '/chat/completions' }[cli];
  const res = await fetch(proxyBase + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(bodies[cli]) });
  assert.equal(res.status, 409, await res.text());
  assert.equal(generation, 0);
});

for (const cli of ['claude', 'codex', 'antigravity']) test(`${cli} manual model cannot bypass an existing handoff fence`, async t => {
  const body = cli === 'claude'
    ? { model: 'claude-opus-5-5', tools: [], messages: [{ role: 'user', content: original }] }
    : cli === 'codex' ? { model: 'gpt-6-astra', input: [{ role: 'user', content: original }] }
      : { model: 'gemini-pro-agent', requestType: 'agent', request: { contents: [{ role: 'user', parts: [{ text: `<USER_REQUEST>${original}</USER_REQUEST>` }] }] } };
  const key = { claude: conversationKey, codex: codexConversationKey, antigravity: agyConversationKey }[cli](body);
  const { cwd, config } = fixture(t);
  const seed = createTaskRuntime({ cli, cwd, config, route: async () => answer });
  await seed.route({ prompt: original, taskKey: key, models });
  const file = join(config.stateDir, 'tasks', readdirSync(join(config.stateDir, 'tasks'))[0]);
  const task = JSON.parse(readFileSync(file));
  task.handoff = { state: 'delegated', target: { cli: 'codex' } };
  writeFileSync(file, JSON.stringify(task));
  let generation = 0;
  const upstream = http.createServer((req, res) => { generation++; req.resume(); res.end('{}'); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = await { claude: startProxy, codex: startCodexProxy, antigravity: startAgyProxy }[cli]({
    cwd, runtimeConfig: config, route: async () => answer, upstream: base, upstreamURL: base, chatgptBaseURL: base, apiBaseURL: base });
  t.after(proxy.close);
  const path = { claude: '/v1/messages', codex: '/responses', antigravity: '/v1internal:streamGenerateContent' }[cli];
  const res = await fetch(`http://127.0.0.1:${proxy.port}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  assert.equal(res.status, 409);
  assert.equal(generation, 0);
});

test('Codex checks evidence at the effort it sends, not the one the client asked for', async t => {
  const model = 'gpt-5.6-sol';
  const avoid = { ...rule, cli: 'codex', model, effort: 'high', outcome: 'avoid', successes: 0, failures: 5 };
  const { cwd, config } = fixture(t, { policy: { ...policy, rules: [avoid] } });
  const user = { role: 'user', content: original };
  const body = { model: 'jev-router', reasoning: { effort: 'max' }, input: [{ type: 'additional_tools', tools: [{}] }, user,
    { type: 'function_call', call_id: 'c1', name: 'x', arguments: '{}' }, { type: 'function_call_output', call_id: 'c1', output: 'ok' }] };
  // An earlier process routed the turn; this one only sees its tool result.
  await createTaskRuntime({ cli: 'codex', cwd, config, route: async () => null }).route({ prompt: original, taskKey: codexConversationKey(body), models: [] });
  const sent = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url.includes('/models')) return res.end(JSON.stringify({ models: [{ slug: model, visibility: 'list', supported_in_api: true,
        default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'high' }] }] }));
      sent.push(Buffer.concat(chunks).toString());
      res.end('{}');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = await startCodexProxy({ cwd, runtimeConfig: config, route: async () => null, chatgptBaseURL: base, apiBaseURL: base });
  t.after(proxy.close);
  await (await fetch(`http://127.0.0.1:${proxy.port}/models?client_version=1`)).text();
  const res = await fetch(`http://127.0.0.1:${proxy.port}/responses`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  assert.equal(res.status, 409, await res.text());
  assert.equal(sent.length, 0);
});

test('a Codex catalog that changes while Jev answers leaves nothing behind when the turn is held', async t => {
  const model = 'gpt-5.6-sol';
  const avoid = { ...rule, cli: 'codex', model, effort: 'high', outcome: 'avoid', successes: 0, failures: 5 };
  const { cwd, config } = fixture(t, { policy: { ...policy, rules: [avoid] } });
  let levels = ['low', 'high'];
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(req.url.includes('/models') ? JSON.stringify({ models: [{ slug: model, visibility: 'list', supported_in_api: true,
      default_reasoning_level: 'high', supported_reasoning_levels: levels.map(effort => ({ effort })) }] }) : '{}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const efforts = [];
  let port;
  const refresh = async () => (await fetch(`http://127.0.0.1:${port}/models?client_version=1`)).text();
  const proxy = await startCodexProxy({ cwd, runtimeConfig: config, chatgptBaseURL: base, apiBaseURL: base, route: async ({ currentEffort }) => {
    efforts.push(currentEffort);
    levels = ['high'];
    await refresh();
    return { choice: model, confidence: 0.9, effort: 'low' };
  } });
  t.after(proxy.close);
  port = proxy.port;
  await refresh();
  const send = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'jev-router', input: [{ type: 'additional_tools', tools: [{}] }, { role: 'user', content: original }] }) });
    await res.text();
    return res.status;
  };
  assert.deepEqual([await send(), await send()], [409, 409]);
  assert.deepEqual(efforts, [null, null], 'the held effort did not become the current one');
});

test('Codex holds a model that leaves the catalog while Jev answers', async t => {
  const { cwd, config } = fixture(t, {});
  let slugs = ['gpt-5.6-sol', 'gpt-5.6-luna'];
  const sent = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (!req.url.includes('/models')) sent.push(req.url);
    res.end(req.url.includes('/models') ? JSON.stringify({ models: slugs.map(slug => ({ slug, visibility: 'list', supported_in_api: true,
      supported_reasoning_levels: [{ effort: 'low' }] })) }) : '{}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;
  let port;
  const refresh = async () => (await fetch(`http://127.0.0.1:${port}/models?client_version=1`)).text();
  const proxy = await startCodexProxy({ cwd, runtimeConfig: config, chatgptBaseURL: base, apiBaseURL: base, route: async () => {
    slugs = ['gpt-5.6-luna'];
    await refresh();
    return { choice: 'gpt-5.6-sol', confidence: 0.9 };
  } });
  t.after(proxy.close);
  port = proxy.port;
  await refresh();
  const res = await fetch(`http://127.0.0.1:${port}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'jev-router', input: [{ type: 'additional_tools', tools: [{}] }, { role: 'user', content: original }] }) });
  assert.match(await res.text(), /no longer offers gpt-5.6-sol/);
  assert.equal(res.status, 409);
  assert.equal(sent.length, 0);
});

test('a Codex continuation stays on the model that replaced a withdrawn one', async t => {
  const { cwd, config } = fixture(t, {});
  let slugs = ['gpt-5.6-luna', 'gpt-5.6-sol'];
  const sent = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url.includes('/models')) return res.end(JSON.stringify({ models: slugs.map(slug => ({ slug, visibility: 'list', supported_in_api: true,
        supported_reasoning_levels: [{ effort: 'low' }] })) }));
      sent.push(JSON.parse(Buffer.concat(chunks)).model);
      res.end('{}');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = await startCodexProxy({ cwd, runtimeConfig: config, chatgptBaseURL: base, apiBaseURL: base, route: async () => ({ choice: 'gpt-5.6-luna', confidence: 0.9 }) });
  t.after(proxy.close);
  const list = async now => { slugs = now; await (await fetch(`http://127.0.0.1:${proxy.port}/models?client_version=1`)).text(); };
  const user = { role: 'user', content: original };
  const send = async input => (await fetch(`http://127.0.0.1:${proxy.port}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'jev-router', prompt_cache_key: 'k', input: [{ type: 'additional_tools', tools: [{}] }, user, ...input] }) })).text();
  const result = [{ type: 'function_call', call_id: 'c1', name: 'x', arguments: '{}' }, { type: 'function_call_output', call_id: 'c1', output: 'ok' }];
  await list(slugs);
  await send([]);
  await list(['gpt-5.6-sol']);
  await send(result);
  await list(['gpt-5.6-luna', 'gpt-5.6-sol']);
  await send(result);
  assert.deepEqual(sent, ['gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-sol']);
});

test('a Codex continuation after a restart stays on the model it started with', async t => {
  const { cwd, config } = fixture(t, {});
  let slugs = ['gpt-5.6-luna', 'gpt-5.6-sol'];
  const sent = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url.includes('/models')) return res.end(JSON.stringify({ models: slugs.map(slug => ({ slug, visibility: 'list', supported_in_api: true,
        supported_reasoning_levels: [{ effort: 'low' }] })) }));
      sent.push(JSON.parse(Buffer.concat(chunks)).model);
      res.end('{}');
    });
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const proxy = await startCodexProxy({ cwd, runtimeConfig: config, chatgptBaseURL: base, apiBaseURL: base, route: async () => ({ choice: 'gpt-5.6-luna', confidence: 0.9 }) });
  t.after(proxy.close);
  const list = async now => { slugs = now; await (await fetch(`http://127.0.0.1:${proxy.port}/models?client_version=1`)).text(); };
  const user = { role: 'user', content: original };
  const send = async input => (await fetch(`http://127.0.0.1:${proxy.port}/responses`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'jev-router', prompt_cache_key: 'k', input: [{ type: 'additional_tools', tools: [{}] }, user, ...input] }) })).text();
  const result = [{ type: 'function_call', call_id: 'c1', name: 'x', arguments: '{}' }, { type: 'function_call_output', call_id: 'c1', output: 'ok' }];
  await list(['gpt-5.6-luna']);
  await send(result);
  await list(['gpt-5.6-luna', 'gpt-5.6-sol']);
  await send(result);
  assert.deepEqual(sent, ['gpt-5.6-luna', 'gpt-5.6-luna']);
});

test('GLM holds an excluded model before it answers, and the next turn starts from the model that last ran', async t => {
  const prompt = 'Fix the login bug in src/auth.mjs and update its test.';
  const avoid = { ...rule, taskType: taskProfile(prompt).taskType, cli: 'glm', model: 'glm-5.2', effort: null, outcome: 'avoid', successes: 0, failures: 5 };
  const { cwd, config } = fixture(t, { policy: { ...policy, rules: [avoid] } });
  const upstream = http.createServer((req, res) => { req.resume(); res.setHeader('content-type', 'application/json'); res.end('{}'); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); t.after(() => upstream.close());
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const currents = [];
  // An unsure answer for the strongest model is capped at glm-5.2, which evidence excludes.
  const answers = [{ choice: 'glm-5.3-flash', confidence: 0.9 }, { choice: 'glm-5.3', confidence: 0.1 }, { choice: 'glm-5.3-flash', confidence: 0.9 }];
  const proxy = await startGlmProxy({ cwd, runtimeConfig: config, upstream: base, upstreamURL: base,
    route: async ({ current }) => { currents.push(current); return answers.shift(); } });
  t.after(proxy.close);
  const send = content => fetch(`http://127.0.0.1:${proxy.port}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'glm-5.2', messages: [{ role: 'user', content: prompt }, ...content ? [{ role: 'assistant', content: 'ok' }, { role: 'user', content }] : []] }) });
  assert.equal((await send()).status, 200);
  assert.equal((await send('Now fix the other bug.')).status, 409);
  assert.equal((await send('Now fix the other bug.')).status, 200, 'the retry is routed again');
  assert.equal(currents.at(-1), 'glm-5.3-flash');
});

test('checkpoint failure: hold by default, opt-in warn continues locally and the note says so', async t => {
  const fail = async () => { throw Object.assign(new Error('git add failed: fatal: unable to stat'), { code: 'add_failed' }); };
  const { runtime: held } = fixture(t, { config: { checkpoint: true }, checkpoint: fail });
  await assert.rejects(held.route({ prompt: original, models }),
    err => err.routingHold && /Checkpoint required/.test(err.message) && /onFailure/.test(err.message));
  const { runtime: warned } = fixture(t, { config: { checkpoint: true, checkpointOptions: { onFailure: 'warn' } }, checkpoint: fail });
  const result = await warned.route({ prompt: original, models });
  assert.equal(result.checkpoint.ok, false);
  assert.equal(result.checkpoint.code, 'add_failed');
  const { routingNotice } = await import('../src/proxy.mjs');
  const note = routingNotice({ model: 'cheap', effort: 'low', confidence: 0.8, reason: 'jev', checkpoint: result.checkpoint });
  assert.match(note, /^\[Jev\] routed this turn to cheap .*Checkpoint FAILED, no recovery point for this turn: git add failed/);
  assert.ok(!note.includes('\n'), 'one line, so history stripping removes it with the note');
  assert.doesNotMatch(routingNotice({ model: 'cheap', reason: 'jev', checkpoint: { ok: true } }), /Checkpoint/);
  const { jevDecisionEvents } = await import('../src/codex-proxy.mjs');
  assert.match(jevDecisionEvents({ model: 'm', reason: 'jev', checkpoint: result.checkpoint }), /Checkpoint FAILED/);
});

test('warn mode never lets a handoff proceed without a checkpoint', async t => {
  const { runtime } = fixture(t, { policy: { ...policy, rules: [{ ...rule, cli: 'codex' }] },
    config: { checkpoint: true, handoff: true, checkpointOptions: { onFailure: 'warn' }, externalModels: [{ cli: 'codex', id: 'strong-v1', efforts: ['high'] }] },
    checkpoint: async () => { throw new Error('locked'); },
    handoff: async () => { throw new Error('handoff must not run'); } });
  await assert.rejects(runtime.route({ prompt: original, models }), err => err.routingHold && /Checkpoint required/.test(err.message));
});

test('a failed checkpoint is reported only on the turn that tried to take it', async t => {
  let attempts = 0;
  const fail = async () => { attempts++; throw new Error('git add failed: fatal: unable to stat'); };
  const { runtime } = fixture(t, { config: { checkpoint: true, checkpointOptions: { onFailure: 'warn' } }, checkpoint: fail });
  const first = await runtime.route({ prompt: original, models });
  assert.equal(first.checkpoint.ok, false);
  const second = await runtime.route({ prompt: 'Review the code and grade it.', models });
  assert.equal(attempts, 1, 'the read-only turn takes no checkpoint');
  assert.equal(second.checkpoint, null);
});

test("Jev cannot mark its own answer as validated evidence", async t => {
  const { runtime } = fixture(t, { route: async () => ({ ...answer, evidence: { enforced: true } }) });
  assert.equal((await runtime.route({ prompt: original, models })).evidence, undefined);
});

test('a model is not sent once another process has handed the task off', async t => {
  const { runtime, config } = fixture(t, {});
  await runtime.route({ prompt: `use haiku. ${original}`, taskKey: 'a', models });
  const file = join(config.stateDir, 'tasks', readdirSync(join(config.stateDir, 'tasks'))[0]);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), handoff: { state: 'preparing', target: { cli: 'codex' } } }));
  assert.throws(() => runtime.assertModel({ taskKey: 'a', model: 'cheap', tier: 'haiku' }), /handed off to codex/);
});

test('a task saved by an earlier version keeps its override, for the tier it named only', async t => {
  const avoid = { ...rule, model: 'cheap', effort: null, outcome: 'avoid', successes: 0, failures: 5 };
  const { runtime, config } = fixture(t, { policy: { ...policy, rules: [avoid] } });
  await runtime.route({ prompt: `use haiku. ${original}`, taskKey: 'a', models });
  const file = join(config.stateDir, 'tasks', readdirSync(join(config.stateDir, 'tasks'))[0]);
  const { overrideModels, overrideTier, ...task } = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([overrideModels, overrideTier], [['cheap'], 'haiku']);
  writeFileSync(file, JSON.stringify({ ...task, manualOverride: true }));
  assert.doesNotThrow(() => runtime.assertModel({ taskKey: 'a', model: 'cheap', tier: 'haiku' }));
  assert.throws(() => runtime.assertModel({ taskKey: 'a', model: 'cheap', tier: 'sonnet' }), /excluded by validated task evidence/);
  await runtime.route({ prompt: 'Fix the bug.', taskKey: 'a', models });
  assert.throws(() => runtime.assertModel({ taskKey: 'a', model: 'cheap', tier: 'haiku' }), /excluded by validated task evidence/);
});

test('a failure is reported against the model that ran, not the one replacing it', async t => {
  const { runtime, config } = fixture(t, {});
  await runtime.route({ prompt: original, taskKey: 'a', models, current: 'strong' });
  await runtime.route({ prompt: 'That failed.', taskKey: 'a', models, current: 'cheap', lastModel: 'strong' });
  assert.equal(JSON.parse(readFileSync(join(config.stateDir, 'feedback.jsonl'), 'utf8')).model, 'strong');
});
