import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Result } from '../../src/shared/types.js';
import { date, actor, fixture, testChannel } from './publication-fixture.js';

test('manual calendar state keeps submitted version, rejects stale hash, never posts', t => {
  const { service, calls, register, restart } = fixture(t);
  const initial = Result.unwrap(service.prepareCalendar(date));
  assert.equal(initial.status,'unsubmitted');
  assert.match(initial.text,/手動/);
  Result.unwrap(service.setCalendar(date,actor,true,initial.hash));
  assert.equal(Result.unwrap(restart().prepareCalendar(date)).status,'submitted');
  register('更新後');
  const changed = Result.unwrap(service.prepareCalendar(date));
  assert.equal(changed.status,'submitted_changed');
  assert.match(changed.text,/更新後/);
  assert.equal(Result.unwrapErr(service.setCalendar(date,actor,true,initial.hash)),'stale_calendar');
  Result.unwrap(service.setCalendar(date,actor,false,changed.hash));
  assert.equal(Result.unwrap(service.prepareCalendar(date)).status,'unsubmitted');
  assert.equal(calls.length,0);
});

test('opening uses separate durable key, test never pings or persists', async t => {
  const { service, calls, db, restart } = fixture(t);
  Result.unwrap(await service.testOpening(date,testChannel,'@everyone'));
  assert.equal(calls[0]?.allowEveryoneMention,false);
  assert.doesNotMatch(JSON.stringify(calls[0]),/@everyone/);
  assert.equal(db.prepare('SELECT 1 FROM opening_notices').get(),undefined);
  Result.unwrap(await service.tick());
  assert.equal(Result.unwrap(await service.open(actor,'入口はこちら')),'456');
  assert.equal(Result.unwrap(await restart().open(actor)),'already_sent');
  assert.equal(calls.length,3);
  assert.match(calls[2]?.content ?? '',/@everyone/);
  assert.equal(db.prepare('SELECT message_id FROM opening_notices').pluck().get(),'456');
});

test('ambiguous opening post cannot be retried after service restart', async t => {
  const { service, sender, restart, db } = fixture(t);
  let count = 0;
  sender.postOpeningNotice = async () => { count++; throw new Error('timeout'); };
  assert.equal(Result.unwrapErr(await service.open(actor)),'delivery_unknown');
  assert.equal(Result.unwrapErr(await restart().open(actor)),'delivery_unknown');
  assert.equal(count,1);
  assert.equal(db.prepare('SELECT 1 FROM opening_notices').get(),undefined);
});
