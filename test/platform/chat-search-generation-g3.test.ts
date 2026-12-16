import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatSearchEngine, type ChatSearchEngineSettings, type ChatSearchPorts } from '../../src/core/qa/chat-search-engine.js';
import { ChatSearchAnswerAdapter } from '../../src/platform/llm/chat-search-answer-adapter.js';
import type { LlmClient } from '../../src/platform/llm/ports.js';
import { runChatSearchFixture, V2_FIXTURES } from '../qa/chat-search-fixture-harness.js';

const mention = V2_FIXTURES.find(f => f.id === 'P13')!;
const ambient = V2_FIXTURES.find(f => f.id === 'P01')!;
const settings = { ...mention.settings, deadlineMs: 8_000 };

test('P13: the real answer adapter lets generation finish after 2s while the reply is fresh', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const delayMs = 3_400;
  const model = 'liquid/lfm-3-1.7b:free';
  class WithAnswerAdapter extends ChatSearchEngine {
    constructor(config: ChatSearchEngineSettings, ports: ChatSearchPorts) {
      let elapsed = 0;
      const nowMs = () => ports.nowMs() + elapsed;
      const client: LlmClient = {
        getModel: () => model,
        healthCheck: async () => ({ available: true, model, degraded: false }),
        complete: async request => {
          t.mock.timers.tick(delayMs);
          elapsed += delayMs;
          if (request.signal?.aborted) return { ok: false, error: 'aborted' };
          return { ok: true, value: { model, content: 'QuestのPhysBones上限は残るよ。', finishReason: 'stop', latencyMs: delayMs } };
        },
      };
      super(config, { ...ports, nowMs, answer: new ChatSearchAnswerAdapter(client, { nowMs }) });
    }
  }
  const trace = await runChatSearchFixture({ ...mention, settings }, { EngineClass: WithAnswerAdapter });
  assert.equal(trace.action, 'reply', trace.why);
  assert.equal(trace.stageLatencyMs.answer, delayMs);
  assert.equal(trace.calls.F, 1);
  assert.equal(trace.calls.D, 1);
  assert.match(trace.replyText ?? '', /QuestのPhysBones上限/);
});

test('A failed generation after a successful read is not a read failure; ambient failures stay silent', async () => {
  for (const source of [mention, ambient]) {
    const trace = await runChatSearchFixture({
      ...source, settings, ports: { ...source.ports, answer: { delayMs: 350, error: 'transport_error' } },
    });
    assert.equal(trace.calls.R, 1);
    assert.equal(trace.calls.F, 1);
    assert.equal(trace.why, 'answer_transport_error');
    if (source === mention) {
      assert.equal(trace.action, 'fallback_unknown');
      assert.doesNotMatch(trace.replyText ?? '', /本文まで確認できなかった/);
      assert.match(trace.replyText ?? '', /回答|返答|まとめ/);
    } else {
      assert.equal(trace.action, 'silent');
      assert.equal(trace.calls.D, 0);
    }
  }
});

test('A completed generation cannot publish past the deadline or after the source is deleted', async () => {
  const source = mention.events.at(-1)!;
  for (const why of ['deadline_exceeded', 'stale']) {
    const trace = await runChatSearchFixture({
      ...mention, settings,
      events: why === 'stale'
        ? [...mention.events, { ...source, at: source.at + 2_600, version: 2, deleted: true, text: '' }]
        : mention.events,
      ports: { ...mention.ports, answer: { ...mention.ports.answer!, delayMs: why === 'stale' ? 3_400 : 8_100 } },
    });
    assert.equal(trace.calls.F, 1);
    assert.equal(trace.calls.D, 0);
    assert.equal(trace.action, 'silent');
    assert.equal(trace.why, why);
  }
});
