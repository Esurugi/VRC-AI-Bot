import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags, type MessageEditOptions } from 'discord.js';
import { createHandler } from '../../src/platform/discord/ops-interaction-handler.js';
import { createPhase2GovernanceUiHandler } from '../../src/platform/discord/phase2-governance-ui.js';
import { createGovernance } from '../../src/core/governance/governance.js';
import { SqliteGovernanceStore } from '../../src/platform/storage/repositories/sqlite-governance-store.js';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';
import type { GuildId } from '../../src/shared/types.js';

// VRC.06.01-01 操作を受け付けても、Discord の応答待ちに失効した権限を使い続けない。
for (const stage of ['register', 'review', 'approve', 'control']) {
  test('非公開の応答予約中に権限が変わる ' + stage, async t => {
    const client = new SqliteClient({ path: ':memory:' });
    t.after(() => client.close());
    assert.ok(client.applyMigrations().ok);
    const guildId = 'guild' as GuildId;
    const clock = { now: () => new Date(1000) };
    const role = 'operator';
    const governance = createGovernance({ operatorRoles: [role], now: () => 1000, reviewThreshold: 2,
      store: new SqliteGovernanceStore(client) });
    const ui = createPhase2GovernanceUiHandler({ guildId, maintenanceRoleIds: [role], governance, clock, draftTtlMs: 10000 });
    const gateway = { getClient: () => ({ user: { id: 'app' }, guilds: { cache: new Map([[guildId, {}]]) } }) };
    const handle = createHandler({ guildId, operatorRoleIds: [role] } as never, gateway as never,
      {} as never, undefined, clock, console, ui);
    let sequence = 0;
    const body = '告知の表記を確認してください';
    const modal = 'p2:gov:modal:draft';
    async function send(user: string, id: string, lose = false, permitted = true) {
      let message = '';
      let key = '';
      await handle({
        user: { id: user, bot: false }, id: 'event-' + ++sequence, member: { roles: permitted ? [role] : [] },
        inGuild: () => true, guildId, applicationId: 'app', channelId: 'channel', customId: id,
        message: { author: { id: 'app' } }, isButton: () => id !== modal, isModalSubmit: () => id === modal,
        isStringSelectMenu: () => false, isChatInputCommand: () => false,
        fields: { getTextInputValue: (k: string) => ({ body, draft_id: 'request', version: '1' } as Record<string,string>)[k] },
        deferReply: async ({flags}: {flags: number}) => {
          assert.equal(flags, MessageFlags.Ephemeral);
          if (lose) await send(user, 'p2:gov:drafts', false, false);
        },
        editReply: async (v: MessageEditOptions) => {
          message = v.content ?? '';
          key = /"custom_id":"(p2:gov:approve:[^"]+)"/u.exec(JSON.stringify(v.components ?? []))?.[1] ?? '';
        },
      } as never);
      return { message, key };
    }
    await send('author', modal, stage === 'register');
    const review = await send('reviewer', 'p2:gov:review:request:1', stage === 'review');
    if (review.key) await send('reviewer', review.key, stage === 'approve');
    if (stage === 'approve') await send('reviewer', review.key);
    assert.deepEqual(client.prepare('SELECT body FROM governance_approvals').all(), stage === 'control' ? [{body}] : []);
    if (stage === 'register' || stage === 'review') assert.ok(!review.key && !review.message.includes(body));
  });
}
