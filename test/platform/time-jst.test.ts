// test/platform/time-jst.test.ts
// Unit tests for time-jst.ts

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  nowJst,
  toJst,
  toUtc,
  formatIsoDateTime,
  formatIsoDateJst,
  parseIsoDateJst,
  getJstDateParts,
  addDays,
  resolveNextMondayIsoDate,
  resolveUpcomingEventDates,
  resolveMeetupCount,
  isWithinAnnouncementWindow,
  resolveNextWeeklyAnnouncementAt,
  startOfDayJst,
  endOfDayJst,
} from '../../src/shared/time-jst.js';
import { parseIsoDate, type IsoDate } from '../../src/shared/types.js';

describe('time-jst', () => {
  const fixedUtc = new Date('2024-01-15T00:00:00Z'); // JST: 2024-01-15 09:00 Monday

  // Helper to create IsoDate branded type
  function iso(date: string): IsoDate {
    const result = parseIsoDate(date);
    if (!result.ok) throw new Error(`Invalid date: ${date}`);
    return result.value;
  }

  describe('formatIsoDateJst', () => {
    it('should format UTC date as JST YYYY-MM-DD', () => {
      // 2024-01-15T00:00:00Z = 2024-01-15 09:00 JST
      assert.strictEqual(formatIsoDateJst(fixedUtc), '2024-01-15');

      // 2024-01-14T15:00:00Z = 2024-01-15 00:00 JST
      assert.strictEqual(formatIsoDateJst(new Date('2024-01-14T15:00:00Z')), '2024-01-15');

      // 2024-01-14T14:59:59Z = 2024-01-14 23:59 JST
      assert.strictEqual(formatIsoDateJst(new Date('2024-01-14T14:59:59Z')), '2024-01-14');
    });
  });

  describe('parseIsoDateJst', () => {
    it('should parse YYYY-MM-DD as UTC midnight JST', () => {
      const date = parseIsoDateJst(iso('2024-01-15'));
      // Should be 2024-01-14T15:00:00.000Z (midnight JST = 15:00 UTC previous day)
      assert.strictEqual(date.toISOString(), '2024-01-14T15:00:00.000Z');
    });
  });

  describe('addDays', () => {
    it('should add days correctly in JST', () => {
      assert.strictEqual(addDays(iso('2024-01-15'), 0), '2024-01-15');
      assert.strictEqual(addDays(iso('2024-01-15'), 1), '2024-01-16');
      assert.strictEqual(addDays(iso('2024-01-15'), 7), '2024-01-22');
      assert.strictEqual(addDays(iso('2024-01-31'), 1), '2024-02-01');
      assert.strictEqual(addDays(iso('2024-12-31'), 1), '2025-01-01');
      assert.strictEqual(addDays(iso('2024-01-15'), -1), '2024-01-14');
    });
  });

  describe('resolveNextMondayIsoDate', () => {
    it('should return same date if already Monday', () => {
      assert.strictEqual(resolveNextMondayIsoDate(iso('2024-01-15')), '2024-01-15'); // Monday
    });

    it('should return next Monday for other weekdays', () => {
      assert.strictEqual(resolveNextMondayIsoDate(iso('2024-01-16')), '2024-01-22'); // Tuesday -> next Monday
      assert.strictEqual(resolveNextMondayIsoDate(iso('2024-01-17')), '2024-01-22'); // Wednesday
      assert.strictEqual(resolveNextMondayIsoDate(iso('2024-01-18')), '2024-01-22'); // Thursday
      assert.strictEqual(resolveNextMondayIsoDate(iso('2024-01-19')), '2024-01-22'); // Friday
      assert.strictEqual(resolveNextMondayIsoDate(iso('2024-01-20')), '2024-01-22'); // Saturday
      assert.strictEqual(resolveNextMondayIsoDate(iso('2024-01-21')), '2024-01-22'); // Sunday
    });
  });

  describe('resolveMeetupCount', () => {
    it('should calculate meetup number correctly', () => {
      // First event 2024-01-15 (Monday), no skips
      assert.strictEqual(resolveMeetupCount(iso('2024-01-15'), [], iso('2024-01-15')), 1);
      assert.strictEqual(resolveMeetupCount(iso('2024-01-15'), [], iso('2024-01-22')), 2);
      assert.strictEqual(resolveMeetupCount(iso('2024-01-15'), [], iso('2024-01-29')), 3);

      // With skip date
      assert.strictEqual(resolveMeetupCount(iso('2024-01-15'), [iso('2024-01-22')], iso('2024-01-15')), 1);
      assert.strictEqual(resolveMeetupCount(iso('2024-01-15'), [iso('2024-01-22')], iso('2024-01-22')), 1); // Skipped
      assert.strictEqual(resolveMeetupCount(iso('2024-01-15'), [iso('2024-01-22')], iso('2024-01-29')), 2); // 2nd actual meetup
    });
  });

  describe('resolveUpcomingEventDates', () => {
    it('should return upcoming Mondays skipping skip dates', () => {
      const config = {
        firstEventDate: iso('2024-01-15'),
        skipDates: [iso('2024-01-22')],
        announceWeekday: 1,
        announceTime: '12:00',
        eventTime: '20:00',
      };

      const dates = resolveUpcomingEventDates(fixedUtc, config, 3);
      assert.deepStrictEqual(dates, ['2024-01-15', '2024-01-29', '2024-02-05']);
    });

    it('should start from next Monday if first event is in past', () => {
      const pastUtc = new Date('2024-02-01T00:00:00Z'); // After first event
      const config = {
        firstEventDate: iso('2024-01-15'),
        skipDates: [],
        announceWeekday: 1,
        announceTime: '12:00',
        eventTime: '20:00',
      };

      const dates = resolveUpcomingEventDates(pastUtc, config, 2);
      assert.deepStrictEqual(dates, ['2024-02-05', '2024-02-12']);
    });
  });

  describe('isWithinAnnouncementWindow', () => {
    it('accepts [18:00, 21:00) JST on the target Monday and rejects boundaries', () => {
      const target = iso('2026-04-20');
      assert.strictEqual(isWithinAnnouncementWindow(new Date('2026-04-20T17:59:59+09:00'), '18:00', '21:00', 1, target), false);
      assert.strictEqual(isWithinAnnouncementWindow(new Date('2026-04-20T18:00:00+09:00'), '18:00', '21:00', 1, target), true);
      assert.strictEqual(isWithinAnnouncementWindow(new Date('2026-04-20T20:59:59+09:00'), '18:00', '21:00', 1, target), true);
      assert.strictEqual(isWithinAnnouncementWindow(new Date('2026-04-20T21:00:00+09:00'), '18:00', '21:00', 1, target), false);
    });

    it('rejects the same weekday in a different week', () => {
      const target = iso('2026-04-20');
      assert.strictEqual(isWithinAnnouncementWindow(new Date('2026-04-13T18:30:00+09:00'), '18:00', '21:00', 1, target), false);
      assert.strictEqual(isWithinAnnouncementWindow(new Date('2026-04-27T18:30:00+09:00'), '18:00', '21:00', 1, target), false);
    });

    it('supports Sunday announcement day leading into Monday event', () => {
      const target = iso('2026-04-20');
      assert.strictEqual(isWithinAnnouncementWindow(new Date('2026-04-19T18:00:00+09:00'), '18:00', '21:00', 0, target), true);
      assert.strictEqual(isWithinAnnouncementWindow(new Date('2026-04-20T20:59:59+09:00'), '18:00', '21:00', 0, target), true);
      assert.strictEqual(isWithinAnnouncementWindow(new Date('2026-04-12T18:00:00+09:00'), '18:00', '21:00', 0, target), false);
    });
  });

  describe('resolveNextWeeklyAnnouncementAt', () => {
    it('should return next announcement time', () => {
      const now = new Date('2024-01-14T03:00:00Z'); // 2024-01-14 12:00 JST (Sunday)
      const announceAt = resolveNextWeeklyAnnouncementAt(now, '12:00', 1, iso('2024-01-15'), []);
      // Next Monday 2024-01-15 12:00 JST = 2024-01-15T03:00:00Z
      assert.ok(announceAt !== null);
      assert.strictEqual(announceAt!.toISOString(), '2024-01-15T03:00:00.000Z');
    });

    it('should skip skip dates', () => {
      const now = new Date('2024-01-21T03:00:00Z'); // 2024-01-21 12:00 JST (Sunday)
      const announceAt = resolveNextWeeklyAnnouncementAt(now, '12:00', 1, iso('2024-01-15'), [iso('2024-01-22')]);
      // 2024-01-22 is skipped, so next is 2024-01-29
      assert.ok(announceAt !== null);
      assert.strictEqual(announceAt!.toISOString(), '2024-01-29T03:00:00.000Z');
    });

    it('uses the previous Sunday in JST even across the UTC date boundary', () => {
      const now = new Date('2024-01-13T00:00:00Z');
      const next = resolveNextWeeklyAnnouncementAt(now, '00:30', 0, iso('2024-01-15'), []);
      assert.equal(next?.toISOString(), '2024-01-13T15:30:00.000Z');
    });

    it('keeps week 52 when it falls just inside the one-year horizon', () => {
      const now = new Date('2024-01-15T00:00:00Z');
      const skips = Array.from({ length: 52 }, (_, i) => addDays(iso('2024-01-15'), i * 7));
      const next = resolveNextWeeklyAnnouncementAt(now, '12:00', 1, iso('2024-01-15'), skips);
      assert.equal(next?.toISOString(), '2025-01-13T03:00:00.000Z');
    });

    it('should return null if no dates found within year', () => {
      const now = new Date('2024-01-15T00:00:00Z');
      // All dates skipped for a year
      const skipDates = Array.from({ length: 53 }, (_, i) => addDays(iso('2024-01-15'), i * 7));
      const announceAt = resolveNextWeeklyAnnouncementAt(now, '12:00', 1, iso('2024-01-15'), skipDates);
      assert.strictEqual(announceAt, null);
    });
  });

  describe('startOfDayJst / endOfDayJst', () => {
    it('should return correct JST day boundaries', () => {
      const date = new Date('2024-01-15T05:30:00Z'); // 2024-01-15 14:30 JST

      const start = startOfDayJst(date);
      assert.strictEqual(start.toISOString(), '2024-01-14T15:00:00.000Z'); // 2024-01-15 00:00 JST

      const end = endOfDayJst(date);
      assert.strictEqual(end.toISOString(), '2024-01-15T14:59:59.999Z'); // 2024-01-15 23:59:59.999 JST
    });
  });

  describe('getJstDateParts', () => {
    it('should return correct JST parts', () => {
      const date = new Date('2024-01-15T00:00:00Z'); // 2024-01-15 09:00 JST
      const parts = getJstDateParts(date);
      assert.strictEqual(parts.year, 2024);
      assert.strictEqual(parts.month, 1);
      assert.strictEqual(parts.day, 15);
      assert.strictEqual(parts.hour, 9);
      assert.strictEqual(parts.minute, 0);
      assert.strictEqual(parts.second, 0);
    });
  });
});
