// src/core/qa/context-binder.ts
// ScopeGate, LocalGate, ContextBinder, and freshness/human-answer detectors (zero external deps)

import { CONTEXT_AGE_MS, CONTEXT_LIMIT, continuesTopic, isBoundary, QUESTION_OR_UNCERTAINTY_RE } from './conversation.js';
import type { ChatEvent, TopicCandidate } from '../../ports/chat-search.js';
import {
  detectExplicitPlatform,
  extractTopicsFromText,
  sanitizeForExternal,
  toIndexedCandidates,
  type ExtractedTopicDraft,
} from './domain-dictionary.js';

export interface GateSettings {
  readonly allowedGuildIds: readonly string[];
  readonly allowedChannelIds: readonly string[];
}

export interface GateVerdict {
  readonly allowed: boolean;
  readonly reason:
    | 'ok'
    | 'scope_denied'
    | 'non_human_author'
    | 'deleted_or_empty'
    | 'local_filtered';
}

const BACKCHANNEL_RE =
  /^(?:わかる[ー〜！!。]*|たしかに[ー〜！!。]*|それな[ー〜！!。]*|なるほど[ー〜！!。]*|草+|w+|笑+|いいね[ー〜！!。]*|おー+|へー+|ふむ|了解|りょ|ありがとう[ー〜！!。]*|助かる[ー〜！!。]*)$/iu;

const OBVIOUS_SOCIAL_RE =
  /^(?:めっちゃいいな[？?！!]*|それ何度見ても笑う[！!。]*|最高[！!？?]*|かわいい[！!？?]*|やばい[！!？?]*|うける[！!？?]*|草+[？?！!]*|マジ[？?！!]*|ほんと[？?！!]*|すげー[！!？?]*|おはよ[うー]*[！!。]*|おつかれ[ー〜！!。]*)$/iu;

const DIRECTED_TO_PERSON_RE =
  /^(?:[A-Za-z0-9ぁ-んァ-ヶ一-龠]{1,16}(?:さん|くん|ちゃん|氏|殿)[、,\s])|(?:昨日何時に来た|元気[？?]|今どこ[？?])/u;


const SUBSTANTIVE_ANSWER_RE =
  /(?:戻らないよ|戻るよ|無効になる|公式に書いて|仕様だよ|違うよ|必要だよ|足りるよ|足りないよ|別仕様|区別されて|上限は|上限超えて|までなら|動くみたい|確認できた|だったよ|解決した)/u;

export function isShortBackchannel(text: string): boolean {
  const trimmed = sanitizeForExternal(text);
  if (!trimmed) return true;
  return trimmed.length <= 16 && BACKCHANNEL_RE.test(trimmed);
}

export function isLocalFilteredNonMention(rawText: string): boolean {
  const text = sanitizeForExternal(rawText);
  if (!text) return true;
  if (/^[？?！!。\s]+$/u.test(text)) return true;
  if (BACKCHANNEL_RE.test(text)) return true;
  if (OBVIOUS_SOCIAL_RE.test(text)) return true;
  if (DIRECTED_TO_PERSON_RE.test(text)) return true;
  if (!QUESTION_OR_UNCERTAINTY_RE.test(text)) return true;
  return false;
}

export function evaluateScopeGate(event: ChatEvent, settings: GateSettings): GateVerdict {
  if (event.authorClass !== 'human') {
    return { allowed: false, reason: 'non_human_author' };
  }
  if (event.deleted || !event.text.trim()) {
    return { allowed: false, reason: 'deleted_or_empty' };
  }
  const guildAllowed = settings.allowedGuildIds.includes(event.guildId);
  const channelAllowed =
    settings.allowedChannelIds.includes(event.channelId) ||
    (event.parentChannelId !== undefined && settings.allowedChannelIds.includes(event.parentChannelId));

  if (!guildAllowed || !channelAllowed || event.visibility !== 'public') {
    return { allowed: false, reason: 'scope_denied' };
  }
  return { allowed: true, reason: 'ok' };
}

export interface BoundContext {
  readonly candidates: readonly TopicCandidate[];
  readonly sanitizedExcerpt: string;
  readonly explicitPlatformOverride?: 'PC' | 'Quest';
  readonly usedReplyChain: boolean;
  readonly sources: readonly ChatEvent[];
}

function sameConversationContainer(a: ChatEvent, b: ChatEvent): boolean {
  if (a.guildId !== b.guildId || a.channelId !== b.channelId) return false;
  return (a.threadId ?? '') === (b.threadId ?? '');
}

export function bindConversationCandidates(
  trigger: ChatEvent,
  history: readonly ChatEvent[],
): BoundContext {
  const sameScope = history.filter(
    (e) =>
      e.id !== trigger.id &&
      !e.deleted &&
      (e.authorClass === 'human' || e.self === true) &&
      e.at <= trigger.at && trigger.at - e.at <= CONTEXT_AGE_MS &&
      e.visibility === 'public' &&
      sameConversationContainer(e, trigger),
  );
  const subjectKeys = (event: ChatEvent) => extractTopicsFromText(event.text, event.id)
    .map(topic => topic.topicKey.replace(/:(pc|quest)$/u, ''));
  const asksAbout = new Set(subjectKeys(trigger));
  const byId = new Map<string, ChatEvent>();
  for (const e of sameScope) byId.set(e.id, e);

  const orderedSources: ChatEvent[] = [trigger];
  let usedReplyChain = false;

  if (trigger.replyTo) {
    let cursor: string | undefined = trigger.replyTo;
    let hops = 0;
    while (cursor && hops < 4) {
      const parent = byId.get(cursor);
      if (!parent || orderedSources.includes(parent)) break;
      usedReplyChain = true;
      orderedSources.push(parent);
      cursor = parent.replyTo;
      hops++;
    }
  }

  // A missing reference must not silently bind to an unrelated nearby exchange.
  const recent = [...sameScope].sort((a, b) => b.at - a.at).slice(0, CONTEXT_LIMIT);
  const boundary = recent.findIndex(isBoundary);
  const active = boundary < 0 ? recent : recent.slice(0, boundary);
  if (!trigger.replyTo && continuesTopic(trigger)) {
    for (const e of recent) {
      if (isBoundary(e)) {
        if (!e.directedToOther && subjectKeys(e).length && !/(?:解決|揃った)/u.test(e.text)) orderedSources.push(e);
        break;
      }
      if (e.directedToOther) continue;
      if (asksAbout.size && !subjectKeys(e).some(key => asksAbout.has(key))) continue;
      orderedSources.push(e);
    }
  }

  // A correction can follow the quoted message, but never import a newer conversation into an old reply.
  const anchor = orderedSources.find(m => m !== trigger && subjectKeys(m).length);
  const correctionSources = trigger.replyTo && (!anchor || !active.includes(anchor))
    ? orderedSources.slice(1) : active;
  const correction = correctionSources.find(e => {
    if (e.authorId !== trigger.authorId || e.directedToOther || !/(?:訂正|ごめん|じゃなく|ではなく)/u.test(e.text)) return false;
    return (!anchor || e.at >= anchor.at) && Boolean(detectExplicitPlatform(e.text));
  });
  if (correction && !orderedSources.includes(correction)) orderedSources.push(correction);
  const explicitPlatformOverride = detectExplicitPlatform(trigger.text) ??
    (correction ? detectExplicitPlatform(correction.text) : undefined);
  const drafts: ExtractedTopicDraft[] = [];
  const seenBaseKeys = new Set<string>();

  const hasVrchatContext = orderedSources.some((s) =>
    /(?:vrchat|quest|avatar|physbones|very\s*poor|show\s*avatar|揺れ物|強制表示)/iu.test(s.text),
  );

  for (const src of orderedSources) {
    const extracted = extractTopicsFromText(src.text, src.id, {
      allowPbWithoutVrchat: hasVrchatContext,
    });
    for (const item of extracted) {
      const baseKey = item.topicKey.replace(/:(pc|quest)$/u, '');
      if (seenBaseKeys.has(baseKey)) continue;
      seenBaseKeys.add(baseKey);

      if (
        explicitPlatformOverride &&
        baseKey === 'vrchat:avatar-performance:physbones-show-avatar'
      ) {
        drafts.push({
          ...item,
          platform: explicitPlatformOverride,
          topicKey: `${baseKey}:${explicitPlatformOverride.toLowerCase()}`,
        });
      } else {
        drafts.push(item);
      }
      if (drafts.length >= 3) break;
    }
    if (drafts.length >= 3) break;
  }

  const sources = orderedSources.filter(e => e === trigger || e.authorId === trigger.authorId ||
    e.self || e === correction || e.id === trigger.replyTo || drafts.some(d => d.sourceMessageId === e.id) ||
    (asksAbout.size > 0 && subjectKeys(e).some(key => asksAbout.has(key))));
  const excerptEvents = sources.slice(0, 4).sort((a, b) => a.at - b.at);
  const sanitizedExcerpt = excerptEvents
    .map((e, i) => `[M${i + 1} ${e.self ? 'ティラピコ' : e.authorId === trigger.authorId ? '本人' : '参加者'}] ${sanitizeForExternal(e.text)}`)
    .filter((line) => line.length > 5)
    .join('\n')
    .slice(0, 600);

  return {
    candidates: toIndexedCandidates(drafts),
    sanitizedExcerpt,
    ...(explicitPlatformOverride ? { explicitPlatformOverride } : {}),
    usedReplyChain,
    sources,
  };
}

export function detectHumanResolution(
  sourceEvent: ChatEvent,
  candidate: TopicCandidate,
  followup: ChatEvent,
): boolean {
  if (followup.authorClass !== 'human' || followup.deleted) return false;
  if (!sameConversationContainer(sourceEvent, followup)) return false;
  if (/(?:自己解決|解決した|解決しました|わかったよ|もう大丈夫)/u.test(followup.text) &&
      (followup.authorId === sourceEvent.authorId || followup.replyTo === sourceEvent.id)) return true;
  if (followup.authorId === sourceEvent.authorId) return false;
  if (isShortBackchannel(followup.text)) return false;
  const text = sanitizeForExternal(followup.text);
  if (text.length < 2) return false;

  const repliesToSource = followup.replyTo === sourceEvent.id;
  const sharesTopic = extractTopicsFromText(text, followup.id, { allowPbWithoutVrchat: true }).some(
    (t) =>
      t.topicKey.replace(/:(pc|quest)$/u, '') === candidate.topicKey.replace(/:(pc|quest)$/u, ''),
  );
  const hasAnswerTone = SUBSTANTIVE_ANSWER_RE.test(text);

  if (repliesToSource && (hasAnswerTone || (!/[？?]$/u.test(text) &&
      (sharesTopic || /(?:\d+(?:個|本|人|名)|戻らない|動かない|できる|できない)/u.test(text))))) {
    return true;
  }
  return sharesTopic && hasAnswerTone;
}

export function detectTopicShift(
  sourceEvent: ChatEvent,
  candidate: TopicCandidate,
  followup: ChatEvent,
): boolean {
  if (followup.authorClass !== 'human' || followup.deleted) return false;
  if (!sameConversationContainer(sourceEvent, followup)) return false;
  if (isShortBackchannel(followup.text)) return false;
  if (followup.authorId === sourceEvent.authorId && /(?:訂正|じゃなく|ではなく)/u.test(followup.text)) return true;
  if (followup.replyTo === sourceEvent.id) return false;

  if (isBoundary(followup)) return true;
  const followupTopics = extractTopicsFromText(followup.text, followup.id, {
    allowPbWithoutVrchat: false,
  });
  if (followupTopics.length === 0) return false;
  const srcBase = candidate.topicKey.replace(/:(pc|quest)$/u, '');
  const matchesSame = followupTopics.some((t) => t.topicKey.replace(/:(pc|quest)$/u, '') === srcBase);
  return !matchesSame;
}
