import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChannelType,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits,
  PermissionsBitField,
  type Interaction,
} from 'discord.js';
import { loadConfig } from '../../src/app/config.js';
import { createContainer } from '../../src/app/container.js';
import { buildGuildCommandManifest } from '../../src/platform/discord/command-registry.js';
import { createHandler } from '../../src/platform/discord/ops-interaction-handler.js';
import type { DiscordGateway } from '../../src/platform/discord/discord-gateway.js';
import { Result, type ChannelId, type IsoDate } from '../../src/shared/types.js';

interface RecordedReply {
  content?: string;
  flags?: number;
  embeds?: unknown[];
  components?: Array<{ toJSON(): Record<string, unknown> }>;
  files?: Array<{ name: string; attachment: Buffer }>;
}

interface RecordedModal {
  customId: string;
  title: string;
  inputs: Array<{ customId: string; label: string; value?: string }>;
}

function extractCustomIds(reply: RecordedReply | undefined): string[] {
  if (!reply?.components) return [];
  const ids: string[] = [];
  for (const row of reply.components) {
    const json = row.toJSON() as { components?: Array<{ custom_id?: string }> };
    for (const c of json.components ?? []) {
      if (typeof c.custom_id === 'string') ids.push(c.custom_id);
    }
  }
  return ids;
}

function extractLabels(reply: RecordedReply | undefined): string[] {
  if (!reply?.components) return [];
  const labels: string[] = [];
  for (const row of reply.components) {
    const json = row.toJSON() as { components?: Array<{ label?: string }> };
    for (const c of json.components ?? []) {
      if (typeof c.label === 'string') labels.push(c.label);
    }
  }
  return labels;
}

function setupHarness(t: { after: (fn: () => void) => void }, opts: { withTestChannel?: boolean; nowIso?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ops-ux-test-'));
  const id = (n: number) => '12345678901234567' + n;
  const guildId = id(1);
  const bot = id(2);
  const role = id(3);
  const applicant = id(4);
  const operator = id(5);
  const ticketCh = id(6);
  const panelCh = id(7);
  const announceCh = id(8);
  const generalCh = id(9);
  const testCh = id(10) as ChannelId;
  const monday = '2026-12-21' as IsoDate;
  const firstMonday = '2026-12-14' as IsoDate;

  const cfg = loadConfig(
    {
      DISCORD_GUILD_ID: guildId,
      DISCORD_BOT_TOKEN: 'fake-secret-token-CANARY',
      DISCORD_APPLICATION_ID: bot,
      BOT_DB_PATH: join(dir, 'test.sqlite'),
      BOT_OPS_CONFIG_PATH: 'config',
      ...(opts.withTestChannel ? { BOT_TEST_CHANNEL_ID: testCh } : {}),
    },
    (path) =>
      path === 'config'
        ? {
            guildId,
            operatorRoleIds: [role],
            ltPanelChannelId: panelCh,
            announceChannelId: announceCh,
            timezone: 'Asia/Tokyo',
            announceWeekday: 1,
            announceTime: '18:00',
            eventTime: '21:00',
            firstEventDate: firstMonday,
            skipDates: [],
            maxSlotsPerMeetup: 2,
            embedTemplatePath: 'template',
            vrcGroupUrl: 'https://vrc.group/example',
            vrcCalendarFormUrl: 'https://vrceve.com/',
            meetupTitlePrefix: 'AI集会',
          }
        : {
            title: '{{title}} {{event_date}} {{event_time}}',
            description: '{{talks}}\n{{note}}\n{{group}}\n{{panel}}',
            color: 42,
          },
  );

  const clock = { now: () => new Date(opts.nowIso ?? '2026-12-14T09:00:00Z') };
  const sentPosts: Array<{ kind: string; payload: unknown }> = [];
  const sender = {
    postWeeklyAnnouncement: async (p: unknown) => {
      sentPosts.push({ kind: 'weekly', payload: p });
      return Result.ok<string, string>('9990001');
    },
    postOpeningNotice: async (p: unknown) => {
      sentPosts.push({ kind: 'opening', payload: p });
      return Result.ok<string, string>('9990002');
    },
  };
  const ops = createContainer(cfg, sender, clock);
  t.after(() => {
    ops.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const rule = (subject: string, type: OverwriteType, allow: boolean) => ({
    id: subject,
    type,
    allow: new PermissionsBitField(allow ? PermissionFlagsBits.ViewChannel : 0n),
    deny: new PermissionsBitField(allow ? 0n : PermissionFlagsBits.ViewChannel),
  });
  const ticketAcl = new Map([
    [guildId, rule(guildId, OverwriteType.Role, false)],
    [applicant, rule(applicant, OverwriteType.Member, true)],
    [role, rule(role, OverwriteType.Role, true)],
  ]);

  const channelMessages: Array<{ channelId: string; payload: RecordedReply }> = [];
  const makeChannel = (chId: string, acl: Map<string, unknown>, name = 'lt-1') => ({
    guildId,
    id: chId,
    name,
    type: ChannelType.GuildText,
    permissionOverwrites: { cache: acl },
    send: async (payload: RecordedReply) => {
      channelMessages.push({ channelId: chId, payload });
    },
    delete: async () => {},
  });
  const channelsMap = new Map([
    [ticketCh, makeChannel(ticketCh, ticketAcl, 'lt-1')],
    [panelCh, makeChannel(panelCh, new Map(), 'lt-panel')],
    [generalCh, makeChannel(generalCh, new Map(), 'general')],
  ]);
  const guild = {
    channels: {
      fetch: async (key: string) => channelsMap.get(key) ?? null,
    },
  };

  let createdChannels = 0;
  let archivedChannels = 0;
  let failArchiveOnce = false;
  const gateway = {
    getClient: () => ({ user: { id: bot }, guilds: { cache: new Map([[guildId, guild]]) } }),
    createPrivateTicketChannel: async () => {
      createdChannels++;
      return Result.ok(ticketCh as ChannelId);
    },
    lockAndArchiveTicketChannel: async () => {
      if (failArchiveOnce) {
        failArchiveOnce = false;
        return Result.err('Missing Permissions');
      }
      archivedChannels++;
      const ch = channelsMap.get(ticketCh);
      if (ch) ch.name = 'archived-' + ch.name;
      return Result.ok(undefined);
    },
  } as unknown as DiscordGateway;

  const logs: string[] = [];
  const logger = {
    warn: (msg: string) => logs.push(msg),
    error: (msg: string) => logs.push(msg),
  };

  const handle = createHandler(cfg.schedule, gateway, ops, cfg.testChannelId, clock, logger);

  let seq = 0;
  async function dispatch(spec: {
    kind: 'command' | 'button' | 'select' | 'modal';
    user: string;
    channelId: string;
    commandName?: string;
    customId?: string;
    values?: string[];
    fields?: Record<string, string>;
    nullMessage?: boolean;
  }) {
    let deferredFlags: number | undefined;
    let lastReply: RecordedReply | undefined;
    let shownModal: RecordedModal | undefined;
    const mock = {
      id: String(++seq),
      applicationId: bot,
      user: { id: spec.user },
      guildId,
      channelId: spec.channelId,
      member: { roles: spec.user === operator ? [role] : [] },
      message: spec.nullMessage ? null : { author: { id: bot } },
      deferred: false,
      replied: false,
      inGuild: () => true,
      isChatInputCommand: () => spec.kind === 'command',
      isButton: () => spec.kind === 'button',
      isStringSelectMenu: () => spec.kind === 'select',
      isModalSubmit: () => spec.kind === 'modal',
      commandName: spec.commandName ?? '',
      customId: spec.customId ?? '',
      values: spec.values ?? [],
      fields: {
        getTextInputValue: (fieldId: string) => spec.fields?.[fieldId] ?? '',
      },
      deferReply: async (options?: { flags?: number }) => {
        mock.deferred = true;
        deferredFlags = options?.flags;
      },
      reply: async (payload: RecordedReply) => {
        mock.replied = true;
        lastReply = payload;
      },
      editReply: async (payload: RecordedReply) => {
        lastReply = { ...payload, ...(deferredFlags !== undefined ? { flags: deferredFlags } : {}) };
      },
      showModal: async (modal: { toJSON(): Record<string, unknown> }) => {
        const json = modal.toJSON() as {
          custom_id: string;
          title: string;
          components: Array<{ components: Array<{ custom_id: string; label: string; value?: string }> }>;
        };
        shownModal = {
          customId: json.custom_id,
          title: json.title,
          inputs: json.components.flatMap((row) =>
            row.components.map((c) => ({
              customId: c.custom_id,
              label: c.label,
              ...(c.value !== undefined ? { value: c.value } : {}),
            })),
          ),
        };
      },
    };
    const interaction = mock as unknown as Interaction;

    await handle(interaction);
    return { reply: lastReply, modal: shownModal, deferredFlags };
  }

  return {
    cfg,
    ops,
    dispatch,
    ids: { guildId, bot, role, applicant, operator, ticketCh, panelCh, announceCh, generalCh, testCh },
    monday,
    firstMonday,
    sentPosts,
    channelMessages,
    logs,
    getCounts: () => ({ createdChannels, archivedChannels }),
    setFailArchiveOnce: () => { failArchiveOnce = true; },
  };
}

describe('Phase 1 Discord UX overhaul: minimal English commands + Japanese Ephemeral UI', () => {
  it('registers only /open and /ops with Japanese descriptions and zero test commands', () => {
    const manifest = buildGuildCommandManifest();
    assert.deepEqual(
      manifest.map((c) => c.name),
      ['open', 'ops'],
    );
    for (const cmd of manifest) {
      assert.match(cmd.description, /[ぁ-んァ-ヶ一-龠]/, `description must be Japanese: ${cmd.name}`);
      assert.equal((cmd.options ?? []).length, 0, `${cmd.name} should have no subcommands or English options`);
    }
    const serialized = JSON.stringify(manifest);
    assert.doesNotMatch(serialized, /vrc-calendar-submit|test-weekly|test-opening/i);
  });

  it('uses Events.ClientReady instead of deprecated ready event in discord-gateway', () => {
    const src = readFileSync('src/platform/discord/discord-gateway.ts', 'utf8');
    assert.doesNotMatch(src, /\.once\(\s*['"]ready['"]/);
    assert.match(src, /Events\.ClientReady/);
  });

  it('hides test-send buttons in production mode (BOT_TEST_CHANNEL_ID unset) and shows them in test mode', async (t) => {
    const prod = setupHarness(t, { withTestChannel: false });
    const prodMenu = await prod.dispatch({
      kind: 'command',
      user: prod.ids.operator,
      channelId: prod.ids.generalCh,
      commandName: 'ops',
    });
    assert.equal(prodMenu.deferredFlags, MessageFlags.Ephemeral);
    const prodIds = extractCustomIds(prodMenu.reply);
    assert.ok(prodIds.includes('ops:menu:panel'));
    assert.ok(prodIds.includes('ops:menu:preview'));
    assert.ok(prodIds.includes('ops:menu:meetup'));
    assert.ok(prodIds.includes('ops:menu:calendar'));
    assert.ok(prodIds.includes('ops:menu:export'));
    assert.ok(!prodIds.some((id) => id.includes('test')), 'production menu must not expose test buttons');
    assert.ok(extractLabels(prodMenu.reply).every((label) => /[ぁ-んァ-ヶ一-龠]/.test(label)));

    // Direct spoofing of test button in production must be rejected cleanly in Japanese
    const spoofed = await prod.dispatch({
      kind: 'button',
      user: prod.ids.operator,
      channelId: prod.ids.generalCh,
      customId: 'ops:menu:test_weekly',
    });
    assert.match(spoofed.reply?.content ?? '', /BOT_TEST_CHANNEL_ID|テスト送信/);

    const testEnv = setupHarness(t, { withTestChannel: true });
    const testMenu = await testEnv.dispatch({
      kind: 'command',
      user: testEnv.ids.operator,
      channelId: testEnv.ids.generalCh,
      commandName: 'ops',
    });
    const testIds = extractCustomIds(testMenu.reply);
    assert.ok(testIds.includes('ops:menu:test_weekly'));
    assert.ok(testIds.includes('ops:menu:test_opening'));

    // Execute test-weekly via button -> select
    const pick = await testEnv.dispatch({
      kind: 'button',
      user: testEnv.ids.operator,
      channelId: testEnv.ids.generalCh,
      customId: 'ops:menu:test_weekly',
    });
    assert.ok(extractCustomIds(pick.reply).includes('ops:select:test_weekly'));
    const sent = await testEnv.dispatch({
      kind: 'select',
      user: testEnv.ids.operator,
      channelId: testEnv.ids.generalCh,
      customId: 'ops:select:test_weekly',
      values: [testEnv.monday],
    });
    assert.match(sent.reply?.content ?? '', /テスト送信/);
    assert.equal(testEnv.sentPosts.length, 1);
    assert.doesNotMatch(JSON.stringify(testEnv.sentPosts[0]), /@everyone/);
  });

  it('creates lt_tickets row on ticket channel creation so operator can propose before form submission, and supports adjust/cancel/close+archive in 1 click', async (t) => {
    const h = setupHarness(t);

    // 1. Install panel via /ops -> button
    const panelRes = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      customId: 'ops:menu:panel',
    });
    assert.match(panelRes.reply?.content ?? '', /設置しました/);
    assert.equal(h.channelMessages.length, 1);

    // 2. Applicant clicks lt:apply -> channel created AND lt_tickets registered immediately
    const applyRes = await h.dispatch({
      kind: 'button',
      user: h.ids.applicant,
      channelId: h.ids.panelCh,
      customId: 'lt:apply',
    });
    assert.equal(h.getCounts().createdChannels, 1);
    assert.match(applyRes.reply?.content ?? '', new RegExp(h.ids.ticketCh));

    // 3. Operator opens /ops inside ticket channel WITHOUT form submission yet
    const ticketMenu = await h.dispatch({
      kind: 'command',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      commandName: 'ops',
    });
    assert.equal(ticketMenu.deferredFlags, MessageFlags.Ephemeral);
    const ticketBtnIds = extractCustomIds(ticketMenu.reply);
    const proposeBtnId = ticketBtnIds.find((id) => id.startsWith('ops:ticket:propose:'));
    const closeArchiveBtnId = ticketBtnIds.find((id) => id.startsWith('ops:ticket:close_archive:'));
    assert.ok(proposeBtnId, 'ticket menu should have propose button');
    assert.ok(closeArchiveBtnId, 'ticket menu should have 1-click close & archive button');

    // 4. Applicant submits draft modal AFTER channel creation -> updates existing ticket draft without error
    const draftRes = await h.dispatch({
      kind: 'modal',
      user: h.ids.applicant,
      channelId: h.ids.ticketCh,
      customId: 'lt:draft:' + h.ids.applicant,
      fields: {
        speaker: 'PRIVATE_DRAFT_SPEAKER',
        title: 'PRIVATE_DRAFT_TITLE',
        summary: 'PRIVATE_DRAFT_SUMMARY_SECRET',
      },
    });
    assert.match(draftRes.reply?.content ?? '', /受け付けました|保存しました/);

    // 5. Operator clicks propose button -> modal shown -> submits public candidate
    const proposeModalRes = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: proposeBtnId,
    });
    assert.ok(proposeModalRes.modal, 'propose button must open modal');
    assert.match(proposeModalRes.modal.title, /[ぁ-んァ-ヶ一-龠]/);

    const proposeSubmit = await h.dispatch({
      kind: 'modal',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: proposeModalRes.modal.customId,
      fields: {
        date: h.monday,
        slot: '1',
        speaker: '公開発表者A',
        title: '公開LTタイトル',
        summary: '公開概要です',
      },
    });
    assert.match(proposeSubmit.reply?.content ?? '', /提案をチャンネルへ投稿しました/);
    const proposalMsg = h.channelMessages.at(-1);
    const acceptId = extractCustomIds(proposalMsg?.payload).find((id) => id.startsWith('lt:accept:'));
    assert.ok(acceptId);

    // 6. Applicant accepts proposal -> confirmed immediately
    const confirmRes = await h.dispatch({
      kind: 'button',
      user: h.ids.applicant,
      channelId: h.ids.ticketCh,
      customId: acceptId,
    });
    assert.match(confirmRes.reply?.content ?? '', /確定/);

    // 7. Operator opens ticket menu again -> adjust modal prefills current confirmed values
    const ticketMenu2 = await h.dispatch({
      kind: 'command',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      commandName: 'ops',
    });
    const adjustBtnId = extractCustomIds(ticketMenu2.reply).find((id) => id.startsWith('ops:ticket:adjust:'));
    const cancelBtnId = extractCustomIds(ticketMenu2.reply).find((id) => id.startsWith('ops:ticket:cancel:'));
    assert.ok(adjustBtnId);
    assert.ok(cancelBtnId);

    const adjustModalRes = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: adjustBtnId,
    });
    assert.ok(adjustModalRes.modal);
    assert.equal(adjustModalRes.modal.inputs.find((i) => i.customId === 'title')?.value, '公開LTタイトル');

    const adjustSubmit = await h.dispatch({
      kind: 'modal',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: adjustModalRes.modal.customId,
      fields: {
        date: h.monday,
        slot: '2',
        speaker: '調整後発表者',
        title: '調整後タイトル',
        summary: '調整後概要',
      },
    });
    assert.match(adjustSubmit.reply?.content ?? '', /更新しました/);

    // Verify public export reflects adjusted talk and leaks zero private draft
    const exported = JSON.stringify(Result.unwrap(h.ops.publication.exportPublic([h.monday])));
    assert.match(exported, /調整後タイトル/);
    assert.doesNotMatch(exported, /PRIVATE_DRAFT/);

    // 8. Cancel via modal -> reason never leaked
    const cancelModalRes = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: cancelBtnId,
    });
    assert.ok(cancelModalRes.modal);
    const cancelSubmit = await h.dispatch({
      kind: 'modal',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: cancelModalRes.modal.customId,
      fields: { reason: 'SECRET_CANCEL_REASON_XYZ' },
    });
    assert.match(cancelSubmit.reply?.content ?? '', /取り消しました/);
    assert.doesNotMatch(JSON.stringify(Result.unwrap(h.ops.publication.exportPublic([h.monday]))), /SECRET_CANCEL_REASON_XYZ/);

    // 9. 1-click close & archive
    const archiveRes = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: closeArchiveBtnId,
    });
    assert.match(archiveRes.reply?.content ?? '', /アーカイブ/);
    assert.equal(h.getCounts().archivedChannels, 1);
  });

  it('supports 1-click VRC calendar toggle with hash check, /open 1-command notice, and specific Japanese error messages + safe terminal logs', async (t) => {
    const h = setupHarness(t, { nowIso: '2026-12-14T09:00:00Z' }); // Monday JST

    // 1. VRC calendar preparation -> 1-click toggle to submitted -> toggle back -> stale hash rejected
    const calRes = await h.dispatch({
      kind: 'select',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      customId: 'ops:select:calendar',
      values: [h.monday],
    });
    assert.ok(calRes.reply?.files?.some((f) => f.name === 'calendar.txt'));
    const calIds = extractCustomIds(calRes.reply);
    const submitBtn = calIds.find((id) => id.startsWith(`ops:cal:set:${h.monday}:1:`));
    assert.ok(submitBtn, 'calendar reply must include 1-click submit button with hash');

    const toggledOn = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      customId: submitBtn,
    });
    assert.match(toggledOn.reply?.content ?? '', /提出済み/);
    const unsubmitBtn = extractCustomIds(toggledOn.reply).find((id) => id.startsWith(`ops:cal:set:${h.monday}:0:`));
    assert.ok(unsubmitBtn);

    // Mutate meetup title so previous hash becomes stale
    const meetupModal = await h.dispatch({
      kind: 'select',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      customId: 'ops:select:meetup',
      values: [h.monday],
    });
    assert.ok(meetupModal.modal);
    const meetupSaved = await h.dispatch({
      kind: 'modal',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      customId: meetupModal.modal.customId,
      fields: { title: '特別回タイトル', note: '補足あり', skip: '' },
    });
    assert.match(meetupSaved.reply?.content ?? '', /保存しました|更新しました/);

    const staleAttempt = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      customId: unsubmitBtn,
    });
    assert.match(staleAttempt.reply?.content ?? '', /古い準備データ|内容が更新/);

    // 2. /open 1-command opening notice
    const openFirst = await h.dispatch({
      kind: 'command',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      commandName: 'open',
    });
    assert.match(openFirst.reply?.content ?? '', /開場告知を投稿しました/);
    assert.equal(h.sentPosts.length, 1);

    const openSecond = await h.dispatch({
      kind: 'command',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      commandName: 'open',
    });
    assert.match(openSecond.reply?.content ?? '', /すでに投稿済み/);
    assert.equal(h.sentPosts.length, 1);

    // 3. Specific Japanese errors & safe terminal logs (no secrets or draft text)
    const noRole = await h.dispatch({
      kind: 'command',
      user: h.ids.applicant,
      channelId: h.ids.generalCh,
      commandName: 'ops',
    });
    assert.match(noRole.reply?.content ?? '', /運営ロール/);

    // Open ticket and try proposing on a Tuesday (not Monday)
    await h.dispatch({
      kind: 'button',
      user: h.ids.applicant,
      channelId: h.ids.panelCh,
      customId: 'lt:apply',
    });
    const tMenu = await h.dispatch({
      kind: 'command',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      commandName: 'ops',
    });
    const proposeBtn = extractCustomIds(tMenu.reply).find((id) => id.startsWith('ops:ticket:propose:'));
    assert.ok(proposeBtn);
    const pModal = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: proposeBtn,
    });
    assert.ok(pModal.modal);

    const nonMonday = await h.dispatch({
      kind: 'modal',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: pModal.modal.customId,
      fields: {
        date: '2026-12-22', // Tuesday
        slot: '1',
        speaker: 'SECRET_INPUT_NOT_IN_LOG',
        title: 'テスト',
        summary: '概要',
      },
    });
    assert.match(nonMonday.reply?.content ?? '', /月曜日/);

    const outOfRangeSlot = await h.dispatch({
      kind: 'modal',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: pModal.modal.customId,
      fields: {
        date: h.monday,
        slot: '9',
        speaker: '発表者',
        title: 'テスト',
        summary: '概要',
      },
    });
    assert.match(outOfRangeSlot.reply?.content ?? '', /枠番号/);

    // Verify terminal failure logs were emitted and contain NO secrets or user free text
    assert.ok(h.logs.length > 0, 'failure logs should be emitted to terminal logger');
    const allLogs = h.logs.join('\n');
    assert.doesNotMatch(allLogs, /SECRET_INPUT_NOT_IN_LOG|CANARY/);
  });

  it('allows operator to propose and applicant to confirm completely without submitting the draft form', async (t) => {
    const h = setupHarness(t);
    await h.dispatch({
      kind: 'button',
      user: h.ids.applicant,
      channelId: h.ids.panelCh,
      customId: 'lt:apply',
    });
    const menu = await h.dispatch({
      kind: 'command',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      commandName: 'ops',
    });
    const proposeBtn = extractCustomIds(menu.reply).find((id) => id.startsWith('ops:ticket:propose:'));
    assert.ok(proposeBtn);
    const modalRes = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: proposeBtn,
    });
    assert.ok(modalRes.modal);
    const submitRes = await h.dispatch({
      kind: 'modal',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: modalRes.modal.customId,
      fields: {
        date: h.monday,
        slot: '1',
        speaker: 'チャット相談発表者',
        title: 'フォーム未送信からの直接提案LT',
        summary: 'チャットで相談して決めた概要',
      },
    });
    assert.match(submitRes.reply?.content ?? '', /提案/);
    const acceptId = extractCustomIds(h.channelMessages.at(-1)?.payload).find((id) => id.startsWith('lt:accept:'));
    assert.ok(acceptId);
    const confirmRes = await h.dispatch({
      kind: 'button',
      user: h.ids.applicant,
      channelId: h.ids.ticketCh,
      customId: acceptId,
    });
    assert.match(confirmRes.reply?.content ?? '', /確定/);
    const exported = JSON.stringify(Result.unwrap(h.ops.publication.exportPublic([h.monday])));
    assert.match(exported, /フォーム未送信からの直接提案LT/);

    // Preview and public export via Ephemeral menu -> select
    const previewSelect = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      customId: 'ops:menu:preview',
    });
    assert.ok(extractCustomIds(previewSelect.reply).includes('ops:select:preview'));
    const previewRes = await h.dispatch({
      kind: 'select',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      customId: 'ops:select:preview',
      values: [h.monday],
    });
    assert.match(previewRes.reply?.content ?? '', /週次告知プレビュー/);
    assert.equal(previewRes.reply?.embeds?.length, 1);

    const exportRes = await h.dispatch({
      kind: 'select',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      customId: 'ops:select:export',
      values: [h.monday],
    });
    assert.ok(exportRes.reply?.files?.some((f) => f.name === 'meetup-public.json'));
  });

  it('returns clear Japanese error when /open is run on a non-Monday JST day', async (t) => {
    const h = setupHarness(t, { nowIso: '2026-12-15T09:00:00Z' }); // Tuesday JST
    const res = await h.dispatch({
      kind: 'command',
      user: h.ids.operator,
      channelId: h.ids.generalCh,
      commandName: 'open',
    });
    assert.match(res.reply?.content ?? '', /月曜日ではない/);
    assert.equal(h.sentPosts.length, 0);
  });

  it('accepts lt:draft ModalSubmit when interaction.message is null, retries failed channel archive, and skips past Monday as default propose date', async (t) => {
    // Monday 2026-12-14 21:30 JST (after 21:00 JST start) -> default propose date should roll to 2026-12-21
    const h = setupHarness(t, { nowIso: '2026-12-14T12:30:00Z' });
    await h.dispatch({
      kind: 'button',
      user: h.ids.applicant,
      channelId: h.ids.panelCh,
      customId: 'lt:apply',
    });

    // H-1 regression: ModalSubmit with message: null must still succeed for the channel applicant
    const draftRes = await h.dispatch({
      kind: 'modal',
      user: h.ids.applicant,
      channelId: h.ids.ticketCh,
      customId: 'lt:draft:' + h.ids.applicant,
      nullMessage: true,
      fields: { speaker: '申請者', title: '仮題', summary: '下書き概要' },
    });
    assert.match(draftRes.reply?.content ?? '', /保存しました/);

    // L-4 regression: default propose date skips past Monday 2026-12-14 -> 2026-12-21
    const menu1 = await h.dispatch({
      kind: 'command',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      commandName: 'ops',
    });
    const proposeBtn = extractCustomIds(menu1.reply).find((id) => id.startsWith('ops:ticket:propose:'));
    const archiveBtn = extractCustomIds(menu1.reply).find((id) => id.startsWith('ops:ticket:close_archive:'));
    assert.ok(proposeBtn && archiveBtn);
    const pModal = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: proposeBtn,
    });
    assert.equal(pModal.modal?.inputs.find((i) => i.customId === 'date')?.value, '2026-12-21');

    // M-2 regression: if channel lock fails after DB archive, /ops keeps retry button enabled until channel is archived
    h.setFailArchiveOnce();
    const failArch = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: archiveBtn,
    });
    assert.match(failArch.reply?.content ?? '', /ロックまたはリネームに失敗/);

    const menuRetry = await h.dispatch({
      kind: 'command',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      commandName: 'ops',
    });
    const retryRow = menuRetry.reply?.components?.[0]?.toJSON() as {
      components?: Array<{ custom_id?: string; label?: string; disabled?: boolean }>;
    };
    const retryBtn = retryRow.components?.find((c) => c.custom_id === archiveBtn);
    assert.equal(retryBtn?.disabled, false);
    assert.match(retryBtn?.label ?? '', /再試行/);

    const okArch = await h.dispatch({
      kind: 'button',
      user: h.ids.operator,
      channelId: h.ids.ticketCh,
      customId: archiveBtn,
    });
    assert.match(okArch.reply?.content ?? '', /ロック・アーカイブしました/);
    assert.equal(h.getCounts().archivedChannels, 1);
  });
});
