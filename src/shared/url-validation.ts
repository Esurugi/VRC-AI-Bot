// src/shared/url-validation.ts
// Pure URL & strict host-matching helpers (zero external deps)

import { Result } from './types.js';

export function matchesHost(hostname: string, domain: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/\.+$/u, '');
  const d = domain.trim().toLowerCase().replace(/^\.+|\.+$/gu, '');
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
}

export function validateRustXngEndpoint(raw: string): Result<string, string> {
  const trimmed = raw.trim().replace(/\/+$/u, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return Result.err('Invalid RustXNG endpoint URL');
  }
  if (parsed.username || parsed.password) {
    return Result.err('RustXNG endpoint must not contain embedded credentials');
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '::1' ||
    parsed.hostname === '[::1]';
  if (parsed.protocol === 'https:') {
    return Result.ok(trimmed);
  }
  if (parsed.protocol === 'http:' && isLoopback) {
    return Result.ok(trimmed);
  }
  return Result.err('RustXNG endpoint must use https:// or loopback http://127.0.0.1 / localhost');
}
