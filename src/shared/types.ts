// src/shared/types.ts
// Shared kernel types: Result, Clock, branded IDs, parse helpers
// Zero external dependencies

/**
 * Result type for fallible operations - replaces exceptions for control flow
 */
export type Result<T, E> =
  | { ok: true; value: T }
  | { ok: false; error: E };

export const Result = {
  ok<T, E>(value: T): Result<T, E> {
    return { ok: true, value };
  },
  err<T, E>(error: E): Result<T, E> {
    return { ok: false, error };
  },
  isOk<T, E>(r: Result<T, E>): r is { ok: true; value: T } {
    return r.ok;
  },
  isErr<T, E>(r: Result<T, E>): r is { ok: false; error: E } {
    return !r.ok;
  },
  map<T, E, U>(r: Result<T, E>, fn: (v: T) => U): Result<U, E> {
    return r.ok ? Result.ok(fn(r.value)) : Result.err(r.error);
  },
  flatMap<T, E, U>(r: Result<T, E>, fn: (v: T) => Result<U, E>): Result<U, E> {
    return r.ok ? fn(r.value) : Result.err(r.error);
  },
  unwrap<T, E>(r: Result<T, E>): T {
    if (r.ok) return r.value;
    throw new Error(`Result.unwrap called on Err: ${String(r.error)}`);
  },
  unwrapErr<T, E>(r: Result<T, E>): E {
    if (!r.ok) return r.error;
    throw new Error(`Result.unwrapErr called on Ok: ${String(r.value)}`);
  },
};

/**
 * Clock interface for time abstraction (testable)
 */
export interface Clock {
  now(): Date;
}

export const SystemClock: Clock = {
  now(): Date {
    return new Date();
  },
};

/**
 * Branded type helper for nominal typing of string IDs
 */
export type Brand<T, B> = T & { __brand: B };

export type GuildId = Brand<string, 'GuildId'>;
export type ChannelId = Brand<string, 'ChannelId'>;
export type UserId = Brand<string, 'UserId'>;
export type RoleId = Brand<string, 'RoleId'>;
export type MessageId = Brand<string, 'MessageId'>;
export type TicketId = Brand<string, 'TicketId'>;
export type RegistrationId = Brand<string, 'RegistrationId'>;
export type IsoDate = Brand<string, 'IsoDate'>; // YYYY-MM-DD in JST
export type IsoDateTime = Brand<string, 'IsoDateTime'>; // ISO8601 UTC

/**
 * Parse and validate branded IDs
 */
export function parseGuildId(s: string): Result<GuildId, string> {
  return /^\d{17,20}$/.test(s)
    ? Result.ok(s as GuildId)
    : Result.err(`Invalid GuildId: ${s}`);
}

export function parseChannelId(s: string): Result<ChannelId, string> {
  return /^\d{17,20}$/.test(s)
    ? Result.ok(s as ChannelId)
    : Result.err(`Invalid ChannelId: ${s}`);
}

export function parseUserId(s: string): Result<UserId, string> {
  return /^\d{17,20}$/.test(s)
    ? Result.ok(s as UserId)
    : Result.err(`Invalid UserId: ${s}`);
}

export function parseRoleId(s: string): Result<RoleId, string> {
  return /^\d{17,20}$/.test(s)
    ? Result.ok(s as RoleId)
    : Result.err(`Invalid RoleId: ${s}`);
}

export function parseMessageId(s: string): Result<MessageId, string> {
  return /^\d{17,20}$/.test(s)
    ? Result.ok(s as MessageId)
    : Result.err(`Invalid MessageId: ${s}`);
}

export function parseTicketId(s: string): Result<TicketId, string> {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(s)
    ? Result.ok(s as TicketId)
    : Result.err(`Invalid TicketId: ${s}`);
}

export function parseRegistrationId(s: string): Result<RegistrationId, string> {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(s)
    ? Result.ok(s as RegistrationId)
    : Result.err(`Invalid RegistrationId: ${s}`);
}

export function parseIsoDate(s: string): Result<IsoDate, string> {
  return /^\d{4}-\d{2}-\d{2}$/.test(s)
    ? Result.ok(s as IsoDate)
    : Result.err(`Invalid IsoDate (expected YYYY-MM-DD): ${s}`);
}

export function parseIsoDateTime(s: string): Result<IsoDateTime, string> {
  const d = new Date(s);
  return !isNaN(d.getTime()) && s === d.toISOString()
    ? Result.ok(s as IsoDateTime)
    : Result.err(`Invalid IsoDateTime (expected ISO8601 UTC): ${s}`);
}

/**
 * Generate ULID-style IDs (timestamp + random) for tickets/registrations
 */
export function generateId(prefix: string = ''): string {
  const timestamp = Date.now().toString(36).padStart(10, '0');
  const random = Math.random().toString(36).substring(2, 14);
  return `${prefix}${timestamp}${random}`;
}
