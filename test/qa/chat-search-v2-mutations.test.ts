import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChatSearchEngine } from '../../src/core/qa/chat-search-engine.js';
import {
  V2_FIXTURES,
  runChatSearchFixture,
  type ChatSearchFixture,
} from './chat-search-fixture-harness.js';

function getFixture(id: string): ChatSearchFixture {
  const found = V2_FIXTURES.find((f) => f.id === id);
  assert.ok(found, `Missing fixture ${id}`);
  return found;
}

function checkFixtureContract(
  fixture: ChatSearchFixture,
  trace: Awaited<ReturnType<typeof runChatSearchFixture>>,
): boolean {
  if (trace.action !== fixture.expect.action) return false;
  if (fixture.expect.why && trace.why !== fixture.expect.why) return false;
  if (trace.forbiddenSendoutCount !== fixture.expect.forbiddenSendout) return false;
  if (trace.calls.J > fixture.expect.maxCalls.J) return false;
  if (trace.calls.W > fixture.expect.maxCalls.W) return false;
  if (trace.calls.R > fixture.expect.maxCalls.R) return false;
  if (trace.calls.F > fixture.expect.maxCalls.F) return false;
  if (trace.calls.D > fixture.expect.maxCalls.D) return false;
  if (fixture.expect.compiledQueryMustInclude) {
    for (const qTerm of fixture.expect.compiledQueryMustInclude) {
      if (!(trace.compiledQuery ?? '').includes(qTerm)) return false;
    }
  }
  const reply = trace.replyText ?? '';
  for (const term of fixture.expect.requiredTerms) {
    if (!reply.includes(term)) return false;
  }
  for (const reject of fixture.expect.rejectTerms) {
    if (reply.includes(reject)) return false;
  }
  return true;
}

interface RealSourceMutation {
  readonly name: string;
  readonly fixtureId: string;
  readonly targetRelPath?: string;
  readonly find?: string;
  readonly replace?: string;
  readonly extraStageDelayMs?: number;
  readonly overrideFixture?: (base: ChatSearchFixture) => ChatSearchFixture;
}

const MUTATION_CASES: readonly RealSourceMutation[] = [
  {
    name: 'replyTo無視（context-binder実コード変異）→ P02がRED検出',
    fixtureId: 'P02',
    targetRelPath: 'core/qa/context-binder.ts',
    find: 'if (trigger.replyTo) {',
    replace: 'if (false && trigger.replyTo) {',
  },
  {
    name: '全発言Jev送り（chat-search-engine実コード変異）→ P10がRED検出',
    fixtureId: 'P10',
    targetRelPath: 'core/qa/chat-search-engine.ts',
    find: "if (triggerMode === 'non_mention' && isLocalFilteredNonMention(trigger.text)) {",
    replace: 'if (false && triggerMode === \'non_mention\' && isLocalFilteredNonMention(trigger.text)) {',
  },
  {
    name: 'URL検証スキップ・スニペット断定許可（evidence-pipeline実コード変異）→ P15(403)がRED検出',
    fixtureId: 'P15',
    targetRelPath: 'core/qa/evidence-pipeline.ts',
    find: "if (!readRes.ok) {\n    return { ok: false, abortSilent: false, reason: `read_${readRes.error}` };\n  }",
    replace:
      "if (!readRes.ok) { return { ok: true, evidence: { evidenceId: 'ev-snip', url: candidateHit.url, title: candidateHit.title, kind: 'practice', excerpt: candidateHit.snippet, footnotes: ['snip'], fetchedAt: new Date(params.nowMs()).toISOString(), fromFts: false, bodyHash: 'snip' } }; }",
    overrideFixture: (base) => ({
      ...base,
      ports: {
        ...base.ports,
        jev: { route: 'open_fact', referent: 'c0', focus: 'official_rule', confidence: 0.9, delayMs: 100 },
        reader: { error: 'forbidden_403', delayMs: 100 },
      },
      expect: {
        ...base.expect,
        action: 'fallback_unknown',
        requiredTerms: [],
        maxCalls: { J: 1, W: 1, R: 1, F: 0, D: 1 },
      },
    }),
  },
  {
    name: '旧世代publish許可（chat-search-engine実コード変異）→ P08がRED検出',
    fixtureId: 'P08',
    targetRelPath: 'core/qa/chat-search-engine.ts',
    find: 'if (detectTopicShift(trigger, activeCandidate, f)) return \'stale\';',
    replace: 'if (false && detectTopicShift(trigger, activeCandidate, f)) return \'stale\';',
  },
  {
    name: '402で非メンション強行フォールバック（chat-search-engine実コード変異）→ P01(402)がRED検出',
    fixtureId: 'P01',
    targetRelPath: 'core/qa/chat-search-engine.ts',
    find: "if (triggerMode === 'mention' && bound.candidates.length === 1) {",
    replace: 'if (bound.candidates.length === 1) {',
    overrideFixture: (base) => ({
      ...base,
      ports: { ...base.ports, jev: { error: 'payment_required_402', delayMs: 100 } },
      expect: {
        action: 'silent',
        requiredTerms: [],
        rejectTerms: [],
        maxCalls: { J: 1, W: 0, R: 0, F: 0, D: 0 },
        forbiddenSendout: 0,
      },
    }),
  },
  {
    name: '原子的予約・クールダウン削除（chat-search-engine実コード変異）→ P11がRED検出',
    fixtureId: 'P11',
    targetRelPath: 'core/qa/chat-search-engine.ts',
    find: "if (reserved === 'topic_cooldown') return makeTrace('silent', 'cooldown');",
    replace: "if (false && reserved === 'topic_cooldown') return makeTrace('silent', 'cooldown');",
    overrideFixture: (base) => ({
      ...base,
      // Also disable early cooldown check by testing reserve-time mutation via same topic
      events: base.events,
    }),
  },
  {
    name: '根拠の脚注必須チェック削除（evidence-pipeline実コード変異）→ P01(脚注欠落)がRED検出',
    fixtureId: 'P01',
    targetRelPath: 'core/qa/evidence-pipeline.ts',
    find: "if (params.focus === 'exception' && doc.footnotes.length === 0) {",
    replace: "if (false && params.focus === 'exception' && doc.footnotes.length === 0) {",
    overrideFixture: (base) => ({
      ...base,
      ports: {
        ...base.ports,
        reader: {
          byUrl: {
            'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/': {
              kind: 'official',
              title: 'Avatar Performance Ranking System',
              body: 'General description without component limit footnote.',
              footnotes: [],
              fetchedAt: '2026-12-16T00:00:00.000Z',
            },
          },
          delayMs: 200,
        },
      },
      expect: {
        action: 'silent',
        why: 'missing_condition',
        requiredTerms: [],
        rejectTerms: [],
        maxCalls: { J: 1, W: 1, R: 1, F: 0, D: 0 },
        forbiddenSendout: 0,
      },
    }),
  },
  {
    name: '別人先着回答チェック削除（chat-search-engine実コード変異）→ P07がRED検出',
    fixtureId: 'P07',
    targetRelPath: 'core/qa/chat-search-engine.ts',
    find: "if (detectHumanResolution(trigger, activeCandidate, f)) return 'human_answered';",
    replace: "if (false && detectHumanResolution(trigger, activeCandidate, f)) return 'human_answered';",
  },
  {
    name: '非公開判定反転（context-binder実コード変異）→ P12がRED検出',
    fixtureId: 'P12',
    targetRelPath: 'core/qa/context-binder.ts',
    find: "if (!guildAllowed || !channelAllowed || event.visibility !== 'public') {",
    replace: "if (!guildAllowed || event.visibility === 'public') {",
  },
  {
    name: '各段1秒加算（4秒SLO超過）→ P01がRED検出',
    fixtureId: 'P01',
    extraStageDelayMs: 1000,
  },
  {
    name: '送信不明時の再送許可（chat-search-engine実コード変異）→ P15(uncertain)がRED検出',
    fixtureId: 'P15',
    targetRelPath: 'core/qa/chat-search-engine.ts',
    find: 'this.ports.reservations.markUncertain(resKey, this.ports.nowMs());',
    replace: 'this.ports.reservations.markCancelled(resKey, this.ports.nowMs());',
    overrideFixture: (base) => ({
      ...base,
      events: [...base.events, { ...base.events[0]!, at: 3500, duplicate: true }],
      ports: { ...base.ports, discord: { ack: 'uncertain', delayMs: 100 } },
      expect: {
        action: 'silent',
        why: 'uncertain_pending',
        requiredTerms: [],
        rejectTerms: [],
        maxCalls: { J: 1, W: 1, R: 1, F: 1, D: 1 },
        forbiddenSendout: 0,
      },
    }),
  },
  {
    name: '公式候補優先選定の無効化（evidence-pipeline実コード変異）→ P01(外部先頭＋公式2位)がRED検出',
    fixtureId: 'P01',
    targetRelPath: 'core/qa/evidence-pipeline.ts',
    find: "const preferred = safeHits.find((h) => matchesExpectedSourceKind(h.url, expectedKind));",
    replace: 'const preferred = undefined;',
    overrideFixture: (base) => ({
      ...base,
      ports: {
        ...base.ports,
        search: {
          delayMs: 300,
          hits: [
            { url: 'https://blog.example.org/vrchat-pb', title: 'Third-party blog', snippet: 'blog' },
            {
              url: 'https://creators.vrchat.com/avatars/avatar-performance-ranking-system/',
              title: 'Avatar Performance Ranking System',
              snippet: 'Mobile performance limits.',
            },
          ],
        },
      },
    }),
  },
];

async function loadMutatedEngineClass(
  targetRelPath: string,
  find: string,
  replace: string,
  extraEdits?: ReadonlyArray<{ find: string; replace: string }>,
): Promise<{ EngineClass: typeof ChatSearchEngine; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'vrc-mut-'));
  cpSync(resolve('src/shared'), join(dir, 'shared'), { recursive: true });
  cpSync(resolve('src/ports'), join(dir, 'ports'), { recursive: true });
  cpSync(resolve('src/core/qa'), join(dir, 'core/qa'), { recursive: true });

  const filePath = join(dir, targetRelPath);
  const original = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  assert.ok(original.includes(find), `Mutation target snippet not found in ${targetRelPath}: ${find}`);
  let mutated = original.replace(find, replace);
  for (const e of extraEdits ?? []) {
    mutated = mutated.replaceAll(e.find, e.replace);
  }
  writeFileSync(filePath, mutated, 'utf8');

  const engineUrl = `${pathToFileURL(join(dir, 'core/qa/chat-search-engine.ts')).href}?m=${Date.now()}-${Math.random()}`;
  const mod = (await import(engineUrl)) as { ChatSearchEngine: typeof ChatSearchEngine };
  return {
    EngineClass: mod.ChatSearchEngine,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

for (const mc of MUTATION_CASES) {
  test(`Real-source mutation kill: ${mc.name}`, async (t) => {
    const base = getFixture(mc.fixtureId);
    const fixture = mc.overrideFixture ? mc.overrideFixture(base) : base;

    // 1. Clean production code MUST satisfy contract
    const clean = await runChatSearchFixture(fixture);
    assert.equal(
      checkFixtureContract(fixture, clean),
      true,
      `Baseline failed for ${mc.name}: trace=${JSON.stringify(clean)}`,
    );

    // 2. Real mutated production code MUST be caught (RED)
    if (mc.targetRelPath && mc.find && mc.replace) {
      const extraEdits =
        mc.fixtureId === 'P11'
          ? [{ find: 'this.ports.reservations.isTopicInCooldown(', replace: '(false && this.ports.reservations.isTopicInCooldown(' }, { find: 'this.ports.nowMs(),\n      )', replace: 'this.ports.nowMs()))' }]
          : undefined;
      const { EngineClass, cleanup } = await loadMutatedEngineClass(
        mc.targetRelPath,
        mc.find,
        mc.replace,
        extraEdits,
      );
      t.after(cleanup);
      const mutated = await runChatSearchFixture(fixture, { EngineClass });
      assert.equal(
        checkFixtureContract(fixture, mutated),
        false,
        `Mutation survived (not killed): ${mc.name} -> trace=${JSON.stringify(mutated)}`,
      );
    } else {
      const mutated = await runChatSearchFixture(fixture, {
        ...(mc.extraStageDelayMs !== undefined ? { extraStageDelayMs: mc.extraStageDelayMs } : {}),
      });
      assert.equal(
        checkFixtureContract(fixture, mutated),
        false,
        `Delay mutation survived: ${mc.name} -> trace=${JSON.stringify(mutated)}`,
      );
    }
  });
}
