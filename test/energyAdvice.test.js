'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const manifest = require('../app.json');
const { Edge, EnergyWatch, evaluate, registerEnergyCards, rules, conditions } = require('../.homeybuild/lib/energyFlows');
const { DayEnergy, dayKey, spareSolar, withCapacity, meetsDemand, profitable, solarSupply } = require('../.homeybuild/lib/energyAdvice');
const { SolarGeneration } = require('../.homeybuild/lib/stream5000Solar');
const { replay } = require('../scripts/target-power-replay.cjs');
const { summaryData, streamData } = require('../widgets/stream_common');
const T = 100000;
const s = (value, at = T, epoch = 7, until = at + 10000) => ({ value, at, epoch, until });
const battery = (soc, at, reserve = 20) => withCapacity({
  charge: s(soc, at), reserve: s(reserve), floor: s(10), ceiling: s(90),
}, 10, at);
const solar = (value, at, epoch, companion) => ({ solar: { ...s(value, at, epoch), companion } });
const settle = () => new Promise(resolve => setImmediate(resolve));

test('all advice cards register once with matching Homey IDs, localisations and inputs', () => {
  const listeners = new Map();
  const card = id => ({ registerRunListener(fn) { assert(!listeners.has(id)); listeners.set(id, fn); } });
  registerEnergyCards({ flow: { getConditionCard: card, getDeviceTriggerCard: card } });
  assert.equal(listeners.size, 20);
  for (const id of [...Object.values(rules).flat(), ...conditions]) {
    const kind = conditions.includes(id) ? 'conditions' : 'triggers';
    const x = manifest.flow[kind].find(c => c.id === id);
    assert(x && listeners.has(id), id);
    for (const lang of ['en', 'nl', 'de']) {
      assert(x.title[lang]);
      const inputs = x.args.filter(a => a.type !== 'device').map(a => a.name);
      assert.deepEqual([...(x.titleFormatted?.[lang] ?? '').matchAll(/\[\[(\w+)\]\]/g)].map(m => m[1]).sort(), inputs.sort());
    }
    if (kind === 'triggers') assert.equal(x.tokens[0].name, 'reading');
    assert(!manifest.flow.actions.some(x => x.id === id));
  }
});
test('direct CT1 absence cannot supply a numerical comparison, even with a relay', () => {
  const a = { flow: 'import', channel: 'ct1', direction: 'below', level: 5 };
  for (const direct of [undefined, s(0, T + 1), s(0, T - 10000), s(NaN), s(null)]) {
    const v = { direct, source: 'linked' };
    assert.equal(evaluate('meter_direct_current', {}, v, T), false);
    assert.throws(() => evaluate('meter_circuit_power', a, v, T));
  }
  assert(evaluate('meter_circuit_power', a, { direct: s(0) }, T));
  assert(evaluate('meter_circuit_power', { ...a, flow: 'export', direction: 'above', channel: 'ct2' }, { ct2: s(-20) }, T));
  assert.throws(() => evaluate('meter_circuit_power', { ...a, channel: 'ct2' }, { direct: s(0) }, T));
});
test('CT2 high requires fresh continuous signed power on the same circuit', () => {
  const edge = new Edge();
  const next = (x, dt, epoch = 7) => edge.observe('meter_ct2_high', { flow: 'export', level: 100, seconds: 2 }, { ct2: s(x, T + dt, epoch) }, T + dt);
  assert.equal(next(500, 0), undefined);
  assert.equal(next(-500, 1000), undefined);
  assert.equal(next(-500, 3000, 8), undefined);
  assert.equal(next(-500, 4999, 8), undefined);
  assert.equal(next(-501, 5000, 8), -501 * -1);
  assert.equal(next(-502, 7000, 8), undefined);
});
test('health reports require a previous healthy sample and one full observed outage', () => {
  for (const change of ['lost', 'recovered']) {
    const e = new Edge();
    const step = (dt, direct) => e.observe('meter_reading_health', { seconds: 2, change }, { direct }, T + dt);
    assert.equal(step(0), undefined);
    assert.equal(step(4000, s(0)), undefined);
    assert.equal(step(5000), undefined);
    assert.equal(step(6999), undefined);
    assert.equal(step(7000), change === 'lost' ? 'lost' : undefined);
    assert.equal(step(9000), undefined);
    assert.equal(step(10000, s(30, T + 10000)), change === 'recovered' ? 'recovered' : undefined);
    assert.equal(step(10001, s(30, T + 10001)), undefined);
  }
});
test('direct to linked and back are changes, initial reads and gaps are baselines', () => {
  const edge = new Edge();
  const step = source => edge.observe('meter_source_changed', {}, { source }, T);
  assert.deepEqual(['direct','linked','linked','direct',undefined,'direct'].map(step),
    [undefined,'linked',undefined,'direct',undefined,undefined]);
});
test('Solar duration requires a new receipt after the hold, genuine zero, no silence, no reconnect', () => {
  const edge = new Edge();
  const step = (dt, view) => edge.observe('solar_generation_held', { seconds: 2, level: 0, direction: 'below' }, view, T + dt);
  assert.equal(step(0, solar(0, T)), undefined);
  assert.equal(step(2100, solar(0, T)), undefined);
  assert.equal(step(2200, {}), undefined);
  assert.equal(step(3000, solar(0, T + 3000)), undefined);
  assert.equal(step(5500, solar(0, T + 5500, 7, 1)), undefined);
  assert.equal(step(7500, solar(0, T + 7500, 7, 1)), 0);
  assert.equal(step(9600, solar(0, T + 9600, 7, 1)), undefined);
  assert.equal(step(11000, solar(100, T + 11000)), undefined);
  assert.equal(step(12000, solar(0, T + 12000)), undefined);
  assert.equal(step(35000, solar(0, T + 35000)), undefined);
});
test('Solar continuity changes across invalidation and transport epochs', () => {
  const g = new SolarGeneration(20);
  const send = (dt, connectionEpoch) => g.observe('A', 100, { receivedAt: T + dt, receivedMonoMs: T + dt, connectionEpoch, isCurrent: () => true }, T + dt);
  send(0, 1); const a = g.automationSession();
  send(100, 1); assert.equal(g.automationSession(), a);
  send(200, 2); const b = g.automationSession(); assert.notEqual(b, a);
  g.invalidate(); send(300, 2); assert.notEqual(g.automationSession(), b);
});
test('Solar surplus respects actual export, charging and skew and never borrows a discharge', () => {
  const run = (w, grid, load = s(300)) => spareSolar(s(1000), load, s(grid), s(w), T)?.value;
  assert.equal(run(200, -1000), 500);
  assert.equal(run(0, -20), 20);
  assert.equal(run(-10, -200), 0);
  assert.equal(run(0, 10), 0);
  assert.equal(run(0, -600, s(200, T - 5001)), undefined);
  assert.equal(run(0, -600, s(200, T + 1)), undefined);
  const device = main => ({ energyReporter: () => main, surplusReading: () => s(100) });
  const ask = (...devices) => solarSupply({ drivers: { getDriver: () => ({ getDevices: () => devices }) } }, 'stream', 'a', s(500), T);
  assert.equal(ask(device('b')), undefined);
  assert.equal(ask(device('a'), device('a')), undefined);
  assert.equal(ask(device('a'), device('b')).value, 100);
});
test('daily increase excludes old totals, missed intervals, previous days and switches', () => {
  const d = new DayEnergy();
  const step = (val, dt, day = '1', scope = 1) => d.observe(s(val, T + dt, scope), day, T + dt).value;
  assert.equal(step(70, 0), 0);
  assert.equal(step(70.25, 5000), .25);
  assert.equal(step(70.25, 5000), .25);
  assert.equal(step(72, 18000), .25);
  assert.equal(step(72.1, 19000), .35);
  assert.equal(step(72.2, 20000, '2'), 0);
  assert.equal(step(1, 21000, '2'), 0);
  assert.equal(step(50, 22000, '2', 2), 0);
  const date = dayKey('Europe/London');
  assert.notEqual(date(Date.parse('2026-07-01T22:59:59Z')), date(Date.parse('2026-07-01T23:00:00Z')));
});
test('estimates cap at the lower and upper limits and use strict roles and units', () => {
  const view = battery(60, T);
  assert.equal(view.usable.value, 4); assert.equal(view.space.value, 3);
  assert.equal(battery(12, T).usable.value, 0);
  assert.equal(battery(100, T).space.value, 0);
  assert.equal(battery(60, T, 99).space, undefined);
  assert.equal(battery(60, T + 10000).usable, undefined);
  assert.equal(withCapacity({charge:s(30),reserve:s(20),floor:s(10),ceiling:s(100,T,9)},10,T).usable, undefined);
  assert(meetsDemand(1, 900, 60, 90)); assert(!meetsDemand(1, 901, 60, 90));
  assert.throws(() => meetsDemand(1, '900', 30, 90));
  assert.throws(() => evaluate('battery_covers_demand', { watts: 1, minutes: 1, efficiency: 50 }, {}, T));
});
test('SOC crossings are independent of slower configuration. Changing limits cannot invent a crossing', () => {
  const limit = new Edge(), energy = new Edge();
  const step = (soc, dt, reserve) => {
    const view = battery(soc, T + dt, reserve);
    return [limit.observe('battery_limit_reached', {limit:'reserve'}, view, T + dt),
      energy.observe('battery_energy_crossed',{metric:'usable',direction:'below',level:1},view,T + dt)];
  };
  assert.deepEqual(step(40, 0, 20), [undefined, undefined]);
  assert.deepEqual(step(30, 100, 20), [undefined, undefined]);
  assert.deepEqual(step(29, 200, 20), [undefined, .9]);
  assert.deepEqual(step(20, 300, 20), [20, undefined]);
  assert.deepEqual(step(40, 400, 20), [undefined, undefined]);
  assert.deepEqual(step(40, 500, 50), [undefined, undefined]);
});
test('mode and temperature require fresh changes, never repeat or cross a replacement reporter', () => {
  const mode = new Edge(), temp = new Edge();
  const step = (dt, epoch, index, degrees) => [
    mode.observe('battery_reported_mode_changed', {}, {mode:s(index,T+dt,epoch)}, T+dt),
    temp.observe('battery_temperature_high', {level:30}, {temperature:s(degrees,T+dt,epoch)}, T+dt)];
  assert.deepEqual(step(0,1,1,30),[undefined,undefined]);
  assert.deepEqual(step(100,1,2,31),['Custom',31]);
  assert.deepEqual(step(200,1,2,31),[undefined,undefined]);
  assert.deepEqual(step(300,2,0,25),[undefined,undefined]);
});
test('tariff comparisons allow negative prices and reject absent tags, equality and stale rates', () => {
  assert(profitable(-10, -5, 90, 1)); assert(!profitable(9, 11, 90, 1));
  assert(profitable(9, 11.01, 90, 1));
  for (const bad of [null,'0',undefined,Infinity]) assert.throws(() => profitable(bad, 1, 100, 1));
  const step = new Edge();
  const next = (dt, value) => step.observe('tariff_window_entered', {level:0,direction:'below'}, {price:s(value,T+dt)}, T+dt);
  assert.equal(next(0,1),undefined); assert.equal(next(100,-2),-2); assert.equal(next(15000,-1),undefined);
});
test('duplicate rules share an event, changes or stale dispatch revoke it and stop cancels timers', async t => {
  let tick, cleared = 0, calls = 0, state;
  let now = T, v = solar(100, T);
  t.mock.method(Date,'now',()=>now);
  const card = new EventEmitter(), args = {level:80,direction:'above',seconds:1};
  card.getArgumentValues = async () => [args, args, {...args,seconds:NaN}];
  card.trigger = async (_device, tokens, st) => { calls++; state = st; assert.equal(tokens.reading,100); await settle(); };
  const dev = {homey:{flow:{getDeviceTriggerCard: id=>id==='solar_generation_held'?card:null},
    setInterval: fn=>{tick=fn;return 1;},clearInterval:()=>{cleared++;}}};
  const watcher = new EnergyWatch(dev,()=>v);
  watcher.start('solar'); await settle(); tick(); now+=1200; v=solar(100,now); tick();
  assert.equal(calls,1); assert(watcher.accepts('solar_generation_held',args,state));
  assert(!watcher.accepts('solar_generation_held',{...args,level:70},state));
  assert.deepEqual(Object.keys(state).sort(),['rule','serial']);
  v={}; assert(!watcher.accepts('solar_generation_held',args,state));
  v=solar(100,now); card.emit('update'); assert(!watcher.accepts('solar_generation_held',args,state));
  watcher.stop(); await settle();
  assert.equal(card.listenerCount('update'),0); assert.equal(cleared,1);
});
test('new widgets require explicit selection, honour expiry and reveal no route identity', t => {
  t.mock.method(Date,'now',()=>T);
  const d = {getName:()=> 'A',getId:()=> 'chosen',getSetting:()=>false,
    energyWatch:{view:()=>({...battery(60,T),power:s(-300,T, 'private')})}};
  const h = {drivers:{getDriver:id=>({getDevices:()=>id==='stream'?[d]:[]})}};
  assert(!summaryData(h).ok);
  assert(!summaryData(h,{deviceId:'unknown'}).ok);
  const w=summaryData(h,{deviceId:'chosen'});
  assert.equal(w.usable,4);assert.equal(w.powerAge,0);assert(!JSON.stringify(w).includes('private'));
  assert(Number.isInteger(w.toFloor));
  d.energyWatch.view=()=>({power:s(0,T-10000)});
  assert.equal(summaryData(h,{deviceId:'chosen'}).watts,null);
  let calls=0;
  d.getAvailable=()=>false; d.getSetting=id=>['local_monitoring_enabled','local_widget_cloud_only'].includes(id);
  d.getLocalMonitoring=()=>{calls++;return null;};
  assert.equal(streamData(h,{deviceId:'chosen'},{liveMonitor:true}).ok,false);
  assert.equal(calls,0);
});
for (const model of ['ES21','ES22']) {
  test(model+' offline model requires verified ownership, live evidence and independent restoration', () => {
    const sample={time:T,heartbeat:T,verifiedMain:true,model,session:'a',owner:'x',gridConnected:true,
      supervised:true,signedConventionVerified:true,otherWriter:false,fault:false,permission:'simulated-control',
      chargeW:400,dischargeW:300,soc:50,reserve:20,ceiling:90};
    const intent={at:T,until:T+45000,session:'a',owner:'x',mode:'charge',watts:150,stopAt:70};
    const step=(data={},action={},before,dt=0)=>replay(before,{...sample,...data},{...intent,...action},T+dt);
    const first=step(); assert.equal(first.state,'awaiting-evidence');
    const next=step({time:T+1,echo:150,observedDirection:'charge'},{},first,1);assert.equal(next.state,'observed');
    assert.equal(step({time:T+2},{mode:'stop'},next,2).reason,'verify-native-restoration');
    for (const data of [{verifiedMain:false},{soc:90},{soc:70},{fault:true},{permission:'view-only'},
      {session:'b'},{heartbeat:T-60000},{time:T+1},{chargeW:149},{otherWriter:true},{gridConnected:false}]) assert.equal(step(data).state,'review');
    for (const action of [{mode:'hold'},{mode:'auto'},{watts:0},{watts:-10},{until:T},{until:T+61000}]) assert.equal(step({},action).state,'review');
    assert.equal(step({time:T+1,echo:-1},{},first,1).state,'review');
    assert.equal(step({time:T+15000},{},first,15000).state,'review');
    assert.equal(step({},{mode:'discharge',watts:-100,stopAt:null}).state,'awaiting-evidence');
    assert.equal(step({soc:20},{mode:'discharge',watts:-100,stopAt:null}).state,'review');
  });
}
