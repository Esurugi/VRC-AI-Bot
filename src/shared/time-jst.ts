// src/shared/time-jst.ts
// Pure JST time utilities - zero external dependencies
// All functions are pure and testable

import type { IsoDate, IsoDateTime } from './types.js';

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const JST_TIMEZONE = 'Asia/Tokyo';

/**
 * Get current date/time in JST as Date object
 */
export function nowJst(): Date {
  return new Date(Date.now() + JST_OFFSET_MS);
}

/**
 * Convert UTC Date to JST Date
 */
export function toJst(date: Date): Date {
  return new Date(date.getTime() + JST_OFFSET_MS);
}

/**
 * Convert JST Date to UTC Date
 */
export function toUtc(date: Date): Date {
  return new Date(date.getTime() - JST_OFFSET_MS);
}

/**
 * Format Date as ISO8601 UTC string (YYYY-MM-DDTHH:mm:ss.sssZ)
 */
export function formatIsoDateTime(date: Date): IsoDateTime {
  return date.toISOString() as IsoDateTime;
}

/**
 * Format Date as YYYY-MM-DD in JST
 */
export function formatIsoDateJst(date: Date): IsoDate {
  const jst = toJst(date);
  return `${jst.getUTCFullYear()}-${String(jst.getUTCMonth() + 1).padStart(2, '0')}-${String(jst.getUTCDate()).padStart(2, '0')}` as IsoDate;
}

/**
 * Parse YYYY-MM-DD (JST) to UTC midnight Date
 * JST midnight = UTC previous day 15:00 (JST = UTC+9)
 */
export function parseIsoDateJst(isoDate: IsoDate): Date {
  const parts = isoDate.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  // JST midnight = UTC previous day 15:00
  return new Date(Date.UTC(year, month - 1, day) - JST_OFFSET_MS);
}

/**
 * Get JST date parts from a Date
 */
export function getJstDateParts(date: Date): { year: number; month: number; day: number; hour: number; minute: number; second: number; dayOfWeek: number } {
  const jst = toJst(date);
  return {
    year: jst.getUTCFullYear(),
    month: jst.getUTCMonth() + 1,
    day: jst.getUTCDate(),
    hour: jst.getUTCHours(),
    minute: jst.getUTCMinutes(),
    second: jst.getUTCSeconds(),
    dayOfWeek: jst.getUTCDay(), // 0=Sun, 1=Mon, ...
  };
}

/**
 * Add days to an ISO date (YYYY-MM-DD) in JST
 */
export function addDays(isoDate: IsoDate, days: number): IsoDate {
  const base = parseIsoDateJst(isoDate);
  base.setUTCDate(base.getUTCDate() + days);
  return formatIsoDateJst(base);
}

/**
 * Resolve the next Monday (JST) on or after the given ISO date
 */
export function resolveNextMondayIsoDate(isoDate: IsoDate): IsoDate {
  const base = parseIsoDateJst(isoDate);
  const dayOfWeek = getJstDateParts(base).dayOfWeek; // 0=Sun, 1=Mon, ...
  const daysUntilMonday = (dayOfWeek === 1) ? 0 : (8 - dayOfWeek) % 7;
  return addDays(isoDate, daysUntilMonday);
}

/**
 * Resolve upcoming event dates (Mondays) from now, respecting skip dates
 */
export function resolveUpcomingEventDates(
  now: Date,
  config: {
    firstEventDate: IsoDate;
    skipDates: readonly IsoDate[];
    announceWeekday: number; // 1=Mon, etc.
    announceTime: string; // HH:mm
    eventTime: string; // HH:mm
  },
  count: number
): IsoDate[] {
  const results: IsoDate[] = [];
  let candidate = resolveNextMondayIsoDate(config.firstEventDate);
  const skipSet = new Set(config.skipDates);
  const nowJstDate = formatIsoDateJst(now);

  // If first event is in the past, start from next Monday after now
  if (candidate < nowJstDate) {
    candidate = resolveNextMondayIsoDate(nowJstDate);
  }

  while (results.length < count) {
    if (!skipSet.has(candidate)) {
      results.push(candidate);
    }
    candidate = addDays(candidate, 7);
  }

  return results;
}

/**
 * Calculate meetup number (1-based) for a given event date
 * First event date = meetup 1
 */
export function resolveMeetupCount(
  firstEventDate: IsoDate,
  skipDates: readonly IsoDate[],
  eventDate: IsoDate
): number {
  const first = parseIsoDateJst(firstEventDate);
  const target = parseIsoDateJst(eventDate);
  const skipSet = new Set(skipDates);

  let count = 0;
  let current = first;

  while (current <= target) {
    const currentIso = formatIsoDateJst(current);
    if (!skipSet.has(currentIso)) {
      count++;
    }
    current.setUTCDate(current.getUTCDate() + 7);
  }

  return count;
}

/**
 * Check if current time is within announcement window
 * Announcement window: [announceTime on announceWeekday, eventTime on eventDay]
 */
export function isWithinAnnouncementWindow(
  now: Date,
  announceTime: string, // HH:mm JST
  eventTime: string, // HH:mm JST
  announceWeekday: number, // 0=Sun, 1=Mon, ...
  eventDate: IsoDate
): boolean {
  const announceTimeParts = announceTime.split(':');
  const eventTimeParts = eventTime.split(':');
  const announceHour = Number(announceTimeParts[0]);
  const announceMinute = Number(announceTimeParts[1]);
  const eventHour = Number(eventTimeParts[0]);
  const eventMinute = Number(eventTimeParts[1]);

  const eventDayOfWeek = getJstDateParts(parseIsoDateJst(eventDate)).dayOfWeek;
  const offset = (eventDayOfWeek - announceWeekday + 7) % 7;
  const announceStartMs =
    parseIsoDateJst(addDays(eventDate, -offset)).getTime() +
    (announceHour * 60 + announceMinute) * 60_000;
  const eventStartMs =
    parseIsoDateJst(eventDate).getTime() +
    (eventHour * 60 + eventMinute) * 60_000;
  const nowMs = now.getTime();

  return nowMs >= announceStartMs && nowMs < eventStartMs;
}

/**
 * Resolve next weekly announcement timestamp (UTC) from now
 * Returns the Date when the next announcement should be sent
 */
export function resolveNextWeeklyAnnouncementAt(
  now: Date,
  announceTime: string, // HH:mm JST
  announceWeekday: number, // 1=Mon
  firstEventDate: IsoDate,
  skipDates: readonly IsoDate[]
): Date | null {
  const announceTimeParts = announceTime.split(':');
  const hour = Number(announceTimeParts[0]);
  const minute = Number(announceTimeParts[1]);
  const skipSet = new Set(skipDates);

  const offset = (1 - announceWeekday + 7) % 7;
  const horizon = now.getTime() + 365 * 86_400_000;
  for (let event = resolveNextMondayIsoDate(firstEventDate); ; event = addDays(event, 7)) {
    const at = parseIsoDateJst(addDays(event, -offset)).getTime() + (hour * 60 + minute) * 60_000;
    if (!Number.isFinite(at) || at > horizon) return null;
    if (at > now.getTime() && !skipSet.has(event)) return new Date(at);
  }
}

/**
 * Get start of day in JST for a given Date (returns UTC Date representing JST midnight)
 */
export function startOfDayJst(date: Date): Date {
  const jst = toJst(date);
  const utc = new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate()) - JST_OFFSET_MS);
  return utc;
}

/**
 * Get end of day in JST for a given Date (returns UTC Date representing JST 23:59:59.999)
 */
export function endOfDayJst(date: Date): Date {
  const start = startOfDayJst(date);
  return new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
}
