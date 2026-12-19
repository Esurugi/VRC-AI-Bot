import type { ChatEvent } from '../../ports/chat-search.js';
import type { ChatPersonaPort, ChatPersonaRequest } from '../../ports/chat-persona.js';
import { extractTopicsFromText, sanitizeForExternal } from './domain-dictionary.js';

export const CONTEXT_AGE_MS = 5 * 60_000;
export const CONTEXT_LIMIT = 8;
export const QUESTION_OR_UNCERTAINTY_RE =
  /(?:[？?]|だっけ|なん[？?]?$|かな[？?]?$|自信ない|合ってる|同じ仕様|同じなん|使えるの|落ちるんだろ|どうだった|どうなん|足りる|制限|条件|研究|本当)/u;
const fact = /(?:[?？]|どうな|だっけ|なぜ|教えて|調べて|確認して|知りたい|って何|どのくらい|仕様|自信ない|使えるの)/u;
const reference = /(?:そこ|これ|それ|あれ|こっち|そっち|さっき|その|この|あの件|同じ|続き|例の|どっち|前の|だと|なら|自信ない|結局|どうな)/u;
const greeting = /^(?:おはよ|こんにちは|こんばんは|おやすみ|おつかれ|お疲れ|ありがと|やっほ|ただいま|よろしく|はじめまして)/u;
const social = /(?:揃った|おつかれ|お疲れ|緊張した|終わった|できたよ|無事に|元気[?？]|どう思う|楽しみ|嬉しい|うれしい|好き[?？])/u;
const shift = /^(?:あ[、, ]*)?(?:ところで|話は変わ|話変わ|別件|それはそうと|さて[、, ]|次の話)/u;

export function cleanUtterance(event: ChatEvent) {
  return sanitizeForExternal(event.text).replace(/^ティラピコ(?:さん)?[、,！!：: \s]*/u, '').trim();
}

export function isBoundary(event: ChatEvent): boolean {
  const text = cleanUtterance(event);
  return shift.test(text) || (greeting.test(text) && !fact.test(text)) ||
    /(?:全員揃った|解決した|自己解決|話はここまで)/u.test(text);
}

export type Participation = 'social' | 'fact' | 'silent';

export function participate(event: ChatEvent): Participation {
  const text = cleanUtterance(event);
  const addressed = event.mentionsBot || event.replyToBot;
  if (!addressed && (event.directedToOther || /(?:自己解決|解決しました|もう大丈夫|解決した[！!。])/u.test(text))) {
    return 'silent';
  }
  if (!text) return addressed ? 'fact' : 'silent';
  const namedSubject = extractTopicsFromText(text, event.id).length > 0;
  const asksForFacts = QUESTION_OR_UNCERTAINTY_RE.test(text) || fact.test(text) || /(?:上限|条件|研究|例外|制限|確認|探して|詳細)/u.test(text);
  if (namedSubject && asksForFacts) return 'fact';
  if (!namedSubject && (social.test(text) || (greeting.test(text) && !reference.test(text)))) {
    return addressed ? 'social' : 'silent';
  }
  if (asksForFacts || reference.test(text)) return 'fact';
  return addressed ? 'social' : 'silent';
}

export function continuesTopic(event: ChatEvent): boolean {
  const text = cleanUtterance(event);
  return Boolean(event.replyTo) || (!shift.test(text) && (reference.test(text) ||
    /(?:何個|何時|どこまで|いくつ|戻る|使える|品質|条件|制限|上限|研究|表示と検索)/u.test(text)));
}

export function conversationRequest(trigger: ChatEvent, context: readonly ChatEvent[]): ChatPersonaRequest {
  const history = context.filter(e => !greeting.test(cleanUtterance(trigger)) &&
      e.id !== trigger.id && e.authorClass === 'human')
    .map(e => ({
      role: 'user' as const, content: cleanUtterance(e), timestamp: new Date(e.at).toISOString(),
    }));
  return {
    message: cleanUtterance(trigger), guildId: trigger.guildId, channelId: trigger.channelId,
    userId: trigger.authorId, conversationHistory: history,
  };
}

// A first-time report gives us the occasion, not the speaker's feelings or previous experience.
// Keep a grounded acknowledgement even when the generator adds an invented backstory.
function acknowledge(message: string, text: string): string {
  const occasion = /(?:初(?:めて)?(?:の)?\s*(LT|登壇|発表)|(?:LT|発表)に初挑戦)/iu.exec(message);
  if (!occasion || !/(?:できた|できました|終えた|終わった|話せた|やった|やりきった|してきた)/u.test(message)) {
    return text;
  }
  const subject = occasion[1]?.toUpperCase() ?? '登壇';
  const congrats = /(?:おめでと|やったね)/u.test(text);
  const response = congrats ? 'おめでとう！' : 'おつかれ！';
  const detail = /最後まで話せた/u.test(message) ? ' 最後まで話しきったね。' : '';
  return '初' + subject + '、' + response + detail;
}

export async function saySomething(
  persona: Pick<ChatPersonaPort, 'chat'>,
  request: ChatPersonaRequest,
): Promise<{ text: string } | { error: string }> {
  try {
    const result = await persona.chat(request);
    if (!result.ok) {
      const code = ['rate_limited', 'budget_exhausted', 'config_missing'].includes(result.error)
        ? result.error : 'unavailable';
      return { error: code };
    }
    const text = result.value.reply.trim();
    if (!text || result.value.finishReason !== 'stop' || !/[ぁ-ヿ一-龠]/u.test(text) ||
      /(?:https?:|<[@#]|@(?:everyone|here)|<\/?think|私はAI|言語モデル|ご用件|何かお手伝い)/iu.test(text)) {
      return { error: 'invalid_output' };
    }
    return { text: acknowledge(request.message, text) };
  } catch {
    return { error: 'unavailable' };
  }
}
