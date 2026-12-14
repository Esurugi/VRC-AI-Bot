// test/platform/openrouter-budget-guard.test.ts
// Unit tests for rate-budget-guard.ts

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { InMemoryRateBudgetGuard, SqliteRateBudgetGuard, createRateBudgetGuard } from '../../src/platform/llm/rate-budget-guard.js';
import type { Clock, RateBudgetGuardConfig } from '../../src/platform/llm/ports.js';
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

// Test clock that can be controlled
class TestClock implements Clock {
  private currentTime: Date;

  constructor(initialTime: Date = new Date()) {
    this.currentTime = initialTime;
  }

  now(): Date {
    return new Date(this.currentTime);
  }

  advance(ms: number): void {
    this.currentTime = new Date(this.currentTime.getTime() + ms);
  }

  setTime(date: Date): void {
    this.currentTime = new Date(date);
  }
}

function createConfig(clock: Clock, rpmLimit = 20, rpdLimit = 50): RateBudgetGuardConfig {
  return { rpmLimit, rpdLimit, clock };
}

describe('InMemoryRateBudgetGuard', () => {
  let clock: TestClock;
  let guard: InMemoryRateBudgetGuard;

  beforeEach(() => {
    clock = new TestClock(new Date('2024-01-15T00:00:00Z')); // JST: 2024-01-15 09:00
    guard = new InMemoryRateBudgetGuard(createConfig(clock));
  });

  it('should allow requests under limits', async () => {
    const result = await guard.checkBudget();
    assertOk(result);
  });

  it('should track minute-level rate limit', async () => {
    // Make 20 requests (rpmLimit = 20)
    for (let i = 0; i < 20; i++) {
      const check = await guard.checkBudget();
      assertOk(check);
      await guard.recordRequest('ok');
    }

    // 21st request should be rate limited
    const check = await guard.checkBudget();
    assert.strictEqual(assertErr(check, 'Should be rate limited'), 'rate_limited');
  });

  it('should reset minute window after 60 seconds', async () => {
    // Exhaust minute limit
    for (let i = 0; i < 20; i++) {
      await guard.checkBudget();
      await guard.recordRequest('ok');
    }
    assert.strictEqual(assertErr(await guard.checkBudget()), 'rate_limited');

    // Advance time by 61 seconds
    clock.advance(61 * 1000);

    // Should be allowed again
    const result = await guard.checkBudget();
    assertOk(result);
  });

  it('should track daily budget (JST)', async () => {
    // Make 50 requests (rpdLimit = 50)
    for (let i = 0; i < 50; i++) {
      assertOk(await guard.checkBudget());
      await guard.recordRequest('ok');
      clock.advance(61_000);
    }

    // 51st request should be budget exhausted
    const check = await guard.checkBudget();
    assert.strictEqual(assertErr(check, 'Should be budget exhausted'), 'budget_exhausted');
  });

  it('should reset daily budget at JST midnight', async () => {
    // Exhaust daily limit
    for (let i = 0; i < 50; i++) {
      assertOk(await guard.checkBudget());
      await guard.recordRequest('ok');
      clock.advance(61_000);
    }
    assert.strictEqual(assertErr(await guard.checkBudget()), 'budget_exhausted');

    clock.setTime(new Date('2024-01-15T14:59:59.999Z'));
    assert.strictEqual(assertErr(await guard.checkBudget()), 'budget_exhausted');
    clock.setTime(new Date('2024-01-15T15:00:00.000Z')); // JST 2024-01-16 00:00

    // Should be allowed again
    const result = await guard.checkBudget();
    assertOk(result);
  });

  it('should report correct remaining counts', async () => {
    await guard.checkBudget();
    await guard.recordRequest('ok');
    await guard.checkBudget();
    await guard.recordRequest('ok');

    const status = await guard.getStatus();
    assert.strictEqual(status.remainingMinute, 18); // 20 - 2
    assert.strictEqual(status.remainingDay, 48); // 50 - 2
    assert.strictEqual(status.degraded, false);
  });

  it('should report degraded state when rate limited', async () => {
    for (let i = 0; i < 20; i++) {
      await guard.checkBudget();
      await guard.recordRequest('ok');
    }

    const status = await guard.getStatus();
    assert.strictEqual(status.remainingMinute, 0);
    assert.strictEqual(status.degraded, true);
    assert.strictEqual(status.degradationReason, 'rate_limited');
  });

  it('should report degraded state when budget exhausted', async () => {
    for (let i = 0; i < 50; i++) {
      assertOk(await guard.checkBudget());
      await guard.recordRequest('ok');
      clock.advance(61_000);
    }

    const status = await guard.getStatus();
    assert.strictEqual(status.remainingDay, 0);
    assert.strictEqual(status.degraded, true);
    assert.strictEqual(status.degradationReason, 'budget_exhausted');
  });

  it('should reset all state', async () => {
    for (let i = 0; i < 10; i++) {
      await guard.checkBudget();
      await guard.recordRequest('ok');
    }

    await guard.reset();

    const status = await guard.getStatus();
    assert.strictEqual(status.remainingMinute, 20);
    assert.strictEqual(status.remainingDay, 50);
    assert.strictEqual(status.degraded, false);
  });

  it('should handle different outcomes', async () => {
    await guard.checkBudget();
    await guard.recordRequest('rate_limited');
    await guard.checkBudget();
    await guard.recordRequest('error');

    const status = await guard.getStatus();
    assert.strictEqual(status.remainingMinute, 18);
    assert.strictEqual(status.remainingDay, 48);
  });
});

describe('SqliteRateBudgetGuard', () => {
  let clock: TestClock;
  let db: Database.Database;
  let guard: SqliteRateBudgetGuard;

  beforeEach(() => {
    clock = new TestClock(new Date('2024-01-15T00:00:00Z'));
    db = new Database(':memory:');
    guard = new SqliteRateBudgetGuard(db, createConfig(clock));
  });

  afterEach(() => {
    db.close();
  });

  it('should persist across instances', async () => {
    // Use first guard
    for (let i = 0; i < 5; i++) {
      const check = await guard.checkBudget();
      assertOk(check);
      await guard.recordRequest('ok');
    }

    // Create new guard with same database
    const guard2 = new SqliteRateBudgetGuard(db, createConfig(clock));
    const status = await guard2.getStatus();
    assert.strictEqual(status.remainingMinute, 15);
    assert.strictEqual(status.remainingDay, 45);
  });

  it('should enforce minute limit', async () => {
    for (let i = 0; i < 20; i++) {
      const check = await guard.checkBudget();
      assertOk(check);
      await guard.recordRequest('ok');
    }

    const check = await guard.checkBudget();
    assert.strictEqual(assertErr(check), 'rate_limited');
  });

  it('should enforce daily limit', async () => {
    for (let i = 0; i < 50; i++) {
      assertOk(await guard.checkBudget());
      await guard.recordRequest('ok');
      clock.advance(61_000);
    }

    const check = await guard.checkBudget();
    assert.strictEqual(assertErr(check), 'budget_exhausted');
  });

  it('should reset daily at JST midnight', async () => {
    for (let i = 0; i < 50; i++) {
      assertOk(await guard.checkBudget());
      await guard.recordRequest('ok');
      clock.advance(61_000);
    }
    assert.strictEqual(assertErr(await guard.checkBudget()), 'budget_exhausted');

    clock.setTime(new Date('2024-01-15T14:59:59.999Z'));
    assert.strictEqual(assertErr(await guard.checkBudget()), 'budget_exhausted');
    clock.setTime(new Date('2024-01-15T15:00:00.000Z'));

    const result = await guard.checkBudget();
    assertOk(result);
  });

  it('should report correct status', async () => {
    await guard.checkBudget();
    await guard.recordRequest('ok');

    const status = await guard.getStatus();
    assert.strictEqual(status.remainingMinute, 19);
    assert.strictEqual(status.remainingDay, 49);
  });
});

describe('createRateBudgetGuard factory', () => {
  let clock: TestClock;
  let db: Database.Database;

  beforeEach(() => {
    clock = new TestClock(new Date('2024-01-15T00:00:00Z'));
    db = new Database(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('should create InMemoryRateBudgetGuard for memory type', () => {
    const guard = createRateBudgetGuard('memory', createConfig(clock));
    assert.ok(guard instanceof InMemoryRateBudgetGuard);
  });

  it('should create SqliteRateBudgetGuard for sqlite type', () => {
    const guard = createRateBudgetGuard('sqlite', createConfig(clock), db);
    assert.ok(guard instanceof SqliteRateBudgetGuard);
  });

  it('should throw for sqlite type without database', () => {
    assert.throws(() => {
      createRateBudgetGuard('sqlite', createConfig(clock));
    }, /SQLite database required/);
  });
});

describe('Free model validation (from ports)', () => {
  // This is tested via the validateFreeModel function in ports.ts
  // but we can import and test here too
  it('should reject non-free models', async () => {
    const { validateFreeModel } = await import('../../src/platform/llm/ports.js');
    const result = validateFreeModel('gpt-4');
    assert.ok(!result.ok);
    assert.ok(result.error.includes('free model'));
  });

  it('should accept :free tagged models', async () => {
    const { validateFreeModel } = await import('../../src/platform/llm/ports.js');
    const result = validateFreeModel('meta-llama/llama-3.1-8b-instruct:free');
    assert.ok(result.ok);
  });

  it('should accept openrouter/free router alias and reject similar prefixes', async () => {
    const { validateFreeModel } = await import('../../src/platform/llm/ports.js');
    const accepted = validateFreeModel('openrouter/free');
    assert.ok(accepted.ok);
    const rejected = validateFreeModel('openrouter/free-model');
    assert.ok(!rejected.ok);
  });

  it('rejects paid model override in OpenRouterClient.complete without calling fetch', async () => {
    const { OpenRouterClient } = await import('../../src/platform/llm/openrouter-client.js');
    let fetchCalls = 0;
    const client = new OpenRouterClient({
      apiKey: 'test-key',
      model: 'meta-llama/llama-3.1-8b-instruct:free',
      rpmLimit: 20,
      rpdLimit: 50,
      clock: { now: () => new Date('2026-01-12T00:00:00Z') },
      fetchImpl: (async () => {
        fetchCalls++;
        return new Response(JSON.stringify({
          id: 'ok',
          model: 'meta-llama/llama-3.1-8b-instruct:free',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hi' } }],
        }), { status: 200 });
      }) as typeof fetch,
    });

    const paidResult = await client.complete({
      model: 'openai/gpt-4o',
      messages: [{ role: 'user', content: 'hello' }],
    });
    assert.strictEqual(paidResult.ok, false);
    assert.strictEqual(fetchCalls, 0);

    const freeResult = await client.complete({
      model: 'google/gemma-2-9b-it:free',
      messages: [{ role: 'user', content: 'hello' }],
    });
    assert.strictEqual(freeResult.ok, true);
    assert.strictEqual(fetchCalls, 1);
  });
});
