import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ChatSearchEngine,
  InMemoryPublishReservationStore,
  type ChatSearchEngineSettings,
  type ChatSearchPorts,
} from '../../src/core/qa/chat-search-engine.js';
import { ChatSearchAnswerAdapter } from '../../src/platform/llm/chat-search-answer-adapter.js';
import type { LlmClient, LlmRequest } from '../../src/platform/llm/ports.js';
import type { ChatPersonaPort } from '../../src/ports/chat-persona.js';
import type {
  ChatEvent,
  ChatSearchTrace,
  DecisionRequest,
  DiscordPublishPayload,
} from '../../src/ports/chat-search.js';
import { Result } from '../../src/shared/types.js';
const GUILD = '100000000000000001';
const CH = '100000000000000010';
const TH = '100000000000000020';
const BOT_ID = '100000000000000999';
const QUEST_URL = 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/';
const PC_URL = 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/#pc-limits';
const QUEST_BODY =
  'On standalone Quest (Android/Mobile), Very Poor avatars are hidden by default; Show Avatar displays them, however mobile PhysBones hard limit remains disabled.';
const QUEST_FOOTNOTE = 'Quest mobile PhysBones component hard limit is not bypassed by Show Avatar';
const PC_BODY =
  'On PC (including Quest Link PCVR), Show Avatar overrides hiding without the Android mobile PhysBones hard limit.';
const PC_FOOTNOTE = 'PCVR Show Avatar does not apply Android/Quest mobile hard component cap';
const QUEST_ANSWER =
  'Quest単体だとShow Avatarを押しても、PhysBonesの上限を超えた分は戻らない仕様だよ。';
const PC_ANSWER =
  'Link経由のPC版ならAndroid/Quest単体のハード上限はかからず、Show Avatarで表示される条件が違うよ。';
type Phase3ChatEvent = ChatEvent & {
  readonly directedToOther?: boolean;
  readonly self?: boolean;
};
type Phase3Ports = ChatSearchPorts & {
  readonly persona?: Pick<ChatPersonaPort, 'chat'>;
};
const SETTINGS: ChatSearchEngineSettings = {
  allowedGuildIds: [GUILD],
  allowedChannelIds: [CH],
  dictRev: 'v2-2026-12-16',
  permissionEpoch: 1,
  cooldownMs: 60_000,
  deadlineMs: 10_000,
  ftsMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
};
function humanEvent(
  at: number,
  id: string,
  authorId: string,
  text: string,
  extra: Partial<Phase3ChatEvent> = {},
): Phase3ChatEvent {
  return {
    at,
    id,
    authorId,
    authorClass: 'human',
    guildId: GUILD,
    channelId: CH,
    threadId: TH,
    version: 1,
    visibility: 'public',
    text,
    ...extra,
  };
}
function modelReply(lastUser: string): string {
  if (lastUser.includes('Quest Link PCVR') || lastUser.includes('without the Android mobile')) {
    return PC_ANSWER;
  }
  if (lastUser.includes('standalone Quest') || lastUser.includes('mobile PhysBones hard limit remains')) {
    return QUEST_ANSWER;
  }
  if (/初めてのLT|初LT/u.test(lastUser)) {
    return '初LTおつかれさま！緊張したみたいだけど、最後まで話せてよかったね。';
  }
  if (/おはよう|こんにちは|こんばんは/u.test(lastUser)) {
    return 'おはよう！';
  }
  return 'うん、そうだね！';
}

interface RunOptions {
  readonly history?: readonly Phase3ChatEvent[];
  readonly trigger: Phase3ChatEvent;
  readonly arrivals?: readonly Phase3ChatEvent[];

}

async function runConversation(options: RunOptions) {
  const delays = { decision: 150, search: 200, reader: 200, llm: 250, publish: 100 };
  let clock = options.trigger.at;
  const observed: Phase3ChatEvent[] = [...(options.history ?? []), options.trigger].sort(
    (a, b) => a.at - b.at,
  );
  const pending = [...(options.arrivals ?? [])].sort((a, b) => a.at - b.at);
  const publishPayloads: DiscordPublishPayload[] = [];
  const llmRequests: Array<{ readonly messages: LlmRequest['messages'] }> = [];
  const decisionRequests: DecisionRequest[] = [];
  const searchQueries: string[] = [];
  const readerUrls: string[] = [];
  const advance = async (ms: number): Promise<void> => {
    clock += Math.max(0, ms);
    while (pending.length > 0 && pending[0]!.at <= clock) observed.push(pending.shift()!);
    await Promise.resolve();
  };
  const nowMs = () => clock;
  const llm: LlmClient = {
    getModel: () => 'mock/chat:free',
    healthCheck: async () => ({ available: true, model: 'mock/chat:free', degraded: false }),
    complete: async (request) => {
      await advance(delays.llm);
      llmRequests.push({ messages: request.messages.map((m) => ({ ...m })) });
      const lastUser = [...request.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      return Result.ok({
        content: modelReply(lastUser),
        model: 'mock/chat:free',
        finishReason: 'stop',
        latencyMs: delays.llm,
      });
    },
  };
  const adapter = new ChatSearchAnswerAdapter(llm, { nowMs });
  const getLatestState: ChatSearchPorts['getLatestState'] = () => ({
    visibility: 'public', sourceDeleted: false, sourceVersion: 1,
    followupsAfterSource: observed.filter(e => e.at > options.trigger.at),
    history: [...observed],
  });
  const ports: Phase3Ports = {
    nowMs,
    getLatestState,
    persona: adapter,
    answer: adapter,
    decision: {
      decide: async (request) => {
        decisionRequests.push(request);
        await advance(delays.decision);
        const pick =
          request.candidates.find((c) => /PhysBones/iu.test(c.entity) && c.platform === 'PC') ??
          request.candidates.find((c) => /PhysBones/iu.test(c.entity)) ??
          request.candidates[0]!;
        return Result.ok({
          route: 'open_fact',
          referent: pick.id,
          focus: 'exception',
          confidence: 0.95,
          provider: 'mock',
          latencyMs: delays.decision,
        });
      },
    },
    fts: { lookup: async () => [] },
    search: {
      search: async (query) => {
        await advance(delays.search);
        searchQueries.push(query.query);
        if (!/PhysBones/iu.test(query.query)) {
          return Result.ok({
            hits: [],
            provider: 'mock-rustxng',
            strictVerified: true,
            latencyMs: delays.search,
          });
        }
        const usePc = /\bPC\b/iu.test(query.query);
        return Result.ok({
          hits: [
            {
              url: usePc ? PC_URL : QUEST_URL,
              title: usePc ? 'Performance Ranks (PC)' : 'Avatar Performance Ranking System',
              snippet: usePc ? 'PC Show Avatar limits.' : 'Quest mobile PhysBones limits.',
            },
          ],
          provider: 'mock-rustxng',
          strictVerified: true,
          latencyMs: delays.search,
        });
      },
    },
    reader: {
      read: async (url) => {
        await advance(delays.reader);
        readerUrls.push(url);
        if (url !== PC_URL && url !== QUEST_URL) return Result.err('fetch_failed');
        const pc = url === PC_URL;
        return Result.ok({
          evidenceId: pc ? 'ev-pc' : 'ev-quest', url,
          title: pc ? 'Performance Ranks (PC)' : 'Avatar Performance Ranking System',
          kind: 'official', excerpt: pc ? PC_BODY : QUEST_BODY,
          footnotes: [pc ? PC_FOOTNOTE : QUEST_FOOTNOTE],
          fetchedAt: '2026-12-16T00:00:00.000Z', fromFts: false, bodyHash: pc ? 'mock-pc' : 'mock-quest',
        });
      },
    },
    reservations: new InMemoryPublishReservationStore(),
    publish: {
      publish: async (payload) => {
        publishPayloads.push(payload);
        await advance(delays.publish);
        return { status: 'sent', messageId: `sent-${clock}`, latencyMs: delays.publish };
      },
    },
  };
  const engine = new ChatSearchEngine(SETTINGS, ports);
  const trace = await engine.process(options.trigger, observed);
  return { trace, publishPayloads, llmRequests, decisionRequests, searchQueries, readerUrls };
}
function assertNoExternalDiscovery(run: Awaited<ReturnType<typeof runConversation>>): void {
  assert.equal(run.decisionRequests.length, 0, 'decision port must not be called');
  assert.equal(run.searchQueries.length, 0, 'search port must not be called');
  assert.equal(run.readerUrls.length, 0, 'reader port must not be called');
  assert.equal(run.trace.calls.J, 0);
  assert.equal(run.trace.calls.W, 0);
  assert.equal(run.trace.calls.R, 0);
  assert.equal(run.trace.calls.FTS, 0);
}
const OLD_TECH_EVENT = humanEvent(
  1000,
  'm_old_tech',
  'uC',
  'QuestでShow Avatar押してもPB上限超えは戻らないんだよね',
);
const OLD_TECH_TERMS = /PhysBones|Show Avatar|Quest|KVキャッシュ|Q4_K_M|llama\.cpp|PB/u;
const PRODUCT_ASK_TERMS = /どの製品|正式名|調べてみる|ご確認/u;
// C1: VRC.01.01 / VRC.01.01-02
test('C1: 初LTの報告には直前の技術談を持ち込まず、ねぎらう短い返事を返す', async () => {
  // 前提: 直前にQuestのPhysBones技術談があり、当人が初LTの感想をメンションで報告する。
  // もし: ティラピコがその発言へ応答するならば: 調べ物や製品名確認をせず、当人への短い言葉を返す。
  // 対応ID: VRC.01.01 / VRC.01.01-02
  const run = await runConversation({
    history: [OLD_TECH_EVENT],
    trigger: humanEvent(
      5000,
      'm_first_lt',
      'uA',
      `<@${BOT_ID}> 初めてのLT、緊張したけど最後まで話せたよ！`,
      { mentionsBot: true },
    ),
  });
  assert.equal(run.trace.action, 'reply', `unexpected action (why=${run.trace.why})`);
  assertNoExternalDiscovery(run);
  assert.equal(run.trace.calls.D, 1);
  const published = run.publishPayloads[0];
  assert.ok(published, 'reply must be published');
  assert.equal(run.trace.replyText, published.content);
  assert.equal(published.channelId, CH);
  assert.equal(published.replyToMessageId, 'm_first_lt');
  assert.deepEqual(published.allowedMentions.parse, []);
  assert.equal(published.allowedMentions.repliedUser, false);
  const reply = published.content;
  assert.match(reply, /おつかれ|お疲れ|おめでとう|やったね|話せた|やりきった/u);
  assert.ok(reply.length > 0 && reply.length <= 120, `reply should be short: ${reply}`);
  assert.match(reply, /[\u3040-\u30ff]/u, 'reply must be natural Japanese');
  assert.doesNotMatch(reply, OLD_TECH_TERMS, `old tech leaked: ${reply}`);
  assert.doesNotMatch(reply, PRODUCT_ASK_TERMS, `product-name ask leaked: ${reply}`);
  assert.ok(!reply.includes('出典') && !reply.includes(QUEST_URL));
  assert.deepEqual(run.trace.sourceUrls, []);
  assert.deepEqual(run.trace.sourceIds, []);
  assert.doesNotMatch(JSON.stringify(run.llmRequests), OLD_TECH_TERMS);
  assert.doesNotMatch(JSON.stringify(run.llmRequests), /取得済み原文抜粋/u);
});
test('C1: 古い技術談の直後の挨拶は以前の製品名確認や検索にせず短く返す', async () => {
  // 前提: 直前にQuestのPhysBones技術談があり、当人が挨拶だけをメンションで送る。
  // もし: ティラピコがその発言へ応答するならば: 古い技術の話へ引き戻さず、今の挨拶に短く返す。
  // 対応ID: VRC.01.01 / VRC.01.01-02
  const run = await runConversation({
    history: [OLD_TECH_EVENT],
    trigger: humanEvent(5000, 'm_greeting', 'uA', `<@${BOT_ID}> おはよう！`, {
      mentionsBot: true,
    }),
  });
  assert.equal(run.trace.action, 'reply', `unexpected action (why=${run.trace.why})`);
  assertNoExternalDiscovery(run);
  assert.equal(run.trace.calls.D, 1);
  const published = run.publishPayloads[0];
  assert.ok(published, 'greeting reply must be published');
  assert.equal(run.trace.replyText, published.content);
  assert.equal(published.replyToMessageId, 'm_greeting');
  assert.deepEqual(published.allowedMentions.parse, []);
  const reply = published.content;
  assert.match(reply, /おはよ/u);
  assert.ok(reply.length > 0 && reply.length <= 120, `reply should be short: ${reply}`);
  assert.match(reply, /[\u3040-\u30ff]/u, 'reply must be natural Japanese');
  assert.doesNotMatch(reply, OLD_TECH_TERMS, `old tech leaked: ${reply}`);
  assert.doesNotMatch(reply, PRODUCT_ASK_TERMS, `product-name ask leaked: ${reply}`);
  assert.ok(!reply.includes('出典') && !reply.includes(QUEST_URL));
  assert.deepEqual(run.trace.sourceUrls, []);
  assert.deepEqual(run.trace.sourceIds, []);
  assert.doesNotMatch(JSON.stringify(run.llmRequests), OLD_TECH_TERMS);
  assert.doesNotMatch(JSON.stringify(run.llmRequests), /取得済み原文抜粋/u);
});
// 保護確認（現行通過）: 挨拶に事実の質問が併記された場合は従来どおり根拠を確かめる。
test('保護確認: 挨拶に具体的な事実の質問が併記されれば根拠と出典を返す', async () => {
  // 前提: 別のKV技術談の後に、挨拶とQuestのPhysBones質問が併記される。
  // もし: ティラピコがその発言へ応答するならば: 挨拶だけで済ませずQuestの根拠を調べて返す。
  // 対応ID: VRC.01.01-02 / VRC.03 / VRC.03.02
  const run = await runConversation({
    history: [humanEvent(1000, 'm_kv', 'uC', 'KVキャッシュ圧縮の研究も最近進んでるよね')],
    trigger: humanEvent(
      5000,
      'm_greet_fact',
      'uA',
      `<@${BOT_ID}> おはよう！QuestでShow Avatar押したらPBも戻るんだっけ？`,
      { mentionsBot: true },
    ),
  });
  assert.equal(run.trace.action, 'reply', `unexpected action (why=${run.trace.why})`);
  const reply = run.trace.replyText ?? '';
  assert.match(reply, /Show Avatar/);
  assert.ok(reply.includes(QUEST_URL));
  assert.doesNotMatch(reply, /KVキャッシュ/u);
  assert.equal(run.trace.calls.W, 1);
  assert.equal(run.trace.calls.R, 1);
  assert.equal(run.trace.calls.F, 1);
  assert.equal(run.trace.calls.D, 1);
  assert.equal(run.publishPayloads.length, 1);
  assert.deepEqual(run.trace.allowedMentions, {
    parse: [],
    repliedUser: false,
    users: [],
    roles: [],
  });
});
function assertPcAnswer(reply: string) {
  const [body, ...references] = reply.split('\n出典: ');
  assert.deepEqual(references, [PC_URL]);
  assert.deepEqual(reply.match(/https?:\/\/\S+/gu), [PC_URL]);
  assert.match(body!, /(?:PC版|PCVR|Link).*(?:上限|制限).*(?:かから|異な|違う)/iu);
}

test('出典の対照。PCの正答を通し、Questだけの回答、誤出典、二重出典を落とす', () => {
  const cited = (body: string, url: string) => body + '\n出典: ' + url;
  assertPcAnswer(cited(PC_ANSWER, PC_URL));
  assert.throws(() => assertPcAnswer(cited(QUEST_ANSWER, PC_URL)), assert.AssertionError);
  assert.throws(() => assertPcAnswer(cited(PC_ANSWER, QUEST_URL)), assert.AssertionError);
  assert.throws(() => assertPcAnswer(cited(cited(PC_ANSWER, QUEST_URL), PC_URL)), assert.AssertionError);
});

// C2: VRC.03.01 / VRC.03.01-01
test('C2: 直前の別話題に紛れた明確な返信と指示語でも、返信先とPCの条件で答える', async () => {
  // 前提: QuestのPhysBones質問とティラピコの回答があり、直前に無関係なKV技術談が挟まる。
  // もし: 当人が回答へ「これ、PCだとどうなるの？」と返信するならば: 返信先の話題をPC条件で補い、KVを混ぜずにPCの根拠を返す。
  // 対応ID: VRC.03.01 / VRC.03.01-01
  const run = await runConversation({
    history: [
      humanEvent(1000, 'm_q', 'uA', 'QuestでShow Avatar押せばPBも戻るんだっけ？'),
      { ...humanEvent(1700, 'm_bot_answer', BOT_ID, QUEST_ANSWER), authorClass: 'bot', self: true },
      humanEvent(2200, 'm_kv_tangent', 'uC', 'KVキャッシュ圧縮の研究も最近進んでるよね'),
    ],
    trigger: humanEvent(
      3000,
      'm_reply_pc',
      'uA',
      `<@${BOT_ID}> これ、PCだとどうなるの？`,
      { mentionsBot: true, replyToBot: true, replyTo: 'm_bot_answer' },
    ),
  });
  assert.equal(run.trace.action, 'reply', `unexpected action (why=${run.trace.why})`);
  const reply = run.trace.replyText ?? '';
  assertPcAnswer(reply);
  assert.deepEqual(run.trace.sourceUrls, [PC_URL]);
  assert.ok((run.trace.compiledQuery ?? '').match(/\bPC\b/iu), `query must target PC: ${run.trace.compiledQuery}`);
  assert.equal(run.searchQueries.length, 1);
  assert.match(run.searchQueries[0]!, /\bPC\b/iu);
  assert.deepEqual(run.readerUrls, [PC_URL]);
  assert.ok((run.trace.sourceUrls ?? []).includes(PC_URL));
  assert.doesNotMatch(reply, /KVキャッシュ|KV圧縮/u);
  for (const req of run.llmRequests) {
    assert.doesNotMatch(JSON.stringify(req.messages), /KVキャッシュ/u);
  }
});
test('C2: 指示語の疑問でも本人が直前に訂正した最新条件（PC）を優先する', async () => {
  // 前提: 当人がQuest条件で質問した直後、同じ本人が「今PC版だった」と条件を訂正する。
  // もし: その後に「さっきのやつ、結局どうなるの？」とメンションで尋ねるならば: 古いQuestではなく最新のPC条件で根拠を返す。
  // 対応ID: VRC.03.01 / VRC.03.01-01
  const run = await runConversation({
    history: [
      humanEvent(1000, 'm_q_quest', 'uA', 'QuestでShow Avatar押せばPBも戻るんだっけ？'),
      humanEvent(1600, 'm_correction_pc', 'uA', 'ごめん、今PC版だった。さっきの質問の条件はそっちで見て'),
    ],
    trigger: humanEvent(
      3000,
      'm_followup_correction',
      'uA',
      `<@${BOT_ID}> さっきのやつ、結局どうなるの？`,
      { mentionsBot: true },
    ),
  });
  assert.equal(run.trace.action, 'reply', `unexpected action (why=${run.trace.why})`);
  const reply = run.trace.replyText ?? '';
  assertPcAnswer(reply);
  assert.deepEqual(run.trace.sourceUrls, [PC_URL]);
  assert.ok((run.trace.compiledQuery ?? '').match(/\bPC\b/iu), `query must target PC: ${run.trace.compiledQuery}`);
  assert.equal(run.searchQueries.length, 1);
  assert.match(run.searchQueries[0]!, /\bPC\b/iu);
  assert.deepEqual(run.readerUrls, [PC_URL]);
});
// C3: VRC.01.02 / VRC.01.02-01 / VRC.01.02-02
test('C3: 人宛の明示メンションには呼ばれていないので黙る', async () => {
  // 前提: 別の人へ明示メンションしたQuestのPhysBones質問が流れてくる（当Botへの呼びかけはない）。
  // もし: ティラピコがその発言を処理するならば: 判断も検索も送信もせず黙る。
  // 対応ID: VRC.01.02 / VRC.01.02-01 / VRC.01.02-02
  const run = await runConversation({
    trigger: humanEvent(
      2000,
      'm_to_other',
      'uA',
      '<@100000000000000098> QuestでShow Avatar押したらPBって戻るんだっけ？',
      { directedToOther: true },
    ),
  });
  assert.equal(run.trace.action, 'silent');
  assertNoExternalDiscovery(run);
  assert.equal(run.trace.calls.F, 0);
  assert.equal(run.trace.calls.D, 0);
  assert.equal(run.publishPayloads.length, 0);
});
test('C3: 呼びかけなしの単なる節目には黙る', async () => {
  // 前提: Questの技術談の後、初LTが無事に終わったかを確認するだけの節目発言が流れる。
  // もし: ティラピコが呼びかけなしでその発言を処理するならば: 事実の疑問として扱わず、外部へ出ず黙る。
  // 対応ID: VRC.01.02 / VRC.01.02-01 / VRC.01.02-02
  const run = await runConversation({
    history: [
      humanEvent(1000, 'm_old_statement', 'uC', 'QuestでShow Avatar押してもPB上限超えは戻らないんだよね'),
    ],
    trigger: humanEvent(3000, 'm_milestone', 'uB', '初LT、みんなおつかれさま！無事に終わった？'),
  });
  assert.equal(run.trace.action, 'silent');
  assertNoExternalDiscovery(run);
  assert.equal(run.trace.calls.F, 0);
  assert.equal(run.trace.calls.D, 0);
  assert.equal(run.publishPayloads.length, 0);
  assert.equal(run.llmRequests.length, 0);
});
test('C3: 先着した人の自然な回答があれば重複して送信しない', async () => {
  // 前提: 呼びかけなしのQuestのPhysBones質問へ、別の人が先に自然な言葉で回答を返す。
  // もし: ティラピコの処理中にその回答が届くならば: 解決済みとして送信を取り消す。
  // 対応ID: VRC.01.02 / VRC.01.02-01 / VRC.01.02-02
  const source = humanEvent(1000, 'm_ambient_q', 'uA', 'QuestでShow Avatar押せばPBも戻るんだっけ？');
  const answer = humanEvent(
    1250,
    'm_human_answer',
    'uB',
    'Quest単体のShow Avatarだと、PhysBonesは8個までなら動くみたい',
  );
  const run = await runConversation({ trigger: source, arrivals: [answer] });
  assert.equal(run.trace.action, 'silent');
  assert.match(run.trace.why, /human_answered|resolved/u);
  assert.equal(run.trace.calls.D, 0);
  assert.equal(run.publishPayloads.length, 0);
});
// 保護確認（現行通過）: VRC.01.02 の既存保護（相づち・明示返信による先着解決）。
test('保護確認: 相づちや明らかな節目は呼びかけなしでは外部へ出さず黙る', async () => {
  // 前提: Questの技術談の後、呼びかけのない明らかな節目の一言が流れる。
  // もし: ティラピコがその発言を処理するならば: 外部呼び出しをせず黙る。
  // 対応ID: VRC.01.02-01 / VRC.01.02-02
  const run = await runConversation({
    history: [
      humanEvent(1000, 'm_old_statement', 'uC', 'QuestでShow Avatar押してもPB上限超えは戻らないんだよね'),
    ],
    trigger: humanEvent(3000, 'm_plain_milestone', 'uB', '初LT、無事に終わったー！'),
  });
  assert.equal(run.trace.action, 'silent');
  assertNoExternalDiscovery(run);
  assert.equal(run.trace.calls.D, 0);
  assert.equal(run.publishPayloads.length, 0);
});
test('保護確認: 返信先を明示した先着回答があれば重複して答えず送信を取り消す', async () => {
  // 前提: 呼びかけなしのQuestのPhysBones質問へ、別の人が返信先を明示して回答を返す。
  // もし: ティラピコの処理中にその回答が届くならば: 先着解決として送信を取り消す。
  // 対応ID: VRC.01.02-01
  const source = humanEvent(1000, 'm_ambient_q2', 'uA', 'QuestでShow Avatar押せばPBも戻るんだっけ？');
  const answer = humanEvent(
    1250,
    'm_human_reply_answer',
    'uB',
    'Quest単体だとPhysBonesのコンポーネント上限超えてる分はShow Avatar押しても戻らないよ、公式に書いてある',
    { replyTo: 'm_ambient_q2' },
  );
  const run = await runConversation({ trigger: source, arrivals: [answer] });
  assert.equal(run.trace.action, 'silent');
  assert.equal(run.trace.why, 'human_answered');
  assert.equal(run.trace.calls.D, 0);
  assert.equal(run.publishPayloads.length, 0);
});
