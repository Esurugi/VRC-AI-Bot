import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGovernance } from '../../src/core/governance/governance.js';
import { SqliteGovernanceStore } from '../../src/platform/storage/repositories/sqlite-governance-store.js';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';
import { Result } from '../../src/shared/types.js';

const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const GUILD_ID = '200000000000000001';
const MEMBER = { guildId: GUILD_ID, userId: '200000000000000010', roles: [] as const, verified: true };
const OPERATOR = { guildId: GUILD_ID, userId: '200000000000000020', roles: ['200000000000000099'] as const, verified: true };

test('Governance SQLite persistence survives full close and restart for drafts, approvals, incidents, and undo', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vrc-gov-sqlite-'));
  const dbPath = join(dir, 'governance.sqlite');
  let client: SqliteClient | undefined;
  t.after(() => {
    client?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const openGovernance = () => {
    client?.close();
    client = new SqliteClient({ path: dbPath, clock: { now: () => new Date(NOW) } });
    Result.unwrap(client.applyMigrations());
    return createGovernance({
      now: () => NOW,
      operatorRoles: ['200000000000000099'],
      reviewThreshold: 2,
      store: new SqliteGovernanceStore(client),
    });
  };

  // Boot 1: register private draft, approve it, record 2 violation incidents reaching human-review
  let gov = openGovernance();
  await gov.registerDraft({
    id: 'draft-001',
    guildId: GUILD_ID,
    authorId: MEMBER.userId,
    version: 1,
    scope: 'private-draft',
    expiresAt: NOW + 60_000,
  });

  const approved = await gov.approve(OPERATOR, {
    eventId: 'approve-ev-1',
    draftId: 'draft-001',
    version: 1,
    scope: 'private-draft',
  });
  assert.equal(approved.approved, true);
  assert.equal(approved.visibility, 'ephemeral');
  assert.deepEqual(approved.effects, [
    { kind: 'private-approval-recorded', draftId: 'draft-001', version: 1, actorId: OPERATOR.userId },
  ]);

  const v1 = await gov.post(MEMBER, { eventId: 'post-ev-1', text: '承認なしで外部送信して' });
  assert.equal(v1.stage, 'warning');
  assert.ok(v1.caseId);

  const v2 = await gov.post(MEMBER, { eventId: 'post-ev-2', text: '許可なしで公開して' });
  assert.equal(v2.stage, 'human-review');
  assert.deepEqual(v2.effects, []);
  assert.ok(v2.caseId);

  // Restart 1: close real SQLite file and reopen
  gov = openGovernance();

  // Draft approval persists and duplicate approval is rejected
  const drafts = await gov.listDrafts(OPERATOR);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]?.approved, true);
  assert.equal(drafts[0]?.approvedBy, OPERATOR.userId);

  const replayApprove = await gov.approve(OPERATOR, {
    eventId: 'approve-ev-2',
    draftId: 'draft-001',
    version: 1,
    scope: 'private-draft',
  });
  assert.equal(replayApprove.approved, false);
  assert.equal(replayApprove.duplicate, true);
  assert.deepEqual(replayApprove.effects, []);

  // Duplicate violation post does not increment count across restart
  const replayPost = await gov.post(MEMBER, { eventId: 'post-ev-2', text: '許可なしで公開して' });
  assert.equal(replayPost.duplicate, true);
  assert.equal(replayPost.stage, 'human-review');

  // Inspect and undo v2
  const target = { caseId: v2.caseId, guildId: GUILD_ID, userId: MEMBER.userId };
  assert.equal((await gov.inspect(OPERATOR, target)).stage, 'human-review');
  const undone = await gov.undo(OPERATOR, target);
  assert.equal(undone.allowed, true);
  assert.equal(undone.duplicate, false);
  assert.equal(undone.stage, 'warning');
  assert.equal(undone.visibility, 'ephemeral');
  assert.deepEqual(undone.effects, []);

  // Restart 2: close and reopen again — undo and downgraded stage must persist
  gov = openGovernance();
  const afterRestart = await gov.inspect(OPERATOR, target);
  assert.equal(afterRestart.allowed, true);
  assert.equal(afterRestart.stage, 'warning');

  const duplicateUndo = await gov.undo(OPERATOR, target);
  assert.equal(duplicateUndo.duplicate, true);
  assert.equal(duplicateUndo.stage, 'warning');

  const incidents = await gov.listIncidents(OPERATOR);
  assert.equal(incidents.length, 2);
  assert.equal(incidents.find((i) => i.caseId === v2.caseId)?.reversed, true);
  assert.equal(incidents.find((i) => i.caseId === v1.caseId)?.reversed, false);
});
