'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { failurePlan, resumePlan, retryDelay } = require('../scripts/dual-ct-soak-recovery.cjs');
const end = 48 * 3600000;

test('honour server retry instructions and hold on an ambiguous delay', () => {
  const now = 100000;
  assert.equal(retryDelay(null, now), 0);
  assert.equal(retryDelay(' 120 ', now), 120000);
  assert.equal(retryDelay(new Date(now + 70000).toUTCString(), now), 70000);
  assert.equal(retryDelay(new Date(now - 1000).toUTCString(), now), 0);
  for (const raw of ['-1', '1.2', '', '99999999999999999999', 'bad date', ['60', '180']]) {
    const retryAfterMs = retryDelay(raw, now);
    assert.equal(failurePlan({ now, end, kind: 'server', retryAfterMs }).action, 'hold');
  }
});

test('network loss then a reconnect server error use bounded backoff across a fresh reader', () => {
  const first = failurePlan({ now: 5000, end, kind: 'network' });
  assert.equal(first.until, 20000);
  const { failures } = resumePlan({ now: first.until, end, receipt: first });
  const receipt = JSON.parse(JSON.stringify(failurePlan({ now: 21300, end, failures, kind: 'server' })));
  assert.equal(receipt.until, 51300);
  assert.deepEqual(resumePlan({ now: 51299, end, receipt }), { action: 'wait', until: 51300 });
  assert.deepEqual(resumePlan({ now: 51300, end, receipt }), { action: 'read', failures: 2 });
  assert.deepEqual(resumePlan({ now: 600000, end, receipt }), { action: 'read', failures: 2 });
  assert.equal(failurePlan({ now: 610000, end, kind: 'network' }).until, 625000, 'success resets backoff');
});

test('repeated failures cap at five minutes and rate limits always win', () => {
  let failures = 0; let now = 0;
  for (const seconds of [15, 30, 60, 120, 240, 300, 300, 300]) {
    const receipt = failurePlan({ now, end, kind: 'timeout', failures });
    assert.equal(receipt.until, now + seconds * 1000);
    now = receipt.until;
    failures = resumePlan({ now, end, receipt }).failures;
  }
  for (const [kind, retryAfterMs, expected] of [['limited', 0, 900000], ['limited', 950000, 950000], ['server', 70000, 70000]]) {
    const receipt = failurePlan({ now, end, kind, retryAfterMs });
    assert.equal(receipt.until - now, expected);
    assert.equal(resumePlan({ now: now + expected - 1, end, receipt }).action, 'wait');
  }
});

test('no restart for auth, changed identity, unsafe receipts, reversed time or exhausted window', () => {
  for (const kind of ['auth', 'account', 'runtime_changed', 'meter_changed', 'mode_changed', 'other', null]) {
    assert.deepEqual(failurePlan({ now: 1, end, kind }), { action: 'hold' });
  }
  const receipt = failurePlan({ now: 20, end, kind: 'network' });
  for (const change of [{ end: end + 1 }, { failures: -1 }, { kind: 'auth' }, { until: 100 }, { until: end }, { at: NaN }]) {
    assert.equal(resumePlan({ now: 999000, end, receipt: { ...receipt, ...change } }).action, 'hold');
  }
  assert.equal(resumePlan({ now: 19, end, receipt }).action, 'hold');
  assert.equal(resumePlan({ now: end, end, receipt }).action, 'stop');
  assert.equal(failurePlan({ now: end - 15000, end, kind: 'network' }).action, 'stop');
  assert.equal(failurePlan({ now: 0, end, kind: 'server', retryAfterMs: Infinity }).action, 'hold');
});
