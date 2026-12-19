// Exercise the real lifecycle and SQLite with synthetic Discord, search and generation.
import assert from 'node:assert/strict';
import { withRoom, mention, follow, quest, guild, person } from '../../test/integration/phase3-room.ts';

const evidence = process.argv[2] === '--evidence' ? process.argv[3] : undefined;
console.log('オフライン再生。Discord・検索・生成の外部応答は合成。実投稿なし。');
await withRoom(async r => {
  async function say(text, expected) {
    const m = r.message(text);
    const count = r.sent.length;
    const outcome = await r.receive(m);
    const response = r.sent[count];
    assert.equal(outcome?.action, expected);
    if (expected === 'reply') {
      assert.equal(response?.reply?.messageReference, m.id);
      assert.equal(response.allowedMentions.repliedUser, false);
      assert.deepEqual(response.allowedMentions.parse, []);
    } else assert.equal(response, undefined);
    console.log(JSON.stringify({
      input: text.replace(mention, '@ティラピコ '), output: response?.content ?? '沈黙',
      reason: outcome.why, calls: outcome.calls,
    }));
  }

  r.advance(-60_000);
  await r.boot();
  await say('あと一人で揃うね', 'silent');
  await say('全員揃った！', 'silent');
  assert.deepEqual(r.prompts, []);
  await say(mention + '今日初めてLTできたよ', 'reply');
  assert.match(r.sent[0].content, /おつかれ/);
  await say(quest, 'silent');
  const live = await r.boot();
  await say(mention + follow, 'reply');
  assert.match(r.sent[1].content, /Quest単体.*\n出典/);
  r.controls.failModel = true;
  await say(mention + 'おはよう！', 'silent');
  assert.deepEqual(r.httpFailures, [429]);
  assert.match(r.warnings.join(' '), /rate_limited/);

  const ctx = { guildId: guild, channelId: '100000000000000091', userId: person, roleIds: [], privateChannel: true };
  const ticket = await live.services.tickets.open(ctx);
  assert.equal(ticket.ok, true);
  assert.equal(r.weekly.length, 0);
  r.advance(60_000);
  assert.equal((await live.runtime.tick()).ok, true);
  assert.equal(r.weekly.length, 1);
  const ops = await r.boot('ops');
  assert.equal(ops.runtime.chatSearchController, undefined);
  assert.deepEqual(await ops.services.tickets.lookup(ctx), ticket);
  assert.deepEqual(await ops.runtime.tick(), { ok: true, value: 'already_sent' });
  assert.equal(r.weekly.length, 1);
  console.log('429 後に LT 受付、月曜18時の告知1件。運営のみで再起動後、同じ受付を照合。再送0件。');
}, evidence);
