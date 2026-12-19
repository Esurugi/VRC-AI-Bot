import type { ChatEvent, TopicCandidate, VisibleFtsHit } from '../ports/chat-search.js';
import { cleanUtterance } from '../core/qa/conversation.js';
import { detectExplicitPlatform } from '../core/qa/domain-dictionary.js';
import { classifySourceKind } from '../platform/search/evidence-reader.js';
import type { KnowledgeService } from './phase2-knowledge.js';

import { articleSubject } from '../core/qa/article-subject.js';

function supports(name: string, intent: string, text: string) {
  // Work on whole sentences. A 480-character window can cut off a negation or a later correction.
  const revision = Math.max(text.lastIndexOf('訂正'), text.lastIndexOf('修正：'));
  const source = revision < 0 ? text : text.slice(revision);
  if (revision >= 0 && /(?:上限|定員|人数|何人)/u.test(intent)) {
    if (!text.includes(name) || /未定|取消|取り消|不明|撤回|[?？]/u.test(source)) return;
    if (/^訂正[：:、\s]*正しくは\s*[0-9０-９]+\s*(人|名)です[。\s]*$/u.test(source)) return source;
  }
  const sentences = source.split(/[。！\n]|(?<=[?？])/u).map(s => s.trim()).filter(Boolean);
  let previous = '';
  for (const line of sentences) {
    const direct = line.startsWith(name);
    const heading = !previous || (previous.startsWith(name)
      && /^(?:は|では|について|の案内)/u.test(previous.slice(name.length)));
    const labeled = /^(?:参加(?:定員|人数|条件|費|方法)|開催日)/u.test(line);
    const adjacent = labeled || (heading && /^(?:受付|定員|募集|料金|開催)/u.test(line));
    const quote = direct || !previous || (labeled && !heading) ? line : previous + '。' + line;
    previous = line;
    if ((!direct && !adjacent) || quote.length > 480) continue;
    if (/(?:送迎|見学|別館|別室|バス|だったが|スタッフ|講師|運営|昨年|前回|別会場|未定|記載なし|不明|ではな|ではありま|じゃな|取消|変更前|[?？])/u.test(quote)) continue;
    const condition = (direct ? line.slice(name.length) : line).trim();
    if (!/^(?:の|は|では|について|参加|受付|定員|募集|料金|開催|日時)/u.test(condition)) continue;
    const capacity = /^(?:の|は|では|について、)?(?:参加者の?|参加人数の?|参加|参加枠の?|募集の?|受付の?)?(?:定員の?上限|定員|上限|募集人数|人数制限|の上限)(?:は|が|を|：|:|に)?\s*[0-9０-９]+\s*(?:名|人)/u.test(condition);
    if (/(?:上限|定員|人数|何人)/u.test(intent)) {
      if (capacity) return quote;
    } else if (/(?:参加費|料金)/u.test(intent)) {
      if (/(?:料金|参加費).{0,10}(?:無料|[0-9０-９,]+円)/u.test(line)) return quote;
    } else if (/(?:開催日|日時)/u.test(intent)) {
      if (/(?:開催|日時).{0,16}\d+(?:月|日|時)/u.test(line)) return quote;
    } else if (intent === '参加方法') {
      if (/(?:参加方法|参加するには|申込|申し込)/u.test(line)) return quote;
    } else if (capacity || /(?:参加条件|必要|対象者)/u.test(line)) return quote;
  }
  return;
}

export function matchPublicArticle(knowledge: KnowledgeService, event: ChatEvent, now: number, maxAge: number):
  { candidate: TopicCandidate; evidence: VisibleFtsHit } | undefined {
  if (event.visibility !== 'public') return;
  const text = cleanUtterance(event);
  const parsed = articleSubject(text);
  if (!parsed || (parsed.reference && !event.mentionsBot && !event.replyToBot)) return;
  const { name, reference, intent } = parsed;
  const platform = detectExplicitPlatform(text);
  const hits = knowledge.read({
    guildId: event.guildId, channelId: event.channelId, userId: event.authorId,
    mode: 'research', destination: 'public', allowedChannels: [], query: name, limit: 2,
    ...(platform ? { platform } : {}),
    includeDocument(title) {
      if (!title.startsWith(name)) return false;
      const remainder = title.slice(name.length);
      return !remainder || /^(?:の(?:案内|参加|条件|定員|上限|資料|記事|情報|概要|お知らせ|募集|詳細|開催|料金|費用|説明)|[：:｜|・\s「『【(（-])/u.test(remainder);
    },
    selectArticle(body) {
      return reference ? Array.from(body).slice(0, 240).join('') : supports(name, intent, body);
    },
    accept(_text, fetchedAt) {
      const age = now - Date.parse(fetchedAt);
      return age >= 0 && age <= maxAge;
    },
  });
  const hit = hits.externalEvidence[0];
  if (!hit?.fetchedAt || hits.total !== 1 || !hit.title?.includes(name)) return;
  const quote = hit.text;
  if (!quote) return;
  return {
    candidate: { id: 'c0', entity: name, topicKey: 'article:' + name, sourceMessageId: event.id,
      excerpt: text, domainKind: 'general', aliases: [], exceptionAxes: [] },
    evidence: { url: hit.sourceUrl, title: hit.title, kind: classifySourceKind(hit.sourceUrl),
      ...(hit.isCurrent ? { isCurrent: clock => hit.isCurrent!(clock, maxAge) } : {}),
      body: quote, footnotes: [reference ? hit.title : quote], fetchedAt: hit.fetchedAt },
  };
}
