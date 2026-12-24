'use strict';

// Build-time examples for Repair. Only these short outcomes are embedded.
// Browser code cannot load the study, access a device or submit a Flow.
const assert = require('node:assert/strict');
const { Study, fixed, epoch } = require('./stream-5000-fake-peer.cjs');

const { StudyChannel } = require('./stream-5000-study-channel.cjs');
const scenarios = ['normal', 'reduce', 'level', 'lost', 'conflict', 'zero', 'retained', 'native', 'late', 'relinked', 'window',
  'cancel', 'incomplete', 'busy', 'fragment'];

function example(mode, scenario) {
  const charge = mode !== 'discharge';
  const start = scenario === 'window' ? Date.parse('2026-12-23T23:59:50Z') : epoch;
  const s = new Study({ retain: scenario === 'retained', nativeResumeWatts: scenario === 'native' ? 60 : 0 }, undefined, start);
  try {
    const { pilot, peer, journal } = s;
    const channel = new StudyChannel(s);
    const exchange = (operation, ms) => {
      const {ticket, echo} = channel.transmit(operation, ms);
      return channel.receive(ticket, echo, ms + 1);
    };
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
    exchange(first, 0);
    exchange(s.step(100),100);
    exchange(s.step(200),200);
    assert.equal(s.step(500).state, 'observed');
    const readings = [peer.power];
    if (scenario === 'reduce') {
      exchange(s.step(1000, {}, {}, false, 100),1000);
      assert.equal(s.step(1500).state,'observed');
      readings.push(peer.power);
    }
    // Keep the simulator current through the automatic stop deadline.
    for (let at = 5000; at <= 55000; at += 5000) {
      const op = s.step(at);
      if (op.frame) exchange(op,at);
      assert.equal(pilot.status.state,'observed');
    }
    const level = scenario === 'level';
    const cancel = scenario === 'cancel';
    const conflict = scenario === 'busy';
    const stopAt = level || conflict || cancel ? 56000 : 58000;
    if (cancel) {
      const reduction = s.step(55500, {}, {}, false, 50);
      assert.ok(channel.stage(reduction,55500));
      assert.ok(channel.append(reduction.ticket,reduction.frame.subarray(0,6),55520));
      assert.equal(channel.emergencyStop(stopAt - 1).state,'stop-due');
      assert.equal(channel.commit(reduction.ticket, stopAt),undefined);
      assert.equal(peer.power, readings[0]);
    }
    const stop = s.step(stopAt, {tasksClear: !conflict}, level ? {soc:request.stopAt} : {});
    assert.equal(stop.state, 'releasing');
    if (scenario === 'lost') {
      channel.close();
    } else if (scenario === 'relinked') {
      const read = peer.observe.bind(peer);
      peer.observe = at => read(at,{members:['new-member']});
      assert.equal(channel.transmit(stop,stopAt), undefined);
    } else if (scenario === 'incomplete') {
      assert.ok(channel.stage(stop,stopAt));
      assert.ok(channel.append(stop.ticket,stop.frame.subarray(0,10),stopAt+1));
      assert.equal(channel.commit(stop.ticket,stopAt+2),undefined);
      assert.equal(peer.power, readings[0]);
    } else if (scenario === 'fragment') {
      const reply = channel.transmit(stop,stopAt);
      channel.receive(reply.ticket,reply.echo.subarray(0,10),stopAt+1);
      channel.close();
    } else if (scenario === 'late') {
      channel.transmit(stop,stopAt);
      channel.tick(stopAt+2000);
    } else {
      assert.equal(exchange(stop,stopAt).state,'verifying-release');
      s.step(stopAt + 250, {tasksClear: !conflict});
    }
    const confirmed = pilot.status.state === 'released' && pilot.status.evidence.restored === true;
    const issues = {incomplete:'lost-channel',fragment:'lost-channel',busy:'recovery-conflict',lost:'lost-channel',relinked:'handoff-conflict',late:'operator-stop-required',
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
