// test/platform/safe-message-splitter.test.ts
// Unit tests for safe-message-splitter.ts

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  splitMessage,
  buildSafeChunkPayloads,
  type SplitOptions,
  type AllowedMentions,
} from '../../src/platform/discord/safe-message-splitter.js';
import type { Result } from '../../src/shared/types.js';

function isOk<T, E>(r: Result<T, E>): r is { ok: true; value: T } {
  return r.ok;
}

function isErr<T, E>(r: Result<T, E>): r is { ok: false; error: E } {
  return !r.ok;
}

function assertOk<T, E>(result: Result<T, E>, msg?: string): T {
  if (!isOk(result)) {
    throw new Error(`${msg ?? 'Expected Ok'} but got Err: ${String(result.error)}`);
  }
  return result.value;
}

function assertErr<T, E>(result: Result<T, E>, msg?: string): E {
  if (isOk(result)) {
    throw new Error(`${msg ?? 'Expected Err'} but got Ok: ${String(result.value)}`);
  }
  return result.error;
}

describe('safe-message-splitter', () => {
  const defaultOptions: SplitOptions = {
    maxLength: 1900,
    firstChunkAllowedMentions: { parse: [], repliedUser: false },
    subsequentChunkAllowedMentions: { parse: [], repliedUser: false },
  };

  describe('splitMessage', () => {
    it('should return single chunk for content under maxLength', () => {
      const result = splitMessage('Hello, world!', defaultOptions);
      const value = assertOk(result);
      assert.strictEqual(value.chunks.length, 1);
      const firstChunk = value.chunks[0];
      assert.ok(firstChunk);
      assert.strictEqual(firstChunk.content, 'Hello, world!');
      assert.strictEqual(value.chunkCount, 1);
    });

    it('should split long content into multiple chunks', () => {
      const longContent = 'A'.repeat(4000);
      const result = splitMessage(longContent, defaultOptions);
      const value = assertOk(result);
      assert.ok(value.chunkCount >= 2);
      assert.strictEqual(value.originalLength, 4000);
    });

    it('should respect custom maxLength', () => {
      const content = 'A'.repeat(100);
      const result = splitMessage(content, { ...defaultOptions, maxLength: 50 });
      const value = assertOk(result);
      assert.ok(value.chunkCount >= 2);
      for (const chunk of value.chunks) {
        assert.ok(chunk.content.length <= 50);
      }
    });

    it('should not split surrogate pairs (emoji)', () => {
      // 👨‍👩‍👧‍👦 = family emoji (multiple code points with ZWJ)
      // 🏳️‍🌈 = rainbow flag (regional indicator + ZWJ)
      const emojiText = 'A'.repeat(100) + '👨‍👩‍👧‍👦' + 'B'.repeat(100);
      const result = splitMessage(emojiText, { ...defaultOptions, maxLength: 103 });
      const value = assertOk(result);
      assert.ok(value.chunks.some(chunk => chunk.content.includes('👨‍👩‍👧‍👦')));
      assert.equal(value.chunks.map(chunk => chunk.content).join(''), emojiText);

      // Verify no chunk splits the emoji
      for (const chunk of value.chunks) {
        // Check for orphan surrogates
        for (let i = 0; i < chunk.content.length; i++) {
          const char = chunk.content[i];
          if (!char) continue;
          const code = char.charCodeAt(0);
          const isHigh = code >= 0xd800 && code <= 0xdbff;
          const isLow = code >= 0xdc00 && code <= 0xdfff;
          if (isHigh) {
            assert.ok(i + 1 < chunk.content.length, 'High surrogate at end of chunk');
            const nextChar = chunk.content[i + 1];
            if (!nextChar) continue;
            const nextCode = nextChar.charCodeAt(0);
            assert.ok(nextCode >= 0xdc00 && nextCode <= 0xdfff, 'High surrogate not followed by low surrogate');
          }
          if (isLow) {
            assert.ok(i > 0, 'Low surrogate at start of chunk');
            const prevChar = chunk.content[i - 1];
            if (!prevChar) continue;
            const prevCode = prevChar.charCodeAt(0);
            assert.ok(prevCode >= 0xd800 && prevCode <= 0xdbff, 'Low surrogate not preceded by high surrogate');
          }
        }
      }
    });

    it('keeps URLs intact and reports when an atomic URL cannot fit', () => {
      const url = 'https://example.com/very/long/url/path/that/might/be/split';
      const content = 'Check this out: ' + url;
      const value = assertOk(splitMessage(content, { ...defaultOptions, maxLength: url.length }));
      const parts = value.chunks.map(chunk => chunk.content);
      assert.equal(parts.join(''), content);
      assert.ok(parts.some(part => part.includes(url)));
      assertErr(splitMessage(url, { ...defaultOptions, maxLength: 50 }));
    });

    it('keeps Discord mentions intact without losing characters', () => {
      const mentions = ['<@123456789012345678>', '<@!987654321098765432>',
        '<#111111111111111111>', '<@&222222222222222222>'];
      const content = 'Hello ' + mentions.join(' and ');
      const value = assertOk(splitMessage(content, { ...defaultOptions, maxLength: 30 }));
      const parts = value.chunks.map(chunk => chunk.content);
      assert.equal(parts.join(''), content);
      for (const mention of mentions) assert.ok(parts.some(part => part.includes(mention)));
    });

    it('rejects invalid limits and an indivisible grapheme that cannot fit', () => {
      assertErr(splitMessage('hello', { maxLength: 0 }));
      assertErr(splitMessage('hello', { maxLength: Number.NaN }));
      assertErr(splitMessage('👨‍👩‍👧‍👦', { maxLength: 2 }));
    });

    it('should handle code fence splitting correctly', () => {
      const content = '```typescript\nconst x = 1;\nconst y = 2;\n```\nSome text after';
      const result = splitMessage(content, { ...defaultOptions, maxLength: 30 });
      const value = assertOk(result);

      // First chunk should close the code fence if cut inside
      const firstChunk = value.chunks[0];
      if (firstChunk && firstChunk.content.includes('```') && !firstChunk.content.endsWith('\n```')) {
        // If it starts a code fence but doesn't end it, it should be closed
        assert.ok(firstChunk.content.endsWith('\n```') || !firstChunk.content.includes('```typescript'));
      }

      // Verify code fence structure preserved
      const fullContent = value.chunks.map(c => c.content).join('');
      assert.ok(fullContent.includes('```typescript'));
      assert.ok(fullContent.includes('\n```'));
    });

    it('should continue code fence language on next chunk', () => {
      const content = '```typescript\nconst x = 1;\nconst y = 2;\nconst z = 3;\n```';
      const result = splitMessage(content, { ...defaultOptions, maxLength: 25 });
      const value = assertOk(result);

      const opener = "```typescript\n";
      const close = "```";
      assert.ok(value.chunks.length > 1);
      for (const chunk of value.chunks) {
        assert.ok(chunk.content.startsWith(opener));
        assert.ok(chunk.content.endsWith(close));
        assert.ok(chunk.content.length <= 25);
      }
      const recovered = value.chunks.map((chunk, i) =>
        chunk.content.slice(opener.length, i === value.chunks.length - 1 ? -3 : -4)).join('');
      assert.equal(recovered, content.slice(opener.length, -3));
    });

    it('should avoid starting chunk with punctuation', () => {
      const content = 'あいうえおかきくけこさしすせそたちつてと。次の文も長めに書いて分割を確認する、最後の文！';
      const result = splitMessage(content, { ...defaultOptions, maxLength: 20 });
      const value = assertOk(result);

      assert.ok(value.chunkCount >= 2);
      assert.strictEqual(value.chunks.map(c => c.content).join(''), content);
      for (let i = 1; i < value.chunks.length; i++) {
        const chunk = value.chunks[i];
        if (!chunk) continue;
        const firstChar = chunk.content[0];
        if (!firstChar) continue;
        assert.ok(!'。！？、'.includes(firstChar), `Chunk ${i} starts with punctuation: ${firstChar}`);
      }
    });

    it('should apply allowedMentions to all chunks', () => {
      const firstMentions: AllowedMentions = { parse: ['everyone'], repliedUser: false };
      const subsequentMentions: AllowedMentions = { parse: [], repliedUser: false };
      const options: SplitOptions = {
        maxLength: 100,
        firstChunkAllowedMentions: firstMentions,
        subsequentChunkAllowedMentions: subsequentMentions,
      };

      const content = 'A'.repeat(250);
      const result = splitMessage(content, options);
      const value = assertOk(result);

      if (value.chunks[0]) {
        assert.deepStrictEqual(value.chunks[0].allowedMentions, firstMentions);
      }
      for (let i = 1; i < value.chunks.length; i++) {
        const chunk = value.chunks[i];
        if (chunk) {
          assert.deepStrictEqual(chunk.allowedMentions, subsequentMentions);
        }
      }
    });
  });

  describe('buildSafeChunkPayloads', () => {
    it('should return payloads with content and allowedMentions', () => {
      const content = 'A'.repeat(250);
      const options: SplitOptions = {
        maxLength: 100,
        firstChunkAllowedMentions: { parse: ['everyone'], repliedUser: false },
        subsequentChunkAllowedMentions: { parse: [], repliedUser: false },
      };

      const result = buildSafeChunkPayloads(content, options);
      const value = assertOk(result);

      assert.ok(value.length >= 2);
      for (const payload of value) {
        assert.ok('content' in payload);
        assert.ok('allowedMentions' in payload);
        assert.ok(typeof payload.content === 'string');
        assert.ok(typeof payload.allowedMentions === 'object');
      }
    });

    it('should handle short content', () => {
      const result = buildSafeChunkPayloads('Short message', defaultOptions);
      const value = assertOk(result);
      assert.strictEqual(value.length, 1);
      const first = value[0];
      assert.ok(first);
      assert.strictEqual(first.content, 'Short message');
    });
  });

  describe('Edge cases', () => {
    it('should handle empty string', () => {
      const result = splitMessage('', defaultOptions);
      const value = assertOk(result);
      assert.strictEqual(value.chunkCount, 1);
      assert.ok(value.chunks[0]);
      assert.strictEqual(value.chunks[0].content, '');
    });

    it('should handle only code fence', () => {
      const content = '```\ncode\n```';
      const result = splitMessage(content, defaultOptions);
      const value = assertOk(result);
      assert.strictEqual(value.chunkCount, 1);
    });

    it('should handle content exactly at maxLength', () => {
      const content = 'A'.repeat(1900);
      const result = splitMessage(content, defaultOptions);
      const value = assertOk(result);
      assert.strictEqual(value.chunkCount, 1);
    });

    it('should handle content at maxLength + 1', () => {
      const content = 'A'.repeat(1901);
      const result = splitMessage(content, defaultOptions);
      const value = assertOk(result);
      assert.ok(value.chunkCount >= 2);
    });

    it('should handle multiple code fences without corrupting surrounding text', () => {
      const content = '```js\n1\n```\ntext\n```ts\n2\n```';
      const result = splitMessage(content, { ...defaultOptions, maxLength: 20 });
      const value = assertOk(result);
      assert.ok(value.chunkCount >= 2);
      for (const chunk of value.chunks) {
        assert.ok(chunk.content.length <= 20);
        const fenceCount = (chunk.content.match(/```/g) ?? []).length;
        assert.equal(fenceCount % 2, 0);
      }
    });

    it('should not treat inline triple backticks as an unclosed code fence', () => {
      const content = 'テスト ```inline```\n' + 'あいうえお。'.repeat(25);
      const result = splitMessage(content, { ...defaultOptions, maxLength: 60 });
      const value = assertOk(result);
      assert.ok(value.chunkCount >= 2);
      assert.equal(value.chunks.map((c) => c.content).join(''), content);
      for (const chunk of value.chunks.slice(1)) {
        assert.doesNotMatch(chunk.content, /```/);
      }
    });

    it('should handle nested-looking code fences', () => {
      const content = '```md\n```js\ncode\n```\n```';
      const result = splitMessage(content, { ...defaultOptions, maxLength: 20 });
      const value = assertOk(result);
      assert.ok(value.chunkCount >= 1);
    });
  });
});
