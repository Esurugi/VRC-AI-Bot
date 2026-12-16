// test/platform/types.test.ts
// Unit tests for shared/types.ts

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  Result,
  SystemClock,
  parseGuildId,
  parseChannelId,
  parseUserId,
  parseRoleId,
  parseMessageId,
  parseTicketId,
  parseRegistrationId,
  parseIsoDate,
  parseIsoDateTime,
  generateId,
  type GuildId,
  type ChannelId,
  type UserId,
  type RoleId,
  type MessageId,
  type TicketId,
  type RegistrationId,
  type IsoDate,
  type IsoDateTime,
} from '../../src/shared/types.js';

describe('shared/types', () => {
  describe('Result', () => {
    it('should create Ok result', () => {
      const result = Result.ok(42);
      assert.strictEqual(result.ok, true);
      if (result.ok) assert.strictEqual(result.value, 42);
    });

    it('should create Err result', () => {
      const result = Result.err('error message');
      assert.strictEqual(result.ok, false);
      if (!result.ok) assert.strictEqual(result.error, 'error message');
    });

    it('should map Ok values', () => {
      const result: Result<number, string> = Result.ok(21);
      const mapped = Result.map<number, string, number>(result, (x: number) => x * 2);
      assert.ok(mapped.ok);
      if (mapped.ok) assert.strictEqual(mapped.value, 42);
    });

    it('should map Err values (no-op)', () => {
      const result: Result<number, string> = Result.err('error');
      const mapped = Result.map<number, string, number>(result, (x: number) => x * 2);
      assert.ok(!mapped.ok);
      if (!mapped.ok) assert.strictEqual(mapped.error, 'error');
    });

    it('should flatMap Ok values', () => {
      const result: Result<number, string> = Result.ok(21);
      const flatMapped = Result.flatMap<number, string, number>(result, (x: number) => Result.ok(x * 2));
      assert.ok(flatMapped.ok);
      if (flatMapped.ok) assert.strictEqual(flatMapped.value, 42);
    });

    it('should flatMap Err values (no-op)', () => {
      const result: Result<number, string> = Result.err('error');
      const flatMapped = Result.flatMap<number, string, number>(result, (x: number) => Result.ok(x * 2));
      assert.ok(!flatMapped.ok);
      if (!flatMapped.ok) assert.strictEqual(flatMapped.error, 'error');
    });

    it('should unwrap Ok', () => {
      const result = Result.ok(42);
      assert.strictEqual(Result.unwrap(result), 42);
    });

    it('should throw on unwrap Err', () => {
      const result = Result.err('error');
      assert.throws(() => Result.unwrap(result), /Result.unwrap called on Err/);
    });
  });

  describe('SystemClock', () => {
    it('should return current time', () => {
      const before = new Date();
      const now = SystemClock.now();
      const after = new Date();
      assert.ok(now >= before && now <= after);
    });
  });

  describe('ID parsers', () => {
    it('should parse valid GuildId', () => {
      const result = parseGuildId('123456789012345678');
      assert.ok(result.ok);
      if (result.ok) assert.strictEqual(result.value, '123456789012345678');
    });

    it('should reject invalid GuildId', () => {
      const result = parseGuildId('not-a-number');
      assert.ok(!result.ok);
    });

    it('should parse valid ChannelId', () => {
      const result = parseChannelId('123456789012345678');
      assert.ok(result.ok);
    });

    it('should parse valid UserId', () => {
      const result = parseUserId('123456789012345678');
      assert.ok(result.ok);
    });

    it('should parse valid RoleId', () => {
      const result = parseRoleId('123456789012345678');
      assert.ok(result.ok);
    });

    it('should parse valid MessageId', () => {
      const result = parseMessageId('123456789012345678');
      assert.ok(result.ok);
    });

    it('should parse valid TicketId', () => {
      const result = parseTicketId('ticket-abc123');
      assert.ok(result.ok);
    });

    it('should reject invalid TicketId', () => {
      const result = parseTicketId('ticket with spaces');
      assert.ok(!result.ok);
    });

    it('should parse valid RegistrationId', () => {
      const result = parseRegistrationId('reg-xyz789');
      assert.ok(result.ok);
    });

    it('should parse valid IsoDate', () => {
      const result = parseIsoDate('2024-01-15');
      assert.ok(result.ok);
      if (result.ok) assert.strictEqual(result.value, '2024-01-15');
    });

    it('should reject invalid IsoDate', () => {
      const result = parseIsoDate('01-15-2024');
      assert.ok(!result.ok);
    });

    it('should parse valid IsoDateTime', () => {
      const result = parseIsoDateTime('2024-01-15T00:00:00.000Z');
      assert.ok(result.ok);
    });

    it('should reject invalid IsoDateTime', () => {
      const result = parseIsoDateTime('not-a-date');
      assert.ok(!result.ok);
    });
  });

  describe('generateId', () => {
    it('should generate unique IDs', () => {
      const ids = new Set<string>();
      for (let i = 0; i < 100; i++) {
        ids.add(generateId());
      }
      assert.strictEqual(ids.size, 100);
    });

    it('should include prefix', () => {
      const id = generateId('ticket-');
      assert.ok(id.startsWith('ticket-'));
    });
  });
});
