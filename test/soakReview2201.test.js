'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');

test('local review keeps retry and device pins independent of sampling', () => {
  const r = spawnSync('python3', ['-IB', path.join(__dirname, 'soakReview2201.py')], {encoding:'utf8',timeout:10000});
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stderr,/Ran 4 tests/);
});
