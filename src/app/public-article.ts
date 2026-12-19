import type { ChatEvent, TopicCandidate, VisibleFtsHit } from '../ports/chat-search.js';
import { cleanUtterance } from '../core/qa/conversation.js';
import { detectExplicitPlatform } from '../core/qa/domain-dictionary.js';
import { classifySourceKind } from '../platform/search/evidence-reader.js';
import type { KnowledgeService } from './phase2-knowledge.js';

// Look up subjects, not example-specific names. The title can identify an article,
// but only its text can support a claim about attendance or participation.
function subject(text: string) {
  const normalized = text.replace(/^(?:前に|以前|さっき)?(?:貼った|共有した|保存した|紹介した|教えてくれた)?/u, '');
  const m = /^(.{2,64}?)(?:の|って)(記事|資料|ページ|リンク|案内|定員|上限|参加条件|条件|人数|参加費|料金|日時|開催日|参加方法|何人)/u.exec(normalized);
  if (!m?.[1] || !m[2]) return;
  const name = m[1].trim().replace(/^[「『]|[」』]$/gu, '');
  if (!/[ぁ-ヿ一-龠]/u.test(name) || /^(?:さっき|前|例|あれ|これ|それ|そっち|この|あの|その|あそこ|どれ)/u.test(name)) return;
  const rest = normalized.slice(m[1].length);
  const intent = /(?:参加条件|定員|上限|人数|何人|参加費|料金|日時|開催日|参加方法|条件)/u.exec(rest)?.[0] ?? m[2];
  const reference = /^(?:記事|資料|ページ|リンク|案内)$/u.test(intent);
  return { name, reference, intent };
}

function supports(name: string, intent: string, text: string) {
  const sentences = text.split(/[。！\n]|(?<=[?？])/u).map(s => s.trim()).filter(Boolean);
  let previous = '';
  for (const line of sentences) {
    const direct = line.startsWith(name);
    const adjacent = previous.startsWith(name) && /^(?:参加|受付|定員|募集|料金|開催)/u.test(line);
    const quote = direct ? line : previous + '。' + line;
    previous = line;
    if (!direct && !adjacent) continue;
    if (/(?:スタッフ|講師|運営|昨年|前回|別会場|未定|記載なし|不明|ではな|ではありま|じゃな|取消|変更前|[?？])/u.test(quote)) continue;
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
  const parsed = subject(text);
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
      return !remainder || /^(?:の|[：:｜|・\s「『【(（-])/u.test(remainder);
    },
    accept(body, fetchedAt) {
      const age = now - Date.parse(fetchedAt);
      return age >= 0 && age <= maxAge && (reference || Boolean(supports(name, intent, body)));
    },
  });
  const hit = hits.externalEvidence[0];
  if (!hit?.fetchedAt || hits.total !== 1 || !hit.title?.includes(name)) return;
  const quote = reference ? hit.text : supports(name, intent, hit.text);
  if (!quote) return;
  return {
    candidate: { id: 'c0', entity: name, topicKey: 'article:' + name, sourceMessageId: event.id,
      excerpt: text, domainKind: 'general', aliases: [], exceptionAxes: [] },
    evidence: { url: hit.sourceUrl, title: hit.title, kind: classifySourceKind(hit.sourceUrl),
      body: quote, footnotes: [reference ? hit.title : quote], fetchedAt: hit.fetchedAt },
  };
}
