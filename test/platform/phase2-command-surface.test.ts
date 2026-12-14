import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildGuildCommandManifest } from '../../src/platform/discord/command-registry.js';

test('公開コマンドは衝突せず短い英語名と日本語説明を持ち、既存運営操作を維持する', () => {
  const cmds = buildGuildCommandManifest();
  const names = cmds.map(command => command.name);
  assert.equal(new Set(names).size, names.length);
  for (const kept of ['open', 'ops']) assert.ok(names.includes(kept));
  for (const command of cmds) {
    assert.match(command.name, /^[a-z][a-z0-9-]{0,19}$/);
    assert.match(command.description, /[ぁ-んァ-ヶ一-龠]/);
  }
});
