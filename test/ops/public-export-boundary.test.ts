import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Result } from '../../src/shared/types.js';
import { actor, date, fixture } from './publication-fixture.js';

test('only allowlisted confirmed fields of target guild reach any publication', async t => {
  const { db, service, calls, register } = fixture(t);
  register('公開LT');
  register('SECRET_cancelled','cancelled');
  register('SECRET_foreign','confirmed','other');
  db.exec(`INSERT INTO lt_tickets
    (ticket_id,guild_id,ticket_channel_id,applicant_user_id,status,private_notes,draft_title,created_at,updated_at)
    SELECT 'SECRET_ticket',guild_id,'SECRET_channel','SECRET_applicant','confirmed','SECRET_notes',
      'SECRET_draft',confirmed_at,updated_at FROM lt_registrations WHERE public_title='公開LT';
    UPDATE lt_registrations SET ticket_id='SECRET_ticket' WHERE public_title='公開LT';`);
  const bundle = Result.unwrap(service.exportPublic([date]));
  assert.deepEqual(bundle.meetups[0]?.ltSlots[0],{
    slotIndex: 1, speakerName: '登壇者', title: '公開LT', summary: '公開概要', status: 'confirmed'
  });
  Result.unwrap(await service.tick());
  Result.unwrap(await service.open(actor));
  for (const output of [bundle,Result.unwrap(service.preview(date)),Result.unwrap(service.prepareCalendar(date)),...calls]) {
    assert.match(JSON.stringify(output),/公開LT/);
    assert.doesNotMatch(JSON.stringify(output),/SECRET|ticketId|registrationId|confirmedByUserId|cancelReason/);
  }
});
