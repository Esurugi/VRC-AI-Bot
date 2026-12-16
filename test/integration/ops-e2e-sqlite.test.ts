import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, OverwriteType, PermissionFlagsBits, PermissionsBitField, type Interaction } from 'discord.js';
import { loadConfig } from '../../src/app/config.js';
import { createContainer } from '../../src/app/container.js';
import { createHandler, openCommand, opsCommand } from '../../src/platform/discord/ops-interaction-handler.js';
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
  assert.equal(openCommand().name, 'open');
  assert.equal(opsCommand().name, 'ops');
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
  let lastEphemeralButtons: string[] = [];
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
  const handle = createHandler(cfg.schedule, gateway, ops, undefined, clock, { warn: () => {}, error: () => {} });
  function input(
    kind: 'button' | 'modal' | 'command',
    user: string,
    key: string,
    route = ticket,
    scope = guildId,
    fields?: Record<string, string>,
  ) {
    const fallbackValues: Record<string, string> = fields ?? {
      date: day, slot: '1', speaker: 'PRIVATE_CANARY', title: 'PRIVATE_CANARY', summary: 'PRIVATE_CANARY',
    };
    const interaction = {
      id: String(++seq), applicationId: bot, user: { id: user }, guildId: scope, channelId: route,
      member: { roles: user === operator ? [role] : [] }, message: { author: { id: bot } },
      deferred: false,
      inGuild: () => true, isButton: () => kind === 'button', isModalSubmit: () => kind === 'modal',
      isStringSelectMenu: () => false, isChatInputCommand: () => kind === 'command',
      commandName: key, customId: key, values: [],
      fields: { getTextInputValue: (field: string) => fallbackValues[field] ?? '' },
      deferReply: async () => { interaction.deferred = true; },
      reply: async () => {},
      editReply: async (payload: { components?: { toJSON(): { components: { custom_id?: string }[] } }[] }) => {
        if (payload.components) {
          lastEphemeralButtons = payload.components.flatMap(r =>
            r.toJSON().components.map(c => c.custom_id).filter((v): v is string => !!v));
        }
      },
      showModal: async () => {},
    };
    return interaction as unknown as Interaction;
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
    // Operator opens /ops inside ticket channel to get ticketId for proposal modal
    await handle(input('command', operator, 'ops'));
    const proposeBtn = lastEphemeralButtons.find(b => b.startsWith('ops:ticket:propose:'));
    assert.ok(proposeBtn);
    const ticketId = proposeBtn.slice('ops:ticket:propose:'.length);
    const proposeModalId = 'ops:modal:propose:' + ticketId;
    const publicFields = { date: day, slot: '1', speaker: 'PublicSpeaker', title: 'PublicTalk', summary: 'Published' };
    // Non-operator cannot propose
    await handle(input('modal', applicant, proposeModalId, ticket, guildId, publicFields));
    assert.equal(button, 'lt:form:' + applicant);
    // Foreign ACL role blocks proposal
    acl.set(id(0), rule(id(0), OverwriteType.Role, true));
    await handle(input('modal', operator, proposeModalId, ticket, guildId, publicFields));
    assert.equal(button, 'lt:form:' + applicant);
    acl.delete(id(0));
    // Valid operator proposal succeeds
    await handle(input('modal', operator, proposeModalId, ticket, guildId, publicFields));
    assert.match(button, /^lt:accept:/);
    // Operator cannot accept applicant's proposal
    await handle(input('button', operator, button));
    assert.doesNotMatch(snapshot(), /PublicTalk|PRIVATE_CANARY/);
    // Applicant accepts -> confirmed
    await handle(input('button', applicant, button));
    assert.match(snapshot(), /PublicTalk/);
    assert.doesNotMatch(snapshot(), /PRIVATE_CANARY/);
    assert.ok((await ops.publication.tick()).ok);
    // /open 1-command opening notice: applicant denied, operator succeeds
    await handle(input('command', applicant, 'open'));
    assert.equal(sent.length, 1);
    await handle(input('command', operator, 'open'));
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
