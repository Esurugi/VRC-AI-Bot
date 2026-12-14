import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import { SqliteClient } from '../../../src/platform/storage/sqlite-client.js';
import { SqliteOpsRepository } from '../../../src/platform/storage/repositories/index.js';
import { LtTicketService } from '../../../src/core/ops/services/lt-ticket-service.js';
import type { OpsScheduleConfig } from '../../../src/core/ops/domain/types.js';
import type { LtContext, LtProposal, LtResult } from '../../../src/core/ops/domain/lt-ticket.js';
import type { ChannelId, GuildId, IsoDate, RegistrationId, RoleId, UserId } from '../../../src/shared/types.js';

const guildId = '10000000000000000' as GuildId;
const operatorRole = '20000000000000000' as RoleId;
const date = '2030-01-07' as IsoDate;
const config: OpsScheduleConfig = {
  guildId, announceChannelId: '30000000000000000' as ChannelId, ltPanelChannelId: '30000000000000001' as ChannelId,
  operatorRoleIds: [operatorRole], timezone: 'Asia/Tokyo', announceWeekday: 1, announceTime: '18:00',
  eventTime: '21:00', firstEventDate: date, skipDates: [], maxSlotsPerMeetup: 2,
  embedTemplatePath: '', vrcGroupUrl: '', vrcCalendarFormUrl: '', meetupTitlePrefix: '',
};
const clock = { now: () => new Date('2030-01-01T00:00:00Z') };
function unwrap<T>(result: LtResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}
async function fixture(service: LtTicketService, suffix: number) {
  const ctx: LtContext = {
    guildId, channelId: ('4000000000000000' + suffix) as ChannelId,
    userId: ('5000000000000000' + suffix) as UserId, roleIds: [], privateChannel: true,
  };
  const op = { ...ctx, userId: '60000000000000000' as UserId, roleIds: [operatorRole] };
  const { ticketId } = unwrap(await service.open(ctx, {
    privateNotes: 'SECRET-note', draftTitle: 'SECRET-title', draftSpeakerName: 'SECRET-speaker', draftSummary: 'SECRET-summary',
  }));
  const candidate = { ticketId, eventDate: date, slotIndex: 1, publicTitle: 'Title',
    publicSpeakerName: 'Alice', publicSummary: '' };
  return { ctx, op, candidate, proposal: unwrap(await service.propose(op, candidate)) };
}

// Each worker imports the real service via tsx and opens its own SQLite connection.
// Both must reach the barrier before either can try the transaction.
function compete(path: string, ctx: LtContext, proposal: LtProposal, gate: SharedArrayBuffer) {
  return new Promise<LtResult<{registrationId: RegistrationId}>>((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData: d } = require('node:worker_threads');
      require('tsx/cjs');
      const { SqliteClient } = require(d.storage);
      const { SqliteOpsRepository } = require(d.repo);
      const { LtTicketService } = require(d.service);
      const db = new SqliteClient({path: d.path});
      const service = new LtTicketService(new SqliteOpsRepository(db), d.config, {now: () => new Date(d.now)});
      const gate = new Int32Array(d.gate);
      if (Atomics.add(gate,0,1) === 0) {
        if (Atomics.wait(gate,0,1,10000) === 'timed-out') throw Error('race barrier timeout');
      } else Atomics.notify(gate,0);
      service.confirm(d.ctx,d.proposal).then(result => {
        db.close();
        parentPort.postMessage(result);
      });
    `, { eval: true, workerData: {
      path, ctx, proposal, config, gate, now: clock.now().toISOString(),
      storage: join(process.cwd(), 'src/platform/storage/sqlite-client.ts'),
      repo: join(process.cwd(), 'src/platform/storage/repositories/index.ts'),
      service: join(process.cwd(), 'src/core/ops/services/lt-ticket-service.ts'),
    } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error('worker exited without result: ' + code)));
  });
}

test('separate connections race: one winner, cancellation releases slot, replay rejected', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lt-race-'));
  const path = join(dir, 'ops.db');
  const db = new SqliteClient({ path });
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.ok(db.applyMigrations().ok);
  const repo = new SqliteOpsRepository(db, clock);
  const service = new LtTicketService(repo, config, clock);
  const a = await fixture(service, 1);
  const b = await fixture(service, 2);
  const gate = new SharedArrayBuffer(4);
  const [left, right] = await Promise.all([compete(path, a.ctx, a.proposal, gate), compete(path, b.ctx, b.proposal, gate)]);
  const winner = left.ok ? a : b;
  const other = left.ok ? b : a;
  const { registrationId } = unwrap(left.ok ? left : right);
  assert.deepEqual(left.ok ? right : left, { ok: false, error: 'slot_conflict' });
  const rows = await repo.listConfirmedRegistrationsByDate(guildId, date);
  assert.ok(rows.ok);
  assert.equal(rows.value.length, 1);
  assert.doesNotMatch(JSON.stringify(rows.value), /SECRET/);
  assert.deepEqual(await service.confirm(winner.ctx, winner.proposal), { ok: false, error: 'ticket_already_confirmed' });
  assert.equal((await service.cancel(other.op, registrationId, 'wrong channel')).ok, false);
  unwrap(await service.cancel(winner.op, registrationId, 'cancelled'));
  unwrap(await service.confirm(other.ctx, other.proposal));
});

test('same-slot revision, ACL, skipped date and conditional update rollback', async t => {
  const db = SqliteClient.createMemory(clock);
  t.after(() => db.close());
  assert.ok(db.applyMigrations().ok);
  const service = new LtTicketService(new SqliteOpsRepository(db, clock), config, clock);
  const { ctx, op, candidate, proposal } = await fixture(service, 3);
  assert.equal((await service.propose(ctx, candidate)).ok, false);
  const revised = unwrap(await service.propose(op, { ...candidate, publicTitle: 'Revised' }));
  assert.equal(revised.version, proposal.version + 1);
  assert.equal((await service.confirm(ctx, proposal)).ok, false);
  for (const bad of [op, { ...ctx, privateChannel: false }, { ...ctx, guildId: 'other' as GuildId },
    { ...ctx, channelId: 'other' as ChannelId }]) {
    assert.equal((await service.confirm(bad, revised)).ok, false);
  }
  assert.equal((await service.confirm(ctx, { ...revised, slotIndex: 2 })).ok, false);
  assert.equal((await service.confirm(ctx, { ...revised, eventDate: '2030-01-14' as IsoDate })).ok, false);
  db.prepare('INSERT INTO meetup_occurrences(event_date,meetup_number,is_skipped,updated_at) VALUES (?,1,1,?)')
    .run(date, clock.now().toISOString());
  assert.equal((await service.confirm(ctx, revised)).ok, false);
  assert.ok(db.exec(`DELETE FROM meetup_occurrences;
    CREATE TRIGGER ignore_confirm BEFORE UPDATE ON lt_tickets WHEN NEW.status='confirmed'
    BEGIN SELECT RAISE(IGNORE); END;`).ok);
  assert.deepEqual(await service.confirm(ctx, revised), { ok: false, error: 'db_error' });
  assert.deepEqual(db.prepare('SELECT * FROM lt_registrations').all(), []);
  assert.ok(db.exec('DROP TRIGGER ignore_confirm').ok);
  unwrap(await service.confirm(ctx, { ...revised, publicTitle: 'tampered' } as LtProposal));
  assert.deepEqual(db.prepare('SELECT public_title,public_summary FROM lt_registrations').get(),
    { public_title: 'Revised', public_summary: '' });
});
