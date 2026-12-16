import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import type { Clock } from '../../shared/types.js';

export type PublicVerdict = 'allow' | 'deny' | 'unknown';
export type PublicPage =
  | { kind: 'body'; body: string; title: string; fetchedAt: string }
  | { kind: 'snippet'; text: string }
  | { kind: 'redirect'; next: string }
  | { kind: 'failed' };

export interface PublicKnowledgeTransport {
  inspect(url: string, stage: 'target' | 'connect'): Promise<PublicVerdict>;
  fetch(url: string, options?: { readonly timeoutMs?: number }): Promise<PublicPage>;
}

export interface PinnedPeer {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface DialResult {
  readonly status: number;
  readonly location?: string;
  readonly contentType: string;
  readonly text?: string;
}

export interface PublicKnowledgeTransportOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly clock?: Clock;
  readonly lookup?: (hostname: string) => Promise<readonly { address: string; family: number }[]>;
  readonly dialImpl?: (
    url: URL,
    pinned: PinnedPeer,
    timeoutMs: number,
    maxBytes: number,
  ) => Promise<DialResult | undefined>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 1_572_864;

function normalizeHostname(rawHost: string): string {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

function parseIpv4ToUint32(ip: string): number | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function isPrivateIpv4Uint32(v: number): boolean {
  const a = (v >>> 24) & 0xff;
  const b = (v >>> 16) & 0xff;
  const c = (v >>> 8) & 0xff;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved
  return false;
}

function parseIpv6ToBigInt(raw: string): bigint | undefined {
  const cleaned = raw.toLowerCase().split('%')[0] ?? '';
  if (!cleaned) return undefined;
  const halves = cleaned.split('::');
  if (halves.length > 2) return undefined;

  const expandHalf = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i] ?? '';
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return undefined;
        const v4 = parseIpv4ToUint32(token);
        if (v4 === undefined) return undefined;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
        out.push(parseInt(token, 16));
      }
    }
    return out;
  };

  const left = expandHalf(halves[0] ?? '');
  const right = halves.length === 2 ? expandHalf(halves[1] ?? '') : [];
  if (!left || !right) return undefined;

  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return undefined;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return undefined;
    groups = left;
  }

  let acc = 0n;
  for (const g of groups) {
    acc = (acc << 16n) | BigInt(g);
  }
  return acc;
}

function isPrivateIpv6BigInt(v: bigint): boolean {
  if (v === 0n || v === 1n) return true; // ::/128, ::1/128
  const top96 = v >> 32n;
  if (top96 === 0n) return true; // IPv4-compatible ::/96
  if (top96 === 0xffffn) return isPrivateIpv4Uint32(Number(v & 0xffffffffn)); // ::ffff:0:0/96
  if (top96 === 0x0064ff9b0000000000000000n) return true; // NAT64 64:ff9b::/96
  const top64 = v >> 64n;
  if (top64 === 0x0100000000000000n) return true; // Discard 100::/64
  const top48 = v >> 80n;
  if (top48 === 0x0064ff9b0001n) return true; // Local NAT64 64:ff9b:1::/48
  if (top48 === 0x200100020000n) return true; // Benchmark 2001:2::/48
  const top32 = v >> 96n;
  if (top32 === 0x20010000n || top32 === 0x20010db8n) return true; // Teredo, Documentation
  const top16 = v >> 112n;
  if (top16 === 0x2002n) return true; // 6to4 2002::/16
  const top10 = v >> 118n;
  if (top10 === 0x3fan || top10 === 0x3fbn) return true; // fe80::/10 link-local, fec0::/10 site-local
  const top8 = v >> 120n;
  if (top8 === 0xffn) return true; // ff00::/8 multicast
  const top7 = v >> 121n;
  if (top7 === 0x7en) return true; // fc00::/7 ULA
  return false;
}

export function isPublicIpAddress(rawAddress: string): boolean {
  const address = normalizeHostname(rawAddress);
  const version = isIP(address);
  if (version === 4) {
    const v4 = parseIpv4ToUint32(address);
    return v4 !== undefined && !isPrivateIpv4Uint32(v4);
  }
  if (version === 6) {
    const v6 = parseIpv6ToBigInt(address);
    return v6 !== undefined && !isPrivateIpv6BigInt(v6);
  }
  return false;
}

function extractTitleAndText(raw: string, contentType: string): { title: string; body: string } | undefined {
  if (contentType.includes('text/plain') || contentType.includes('text/markdown')) {
    const body = raw.replace(/\r\n/g, '\n').trim();
    if (!body) return undefined;
    const firstLine = body.split('\n').find((line) => line.trim().length > 0)?.trim() ?? '公開資料';
    return { title: firstLine.slice(0, 120), body };
  }
  if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
    return undefined;
  }
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const focusedHtml =
    raw.match(/<article[^>]*>([\s\S]*?)<\/article>/i)?.[1] ??
    raw.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1] ??
    raw;
  const decodeEntities = (s: string) =>
    s
      .replace(/\u200B/g, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#x27;|&#39;/gi, "'");
  const stripHtml = (src: string) =>
    decodeEntities(
      src
        .replace(/<(script|style|noscript|nav|header|footer)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
          const text = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          return text ? `\n${'#'.repeat(Number(lvl))} ${text}\n` : '\n';
        })
        .replace(/<(?:\/p|\/li|\/tr|\/div|\/section|br\s*\/?)>/gi, '\n')
        .replace(/<[^>]+>/g, ' '),
    )
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line) => line.length > 0)
      .join('\n')
      .trim();
  const cleaned = stripHtml(focusedHtml) || stripHtml(raw);
  if (!cleaned) return undefined;
  const title = (decodeEntities(titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim() || cleaned.slice(0, 80)).slice(0, 200);
  return { title, body: cleaned };
}

function dialPinnedHttps(
  parsed: URL,
  pinned: PinnedPeer,
  timeoutMs: number,
  maxBytes: number,
): Promise<DialResult | undefined> {
  const host = normalizeHostname(parsed.hostname);
  const hostHeader = isIP(host) === 6 ? `[${host}]` : host;
  return new Promise((resolve) => {
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    const done = (value: DialResult | undefined) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      resolve(value);
    };
    const req = httpsRequest(
      {
        agent: false,
        protocol: 'https:',
        hostname: host,
        port: 443,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        servername: isIP(host) === 0 ? host : undefined,
        headers: {
          Host: hostHeader,
          Accept: 'text/html, text/plain, text/markdown;q=0.9',
          'User-Agent': 'VRC-AI-Bot-PublicKnowledge/2.0 (+https://github.com/Esurugi/VRC-AI-Bot)',
          Connection: 'close',
        },
        lookup: (_h, opts, cb) => {
          if (opts && typeof opts === 'object' && 'all' in opts && opts.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
        const locationHeader = res.headers.location;
        const location = typeof locationHeader === 'string' ? locationHeader.trim() : undefined;
        if (status >= 300 && status < 400) {
          res.destroy();
          done({ status, contentType, ...(location ? { location } : {}) });
          return;
        }
        if (status < 200 || status >= 300) {
          res.destroy();
          done({ status, contentType });
          return;
        }
        const declaredLength = Number(res.headers['content-length'] ?? '');
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          res.destroy();
          done(undefined);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > maxBytes) {
            res.destroy();
            done(undefined);
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          done({ status, contentType, text: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', () => done(undefined));
      },
    );
    deadline = setTimeout(() => {
      req.destroy(new Error('deadline'));
      done(undefined);
    }, timeoutMs);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('timeout'));
      done(undefined);
    });
    req.on('error', () => done(undefined));
    req.end();
  });
}

export function createPublicKnowledgeTransport(
  options: PublicKnowledgeTransportOptions = {},
): PublicKnowledgeTransport {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const clock = options.clock ?? { now: () => new Date() };
  const lookup = options.lookup ?? ((hostname: string) => dnsLookup(hostname, { all: true }));
  const dialImpl = options.dialImpl ?? dialPinnedHttps;
  const pinnedPeers = new Map<string, PinnedPeer>();

  async function resolveAndCheck(rawUrl: string): Promise<{ verdict: PublicVerdict; parsed?: URL; peer?: PinnedPeer }> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { verdict: 'deny' };
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.hash ||
      parsed.href.length > 2048
    ) {
      return { verdict: 'deny' };
    }
    const host = normalizeHostname(parsed.hostname);
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      return { verdict: 'deny' };
    }
    const ipVersion = isIP(host);
    if (ipVersion === 4 || ipVersion === 6) {
      return isPublicIpAddress(host)
        ? { verdict: 'allow', parsed, peer: { address: host, family: ipVersion } }
        : { verdict: 'deny' };
    }
    try {
      const records = await lookup(host);
      if (records.length === 0) return { verdict: 'unknown' };
      if (!records.every((rec) => isPublicIpAddress(rec.address))) return { verdict: 'deny' };
      const first = records[0]!;
      const fam = isIP(normalizeHostname(first.address));
      if (fam !== 4 && fam !== 6) return { verdict: 'deny' };
      return { verdict: 'allow', parsed, peer: { address: normalizeHostname(first.address), family: fam } };
    } catch {
      return { verdict: 'unknown' };
    }
  }

  async function inspect(rawUrl: string, stage: 'target' | 'connect'): Promise<PublicVerdict> {
    const check = await resolveAndCheck(rawUrl);
    if (stage === 'connect') {
      if (check.verdict === 'allow' && check.peer) {
        if (pinnedPeers.size >= 64) {
          const oldest = pinnedPeers.keys().next().value;
          if (oldest !== undefined) pinnedPeers.delete(oldest);
        }
        pinnedPeers.set(rawUrl, check.peer);
      } else {
        pinnedPeers.delete(rawUrl);
      }
    }
    return check.verdict;
  }

  async function fetchPage(rawUrl: string, fetchOptions?: { readonly timeoutMs?: number }): Promise<PublicPage> {
    const prePinned = pinnedPeers.get(rawUrl);
    pinnedPeers.delete(rawUrl);
    const check = await resolveAndCheck(rawUrl);
    if (check.verdict !== 'allow' || !check.parsed || !check.peer) return { kind: 'failed' };
    const peer = prePinned && isPublicIpAddress(prePinned.address) ? prePinned : check.peer;
    const effectiveTimeoutMs =
      fetchOptions?.timeoutMs !== undefined && Number.isFinite(fetchOptions.timeoutMs) && fetchOptions.timeoutMs > 0
        ? Math.min(timeoutMs, Math.floor(fetchOptions.timeoutMs))
        : timeoutMs;
    try {
      const dialed = await dialImpl(check.parsed, peer, effectiveTimeoutMs, maxBytes);
      if (!dialed) return { kind: 'failed' };
      if (dialed.status >= 300 && dialed.status < 400) {
        return dialed.location ? { kind: 'redirect', next: dialed.location } : { kind: 'failed' };
      }
      if (dialed.status < 200 || dialed.status >= 300 || !dialed.text) return { kind: 'failed' };
      if (Buffer.byteLength(dialed.text, 'utf8') > maxBytes) return { kind: 'failed' };
      const extracted = extractTitleAndText(dialed.text, dialed.contentType);
      if (!extracted) return { kind: 'failed' };
      return {
        kind: 'body',
        title: extracted.title,
        body: extracted.body,
        fetchedAt: clock.now().toISOString(),
      };
    } catch {
      return { kind: 'failed' };
    }
  }

  return { inspect, fetch: fetchPage };
}
