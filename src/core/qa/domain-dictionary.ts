// src/core/qa/domain-dictionary.ts
// Deterministic domain glossary, PII-free projection, and query compiler (zero external deps)

import type {
  CompiledSearchQuery,
  DecisionFocus,
  TopicCandidate,
  TopicCandidateId,
} from '../../ports/chat-search.js';

export interface GlossaryRule {
  readonly topicKey: string;
  readonly entity: string;
  readonly domainKind: TopicCandidate['domainKind'];
  readonly aliases: readonly string[];
  readonly matchRe: RegExp;
  readonly defaultPredicate: string;
  readonly exceptionAxes: readonly string[];
  readonly queryTemplate: (params: {
    readonly platform?: string;
    readonly version?: string;
    readonly focus: DecisionFocus;
    readonly selectedException?: string;
  }) => string;
}

export const DOMAIN_DICT_REV = 'v2-2026-12-16';

export const GLOSSARY_RULES: readonly GlossaryRule[] = [
  {
    topicKey: 'vrchat:avatar-performance:physbones-show-avatar',
    entity: 'VRChat PhysBones Show Avatar',
    domainKind: 'official_spec',
    aliases: ['PB', 'PhysBones', 'Show Avatar', 'Very Poor', '揺れ物', '強制表示'],
    matchRe: /(?:physbones?|(?<![a-z0-9])pb(?![a-z0-9])|show\s*avatar|very\s*poor|揺れ物|強制表示)/iu,
    defaultPredicate: 'avatar performance ranking Show Avatar PhysBones limits',
    exceptionAxes: ['component limit', 'hard limit', 'footnote', 'Show Avatar', 'mobile', 'Quest', 'PC'],
    queryTemplate: ({ platform, focus, selectedException }) => {
      const plat = platform === 'PC' ? 'PC PCVR' : 'Quest mobile Android';
      const exc = selectedException ?? (focus === 'exception' ? 'component hard limits' : 'ranking rules');
      return `site:creators.vrchat.com avatar performance ranking Show Avatar PhysBones ${plat} ${exc}`.trim();
    },
  },
  {
    topicKey: 'vrchat:economy:ai-tag-disclosure',
    entity: 'VRChat AIタグ ストア掲載',
    domainKind: 'official_spec',
    aliases: ['AIタグ', 'AI disclosure', 'Other', 'ストア掲載', '検索フィルタ'],
    matchRe: /(?:ai\s*タグ|ai\s*disclosure|ai\s*content|ストア掲載|otherまで付|ai開示)/iu,
    defaultPredicate: 'AI content disclosure tags search filter display',
    exceptionAxes: ['display', 'search filter', 'Other', 'No AI'],
    queryTemplate: ({ focus }) => {
      const suffix = focus === 'exception' ? 'Other tag search filter visibility' : 'disclosure display search filter';
      return `site:creators.vrchat.com AI content disclosure store tags ${suffix}`;
    },
  },
  {
    topicKey: 'llamacpp:quantization:q4_k_m',
    entity: '重み量子化 (llama.cpp Q4_K_M)',
    domainKind: 'code_release',
    aliases: ['Q4_K_M', 'Q6_K', 'GGUF', 'llama.cpp', '重み量子化', '量子化'],
    matchRe: /(?:q[2-8]_[01k](?:_[sml])?|gguf|llama\.cpp|重み量子化)/iu,
    defaultPredicate: 'mixed quantization bpw VRAM KV cache',
    exceptionAxes: ['mixed quantization', 'Q6_K', 'KV cache', 'VRAM'],
    queryTemplate: ({ version }) => {
      const quant = version ?? 'Q4_K_M';
      return `site:github.com/ggml-org/llama.cpp ${quant} llama-quant.cpp mixed quantization VRAM`;
    },
  },
  {
    topicKey: 'llm:research:kv-cache-compression',
    entity: 'KVキャッシュ圧縮',
    domainKind: 'paper',
    aliases: ['KVキャッシュ圧縮', 'KVキャッシュ', 'KV cache', 'KV圧縮'],
    matchRe: /(?:kv\s*キャッシュ|kv\s*cache|kv\s*圧縮)/iu,
    defaultPredicate: 'KV cache quantization quality evaluation',
    exceptionAxes: ['benchmark', 'bit width', 'date', 'accuracy'],
    queryTemplate: ({ focus }) =>
      focus === 'original_paper'
        ? 'site:arxiv.org KV cache quantization compression quality evaluation benchmark'
        : 'KV cache quantization compression quality evaluation paper',
  },
  {
    topicKey: 'vrchat:event:schedule',
    entity: 'AI集会 開始時刻',
    domainKind: 'general',
    aliases: ['AI集会', 'イベント開始', '何時開始', '21時集合'],
    matchRe: /(?:ai集会|イベント開始|何時開始|21時集合)/iu,
    defaultPredicate: 'event start time',
    exceptionAxes: [],
    queryTemplate: () => 'VRChat AI集会 開始時刻',
  },
];

const QUANT_SYMBOL_RE = /\b(Q[2-8]_[01K](?:_[SML])?|IQ[1-4]_(?:XS|XXS|S|M|NL))\b/i;

export function sanitizeForExternal(text: string): string {
  return text
    .replace(/<@!?\d+>/gu, '')
    .replace(/<@&\d+>/gu, '')
    .replace(/<#\d+>/gu, '')
    .replace(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{20,}\b/gu, '[SECRET]')
    .replace(/\b\d{17,20}\b/gu, '[ID]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, '[EMAIL]')
    .replace(/\b(?:sk|ts|jev|or)-[A-Za-z0-9_-]{12,}\b/gu, '[SECRET]')
    .replace(/(?:^|\s)@[\p{L}\p{N}_.-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function detectExplicitPlatform(text: string): 'PC' | 'Quest' | undefined {
  if (/(?:linkでpc|pc版|pcvr|デスクトップ版|pcにつない|pc接続)/iu.test(text)) {
    return 'PC';
  }
  if (/(?:quest単体|quest版|questで|android版|モバイル版|standalone\s*quest)/iu.test(text)) {
    return 'Quest';
  }
  if (/\bquest\b/iu.test(text) && !/\blink\b/iu.test(text)) {
    return 'Quest';
  }
  return undefined;
}

export function detectCodeSymbolVersion(text: string): string | undefined {
  const m = text.match(QUANT_SYMBOL_RE);
  return m?.[1]?.toUpperCase();
}

export interface ExtractedTopicDraft {
  readonly topicKey: string;
  readonly entity: string;
  readonly platform?: string;
  readonly version?: string;
  readonly aliases: readonly string[];
  readonly exceptionAxes: readonly string[];
  readonly sourceMessageId: string;
  readonly excerpt: string;
  readonly domainKind: TopicCandidate['domainKind'];
}

const GENERIC_TECH_TOKEN_RE =
  /\b([A-Z][A-Za-z0-9.+#-]{2,28}|[a-z]+(?:[A-Z][A-Za-z0-9]*|[._-][a-z0-9]+)+|vLLM|llama\.cpp|UdonSharp|ComfyUI|Docker|OpenRouter|OSC|Unity|Blender|Shader|CUDA|ROCm|GGUF|ONNX|SQLite|TypeScript|Discord\.js)\b/gu;

const GENERIC_TECH_STOPWORDS = new Set([
  'http', 'https', 'www', 'com', 'org', 'net', 'true', 'false', 'null', 'bot', 'link', 'very', 'poor', 'show',
]);

function extractGenericTechDraft(cleaned: string, sourceMessageId: string): ExtractedTopicDraft | undefined {
  const withoutUrls = cleaned.replace(/https?:\/\/\S+/giu, ' ');
  const matches = [...withoutUrls.matchAll(GENERIC_TECH_TOKEN_RE)]
    .map((m) => m[1]?.trim() ?? '')
    .filter((tok) => tok.length >= 3 && !GENERIC_TECH_STOPWORDS.has(tok.toLowerCase()));
  if (matches.length === 0) return undefined;
  const unique = [...new Set(matches)].slice(0, 3);
  const entity = unique.join(' ');
  const slug = entity.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '');
  if (!slug) return undefined;
  return {
    topicKey: `general:${slug}`,
    entity,
    aliases: unique,
    exceptionAxes: [],
    sourceMessageId,
    excerpt: cleaned.slice(0, 180),
    domainKind: 'general',
  };
}

export function extractTopicsFromText(
  rawText: string,
  sourceMessageId: string,
  options?: { readonly allowPbWithoutVrchat?: boolean },
): ExtractedTopicDraft[] {
  const cleaned = sanitizeForExternal(rawText);
  if (!cleaned) return [];
  const platform = detectExplicitPlatform(cleaned);
  const version = detectCodeSymbolVersion(cleaned);
  const results: ExtractedTopicDraft[] = [];

  for (const rule of GLOSSARY_RULES) {
    if (!rule.matchRe.test(cleaned)) continue;
    if (
      rule.topicKey === 'vrchat:avatar-performance:physbones-show-avatar' &&
      /(?:protobuf|プロトコルバッファ)/iu.test(cleaned) &&
      !/(?:vrchat|quest|avatar|physbones|very\s*poor|show\s*avatar|揺れ物)/iu.test(cleaned)
    ) {
      continue;
    }
    if (
      rule.topicKey === 'vrchat:avatar-performance:physbones-show-avatar' &&
      !options?.allowPbWithoutVrchat &&
      /(?<![a-z0-9])pb(?![a-z0-9])/iu.test(cleaned) &&
      !/(?:vrchat|quest|avatar|physbones|very\s*poor|show\s*avatar|揺れ物|強制表示)/iu.test(cleaned)
    ) {
      continue;
    }
    const effectivePlatform =
      rule.topicKey === 'vrchat:avatar-performance:physbones-show-avatar' ? platform : undefined;
    const effectiveVersion =
      rule.topicKey === 'llamacpp:quantization:q4_k_m' ? (version ?? 'Q4_K_M') : undefined;
    const topicKeyWithPlat = effectivePlatform
      ? `${rule.topicKey}:${effectivePlatform.toLowerCase()}`
      : rule.topicKey;
    results.push({
      topicKey: topicKeyWithPlat,
      entity: rule.entity,
      ...(effectivePlatform ? { platform: effectivePlatform } : {}),
      ...(effectiveVersion ? { version: effectiveVersion } : {}),
      aliases: rule.aliases,
      exceptionAxes: rule.exceptionAxes,
      sourceMessageId,
      excerpt: cleaned.slice(0, 180),
      domainKind: rule.domainKind,
    });
  }

  // Fallback for general technical products/identifiers outside the 5 curated glossary rules
  // (unknown colloquial hiragana nicknames like "なみなみ" still return [] so P09 stays silent/ambiguous)
  if (results.length === 0) {
    const generic = extractGenericTechDraft(cleaned, sourceMessageId);
    if (generic) results.push(generic);
  }

  return results;
}

export function toIndexedCandidates(drafts: readonly ExtractedTopicDraft[]): TopicCandidate[] {
  const ids: readonly TopicCandidateId[] = ['c0', 'c1', 'c2'];
  return drafts.slice(0, 3).map((d, idx) => ({
    id: ids[idx]!,
    entity: d.entity,
    ...(d.platform ? { platform: d.platform } : {}),
    ...(d.version ? { version: d.version } : {}),
    aliases: d.aliases,
    exceptionAxes: d.exceptionAxes,
    topicKey: d.topicKey,
    sourceMessageId: d.sourceMessageId,
    excerpt: d.excerpt,
    domainKind: d.domainKind,
  }));
}

export function compileSearchQuery(
  candidate: TopicCandidate,
  focus: DecisionFocus,
  latestText: string,
  dictRev = DOMAIN_DICT_REV,
): CompiledSearchQuery {
  const baseKey = candidate.topicKey.replace(/:(pc|quest)$/u, '');
  const rule = GLOSSARY_RULES.find((r) => r.topicKey === baseKey);
  const selectedException =
    focus === 'exception' ? candidate.exceptionAxes[0] : undefined;

  if (rule) {
    const query = rule.queryTemplate({
      ...(candidate.platform ? { platform: candidate.platform } : {}),
      ...(candidate.version ? { version: candidate.version } : {}),
      focus,
      ...(selectedException ? { selectedException } : {}),
    });
    return {
      query,
      entity: candidate.entity,
      ...(candidate.platform ? { platform: candidate.platform } : {}),
      ...(candidate.version ? { version: candidate.version } : {}),
      predicate: rule.defaultPredicate,
      ...(selectedException ? { selectedException } : {}),
      dictRev,
      topicKey: candidate.topicKey,
    };
  }

  const safeText = sanitizeForExternal(latestText).slice(0, 80);
  const parts = [candidate.entity, candidate.platform, candidate.version, safeText].filter(
    (p): p is string => Boolean(p && p.trim().length > 0),
  );
  return {
    query: parts.join(' ').trim(),
    entity: candidate.entity,
    ...(candidate.platform ? { platform: candidate.platform } : {}),
    ...(candidate.version ? { version: candidate.version } : {}),
    predicate: safeText || candidate.entity,
    ...(selectedException ? { selectedException } : {}),
    dictRev,
    topicKey: candidate.topicKey,
  };
}
