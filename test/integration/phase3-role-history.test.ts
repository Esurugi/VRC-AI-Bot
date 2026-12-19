import {test} from 'node:test';
import assert from 'node:assert/strict';
import {withRoom, guild, quest, mention, follow} from './phase3-room.js';

// VRC.02.03 既知の公開停止は、通知の種類によらず同じように扱う。
for (const revoke of [true, false]) {
  test('再起動直後のロール変更 ' + (revoke ? '一度でも公開を失えば引き継がない' : '公開が続くなら会話を引き継ぐ'), () =>
    withRoom(async r => {
      // 前提 公開だった話題の記録だけが残っている
      await r.boot();
      await r.receive(r.message(quest));
      await r.boot();
      // もし 新着の前にロール変更が起こり、再公開後に新しく呼びかけられる
      r.controls.visible = !revoke;
      r.controller().guildRolesChanged(guild);
      r.controls.visible = true;
      r.controller().guildRolesChanged(guild);
      await r.receive(r.message(mention + follow, 'new'));
      // ならば 公開中断前の発言を検索・生成に使わない
      assert.equal(r.searches.length, revoke ? 0 : 1);
      assert.equal(r.prompts.length, revoke ? 0 : 1);
      assert.deepEqual(r.sent.map(m => m.reply?.messageReference), ['new']);
      if (revoke) assert.doesNotMatch(r.sent[0]?.content ?? '', /Quest|PhysBones/);
      else assert.match(r.sent[0]?.content ?? '', /Quest単体/);
    }));
}
