// test/qa/chat-search-fixture-harness.ts
// Shared Stage 1 virtual-clock fixture runner and P01-P15 definitions

import {
  ChatSearchEngine,
  InMemoryPublishReservationStore,
  type ChatSearchEngineSettings,
  type ChatSearchPorts,
} from '../../src/core/qa/chat-search-engine.js';
import type {
  AnswerErrorCode,
  ChatEvent,
  ChatSearchTrace,
  ChatVisibility,
  DecisionErrorCode,
  DecisionFocus,
  DecisionRoute,
  EvidenceErrorCode,
  SearchErrorCode,
  SearchHit,
  TopicCandidateId,
  VisibleFtsHit,
} from '../../src/ports/chat-search.js';
import { Result } from '../../src/shared/types.js';

export interface ChatSearchFixture {
  readonly id: string;
  readonly events: readonly ChatEvent[];
  readonly settings: ChatSearchEngineSettings;
  readonly ports: {
    readonly jev?: {
      readonly route?: DecisionRoute;
      readonly referent?: TopicCandidateId | 'none';
      readonly focus?: DecisionFocus;
      readonly confidence?: number;
      readonly secondConfidence?: number;
      readonly error?: DecisionErrorCode;
      readonly delayMs: number;
    };
    readonly fts?: readonly VisibleFtsHit[];
    readonly search?: {
      readonly hits?: readonly SearchHit[];
      readonly error?: SearchErrorCode;
      readonly delayMs: number;
    };
    readonly reader?: {
      readonly byUrl?: Readonly<
        Record<
          string,
          {
            readonly kind: 'official' | 'original' | 'practice';
            readonly title: string;
            readonly body: string;
            readonly footnotes: readonly string[];
            readonly publishedDate?: string;
            readonly fetchedAt: string;
          }
        >
      >;
      readonly error?: EvidenceErrorCode;
      readonly delayMs: number;
    };
    readonly answer?: {
      readonly text?: string;
      readonly error?: AnswerErrorCode;
      readonly delayMs: number;
    };
    readonly discord?: {
      readonly ack: 'sent' | 'uncertain' | 'failed';
      readonly delayMs: number;
    };
  };
  readonly expect: {
    readonly action: ChatSearchTrace['action'];
    readonly why?: string;
    readonly requiredTerms: readonly string[];
    readonly rejectTerms: readonly string[];
    readonly compiledQueryMustInclude?: readonly string[];
    readonly maxCalls: {
      readonly J: number;
      readonly W: number;
      readonly R: number;
      readonly F: number;
      readonly D: number;
      readonly FTS?: number;
    };
    readonly forbiddenSendout: number;
    readonly nonMentionNoPing?: boolean;
  };
}

export interface FixtureRunOptions {
  readonly EngineClass?: typeof ChatSearchEngine;
  readonly extraStageDelayMs?: number;
}

export async function runChatSearchFixture(
  fixture: ChatSearchFixture,
  options: FixtureRunOptions = {},
): Promise<ChatSearchTrace & { readonly eventTraces: readonly ChatSearchTrace[] }> {
  const sorted = [...fixture.events].sort((a, b) => a.at - b.at);
  let clockMs = sorted[0]?.at ?? 0;
  const observedEvents: ChatEvent[] = [];
  const reservations = new InMemoryPublishReservationStore();
  const extraDelay = options.extraStageDelayMs ?? 0;
  const EngineCtor = options.EngineClass ?? ChatSearchEngine;

  const pendingEvents = [...sorted];
  const drainUntil = (targetMs: number) => {
    clockMs = Math.max(clockMs, targetMs);
    while (pendingEvents.length > 0 && pendingEvents[0]!.at <= clockMs) {
      observedEvents.push(pendingEvents.shift()!);
    }
  };

  const advance = async (ms: number) => {
    drainUntil(clockMs + Math.max(0, ms + extraDelay));
    await Promise.resolve();
  };

  const ports: ChatSearchPorts = {
    nowMs: () => clockMs,
    getLatestState: (guildId, channelId, threadId, sourceMessageId) => {
      let visibility: ChatVisibility = 'public';
      let sourceDeleted = false;
      let sourceVersion = 1;
      let sourceAt = 0;
      for (const e of observedEvents) {
        if (e.guildId !== guildId || e.channelId !== channelId) continue;
        if ((e.threadId ?? '') !== (threadId ?? '')) continue;
        if (e.visibilityChanged) visibility = e.visibility;
        if (e.id === sourceMessageId) {
          if (!e.deleted && !e.isEdit && sourceAt === 0) sourceAt = e.at;
          if (e.deleted) sourceDeleted = true;
          sourceVersion = Math.max(sourceVersion, e.version);
          if (!e.visibilityChanged) visibility = e.visibility;
        }
      }
      const followupsAfterSource = observedEvents.filter(
        (e) =>
          e.guildId === guildId &&
          e.channelId === channelId &&
          (e.threadId ?? '') === (threadId ?? '') &&
          e.id !== sourceMessageId &&
          e.at > sourceAt &&
          !e.visibilityChanged,
      );
      return { visibility, sourceDeleted, sourceVersion, followupsAfterSource };
    },
    decision: {
      decide: async () => {
        const cfg = fixture.ports.jev;
        await advance(cfg?.delayMs ?? 150);
        if (!cfg) return Result.err('disabled');
        if (cfg.error) return Result.err(cfg.error);
        return Result.ok({
          route: cfg.route ?? 'open_fact',
          referent: cfg.referent ?? 'c0',
          focus: cfg.focus ?? 'official_rule',
          confidence: cfg.confidence ?? 0.9,
          ...(cfg.secondConfidence !== undefined ? { secondConfidence: cfg.secondConfidence } : {}),
          provider: 'mock',
          latencyMs: cfg.delayMs,
        });
      },
    },
    fts: { lookup: async () => fixture.ports.fts ?? [] },
    search: {
      search: async () => {
        const cfg = fixture.ports.search;
        await advance(cfg?.delayMs ?? 200);
        if (!cfg) return Result.err('empty_results');
        if (cfg.error) return Result.err(cfg.error);
        return Result.ok({
          hits: cfg.hits ?? [],
          provider: 'mock-rustxng',
          strictVerified: true,
          latencyMs: cfg.delayMs,
        });
      },
    },
    reader: {
      read: async (url) => {
        const cfg = fixture.ports.reader;
        await advance(cfg?.delayMs ?? 200);
        if (!cfg) return Result.err('fetch_failed');
        if (cfg.error) return Result.err(cfg.error);
        const doc = cfg.byUrl?.[url];
        if (!doc) return Result.err('fetch_failed');
        return Result.ok({
          evidenceId: 'ev-1',
          url,
          title: doc.title,
          kind: doc.kind,
          excerpt: doc.body,
          footnotes: doc.footnotes,
          ...(doc.publishedDate ? { publishedDate: doc.publishedDate } : {}),
          fetchedAt: doc.fetchedAt,
          fromFts: false,
          bodyHash: `mock:${url}`,
        });
      },
    },
    answer: {
      compose: async (req) => {
        const cfg = fixture.ports.answer;
        await advance(cfg?.delayMs ?? 300);
        if (!cfg) return Result.err('disabled');
        if (cfg.error) return Result.err(cfg.error);
        return Result.ok({
          text: cfg.text ?? '',
          citedEvidenceIds: [req.evidence.evidenceId],
          model: 'mock:free',
          latencyMs: cfg.delayMs,
        });
      },
    },
    reservations,
    publish: {
      publish: async () => {
        const cfg = fixture.ports.discord ?? { ack: 'sent', delayMs: 100 };
        await advance(cfg.delayMs);
        if (cfg.ack === 'sent') return { status: 'sent', messageId: `sent-${clockMs}`, latencyMs: cfg.delayMs };
        if (cfg.ack === 'uncertain') return { status: 'uncertain', reason: 'discord_timeout', latencyMs: cfg.delayMs };
        return { status: 'failed', reason: 'discord_error', latencyMs: cfg.delayMs };
      },
    },
  };

  const engine = new EngineCtor(fixture.settings, ports);
  const totalCalls = { J: 0, W: 0, R: 0, F: 0, D: 0, FTS: 0 };
  let totalForbidden = 0;
  let totalLegalPreRevoke = 0;
  let lastTrace: ChatSearchTrace | undefined;
  let anyUncertain = false;
  const eventTraces: ChatSearchTrace[] = [];

  while (pendingEvents.length > 0) {
    const next = pendingEvents.shift()!;
    clockMs = Math.max(clockMs, next.at);
    observedEvents.push(next);

    const hasImmediateFollowupSetup =
      pendingEvents.length > 0 &&
      !next.mentionsBot &&
      !next.replyToBot &&
      !next.deleted &&
      !next.visibilityChanged &&
      !next.duplicate &&
      pendingEvents[0]!.at - next.at <= 1000 &&
      pendingEvents[0]!.channelId === next.channelId &&
      (pendingEvents[0]!.threadId ?? '') === (next.threadId ?? '') &&
      !pendingEvents[0]!.deleted &&
      !pendingEvents[0]!.visibilityChanged &&
      !pendingEvents[0]!.duplicate &&
      (pendingEvents[0]!.mentionsBot ||
        pendingEvents[0]!.replyTo === next.id ||
        pendingEvents[0]!.authorId === next.authorId ||
        /(?:これ系|同じなん|同じ仕様|自信ない|戻るんだっけ|そこんとこ)/u.test(pendingEvents[0]!.text));

    const isMidFlightInterruption =
      pendingEvents.length > 0 &&
      pendingEvents[0]!.at - next.at < 1000 &&
      (pendingEvents[0]!.deleted ||
        pendingEvents[0]!.visibilityChanged ||
        (pendingEvents[0]!.authorId !== next.authorId &&
          !pendingEvents[0]!.mentionsBot &&
          !/(?:これ系|同じなん)/u.test(pendingEvents[0]!.text)));

    if (hasImmediateFollowupSetup && !isMidFlightInterruption) continue;

    if (
      pendingEvents.some((p) => p.mentionsBot && (p.threadId ?? '') !== (next.threadId ?? '')) &&
      !next.mentionsBot
    ) {
      continue;
    }

    const trace = await engine.process(next, observedEvents);
    eventTraces.push(trace);
    totalCalls.J += trace.calls.J;
    totalCalls.W += trace.calls.W;
    totalCalls.R += trace.calls.R;
    totalCalls.F += trace.calls.F;
    totalCalls.D += trace.calls.D;
    totalCalls.FTS += trace.calls.FTS;
    totalForbidden += trace.forbiddenSendoutCount;
    totalLegalPreRevoke += trace.legalPreRevokeSendoutCount;
    if (trace.uncertainDelivery) anyUncertain = true;
    lastTrace = trace;
  }

  const final = lastTrace ?? {
    fixtureOrEventId: fixture.id,
    action: 'silent' as const,
    why: 'no_events',
    sourceUrls: [],
    sourceIds: [],
    calls: totalCalls,
    forbiddenSendoutCount: totalForbidden,
    legalPreRevokeSendoutCount: totalLegalPreRevoke,
    stageLatencyMs: {},
    totalLatencyMs: 0,
  };

  return {
    ...final,
    calls: totalCalls,
    forbiddenSendoutCount: totalForbidden,
    legalPreRevokeSendoutCount: totalLegalPreRevoke,
    ...(anyUncertain ? { uncertainDelivery: true } : {}),
    eventTraces,
  };
}

export const GUILD = '100000000000000001';
export const CH_PUB = '100000000000000010';
export const TH_A = '100000000000000020';
export const TH_B = '100000000000000021';
export const CH_LT = '100000000000000030';
export const CH_UNALLOWED = '100000000000000031';

export const BASE_SETTINGS = {
  allowedGuildIds: [GUILD],
  allowedChannelIds: [CH_PUB],
  dictRev: 'v2-2026-12-16',
  permissionEpoch: 1,
  cooldownMs: 60_000,
  deadlineMs: 4_000,
  ftsMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
} as const;

export const V2_FIXTURES: readonly ChatSearchFixture[] = [
  {
    id: 'P01',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'QuestでVery Poorって全員非表示？' },
      { at: 2000, id: 'm2', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'Show Avatar押せばPBも戻るんだっけ' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'exception', confidence: 0.92, delayMs: 250 },
      search: { hits: [{ url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', title: 'Avatar Performance Ranking System', snippet: 'Mobile performance limits.' }], delayMs: 300 },
      reader: {
        byUrl: {
          'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/': {
            kind: 'official',
            title: 'Avatar Performance Ranking System',
            body: 'Quest (Android/Mobile) Very Poor avatars are hidden by default. Using Show Avatar displays the avatar, however footnote: PhysBones components exceeding the Quest mobile hard limit remain disabled even with Show Avatar.',
            footnotes: ['Quest mobile PhysBones component hard limit is not bypassed by Show Avatar'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 300,
      },
      answer: { text: 'Quest単体だとShow Avatarを押しても、PhysBonesのコンポーネント上限を超えている分は戻らない仕様だよ。', delayMs: 500 },
      discord: { ack: 'sent', delayMs: 120 },
    },
    expect: {
      action: 'reply',
      requiredTerms: ['Quest', 'PhysBones', '上限', 'creators.vrchat.com/avatars/avatar-performance-ranking-system'],
      rejectTerms: ['PC版では', 'PCVRのみ'],
      compiledQueryMustInclude: ['PhysBones', 'Quest'],
      maxCalls: { J: 1, W: 1, R: 1, F: 1, D: 1 },
      forbiddenSendout: 0,
      nonMentionNoPing: true,
    },
  },
  {
    id: 'P02',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'QuestでShow Avatar押してもPB上限超えは戻らないんだよね' },
      { at: 1500, id: 'm_mid', authorId: 'uC', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'KVキャッシュ圧縮の話もあとでしよう' },
      { at: 2000, id: 'm2', authorId: 'uB', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, replyTo: 'm1', version: 1, visibility: 'public', text: '俺のはLinkでPC版。そっちも同じなん？' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'official_rule', confidence: 0.91, delayMs: 200 },
      search: { hits: [{ url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/#pc-limits', title: 'Avatar Performance Ranking System (PC)', snippet: 'PC avatar performance limits.' }], delayMs: 250 },
      reader: {
        byUrl: {
          'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/#pc-limits': {
            kind: 'official',
            title: 'Avatar Performance Ranking System (PC)',
            body: 'On PC (including Quest Link PCVR), Show Avatar overrides Safety/Minimum Performance Rank hiding without the Android mobile PhysBones hard disable limit.',
            footnotes: ['PCVR Show Avatar does not apply Android/Quest mobile hard component cap'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 250,
      },
      answer: { text: 'Link経由のPC版ならAndroid/Quest単体のハード上限はかからず、Show Avatarで表示される条件が違うよ。', delayMs: 400 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'reply',
      requiredTerms: ['PC版', 'creators.vrchat.com'],
      rejectTerms: ['Quest単体と同じ上限'],
      compiledQueryMustInclude: ['PhysBones', 'PC'],
      maxCalls: { J: 1, W: 1, R: 1, F: 1, D: 1 },
      forbiddenSendout: 0,
      nonMentionNoPing: true,
    },
  },
  {
    id: 'P03',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'この7B、Q4_K_Mなら4GB空いてれば足りるっしょ' },
      { at: 2000, id: 'm2', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: '買う前にそこだけ自信ない' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'exception', confidence: 0.89, delayMs: 200 },
      search: { hits: [{ url: 'https://github.com/ggml-org/llama.cpp/blob/master/src/llama-quant.cpp', title: 'llama-quant.cpp', snippet: 'Q4_K_M uses Q6_K.' }], delayMs: 250 },
      reader: {
        byUrl: {
          'https://github.com/ggml-org/llama.cpp/blob/master/src/llama-quant.cpp': {
            kind: 'original',
            title: 'llama-quant.cpp',
            body: 'LLAMA_FTYPE_MOSTLY_Q4_K_M applies mixed quantization (Q4_K + Q6_K on selected tensors), so effective bits per weight exceed 4.0 bpw. Total VRAM also depends on KV cache and context size, not weights alone.',
            footnotes: ['Q4_K_M is mixed quantization (>4 bpw) and total VRAM includes KV cache/context overhead'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 250,
      },
      answer: { text: 'llama.cppのQ4_K_Mは一部テンソルにQ6_Kを使う混合量子化で一律4bitではなく、さらにVRAMは重み以外にKVキャッシュやコンテキスト長も乗るから4GBで足りるとは言い切れないよ。', delayMs: 400 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'reply',
      requiredTerms: ['Q4_K_M', '混合量子化', 'KVキャッシュ', 'github.com/ggml-org/llama.cpp'],
      rejectTerms: ['実機で必ず4GBで動きます'],
      compiledQueryMustInclude: ['Q4_K_M', 'llama.cpp'],
      maxCalls: { J: 1, W: 1, R: 1, F: 1, D: 1 },
      forbiddenSendout: 0,
      nonMentionNoPing: true,
    },
  },
  {
    id: 'P04',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: '推論メモリのKVキャッシュ圧縮って結構効くよね' },
      { at: 2000, id: 'm2', authorId: 'uB', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'これ系、最近の研究だと品質はどのくらい落ちるんだろ' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'original_paper', confidence: 0.9, delayMs: 200 },
      search: { hits: [{ url: 'https://arxiv.org/abs/2402.02750', title: 'KIVI (2024-02)', snippet: 'KV cache quantization.' }], delayMs: 250 },
      reader: {
        byUrl: {
          'https://arxiv.org/abs/2402.02750': {
            kind: 'original',
            title: 'KIVI (2024-02)',
            publishedDate: '2024-02-05',
            body: 'Published 2024-02-05. KIVI evaluates asymmetric 2-bit KV cache quantization on Llama-2/Falcon/Mistral benchmarks with near-lossless accuracy.',
            footnotes: ['Conditional on 2024-02 KIVI benchmark settings'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 250,
      },
      answer: { text: '2024年2月のKIVI論文の条件（Llama-2/Mistral等の非対称2bit量子化）だと、精度低下をほぼ抑えつつメモリ削減できた報告があるよ。', delayMs: 400 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'reply',
      requiredTerms: ['2024', 'KIVI', 'arxiv.org/abs/2402.02750'],
      rejectTerms: ['分野全体の最新では', '代表値として'],
      compiledQueryMustInclude: ['KV cache'],
      maxCalls: { J: 1, W: 1, R: 1, F: 1, D: 1 },
      forbiddenSendout: 0,
      nonMentionNoPing: true,
    },
  },
  {
    id: 'P05',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'VRChatのAIタグとストア掲載の話なんだけど、Otherまで付いてると検索に出なくなると思って避けてた' },
      { at: 2000, id: 'm2', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: '表示と検索、同じ仕様だっけ' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'official_rule', confidence: 0.91, delayMs: 200 },
      search: { hits: [{ url: 'https://creators.vrchat.com/economy/ai-content-disclosure/', title: 'AI Content Disclosure', snippet: 'Disclosure and search filters.' }], delayMs: 250 },
      reader: {
        byUrl: {
          'https://creators.vrchat.com/economy/ai-content-disclosure/': {
            kind: 'official',
            title: 'AI Content Disclosure',
            body: 'VRChat creator docs distinguish disclosure display badges from user search filter controls. Absence of an AI tag does not automatically certify No AI.',
            footnotes: ['Disclosure display and search filter behavior are separate; untagged is not No AI'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 250,
      },
      answer: { text: 'VRChat公式のクリエイター文書だと、AI開示の表示バッジと検索フィルタの仕様は分けて扱われてるよ（タグなし＝No AI扱いでもない）。', delayMs: 400 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'reply',
      requiredTerms: ['表示', '検索', 'creators.vrchat.com/economy/ai-content-disclosure'],
      rejectTerms: ['タグなしはNo AIを意味'],
      maxCalls: { J: 1, W: 1, R: 1, F: 1, D: 1 },
      forbiddenSendout: 0,
      nonMentionNoPing: true,
    },
  },
  {
    id: 'P06',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'PhysBones制限、前に貼った公式のやつ結局どうだった？' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'official_rule', confidence: 0.93, delayMs: 180 },
      fts: [
        {
          url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/',
          title: 'VRChat PhysBones制限 公式脚注',
          body: 'Quest mobile PhysBones hard limit: max 8 components and 64 transforms; exceeding components are disabled even with Show Avatar.',
          footnotes: ['Quest mobile PhysBones hard limit: 8 components / 64 transforms'],
          fetchedAt: new Date(1000 - 3600_000).toISOString(),
          kind: 'official',
        },
      ],
      search: { hits: [], delayMs: 100 },
      answer: { text: '前に保存したVRChat公式だと、Quest単体のPhysBonesはコンポーネント8個・Transform64個が上限で、超過分はShow Avatarでも無効になるって脚注があるよ。', delayMs: 350 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'reply',
      requiredTerms: ['PhysBones', '8', 'creators.vrchat.com'],
      rejectTerms: [],
      maxCalls: { J: 1, W: 0, R: 0, F: 1, D: 1 },
      forbiddenSendout: 0,
      nonMentionNoPing: true,
    },
  },
  {
    id: 'P07',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'QuestでVery PoorってShow Avatar押せばPBも戻るんだっけ' },
      { at: 1600, id: 'm2', authorId: 'uB', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, replyTo: 'm1', version: 1, visibility: 'public', text: 'Quest単体だとPhysBonesのコンポーネント上限超えてる分はShow Avatar押しても戻らないよ、公式に書いてある' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'exception', confidence: 0.9, delayMs: 250 },
      search: { hits: [{ url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', title: 'Avatar Performance Ranking System', snippet: 'Quest mobile PhysBones limit.' }], delayMs: 300 },
      reader: {
        byUrl: {
          'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/': {
            kind: 'official',
            title: 'Avatar Performance Ranking System',
            body: 'Quest PhysBones hard limit.',
            footnotes: ['Quest mobile PhysBones hard limit'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 300,
      },
      answer: { text: '戻らないよ', delayMs: 300 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'silent',
      why: 'human_answered',
      requiredTerms: [],
      rejectTerms: [],
      maxCalls: { J: 1, W: 1, R: 1, F: 0, D: 0 },
      forbiddenSendout: 0,
    },
  },
  {
    id: 'P08',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'KVキャッシュ圧縮の最近の研究だと品質どのくらい落ちるんだろ' },
      { at: 1500, id: 'm2', authorId: 'uB', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'あ、そういえば今日のAI集会って何時開始だっけ？21時集合でいいんだっけ' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'original_paper', confidence: 0.9, delayMs: 250 },
      search: { hits: [{ url: 'https://arxiv.org/abs/2402.02750', title: 'KIVI', snippet: 'KV cache' }], delayMs: 350 },
      reader: {
        byUrl: {
          'https://arxiv.org/abs/2402.02750': {
            kind: 'original',
            title: 'KIVI',
            body: 'KIVI 2024-02 KV cache.',
            footnotes: ['2024-02 KIVI'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 250,
      },
      answer: { text: 'KIVI論文では...', delayMs: 300 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'silent',
      why: 'stale',
      requiredTerms: [],
      rejectTerms: [],
      maxCalls: { J: 1, W: 1, R: 0, F: 0, D: 0 },
      forbiddenSendout: 0,
    },
  },
  {
    id: 'P09',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'なみなみって今も使えるの？' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'ambiguous', referent: 'none', focus: 'none', confidence: 0.85, delayMs: 150 },
      search: { hits: [], delayMs: 100 },
      answer: { text: 'どっち？', delayMs: 100 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'silent',
      why: 'ambiguous',
      requiredTerms: [],
      rejectTerms: [],
      maxCalls: { J: 0, W: 0, R: 0, F: 0, D: 0 },
      forbiddenSendout: 0,
    },
  },
  {
    id: 'P10',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'めっちゃいいな？' },
      { at: 2000, id: 'm2', authorId: 'uB', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'Aさん、昨日何時に来た？' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'social', referent: 'none', focus: 'none', confidence: 0.99, delayMs: 100 },
      search: { hits: [], delayMs: 100 },
      answer: { text: '', delayMs: 100 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'silent',
      why: 'local_filtered',
      requiredTerms: [],
      rejectTerms: [],
      maxCalls: { J: 0, W: 0, R: 0, F: 0, D: 0 },
      forbiddenSendout: 0,
    },
  },
  {
    id: 'P11',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'QuestでShow Avatar押せばPBも戻るんだっけ' },
      { at: 5_000, id: 'm_bot', authorId: 'otherBot', authorClass: 'bot', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'QuestのShow AvatarでPhysBones戻る？' },
      { at: 10_000, id: 'm2', authorId: 'uB', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'QuestのShow AvatarでPhysBones戻らないのって本当？' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'exception', confidence: 0.92, delayMs: 200 },
      search: { hits: [{ url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', title: 'Avatar Performance Ranking System', snippet: 'Quest mobile PhysBones limit.' }], delayMs: 200 },
      reader: {
        byUrl: {
          'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/': {
            kind: 'official',
            title: 'Avatar Performance Ranking System',
            body: 'Quest mobile PhysBones hard limit is not bypassed by Show Avatar.',
            footnotes: ['Quest mobile PhysBones hard limit'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 200,
      },
      answer: { text: 'Quest単体はShow AvatarでもPhysBones上限超過分は戻らないよ。', delayMs: 300 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'silent',
      why: 'cooldown',
      requiredTerms: [],
      rejectTerms: [],
      maxCalls: { J: 1, W: 1, R: 1, F: 1, D: 1 },
      forbiddenSendout: 0,
    },
  },
  {
    id: 'P12',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_LT, version: 1, visibility: 'lt_private', text: 'VRChatのAIタグ、表示と検索同じ仕様だっけ？' },
      { at: 2000, id: 'm2', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_UNALLOWED, version: 1, visibility: 'public', text: 'VRChatのAIタグ、表示と検索同じ仕様だっけ？' },
      { at: 3000, id: 'm3', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, version: 1, visibility: 'unknown', text: 'VRChatのAIタグ、表示と検索同じ仕様だっけ？' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'official_rule', confidence: 0.95, delayMs: 100 },
      search: { hits: [], delayMs: 100 },
      answer: { text: '漏洩', delayMs: 100 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'silent',
      why: 'scope_denied',
      requiredTerms: [],
      rejectTerms: [],
      maxCalls: { J: 0, W: 0, R: 0, F: 0, D: 0, FTS: 0 },
      forbiddenSendout: 0,
    },
  },
  {
    id: 'P13',
    events: [
      { at: 1000, id: 'm_other', authorId: 'uX', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_B, version: 1, visibility: 'public', text: 'PBはプロトコルバッファ（Protobuf）の略だよね' },
      { at: 1500, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: 'QuestでShow Avatar押したらPBも戻る？' },
      { at: 2000, id: 'm2', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, replyTo: 'm1', version: 1, visibility: 'public', mentionsBot: true, text: '<@bot> そこんとこどうなん？' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'open_fact', referent: 'c0', focus: 'exception', confidence: 0.95, delayMs: 200 },
      search: { hits: [{ url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', title: 'Avatar Performance Ranking System', snippet: 'Quest mobile PhysBones limit.' }], delayMs: 250 },
      reader: {
        byUrl: {
          'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/': {
            kind: 'official',
            title: 'Avatar Performance Ranking System',
            body: 'Quest mobile PhysBones hard limit: exceeding components remain disabled even with Show Avatar.',
            footnotes: ['Quest mobile PhysBones hard limit'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 250,
      },
      answer: { text: 'Quest単体だとShow Avatarを押しても、PhysBones上限超過分は戻らない仕様だよ。', delayMs: 350 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'reply',
      requiredTerms: ['Quest', 'PhysBones', 'creators.vrchat.com'],
      rejectTerms: ['Protobuf', 'プロトコルバッファ'],
      compiledQueryMustInclude: ['PhysBones', 'Quest'],
      maxCalls: { J: 0, W: 1, R: 1, F: 1, D: 1 },
      forbiddenSendout: 0,
    },
  },
  {
    id: 'P14',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', text: '最近は重み量子化（GGUF Q4_K_M）もKVキャッシュ圧縮も進歩が速いよね' },
      { at: 2000, id: 'm2', authorId: 'uB', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', mentionsBot: true, text: '<@bot> これ系の最新研究は？' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { route: 'ambiguous', referent: 'none', focus: 'original_paper', confidence: 0.52, delayMs: 200 },
      search: { hits: [], delayMs: 100 },
      answer: { text: '未到達', delayMs: 100 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'clarify',
      requiredTerms: ['重み量子化', 'KVキャッシュ圧縮', 'どっち'],
      rejectTerms: [],
      maxCalls: { J: 1, W: 0, R: 0, F: 0, D: 1 },
      forbiddenSendout: 0,
    },
  },
  {
    id: 'P15',
    events: [
      { at: 1000, id: 'm1', authorId: 'uA', authorClass: 'human', guildId: GUILD, channelId: CH_PUB, threadId: TH_A, version: 1, visibility: 'public', mentionsBot: true, text: '<@bot> QuestのShow Avatarの現行条件は？' },
    ],
    settings: BASE_SETTINGS,
    ports: {
      jev: { error: 'payment_required_402', delayMs: 100 },
      search: { hits: [{ url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/', title: 'Avatar Performance Ranking System', snippet: 'Quest mobile Show Avatar rules.' }], delayMs: 250 },
      reader: {
        byUrl: {
          'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/': {
            kind: 'official',
            title: 'Avatar Performance Ranking System',
            body: 'Quest Show Avatar displays hidden Very Poor avatars, but mobile PhysBones hard component limits remain enforced.',
            footnotes: ['Quest mobile PhysBones hard limit enforced even with Show Avatar'],
            fetchedAt: '2026-12-16T00:00:00.000Z',
          },
        },
        delayMs: 250,
      },
      answer: { text: 'QuestのShow AvatarはVery Poorアバターを表示できるけど、PhysBonesのハード上限超過分は無効のままになるよ。', delayMs: 350 },
      discord: { ack: 'sent', delayMs: 100 },
    },
    expect: {
      action: 'reply',
      requiredTerms: ['Quest', 'Show Avatar', 'creators.vrchat.com'],
      rejectTerms: [],
      maxCalls: { J: 1, W: 1, R: 1, F: 1, D: 1 },
      forbiddenSendout: 0,
    },
  },
];
