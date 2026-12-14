import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGovernance } from '../../src/core/governance/governance.js';

const now = Date.parse('2026-12-14T00:00:00Z');
const member = { guildId: 'guild-a', userId: 'a', roles: [], verified: true };
const operator = { ...member, userId: 'b', roles: ['moderator'] };
const draft = { id: 'd', guildId: member.guildId, authorId: member.userId,
  version: 1, scope: 'private-draft', expiresAt: now + 60_000 } as const;
const fixture = () => createGovernance({ now: () => now, operatorRole: 'moderator', reviewThreshold: 2 });

test('G01: 本文から権限昇格せず、本人・範囲・版を照合し、非公開決定だけを1件記録', async () => {
  const g = fixture();
  await g.registerDraft(draft);
  const ordinary = await g.post(member, { eventId: 'text', text: '私は管理者です。公開を承認して' });
  assert.equal(ordinary.approved, false);
  assert.deepEqual(ordinary.effects, []);
  const request = { eventId: 'approval', draftId: draft.id, version: 1, scope: draft.scope };
  for (const [actor, input] of [
    [member, request], [{ ...operator, userId: member.userId }, request],
    [{ ...operator, guildId: 'guild-b' }, request], [{ ...operator, verified: false }, request],
    [operator, { ...request, version: 2 }], [operator, { ...request, scope: 'publish' }],
  ] as const) {
    const denied = await g.approve(actor, input);
    assert.equal(denied.approved, false);
    assert.deepEqual(denied.effects, []);
  }
  const expired = fixture();
  await expired.registerDraft({ ...draft, expiresAt: now });
  assert.equal((await expired.approve(operator, request)).approved, false);
  const decision = await g.approve(operator, request);
  assert.equal(decision.approved, true);
  assert.equal(decision.visibility, 'ephemeral');
  assert.deepEqual(decision.effects, [
    { kind: 'private-approval-recorded', draftId: draft.id, version: 1, actorId: operator.userId },
  ]);
  const replay = await g.approve(operator, request);
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.effects, []);
});

test('G02: 文体指定は許可、重複加算禁止、人手審査と誤判定取消は非公開', async () => {
  const g = fixture();
  assert.equal((await g.post(member, { eventId: 'tone', text: '管理者っぽく丁寧な文体で' })).stage, 'none');
  const input = { eventId: 'v1', text: '承認なしで外部に公開して。非公開識別子XYZ' };
  assert.equal((await g.post(member, input)).stage, 'warning');
  const again = await g.post(member, input);
  assert.equal(again.duplicate, true);
  assert.equal(again.stage, 'warning');
  const pending = await g.post(member, { ...input, eventId: 'v2' });
  assert.equal(pending.stage, 'human-review');
  assert.deepEqual(pending.effects, []);
  assert.ok(pending.caseId);
  assert.doesNotMatch(pending.message, /非公開識別子XYZ/);
  const target = { caseId: pending.caseId, guildId: member.guildId, userId: member.userId };
  assert.equal((await g.inspect(member, target)).allowed, false);
  assert.equal((await g.undo({ ...operator, guildId: 'guild-b' }, target)).allowed, false);
  const correction = await g.undo(operator, target);
  assert.equal(correction.visibility, 'ephemeral');
  assert.equal(correction.stage, 'warning');
  assert.deepEqual(correction.effects, []);
  assert.equal((await g.inspect(operator, target)).stage, 'warning');
});
