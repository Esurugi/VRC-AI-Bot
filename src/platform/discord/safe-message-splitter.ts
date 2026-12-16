// src/platform/discord/safe-message-splitter.ts
// Safe Discord message splitter with code fence awareness, surrogate pair safety,
// punctuation handling, URL/mention protection, and allowedMentions control
// Dependencies: shared only

import { Result } from '../../shared/types.js';

export interface SplitOptions {
  maxLength?: number; // Default 1900 (Discord limit is 2000)
  firstChunkAllowedMentions?: AllowedMentions;
  subsequentChunkAllowedMentions?: AllowedMentions;
}

export interface AllowedMentions {
  parse?: ('users' | 'roles' | 'everyone')[];
  roles?: string[];
  users?: string[];
  repliedUser?: boolean;
}

export interface SafeChunk {
  content: string;
  allowedMentions: AllowedMentions;
}

export interface SplitResult {
  chunks: SafeChunk[];
  originalLength: number;
  chunkCount: number;
}

const FENCE = "```";
const CLOSE = '\n' + FENCE;

interface CutBoundary { end: number; reopen: string; openedFence: boolean }

function boundaries(text: string): CutBoundary[] {
  const points: CutBoundary[] = [];
  const atomic =
    /(?:^|(?<=\n))\x60{3}[A-Za-z0-9_+-]*(?:\r?\n|$)|\x60{3}[A-Za-z0-9_+-]+\r?\n|https?:\/\/\S+|<(?:@!?|@&|#)\d+>/gi;
  let reopen = '';
  let match = atomic.exec(text);
  for (const { index, segment } of new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(text)) {
    const end = index + segment.length;
    let openedFence = false;
    if (match && end > match.index) {
      if (end < match.index + match[0].length) continue;
      const token = match[0];
      if (token.startsWith(FENCE)) {
        if (!reopen && token.endsWith('\n')) {
          reopen = token;
          openedFence = true;
        } else if (reopen && token.trimEnd() === FENCE) {
          reopen = '';
        }
      }
      match = atomic.exec(text);
    }
    points.push({ end, reopen, openedFence });
  }
  return points;
}

/**
 * Split text into chunks safely
 */
export function splitMessage(
  content: string,
  options: SplitOptions = {}
): Result<SplitResult, string> {
  const maxLength = options.maxLength ?? 1900;
  if (!Number.isSafeInteger(maxLength) || maxLength < 1) return Result.err('maxLength must be a positive integer');
  const firstAllowedMentions = options.firstChunkAllowedMentions ?? { parse: [], repliedUser: false };
  const subsequentAllowedMentions = options.subsequentChunkAllowedMentions ?? { parse: [], repliedUser: false };

  if (content.length <= maxLength) {
    return Result.ok({
      chunks: [{ content, allowedMentions: firstAllowedMentions }],
      originalLength: content.length,
      chunkCount: 1,
    });
  }

  const chunks: SafeChunk[] = [];
  const points = boundaries(content);
  let start = 0;
  let prefix = '';
  let i = 0;
  while (start < content.length) {
    let best = -1;
    let fallback = -1;
    for (let j = i; j < points.length; j++) {
      const point = points[j];
      if (!point) break;
      const size = prefix.length + point.end - start;
      if (size > maxLength) break;
      if (size + (point.reopen && point.end < content.length ? CLOSE.length : 0) > maxLength) continue;
      fallback = j;
      if (!point.openedFence && !/[。、！？]/u.test(content[point.end] ?? '')) best = j;
    }
    const cut = best >= 0 ? best : fallback;
    const point = points[cut];
    if (!point) return Result.err('Atomic token or fence exceeds maxLength');
    const { end, reopen } = point;
    chunks.push({
      content: prefix + content.slice(start, end) + (reopen && end < content.length ? CLOSE : ''),
      allowedMentions: chunks.length ? subsequentAllowedMentions : firstAllowedMentions,
    });
    start = end;
    prefix = reopen;
    i = cut + 1;
  }

  // Safety check: ensure all chunks are within maxLength
  for (const chunk of chunks) {
    if (chunk.content.length > maxLength) {
      return Result.err(`Chunk exceeds maxLength: ${chunk.content.length} > ${maxLength}`);
    }
  }

  return Result.ok({
    chunks,
    originalLength: content.length,
    chunkCount: chunks.length,
  });
}

/**
 * Build safe chunk payloads for Discord API
 * Returns array of { content, allowedMentions } for each chunk
 */
export function buildSafeChunkPayloads(
  content: string,
  options: SplitOptions = {}
): Result<Array<{ content: string; allowedMentions: AllowedMentions }>, string> {
  const result = splitMessage(content, options);
  if (!result.ok) return Result.err(result.error);
  return Result.ok(result.value.chunks.map(c => ({ content: c.content, allowedMentions: c.allowedMentions })));
}
