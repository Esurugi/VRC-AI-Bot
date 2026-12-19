import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type { ButtonInteraction, MessageEditOptions } from 'discord.js';
import { createGovernance } from '../../src/core/governance/governance.js';
import { createPhase2GovernanceUiHandler } from '../../src/platform/discord/phase2-governance-ui.js';
import { SqliteGovernanceStore } from '../../src/platform/storage/repositories/sqlite-governance-store.js';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';
import type { GuildId } from '../../src/shared/types.js';

// VRC.06.01-03 失効時に別の接続が書いている。再起動して権限が戻っても旧版だけは通さない。
for (const route of ['list','review','approve','control']) {
  test((route === 'control' ? '対照 ' : 'M4 ') + '失効の保存と再開 ' + route, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'revoke-restart-'));
    const path = join(dir, 'store.sqlite');
    let client = new SqliteClient({path});
    let other: Database.Database | undefined;
    t.after(() => {
      try { other?.close(); if (client.isOpen()) client.close(); }
      finally { rmSync(dir, { recursive: true, maxRetries: 4, retryDelay: 100 }); }
    });
    assert.ok(client.applyMigrations().ok);
    const guildId = 'sample' as GuildId;
    const operator = { guildId, userId: 'reviewer', verified: true, roles: ['staff'] };
    const open = () => createGovernance({ now: () => 100, reviewThreshold: 2, operatorRoles: ['staff'],
      store: new SqliteGovernanceStore(client) });
    let gov = open();
    const body = '合成した試験用の依頼';
    const save = (id: string, authorId: string, version: number) => {
      const data = { guildId, id, authorId, version, scope: 'private-draft', expiresAt: 60000, body } as const;
      return gov.registerDraft(data);
    };
    await save('first', 'owner', 1);
    await save('other', 'another', 1);
    let valid = true;
    const settings = { guildId, maintenanceRoleIds: ['staff'], governance: gov, draftTtlMs: 60000,
      clock: { now: () => new Date(100) }, hasCachedRole: (author: string) => author !== 'owner' || valid };
    const ui = createPhase2GovernanceUiHandler(settings);
    let seq = 0;
    let key: string | undefined;
    const click = (customId: string, lost: boolean) => ui.handleButton({
      id: 'event-' + ++seq, customId, guildId, inGuild: () => true,
      user: { id: lost ? 'owner' : 'reviewer', bot: false }, member: { roles: lost ? [] : ['staff'] },
      editReply: async (m: MessageEditOptions) => {
        key = /"custom_id":"(p2:gov:approve:[^"]+)"/u.exec(JSON.stringify(m.components ?? []))?.[1];
      },
    } as unknown as ButtonInteraction);
    const review = 'p2:gov:review:first:1';
    if (route === 'approve') await click(review, false);
    client.getDatabase().pragma('busy_timeout=60');
    other = new Database(path);
    other.exec('BEGIN IMMEDIATE');
    valid = false;
    try {
      if (route === 'list') await click('p2:gov:drafts', true);
      if (route === 'review') await click(review, false);
      if (route === 'approve') await click(key ?? review, false);
    } catch (error) { assert.match(String(error), /locked|busy/iu); }
    // Reopen the exact source while its writer is still busy, then resume.
    client.close();
    client = new SqliteClient({path});
    client.getDatabase().pragma('busy_timeout=60');
    gov = open();
    valid = true;
    other.exec('ROLLBACK');
    const approve = (draftId: string, version: number) => {
      const request = { eventId: 'ack-' + ++seq, draftId, version, scope: 'private-draft', reviewedBody: body };
      return gov.approve(operator, request);
    };
    assert.equal((await approve('first', 1)).approved, route === 'control');
    assert.equal((await approve('other', 1)).approved, true);
    await save('first', 'owner', 2);
    assert.equal((await approve('first', 2)).approved, true);
  });
}
