import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

test('ops runs without platform or LLM imports; entry graph is acyclic', () => {
  const root = resolve('src');
  const edges = new Map<string, string[]>();
  const pathOf = (file: string) => relative(root, file).split(sep).join('/');
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    const absolute = resolve(root, file);
    const from = pathOf(absolute);
    const ast = ts.createSourceFile(file, readFileSync(absolute, 'utf8'), ts.ScriptTarget.Latest);
    const imports: string[] = [];
    edges.set(from, imports);
    function visit(node: ts.Node) {
      const spec = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier :
        ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require')) ? node.arguments[0] :
        ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
      if (spec && ts.isStringLiteralLike(spec)) {
        const local = spec.text.startsWith('.');
        const to = local ? pathOf(resolve(dirname(absolute), spec.text.replace(/\.js$/, '.ts'))) : spec.text;
        const info = from + ' -> ' + to;
        if (from.startsWith('shared/')) assert.ok(local && to.startsWith('shared/'), info);
        if (from.startsWith('ports/')) assert.ok(local && /^(shared|ports)\//.test(to), info);
        if (from.startsWith('core/ops/')) {
          assert.ok(local && /^(shared|core\/ops)\//.test(to), info);
          if (from.startsWith('core/ops/domain/')) assert.match(to, /^(shared|core\/ops\/domain)\//, info);
          if (from.startsWith('core/ops/ports/')) assert.match(to, /^(shared|core\/ops\/(domain|ports))\//, info);
        }
        if (/^core\/(knowledge|qa|governance)\//.test(from)) {
          assert.ok(local && /^(shared|ports|core\/(knowledge|qa|governance))\//.test(to), info);
          assert.equal(to.startsWith('core/') && to.split('/')[1] !== from.split('/')[1], false, info);
        }
        if (from.startsWith('platform/')) assert.doesNotMatch(to, /^(main\.ts|phase2-main\.ts|app\/)/, info);
        if (local) imports.push(to);
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
  }
  const visited = new Set<string>();
  const active = new Set<string>();
  function walk(file: string) {
    assert.ok(!active.has(file), 'cycle: ' + [...active, file].join(' -> '));
    if (visited.has(file)) return;
    const imports = edges.get(file);
    assert.ok(imports, file);
    active.add(file);
    for (const next of imports) walk(next);
    active.delete(file);
    visited.add(file);
  }
  walk('main.ts');
  for (const file of visited) {
    assert.doesNotMatch(file, /^platform\/(llm|search|decision)\//, 'Phase 1 main.ts must not reach ' + file);
    assert.doesNotMatch(file, /^core\/qa\//, 'Phase 1 main.ts must not reach ' + file);
  }
  for (const file of edges.keys()) walk(file);
});
