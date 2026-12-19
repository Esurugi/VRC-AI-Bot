// Synthetic Discord boundary. No login or external HTTP. The application, timers and SQLite are real.
import { readFileSync, mkdtempSync, rmSync, copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ChannelType, Events, type Message, type MessageCreateOptions } from 'discord.js';
import { loadConfig } from '../../src/app/config.js';
import { createPhase2Runtime } from '../../src/app/phase2-runtime.js';
import { start } from '../../src/app/lifecycle.js';
import type { ChatSearchTrace } from '../../src/ports/chat-search.js';
import { Result, type GuildId } from '../../src/shared/types.js';
import { DiscordGatewayImpl } from '../../src/platform/discord/discord-gateway.js';

export const guild = '100000000000000001' as GuildId;
export const bot = '100000000000000098';
export const person = '100000000000000097';
export const room = '100000000000000096';
export const thread = '100000000000000095';
export const mention = '<@' + bot + '> ';
export const quest = 'QuestでShow Avatarを押せばPhysBonesも戻るって話';
export const follow = 'そこんとこどうなん？';
const url = 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/';
const configFile = 'config/phase2-config.example.json';
const base = JSON.parse(readFileSync(configFile, 'utf8'));

export async function withRoom(run: (ctx: ReturnType<typeof createRoom>) => Promise<void>, evidence?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'tirapiko-'));
  try {
    const path = join(dir, 'room.sqlite');
    const ctx = createRoom(path);
    try { await run(ctx); }
    finally { await ctx.close(); }
    if (evidence) {
      mkdirSync(evidence, { recursive: true });
      const save = mkdtempSync(join(evidence, 'sample-'));
      copyFileSync(path, join(save, 'room.sqlite'));
      console.log(JSON.stringify({ snapshot: save }));
    }
  } finally { rmSync(dir, { recursive: true, maxRetries: 4, retryDelay: 100 }); }
}

function createRoom(dbPath: string) {
  let now = Date.parse('2026-12-14T09:00:00Z');
  const clock = { now: () => new Date(now) };
  const events = new Map<string, Message<true>>();
  const sent: MessageCreateOptions[] = [];
  const traces: ChatSearchTrace[] = [];
  const searches: string[] = [];
  const prompts: string[] = [];
  const httpFailures: number[] = [];
  const weekly: MessageCreateOptions[] = [];
  const warnings: string[] = [];
  const controls = { visible: true, canRead: true, canSend: true, failModel: false, onSearch: async () => {} };
  let stop: (() => Promise<void>) | undefined;
  let app: ReturnType<typeof createPhase2Runtime>;
  let gateway: DiscordGatewayImpl;
  let sequence = 0;
  const env = { DISCORD_GUILD_ID: guild, DISCORD_APPLICATION_ID: bot, DISCORD_BOT_TOKEN: 'offline',
    BOT_DB_PATH: dbPath, BOT_OPS_CONFIG_PATH: 'config/ops-config.test.example.json',
    BOT_PHASE2_CONFIG_PATH: configFile, OPENROUTER_API_KEY: 'offline', OPENROUTER_FREE_MODEL: 'fixture/model:free' };
  const config = loadConfig(env);
  const everyone = { id: guild };
  const permissionsFor = (who: unknown) => ({ has: () => who === everyone ? controls.visible : controls.canSend });
  function channel(id: string) {
    const isThread = id === thread;
    return {
      id, guildId: guild, type: isThread ? ChannelType.PublicThread : ChannelType.GuildText,
      isThread: () => isThread, parentId: isThread ? room : null,
      permissionsFor: isThread ? () => ({ has: () => true }) : permissionsFor,
      send: async (payload: MessageCreateOptions) => {
        (id === config.schedule.announceChannelId ? weekly : sent).push(payload);
        return { id: 'ack-' + ++sequence };
      },
      messages: {
        fetch: async ({ before, limit }: { before: string; limit: number }) => {
          if (!controls.canRead) throw new Error('Missing Access');
          const values = [...events.values()].filter(e => e.channelId === id && e.createdTimestamp < events.get(before)!.createdTimestamp);
          return new Map(values.slice(-limit).reverse().map(e => [e.id, e]));
        },
      },
    };
  }
  function message(content: string, id = 'msg-' + ++sequence, channelId = room, ref?: string) {
    now += 100;
    const m = {
      id, content, createdTimestamp: now, guildId: guild, channelId, channel: channel(channelId),
      author: { bot: false, id: person }, attachments: new Map(),
      mentions: { users: new Map(content.includes(mention.trim()) ? [[bot, { id: bot }]] : []), repliedUser: null },
      ...(ref ? { reference: { messageId: ref, channelId }, fetchReference: async () => events.get(ref) } : {}),
    } as unknown as Message<true>;
    events.set(m.id, m);
    return m;
  }
  async function close() { if (stop) { await stop(); stop = undefined; } }
  async function boot(mode: 'chat' | 'shadow' | 'ops' = 'chat') {
    await close();
    now += 100;
    gateway = new DiscordGatewayImpl({ token: 'offline', applicationId: bot, guildId: guild, phase2Enabled: mode !== 'ops' });
    const client = gateway.getClient();
    Object.defineProperty(client, 'user', { value: { id: bot }, configurable: true });
    client.guilds.cache.set(guild, { id: guild, roles: { everyone }, members: { me: { id: bot } } } as never);
    for (const id of [room, thread, config.schedule.announceChannelId]) {
      client.channels.cache.set(id, channel(id) as never);
    }
    app = createPhase2Runtime({
      config, gateway, env: mode === 'ops' ? {} : env, clock,
      logger: { info: () => {}, warn: m => warnings.push(m), error: m => warnings.push(m) },
      readJson: () => ({ ...base, guildId: guild, chatSearch: { ...base.chatSearch,
        channelIds: [room], decisionProvider: 'mock', shadowOnly: mode === 'shadow' } }),
      onChatSearchTrace: t => traces.push(t),
      searchProvider: { search: async q => {
        searches.push(q.query);
        await controls.onSearch();
        return Result.ok({ hits: [{ url, title: 'Avatar Performance Ranking System', snippet: 'Quest' }],
          provider: 'offline', strictVerified: true, latencyMs: 1 });
      } },
      evidenceReader: { read: async () => Result.ok({ url, title: 'Avatar Performance Ranking System',
        evidenceId: 'offline', kind: 'official', bodyHash: 'fixture', excerpt: 'Quest PhysBones hard limit.',
        footnotes: ['Show Avatar does not restore components.'], fetchedAt: clock.now().toISOString(), fromFts: false }) },
      fetchImpl: async (_input, opts) => {
        const prompt = String(opts?.body);
        prompts.push(prompt);
        if (controls.failModel) {
          httpFailures.push(429);
          return new Response('', { status: 429 });
        }
        const content = prompt.includes('hard limit') ? 'Quest単体だと、表示を戻しても上限を超えた揺れ物は戻らないよ。'
          : prompt.includes('初めて') ? '初LT、おつかれ！' : 'おはよう！';
        return Response.json({ model: 'fixture/model:free', choices: [{ message: { content }, finish_reason: 'stop' }] });
      },
    });
    const runtime = app.runtime;
    stop = await start({ ...runtime, gateway: { login: async () => Result.ok(undefined), isReady: () => true,
      getClient: () => client, stop: () => gateway.stop() } });
    await new Promise<void>(resolve => setImmediate(resolve));
    return app;
  }
  async function receive(m: Message<true>) {
    const before = traces.length;
    gateway.getClient().emit(Events.MessageCreate, m);
    // All fake transports resolve in this turn. Flush actual lifecycle listeners and promise jobs.
    await new Promise<void>(resolve => setImmediate(resolve));
    return traces[before];
  }
  return { boot, close, message, receive, controls, events, sent, weekly, searches, prompts, traces, warnings, httpFailures,
    controller: () => app.runtime.chatSearchController!, advance: (ms: number) => { now += ms; } };
}
