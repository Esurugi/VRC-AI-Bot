import { cleanUtterance } from './conversation.js';
import type { ChatEvent, TopicCandidate, VisibleFtsPort } from '../../ports/chat-search.js';

export function articleSubject(text: string) {
  const normalized = text.replace(/^(?:前に|以前|さっき)?(?:貼った|共有した|保存した|紹介した|教えてくれた)?/u, '');
  const m = /^(.{2,64}?)(?:の|って)[、,\s]*(記事|資料|ページ|リンク|案内|定員|上限|参加条件|条件|人数|参加費|料金|費用|締切|日時|開催日|参加方法|何人|何名)/u.exec(normalized);
  if (!m?.[1] || !m[2]) return;
  const name = m[1].trim().replace(/^[「『]|[」』]$/gu, '');
  if (!/[ぁ-ヿ一-龠]/u.test(name) || /^(?:さっき|前|例|あれ|これ|それ|こっち|あっち|そっち|この|あの|その|あそこ|どれ)/u.test(name)) return;
  const rest = normalized.slice(m[1].length);
  const intent = /(?:参加条件|定員|上限|人数|何人|何名|参加費|料金|費用|締切|日時|開催日|参加方法|条件)/u.exec(rest)?.[0] ?? m[2];
  const reference = /^(?:記事|資料|ページ|リンク|案内)$/u.test(intent);
  return { name, reference, intent };
}

// Use a reference only if the binder already established that it is in this public conversation.
export function articleForQuestion(
  event: ChatEvent, sources: readonly ChatEvent[], candidates: readonly TopicCandidate[],
  port: VisibleFtsPort, now: number, maxAge: number,
) {
  const directTopic = candidates.some(c => c.sourceMessageId === event.id);
  const text = cleanUtterance(event);
  const named = articleSubject(text);
  // A product token can be just one word in a longer event name.
  if (directTopic && (!named || !/[一-龠ァ-ヿ]/u.test(named.name))) return;
  const parent = named ? undefined : sources.find(e => e.id === event.replyTo);
  const referenced = parent && articleSubject(cleanUtterance(parent));
  const focus = /^(?:それの|その|この記事の|この|そこの)?(上限|人数|何人|何名|定員|参加条件|参加費|開催日|料金|参加方法)/u.exec(text);
  if (!named && !(referenced && focus)) return;
  const query = named ? event : { ...event, text: referenced!.name + 'の' + focus![1] };
  const saved = port.findArticle?.(query, now, maxAge);
  if (directTopic && !saved && !/(?:会|大会|講座|教室|研修|セミナー|ワークショップ|イベント|フェス)$/u.test(named!.name)) return;
  return { saved, sources: parent ? [event, parent] : [event] };
}

export function unavailableArticle(entity: string, message: string) {
  const focus = /参加条件|上限|定員|人数|参加費|開催日|参加方法|料金/u.exec(message)?.[0] ?? '条件';
  return entity + 'の' + focus + 'は、今の資料では確認できなかったよ。';
}
