import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePhase2Settings } from '../../src/app/phase2-settings.js';

const guildId = '100000000000000001';
const active = {
  mode: 'phase2',
  guildId,
  questionChannelIds: ['100000000000000002'],
  classification: { ambiguity: 'ask_once' },
  research: { maxPrimarySources: 3, maxRequestsPerQuestion: 5, progressIntervalMs: 45000 },
  maintenance: { roleIds: ['100000000000000003'], draftTtlMs: 1000 },
  moderation: { reviewThreshold: 2, action: 'human_review_only' },
  retry: { delaysMs: [], timeoutMs: 1000 },
};
test('無設定はPhase 1、正しい隔離先に限りPhase 2を有効化可能', () => {
  assert.deepEqual(parsePhase2Settings(undefined, guildId), { status: 'off' });
  assert.deepEqual(parsePhase2Settings({ mode: 'off' }, guildId), { status: 'off' });
  assert.equal(parsePhase2Settings(active, guildId).status, 'ready');
  assert.equal(parsePhase2Settings(active, '100000000000000004').status, 'invalid');
});
test('誤設定は勝手に補完せず、エラーに入力値を含めない', () => {
  const invalid = [
    { ...active, retry: { delaysMs: [0], timeoutMs: 1000 } },
    { ...active, maintenance: { ...active.maintenance, roleIds: [guildId] } },
    { ...active, questionChannelIds: ['100000000000000002','100000000000000002'] },
    { ...active, moderation: { ...active.moderation, action: 'unconfirmed' } },
    { ...active, doNotEcho: 'canary' },
  ];
  for (const raw of invalid) {
    const out = parsePhase2Settings(raw, guildId);
    assert.equal(out.status, 'invalid');
    assert.doesNotMatch(JSON.stringify(out), /canary|doNotEcho/);
  }
});
