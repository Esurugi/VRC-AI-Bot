import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

test('Phase 2の追加後もsrcのTypeScriptを500行以下に保つ', () => {
  const root = resolve('src');
  const entries = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(file => file.endsWith('.ts'));
  assert.ok(entries.includes('main.ts'));
  const tooLong = entries.flatMap(file => {
    const content = readFileSync(resolve(root, file), 'utf8');
    const lines = content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
    return lines > 500 ? [{ file, lines }] : [];
  });
  assert.deepEqual(tooLong, []);
});
