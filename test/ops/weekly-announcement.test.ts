import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Result, type IsoDate } from '../../src/shared/types.js';
import { date, fixture, testChannel } from './publication-fixture.js';

test('JST half-open window; restart catch-up exactly once; no LT; separate test send', async t => {
  const { service, calls, restart, at, db } = fixture(t);
  assert.match(Result.unwrap(service.preview(date)).embed.description ?? '', /今週はなし/);
  Result.unwrap(await service.testWeekly(date,testChannel));
  assert.equal(calls[0]?.allowEveryoneMention,false);
  assert.equal(calls[0]?.channelId,testChannel);
  assert.equal(db.prepare('SELECT 1 FROM delivery_attempts').get(),undefined);
  at('17:59:59');
  assert.equal(Result.unwrap(await service.tick()),'outside_window');
  at('21:00:00');
  assert.equal(Result.unwrap(await service.tick()),'outside_window');
  at('20:59:59');
  assert.equal(Result.unwrap(await restart().tick()),'123');
  assert.equal(Result.unwrap(await service.tick()),'already_sent');
  assert.equal(calls.length,2);
  assert.equal(calls[1]?.allowEveryoneMention,true);
  assert.match(calls[1]?.content ?? '',/@everyone/);
});

test('skip, reinstate, update and concurrent claim at 18:00', async t => {
  const { service, calls, restart, register } = fixture(t);
  Result.unwrap(service.adjust(date,'','',true));
  assert.equal(Result.unwrap(await service.tick()),'skipped');
  const next = '2026-01-19' as IsoDate;
  assert.equal(Result.unwrap(service.exportPublic([next])).meetups[0]?.meetupNumber,2);
  Result.unwrap(service.adjust(date,'調整済','お知らせ',false));
  register('公開LT');
  const first = service.tick();
  assert.equal((await restart().tick()).ok,false);
  Result.unwrap(await first);
  assert.equal(calls.length,1);
  assert.match(calls[0]?.embed.title ?? '',/調整済/);
  assert.match(calls[0]?.embed.description ?? '',/公開LT/);
  Result.unwrap(service.adjust(date,'変更','',false));
  assert.equal(Result.unwrap(service.preview(date)).weeklyStatus,'sent_changed');
  assert.equal(Result.unwrap(await service.tick()),'already_sent');
});

test('remote failure, empty ID and local commit failure block automatic retry', async t => {
  for (const mode of ['throw','empty','commit','error']) {
    const { service, sender, restart, db } = fixture(t);
    let attempts = 0;
    if (mode === 'commit') db.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON scheduled_deliveries
      BEGIN SELECT RAISE(ABORT, 'failure'); END`);
    sender.postWeeklyAnnouncement = async () => {
      attempts++;
      if (mode === 'throw') throw new Error('timeout');
      if (mode === 'error') return { ok: false, error: 'remote' };
      return { ok: true, value: mode === 'empty' ? '' : '123' };
    };
    assert.equal(Result.unwrapErr(await service.tick()),'delivery_unknown');
    assert.equal(Result.unwrapErr(await restart().tick()),'delivery_unknown');
    assert.equal(attempts,1);
    assert.equal(db.prepare('SELECT 1 FROM scheduled_deliveries').get(),undefined);
  }
});

test('event date is Monday in JST rather than UTC midnight', t => {
  const { service } = fixture(t);
  assert.equal(service.preview(date).ok,true);
  assert.equal(Result.unwrapErr(service.preview('2026-01-13' as IsoDate)),'invalid_date');
});
