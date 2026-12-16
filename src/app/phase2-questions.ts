// src/app/phase2-questions.ts
// Phase 2 v2 Discord Event Adapter for unified non-mention / mention fast chat search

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

function getThreadMeta(m: Message): { readonly isThread: boolean; readonly parentId?: string } {
  const ch = m.channel as { isThread?: () => boolean; parentId?: string | null } | undefined;
  const isThread = Boolean(ch && typeof ch.isThread === 'function' && ch.isThread());
  const parentId = typeof ch?.parentId === 'string' ? ch.parentId : undefined;
  return { isThread, ...(parentId ? { parentId } : {}) };
}

export function createChatSearchController(
  config: ChatSearchRuntimeConfig,
  guildId: string,
  botId: string,
): ChatSearchLifecycleController {
  const allowed = new Set(config.channelIds);
  const historyByContainer = new Map<string, ChatEvent[]>();
  const parentByChannelId = new Map<string, string>();
  const messageVersionById = new Map<string, { version: number; deleted: boolean }>();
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
    reservations: config.reservations,
    nowMs: config.now,
    getLatestState: (gId, chId, thId, sourceMessageId) => {
      const visibility = resolveCurrentVisibility(gId, chId);
      const state = messageVersionById.get(sourceMessageId);
      const list = historyByContainer.get(getContainerKey(gId, chId, thId)) ?? [];
      const src = list.find((e) => e.id === sourceMessageId);
      const srcAt = src?.at ?? 0;
      const followupsAfterSource = list.filter((e) => e.id !== sourceMessageId && e.at > srcAt);
      return {
        visibility,
        sourceDeleted: state?.deleted ?? false,
        sourceVersion: state?.version ?? 1,
        followupsAfterSource,
      };
    },
    publish: {
      publish: async (payload) => {
        const started = config.now();
        const split = splitMessage(payload.content);
        if (!split.ok || !payload.content.trim()) {
          return { status: 'failed', reason: 'split_failed', latencyMs: Math.max(0, config.now() - started) };
        }
        let lastMessageId = '';
        let sentChunks = 0;
        for (const chunk of split.value.chunks) {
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

  async function toChatEvent(m: Message, version: number): Promise<ChatEvent> {
    const meta = getThreadMeta(m);
    if (meta.parentId) setBoundedMap(parentByChannelId, m.channelId, meta.parentId, MAX_TRACKED_CHANNELS);
    const mentioned =
      Boolean(m.mentions?.users?.has(botId)) &&
      (m.content.includes(`<@${botId}>`) || m.content.includes(`<@!${botId}>`));
    let replyToBot = false;
    let replyTo: string | undefined;
    if (m.reference?.messageId && m.reference.channelId === m.channelId) {
      replyTo = m.reference.messageId;
      if (m.mentions?.repliedUser?.id === botId) {
        replyToBot = true;
      } else if (typeof m.fetchReference === 'function') {
        const refMsg = await m.fetchReference().catch(() => null);
        if (refMsg && refMsg.author?.id === botId) replyToBot = true;
      }
    }

    const authorClass: ChatEvent['authorClass'] = m.system
      ? 'system'
      : m.webhookId
        ? 'webhook'
        : m.author?.bot
          ? 'bot'
          : 'human';

    const visibility = resolveCurrentVisibility(guildId, m.channelId, meta.parentId);
    return {
      at: config.now(),
      id: m.id,
      authorId: m.author?.id ?? 'unknown',
      authorClass,
      guildId: m.guildId ?? '',
      channelId: m.channelId,
      ...(meta.isThread ? { threadId: m.channelId } : {}),
      ...(meta.parentId ? { parentChannelId: meta.parentId } : {}),
      ...(replyTo ? { replyTo } : {}),
      version,
      visibility,
      text: m.content ?? '',
      mentionsBot: mentioned,
      replyToBot,
    };
  }

  async function message(m: Message): Promise<void> {
    if (m.guildId !== guildId) return;
    const meta = getThreadMeta(m);
    if (!isAllowedChannel(m.channelId, meta.parentId)) return;

    const duplicate = seenMessageIds.has(m.id);
    if (!duplicate) {
      if (seenMessageIds.size >= 2048) {
        const first = seenMessageIds.values().next().value;
        if (first !== undefined) seenMessageIds.delete(first);
      }
      seenMessageIds.add(m.id);
    }

    const event = await toChatEvent(m, 1);
    setMessageVersion(m.id, { version: 1, deleted: false });

    if (event.visibility === 'public' && event.text.trim()) {
      pushHistory(event);
    }
    if (event.authorClass !== 'human' || duplicate) return;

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
        if (hook.reply && !config.shadowOnly) {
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

    const history = historyByContainer.get(getContainerKey(guildId, m.channelId, event.threadId)) ?? [];
    const trace = await engine.process(event, history);
    config.onTrace?.(trace);
  }

  async function messageUpdate(_oldMsg: Message | PartialMessage, newMsg: Message | PartialMessage): Promise<void> {
    if (!newMsg.id) return;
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
    if (!msg.id) return;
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
      setBoundedMap(forcedNonPublicChannels, channelId, vis, MAX_TRACKED_CHANNELS);
      purgeChannelHistory(channelId);
    } else {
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
    const trackedIds = new Set<string>(forcedNonPublicChannels.keys());
    for (const list of historyByContainer.values()) {
      const sample = list[0];
      if (sample) trackedIds.add(sample.channelId);
    }
    for (const chId of trackedIds) {
      const vis = config.resolveVisibility(guildId, chId);
      if (vis !== 'public') {
        setBoundedMap(forcedNonPublicChannels, chId, vis, MAX_TRACKED_CHANNELS);
        purgeChannelHistory(chId);
      } else {
        forcedNonPublicChannels.delete(chId);
      }
    }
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
      historyByContainer.clear();
      parentByChannelId.clear();
      messageVersionById.clear();
      forcedNonPublicChannels.clear();
      seenMessageIds.clear();
    },
  };
}
