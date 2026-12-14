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

/**
 * Check if a character is a high surrogate (lead surrogate)
 */
function isHighSurrogate(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Check if a character is a low surrogate (trail surrogate)
 */
function isLowSurrogate(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Find safe cut position that doesn't split surrogate pairs
 */
function findSafeCutPosition(text: string, maxPos: number): number {
  if (maxPos >= text.length) return text.length;

  // If the character at maxPos is a low surrogate, move back to include the high surrogate
  const charAtMax = text[maxPos];
  if (maxPos > 0 && charAtMax && isLowSurrogate(charAtMax)) {
    return maxPos - 1;
  }

  // If the character at maxPos - 1 is a high surrogate, move back to avoid splitting
  const charBeforeMax = text[maxPos - 1];
  if (maxPos > 0 && charBeforeMax && isHighSurrogate(charBeforeMax)) {
    return maxPos - 1;
  }

  return maxPos;
}

/**
 * Check if position is inside a URL
 */
function isInsideUrl(text: string, pos: number): boolean {
  const urlRegex = /https?:\/\/[^\s]+/g;
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(text)) !== null) {
    if (match.index <= pos && pos < match.index + match[0].length) {
      return true;
    }
  }
  return false;
}

/**
 * Check if position is inside a Discord mention
 */
function isInsideMention(text: string, pos: number): boolean {
  const mentionRegex = /<[@#!&]?\d+>/g;
  let match: RegExpExecArray | null;
  while ((match = mentionRegex.exec(text)) !== null) {
    if (match.index <= pos && pos < match.index + match[0].length) {
      return true;
    }
  }
  return false;
}

/**
 * Find the last complete code fence opener before or at position
 * Returns the language and position after the opener
 */
function findLastFenceOpener(text: string, pos: number): { lang: string; afterPos: number } | null {
  const fenceOpenerRegex = /```(\w*)\n/g;
  let match: RegExpExecArray | null;
  let lastMatch: RegExpExecArray | null = null;
  while ((match = fenceOpenerRegex.exec(text)) !== null) {
    if (match.index > pos) break;
    lastMatch = match;
  }
  if (lastMatch) {
    return { lang: lastMatch[1] || '', afterPos: lastMatch.index + lastMatch[0].length };
  }
  return null;
}

/**
 * Find the first code fence closer after position
 */
function findFirstFenceCloser(text: string, pos: number): number | null {
  const fenceCloserRegex = /\n```/g;
  fenceCloserRegex.lastIndex = pos;
  const match = fenceCloserRegex.exec(text);
  if (match) {
    return match.index + match[0].length; // Position after the closer
  }
  return null;
}

/**
 * Check if we're inside a code fence at the given position
 */
function isInsideCodeFence(text: string, pos: number): { lang: string; openerEnd: number } | null {
  const opener = findLastFenceOpener(text, pos);
  if (!opener) return null;
  const closer = findFirstFenceCloser(text, opener.afterPos);
  if (closer !== null && closer > pos) {
    return { lang: opener.lang, openerEnd: opener.afterPos };
  }
  return null;
}

/**
 * Count characters needed to close an open code fence and reopen it
 */
function getFenceOverhead(lang: string): number {
  // Close fence: \n``` = 4 chars
  // Reopen fence: ```${lang}\n = 4 + lang.length chars
  return 4 + 4 + lang.length;
}

/**
 * Split text into chunks safely
 */
export function splitMessage(
  content: string,
  options: SplitOptions = {}
): Result<SplitResult, string> {
  const maxLength = options.maxLength ?? 1900;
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
  let remaining = content;
  let isFirstChunk = true;
  let activeFenceLang: string | null = null; // Track open code fence across chunks

  while (remaining.length > 0) {
    const allowedMentions = isFirstChunk ? firstAllowedMentions : subsequentAllowedMentions;
    const currentMaxLength = maxLength;

    if (remaining.length <= currentMaxLength) {
      // Last chunk fits
      let finalChunk = remaining;
      // If we have an active fence, close it
      if (activeFenceLang !== null) {
        finalChunk = remaining + '\n```';
        activeFenceLang = null;
      }
      chunks.push({ content: finalChunk, allowedMentions });
      break;
    }

    // Start with max position
    let cutPos = findSafeCutPosition(remaining, currentMaxLength);

    // Check if we're inside a code fence at cut position
    const fenceAtCut = isInsideCodeFence(remaining, cutPos);
    if (fenceAtCut) {
      // We're cutting inside a code fence
      const fenceLang = fenceAtCut.lang;
      const overhead = getFenceOverhead(fenceLang);

      // Try to cut before the fence opener to avoid splitting
      const openerPos = remaining.lastIndexOf('```', cutPos - 100); // Look back reasonable distance
      if (openerPos >= 0) {
        // Check if this is an opener (followed by \n)
        const afterOpener = remaining.indexOf('\n', openerPos + 3);
        if (afterOpener > openerPos && afterOpener < openerPos + 100) {
          // Found a fence opener, cut before it
          const safePos = findSafeCutPosition(remaining, openerPos);
          if (safePos > 0) {
            cutPos = safePos;
          }
        }
      }

      // If still cutting inside fence, we must include close+reopen overhead
      if (isInsideCodeFence(remaining, cutPos)) {
        // Check if we have room for overhead
        if (cutPos + overhead <= currentMaxLength) {
          // We have room, will close and reopen in this chunk
        } else {
          // Not enough room, cut earlier to make room
          cutPos = findSafeCutPosition(remaining, currentMaxLength - overhead);
        }
      }
    }

    // Adjust for URLs - if we're inside a URL, cut before the URL starts
    if (isInsideUrl(remaining, cutPos)) {
      // Find the URL that contains this position
      const urlRegex = /https?:\/\/[^\s]+/g;
      let match: RegExpExecArray | null;
      let urlToAvoid: { start: number; end: number } | null = null;
      while ((match = urlRegex.exec(remaining)) !== null) {
        if (match.index <= cutPos && cutPos < match.index + match[0].length) {
          urlToAvoid = { start: match.index, end: match.index + match[0].length };
          break;
        }
      }
      if (urlToAvoid) {
        // Cut before the URL starts
        if (urlToAvoid.start > 0) {
          cutPos = findSafeCutPosition(remaining, urlToAvoid.start);
        }
        // If URL starts at position 0, we have no choice but to cut inside (handled by safe cut)
      }
    }

    // Adjust for mentions - if we're inside a mention, cut before the mention starts
    if (isInsideMention(remaining, cutPos)) {
      const mentionRegex = /<[@#!&]?\d+>/g;
      let match: RegExpExecArray | null;
      let mentionToAvoid: { start: number; end: number } | null = null;
      while ((match = mentionRegex.exec(remaining)) !== null) {
        if (match.index <= cutPos && cutPos < match.index + match[0].length) {
          mentionToAvoid = { start: match.index, end: match.index + match[0].length };
          break;
        }
      }
      if (mentionToAvoid) {
        // Cut before the mention starts
        if (mentionToAvoid.start > 0) {
          cutPos = findSafeCutPosition(remaining, mentionToAvoid.start);
        }
        // If mention starts at position 0, we have no choice but to cut inside (handled by safe cut)
      }
    }

    // Adjust for punctuation (avoid starting next chunk with punctuation)
    const punctuation = '。 、！？';
    const nextChar = remaining[cutPos];
    if (cutPos < remaining.length && nextChar && punctuation.includes(nextChar)) {
      cutPos = findSafeCutPosition(remaining, cutPos + 1);
    }

    // Ensure we make progress
    if (cutPos <= 0) {
      cutPos = findSafeCutPosition(remaining, currentMaxLength);
    }

    let chunk = remaining.substring(0, cutPos);
    remaining = remaining.substring(cutPos);

    // Handle code fence state
    if (activeFenceLang !== null) {
      // We have an active fence from previous chunk
      // Check if the chunk ends with a closer
      if (chunk.endsWith('\n```')) {
        activeFenceLang = null; // Fence closed in this chunk
      } else {
        // Fence continues, prepend reopen
        const prepend = `\`\`\`${activeFenceLang}\n`;
        // If adding the prepend would exceed maxLength, we need to cut the chunk
        if (prepend.length + chunk.length > currentMaxLength) {
          // Cut the chunk to make room for the prepend
          chunk = chunk.substring(0, currentMaxLength - prepend.length);
        }
        chunk = prepend + chunk;
      }
    }

    // Check if this chunk opens a new fence that doesn't close
    const fenceInChunk = isInsideCodeFence(chunk, chunk.length);
    if (fenceInChunk && !chunk.endsWith('\n```')) {
      // Chunk opens a fence but doesn't close it
      activeFenceLang = fenceInChunk.lang;
      // Close it in this chunk - ensure we have room for the close fence
      const closeFence = '\n```';
      if (chunk.length + closeFence.length > currentMaxLength) {
        // Cut the chunk to make room for the close fence
        chunk = chunk.substring(0, currentMaxLength - closeFence.length);
      }
      chunk = chunk + closeFence;
    } else {
      activeFenceLang = null;
    }

    chunks.push({ content: chunk, allowedMentions });
    isFirstChunk = false;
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
