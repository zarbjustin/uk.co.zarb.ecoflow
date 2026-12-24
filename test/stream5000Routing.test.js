'use strict';

// Synthetic controller studies. No Homey, real endpoints or battery operations.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Study, FakePeer, fixed, epoch } = require('../scripts/stream-5000-fake-peer.cjs');
const { StudyChannel } = require('../scripts/stream-5000-study-channel.cjs');

function running(t) {
  const s = new Study();
  t.after(() => s.journal.close());
  assert.equal(s.select().state, 'awaiting-power');
  assert.equal(s.step(500).state, 'observed');
  return s;
}

function checkClaim(s) {
  assert.equal(s.pilot.status.state, 'review');
  assert.equal(s.pilot.status.action, 'operator-stop-required');
  assert.notEqual(s.pilot.status.evidence.restored, true);
  assert.equal(s.journal.size, 1);
  assert.equal(new Study({}, s.journal).begin().frame, undefined);
  assert.equal(s.pilot.stop(epoch + 20000).frame, undefined);
}

function acknowledgedStop(s) {
  const stop = s.step(1500, {}, {}, true);
  assert.equal(stop.state, 'releasing');
  assert.equal(s.deliver(stop, 1500).state, 'verifying-release');
  assert.equal(s.journal.size, 1);
}

test('a clean stop frees the group for a newly verified main only after handback', t => {
  const s = running(t);
  acknowledgedStop(s);
  const swapped = { main: 'synthetic-member', members: ['synthetic-main'], owner: 'next-controller', link: 'new-link' };
  assert.equal(new Study({}, s.journal).begin(fixed, swapped).frame, undefined);
  assert.equal(s.step(3100).state, 'released');
  assert.equal(s.pilot.status.evidence.restored, true);
  assert.equal(s.journal.size, 0);
  const next = new Study({}, s.journal, epoch + 5000);
  const read = next.peer.observe.bind(next.peer);
  next.peer.observe = (at, extra, values) => read(at, { ...swapped, ...extra }, values);
  assert.equal(next.select().state, 'awaiting-power');
  assert.equal(next.step(500).state, 'observed');
  assert.equal(s.peer.events.filter(e => e === 'stop').length, 1);
  assert.deepEqual(next.peer.events, ['target', 'beat', 'select']);
  acknowledgedStop(next);
  assert.equal(next.step(3100).state, 'released');
});

for (const key of ['exclusive', 'tasksClear', 'coordinatorIdle', 'reserveIdle']) {
  test('a conflicting or unknown ' + key + ' observation after stop cannot release the claim', t => {
    for (const value of [false, null, undefined]) {
      const s = running(t);
      acknowledgedStop(s);
      s.step(3100, { [key]: value });
      checkClaim(s);
      assert.equal(s.peer.events.filter(e => e === 'stop').length, 1);
    }
  });
}

test('when authority changes before stop, neither unit receives a speculative release', t => {
  for (const edit of [
    { owner: 'other-controller' }, { main: 'synthetic-member', members: ['synthetic-main'] },
    { session: 'replacement' }, { group: 'other' }, { link: 'new' }, { members: [] },
  ]) {
    const s = running(t);
    const stop = s.step(600, {}, {}, true);
    const original = s.peer.observe.bind(s.peer);
    s.peer.observe = at => original(at, edit);
    assert.equal(s.send(stop, 601), undefined);
    assert.equal(s.peer.events.includes('stop'), false);
    checkClaim(s);
  }
});

test('a lost route after handoff cannot redirect an in-flight target or stop to a replacement peer', t => {
  for (const stage of ['target', 'stop']) {
    const s = running(t);
    const op = stage === 'target' ? s.step(600, {}, {}, false, 50) : s.step(600, {}, {}, true);
    const arrival = s.send(op, 601);
    const first = s.peer;
    const replacement = new FakePeer();
    s.peer = replacement;
    arrival(602);
    assert.deepEqual(replacement.events, []);
    checkClaim(s);
    assert.equal(s.send(op, 603), undefined);
    s.peer = first;
    arrival(604);
    assert.deepEqual(first.events, ['target','beat','select']);
    assert.equal(s.pilot.status.state, 'review');
  }
});

test('a verified owner can stop once for a new task, then waits for independent recovery evidence', t => {
  const s = running(t);
  const stop = s.step(1000, { tasksClear:false });
  assert.equal(stop.state, 'releasing');
  const original = s.peer.observe.bind(s.peer);
  s.peer.observe = at => original(at, { tasksClear:false });
  assert.equal(s.deliver(stop,1001).state, 'verifying-release');
  assert.equal(s.send(stop,1002), undefined);
  s.peer.observe = original;
  assert.equal(s.step(1500).state, 'released');
  assert.equal(s.peer.events.filter(e => e === 'stop').length, 1);
});

test('returning to a previous peer cannot revive an undelivered target', t => {
  for (const route of ['swap-back', 'reconnect']) {
    const s = running(t);
    const pending = s.send(s.step(600, {}, {}, false, 50), 601);
    const original = s.peer;
    if (route === 'swap-back') {
      s.peer = new FakePeer();
      s.peer = original;
    } else {
      original.disconnect();
      original.connected = true;
    }
    pending(602);
    assert.deepEqual(original.events, ['target', 'beat', 'select']);
    checkClaim(s);
  }
});

test('a late stop echo cannot authorise or disconnect a replacement session', t => {
  for (const change of ['replace', 'reconnect', 'swap-back']) {
    const s = running(t);
    const c = new StudyChannel(s);
    const original = s.peer;
    const msg = c.transmit(s.step(600, {}, {}, true), 600);
    assert.ok(msg);
    const other = new FakePeer();
    if (change === 'reconnect') {
      original.disconnect();
      original.connected = true;
    } else {
      s.peer = other;
      if (change === 'swap-back') s.peer = original;
    }
    assert.equal(c.receive(msg.ticket, msg.echo, 601).state, 'review');
    assert.equal(other.connected, true);
    if (change === 'reconnect') assert.equal(original.connected, true);
    assert.deepEqual(other.events, []);
    checkClaim(s);
  }
});

test('reconnect between operations cannot inherit command authority despite identical telemetry', t => {
  for (const path of ['queued', 'loopback']) {
    const s = running(t);
    const c = new StudyChannel(s);
    const stop = s.step(600, {}, {}, true);
    s.peer.disconnect();
    s.peer.connected = true;
    assert.equal(path === 'queued' ? s.send(stop, 601) : c.transmit(stop, 601), undefined);
    assert.equal(s.peer.connected, true);
    assert.deepEqual(s.peer.events, ['target', 'beat', 'select']);
    checkClaim(s);
  }
});
