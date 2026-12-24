'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const workflow = name => readFileSync('.github/workflows/homey-app-' + name + '.yml', 'utf8');

test('validation and publishing use read-only tokens, ephemeral checkout and isolated publication', () => {
  for (const name of ['validate', 'publish']) {
    const text = workflow(name);
    assert.match(text, /^permissions:\n  contents: read\n\njobs:/m);
    assert.doesNotMatch(text, /pull_request_target|: write/);
    assert.match(text, /uses: actions\/checkout@[\da-f]{40}[^\n]*\n        with:\n          persist-credentials: false/);
    for (const line of text.split('\n').filter(l => l.includes('uses:'))) assert.match(line, /@[0-9a-f]{40}\b/);
  }
  const publish = workflow('publish');
  assert.match(publish, /on:\n  workflow_dispatch:\n\npermissions:/);
  const steps = publish.split(/^      - /m);
  const tokens = steps.filter(step => step.includes('HOMEY_PAT'));
  assert.equal(tokens.length, 1);
  assert.match(tokens[0], /run: npx --yes homey@[0-9.]+ app publish\s*$/);
  assert.ok(steps.slice(0, steps.indexOf(tokens[0])).some(step => step.includes('npm ci --ignore-scripts')));
  const version = workflow('version');
  assert.match(version, /^permissions:\n  contents: write$/m);
  assert.deepEqual(version.match(/git add .+/g), ['git add -- .homeycompose/app.json app.json .homeychangelog.json package.json package-lock.json']);
  assert.doesNotMatch(version, /git push .*--tags|git commit -a/);
});

test('local credentials and raw diagnostics stay outside source and packaging', () => {
  const ignored = ['env.json', '.env', '.env.local', 'sample.log', 'trace.har', 'raw.crash', 'raw.dump',
    'private-captures/test.json', 'private-diagnostics/test.json', 'local-dumps/test.json'];
  for (const file of ['.gitignore', '.homeyignore']) {
    const rules = readFileSync(file, 'utf8').split('\n');
    for (const rule of ['/env.json', '.env', '.env.*', '*.log', '*.har', '*.dump', '*.crash',
      '/private-captures/', '/private-diagnostics/', '/local-dumps/']) assert.ok(rules.includes(rule));
  }
  if (existsSync('.git')) {
    const result = spawnSync('git', ['check-ignore', '--no-index', '--stdin'], { encoding: 'utf8', input: [...ignored, '.env.example'].join('\n') + '\n' });
    assert.equal(result.status, 0);
    assert.deepEqual(result.stdout.trim().split('\n'), ignored);
  }
});
