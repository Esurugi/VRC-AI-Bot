import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, OverwriteType, PermissionFlagsBits, PermissionsBitField, type Interaction } from 'discord.js';
import { loadConfig } from '../../src/app/config.js';
import { createContainer } from '../../src/app/container.js';
import { createHandler, opsCommand, calendarCommand } from '../../src/platform/discord/ops-interaction-handler.js';
import type { DiscordGateway } from '../../src/platform/discord/discord-gateway.js';
import { Result, type IsoDate } from '../../src/shared/types.js';

test('private Discord input → SQLite confirmation → public projections and restart without LLM', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ops-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = (n: number) => '12345678901234567' + n;
  const guildId = id(1), bot = id(2), role = id(3), applicant = id(4), operator = id(5), ticket = id(6);
  const day = '2026-12-14' as IsoDate;
  const cfg = loadConfig({
    DISCORD_GUILD_ID: guildId, DISCORD_BOT_TOKEN: 'fake', DISCORD_APPLICATION_ID: bot,
    BOT_DB_PATH: join(dir, 'test.sqlite'), BOT_OPS_CONFIG_PATH: 'config',
  }, path => path === 'config' ? {
    guildId, operatorRoleIds: [role], ltPanelChannelId: id(7), announceChannelId: id(8),
    timezone: 'Asia/Tokyo', announceWeekday: 1, announceTime: '18:00', eventTime: '21:00',
    firstEventDate: day, skipDates: [], maxSlotsPerMeetup: 2, embedTemplatePath: 'template',
    vrcGroupUrl: 'https://vrc.group/example', vrcCalendarFormUrl: 'https://vrceve.com/', meetupTitlePrefix: 'AI',
  } : { title: '{{title}} {{event_date}} {{event_time}}',
    description: '{{talks}}\n{{note}}\n{{group}}\n{{panel}}', color: 42 });
  assert.equal(opsCommand().name, 'ops');
  assert.equal(calendarCommand().name, 'vrc-calendar-submit');
  const clock = { now: () => new Date('2026-12-14T09:00:00Z') };
  const sent: string[] = [];
  async function post(p: unknown) {
    sent.push(JSON.stringify(p));
    return Result.ok<string, string>(id(9));
  }
  const sender = { postWeeklyAnnouncement: post, postOpeningNotice: post };
  const start = () => createContainer(cfg, sender, clock);
  const ops = start();
  const rule = (subject: string, type: OverwriteType, allow: boolean) => ({
    id: subject, type,
    allow: new PermissionsBitField(allow ? PermissionFlagsBits.ViewChannel : 0n),
    deny: new PermissionsBitField(allow ? 0n : PermissionFlagsBits.ViewChannel),
  });
  const acl = new Map([
    [guildId, rule(guildId, OverwriteType.Role, false)],
    [applicant, rule(applicant, OverwriteType.Member, true)],
    [role, rule(role, OverwriteType.Role, true)],
  ]);
  let button = '';
  let channels = 0;
  const channel = {
    guildId, id: ticket, type: ChannelType.GuildText, permissionOverwrites: { cache: acl },
    send: async (payload: { components?: { toJSON(): { components: { custom_id: string }[] } }[] }) => {
      const key = payload.components?.[0]?.toJSON().components[0]?.custom_id;
      if (key) button = key;
    },
  };
  const guild = { channels: { fetch: async (key: string) => key === ticket ? channel : null } };
  const gateway = {
    getClient: () => ({ user: { id: bot }, guilds: { cache: new Map([[guildId, guild]]) } }),
    createPrivateTicketChannel: async () => { channels++; return Result.ok(ticket); },
  } as unknown as DiscordGateway;
  let seq = 0;
  const handle = createHandler(cfg.schedule, gateway, ops);
  function input(kind: string, user: string, key: string, route = ticket, scope = guildId) {
    const values: Record<string, string> = { date: day, speaker: 'PublicSpeaker', title: 'PublicTalk', summary: 'Published' };
    return {
      id: String(++seq), applicationId: bot, user: { id: user }, guildId: scope, channelId: route,
      member: { roles: user === operator ? [role] : [] }, message: { author: { id: bot } },
      inGuild: () => true, isButton: () => kind === 'button', isModalSubmit: () => kind === 'modal',
      isChatInputCommand: () => kind === 'command', commandName: 'ops', customId: key,
      options: { getSubcommand: () => key, getString: (field: string) => values[field], getInteger: () => 1 },
      fields: { getTextInputValue: () => 'PRIVATE_CANARY' }, deferReply: async () => {}, editReply: async () => {},
    } as unknown as Interaction;
  }
  const snapshot = () => JSON.stringify(Result.unwrap(ops.publication.exportPublic([day])));
  try {
    await handle(input('button', applicant, 'lt:apply', ticket));
    await handle(input('button', applicant, 'lt:apply', id(7), id(0)));
    assert.equal(channels, 0);
    const apply = input('button', applicant, 'lt:apply', id(7));
    await Promise.all([handle(apply), handle(apply)]);
    assert.equal(channels, 1);
    assert.equal(button, 'lt:form:' + applicant);
    await handle(input('modal', applicant, 'lt:draft:' + applicant));
    await handle(input('command', applicant, 'propose'));
    assert.equal(button, 'lt:form:' + applicant);
    acl.set(id(0), rule(id(0), OverwriteType.Role, true));
    await handle(input('command', operator, 'propose'));
    assert.equal(button, 'lt:form:' + applicant);
    acl.delete(id(0));
    await handle(input('command', operator, 'propose'));
    assert.match(button, /^lt:accept:/);
    await handle(input('button', operator, button));
    assert.doesNotMatch(snapshot(), /PublicTalk|PRIVATE_CANARY/);
    await handle(input('button', applicant, button));
    assert.match(snapshot(), /PublicTalk/);
    assert.doesNotMatch(snapshot(), /PRIVATE_CANARY/);
    assert.ok((await ops.publication.tick()).ok);
    await handle(input('command', applicant, 'opening'));
    assert.equal(sent.length, 1);
    await handle(input('command', operator, 'opening'));
    assert.equal(sent.length, 2);
    for (const payload of sent) {
      assert.match(payload, /PublicTalk/);
      assert.doesNotMatch(payload, /PRIVATE_CANARY/);
    }
    assert.doesNotMatch(Result.unwrap(ops.publication.prepareCalendar(day)).text, /PRIVATE_CANARY/);
  } finally { ops.close(); }
  const reopened = start();
  try {
    assert.match(JSON.stringify(Result.unwrap(reopened.publication.exportPublic([day]))), /PublicTalk/);
    assert.ok((await reopened.publication.tick()).ok);
    assert.equal(sent.length, 2);
  } finally { reopened.close(); }
});
