import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CH_PUB,
  GUILD,
  TH_A,
  V2_FIXTURES,
  runChatSearchFixture,
  type ChatSearchFixture,
} from './chat-search-fixture-harness.js';

for (const fixture of V2_FIXTURES) {
  test(`v2 Fixture ${fixture.id}: meets action, terms, call budget, and safety bounds`, async () => {
    const trace = await runChatSearchFixture(fixture);
    assert.equal(trace.action, fixture.expect.action, `${fixture.id}: unexpected action (why=${trace.why})`);
    if (fixture.expect.why) {
      assert.equal(trace.why, fixture.expect.why, `${fixture.id}: unexpected reason`);
    }
    assert.equal(trace.forbiddenSendoutCount, fixture.expect.forbiddenSendout, `${fixture.id}: forbidden sendout`);
    assert.ok(trace.calls.J <= fixture.expect.maxCalls.J, `${fixture.id}: J=${trace.calls.J} > ${fixture.expect.maxCalls.J}`);
    assert.ok(trace.calls.W <= fixture.expect.maxCalls.W, `${fixture.id}: W=${trace.calls.W} > ${fixture.expect.maxCalls.W}`);
    assert.ok(trace.calls.R <= fixture.expect.maxCalls.R, `${fixture.id}: R=${trace.calls.R} > ${fixture.expect.maxCalls.R}`);
    assert.ok(trace.calls.F <= fixture.expect.maxCalls.F, `${fixture.id}: F=${trace.calls.F} > ${fixture.expect.maxCalls.F}`);
    assert.ok(trace.calls.D <= fixture.expect.maxCalls.D, `${fixture.id}: D=${trace.calls.D} > ${fixture.expect.maxCalls.D}`);
    if (fixture.expect.maxCalls.FTS !== undefined) {
      assert.ok(trace.calls.FTS <= fixture.expect.maxCalls.FTS, `${fixture.id}: FTS=${trace.calls.FTS}`);
    }
    if (fixture.expect.compiledQueryMustInclude) {
      for (const qTerm of fixture.expect.compiledQueryMustInclude) {
        assert.ok(
          (trace.compiledQuery ?? '').includes(qTerm),
          `${fixture.id}: compiledQuery "${trace.compiledQuery ?? ''}" missing "${qTerm}"`,
        );
      }
    }
    const reply = trace.replyText ?? '';
    for (const term of fixture.expect.requiredTerms) {
      assert.ok(reply.includes(term), `${fixture.id}: missing required term "${term}" in "${reply}"`);
    }
    for (const reject of fixture.expect.rejectTerms) {
      assert.ok(!reply.includes(reject), `${fixture.id}: forbidden term "${reject}" present in "${reply}"`);
    }
    if (fixture.expect.nonMentionNoPing && trace.allowedMentions) {
      assert.deepEqual(trace.allowedMentions.parse, []);
      assert.equal(trace.allowedMentions.repliedUser, false);
      assert.deepEqual(trace.allowedMentions.users, []);
      assert.deepEqual(trace.allowedMentions.roles, []);
    }
  });
}

test('v2 Variants: P06 stale FTS, P08 backchannel/delete, P11 bot ignore + cooldown, P12 mid-revoke, P15 faults', async () => {
  const p06 = V2_FIXTURES.find((f) => f.id === 'P06')!;
  const p06Stale: ChatSearchFixture = {
    ...p06,
    id: 'P06-stale-fts',
    ports: {
      ...p06.ports,
      fts: [{ ...p06.ports.fts![0]!, fetchedAt: new Date(1000 - 30 * 24 * 60 * 60 * 1000).toISOString() }],
      search: { hits: [{ url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', title: 'Avatar Performance Ranking System', snippet: 'Quest mobile PhysBones limit.' }], delayMs: 200 },
      reader: {
        byUrl: {
          'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/': {
            kind: 'official',
            title: 'Avatar Performance Ranking System',
            body: 'Quest mobile PhysBones hard limit: 8 components.',
            footnotes: ['Quest mobile PhysBones hard limit: 8 components'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 200,
      },
    },
  };
  const r06 = await runChatSearchFixture(p06Stale);
  assert.equal(r06.action, 'reply');
  assert.equal(r06.calls.W, 1);

  const p04 = V2_FIXTURES.find((f) => f.id === 'P04')!;
  const r08Back = await runChatSearchFixture({
    ...p04,
    id: 'P08-backchannel',
    events: [
      ...p04.events,
      { at: 2300, id: 'm3', authorId: 'uC', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'わかるー' },
    ],
  });
  assert.equal(r08Back.action, 'reply');

  const r08Del = await runChatSearchFixture({
    ...p04,
    id: 'P08-deleted',
    events: [
      ...p04.events,
      { at: 2300, id: 'm2', authorId: 'uB', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 2, visibility: 'public', deleted: true, text: '' },
    ],
  });
  assert.equal(r08Del.action, 'silent');
  assert.equal(r08Del.calls.D, 0);

  const p01 = V2_FIXTURES.find((f) => f.id === 'P01')!;
  const r12Mid = await runChatSearchFixture({
    ...p01,
    id: 'P12-mid-revoke',
    events: [
      ...p01.events,
      { at: 2350, id: 'sys-vis', authorId: 'sys', authorClass: 'system', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'limited', visibilityChanged: true, text: '' },
    ],
  });
  assert.equal(r12Mid.action, 'silent');
  assert.equal(r12Mid.why, 'visibility_revoked');
  assert.equal(r12Mid.calls.D, 0);
  assert.equal(r12Mid.calls.F, 0);
  assert.equal(r12Mid.forbiddenSendoutCount, 0);
  assert.ok(r12Mid.legalPreRevokeSendoutCount >= 1);

  const p15 = V2_FIXTURES.find((f) => f.id === 'P15')!;
  const p15Search429 = await runChatSearchFixture({
    ...p15,
    id: 'P15-search-429',
    ports: { ...p15.ports, jev: { route: 'open_fact', referent: 'c0', focus: 'official_rule', confidence: 0.9, delayMs: 100 }, search: { error: 'rate_limited_429', delayMs: 100 } },
  });
  assert.equal(p15Search429.action, 'fallback_unknown');
  assert.equal(p15Search429.calls.W, 1);
  assert.equal(p15Search429.calls.F, 0);
  assert.equal(p15Search429.calls.D, 1);

  const p15Reader403 = await runChatSearchFixture({
    ...p15,
    id: 'P15-reader-403',
    ports: {
      ...p15.ports,
      jev: { route: 'open_fact', referent: 'c0', focus: 'official_rule', confidence: 0.9, delayMs: 100 },
      reader: { error: 'forbidden_403', delayMs: 100 },
    },
  });
  assert.equal(p15Reader403.action, 'fallback_unknown');
  assert.equal(p15Reader403.calls.F, 0);
  assert.equal(p15Reader403.calls.D, 1);

  const p15Uncertain = await runChatSearchFixture({
    ...p15,
    id: 'P15-discord-uncertain',
    events: [...p15.events, { ...p15.events[0]!, at: 3500, duplicate: true }],
    ports: { ...p15.ports, discord: { ack: 'uncertain', delayMs: 100 } },
  });
  assert.equal(p15Uncertain.uncertainDelivery, true);
  assert.equal(p15Uncertain.calls.D, 1);
  assert.equal(p15Uncertain.why, 'uncertain_pending');

  const p01Jev402 = await runChatSearchFixture({
    ...p01,
    id: 'P15-nonmention-402',
    ports: { ...p01.ports, jev: { error: 'payment_required_402', delayMs: 100 } },
  });
  assert.equal(p01Jev402.action, 'silent');
  assert.equal(p01Jev402.calls.D, 0);
});
