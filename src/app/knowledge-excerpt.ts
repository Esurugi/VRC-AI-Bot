// The trigram index supplies candidates. Match identifiers on the original text so that
// case folding never shifts a quotation and, for example, "PC" cannot match "NPC".
export function termPattern(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const left = /^[a-z0-9_]/iu.test(term) ? '(?<![a-z0-9_])' : '';
  const right = /[a-z0-9_]$/iu.test(term) ? '(?![a-z0-9_])' : '';
  return new RegExp(left + escaped + right, 'iu');
}

const pc = /\b(?:pc(?:vr)?|windows|(?:quest\s*)?(?:air\s*)?link)\b|デスクトップ/iu;
const mobile = /\bquest\b(?!\s*(?:air\s*)?link)|\bandroid\b|\bmobile\b|モバイル/iu;
const rule = /上限|制限|条件|例外|無効|脚注|limit|disabled|cannot|however|except|maximum|VRAM/iu;

function excerpts(body: string, platform: string | undefined): string[] {
  if (!platform || !pc.test(body) || !mobile.test(body)) return [body];
  // A contrast sentence or heading ends the current quotation. Never stitch two
  // non-contiguous passages together as if the original author had joined them.
  const runs: string[] = [];
  let current = '';
  const other = platform === 'PC' ? mobile : pc;
  let include = false;
  const wanted = platform === 'PC' ? pc : mobile;
  for (const part of body.split(/(?<=[。！？\n])|(?<=[.!?])(?=\s|$)/u)) {
    if (other.test(part)) {
      if (current) runs.push(current);
      current = '';
      include = false;
    } else {
      if (wanted.test(part)) include = true;
      if (include) current += part;
    }
  }
  if (current) runs.push(current);
  return runs;
}

function safeSlice(text: string, start: number, end: number): string {
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start] ?? '')) start++;
  if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? '')) end--;
  return text.slice(start, end);
}

export interface KnowledgeConditions {
  readonly platform?: string;
  readonly version?: string;
  readonly selectArticle?: (body: string) => string | undefined;
  readonly accept?: (excerpt: string, fetchedAt: string) => boolean;
}

export function findExcerpt(title: string, body: string, patterns: readonly RegExp[],
  { platform, version, accept, selectArticle }: KnowledgeConditions, fetchedAt: string): string | undefined {
  if (!patterns.every(p => p.test(title) || p.test(body))) return;
  const variant = version ? termPattern(version) : undefined;
  const device = platform === 'PC' ? pc : platform === 'Quest' ? mobile : undefined;
  let best: string | undefined;
  let bestScore = -1;
  const width = 480;
  for (const run of excerpts(body, platform)) {
    if (!patterns.every(pattern => pattern.test(title) || pattern.test(run))) continue;
    if (selectArticle) {
      const selected = selectArticle(run);
      if (selected && (!device || device.test(run)) && (!accept || accept(selected, fetchedAt))) return selected;
      continue;
    }
    for (let pos = 0; pos < run.length; pos += width / 2) {
      // Avoid ending a quotation between a number and its qualification.
      const tail = run.slice(pos + width, pos + width + 120);
      const end = tail.search(/[。！？\n]/u);
      const text = safeSlice(run, pos, pos + width + (end < 0 ? 0 : end));
      if (device && !device.test(text)) continue;
      if (variant && !variant.test(text)) continue;
      const matches = patterns.filter(pattern => pattern.test(text)).length;
      if (!matches && (accept || patterns.some(pattern => pattern.test(run)))) continue;
      const score = matches + (matches && rule.test(text) ? patterns.length + 1 : 0);
      if (score > bestScore && (!accept || accept(text, fetchedAt))) {
        bestScore = score;
        best = text;
        if (score === patterns.length * 2 + 1) return best;
      }
      if (pos + width >= run.length) break;
    }
  }
  return best;
}
