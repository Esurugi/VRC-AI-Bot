import type { ChatEvent, TopicCandidate, VisibleFtsHit } from '../ports/chat-search.js';
import { cleanUtterance } from '../core/qa/conversation.js';
import { detectExplicitPlatform } from '../core/qa/domain-dictionary.js';
import { classifySourceKind } from '../platform/search/evidence-reader.js';
import type { KnowledgeService } from './phase2-knowledge.js';

import { articleSubject } from '../core/qa/article-subject.js';

// Keep the condition together with the event that owns it. A heading in the
// body may narrow the article's title to another event or to an ancillary service.
function supports(name: string, intent: string, text: string) {
  const capacityQuestion = /(?:上限|定員|人数|何人|何名)/u.test(intent);
  const sentences = text.split(/[。！\n]|(?<=[?？])/u).map(s => s.trim()).filter(Boolean);
  let subject: 'title' | 'named' | 'other' = 'title';
  let previous = '';
  let selected: string | undefined;
  let ambiguous = false;
  let correcting = false;
  for (const sentence of sentences) {
    const heading = /^(?:#+\s*|【)(.+?)(?:】)?$/u.exec(sentence);
    if (heading) {
      subject = heading[1] === name || heading[1] === name + 'の案内' ? 'named' : 'other';
      previous = '';
      continue;
    }
    const direct = sentence.startsWith(name) && /^(?:の|は|で|について|[：:])/u.test(sentence.slice(name.length));
    const topic = (direct ? sentence.slice(name.length) : sentence).trim();
    if (direct) subject = 'named';
    if ((!direct && (sentence.includes(name) || /^(?:【|\[|#)/u.test(sentence))) ||
        (!direct && /(?:の案内|の概要|体験会|観測会|講習会|説明会|イベント|教室|別会場|別館|ツアー)/u.test(sentence)) ||
        /(?:送迎|見学|別館|別室|バス|スタッフ|講師|運営|懇親会|別会場)/u.test(topic) ||
        (!direct && /(?:別の|他の)(?:会|催|行事)/u.test(sentence))) {
      subject = 'other';
      previous = '';
      continue;
    }
    if (subject === 'other') continue;
    const quantified = /(?:上限|定員|人数|[0-9０-９]\s*[人名])/u.test(topic);
    if (capacityQuestion && !quantified && /(?:料金|参加費|費用|申込|締切|日時|開催日)/u.test(topic)) continue;
    const otherField = /^(?:の|は|では)?(?:参加)?(?:定員|上限|人数|料金|参加費|費用|締切|日時|開催日|参加方法)/u.test(topic);
    const sought = /(?:参加費|料金|費用)/u.test(intent) ? /料金|参加費|費用/u
      : /開催日|日時/u.test(intent) ? /日時|開催日/u
      : intent === '締切' ? /締切/u : intent === '参加方法' ? /参加方法|申込/u : undefined;
    if (sought && otherField && !sought.test(topic)) continue;
    const revision = /(?:訂正|修正|変更|更新|撤回|取消|取り消|現在は|正しくは|正しい|改定)/u.test(topic);
    if (revision) {
      correcting = Boolean(selected) || direct || correcting;
      selected = undefined;
      ambiguous = false;
      previous = '';
    }
    const inconsistent = /(?:誤り|誤記|間違|誤って|正しくな|無効|ミス|破棄|調整中|未確定|ではありません|だったが|昨年|前回|未定|記載なし|不明|ではな|ではありま|じゃな|取消|取り消|撤回|変更前|後日|[?？])/u.test(topic);
    if (inconsistent || sentence.length > 480) {
      selected = undefined;
      previous = '';
      continue;
    }
    // The original sentence is the evidence. Never promote an old value by
    // cutting off a later correction or the negative end of a sentence.
    const field = topic.replace(/^[※・*\s]+/u, '').replace(/^(?:訂正|修正|変更後|更新後|改定後|現在|正しい)(?:の|は|[：:、]\s*)?/u, '').replace(/^(?:の|は|では|について、|[：:])\s*/u, '');
    const count = /^(?:参加者の?|参加人数の?|参加|参加枠の?|募集の?|受付の?)?(?:定員の?上限|定員|上限|募集人数|人数制限|の上限)(?:は|が|を|：|:|に)?\s*[0-9０-９]+\s*(?:名|人)/u.test(field);
    const amendedCount = correcting && /^(?:(?:訂正|修正)[：:、\s]*)?(?:現在は|正しくは|変更後は)?\s*[0-9０-９]+\s*(?:名|人)(?:です|に変更|に修正|に更新|になりました)?$/u.test(field);
    const supported = capacityQuestion ? count || amendedCount
      : /(?:参加費|料金|費用)/u.test(intent) ? /^(?:料金|参加費|費用)(?:は|が|：|:)?\s*(?:無料|[0-9０-９,]+円)/u.test(field)
      : /(?:開催日|日時)/u.test(intent) ? /^(?:開催|日時).{0,16}\d+(?:月|日|時)/u.test(field)
      : intent === '締切' ? /^締切.{0,10}\d+(?:月|日|時)/u.test(field)
      : intent === '参加方法' ? /^(?:参加方法|参加するには|申込|申し込).*[^\s:：]$/u.test(field)
      : count || amendedCount || /^(?:参加条件|必要|対象者)(?:は|が|:|：)?[^\s:：はが]/u.test(field);
    if (selected && capacityQuestion && quantified && !supported) ambiguous = true;
    const labeled = /^(?:参加(?:定員|人数|条件|費|方法)|開催日)/u.test(field);
    if (supported && (direct || selected || !previous || labeled || previous.startsWith(name) || correcting)) {
      const quote = direct || !previous || !previous.startsWith(name) ? sentence : previous + '。' + sentence;
      if (selected && selected !== quote && !correcting) ambiguous = true;
      selected = quote.length <= 480 ? quote : sentence;
      correcting = false;
    }
    previous = sentence;
  }
  return ambiguous ? undefined : selected;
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
