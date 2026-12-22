import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEvidencePolicy, selectEvidence, selectRoutingPreference } from '../src/evidence-policy.mjs';

const now = Date.now();
const models = [{ id: 'cheap', tier: 'haiku', efforts: ['low'] }, { id: 'strong-v1', tier: 'opus', efforts: ['high'] }];
const rule = { id: 'r1', taskType: 'cross-module-change', cli: 'claude', model: 'strong-v1', effort: 'high', outcome: 'prefer',
  sampleSize: 5, successes: 5, failures: 0, unknown: 0, evidenceIds: ['a', 'b', 'c', 'd', 'e'], status: 'validated' };

test('loadEvidencePolicy rejects a null rule entry with an actionable error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-policy-'));
  try {
    const path = join(dir, 'policy.json');
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, generatedAt: new Date(now).toISOString(), rules: [null] }));
    assert.throws(() => loadEvidencePolicy(path), /Invalid evidence policy rule at index 0: expected an object/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('selectEvidence ignores null entries and still uses valid rules', () => {
  const policy = { schemaVersion: 1, generatedAt: new Date(now).toISOString(), rules: [null, rule] };
  const result = selectEvidence({ policy, taskType: rule.taskType, cli: 'claude', models, efforts: ['high'], now });
  assert.equal(result.kind, 'local');
  assert.equal(result.rule.id, rule.id);
});

test('selectRoutingPreference skips null entries when checking avoid rules', () => {
  const policy = { schemaVersion: 1, generatedAt: new Date(now).toISOString(), rules: [null, rule] };
  const preferences = [{ id: 'p1', taskType: 'evaluation', sourceCli: 'codex', reason: 'prefer claude',
    provenance: { kind: 'user-preference', source: 'user' }, target: { cli: 'claude', model: 'strong-v1', effort: 'high' } }];
  assert.equal(selectRoutingPreference({ preferences, taskType: 'evaluation', cli: 'codex',
    externalModels: [{ cli: 'claude', id: 'strong-v1', efforts: ['high'] }], policy, now })?.kind, 'external');
});

test('loadEvidencePolicy rejects a policy file that is JSON null with the schema error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jev-policy-'));
  try {
    const path = join(dir, 'policy.json');
    writeFileSync(path, 'null');
    assert.throws(() => loadEvidencePolicy(path), /Unsupported evidence policy schema/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
