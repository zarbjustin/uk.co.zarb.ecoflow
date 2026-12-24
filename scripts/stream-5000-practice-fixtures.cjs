'use strict';

// Build-time examples for Repair. Only these short outcomes are embedded.
// Browser code cannot load the study, access a device or submit a Flow.
const assert = require('node:assert/strict');
const { Study, fixed, epoch } = require('./stream-5000-fake-peer.cjs');

const scenarios = ['normal', 'reduce', 'level', 'lost', 'conflict', 'zero', 'retained', 'native', 'late', 'relinked', 'window'];

function example(mode, scenario) {
  const charge = mode !== 'discharge';
  const start = scenario === 'window' ? Date.parse('2026-12-23T23:59:50Z') : epoch;
  const s = new Study({ retain: scenario === 'retained', nativeResumeWatts: scenario === 'native' ? 60 : 0 }, undefined, start);
  try {
    const { pilot, peer, journal } = s;
    const request = { ...fixed, mode, watts: scenario === 'reduce' ? 200 : 100, stopAt: charge ? 80 : 20 };
    const input = peer.observe(start, { tasksClear: scenario !== 'conflict' });
    if (scenario === 'zero') input.values[charge ? 'chargeLimit' : 'dischargeLimit'] = 0;
    if (mode === 'solar') input.values.load = null;
    const first = pilot.start(input, request, start);
    if (!first.frame) {
      const blocked = mode === 'solar' ? 'solarHold' : { conflict: 'blocked', zero: 'limitHold', window: 'windowHold' }[scenario];
      assert.ok(blocked);
      assert.equal(first.reason, { solarHold:'preflight', blocked:'ownership', limitHold:'preflight',
        windowHold:'outside-window' }[blocked]);
      assert.equal(journal.size, 0);
      return { blocked };
    }
    s.deliver(first, 0);
    s.deliver(s.step(100),100);
    s.deliver(s.step(200),200);
    assert.equal(s.step(500).state, 'observed');
    const readings = [peer.power];
    if (scenario === 'reduce') {
      s.deliver(s.step(1000, {}, {}, false, 100),1000);
      assert.equal(s.step(1500).state,'observed');
      readings.push(peer.power);
    }
    // Keep the simulator current through the automatic stop deadline.
    for (let at = 5000; at <= 55000; at += 5000) {
      const op = s.step(at);
      if (op.frame) s.deliver(op,at);
      assert.equal(pilot.status.state,'observed');
    }
    const level = scenario === 'level';
    const stopAt = level ? 56000 : 58000;
    const stop = s.step(stopAt, {}, level ? {soc:request.stopAt} : {});
    assert.equal(stop.state, 'releasing');
    if (scenario === 'lost') {
      peer.disconnect();
      pilot.channelLost();
    } else if (scenario === 'relinked') {
      const read = peer.observe.bind(peer);
      peer.observe = at => read(at,{members:['new-member']});
      assert.equal(s.send(stop,stopAt), undefined);
    } else {
      s.deliver(stop,stopAt,scenario === 'late');
      if (scenario === 'late') pilot.tick(start + stopAt + 2000);
      else s.step(stopAt + 250);
    }
    const confirmed = pilot.status.state === 'released' && pilot.status.evidence.restored === true;
    const issues = {lost:'lost-channel',relinked:'handoff-conflict',late:'operator-stop-required',
      retained:'restore-unconfirmed',native:'native-power-unverified'};
    assert.equal(confirmed, !Object.hasOwn(issues,scenario));
    assert.equal(journal.size, confirmed ? 0 : 1);
    if (!confirmed) {
      assert.equal(pilot.status.reason,issues[scenario]);
      assert.equal(pilot.status.action,'operator-stop-required');
    }
    return { readings, stopAt, result: confirmed ? 'confirmed' : 'unknown' };
  } finally { s.journal.close(); }
}
function examples() {
  const cases = {};
  for (const mode of ['charge','discharge']) {
    cases[mode] = Object.fromEntries(scenarios.map(s => [s,example(mode,s)]));
  }
  cases.solar = {normal:example('solar','normal')};
  return cases;
}

module.exports = { examples };
if (require.main === module) console.log(JSON.stringify(examples(),null,2));
