import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelId, UserId } from '../../src/shared/types.js';
import { withRoom, mention, quest, follow, thread, room, person, guild } from './phase3-room.js';

// VRC.07.02-04 前提 同じ公開場所でQuestの話をした直後に停止
// もし 再起動後の新しい呼びかけが続きだけを聞く ならば 現在も参照できる話題を補って新着へ一度だけ返信
for (const quoted of [false, true]) {
  test('H1 再開直後の質問だけを受ける ' + (quoted ? '引用あり' : '引用なし'), () => withRoom(async r => {
    await r.boot();
    const prior = r.message(quest);
    await r.receive(prior);
    await r.boot();
    const next = r.message(mention + follow, 'next', room, quoted ? prior.id : undefined);
    await r.receive(next);
    assert.equal(r.searches.length, 1);
    assert.match(r.searches[0]!, /Quest.*PhysBones|PhysBones.*Quest/);
    assert.equal(r.sent.length, 1);
    assert.match(r.sent[0]!.content!, /Quest単体.*\n出典/);
    assert.equal(r.sent[0]?.reply?.messageReference, 'next');
    assert.equal(r.sent[0]?.allowedMentions?.repliedUser, false);
    await r.boot();
    await r.receive(next);
    assert.equal(r.sent.length, 1);
    assert.equal(r.searches.length, 1);
  }));
}

// VRC.07.02-02 前提 停止中に届いた投稿 もし 新規受信として流れる ならば 追いかけない
test('H2 受信した時刻を投稿時刻と取り違えない', () => withRoom(async r => {
  const late = r.message(mention + 'QuestのPhysBones制限は？');
  await r.boot();
  await r.receive(late);
  assert.deepEqual(r.sent, []);
  assert.deepEqual(r.searches, []);
}));

// VRC.02.03 前提 古い文脈が使えない もし 新しい明示呼びかけが来る ならば 本文を外に出さず一問確認
for (const reason of ['別スレッド', '公開不明', '取得失敗', '本文変更', '削除', '長い中断', '権限変更', '話題変更']) {
  test('H3 再開時の境界 ' + reason, () => withRoom(async r => {
    await r.boot();
    const old = r.message(quest + ' 保護対象の文字', 'past', reason === '別スレッド' ? thread : room);
    if (reason !== '公開不明') await r.receive(old);
    if (reason === '権限変更') {
      r.controls.visible = false;
      r.controller().channelVisibilityChanged(guild, room);
      r.controls.visible = true;
    }
    if (reason === '話題変更') await r.receive(r.message('ところで今日のLT、みんな揃ったよ'));
    await r.close();
    if (reason === '削除') r.events.delete(old.id);
    if (reason === '取得失敗') r.controls.canRead = false;
    if (reason === '長い中断') r.advance(3_600_000);
    if (reason === '本文変更') r.message('別の人のKVキャッシュの話', old.id);
    await r.boot();
    await r.receive(r.message(mention + follow));
    assert.deepEqual(r.prompts, []);
    assert.deepEqual(r.searches, []);
    assert.equal(r.sent.length, 1);
    assert.match(r.sent[0]!.content!, /[？?]/);
    assert.doesNotMatch(r.sent[0]!.content!, /製品|正式名|保護対象|Quest|KV/);
  }));
}

// VRC.01.04-01 前提 参照先から質問を補完 もし 検索中に前提を失う ならば 古い文脈で生成・送信しない
for (const reason of ['削除', '編集', '停止', '送信権限喪失']) {
  test('H4 検索中の' + reason, () => withRoom(async r => {
    await r.boot();
    const old = r.message(quest);
    await r.receive(old);
    r.controls.onSearch = async () => {
      if (reason === '削除') await r.controller().messageDelete(old);
      if (reason === '編集') await r.controller().messageUpdate(old, r.message('訂正、PC版だよ', old.id));
      if (reason === '停止') r.controller().close();
      if (reason === '送信権限喪失') r.controls.canSend = false;
    };
    await r.receive(r.message(mention + follow, 'next', room, old.id));
    assert.equal(r.searches.length, 1);
    assert.deepEqual(r.prompts, []);
    assert.deepEqual(r.sent, []);
  }));
}

// VRC.01.01-01 前提 許可された公開スレッド もし 名指しと第三者への言及が続く ならば 呼びかけだけに応答
test('H5 スレッドでのティラピコ宛の明示', () => withRoom(async r => {
  await r.boot();
  await r.receive(r.message('ティラピコ、今日初めてLTできたよ', 'direct', thread));
  await r.receive(r.message('ティラピコの話してたよ', 'other', thread));
  assert.deepEqual(r.sent.map(m => m.reply?.messageReference), ['direct']);
  assert.match(r.sent[0]!.content!, /おつかれ|お疲れ|おめでとう/);
}));

// VRC.07.05 前提 モデルが利用不能 もし 雑談に続いて受付と切戻しを行う ならば 障害を把握でき受付と告知の記録が残る
test('H6 雑談の障害を判別し運営だけに戻せる', () => withRoom(async r => {
  r.advance(-60_000); // Monday 17:59 JST
  r.controls.failModel = true;
  const live = await r.boot();
  assert.equal(r.weekly.length, 0);
  await r.receive(r.message(mention + '今日初めてLTできたよ'));
  assert.deepEqual(r.httpFailures, [429]);
  const ctx = { guildId: guild, channelId: '100000000000000091' as ChannelId, userId: person as UserId, roleIds: [], privateChannel: true } as const;
  const ticket = await live.services.tickets.open(ctx);
  assert.equal(ticket.ok, true);
  assert.equal(r.weekly.length, 0);
  r.advance(60_000);
  const due = await live.runtime.tick();
  assert.equal(due.ok, true);
  assert.equal(r.weekly.length, 1);
  assert.match(JSON.stringify(r.weekly[0]), /2026-12-14/);
  const fallback = await r.boot('ops');
  assert.deepEqual(await fallback.runtime.tick(), { ok: true, value: 'already_sent' });
  assert.deepEqual(await fallback.services.tickets.lookup(ctx), ticket);
  assert.equal(fallback.runtime.chatSearchController, undefined);
  assert.equal(r.weekly.length, 1);
  assert.match(r.warnings.join(' '), /rate_limited|利用制限/);
  assert.doesNotMatch(r.warnings.join(' '), /初めて|offline/);
}));

// VRC.01.02 前提 呼ばれず会話が一区切り もし 全員揃ったと報告 ならば 相づちも照会もない
test('節目の沈黙とshadow時の運営は両立する', () => withRoom(async r => {
  await r.boot('shadow');
  await r.receive(r.message('あと一人で揃うね'));
  await r.receive(r.message('全員揃った！'));
  assert.deepEqual(r.prompts, []);
  assert.deepEqual(r.searches, []);
  assert.equal(r.weekly.length, 1);
  assert.equal(r.traces.length, 2);
  assert.equal(r.traces.every(t => t.action === 'silent' && !t.replyText), true);
}));

// VRC.07.02-04 前提 二つの話題が未解決 もし 再開直後に引用なしで指示語を使う ならば 一度だけ候補を確認
test('H7 どちらの話か一度だけ確認する', () => withRoom(async r => {
  await r.boot();
  await r.receive(r.message('重み量子化とKVキャッシュ圧縮を比べてた'));
  await r.boot();
  await r.receive(r.message(mention + follow, 'question'));
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0]?.content ?? '', /重み量子化.*KVキャッシュ/);
  await r.receive(r.message(mention + 'そのことだよ', 'still-unclear', room, 'question'));
  assert.deepEqual(r.sent.map(m => m.reply?.messageReference), ['question']);
  assert.deepEqual(r.searches, []);
}));

// VRC.01.02 前提 同じ公開の場の人同士 もし 名指しや解決済みの投稿が届く ならば 補足に入らない
test('H8 別の参加者へのメンションは割り込まない', () => withRoom(async r => {
  await r.boot();
  await r.receive(r.message('<@100000000000000007> QuestのPhysBonesって上限超えたらどうなる？'));
  assert.deepEqual(r.sent, []);
  assert.deepEqual(r.searches, []);
}));

// VRC.02.03 前提 親が限定の公開スレッド もし 後から親を公開して再開 ならば 非公開時の内容は使わない
test('親が限定ならスレッド自体が公開でも判断・生成・返信に出さない', () => withRoom(async r => {
  r.controls.visible = false;
  await r.boot();
  await r.receive(r.message(mention + 'QuestのPhysBones制限は？ 限定時の文章', 'private', thread));
  assert.equal(r.sent.length, 0);
  assert.deepEqual(r.prompts, []);
  assert.deepEqual(r.searches, []);
  assert.equal(r.traces[0]?.why, 'scope_denied');
  await r.close();
  r.controls.visible = true;
  await r.boot();
  await r.receive(r.message(mention + follow, 'public', thread));
  assert.deepEqual(r.searches, []);
  assert.deepEqual(r.prompts, []);
  assert.deepEqual(r.sent.map(m => m.reply?.messageReference), ['public']);
  assert.doesNotMatch(r.sent[0]?.content ?? '', /限定時|PhysBones|Quest/);
}));
