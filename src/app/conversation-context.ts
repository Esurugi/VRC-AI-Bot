import type { Message } from 'discord.js';
import { CONTEXT_AGE_MS, CONTEXT_LIMIT, continuesTopic } from '../core/qa/conversation.js';
import type { ChatEvent, ChatVisibility } from '../ports/chat-search.js';
import type { PublicObservations } from '../ports/chat-history.js';

export function threadMeta(m: Message): { isThread: boolean; parentId?: string } {
  const ch = m.channel;
  const isThread = Boolean(ch?.isThread?.());
  return { isThread, ...(isThread && 'parentId' in ch && ch.parentId ? { parentId: ch.parentId } : {}) };
}

// Discord can suppress the reply ping. Distinguish a question about someone's
// own experience from a public rule that happens to follow another person's post.
export function asksParticipant(text: string): boolean {
  return /(?:あなた|君の|そっちの|そちらの|そっちでは|自分の環境|お手元|使ってる|試した|行った|何本動いた|できた[?？]|だった[?？]|どうしてる|どうだった|見せて|持ってる|来られる)/u.test(text);
}

export function eventFromMessage(m: Message, botId: string, now: number, visibility: ChatVisibility): ChatEvent {
  const meta = threadMeta(m);
  const text = m.content ?? '';
  const mentioned = Boolean(m.mentions?.users?.has(botId)) &&
    (text.includes('<@' + botId + '>') || text.includes('<@!' + botId + '>'));
  const threadAddress = meta.isThread && /^\s*ティラピコ(?:さん)?(?:[、,！!：:\s]|$)/u.test(text);
  const replyTo = m.reference?.channelId === m.channelId ? m.reference.messageId : undefined;
  const targets = [...text.matchAll(/<@!?(\d+)>/gu)];
  return {
    at: m.createdTimestamp ?? now,
    id: m.id, authorId: m.author?.id ?? 'unknown', self: m.author?.id === botId,
    authorClass: m.system ? 'system' : m.webhookId ? 'webhook' : m.author?.bot ? 'bot' : 'human',
    guildId: m.guildId ?? '', channelId: m.channelId, text, visibility, version: 1,
    ...(meta.isThread ? { threadId: m.channelId } : {}),
    ...(meta.parentId ? { parentChannelId: meta.parentId } : {}),
    ...(replyTo ? { replyTo } : {}),
    mentionsBot: mentioned || (threadAddress && !targets.some(match => match[1] !== botId)),
    replyToBot: Boolean(replyTo && m.mentions?.repliedUser?.id === botId),
    directedToOther: targets.some(match => match[1] !== botId) ||
      Boolean(replyTo && m.mentions?.repliedUser && m.mentions.repliedUser.id !== botId &&
        m.mentions.repliedUser.id !== m.author?.id && asksParticipant(text)),
  };
}

// Only a fresh, directed question may consult Discord history. Never run process() on fetched messages.
export async function recoverContext(
  trigger: ChatEvent,
  message: Message,
  botId: string,
  startedAt: number,
  observations: PublicObservations | undefined,
): Promise<ChatEvent[]> {
  const since = trigger.at - CONTEXT_AGE_MS;
  if (!observations || trigger.visibility !== 'public' || !continuesTopic(trigger) ||
      !(trigger.mentionsBot || trigger.replyToBot) ||
      !observations.hasRecent(trigger.guildId, trigger.channelId, since, startedAt)) return [];
  try {
    const fetched = await message.channel.messages.fetch({ before: message.id, limit: CONTEXT_LIMIT, cache: false });
    const previous: ChatEvent[] = [];
    for (const m of [...fetched.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp)) {
      if (m.guildId !== trigger.guildId || m.channelId !== trigger.channelId ||
          m.createdTimestamp < since || m.createdTimestamp >= trigger.at || m.editedTimestamp) break;
      const e = eventFromMessage(m, botId, m.createdTimestamp, 'public');
      if (!observations.matches(e)) break;
      previous.push(e);
      if (previous.length >= CONTEXT_LIMIT) break;
    }
    return previous.reverse();
  } catch {
    // Missing access, deleted messages or a partial cache leave the subject unconfirmed.
    return [];
  }
}
