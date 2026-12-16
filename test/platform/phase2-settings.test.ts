import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePhase2Settings } from '../../src/app/phase2-settings.js';

const guildId = '100000000000000001';
const active = {
  mode: 'phase2',
  guildId,
  chatSearch: {
    channelIds: ['100000000000000002'],
    shadowOnly: true,
    decisionProvider: 'jev',
    cooldownMs: 60000,
    deadlineMs: 4000,
    ftsMaxAgeMs: 604800000,
    nonMentionDailyCap: 30,
    jevMonthlyBudgetUsd: 1.0,
    rustxngEndpoint: 'http://127.0.0.1:8888',
  },
  maintenance: { roleIds: ['100000000000000003'], draftTtlMs: 1000 },
  moderation: { reviewThreshold: 2, action: 'human_review_only' },
  retry: { delaysMs: [], timeoutMs: 1000 },
};

test('無設定はPhase 1、正しい隔離先に限りPhase 2 v2を有効化可能', () => {
  assert.deepEqual(parsePhase2Settings(undefined, guildId), { status: 'off' });
  assert.deepEqual(parsePhase2Settings({ mode: 'off' }, guildId), { status: 'off' });
  assert.equal(parsePhase2Settings(active, guildId).status, 'ready');
  assert.equal(parsePhase2Settings(active, '100000000000000004').status, 'invalid');
});

test('誤設定は勝手に補完せず、エラーに入力値を含めない', () => {
  const invalid = [
    { ...active, retry: { delaysMs: [0], timeoutMs: 1000 } },
    { ...active, maintenance: { ...active.maintenance, roleIds: [guildId] } },
    { ...active, chatSearch: { ...active.chatSearch, channelIds: ['100000000000000002', '100000000000000002'] } },
    { ...active, chatSearch: { ...active.chatSearch, rustxngEndpoint: 'http://remote-insecure.example.org' } },
    { ...active, moderation: { ...active.moderation, action: 'unconfirmed' } },
    { ...active, doNotEcho: 'canary' },
  ];
  for (const raw of invalid) {
    const out = parsePhase2Settings(raw, guildId);
    assert.equal(out.status, 'invalid');
    assert.doesNotMatch(JSON.stringify(out), /canary|doNotEcho|remote-insecure/);
  }
});
