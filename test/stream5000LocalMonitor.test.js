'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LocalMonitor, localPin, monitoringView, freshMain } = require('../.homeybuild/lib/stream5000LocalMonitor');
const { getFlow } = require('../widgets/stream_flow/api');
const { streamData } = require('../widgets/stream_common');
const now = 100000;
const at = (value, age = 0) => ({ value, receivedAt: now - age });
const power = (value, age = 0) => ({ systemBatteryW: at(value, age) });
const pin = key => localPin('paired', 'paired', 'account', key);
const result = (watts = 7) => ({ fields: power(watts), groupKey: 'system' });

test('low local watts remain signed readings independent of the reported system charge state', () => {
  for (const [direct, reported] of [[5, 32], [6, 32], [7, 34], [0, 33], [-5, -31]]) {
    const view = monitoringView({ ...power(direct), systemSoc: at(2) }, power(reported, 2000), power(40), 'ready', now);
    assert.equal(view.readings.systemBatteryW.value, direct);
    assert.equal(view.reference.value, reported);
    assert.equal(view.reference.source, 'app');
    assert.equal(view.reportedState, reported > 0 ? 'charging' : 'discharging');
    assert.equal(view.differenceW, direct - reported);
    assert.equal(view.readings.systemSoc.value, 2);
  }
  assert.equal(monitoringView(power(5), {}, undefined, 'ready', now).reportedState, null);
  assert.equal(monitoringView({}, power(5), undefined, 'waiting', now).reportedState, 'idle');
  assert.equal(monitoringView({}, power(-5), undefined, 'waiting', now).reportedState, 'idle');
});

test('expiry and validity are per field, including zero, clock skew and safe developer fallback', () => {
  const direct = { ...power(9, 20000), systemGridW: at(0, 19999), systemSoc: at(101), systemPvW: at(-1), systemLoadW: at(1000) };
  const app = { ...power(99, 30000), systemSoc: at(0), systemPvW: at(270, -1) };
  const cloud = { ...power(-400), systemPvW: at(100), systemGridW: at(56) };
  const v = monitoringView(direct, app, cloud, 'ready', now);
  assert.equal(v.source, 'mixed');
  assert.equal(v.validMs, 1);
  assert.equal(v.readings.systemBatteryW.source, 'cloud');
  assert.equal(v.readings.systemBatteryW.value, -400);
  assert.equal(v.readings.systemGridW.value, 0);
  assert.equal(v.readings.systemSoc.value, 0);
  assert.equal(v.readings.systemSoc.source, 'app');
  assert.equal(v.readings.systemPvW.value, 100);
  assert.equal(v.readings.systemLoadW, undefined);
  assert.equal(freshMain({ main: 'a', fields: power(0, 29999) }, now), 'a');
  assert.equal(freshMain({ main: 'a', fields: power(0, 30000) }, now), undefined);
  for (const invalid of [at(Infinity), at(22000000), at(NaN), at(null), at(0, -1), at(3, NaN)]) {
    assert.equal(monitoringView({ systemBatteryW: invalid }, {}, undefined, 'ready', now).validMs, 0);
  }
});

test('only aligned receipts get a difference or direction comparison', () => {
  for (const [age, delta] of [[10000, -60], [10001, null]]) {
    const v = monitoringView(power(-30), {}, power(30, age), 'ready', now);
    assert.equal(v.opposite, delta !== null);
    assert.equal(v.differenceW, delta);
    assert.equal(v.reference.value, 30);
  }
});

test('failed reads withdraw local values, back off to one minute and recover without carrying sparse values', async () => {
  let clock = now;
  const calls = [];
  const monitor = new LocalMonitor(pin('system'), async () => {
    calls.push(clock);
    if (calls.length === 1) return result();
    if (calls.length < 5) throw Error('discovery');
    return { fields: { systemSoc: { value: 0, receivedAt: clock } }, groupKey: 'system' };
  }, pin, () => clock);
  await monitor.tick();
  assert.equal(monitor.view({}).source, 'local');
  for (let i = 1; i <= 13; i++) {
    clock = now + 10000 * i;
    await monitor.tick();
    const v = monitor.view({ systemBatteryW: { value: 30, receivedAt: clock } });
    assert.equal(v.readings.systemBatteryW.source, 'app');
    assert.equal(v.source, i === 13 ? 'mixed' : 'remote');
  }
  assert.deepEqual(calls.map(n => n - now), [0, 10000, 30000, 70000, 130000]);
  assert.equal(monitor.view({}).readings.systemSoc.value, 0);
  clock += 20000;
  assert.equal(monitor.view({}).source, 'waiting');
});

test('in-flight reads do not overlap, survive stop, or cross an account, group or paired-device change', async () => {
  for (const reason of ['stop', 'account', 'group', 'identity', 'role']) {
    let resolve, scope = pin, count = 0, signal;
    const monitor = new LocalMonitor(pin('system'), s => {
      count++; signal = s; return new Promise(done => { resolve = done; });
    }, key => scope(key), () => now);
    const pending = monitor.tick();
    await monitor.tick();
    if (reason === 'stop') { monitor.stop(); assert.ok(signal.aborted); }
    if (reason === 'account') scope = key => localPin('paired', 'paired', 'other', key);
    if (reason === 'identity') scope = key => localPin('other', 'paired', 'account', key);
    if (reason === 'role') scope = () => null;
    resolve({ ...result(), groupKey: reason === 'group' ? 'other' : 'system' });
    await pending;
    await monitor.tick();
    assert.equal(count, 1);
    assert.equal(monitor.view(power(45)).validMs, 0);
  }
});

test('clock reversal clears the cache, so moving the clock forward cannot restore a local sample', async () => {
  let clock = now;
  const m = new LocalMonitor(pin('system'), async () => result(), pin, () => clock);
  await m.tick();
  clock -= 1;
  assert.equal(m.view({}).validMs, 0);
  clock += 2;
  assert.equal(m.view({}).validMs, 0);
});

test('local diagram can display independently while the actual device and other widgets remain unavailable', async () => {
  let enabled = false, checks = 0;
  const view = monitoringView(power(6), { ...power(32), systemLoadW: at(400) }, {}, 'ready', now);
  const device = { getId: () => 'one', getName: () => 'System', getAvailable: () => false,
    getSetting: key => key === 'local_monitoring_enabled' && enabled,
    getLocalMonitoring: () => { checks++; return { ...view, secret: 'SYNTHETIC' }; } };
  const homey = { drivers: { getDriver: id => ({ getDevices: () => id === 'stream_5000_system' ? [device] : [] }) } };
  const query = { deviceId: 'one' };
  assert.equal((await getFlow({ homey, query })).ok, false);
  enabled = true;
  assert.equal(streamData(homey, query).ok, false);
  assert.equal((await getFlow({ homey, query: { deviceId: 'missing' } })).ok, false);
  assert.equal(checks, 0);
  const value = await getFlow({ homey, query });
  assert.equal(value.state, null);
  assert.equal(value.battery, 6);
  assert.equal(value.localView.referenceW, 32);
  assert.equal(value.home, 400);
  assert.doesNotMatch(JSON.stringify(value), /SYNTHETIC|charged|controls|runtime|capacity/);
  assert.equal(device.getAvailable(), false);
  view.validMs = 0;
  assert.equal((await getFlow({ homey, query })).ok, false);
});

test('verified solar is a per-field fallback only and cannot contribute battery, grid or a second PV reading', () => {
  const solar = { ...power(950), systemGridW: at(1200), systemPvW: at(210) };
  const local = { systemPvW: at(0) };
  const v = (direct, generation) => monitoringView(direct, {}, {systemPvW:at(30)}, 'ready', now, generation);
  assert.equal(v(local, solar).readings.systemPvW.value, 0);
  assert.equal(v({}, solar).readings.systemPvW.source, 'solar');
  assert.equal(v({}, solar).readings.systemPvW.value, 210);
  assert.deepEqual(Object.keys(v({}, solar).readings), ['systemPvW']);
  assert.equal(v({}, {systemPvW:at(210,30000)}).readings.systemPvW.source, 'cloud');
});

test('identity conflicts block cached values and future reads until a new verification', async () => {
  for (const message of ['identity', 'scope']) {
    let reads = 0, time = now;
    const monitor = new LocalMonitor(pin('system'), async () => {
      if (reads++) throw Error(message);
      return result();
    }, pin, () => time);
    await monitor.tick();
    assert.equal(monitor.view({}).validMs, 20000);
    time += 10000;
    await monitor.tick();
    assert.equal(monitor.view(power(40)).status, message);
    assert.equal(monitor.view(power(40)).validMs, 0);
    time += 100000;
    await monitor.tick();
    assert.equal(reads, 2);
  }
});

test('minor interval jitter never skips a live refresh or permits back-to-back polls', async () => {
  let time = now, count = 0;
  const monitor = new LocalMonitor(pin('system'), async () => ({
    fields: {systemSoc:{value:++count,receivedAt:time}}, groupKey:'system',
  }),pin,()=>time);
  for (const at of [0, 9999, 20001, 30000]) {
    time=now+at;
    await monitor.tick();
    await monitor.tick();
  }
  assert.equal(count,4);
  assert.equal(monitor.view({}).readings.systemSoc.value,4);
});

test('clock rollback during a pending read cannot install a long backoff or resurrect its sample', async () => {
  let time = now, calls = 0, release;
  const monitor = new LocalMonitor(pin('system'), async () => {
    if (++calls === 1) await new Promise(resolve=>{release=resolve;});
    return {fields:{systemSoc:{value:calls,receivedAt:time}},groupKey:'system'};
  },pin,()=>time);
  const pending = monitor.tick();
  time-=50000;
  assert.equal(monitor.view({}).validMs,0);
  release();
  await pending;
  assert.equal(monitor.view({}).validMs,0);
  time+=10000;
  await monitor.tick();
  assert.equal(monitor.view({}).readings.systemSoc?.value,2);
});

function localRig(t) {
  const local = require('../.homeybuild/lib/stream5000LocalComparison');
  const {LocalSession} = require('../.homeybuild/lib/stream5000LocalSession');
  const {appAuthCredentialsRevision} = require('../.homeybuild/lib/appAuthPairing');
  let time=now;
  t.mock.method(Date,'now',()=>time);
  const calls=[],timers=new Set(), main='ES21SYNTHETIC001', member='ES21SYNTHETIC002';
  const services={};
  const advertise=(id,n,port)=>{services[id]={id,txt:{serial:id},address:'192.168.20.'+n,port};};
  advertise(main,4,'502');advertise(member,5,502);
  const unit = {getData:()=>({sn:main})};
  const units = [unit];
  const homey = {
    setTimeout,clearTimeout,
    setInterval(fn,ms){assert.equal(ms,10000);timers.add(fn);return fn;},
    clearInterval(fn){timers.delete(fn);},
    settings:{get:()=>null},
    drivers:{getDriver:id=>({getDevices:()=>id==='stream_5000_unit'?units:[]})},
    discovery:{getStrategy:()=>({getDiscoveryResults:()=>services})},
  };
  function make(sn, options = {}) {
    const saved=localPin(sn,main,appAuthCredentialsRevision(homey),'linked');
    options.saved = saved;
    const owner = { homey, getSetting: () => true, getStoreValue: () => options.saved,
      getData: () => ({ sn }), getComparisonReadings: () => ({}) };
    const s=new LocalSession(owner);
    t.after(()=>s.stop());
    return s;
  }
  const rig={homey,calls,services,timers,main,member,advertise,make,units,advance(ms){time+=ms;},async step(ms=10000){
    time+=ms;
    for(const fn of [...timers])fn();
    await new Promise(resolve=>setImmediate(resolve));
  }};
  t.mock.method(local,'readLocalMonitor',async (host,sn,signal,connect,port,memberOnly,plan)=>{
    calls.push({host,sn,port,memberOnly,plan});
    if (rig.handle) await rig.handle(signal);
    return {fields:memberOnly?{}:{systemBatteryW: {value:0,receivedAt:time}},groupKey:'linked'};
  });
  return rig;
}

test('discovery loss withdraws data and retries a moved service only after backoff, then cancels a pending read on stop',async t=>{
  const rig=localRig(t), session=rig.make(rig.main);
  session.resume();await rig.step(0);
  assert.equal(session.snapshot().readings.systemBatteryW.value,0);
  assert.equal(rig.calls.length,1);
  assert.deepEqual(rig.calls[0].plan,{individual:false});
  delete rig.services[rig.main];
  await rig.step();
  assert.equal(session.snapshot().status,'discovery');
  assert.equal(session.snapshot().validMs,0);
  rig.advertise(rig.main,12,'1502');
  await rig.step();
  assert.equal(rig.calls.length,1);
  await rig.step();
  assert.equal(rig.calls[1].port,1502);
  assert.equal(rig.calls[1].host,'192.168.20.12');
  assert.equal(session.snapshot().status,'ready');
  let pending,release;
  rig.handle=signal=>new Promise(resolve=>{pending=signal;release=resolve;});
  await rig.step();
  const lateTick=[...rig.timers][0];
  session.stop();
  assert.ok(pending.aborted);
  release();lateTick();
  await rig.step();
  assert.equal(rig.calls.length,3);
  assert.equal(rig.timers.size,0);
  assert.equal(session.snapshot().validMs,0);
});

test('different anchors of a single linked system cannot run competing pollers, and a waiting owner rechecks membership',async t=>{
  const rig=localRig(t), a=rig.make(rig.main), b=rig.make(rig.member);
  a.resume();await rig.step(0);
  b.resume();await rig.step(0);
  assert.equal(b.snapshot().status,'busy');
  assert.equal(rig.calls.length,1);
  b.stop();b.resume();b.stop();
  await rig.step();
  assert.equal(rig.calls.length,2);
  b.resume();await rig.step(0);
  assert.equal(b.snapshot().status,'busy');
  a.stop();
  await rig.step(20000);
  assert.deepEqual(rig.calls.slice(2).map(x=>[x.sn,x.memberOnly]),[
    [rig.member,true],[rig.main,false],[rig.member,true],
  ]);
  assert.equal(b.snapshot().status,'ready');
  b.stop();
  assert.equal(rig.timers.size,0);
});

test('a temporarily absent Unit Monitor can return, while ambiguity stops polling and releases its timer',async t=>{
  const rig=localRig(t),session=rig.make(rig.member);
  session.resume();await rig.step(0);
  assert.equal(session.snapshot().status,'ready');
  const main=rig.units.pop();
  await rig.step();
  assert.equal(session.snapshot().status,'discovery');
  assert.equal(session.snapshot().validMs,0);
  assert.equal(rig.calls.length,3);
  rig.units.push(main);
  await rig.step(20000);
  assert.equal(session.snapshot().status,'ready');
  assert.equal(rig.calls.length,6);
  rig.units.push(main);
  await rig.step();
  assert.equal(rig.timers.size,0);
  assert.equal(session.snapshot().status,'scope');
  assert.equal(session.snapshot().validMs,0);
  rig.units.pop();
  await rig.step(60000);
  assert.equal(rig.calls.length,6);
  // An independently verified main can now resume. The blocked tile stays stopped.
  const independent=rig.make(rig.main);
  independent.resume();await rig.step(0);
  assert.equal(independent.snapshot().status,'ready');
  assert.equal(session.snapshot().status,'scope');
});

test('last successful contact survives fallback but cloud fields never satisfy local freshness', async () => {
  let clock = now, up = true;
  const m = new LocalMonitor(pin('system'), async () => {
    if (!up) throw Error('discovery');
    return { fields: { systemBatteryW: { value: 0, receivedAt: clock } }, groupKey: 'system' };
  }, pin, () => clock);
  assert.equal(m.view({}).contactAge, null);
  await m.tick();
  assert.ok(m.current('systemBatteryW'));
  assert.equal(m.current('systemSoc'), false);
  clock += 10000;
  up = false;
  await m.tick();
  const fallback = m.view(power(33));
  assert.equal(fallback.contactAge, 10);
  assert.equal(fallback.source, 'remote');
  assert.equal(m.current('systemBatteryW'), false);
  clock += 20000;
  up = true;
  await m.tick();
  assert.ok(m.current('systemBatteryW'));
  assert.equal(m.view({}).contactAge, 0);
  m.stop();
  assert.equal(m.current(), false);
});

for (const change of ['moved', 'duplicated', 'vanished']) {
  test('local reply is discarded when discovery ' + change + ' during the read, then recovers once', async t => {
    const rig = localRig(t);
    const s = rig.make(rig.main);
    let release;
    rig.handle = () => new Promise(resolve => { release = resolve; });
    s.resume();
    await rig.step(0);
    assert.equal(rig.calls.length, 1);
    const before = rig.services[rig.main];
    if (change === 'moved') rig.advertise(rig.main, 8, '1502');
    if (change === 'duplicated') rig.services.second = { ...before };
    if (change === 'vanished') delete rig.services[rig.main];
    rig.handle = undefined;
    release();
    await rig.step(0);
    assert.equal(s.snapshot().status, 'discovery');
    assert.equal(s.current('systemBatteryW'), false);
    assert.equal(s.snapshot().validMs, 0);
    assert.equal(s.snapshot().contactAge, null);
    delete rig.services.second;
    rig.advertise(rig.main, 8, 1502);
    await rig.step(10000);
    assert.equal(rig.calls.length, 1);
    await rig.step(10000);
    assert.equal(rig.calls.length, 2);
    assert.equal(rig.calls[1].port, 1502);
    assert.equal(s.current('systemBatteryW'), true);
  });
}

test('a retired live binding cannot expose a late sample or keep the main locked', async t => {
  const rig = localRig(t), options = {};
  const s = rig.make(rig.main, options);
  s.resume();
  await rig.step(0);
  assert.ok(s.current());
  let release;
  rig.handle = () => new Promise(resolve => { release = resolve; });
  await rig.step();
  options.saved.scope = 'a'.repeat(64);
  release();
  rig.handle = undefined;
  await rig.step(0);
  assert.equal(s.snapshot().status, 'scope');
  assert.equal(s.current(), false);
  assert.equal(rig.timers.size, 0);
  const alternate = rig.make(rig.member);
  alternate.resume();
  await rig.step(0);
  assert.equal(alternate.snapshot().status, 'ready');
  assert.equal(rig.timers.size, 1);
});

test('a changed stored target invalidates cached local fields before another poll', async t => {
  const rig = localRig(t), options = {};
  const s = rig.make(rig.main, options);
  s.resume();
  await rig.step(0);
  assert.equal(s.snapshot().status, 'ready');
  options.saved = null;
  assert.equal(s.current('systemBatteryW'), false);
  assert.equal(s.snapshot().status, 'scope');
  await rig.step(60000);
  assert.equal(rig.calls.length, 1);
});

test('no cloud, delayed discovery, a competing reader and a quiet recovery use one poller', async t => {
  const rig = localRig(t);
  const main = rig.make(rig.main), member = rig.make(rig.member);
  delete rig.services[rig.main];
  main.resume();
  await rig.step(0);
  assert.equal(main.snapshot().status, 'discovery');
  rig.advertise(rig.main, 4, '502');
  rig.handle = () => { throw Error('busy'); };
  await rig.step(20000);
  assert.equal(main.snapshot().status, 'busy');
  member.resume();
  await rig.step(0);
  assert.equal(member.snapshot().status, 'busy');
  assert.equal(rig.calls.length, 1);
  rig.handle = undefined;
  await rig.step(20000);
  assert.equal(rig.calls.length, 1);
  await rig.step(20000);
  assert.equal(main.snapshot().status, 'ready');
  assert.equal(rig.calls.length, 2);
  main.stop();
  await rig.step(20000);
  assert.deepEqual(rig.calls.slice(2).map(c => c.sn), [rig.member, rig.main, rig.member]);
  assert.equal(member.snapshot().status, 'ready');
});

test('an invalid field timestamp cannot mature into a fresh value after a clock correction', async () => {
  let time = now;
  const m = new LocalMonitor(pin('system'), async () => ({
    groupKey: 'system',
    fields: { systemBatteryW: at(33, -1000), systemSoc: at(0), systemGridW: at(14, 10000) },
  }), pin, () => time);
  await m.tick();
  assert.equal(m.current('systemSoc'), true);
  assert.equal(m.current('systemBatteryW'), false);
  time += 2000;
  assert.equal(m.current('systemBatteryW'), false);
  assert.deepEqual(Object.keys(m.view({}).readings), ['systemSoc']);
});

test('a competing one-off read owns the socket until release, with no queued retry or invented zero', async t => {
  const { withLocalBattery } = require('../.homeybuild/lib/stream5000LocalRepair');
  const rig = localRig(t);
  const session = rig.make(rig.main);
  let release;
  const held = withLocalBattery(rig.homey, rig.units[0], '', () => new Promise(resolve => { release = resolve; }));
  try {
    session.resume();
    await rig.step(0);
    assert.equal(session.snapshot().status, 'busy');
    assert.deepEqual(session.snapshot().readings, {});
    assert.equal(rig.calls.length, 0);
  } finally {
    release();
    await held;
  }
  await rig.step();
  assert.equal(rig.calls.length, 0);
  await rig.step();
  assert.equal(rig.calls.length, 1);
  assert.equal(session.snapshot().readings.systemBatteryW.value, 0);
});

test('the explicit main comparison rejects a binding replaced while the response is pending', async t => {
  const rig = localRig(t), options = {};
  const s = rig.make(rig.main, options);
  s.resume();
  await rig.step(0);
  const local = require('../.homeybuild/lib/stream5000LocalComparison');
  t.mock.method(local, 'readLocalCounters', async () => {
    options.saved = null;
    return { version: 'synthetic', groupKey: 'linked', counters: { charged: { kWh: 1, at: now } } };
  });
  await assert.rejects(s.counterSample(new AbortController().signal), /scope/);
  assert.equal(s.current(), false);
  assert.equal(rig.timers.size, 0);
});

test('a full day of synthetic discovery loss backs off, keeps one owner and resumes at the new port', async t => {
  const rig = localRig(t);
  const s = rig.make(rig.main);
  let attempts = 0;
  const discovery = rig.homey.discovery;
  const strategy = discovery.getStrategy;
  discovery.getStrategy = () => { attempts++; return strategy(); };
  rig.homey.app = { latestStream5000Report() { throw Error('cloud offline'); } };
  s.resume();
  await rig.step(0);
  assert.equal(s.current('systemBatteryW'), true);
  const before = attempts;
  delete rig.services[rig.main];
  for (let i = 0; i < 8640; i++) await rig.step();
  assert.equal(rig.calls.length, 1);
  assert.equal(rig.timers.size, 1);
  assert.equal(attempts - before, 1441);
  assert.equal(s.current('systemBatteryW'), false);
  rig.advertise(rig.main, 15, 1502);
  for (let i = 0; i < 6; i++) await rig.step();
  assert.ok(s.current('systemBatteryW'));
  assert.equal(rig.calls.at(-1).port, 1502);
  assert.equal(rig.timers.size, 1);
  s.stop();
  assert.equal(rig.timers.size, 0);
});

test('a response with only unusable fields never renews successful contact or enables a Flow', async () => {
  let clock = now;
  const monitor = new LocalMonitor(pin('system'), async () => ({
    groupKey: 'system',
    fields: clock === now ? power(0) : { systemSoc: at(88), systemBatteryW: at(120, -12000) },
  }), pin, () => clock);
  await monitor.tick();
  clock += 10000;
  await monitor.tick();
  assert.equal(monitor.view({}).status, 'unavailable');
  assert.equal(monitor.view({}).contactAge, 10);
  clock += 2000;
  assert.equal(monitor.current(), false);
  assert.equal(monitor.view({}).validMs, 0);
});

test('independent deadlines allow a fresh fallback and never promote a future or invalid observation', () => {
  const v = monitoringView({ ...power(0, 19000), systemSoc: at(0), systemPvW: at(90, -1), systemLoadW: at(9) },
    { ...power(-10, 26000), systemGridW: at(0), systemLoadW: at(600, 29600) },
    { ...power(50), systemPvW: at(15) }, 'ready', now, undefined, true);
  assert.deepEqual([v, ...v.later].map(row => row.validMs), [400, 1000, 4000, 20000, 30000]);
  assert.equal(v.later[0].readings.systemLoadW, undefined);
  assert.equal(v.later[0].readings.systemBatteryW.value, 0);
  assert.equal(v.later[1].readings.systemBatteryW.value, -10);
  assert.equal(v.later[1].reportedState, 'discharging');
  assert.equal(v.later[2].readings.systemBatteryW.value, 50);
  assert.equal(v.later[2].source, 'mixed');
  assert.equal(v.later[3].source, 'remote');
  for (const frame of [v, ...v.later]) {
    assert.equal(frame.readings.systemGridW.value, 0);
    assert.equal(frame.readings.systemPvW.value, 15);
  }
});

test('one study per verified poll, recovery after backoff and no stale energy on scope change', async () => {
  let clock = now, attempts = 0, snapshots = 0;
  const monitor = new LocalMonitor(pin('system'), async () => {
    attempts++;
    if (attempts === 3) throw Error('discovery');
    return { fields: { systemBatteryW: {value:360, receivedAt:clock} }, groupKey: attempts < 6 ? 'system' : 'changed' };
  }, pin, () => clock);
  const tick = async ms => {
    clock += ms;
    await monitor.tick(() => {
      snapshots++;
      return {generation: 1, lastAt: clock, chargedWh: (clock-now)/10000, dischargedWh:0,
        failures:0, gaps:0, skipped:0, coveredMs:clock-now};
    });
    return monitor.view({systemBatteryW:{value:0,receivedAt:clock}});
  };
  await tick(0);
  const running = await tick(10000);
  for (let i=0;i<10;i++) assert.deepEqual(monitor.view({}).continuity, running.continuity);
  assert.equal(snapshots, 2);
  const outage = await tick(10000);
  assert.equal(outage.source, 'remote');
  assert.equal(outage.readings.systemBatteryW.value, 0);
  assert.equal(outage.health.retryInSec,20);
  assert.equal(outage.continuity.breaks,1);
  assert.equal((await tick(10000)).health.retryInSec,10);
  assert.equal(snapshots, 3);
  const recovered = await tick(10000);
  assert.equal(recovered.health.recoveries,1);
  assert.equal(recovered.continuity.pairedMs,10000);
  const settled = await tick(10000);
  assert.equal(settled.continuity.homeyInWh,2);
  assert.equal(settled.continuity.localInWh,2);
  const blocked = await tick(10000);
  assert.equal(blocked.status,'scope');
  assert.equal(blocked.validMs,0);
  assert.equal(blocked.continuity,undefined);
  assert.equal(snapshots,5);
});

test('a suspended local poller returns without bridging the break or merging cloud energy', async () => {
  let clock = now;
  const monitor = new LocalMonitor(pin('system'), async () => ({
    fields: {systemBatteryW:{value:360, receivedAt:clock}}, groupKey:'system',
  }), pin, () => clock);
  await monitor.tick();
  clock += 20000;
  assert.equal(monitor.view({systemBatteryW:{value:0,receivedAt:clock}}).source, 'remote');
  assert.equal(monitor.current('systemBatteryW'), false);
  await monitor.tick();
  const after = monitor.view({});
  assert.equal(after.health.recoveries, 1);
  assert.equal(after.continuity.breaks, 1);
  assert.equal(after.continuity.unmatchedMs, 0);
  assert.equal(after.source,'local');
});

test('48 simulated hours keep separate Wh totals through dropouts and retries', async () => {
  const start = 100000;
  const outages = new Set([2160, 4320, 8640, 12960]);
  let clock = start, attempts = 0, chargedWh = 0, dischargedWh = 0;
  let i = 0;
  const reader = async () => {
    attempts++;
    if (outages.has(i)) throw Error('discovery');
    const watts = i % 12 < 6 ? 360 : -360;
    return { fields: { systemBatteryW: { value: watts, receivedAt: clock } }, groupKey: 'test' };
  };
  const monitor = new LocalMonitor(pin('test'), reader, pin, () => clock);
  const energy = () => ({
    chargedWh, dischargedWh, generation: 1, gaps: 0, skipped: 0, failures: 0,
    coveredMs: clock - start, lastAt: clock,
  });
  for (; i <= 17280; i++) {
    clock = start + i * 10000;
    // An independent reference keeps advancing, even on ticks skipped by the local reader.
    if (i > 0) {
      if (Math.floor((clock - start) / 60000) % 2 === 0) chargedWh++;
      else dischargedWh++;
    }
    await monitor.tick(energy);
    const inGap = outages.has(i) || outages.has(i - 1);
    assert.equal(monitor.current('systemBatteryW'), !inGap);
    if (inGap) {
      assert.equal(monitor.batteryPoint(), undefined);
      const cloud = { systemBatteryW: { value: 360, receivedAt: clock } };
      assert.equal(monitor.view(cloud).source, 'remote');
    }
  }
  const v = monitor.view({});
  assert.equal(attempts, 17277);
  assert.equal(v.health.attempts, attempts);
  assert.equal(v.health.recoveries, 4);
  assert.deepEqual([chargedWh, dischargedWh], [8640,8640]);
  // Each failure breaks three 10 s intervals (failure, backoff, new baseline).
  // These four outages all start in the charging half of a two-minute block.
  assert.equal(v.continuity.localInWh, 8628);
  assert.equal(v.continuity.localOutWh, 8640);
  assert.equal(v.continuity.homeyInWh, 8628);
  assert.equal(v.continuity.homeyOutWh, 8640);
  assert.equal(v.continuity.pairedMs, 172680000);
  assert.equal(v.continuity.homeyMs, 172680000);
  assert.equal(v.continuity.unmatchedMs, 0);
  assert.equal(v.continuity.breaks, 4);
  monitor.stop();
  assert.equal(monitor.batteryPoint(), undefined);
});

test('a settings read failure during a live poll releases the timer and aborts the in-flight read',async t=>{
  const rig=localRig(t),session=rig.make(rig.main);
  let pending,release;
  rig.handle=signal=>new Promise(resolve=>{pending=signal;release=resolve;});
  session.resume();await rig.step(0);
  const stale=[...rig.timers][0];
  const original=session.device.getSetting;
  session.device.getSetting=()=>{throw Error('settings unavailable');};
  try {
    assert.doesNotThrow(stale);
    assert.ok(pending.aborted);
    assert.equal(rig.timers.size,0);
  } finally {
    session.device.getSetting=original;
    release();
  }
  await rig.step();rig.handle=null;
  session.resume();await rig.step(0);
  stale();await rig.step(0);
  assert.equal(rig.calls.length,2);
  assert.equal(rig.timers.size,1);
  assert.equal(session.snapshot().status,'ready');
});

test('lost discovery recovers on a new endpoint without polling on UI reads',async t=>{
  const r=localRig(t);
  const s=r.make(r.main);s.resume();await r.step(0);
  const first=r.calls.length;
  for(let i=0;i<1000;i++){s.snapshot();s.current('systemBatteryW');}
  assert.equal(r.calls.length,first);
  delete r.services[r.main];delete r.services[r.member];
  for(let i=0;i<10;i++) await r.step();
  assert.equal(s.snapshot().validMs,0);
  r.advertise(r.main,24,502);r.advertise(r.member,25,502);
  await r.step(60000);
  assert.equal(r.calls.length,first+1);
  assert.equal(r.calls.at(-1).host,'192.168.20.24');
  assert.equal(s.snapshot().health.recoveries,1);
  s.stop();assert.equal(r.timers.size,0);
});

test('12 simultaneous systems isolate failures, share no readings and recover without overlapping polls',async()=>{
  let clock=1000000,reads=0,phase='healthy',finish;
  const wait=new Promise(resolve=>{finish=resolve;});
  const fleet=Array.from({length:12},(_,i)=>{
    const pin=localPin('a'+i,'a'+i,'revision','group'+i);
    return new LocalMonitor(pin,async()=>{
      reads++;
      if(phase==='slow')await wait;
      if(phase==='unavailable' && i%2===0)throw Error('offline');
      return {fields:{systemBatteryW:{value:i,receivedAt:clock}},groupKey:'group'+i};
    },key=>localPin('a'+i,'a'+i,'revision',key),()=>clock);
  });
  const tick=()=>Promise.all(fleet.map(m=>m.tick()));
  await tick();assert.equal(reads,12);
  phase='slow';clock+=10000;
  const active=tick();await tick();assert.equal(reads,24);finish();await active;
  phase='unavailable';clock+=10000;await tick();
  for(let i=0;i<12;i++){
    const view=fleet[i].view({}, {systemBatteryW:{receivedAt:clock,value:100+i}});
    assert.equal(view.readings.systemBatteryW.value,i%2?i:100+i);
    assert.equal(view.source,i%2?'local':'remote');
    for(let k=0;k<100;k++)fleet[i].view({});
  }
  assert.equal(reads,36);
  phase='healthy';clock+=10000;await tick();assert.equal(reads,42);
  clock+=10000;await tick();assert.equal(reads,54);
  for(let i=0;i<12;i++){
    const view=fleet[i].view({});
    assert.equal(view.readings.systemBatteryW.value,i);
    assert.equal(view.health.recoveries,i%2?0:1);
    fleet[i].stop();
  }
  clock+=60000;await tick();assert.equal(reads,54);
});

test('cache optimisation keeps the same first frame as the full widget fallback sequence',()=>{
  const report=(value,receivedAt)=>Object.fromEntries(['systemBatteryW','systemGridW','systemPvW','systemSoc','systemLoadW']
    .map(k=>[k,{value,receivedAt}]));
  const reports=[{},report(0,now),report(8,now-500),report(13,now-20500),report(25,now-30000),report(4,now+1)];
  for(const local of reports)for(const app of reports)for(const cloud of reports)for(const pv of reports){
    const fast=monitoringView(local,app,cloud,'ready',now,pv);
    const full=monitoringView(local,app,cloud,'ready',now,pv,true);
    assert.deepEqual(fast,{...full,later:[]});
  }
});

test('monitor follows a confirmed role change only within its pinned group, without replacing the pin',async t=>{
  const rig=localRig(t),options={},s=rig.make(rig.main,options);
  const persisted=JSON.stringify(options.saved);
  const original=rig.homey.drivers.getDriver;
  let reporter=rig.main, switches=0;
  s.onRouteChange=()=>{switches++;};
  const owners=[s.device];
  const solar={verifiedReporter:(a,b)=>a===rig.main&&b===rig.main?reporter:null};
  rig.homey.drivers.getDriver=id=>id==='stream_5000_solar'?{getDevices:()=>[solar]}
    :id==='stream_5000_system'?{getDevices:()=>owners}:original(id);
  rig.units.push({getData:()=>({sn:rig.member})});
  s.resume();await rig.step(0);
  assert.equal(s.snapshot().status,'ready');
  reporter=rig.member;
  owners.push({getData:()=>({sn:rig.main})});
  s.followReporter();assert.equal(rig.calls.length,1);
  assert.equal(switches,1);
  owners.pop();s.followReporter();await rig.step(0);
  assert.equal(switches,2);
  assert.deepEqual(rig.calls.slice(-3).map(x=>[x.sn,x.memberOnly]),[
    [rig.main,true],[rig.member,false],[rig.main,true],
  ]);
  assert.equal(s.snapshot().status,'ready');
  assert.equal(JSON.stringify(options.saved),persisted);
  assert.equal(rig.timers.size,1);
  await assert.rejects(s.previewSample(new AbortController().signal),/scope/);
  solar.blocksReporter=anchor=>anchor===rig.main;
  s.followReporter();
  assert.equal(rig.timers.size,0);
  solar.blocksReporter=()=>false;
  s.followReporter();
  await rig.step(0);
  assert.equal(s.snapshot().status,'ready');
  reporter=undefined;
  await rig.step();
  assert.equal(s.snapshot().validMs,0);
  assert.equal(rig.timers.size,0);
  assert.equal(JSON.stringify(options.saved),persisted);
});

test('optional health address is one shot, needs the exact pin and a matching member before and after',async t=>{
 const rig=localRig(t),options={},s=rig.make(rig.member,options);
 const local=require('../.homeybuild/lib/stream5000LocalComparison');
 const signal=new AbortController().signal;
 const address='192.168.20.90';
 const saved=JSON.stringify(options.saved);
 let calls=0;
 t.mock.method(local,'readLocalHealth',async(host,sn,active,connect,port,accepts)=>{
   calls++;assert.equal(host,address);assert.equal(sn,rig.main);assert.equal(port,undefined);
   assert.equal(accepts('another'),false);assert.equal(accepts('linked'),true);
   return {groupKey:'linked',summary:{grid:'onGrid',offline:0}};
 });
 await assert.rejects(s.healthSample(signal,address),/scope/);
 assert.equal(calls,0);s.resume();await rig.step(0);
 delete rig.services[rig.main];rig.calls.length=0;
 for(const invalid of ['192.168.1.0','192.168.1.255',null])await assert.rejects(s.healthSample(signal,invalid),/invalid/);
 assert.deepEqual(await s.healthSample(signal,address),{grid:'onGrid',offline:0});
 assert.equal(calls,1);assert.deepEqual(rig.calls.map(x=>x.sn),[rig.member,rig.member]);
 assert.equal(JSON.stringify(options.saved),saved);
 await assert.rejects(s.healthSample(signal,''),/discovery/);
 s.device.getSetting=()=>false;
 await assert.rejects(s.healthSample(signal,address),/scope/);
 assert.equal(calls,1);
});

test('settings firmware is from a prior health check only, stops at role, time or account boundary',async t=>{
 const rig=localRig(t),s=rig.make(rig.member);
 const local=require('../.homeybuild/lib/stream5000LocalComparison');
 let checks=0;
 t.mock.method(local,'readLocalHealth',async()=>{
   checks++;
   return {groupKey:'linked',summary:{firmware:'1.2.3.4'}};
 });
 s.resume();await rig.step(0);
 const time=Date.now();
 assert.equal(s.cachedFirmware(rig.main,time),undefined);
 await s.healthSample(new AbortController().signal,'');
 assert.equal(s.cachedFirmware(rig.main,time),'1.2.3.4');
 assert.equal(s.cachedFirmware(rig.member,time),undefined);
 assert.equal(s.cachedFirmware(rig.main,time-1),undefined);
 assert.equal(s.cachedFirmware(rig.main,time+300000),undefined);
 s.device.homey.settings.get=()=> 'changed';
 assert.equal(s.cachedFirmware(rig.main,time),undefined);
 s.stop();
 assert.equal(s.cachedFirmware(rig.main,time),undefined);
 assert.equal(checks,1);
});

test('monitor comparison uses the same idle band as Flow and support, including delayed fallback frames', () => {
  for (const [a,b,opposite] of [[5,-40,false],[-40,5,false],[-5,4,false],[-6,6,true],[0,-100,false]]) {
    const view=monitoringView(power(a), power(b,15000), power(b), 'ready',now,undefined,true);
    assert.equal(view.later[0].timing,'displayOnly');
    assert.equal(view.later[0].opposite,opposite);
    const primary=monitoringView(power(a),power(b),undefined, 'ready', now);
    assert.equal(primary.opposite,opposite);
    assert.equal(primary.differenceW,a-b);
  }
});

test('a linked read that reaches the group deadline is diagnosed separately and retries on the existing schedule',async t=>{
  const r=localRig(t),session=r.make(r.main);
  let expire;
  r.homey.setTimeout=(fn,ms)=>{assert.equal(ms,8000);expire=fn;return 1;};
  r.homey.clearTimeout=()=>{};
  r.handle=async signal=>{expire();assert.equal(signal.aborted,true);throw Error('unavailable');};
  session.resume();await r.step(0);
  assert.equal(session.healthSnapshot().timeoutFailures,1);
  assert.equal(session.healthSnapshot().readFailures,0);
  assert.equal(session.snapshot().readings.systemBatteryW,undefined);
  r.handle=null;
  await r.step();assert.equal(r.calls.length,1);
  await r.step();assert.equal(r.calls.length,2);
  assert.equal(session.snapshot().readings.systemBatteryW.value,0);
});

test('a delayed deadline callback cannot admit late Modbus data or start another member check', async t => {
  const r = localRig(t);
  r.homey.setTimeout = () => 1; // The event loop is busy when the network promise settles.
  r.homey.clearTimeout = () => {};
  const session = r.make(r.member);
  r.handle = async () => { if (r.calls.length === 2) await r.step(8000); };
  session.resume();
  await r.step(0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(r.calls.length, 2, 'deadline expired before the final member check');
  assert.equal(session.healthSnapshot().timeoutFailures, 1);
  assert.equal(session.current('systemBatteryW'), false);
  assert.equal(session.snapshot().readings.systemBatteryW, undefined);
  r.handle = null;
  await r.step(11999); assert.equal(r.calls.length, 2);
  await r.step(1); assert.equal(r.calls.length, 5);
  assert.equal(session.current('systemBatteryW'), true);
});

test('main-only Modbus values received at the group deadline cannot replace fresh fallback', async t => {
  const r = localRig(t);
  r.homey.setTimeout = () => 1;
  r.homey.clearTimeout = () => {};
  const session = r.make(r.main);
  r.handle = async () => r.step(8000);
  session.resume(); await r.step(0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.healthSnapshot().timeoutFailures, 1);
  assert.equal(session.current('systemBatteryW'), false);
});

test('group deadline covers both member checks and accepts a complete bracket just inside the limit', async t => {
  const r = localRig(t);
  const session = r.make(r.member);
  r.homey.setTimeout = () => 1;
  r.homey.clearTimeout = () => {};
  r.handle = async () => {
    if (r.calls.length === 3) await r.step(7999);
    if (r.calls.length === 6) await r.step(8000);
    if (r.calls.length === 7) await r.step(8000);
  };
  const step = async ms => { await r.step(ms); await new Promise(resolve => setImmediate(resolve)); };
  session.resume();
  await step(0);
  assert.equal(session.current('systemBatteryW'), true);
  await step(2001);
  assert.equal(r.calls.length, 6);
  assert.equal(session.current('systemBatteryW'), false);
  await step(12000);
  assert.equal(r.calls.length, 7, 'late opening member check cannot start the main read');
  assert.equal(session.healthSnapshot().timeoutFailures, 2);
  assert.equal(session.healthSnapshot().powerLosses, 1);
  assert.equal(session.healthSnapshot().powerReturns, 0);
});

// Simulate Homey's periodic tick arriving just before a strict retry deadline.
// Only a short outstanding delay may be armed, never an early network read.
function retryClock(t) {
  const r=localRig(t);
  const wakes=new Map();
  let next=0;
  r.homey.setTimeout=(fn,ms)=>{ wakes.set(++next,{fn,ms}); return next; };
  r.homey.clearTimeout=id=>wakes.delete(id);
  r.wakes=wakes;
  r.fire=async () => {
    assert.equal(wakes.size,1);
    const [id,{fn,ms}]=[...wakes][0];
    wakes.delete(id);
    assert.equal(ms,1);
    r.advance(ms);
    fn();
    await new Promise(resolve=>setImmediate(resolve));
  };
  return r;
}

test('a slightly early periodic tick waits the final millisecond of each strict retry without losing ten seconds', async t => {
  const r=retryClock(t);
  r.handle=async()=>{ if (r.calls.length<4) throw Error('timeout'); };
  const s=r.make(r.main);
  s.resume(); await r.step(0);
  for (const [i,delay] of [20000,40000,60000].entries()) {
    await r.step(delay-101);
    assert.equal(r.wakes.size,0);
    await r.step(100);
    assert.equal(r.calls.length,i+1,'retry must not start before its deadline');
    await r.fire();
    assert.equal(r.calls.length,i+2);
  }
  assert.equal(s.healthSnapshot().timeoutFailures,3);
  assert.equal(s.current('systemBatteryW'),true);
  assert.equal(r.wakes.size,0);
});

test('teardown cancels a delayed retry and even a retained callback cannot touch a replacement monitor',async t=>{
  const r=retryClock(t);
  const s=r.make(r.main);
  r.handle=async()=>{throw Error('timeout');};
  s.resume(); await r.step(0);
  await r.step(19999);
  assert.equal(r.wakes.size,1);
  const late=[...r.wakes.values()][0].fn;
  s.stop();
  assert.equal(r.wakes.size,0);
  r.advance(1);
  r.handle=null;
  s.resume();
  await r.step(0);
  const n=r.calls.length;
  assert.equal(n,2);
  r.advance(10000);
  late();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(r.calls.length,n);
});

test('return after a failed retry never revives an expired field, crossed pin or aborted request', async () => {
  let clock=now, scope=pin, attempts=0;
  const m=new LocalMonitor(pin('system'),async () => {
    attempts++;
    if (attempts===1) return result();
    throw Error('timeout');
  },key=>scope(key),()=>clock);
  await m.tick();
  clock+=10000;
  await m.tick();
  assert.equal(m.batteryReceipt(clock),undefined);
  scope=key=>localPin('other','other','account',key);
  clock+=19999;
  await m.tick();
  assert.equal(attempts,2);
  assert.equal(m.healthSnapshot(),undefined);
  assert.equal(m.batteryReceipt(clock),undefined);
});

test('a short retry rechecks its pin and never schedules another timer if the callback arrives early', async t=>{
  const r=retryClock(t), options={};
  const session=r.make(r.main,options);
  r.handle=async()=>{throw Error('timeout');};
  session.resume();await r.step(0);
  await r.step(19999);
  const [{fn}]=[...r.wakes.values()];
  r.wakes.clear();
  fn();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(r.wakes.size,0);
  assert.equal(r.calls.length,1);
  await r.step(0);
  options.saved=null;
  await r.fire();
  assert.equal(r.calls.length,1);
  assert.equal(r.wakes.size,0);
  assert.equal(r.timers.size,0);
});

test('all fallbacks in a replacement route must postdate that route, including delayed widget frames', async t => {
  const rig = localRig(t);
  const s = rig.make(rig.main);
  const report = {systemSoc:at(81),systemLoadW:at(1100,1),systemGridW:at(170,1),systemBatteryW:at(320)};
  s.device.getComparisonReadings = () => report;
  s.resume(); await rig.step(0);
  const view = s.snapshot(true,0,now);
  assert.equal(view.readings.systemBatteryW.source,'local');
  assert.deepEqual(Object.keys(view.readings),['systemBatteryW']);
  assert.deepEqual(view.later,[]);
  assert.equal(report.systemLoadW.value,1100);
  rig.advance(1);
  report.systemSoc={value:0,receivedAt:now+1};
  assert.equal(s.snapshot(true,0,now).readings.systemSoc.value,0);
});

test('an overdue rejected group read counts as a timeout even before the timer callback', async t => {
  const r=localRig(t), s=r.make(r.member);
  r.handle=async()=>{if(r.calls.length===2){r.advance(8000);throw Error('unavailable');}};
  s.resume(); await r.step(0);
  const health=s.healthSnapshot();
  assert.equal(health.timeoutFailures,1);
  assert.equal(health.readFailures,0);
  assert.equal(health.timeoutMain,1);
  assert.equal(s.current('systemBatteryW'),false);
});

for (const [leg,key] of [[1,'timeoutOpening'],[2,'timeoutMain'],[3,'timeoutClosing']]) {
  test('linked timeout at '+key+' discards all local readings, does not bridge energy and recovers once',async t=>{
    const r=localRig(t),session=r.make(r.member);
    session.device.getComparisonReadings=()=>({systemBatteryW:{value:-61,receivedAt:now+10000}});
    const settle=()=>new Promise(resolve=>setImmediate(resolve));
    session.resume(); await settle();
    assert.equal(session.current('systemBatteryW'),true);
    r.handle=async()=>{if(r.calls.length===3+leg)throw Error('timeout');};
    await r.step();
    assert.equal(r.calls.length,3+leg);
    assert.equal(session.healthSnapshot()[key],1);
    assert.equal(session.healthSnapshot().timeoutFailures,1);
    assert.equal(session.healthSnapshot().powerLosses,1);
    assert.equal(session.batteryPoint(),undefined);
    const lost=session.snapshot(true);
    assert.equal(lost.readings.systemBatteryW.source,'app');
    assert.equal(lost.readings.systemBatteryW.value,-61);
    assert.equal(lost.differenceW,null);
    assert.equal(lost.continuity.missingSamples,1);
    assert.equal(lost.continuity.pairedMs,0);
    await r.step();
    assert.equal(r.calls.length,3+leg,'no early read while waiting');
    await r.step();
    assert.equal(session.healthSnapshot().powerReturns,1);
    assert.equal(session.snapshot().readings.systemBatteryW.source,'local');
    assert.equal(session.snapshot().readings.systemBatteryW.value,0);
    assert.equal(session.snapshot().continuity.pairedMs,0);
    assert.equal(r.calls.length,6+leg);
  });
}

test('late identity and scope errors remain terminal, never become timeout retries', async t=>{
  const r=localRig(t);
  for(const reason of ['identity','scope']){
    const s=r.make(r.main);
    r.handle=async()=>{r.advance(8001); throw Error(reason);};
    s.resume(); await r.step(0);
    assert.equal(s.snapshot().status,reason);
    assert.equal(s.healthSnapshot(),undefined);
    const attempts=r.calls.length;
    await r.step(60000);
    assert.equal(r.calls.length,attempts);
    assert.equal(r.timers.size,0);
  }
});

test('an earlier read error remains distinct from an expired group deadline',async t=>{
  const r=localRig(t),s=r.make(r.main);
  r.handle=async()=>{r.advance(7999); throw Error('unavailable');};
  s.resume();await r.step(0);
  assert.equal(s.healthSnapshot().timeoutFailures,0);
  assert.equal(s.healthSnapshot().readFailures,1);
});

test('the delayed display cannot reintroduce cloud PV, SOC or grid received before the new main',async t=>{
  const r=localRig(t),s=r.make(r.main);
  const fields={systemSoc:at(44),systemPvW:at(860),systemGridW:at(-240),systemLoadW:at(0)};
  r.homey.app={latestStream5000Report:()=>({main:r.main,fields})};
  s.resume();await r.step(0);
  const view=s.snapshot(true,0,now);
  assert.deepEqual(Object.keys(view.readings),['systemBatteryW']);
  assert.equal(view.later.length,0);
  r.advance(2);
  fields.systemSoc={receivedAt:now+1,value:0};
  const fresh=s.snapshot(true,0,now);
  assert.equal(fresh.readings.systemSoc.value,0);
  assert.equal(fresh.readings.systemSoc.source,'cloud');
  assert.equal(fresh.later.length,1);
  assert.deepEqual(Object.keys(fresh.later[0].readings),['systemSoc']);
});

for (const [leg, stage] of [[1,'opening'],[2,'main'],[3,'closing']]) {
  test('budget and cached fallback at '+stage+' timeout use the original group deadline', async t=>{
    const r=localRig(t),s=r.make(r.member);
    r.handle=async()=>r.advance(r.calls.length===leg?8000-(leg-1)*1500:1500);
    s.device.getComparisonReadings=()=>({systemBatteryW:{value:0,receivedAt:now+7999}});
    s.resume();await r.step(0);
    function assertTimedOut() {
      assert.equal(r.calls.length,leg);
      assert.equal(s.batteryPoint(),undefined);
      assert.equal(s.healthSnapshot().timeoutFailures,1);
      assert.equal(s.timingSnapshot().failure.stage,stage);
    }
    assertTimedOut();
    s.recordFallback(0);
    const {failure}=s.timingSnapshot();
    assert.equal(failure.fallback,'app');
    const evidence = s.recoverySnapshot();
    assert.equal(evidence[stage].maximum, failure.spentMs);
    assert.equal(evidence.timeouts[stage], 1);
    assert.equal(evidence.timeouts.sharedDeadline, 1);
    assert.equal(evidence.timeouts.budgetUsedBeforeMain, Number(leg === 2));
    assert.equal(evidence.powerFallback.app, 1);
    assert.equal(evidence.socFallback.none, 1);
    assert.equal(failure.leftMs,8000-(leg-1)*1500);
    assert.equal(failure.spentMs,failure.leftMs);
    assert.equal(s.timingSnapshot()[stage].attempts,1);
    await r.step(11999);assertTimedOut();
    r.handle=undefined;
    await r.step(10000);
    assert.equal(s.current('systemBatteryW'),true);
    assert.deepEqual(s.timingSnapshot().failure,failure);
    assert.equal(s.timingSnapshot()[stage].attempts,2);
    s.stop();
    assert.equal(s.timingSnapshot(),undefined);
  });
}

test('timing lookup respects route freshness, fresh zero and display fallback without a second device read',async t=>{
  const r=localRig(t),s=r.make(r.main);
  const app={systemBatteryW:at(9)},cloud={systemBatteryW:at(0)};
  s.device.getComparisonReadings=()=>app;
  r.homey.app={latestStream5000Report:()=>({main:r.main,fields:cloud})};
  r.handle=async()=>{throw Error('timeout');};
  s.resume(); await r.step(0);
  s.recordFallback(now);
  assert.equal(s.timingSnapshot().failure.fallback,'none');
  cloud.systemBatteryW.receivedAt=now+20000;
  await r.step(20000);s.recordFallback(now);
  assert.equal(s.timingSnapshot().failure.fallback,'cloud');
  assert.equal(s.snapshot(false,now,now).readings.systemBatteryW.value,0);
  await r.step(40000);s.recordFallback(now);
  assert.equal(s.timingSnapshot().failure.fallback,'none');
  assert.equal(r.calls.length,3);
});
