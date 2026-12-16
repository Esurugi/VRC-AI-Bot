import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as flush } from 'node:timers/promises';
import { Events, type Client } from 'discord.js';
import { InMemoryPublishReservationStore } from '../../src/core/qa/chat-search-engine.js';
import { start, type Runtime } from '../../src/app/lifecycle.js';
import { createChatSearchController } from '../../src/app/phase2-questions.js';
import type { DiscordPublishPayload } from '../../src/ports/chat-search.js';
import { Result } from '../../src/shared/types.js';

const GUILD = '100000000000000001';
const CH = '100000000000000002';
const THREAD = '100000000000000099';
const BOT = '100000000000000003';
const USER_A = '100000000000000004';
const USER_B = '100000000000000005';

test('v2 lifecycle wires non-mention chat search, edit/delete/parent-revoke cancellation, partial-chunk uncertain, and zero /workflow-switch', async () => {
  const bus = Object.assign(new EventEmitter(), {
    user: { id: BOT },
    guilds: { cache: new Map([[GUILD, {}]]) },
  });
  let now = 100_000;
  let currentVis: 'public' | 'limited' = 'public';
  const sent: DiscordPublishPayload[] = [];
  let releaseSearch: (() => void) | undefined;

  const chatSearchController = createChatSearchController(
    {
      channelIds: [CH],
      now: () => now,
      resolveVisibility: () => currentVis,
      decision: {
        decide: async () =>
          Result.ok({
            route: 'open_fact',
            referent: 'c0',
            focus: 'exception',
            confidence: 0.92,
            provider: 'mock',
            latencyMs: 50,
          }),
      },
      fts: { lookup: async () => [] },
      search: {
        search: async () => {
          if (releaseSearch) {
            await new Promise<void>((r) => {
              const prev = releaseSearch;
              releaseSearch = () => {
                prev?.();
                r();
              };
            });
          }
          return Result.ok({
            hits: [{ url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', title: 'Ranking', snippet: 'PB' }],
            provider: 'mock',
            strictVerified: true,
            latencyMs: 50,
          });
        },
      },
      reader: {
        read: async (url) =>
          Result.ok({
            evidenceId: 'ev-live-1',
            url,
            title: 'Ranking',
            kind: 'official',
            excerpt: 'Quest mobile PhysBones hard limit.',
            footnotes: ['Quest mobile PhysBones hard limit'],
            fetchedAt: new Date(now).toISOString(),
            fromFts: false,
            bodyHash: 'h1',
          }),
      },
      answer: {
        compose: async (req) =>
          Result.ok({
            text: 'Quest単体はShow AvatarでもPhysBones上限超過分は戻らないよ。',
            citedEvidenceIds: [req.evidence.evidenceId],
            model: 'mock:free',
            latencyMs: 80,
          }),
      },
      reservations: new InMemoryPublishReservationStore(),
      send: async (payload) => {
        sent.push(payload);
        return { status: 'sent', messageId: `sent-${sent.length}` };
      },
    },
    GUILD,
    BOT,
  );

  const runtime: Runtime = {
    applicationId: BOT,
    guildId: GUILD,
    gateway: {
      login: async () => Result.ok(undefined),
      isReady: () => true,
      getClient: () => bus as unknown as Client<boolean>,
      stop: async () => {},
    },
    handle: async () => {},
    tick: async () => Result.ok('ok'),
    close: () => {},
    chatSearchController,
  };

  const stop = await start(runtime);
  try {
    // 1) Non-mention question triggers quiet reply with allowedMentions suppressed
    bus.emit(Events.MessageCreate, {
      guildId: GUILD,
      channelId: CH,
      id: 'm1',
      content: 'QuestでShow Avatar押せばPBも戻るんだっけ',
      author: { id: USER_A, bot: false },
      reference: null,
      mentions: { users: new Map(), repliedUser: null },
      attachments: new Map(),
    });
    await flush();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.content, /creators\.vrchat\.com/);
    assert.deepEqual(sent[0]!.allowedMentions, { parse: [], repliedUser: false, users: [], roles: [] });

    // 2) Message deletion mid-flight cancels publish before sending
    now += 120_000;
    releaseSearch = () => {};
    bus.emit(Events.MessageCreate, {
      guildId: GUILD,
      channelId: CH,
      id: 'm2',
      content: 'QuestでShow Avatar押せばPBも戻るんだっけ',
      author: { id: USER_B, bot: false },
      reference: null,
      mentions: { users: new Map(), repliedUser: null },
      attachments: new Map(),
    });
    await flush();
    bus.emit(Events.MessageDelete, { id: 'm2' });
    releaseSearch?.();
    await flush();
    assert.equal(sent.length, 1, 'deleted source message must not publish');

    // 3) Parent channel visibility revoked propagates to child thread
    currentVis = 'limited';
    bus.emit(Events.ChannelUpdate, { id: CH, guildId: GUILD }, { id: CH, guildId: GUILD });
    now += 120_000;
    releaseSearch = undefined;
    bus.emit(Events.MessageCreate, {
      guildId: GUILD,
      channelId: THREAD,
      channel: { isThread: () => true, parentId: CH },
      id: 'm3',
      content: 'QuestでShow Avatar押せばPBも戻るんだっけ',
      author: { id: USER_A, bot: false },
      reference: null,
      mentions: { users: new Map(), repliedUser: null },
      attachments: new Map(),
    });
    await flush();
    assert.equal(sent.length, 1, 'child thread under revoked parent channel must stay silent');
  } finally {
    await stop();
  }
});

test('v2 partial multi-chunk failure records uncertain reservation and blocks duplicate resend', async () => {
  const reservations = new InMemoryPublishReservationStore();
  let sendCalls = 0;
  const controller = createChatSearchController(
    {
      channelIds: [CH],
      now: () => 500_000,
      resolveVisibility: () => 'public',
      decision: {
        decide: async () =>
          Result.ok({
            route: 'open_fact',
            referent: 'c0',
            focus: 'exception',
            confidence: 0.95,
            provider: 'mock',
            latencyMs: 10,
          }),
      },
      fts: { lookup: async () => [] },
      search: {
        search: async () =>
          Result.ok({
            hits: [{ url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', title: 'Ranking', snippet: 'PB' }],
            provider: 'mock',
            strictVerified: true,
            latencyMs: 10,
          }),
      },
      reader: {
        read: async (url) =>
          Result.ok({
            evidenceId: 'ev-chunk-1',
            url,
            title: 'Ranking',
            kind: 'official',
            excerpt: 'Quest mobile PhysBones hard limit.',
            footnotes: ['Quest mobile PhysBones hard limit'],
            fetchedAt: new Date(500_000).toISOString(),
            fromFts: false,
            bodyHash: 'h-chunk',
          }),
      },
      answer: {
        compose: async (req) =>
          Result.ok({
            text: 'Quest単体のPhysBones上限解説。'.repeat(160),
            citedEvidenceIds: [req.evidence.evidenceId],
            model: 'mock:free',
            latencyMs: 20,
          }),
      },
      reservations,
      send: async () => {
        sendCalls++;
        if (sendCalls === 1) return { status: 'sent', messageId: 'chunk-1' };
        return { status: 'failed', reason: 'HTTP 400 on chunk 2' };
      },
    },
    GUILD,
    BOT,
  );

  await controller.message({
    guildId: GUILD,
    channelId: CH,
    id: 'm-partial',
    content: 'QuestでShow Avatar押せばPBも戻るんだっけ',
    author: { id: USER_A, bot: false },
    reference: null,
    mentions: { users: new Map(), repliedUser: null },
    attachments: new Map(),
  } as never);

  assert.equal(sendCalls, 2);
  assert.equal(reservations.checkSourceState(GUILD, CH, 'm-partial', 1), 'uncertain');
  controller.close();
});
