import { MessageFlags, type ChatInputCommandInteraction, type Message } from 'discord.js';
import {
  WORKFLOW_SWITCH_OPTION_MESSAGE,
  WORKFLOW_SWITCH_OPTION_MODE,
} from '../platform/discord/ops-commands.js';
import { splitMessage } from '../platform/discord/safe-message-splitter.js';

export type QuestionRequest = {
  guildId: string; channelId: string; userId: string;
  messageId: string; replyToId: string; attachmentIds: string[]; question: string;
  generation: number; progress: (fact: string) => Promise<void>;
};
export type QuestionAnswer = {
  body: string; claims?: { text: string; source?: string; contrary?: boolean }[];
};
export type QuestionProcessor = (r: QuestionRequest) => Promise<QuestionAnswer>;
export type QuestionPacket = {
  channelId: string; messageId: string; content: string;
  kind: 'progress' | 'answer' | 'stopped' | 'complete';
  allowedMentions: { parse: string[]; repliedUser: boolean; users?: string[]; roles?: string[] };
};
export type QuestionSource = { id: string; url: string; kind: 'original' | 'practice' | 'official'; body?: string; snippet?: string };

type Request = QuestionRequest;
type Answer = QuestionAnswer;
type Processor = QuestionProcessor;
type Packet = QuestionPacket;
type Source = QuestionSource;

export interface QuestionRuntimeConfig {
  channelIds: readonly string[];
  now: () => number;
  classify: (question: string) => Promise<string>;
  explain: Processor;
  research: Processor;
  // Trusted adapter returns only public, retrieved evidence accessible to this caller.
  sources: (request: Request) => Promise<readonly Source[]>;
  send: (packet: Packet) => Promise<void>;
  retentionMs?: number;
  maxSessions?: number;
  progressIntervalMs?: number;
}
type Mode = 'explain' | 'research';
type Session = Omit<Request,'progress'> & { touched: number; mode?: Mode; active: boolean };
const labels = { official:'公式', original:'原著', practice:'実務' };

function render(answer: Answer, sources: readonly Source[]) {
  const verified = new Map<string,Source>();
  const seen = new Set<string>();
  for (const source of sources) {
    if (seen.has(source.id)) { verified.delete(source.id); continue; }
    seen.add(source.id);
    if (!source.body?.trim() || !Object.hasOwn(labels,source.kind)) continue;
    try {
      const url = new URL(source.url);
      if (url.protocol !== 'https:' || url.username || url.password || /[\s<>]/u.test(source.url)) continue;
      verified.set(source.id,source);
    } catch { continue; }
  }
  const refs = new Map<string,number>();
  const rows = [answer.body];
  for (const claim of answer.claims ?? []) {
    const text = claim.text.replace(/[\r\n]+/gu,' ').trim();
    if (!text) continue;
    const source = claim.source ? verified.get(claim.source) : undefined;
    const normalizedBody = source?.body?.replace(/[\r\n]+/gu, ' ');
    if (!source || !normalizedBody?.includes(text)) { rows.push('未確認：' + text); continue; }
    const n = refs.get(source.id) ?? refs.size + 1;
    refs.set(source.id,n);
    rows.push((claim.contrary ? '反証：' : '') + text + ' [' + n + ']');
  }
  for (const [id,n] of refs) {
    const source = verified.get(id)!;
    rows.push('[' + n + '] ' + labels[source.kind] + ' ' + source.url);
  }
  return rows.join('\n');
}

export function createQuestions(config: QuestionRuntimeConfig, guildId: string, botId: string) {
  const allowed = new Set(config.channelIds);
  const isAllowedChannel = (
    channelId: string,
    channel?: { isThread?: () => boolean; parentId?: string | null } | null,
  ): boolean => {
    if (allowed.has(channelId)) return true;
    if (channel && typeof channel.isThread === 'function' && channel.isThread() && typeof channel.parentId === 'string') {
      return allowed.has(channel.parentId);
    }
    return false;
  };
  const sessions = new Map<string,Session>();
  const ttl = config.retentionMs ?? 1800000;
  const limit = config.maxSessions ?? 512;
  const interval = config.progressIntervalMs ?? 30000;
  if (![ttl,limit,interval].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('Invalid question runtime bounds');
  }
  const prune = () => {
    const now = config.now();
    for (const [id,s] of sessions) if (!s.active && now - s.touched >= ttl) sessions.delete(id);
  };

  async function run(s: Session, forced?: Mode) {
    const generation = s.generation;
    const current = () => sessions.get(s.messageId) === s && generation === s.generation && s.active;
    const facts = new Set<string>();
    let last = config.now();
    let finished = false;
    let transportFailed = false;
    let pending = Promise.resolve();
    function publish(kind: Packet['kind'], content: string) {
      const send = async () => {
        if (!current() || transportFailed) return;
        const result = splitMessage(content);
        if (!result.ok || !content.trim()) throw new Error('Cannot split question response');
        for (const { content: chunk } of result.value.chunks) {
          if (!current()) return;
          try {
            await config.send({ channelId:s.channelId, messageId:s.messageId, kind, content:chunk,
              allowedMentions:{ parse:[], repliedUser:false, users:[], roles:[] } });
          } catch (err) { transportFailed = true; throw err; }
        }
      };
      const task = pending.then(send);
      pending = task.catch(() => {});
      return task;
    }
    const request: Request = {
      guildId, channelId:s.channelId, userId:s.userId, messageId:s.messageId, replyToId:s.replyToId,
      attachmentIds:[...s.attachmentIds], question:s.question, generation,
      progress: async fact => {
        const text = fact.trim();
        if (finished || !current() || !text || facts.has(text) || config.now() - last < interval) return;
        facts.add(text);
        last = config.now();
        await publish('progress','調査中：' + text);
      },
    };
    try {
      const mode = forced ?? await config.classify(s.question);
      if (!current()) return;
      if (mode !== 'explain' && mode !== 'research') throw new Error('Unknown workflow');
      s.mode = mode;
      const answer = await config[mode]({ ...request, attachmentIds:[...request.attachmentIds] });
      if (!current()) return;
      const sources = answer.claims?.length ? await config.sources(request) : [];
      if (!current()) return;
      finished = true;
      await publish('answer',render(answer,sources));
      if (mode === 'research') await publish('complete','調査が完了しました。');
    } catch {
      finished = true;
      // Never retry an ambiguous transport failure.
      if (!transportFailed && current()) await publish('stopped','処理を中断しました。');
    } finally {
      finished = true;
      if (current()) { s.active = false; s.touched = config.now(); }
    }
  }

  async function message(m: Message) {
    if (m.guildId !== guildId || !isAllowedChannel(m.channelId, m.channel) || m.author.bot || m.webhookId || m.system) return;
    const mentioned = m.mentions.users.has(botId) &&
      (m.content.includes('<@' + botId + '>') || m.content.includes('<@!' + botId + '>'));
    const ref = m.reference;
    if (!ref?.messageId && !mentioned) return;
    if (ref?.messageId) {
      if (ref.channelId !== m.channelId || (ref.guildId && ref.guildId !== guildId)) return;
      const parent = await m.fetchReference().catch(() => null);
      if (!parent || parent.guildId !== guildId || parent.channelId !== m.channelId || parent.id !== ref.messageId) return;
      if (parent.author.id !== botId && !mentioned) return;
    }
    prune();
    if (sessions.has(m.id) || sessions.size >= limit) return;
    const s: Session = { guildId, channelId:m.channelId, userId:m.author.id, messageId:m.id,
      replyToId:ref?.messageId ?? '', attachmentIds:[...m.attachments.keys()],
      question:m.content, generation:1, touched:config.now(), active:true };
    sessions.set(m.id,s);
    await run(s);
  }

  async function change(i: ChatInputCommandInteraction) {
    if (i.guildId !== guildId || !i.channelId || !isAllowedChannel(i.channelId, i.channel) || i.user.bot) return;
    prune();
    const id = i.options.getString(WORKFLOW_SWITCH_OPTION_MESSAGE);
    const mode = i.options.getString(WORKFLOW_SWITCH_OPTION_MODE);
    const s = id ? sessions.get(id) : undefined;
    if (!s || i.user.id !== s.userId || i.channelId !== s.channelId ||
        (mode !== 'explain' && mode !== 'research') || mode === s.mode) {
      await i.reply({ content:'この質問は切り替えられません。', flags:MessageFlags.Ephemeral });
      return;
    }
    const generation = s.generation;
    await i.reply({ content:'切り替えを受け付けました。', flags:MessageFlags.Ephemeral });
    if (sessions.get(s.messageId) !== s || s.generation !== generation) return;
    s.generation++;
    s.active = true;
    s.touched = config.now();
    await run(s,mode);
  }
  return { message, change, close: () => sessions.clear() };
}
