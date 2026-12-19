// src/app/phase2-questions.ts
// Phase 2 v2 Discord Event Adapter for unified non-mention / mention fast chat search

import { asksParticipant, eventFromMessage, recoverContext, threadMeta as getThreadMeta } from './conversation-context.js';
import { isShortBackchannel } from '../core/qa/context-binder.js';
import { CONTEXT_AGE_MS } from '../core/qa/conversation.js';
import type { PublicObservations } from '../ports/chat-history.js';
import type { Message, PartialMessage } from 'discord.js';
import {
  ChatSearchEngine,
  type ChatSearchEngineSettings,
  type ChatSearchPorts,
} from '../core/qa/chat-search-engine.js';
import { splitMessage } from '../platform/discord/safe-message-splitter.js';
import type {
  AnswerPort,
  ChatEvent,
  ChatSearchTrace,
  ChatVisibility,
  DecisionPort,
  DiscordPublishPayload,
  EvidenceReaderPort,
  PublishReservationStore,
  SearchProvider,
  VisibleFtsPort,
} from '../ports/chat-search.js';
import type { ChatSearchLifecycleController } from './lifecycle.js';

export interface ChatSearchRuntimeConfig {
  readonly channelIds: readonly string[];
  readonly shadowOnly?: boolean;
  readonly cooldownMs?: number;
  readonly deadlineMs?: number;
  readonly ftsMaxAgeMs?: number;
  readonly nonMentionDailyCap?: number;
  readonly now: () => number;
  readonly resolveVisibility: (guildId: string, channelId: string) => ChatVisibility;
  readonly decision: DecisionPort;
  readonly fts: VisibleFtsPort;
  readonly search: SearchProvider;
  readonly reader: EvidenceReaderPort;
  readonly answer: AnswerPort;
  readonly observations?: PublicObservations;
  readonly persona?: NonNullable<ChatSearchPorts['persona']>;
  readonly canSend?: (channelId: string) => boolean;
  readonly reservations: PublishReservationStore;
  readonly send: (
    payload: DiscordPublishPayload,
  ) => Promise<
    | { status: 'sent'; messageId: string }
    | { status: 'uncertain'; reason: string }
    | { status: 'failed'; reason: string }
  >;
  readonly beforeMentionSearch?: (params: {
    readonly guildId: string;
    readonly channelId: string;
    readonly userId: string;
    readonly messageId: string;
    readonly content: string;
    readonly visibility: ChatVisibility;
  }) => Promise<{ readonly handled: boolean; readonly reply?: string }>;
  readonly onTrace?: (trace: ChatSearchTrace) => void;
}

const MAX_HISTORY_PER_CONTAINER = 30;
const MAX_CONTAINERS = 256;
const MAX_VERSION_ENTRIES = 4096;
const MAX_TRACKED_CHANNELS = 2048;

function getContainerKey(guildId: string, channelId: string, threadId?: string): string {
  return `${guildId}:${channelId}:${threadId ?? ''}`;
}

export function createChatSearchController(
  config: ChatSearchRuntimeConfig,
  guildId: string,
  botId: string,
): ChatSearchLifecycleController {
  let closed = false;
  const startedAt = config.now();
  const clarifications = new Map<string, { id: string; at: number }>();
  const allowed = new Set(config.channelIds);
  const historyByContainer = new Map<string, ChatEvent[]>();
  const parentByChannelId = new Map<string, string>();
  const messageVersionById = new Map<string, { version: number; deleted: boolean }>();
  const restrictions = new Map<string, { from: number; until: number }>();
  const forcedNonPublicChannels = new Map<string, ChatVisibility>();
  const seenMessageIds = new Set<string>();

  const setBoundedMap = <V>(map: Map<string, V>, key: string, value: V, maxSize: number) => {
    if (!map.has(key) && map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  };

  const setMessageVersion = (id: string, val: { version: number; deleted: boolean }) => {
    setBoundedMap(messageVersionById, id, val, MAX_VERSION_ENTRIES);
  };

  const isAllowedChannel = (channelId: string, parentId?: string): boolean => {
    if (allowed.has(channelId)) return true;
    if (parentId && allowed.has(parentId)) return true;
    return false;
  };

  const resolveCurrentVisibility = (
    targetGuildId: string,
    channelId: string,
    parentIdHint?: string,
  ): ChatVisibility => {
    const parentId = parentIdHint ?? parentByChannelId.get(channelId);
    const forcedSelf = forcedNonPublicChannels.get(channelId);
    if (forcedSelf) return forcedSelf;
    const forcedParent = parentId ? forcedNonPublicChannels.get(parentId) : undefined;
    if (forcedParent) return forcedParent;
    return config.resolveVisibility(targetGuildId, channelId);
  };

  const purgeChannelHistory = (channelId: string) => {
    config.observations?.invalidate(guildId, channelId);
    clarifications.clear();
    for (const [key, list] of historyByContainer) {
      if (key.includes(`:${channelId}:`) || list.some((e) => e.channelId === channelId || e.parentChannelId === channelId)) {
        historyByContainer.delete(key);
      }
    }
  };

  const pushHistory = (event: ChatEvent) => {
    const key = getContainerKey(event.guildId, event.channelId, event.threadId);
    let list = historyByContainer.get(key);
    if (!list) {
      if (historyByContainer.size >= MAX_CONTAINERS) {
        const oldest = historyByContainer.keys().next().value;
        if (oldest !== undefined) historyByContainer.delete(oldest);
      }
      list = [];
      historyByContainer.set(key, list);
    }
    const existingIdx = list.findIndex((e) => e.id === event.id);
    if (existingIdx >= 0) {
      list[existingIdx] = event;
    } else {
      list.push(event);
      if (list.length > MAX_HISTORY_PER_CONTAINER) list.shift();
    }
  };

  const engineSettings: ChatSearchEngineSettings = {
    allowedGuildIds: [guildId],
    allowedChannelIds: config.channelIds,
    dictRev: 'v2-2026-12-16',
    permissionEpoch: 1,
    cooldownMs: config.cooldownMs ?? 60_000,
    deadlineMs: config.deadlineMs ?? 8_000,
    ftsMaxAgeMs: config.ftsMaxAgeMs ?? 7 * 24 * 60 * 60 * 1000,
    ...(config.nonMentionDailyCap !== undefined ? { nonMentionDailyCap: config.nonMentionDailyCap } : {}),
    shadowOnly: config.shadowOnly ?? false,
  };

  const enginePorts: ChatSearchPorts = {
    decision: config.decision,
    fts: config.fts,
    search: config.search,
    reader: config.reader,
    answer: config.answer,
    ...(config.persona ? { persona: config.persona } : {}),
    reservations: config.reservations,
    nowMs: config.now,
    getLatestState: (gId, chId, thId, sourceMessageId) => {
      const visibility = closed || config.canSend?.(chId) === false
        ? 'unknown' : resolveCurrentVisibility(gId, chId);
      const state = messageVersionById.get(sourceMessageId);
      const list = historyByContainer.get(getContainerKey(gId, chId, thId)) ?? [];
      const src = list.find((e) => e.id === sourceMessageId);
      const srcAt = src?.at ?? 0;
      const index = list.findIndex(e => e.id === sourceMessageId);
      const followupsAfterSource = list.filter((e, i) => e.id !== sourceMessageId &&
        (e.at > srcAt || (e.at === srcAt && i > index)));
      return {
        visibility,
        history: list,
        sourceDeleted: !src || (state?.deleted ?? false),
        sourceVersion: state?.version ?? 1,
        followupsAfterSource,
      };
    },
    publish: {
      publish: async (payload, options) => {
        const started = config.now();
        const split = splitMessage(payload.content);
        if (!split.ok || !payload.content.trim()) {
          return { status: 'failed', reason: 'split_failed', latencyMs: Math.max(0, config.now() - started) };
        }
        let lastMessageId = '';
        let sentChunks = 0;
        for (const chunk of split.value.chunks) {
          if (closed || options.current?.() === false || resolveCurrentVisibility(guildId, payload.channelId) !== 'public' ||
              config.canSend?.(payload.channelId) === false) {
            return { status: sentChunks > 0 ? 'uncertain' : 'failed', reason: 'visibility_revoked', latencyMs: 0 };
          }
          const { replyToMessageId: origReplyId, ...basePayload } = payload;
          const out = await config.send({
            ...basePayload,
            ...(sentChunks === 0 && origReplyId ? { replyToMessageId: origReplyId } : {}),
            content: chunk.content,
            allowedMentions: { parse: [], repliedUser: false, users: [], roles: [] },
          });
          if (out.status === 'uncertain') {
            return { status: 'uncertain', reason: out.reason, latencyMs: Math.max(0, config.now() - started) };
          }
          if (out.status === 'failed') {
            // If any earlier chunk was already delivered, never cancel reservation (fail-closed uncertain)
            if (sentChunks > 0) {
              return { status: 'uncertain', reason: `partial_chunk_failure:${out.reason}`, latencyMs: Math.max(0, config.now() - started) };
            }
            return { status: 'failed', reason: out.reason, latencyMs: Math.max(0, config.now() - started) };
          }
          sentChunks++;
          lastMessageId = out.messageId;
        }
        return { status: 'sent', messageId: lastMessageId, latencyMs: Math.max(0, config.now() - started) };
      },
    },
  };

  const engine = new ChatSearchEngine(engineSettings, enginePorts);

  async function message(m: Message): Promise<void> {
    if (closed || m.guildId !== guildId || seenMessageIds.has(m.id) || messageVersionById.has(m.id)) return;
    const meta = getThreadMeta(m);
    if (!isAllowedChannel(m.channelId, meta.parentId)) return;
    const received = config.now();
    // A message created before a public transition may still be queued by the gateway.
    const published = m.createdTimestamp ?? received;
    for (const channel of [m.channelId, meta.parentId]) {
      const window = channel && restrictions.get(channel);
      if (window && published >= window.from && published <= window.until) return;
    }
    if (m.createdTimestamp !== undefined && (m.createdTimestamp < startedAt ||
        received - m.createdTimestamp >= engineSettings.deadlineMs)) return;
    if (seenMessageIds.size >= 2048) {
      const first = seenMessageIds.values().next().value;
      if (first !== undefined) seenMessageIds.delete(first);
    }
    seenMessageIds.add(m.id);
    setMessageVersion(m.id, { version: 1, deleted: false });
    if (meta.parentId) setBoundedMap(parentByChannelId, m.channelId, meta.parentId, MAX_TRACKED_CHANNELS);
    const visibility = resolveCurrentVisibility(guildId, m.channelId, meta.parentId);
    let event = eventFromMessage(m, botId, received, visibility);
    const key = getContainerKey(guildId, m.channelId, event.threadId);
    const stillCurrent = () => !closed && messageVersionById.get(m.id)?.version === 1 &&
      resolveCurrentVisibility(guildId, m.channelId, meta.parentId) === visibility &&
      config.now() < event.at + engineSettings.deadlineMs;
    if (visibility === 'public' && event.text.trim() && (event.authorClass === 'human' || event.self)) {
      pushHistory(event);
      if (!m.editedTimestamp && config.observations?.remember(event) === false) return;
    }
    if (event.authorClass !== 'human') return;
    if (event.replyTo && !event.replyToBot && visibility === 'public' && typeof m.fetchReference === 'function') {
      const ref = await m.fetchReference().catch(() => null);
      if (!stillCurrent()) return;
      if (ref && ref.channelId === m.channelId && ref.guildId === guildId && ref.id === event.replyTo) {
        if (ref.author?.id === botId) event = { ...event, replyToBot: true };
        else if (ref.author?.id !== event.authorId && asksParticipant(event.text)) {
          event = { ...event, directedToOther: true };
        }
      } else if (asksParticipant(event.text)) {
        event = { ...event, directedToOther: true };
      }
      if (event.visibility === 'public' && event.text.trim()) pushHistory(event);
    }
    const directed = event.mentionsBot || event.replyToBot;
    const questionKey = key + ':' + event.authorId;
    const last = clarifications.get(questionKey);
    if (directed && visibility === 'public') {
      const sameQuestion = event.replyTo
        ? event.replyTo === last?.id || config.reservations.isClarification?.(guildId, m.channelId, event.replyTo)
        : last && received - last.at <= CONTEXT_AGE_MS && /(?:それ|そこ|その|これ|あれ|さっき|どっち|どちら|どの話)/u.test(event.text);
      if (sameQuestion) event = { ...event, clarificationPending: true };
    }

    // Enforce visibility gate BEFORE beforeMentionSearch (never run external fetch or reply in unknown/lt_private/dm/forced-non-public)
    const isForcedNonPublic =
      forcedNonPublicChannels.has(m.channelId) ||
      (meta.parentId !== undefined && forcedNonPublicChannels.has(meta.parentId));
    if (
      (event.mentionsBot || event.replyToBot) &&
      config.beforeMentionSearch &&
      !isForcedNonPublic &&
      (event.visibility === 'public' || event.visibility === 'limited')
    ) {
      const hook = await config.beforeMentionSearch({
        guildId,
        channelId: m.channelId,
        userId: event.authorId,
        messageId: m.id,
        content: m.content,
        visibility: event.visibility,
      });
      if (hook.handled) {
        if (hook.reply && !config.shadowOnly && stillCurrent()) {
          await config.send({
            channelId: m.channelId,
            ...(meta.isThread ? { threadId: m.channelId } : {}),
            replyToMessageId: m.id,
            content: hook.reply,
            allowedMentions: { parse: [], repliedUser: false, users: [], roles: [] },
          });
        }
        return;
      }
    }

    if (!stillCurrent()) return;
    const current = historyByContainer.get(key) ?? [];
    const needsHistory = event.replyTo
      ? !current.some(e => e.id === event.replyTo)
      : current.every(e => e.id === event.id || isShortBackchannel(e.text) || /(?:訂正|じゃなく|ごめん)/u.test(e.text));
    if (visibility === 'public' && directed && needsHistory) {
      const restored = await recoverContext(event, m, botId, startedAt, config.observations);
      if (!stillCurrent() || historyByContainer.get(key) !== current) return;
      for (const old of restored) {
        if (messageVersionById.has(old.id)) continue;
        setMessageVersion(old.id, { version: old.version, deleted: false });
        pushHistory(old);
      }
    }
    const trace = await engine.process(event, current);
    if (trace.action === 'clarify') {
      setBoundedMap(clarifications, questionKey, { id: event.id, at: received }, MAX_TRACKED_CHANNELS);
    } else if (directed && trace.action === 'reply') clarifications.delete(questionKey);
    config.onTrace?.(trace);
  }

  async function messageUpdate(_oldMsg: Message | PartialMessage, newMsg: Message | PartialMessage): Promise<void> {
    if (!newMsg.id || closed) return;
    config.observations?.forget(guildId, newMsg.id);
    const prev = messageVersionById.get(newMsg.id);
    const nextVersion = (prev?.version ?? 1) + 1;
    setMessageVersion(newMsg.id, { version: nextVersion, deleted: prev?.deleted ?? false });
    // Keep in-memory history in sync so redacted/edited text is never sent externally
    for (const list of historyByContainer.values()) {
      const idx = list.findIndex((e) => e.id === newMsg.id);
      if (idx < 0) continue;
      const updatedText = typeof newMsg.content === 'string' ? newMsg.content : '';
      if (!updatedText.trim()) {
        list.splice(idx, 1);
      } else {
        list[idx] = { ...list[idx]!, version: nextVersion, text: updatedText };
      }
    }
  }

  async function messageDelete(msg: Message | PartialMessage): Promise<void> {
    if (!msg.id || closed) return;
    config.observations?.forget(guildId, msg.id);
    const prev = messageVersionById.get(msg.id);
    setMessageVersion(msg.id, { version: (prev?.version ?? 1) + 1, deleted: true });
    for (const list of historyByContainer.values()) {
      const idx = list.findIndex((e) => e.id === msg.id);
      if (idx >= 0) list.splice(idx, 1);
    }
  }

  function messageBulkDelete(ids: readonly string[]): void {
    const idSet = new Set(ids);
    for (const id of idSet) {
      config.observations?.forget(guildId, id);
      const prev = messageVersionById.get(id);
      setMessageVersion(id, { version: (prev?.version ?? 1) + 1, deleted: true });
    }
    for (const list of historyByContainer.values()) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (idSet.has(list[i]!.id)) list.splice(i, 1);
      }
    }
  }

  function channelVisibilityChanged(targetGuildId: string, channelId: string): void {
    if (targetGuildId !== guildId) return;
    const vis = config.resolveVisibility(guildId, channelId);
    if (vis !== 'public') {
      const previous = restrictions.get(channelId);
      const now = config.now();
      const from = previous && now - previous.until <= engineSettings.deadlineMs ? previous.from : now;
      setBoundedMap(restrictions, channelId, { from, until: Infinity }, MAX_TRACKED_CHANNELS);
      setBoundedMap(forcedNonPublicChannels, channelId, vis, MAX_TRACKED_CHANNELS);
      purgeChannelHistory(channelId);
    } else {
      const window = restrictions.get(channelId);
      if (window && forcedNonPublicChannels.has(channelId)) {
        restrictions.set(channelId, { from: window.from, until: config.now() });
      }
      forcedNonPublicChannels.delete(channelId);
    }
  }

  function channelDeleted(targetGuildId: string, channelId: string): void {
    if (targetGuildId !== guildId) return;
    setBoundedMap(forcedNonPublicChannels, channelId, 'unknown', MAX_TRACKED_CHANNELS);
    parentByChannelId.delete(channelId);
    purgeChannelHistory(channelId);
  }

  function guildRolesChanged(targetGuildId: string): void {
    if (targetGuildId !== guildId) return;
    // Before the first new message only the durable observations know which rooms to recheck.
    // Arrival can lag behind publication. Revoke every retained place, including those
    // that appear expired now but were fresh when an in-flight question was posted.
    const recent = config.observations?.recentChannels(guildId) ?? [];
    const trackedIds = new Set([...allowed, ...forcedNonPublicChannels.keys(), ...recent]);
    for (const list of historyByContainer.values()) {
      const sample = list[0];
      if (sample) trackedIds.add(sample.channelId);
    }
    for (const chId of trackedIds) channelVisibilityChanged(guildId, chId);
  }

  return {
    message,
    messageUpdate,
    messageDelete,
    messageBulkDelete,
    channelVisibilityChanged,
    channelDeleted,
    guildRolesChanged,
    close: () => {
      closed = true;
      clarifications.clear();
      historyByContainer.clear();
      parentByChannelId.clear();
      messageVersionById.clear();
      restrictions.clear();
      forcedNonPublicChannels.clear();
      seenMessageIds.clear();
    },
  };
}
