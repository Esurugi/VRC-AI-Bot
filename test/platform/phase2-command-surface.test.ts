import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildGuildCommandManifest } from '../../src/platform/discord/command-registry.js';

test('公開コマンドは衝突せず短い英語名と日本語説明を持ち、既存運営操作を維持し /workflow-switch を含まない', () => {
  for (const phase2Enabled of [false, true]) {
    const cmds = buildGuildCommandManifest({ phase2Enabled });
    const names = cmds.map(command => command.name);
    assert.equal(new Set(names).size, names.length);
    assert.deepEqual(names, ['open', 'ops']);
    assert.ok(!names.includes('workflow-switch'), '旧 /workflow-switch は撤去済みであること');
    for (const command of cmds) {
      assert.match(command.name, /^[a-z][a-z0-9-]{0,19}$/);
      assert.match(command.description, /[ぁ-んァ-ヶ一-龠]/);
    }
  }
});
