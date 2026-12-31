'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { installMatchingCompatibility } = require('../scripts/lint.cjs');

test('patched development matcher retains the callable and named APIs used by legacy ESLint plugins', () => {
  const modern = require('minimatch');
  const matcher = installMatchingCompatibility();
  assert.equal(typeof matcher, 'function');
  assert.equal(matcher.Minimatch, modern.Minimatch);
  assert.equal(matcher.GLOBSTAR, modern.GLOBSTAR);
  assert.equal(matcher.minimatch, modern.minimatch);
  assert.equal(typeof matcher.makeRe, 'function');
  assert.equal(matcher.match, modern.match);
  assert.equal(require('minimatch'), matcher);
  assert.equal(installMatchingCompatibility(), matcher, 'idempotent in the lint process');
  for (const [path, glob, options] of [
    ['lib/a.ts', '**/*.ts', {}], ['.hidden/a.js', '**/*.js', { dot: true }],
    ['a.ts', '!*.js', {}], ['a/b.ts', '*.ts', { matchBase: true }],
    ['a/b.ts', '*.ts', {}], ['a.js', '**/*.{js,ts}', {}],
  ]) {
    assert.equal(matcher(path, glob, options), modern.minimatch(path, glob, options));
    assert.equal(new matcher.Minimatch(glob, options).match(path), new modern.Minimatch(glob, options).match(path));
  }
  assert.ok(matcher.makeRe('**/*.ts').test('lib/a.ts'));
  assert.equal(matcher.makeRe('**/*.ts').test('lib/a.js'), false);
  assert.deepEqual(matcher.match(['a.ts', 'b.js'], '*.ts'), ['a.ts']);
});

test('legacy import restrictions still allow and reject paths through patched matcher predicates', () => {
  installMatchingCompatibility();
  const { Linter } = require('eslint');
  const lint = new Linter();
  lint.defineRule('import/no-internal-modules', require('eslint-plugin-import').rules['no-internal-modules']);
  const verify = options => lint.verify("import value from './lib/EcoFlowClient';", {
    parserOptions: { ecmaVersion: 2020, sourceType: 'module' },
    rules: { 'import/no-internal-modules': ['error', options] },
  }, { filename: require('node:path').join(process.cwd(), 'compat.js') });
  assert.deepEqual(verify({ allow: ['**/lib/**'] }), []);
  const rejected = verify({ forbid: ['**/lib/**'] });
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].ruleId, 'import/no-internal-modules');
  assert.equal(rejected[0].fatal, undefined);
});

test('ESLint cache reloads, detects edits and removes stale entries with the patched storage dependency', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ecoflow-lint-cache-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cacheFile = path.join(directory, 'lint-cache');
  const source = path.join(directory, 'source.js');
  const open = () => require('file-entry-cache').createFromFile(cacheFile, true);

  fs.writeFileSync(source, 'const first = true;');
  const initial = open();
  assert.equal(initial.hasFileChanged(source), true);
  initial.reconcile();

  const restored = open();
  assert.equal(restored.hasFileChanged(source), false);
  fs.writeFileSync(source, 'const next = true;');
  assert.equal(open().hasFileChanged(source), true);

  fs.unlinkSync(source);
  const pruned = open();
  assert.equal(pruned.cache.keys().includes(source), false);
  pruned.destroy();
  assert.equal(fs.existsSync(cacheFile), false);
});

test('lint and every ESLint consumer share one audited development-only matcher', () => {
  const { packages } = require('../package-lock.json');
  const pin = require('../package.json').devDependencies.minimatch;
  const entries = Object.keys(packages).filter(name => name.endsWith('/minimatch'));
  assert.deepEqual(entries, ['node_modules/minimatch']);
  assert.equal(packages[entries[0]].version, pin);
  assert.equal(packages[entries[0]].dev, true);
  const matcher = installMatchingCompatibility();
  for (const consumer of ['eslint', 'eslint-plugin-import', '@eslint/eslintrc']) {
    const from = require('node:module').createRequire(require.resolve(consumer));
    assert.equal(from('minimatch'), matcher);
  }
  assert.equal(matcher('drivers/test/device.ts', 'drivers/**/device.{js,ts}'), true);
  assert.equal(matcher('lib/device.ts', 'drivers/**/device.{js,ts}'), false);
});
