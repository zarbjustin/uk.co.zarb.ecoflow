'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { scalar, varint } = require('./helpers/dualCtSynthetic');
const { DualCtGridEnergySession } = require('../.homeybuild/lib/dualCtGridEnergySession');
const { DualCtGridEnergyDeviceAdapter } = require('../.homeybuild/lib/dualCtGridEnergyDeviceAdapter');
const { DualCtEnergyAuthority } = require('../.homeybuild/lib/dualCtEnergyAdoption');
const { dualCtGridBinding } = require('../.homeybuild/lib/dualCtGridEnergySource');
const scope = { account: 'synthetic', device: 'SYNTHETIC01', grid: 'property', session: 'one' };
const identity = { productType: 421, firmware: 'synthetic.1' };
const contract = { id: 'synthetic_contract', ...identity, channel: 'ct1', bank: 'A', unit: 'W', importSign: 'positive',
  timing: 'verified_live_receipt_estimate', encoding: 'explicit_zero', liveFreshnessValidated: true };
const msg = (f, b) => Buffer.concat([varint(f * 8 + 2), varint(b.length), b]);
const int = (f, n) => Buffer.concat([varint(f * 8), varint(n)]);
const payload = watts => msg(1, Buffer.concat([msg(1, Buffer.concat([[962, watts], [963, 0], [772, 0], [515, watts],
  [991, 900000], [992, 900000], [993, 900000]].map(([f, n]) => scalar(f, n)))), int(6, 0), int(8, 254), int(9, 21)]));
const topic = `/app/device/property/${scope.device}`;
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function harness(defaultGate = false, freshnessMs, readLinked, baseContract = contract) {
  const selectedContract = freshnessMs ? { ...baseContract, freshnessMs } : baseContract;
  let now = 1000; let consent = true; let enabled = true; let saved = null; let storeWrites = 0;
  const events = []; const caps = new Map(); let available = false;
  const session = new DualCtGridEnergySession({ scope, identity, readIdentity: () => identity,
    storage: { read: async () => saved, write: async x => { storeWrites++; saved = { ...x }; } },
    authority: new DualCtEnergyAuthority(), now: () => now, resolveContract: () => selectedContract,
    review: () => ({ explicitConsent: consent, target: 'new_energy_device', accounting: 'power', binding: dualCtGridBinding(scope, selectedContract),
      grid: scope.grid, inventoryComplete: true, contributors: [], externalOverlapReviewed: true, contractQualified: true }) });
  const port = { setCapabilityValue: async (id, value) => { events.push(['cap', id, value]); caps.set(id, value); },
    setCapabilityOptions: async (...args) => { events.push(['options', ...args]); },
    setEnergy: async config => { events.push(['energy', config]); },
    setUnavailable: async status => { available = false; events.push(['unavailable', status]); },
    setAvailable: async () => { available = true; events.push(['available']); } };
  if (readLinked) {
    port.hasCapability = id => id === 'dual_ct_linked_grid_power';
    port.getCapabilityValue = id => caps.get(id) ?? null;
  }
  const adapter = defaultGate ? new DualCtGridEnergyDeviceAdapter(session, port, () => false) : new DualCtGridEnergyDeviceAdapter(session, port, () => enabled, undefined, readLinked);
  return { adapter, session, port, events, caps, available: () => available, now: x => { now = x; }, revoke: () => { consent = false; },
    disable: () => { enabled = false; }, saved: () => saved, storeWrites: () => storeWrites,
    async sample(at, watts) { now = at; await adapter.observe(payload(watts), topic, at); } };
}

test('follow-on core expiry independently clears watts while unavailable and counter SDK writes are held', async () => {
  const h = harness(false, 5000); await h.adapter.start(); await h.sample(1000, 3600);
  const entered = deferred(); const release = deferred(); const unavailableEntered = deferred(); const unavailableRelease = deferred();
  const cap = h.port.setCapabilityValue; const unavailable = h.port.setUnavailable;
  let block = true; let statusCalls = 0; let nullCalls = 0;
  h.port.setCapabilityValue = async (id, value) => {
    if (block && id === 'meter_power.imported') { block = false; entered.resolve(); await release.promise; }
    if (id === 'measure_power' && value === null) nullCalls++;
    return cap(id, value);
  };
  const pending = h.sample(2000, 3600); await entered.promise;
  h.port.setUnavailable = async reason => {
    statusCalls++; unavailableEntered.resolve(); await unavailableRelease.promise; return unavailable(reason);
  };
  h.now(6000);
  const ticks = Array.from({ length: 100 }, () => h.adapter.refresh()); await unavailableEntered.promise;
  try {
    await new Promise(setImmediate);
    assert.equal(h.caps.get('measure_power'), null);
    assert.equal(statusCalls, 1); assert.equal(nullCalls, 1);
    assert(ticks.every(tick => tick === ticks[0]));
    assert.throws(() => h.adapter.currentPower());
    assert.equal(h.saved().importedWh, 1);
    unavailableRelease.resolve(); release.resolve(); await Promise.all([pending, ...ticks]);
    assert.equal(h.caps.get('measure_power'), 3600);
    assert.equal(h.available(), true);
    assert.equal(h.saved().importedWh, 1);
  } finally { unavailableRelease.resolve(); release.resolve(); await Promise.all([pending, ...ticks]); await h.adapter.close(); }
});

test('follow-on core stop dispatches invalidation before its counter SDK close barrier', async () => {
  const h = harness(false, 5000); await h.adapter.start(); await h.sample(1000, 3600);
  const entered = deferred(); const release = deferred(); const cap = h.port.setCapabilityValue; let block = true;
  h.port.setCapabilityValue = async (id, value) => {
    if (block && id === 'meter_power.imported') { block = false; entered.resolve(); await release.promise; }
    return cap(id, value);
  };
  const pending = h.sample(2000, 3600); await entered.promise;
  const closed = h.adapter.close();
  try {
    await new Promise(setImmediate);
    assert.equal(h.caps.get('measure_power'), null);
    assert.equal(h.available(), false);
    assert.throws(() => h.adapter.currentPower());
    assert.equal(h.saved().importedWh, 1);
  } finally { release.resolve(); await Promise.all([pending, closed]); }
});

test('follow-on core stop clears watts before checkpoint IO settles without releasing the writer', async () => {
  const h = harness(false, 5000); await h.adapter.start(); await h.sample(1000, 3600);
  const entered = deferred(); const release = deferred();
  const storage = h.session.options.storage; const write = storage.write;
  storage.write = async state => { entered.resolve(); await release.promise; return write(state); };
  const pending = h.sample(2000, 3600); await entered.promise;
  const closed = h.adapter.close();
  const owns = () => h.session.options.authority.owns(scope.grid, h.session.binding, h.session.owner);
  try {
    await new Promise(setImmediate);
    assert.equal(h.caps.get('measure_power'), null);
    assert.equal(owns(), true, 'UI invalidation cannot release a writer with checkpoint IO outstanding');
    assert.throws(() => h.adapter.currentPower());
  } finally { release.resolve(); await Promise.all([pending, closed]); }
  assert.equal(owns(), false);
  assert.equal(h.saved().importedWh, 1);
});

test('qualification withdrawal still clears watts despite a rejected unavailable write and held counter projection', async () => {
  const h = harness(false, 5000); await h.adapter.start(); await h.sample(1000, 3600);
  const entered = deferred(); const release = deferred(); const cap = h.port.setCapabilityValue; let block = true;
  h.port.setCapabilityValue = async (id, value) => {
    if (block && id === 'meter_power.imported') { block = false; entered.resolve(); await release.promise; }
    return cap(id, value);
  };
  const pending = h.sample(2000, 3600); await entered.promise;
  const status = h.port.setUnavailable;
  h.port.setUnavailable = async () => { throw Error('synthetic unavailable failure'); };
  h.revoke(); const refresh = h.adapter.refresh();
  try {
    await new Promise(setImmediate);
    assert.equal(h.caps.get('measure_power'), null);
    assert.throws(() => h.adapter.currentPower());
    assert.equal(h.saved().importedWh, 1);
  } finally {
    h.port.setUnavailable = status; release.resolve(); await Promise.all([pending, refresh]); await h.adapter.close();
  }
});

test('qualified snapshot shares current power authority and preserves the published receipt/deadline during pending SDK IO', async () => {
  const h = harness(false, 5000); await h.adapter.start();
  assert.equal(h.adapter.currentPowerObservation(1000), null);
  await h.sample(1000, 0);
  const first = h.adapter.currentPowerObservation(1000);
  assert.deepEqual(first, { powerW: 0, receivedAt: 1000, validUntil: 6000, generation: first.generation });
  assert.equal(Object.isFrozen(first), true);
  const entered = deferred(); const release = deferred(); const cap = h.port.setCapabilityValue; let block = true;
  h.port.setCapabilityValue = async (id, value) => {
    if (block && id === 'meter_power.imported') { block = false; entered.resolve(); await release.promise; }
    return cap(id, value);
  };
  const pending = h.sample(2000, 0); await entered.promise;
  try {
    h.now(5999); assert.equal(h.adapter.currentPower(), 0);
    assert.deepEqual(h.adapter.currentPowerObservation(5999), first, 'new same-watt receipt cannot renew an old published deadline');
    h.now(6000); assert.throws(() => h.adapter.currentPower());
    assert.equal(h.adapter.currentPowerObservation(6000), null);
    release.resolve(); await pending;
    assert.deepEqual(h.adapter.currentPowerObservation(6000),
      { powerW: 0, receivedAt: 2000, validUntil: 7000, generation: first.generation });
  } finally { release.resolve(); await pending; await h.adapter.close(); }
  assert.equal(h.adapter.currentPowerObservation(6000), null);
});

test('qualified snapshot rejects withdrawn source and uses signed power without granting counter authority', async () => {
  const h = harness(false, 5000); await h.adapter.start(); await h.sample(1000, -20);
  assert.equal(h.adapter.currentPowerObservation(1000).powerW, -20);
  h.revoke(); assert.equal(h.adapter.currentPowerObservation(1000), null);
  assert.throws(() => h.adapter.currentPower());
  await h.adapter.close();
});

test('qualified snapshot epochs cannot match a replacement adapter even at identical power and receipt time', async () => {
  const first = harness(false, 5000); await first.adapter.start(); await first.sample(1000, 20);
  const before = first.adapter.currentPowerObservation(1000); await first.adapter.close();
  const second = harness(false, 5000); await second.adapter.start(); await second.sample(1000, 20);
  const after = second.adapter.currentPowerObservation(1000);
  assert.equal(after.powerW, before.powerW); assert.equal(after.receivedAt, before.receivedAt);
  assert.notEqual(after.generation, before.generation);
  await second.adapter.close();
});

test('production runtime gate blocks before any Homey or storage write, even with an injected qualified session', async () => {
  const h = harness(true); await h.adapter.start(); await h.sample(1000, 3600); await h.adapter.refresh(); await h.adapter.close();
  assert.equal(h.storeWrites(), 0); assert.deepEqual(h.events, []);
});

test('real session persists CT1-only energy before projection, expires watts and retains cumulative totals', async () => {
  const h = harness(); await h.adapter.start();
  assert.equal(h.caps.get('measure_power'), null); assert(!h.events.some(x => x[0] === 'available'));
  await h.sample(1000, 3600); await h.sample(61000, 3600);
  assert.equal(h.caps.get('measure_power'), 3600);
  assert.equal(h.caps.get('meter_power.imported'), h.saved().importedWh / 1000);
  assert.equal(h.caps.get('meter_power.imported'), 0.06);
  assert.equal(h.caps.get('meter_power.exported'), 0);
  h.now(151000); await h.adapter.refresh();
  assert.equal(h.caps.get('measure_power'), null); assert.equal(h.caps.get('meter_power.imported'), 0.06);
  await h.sample(152000, -3600); // Gap reanchors, never integrates unseen time.
  assert.equal(h.caps.get('meter_power.imported'), 0.06);
  await h.sample(212000, -3600); assert.equal(h.caps.get('meter_power.exported'), 0.06);
  await h.adapter.close(); assert.equal(h.caps.get('measure_power'), null);
});

test('consent revoked during a slow SDK write prevents remaining projection and clears watts', async () => {
  const h = harness(); await h.adapter.start(); await h.sample(1000, 3600);
  const entered = deferred(); const released = deferred(); const original = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'meter_power.imported') { entered.resolve(); await released.promise; }
    return original(id, value);
  };
  const pending = h.sample(61000, 3600); await entered.promise;
  const index = h.events.length; h.revoke(); released.resolve(); await pending;
  assert.equal(h.caps.get('measure_power'), null);
  assert(!h.events.slice(index).some(x => x[0] === 'available'));
  assert.equal(h.adapter.diagnostics().active, false); assert.equal(h.saved().importedWh, 60);
  await h.adapter.close();
});

test('failed SDK projection preserves saved totals and never makes the device available', async () => {
  const h = harness(); await h.adapter.start(); await h.sample(1000, 3600);
  const index = h.events.length; const original = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => { if (id === 'meter_power.exported') throw new Error('synthetic IO'); return original(id, value); };
  await h.sample(61000, 3600);
  assert.equal(h.saved().importedWh, 60); assert.equal(h.caps.get('measure_power'), null);
  assert.equal(h.adapter.diagnostics().status, 'projection_failed');
  assert(!h.events.slice(index).some(x => x[0] === 'available')); await h.adapter.close();
});

test('close while SDK write is pending serializes a final clear and rejects later callbacks', async () => {
  const h = harness(); await h.adapter.start(); await h.sample(1000, 100);
  const entered = deferred(); const released = deferred(); const original = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => { if (id === 'meter_power.imported') { entered.resolve(); await released.promise; } return original(id, value); };
  const pending = h.sample(2000, 200); await entered.promise;
  const close = h.adapter.close(); released.resolve(); await Promise.all([pending, close]);
  assert.equal(h.caps.get('measure_power'), null);
  const writes = h.events.length; await h.sample(3000, 999); assert.equal(h.events.length, writes);
});

test('runtime gate withdrawal during configuration clears power and stops all further configuration', async () => {
  const h = harness(); h.port.setCapabilityOptions = async () => { h.disable(); };
  await h.adapter.start(); assert.equal(h.adapter.diagnostics().status, 'runtime_blocked');
  assert.equal(h.caps.get('measure_power'), null); assert(!h.events.some(x => x[0] === 'energy'));
  await h.adapter.close();
});

test('consent revoked during configuration cannot apply an Energy declaration', async () => {
  const h = harness(); h.port.setCapabilityOptions = async () => { h.revoke(); };
  await h.adapter.start(); assert.equal(h.adapter.diagnostics().active, false);
  assert.equal(h.caps.get('measure_power'), null); assert(!h.events.some(x => x[0] === 'energy'));
  await h.adapter.close();
});

test('failed power clear remains pending and retries without resuming accounting or resetting totals', async () => {
  const h = harness(); await h.adapter.start(); await h.sample(1000, 3600);
  let failClear = true; const original = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'meter_power.exported') throw new Error('synthetic projection failure');
    if (id === 'measure_power' && value === null && failClear) { failClear = false; throw new Error('synthetic clear failure'); }
    return original(id, value);
  };
  await h.sample(61000, 3600);
  assert.equal(h.caps.get('measure_power'), 3600); assert.equal(h.adapter.diagnostics().active, false);
  const saved = h.saved(); await h.adapter.refresh();
  assert.equal(h.caps.get('measure_power'), null); assert.deepEqual(h.saved(), saved);
  await h.adapter.close();
});

test('consent revoked during setAvailable is rechecked and immediately clears the projected power', async () => {
  const h = harness(); await h.adapter.start(); h.port.setAvailable = async () => { h.revoke(); };
  await h.sample(1000, 3600); assert.equal(h.adapter.diagnostics().active, false);
  assert.equal(h.caps.get('measure_power'), null); await h.adapter.close();
});

test('expiry ticks coalesce and superseded projection immediately catches up to the complete newer checkpoint', async () => {
  const h = harness(); await h.adapter.start(); await h.sample(1000, 3600);
  const entered = deferred(); const released = deferred(); const original = h.port.setCapabilityValue;
  let block = true;
  h.port.setCapabilityValue = async (id, value) => {
    if (block && id === 'meter_power.imported') { block = false; entered.resolve(); await released.promise; }
    return original(id, value);
  };
  const index = h.events.length;
  const pending = h.sample(2000, 3600); await entered.promise;
  const ticks = Array.from({ length: 100 }, () => h.adapter.refresh());
  assert(ticks.every(p => p === ticks[0]));
  h.now(3000); await h.session.observe(payload(7200), topic, 3000);
  released.resolve(); await Promise.all([pending, ...ticks]);
  assert.equal(h.caps.get('measure_power'), 7200); assert.equal(h.adapter.diagnostics().status, 'recent');
  assert.equal(h.available(), true);
  assert(!h.events.slice(index).some(e => e[0] === 'unavailable' || (e[0] === 'cap' && e[1] === 'measure_power' && e[2] === null)));
  assert.equal(h.saved().importedWh, 2.5, 'checkpoint retains sub-Wh precision');
  assert.equal(h.caps.get('meter_power.imported'), 0.003, 'native projection uses three decimal kWh'); await h.adapter.close();
});

test('unrelated CT2/voltage packets preserve CT1 intervals without renewing power freshness; partial CT1 still breaks the anchor', async () => {
  const packet = rows => msg(1, Buffer.concat([msg(1, Buffer.concat(rows.map(([f, n]) => scalar(f, n)))), int(6, 0), int(8, 254), int(9, 21)]));
  for (const watts of [3600, -3600]) {
    const h = harness(); await h.adapter.start(); await h.sample(1000, watts);
    h.now(2000); await h.adapter.observe(packet([[991, 90000], [992, 90000], [993, 90000], [956, 230]]), topic, 2000);
    await h.sample(3000, watts);
    const cap = watts > 0 ? 'meter_power.imported' : 'meter_power.exported';
    assert.ok(Math.abs(h.caps.get(cap) - 0.002) < 1e-12, 'unrelated traffic must not discard the two-second CT1 interval');
    h.now(4000); await h.adapter.observe(packet([[962, watts]]), topic, 4000);
    await h.sample(5000, watts); assert.ok(Math.abs(h.caps.get(cap) - 0.002) < 1e-12, 'partial CT1 must not mix cached phases');
    h.now(95000); await h.adapter.observe(packet([[956, 230], [991, 1000]]), topic, 95000);
    assert.equal(h.caps.get('measure_power'), null, 'unrelated packets cannot keep old power fresh');
    await h.adapter.close();
  }
});

test('healthy routine ticks and power changes never toggle unavailable or erase fresh power',async()=>{
  const h=harness(false,5000);await h.adapter.start();await h.sample(1000,3600);
  const index=h.events.length;const counterEvents=[];
  for(const [at,w] of [[2000,3600],[3000,7200],[4000,-3600],[5000,-3600]]){
    await h.sample(at,w);await h.adapter.refresh();assert.equal(h.available(),true);counterEvents.push(h.saved());
  }
  assert(!h.events.slice(index).some(e=>e[0]==='unavailable'||(e[0]==='cap'&&e[1]==='measure_power'&&e[2]===null)));
  for(let i=1;i<counterEvents.length;i++){
    assert.ok(counterEvents[i].importedWh>=counterEvents[i-1].importedWh);assert.ok(counterEvents[i].exportedWh>=counterEvents[i-1].exportedWh);
  }
  await h.adapter.close();
});
test('exact five-second expiry still makes power unavailable, retains precise totals and recovers without downtime fill',async()=>{
  const h=harness(false,5000);await h.adapter.start();await h.sample(1000,3600);await h.sample(2000,3600);
  const saved=structuredClone(h.saved());h.now(6999);await h.adapter.refresh();assert.equal(h.available(),true);
  const index=h.events.length;h.now(7000);await h.adapter.refresh();
  assert.equal(h.available(),false);assert.equal(h.caps.get('measure_power'),null);assert.deepEqual(h.saved(),saved);
  assert(h.events.slice(index).some(e=>e[0]==='unavailable'&&e[1]==='Waiting for fresh CT1 power'));
  await h.sample(8000,3600);assert.equal(h.available(),true);assert.deepEqual(h.saved(),saved,'first new receipt anchors only');
  await h.sample(9000,3600);assert.ok(h.saved().importedWh>saved.importedWh);await h.adapter.close();
});
test('expiry is not queued behind a stalled counter SDK write; measurement commits remain precise and retry ticks coalesce',async()=>{
  const h=harness(false,5000);await h.adapter.start();await h.sample(1000,3600);
  const entered=deferred(),release=deferred(),original=h.port.setCapabilityValue;let block=true;
  h.port.setCapabilityValue=async(id,v)=>{if(block&&id==='meter_power.imported'){block=false;entered.resolve();await release.promise;}return original(id,v);};
  const pending=h.sample(2000,3600);await entered.promise;assert.equal(h.saved().importedWh,1);
  h.now(8000);const ticks=Array.from({length:100},()=>h.adapter.refresh());assert(ticks.every(p=>p===ticks[0]));
  await new Promise(setImmediate);assert.equal(h.available(),false);assert.equal(h.caps.get('measure_power'),null);
  assert.equal(h.saved().importedWh,1,'clearing display power must not rewrite a checkpoint');
  release.resolve();await Promise.all([pending,...ticks]);assert.equal(h.available(),false);assert.equal(h.caps.get('measure_power'),null);
  await h.sample(9000,3600);assert.equal(h.available(),true);assert.equal(h.saved().importedWh,1);await h.adapter.close();
});
test('late power-write and setAvailable completions cannot resurrect a stale projection',async()=>{
  for(const operation of ['power','available']){
    const h=harness(false,5000);await h.adapter.start();await h.sample(1000,3600);
    const entered=deferred(),release=deferred();let block=true;
    const cap=h.port.setCapabilityValue,available=h.port.setAvailable;
    if(operation==='power')h.port.setCapabilityValue=async(id,v)=>{if(block&&id==='measure_power'&&v!==null){block=false;entered.resolve();await release.promise;}return cap(id,v);};
    else h.port.setAvailable=async()=>{if(block){block=false;entered.resolve();await release.promise;}return available();};
    const pending=h.sample(2000,3600);await entered.promise;h.now(8000);const tick=h.adapter.refresh();
    await new Promise(setImmediate);assert.equal(h.available(),false,operation);assert.equal(h.caps.get('measure_power'),null,operation);
    release.resolve();await Promise.all([pending,tick]);assert.equal(h.available(),false,operation);assert.equal(h.caps.get('measure_power'),null,operation);
    assert.equal(h.saved().importedWh,1);await h.adapter.close();
  }
});
test('continuous supersession has bounded catch-up and keeps the last fresh projection until a normal tick catches up',async()=>{
  const h=harness();await h.adapter.start();await h.sample(1000,3600);const original=h.port.setCapabilityValue;
  let at=2000,count=0,change=true;
  h.port.setCapabilityValue=async(id,v)=>{await original(id,v);if(change&&id==='meter_power.imported'){count++;h.now(++at);await h.session.observe(payload(7200),topic,at);}};
  const index=h.events.length;await h.sample(at,3600);assert.equal(count,3,'only three projection attempts per refresh');
  assert.equal(h.adapter.diagnostics().status,'projection_superseded');assert.equal(h.available(),true);
  assert(!h.events.slice(index).some(e=>e[0]==='unavailable'||(e[0]==='cap'&&e[1]==='measure_power'&&e[2]===null)));
  change=false;await h.adapter.refresh();assert.equal(h.caps.get('measure_power'),7200);assert.equal(h.adapter.diagnostics().status,'recent');
  assert.equal(h.caps.get('meter_power.imported'),Math.round(h.saved().importedWh)/1000);await h.adapter.close();
});

test('fresh incoming packets cannot extend the deadline of old power stuck behind SDK IO',async()=>{
  const h=harness(false,5000);await h.adapter.start();await h.sample(1000,3600);
  const entered=deferred(),release=deferred(),original=h.port.setCapabilityValue;let block=true;
  h.port.setCapabilityValue=async(id,v)=>{if(block&&id==='meter_power.imported'){block=false;entered.resolve();await release.promise;}return original(id,v);};
  const pending=h.sample(2000,3600);await entered.promise;
  h.now(5000);await h.session.observe(payload(7200),topic,5000);assert.equal(h.session.view().candidateCapabilities.measure_power,7200);
  const saved=structuredClone(h.saved());h.now(6000);const tick=h.adapter.refresh();await new Promise(setImmediate);
  assert.equal(h.session.view().candidateCapabilities.measure_power,7200,'latest source remains fresh');
  assert.equal(h.available(),false,'the old displayed power still expires at its own five-second deadline');
  assert.equal(h.caps.get('measure_power'),null);assert.deepEqual(h.saved(),saved);
  release.resolve();await Promise.all([pending,tick]);assert.equal(h.available(),true);assert.equal(h.caps.get('measure_power'),7200);
  assert.deepEqual(h.saved(),saved);await h.adapter.close();
});

test('a clear landing immediately after a slow power write is republished before availability',async()=>{
  const h=harness(false,5000);await h.adapter.start();await h.sample(1000,3600);
  const original=h.port.setCapabilityValue;let jump=true;
  h.port.setCapabilityValue=async(id,v)=>{await original(id,v);if(jump&&id==='measure_power'&&v!==null){jump=false;h.now(6000);}};
  await h.sample(2000,3600);
  assert.equal(h.available(),true);assert.equal(h.caps.get('measure_power'),3600,'available must never be restored with a cleared power');
  assert.equal(h.saved().importedWh,1);h.now(7000);await h.adapter.refresh();
  assert.equal(h.available(),false);assert.equal(h.caps.get('measure_power'),null);await h.adapter.close();
});
test('a failed urgent power clear is retried during stalled SDK IO without touching counters',async()=>{
  const h=harness(false,5000);await h.adapter.start();await h.sample(1000,3600);
  const entered=deferred(),release=deferred(),original=h.port.setCapabilityValue;let block=true,fail=true;
  h.port.setCapabilityValue=async(id,v)=>{
    if(block&&id==='meter_power.imported'){block=false;entered.resolve();await release.promise;}
    if(id==='measure_power'&&v===null&&fail){fail=false;throw Error('synthetic clear failure');}
    return original(id,v);
  };
  const pending=h.sample(2000,3600);await entered.promise;const saved=structuredClone(h.saved());h.now(8000);
  const first=h.adapter.refresh();await new Promise(setImmediate);assert.equal(h.available(),false);
  const retry=h.adapter.refresh();await new Promise(setImmediate);assert.equal(h.caps.get('measure_power'),null);assert.deepEqual(h.saved(),saved);
  release.resolve();await Promise.all([pending,first,retry]);assert.equal(h.available(),false);assert.deepEqual(h.saved(),saved);await h.adapter.close();
});

test('direct loss, linked export and zero, stale expiry and direct return preserve counters and direct-only Flow inputs', async t => {
  const id = 'dual_ct_linked_grid_power';
  let sample = null;
  const h = harness(false, 5000, now => sample && now < sample.until ? sample : null);
  t.after(() => h.adapter.close());
  await h.adapter.start();
  await h.sample(1000, 3600); await h.sample(2000, 3600);
  const checkpoint = { ...h.saved() }; const writes = h.storeWrites();
  sample = { host: 'ES21HOUSE0001', watts: -400, receivedAt: 6999, until: 11999 };
  h.now(6999); await h.adapter.refresh(); assert.equal(h.adapter.currentPower(), 3600);
  assert.equal(h.adapter.publishedSource(6999), 'direct');
  h.now(7000); await h.adapter.refresh();
  assert.equal(h.adapter.publishedSource(7000), 'linked');
  assert.equal(h.adapter.publishedSource(11999), null);
  assert.equal(h.available(), true); assert.equal(h.caps.get(id), -400); assert.equal(h.caps.get('measure_power'), null);
  assert.throws(() => h.adapter.currentPower()); assert.equal(h.adapter.currentPowerObservation(7000), null);
  h.now(11999); await h.adapter.refresh(); assert.equal(h.available(), false); assert.equal(h.caps.get(id), null);
  sample = { host: 'ES21HOUSE0001', watts: 0, receivedAt: 12000, until: 17000 };
  h.now(12000); await h.adapter.refresh();
  assert.equal(h.adapter.publishedSource(12000), 'linked'); assert.equal(h.caps.get(id), 0); assert.equal(h.available(), true);
  assert.deepEqual(h.saved(), checkpoint); assert.equal(h.storeWrites(), writes);
  await h.sample(13000, 0);
  assert.equal(h.caps.get(id), null); assert.equal(h.adapter.currentPower(), 0);
  assert.equal(h.saved().importedWh, checkpoint.importedWh); assert.equal(h.saved().exportedWh, checkpoint.exportedWh);
  await h.sample(14000, 3600); await h.sample(15000, 3600); assert(h.saved().importedWh > checkpoint.importedWh);
});

test('a delayed linked watt write is cleared if its binding is withdrawn in flight', async t => {
  const id = 'dual_ct_linked_grid_power';
  let sample = { host: 'ES21HOUSE0001', watts: 641, receivedAt: 1000, until: 6000 };
  const h = harness(false, 5000, () => sample);
  const entered = deferred(); const release = deferred();
  const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (key, value) => {
    if (key === id && value === 641) { entered.resolve(); await release.promise; }
    return write(key, value);
  };
  t.after(() => h.adapter.close());
  const start = h.adapter.start();
  try {
    await entered.promise; sample = null;
  } finally { release.resolve(); await start; }
  await h.adapter.refresh();
  assert.equal(h.available(), false); assert.equal(h.caps.get(id), null);
  assert.equal(h.caps.get('measure_power'), null); assert.equal(h.adapter.currentPowerObservation(1000), null);
});


test('failed optional display write has its own status and can recover on the next fresh observation', async t => {
  const id = 'dual_ct_linked_grid_power';
  const h = harness(false, 5000, now => ({ host: 'ES21HOUSE0001', watts: 125, receivedAt: now, until: now + 5000 }));
  const write = h.port.setCapabilityValue;
  let failing = true;
  h.port.setCapabilityValue = async (key, value) => {
    if (key === id && value !== null && failing) throw Error('synthetic display error');
    return write(key, value);
  };
  t.after(() => h.adapter.close());
  await h.adapter.start();
  assert.equal(h.adapter.diagnostics().status, 'linked_display_write_failed');
  assert.equal(h.available(), false);
  const saved = structuredClone(h.saved());
  failing = false;
  await h.adapter.refresh();
  assert.equal(h.caps.get(id), 125);
  assert.equal(h.caps.get('measure_power'), null);
  assert.deepEqual(h.saved(), saved);
});


test('a delayed standard watt write loses authority when the same ES21 stops identifying the meter', async t => {
  let sample = { host: 'ES21HOUSE0001', watts: 300, receivedAt: 1000, until: 6000, phaseOne: { meter: scope.device, power: 300 } };
  const h = harness(false, 5000, () => sample, { ...contract, singlePhaseOnly: true });
  const entered = deferred(); const release = deferred();
  const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'measure_power' && value === 300) { entered.resolve(); await release.promise; }
    return write(id, value);
  };
  t.after(() => h.adapter.close());
  const start = h.adapter.start();
  try {
    await entered.promise;
    sample = { ...sample, phaseOne: undefined };
  } finally { release.resolve(); await start; }
  await h.adapter.refresh();
  assert.equal(h.caps.get('measure_power'), null);
  assert.equal(h.caps.get('dual_ct_linked_grid_power'), 300);
  assert.equal(h.adapter.currentPowerObservation(1000), null);
});

test('the standard tile requires the paired meter and a single-phase positive-import contract', async t => {
  for (const [meter, profile] of [
    ['OTHER_METER', { ...contract, singlePhaseOnly: true }],
    [scope.device, contract],
    [scope.device, { ...contract, singlePhaseOnly: true, importSign: 'negative' }],
  ]) {
    const sample = { host: 'ES21HOUSE0001', watts: 300, receivedAt: 1000, until: 6000, phaseOne: { meter, power: 300 } };
    const h = harness(false, 5000, () => sample, profile);
    t.after(() => h.adapter.close());
    await h.adapter.start();
    assert.equal(h.caps.get('measure_power'), null);
  }
});

test('a direct recovery during a delayed relay availability write is published before the coalesced refresh resolves', async t => {
  let sample = null;
  const h = harness(false, 5000, () => sample, { ...contract, singlePhaseOnly: true });
  t.after(() => h.adapter.close());
  await h.adapter.start();
  await h.sample(1000, 200);
  const entered = deferred(); const release = deferred();
  const available = h.port.setAvailable;
  h.port.setAvailable = async () => { entered.resolve(); await release.promise; return available(); };
  h.now(6000);
  sample = { host: 'ES21HOUSE0001', watts: -100, receivedAt: 5900, until: 10900, phaseOne: { meter: scope.device, power: -100 } };
  const relay = h.adapter.refresh();
  await entered.promise;
  const direct = h.sample(6100, 300);
  try { await new Promise(setImmediate); } finally { release.resolve(); }
  await Promise.all([direct, relay]);
  assert.equal(h.caps.get('measure_power'), 300);
  assert.equal(h.available(), true);
  assert.equal(h.adapter.currentPower(), 300);
  assert.equal(h.saved().importedWh, 0);
});

test('phase detail rejects net-only, superseded and expired relay projections, including a same-value replacement', async t => {
  let sample = { host: 'ES21HOUSE0001', watts: 300, receivedAt: 1000, until: 6000 };
  const h = harness(false, 5000, () => sample, { ...contract, singlePhaseOnly: true });
  t.after(() => h.adapter.close());
  await h.adapter.start();
  const read = () => h.adapter.currentLinkedPhaseOne(scope.device);
  sample = { ...sample, phaseOne: { meter: scope.device, power: 300 } };
  assert.equal(read(), null);
  await h.adapter.refresh();
  assert.equal(read().power, 300);
  h.now(2000);
  sample = { ...sample, receivedAt: 2000, until: 7000, phaseOne: { ...sample.phaseOne, current: 1 } };
  assert.equal(read(), null);
  await h.adapter.refresh();
  assert.equal(read().current, 1);
  h.now(7000);
  assert.equal(read(), null);
});

function handoverHarness(t) {
  const relay = { host: 'ES21HOUSE0001', watts: -200, receivedAt: 6500, until: 11500,
    phaseOne: { meter: scope.device, power: -200 } };
  const h = harness(false, 5000, now => now >= relay.receivedAt && now < relay.until ? relay : null,
    { ...contract, singlePhaseOnly: true });
  t.after(() => h.adapter.close());
  return { h, relay };
}

test('fresh same-meter handovers retire outgoing watts without a spurious device outage in either direction', async t => {
  const { h } = handoverHarness(t);
  await h.adapter.start();
  await h.sample(1000, 3600); await h.sample(2000, 3600);
  const saved = structuredClone(h.saved());
  h.events.length = 0;
  h.now(7000); await h.adapter.refresh();
  assert.equal(h.caps.get('measure_power'), -200);
  assert.equal(h.available(), true);
  assert.throws(() => h.adapter.currentPower());
  assert.equal(h.adapter.currentPowerObservation(7000), null);
  assert.equal(h.adapter.hasPublishedNetOnly(7000), false);
  await h.sample(7100, 0);
  assert.equal(h.caps.get('measure_power'), 0);
  assert.equal(h.caps.get('dual_ct_linked_grid_power'), null);
  assert.equal(h.adapter.currentPower(), 0);
  assert.equal(h.events.filter(([event]) => event === 'unavailable').length, 0);
  assert.deepEqual(h.saved(), saved, 'no area integrated through a handover');
});

test('losing the replacement during a held handover immediately withdraws availability and cannot revive old watts', async t => {
  const { h } = handoverHarness(t);
  await h.adapter.start(); await h.sample(2000, 120);
  const entered = deferred(); const release = deferred(); const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (key, value) => {
    if (key === 'dual_ct_linked_grid_power' && value === -200) { entered.resolve(); await release.promise; }
    return write(key, value);
  };
  h.now(7000);
  const pending = h.adapter.refresh();
  try {
    await entered.promise;
    assert.equal(h.caps.get('measure_power'), null);
    assert.equal(h.available(), true);
    assert.throws(() => h.adapter.currentPower());
    h.now(11500); h.adapter.refresh(); await new Promise(setImmediate);
    assert.equal(h.available(), false);
  } finally { release.resolve(); await pending; }
  assert.equal(h.caps.get('measure_power'), null);
  assert.equal(h.caps.get('dual_ct_linked_grid_power'), null);
  assert.equal(h.available(), false);
});

test('a net-only replacement never bypasses withdrawal of the direct meter or acquires Energy authority', async t => {
  const { h, relay } = handoverHarness(t);
  delete relay.phaseOne;
  await h.adapter.start(); await h.sample(2000, 0); h.events.length = 0;
  h.now(7000); await h.adapter.refresh();
  assert(h.events.some(([event]) => event === 'unavailable'));
  assert.equal(h.caps.get('measure_power'), null);
  assert.equal(h.caps.get('dual_ct_linked_grid_power'), -200);
  assert.equal(h.adapter.hasPublishedNetOnly(7000), true);
  assert.equal(h.adapter.hasPublishedNetOnly(relay.until), false);
  assert.throws(() => h.adapter.currentPower());
});

test('overlapping handover ticks coalesce without falsely retiring a verified replacement', async t => {
  const { h } = handoverHarness(t);
  await h.adapter.start(); await h.sample(2000, 100); h.events.length = 0;
  h.now(7000);
  const ticks = Array.from({ length: 80 }, () => h.adapter.refresh());
  await Promise.all(ticks);
  assert(ticks.every(p => p === ticks[0]));
  assert.equal(h.caps.get('measure_power'), -200);
  assert.equal(h.events.filter(([event]) => event === 'unavailable').length, 0);
});

test('the first labelled receipt after an uncovered interval still reports loss and preserves the checkpoint', async t => {
  const { h, relay } = handoverHarness(t);
  await h.adapter.start(); await h.sample(1000, 200); await h.sample(2000, 200);
  const saved = structuredClone(h.saved());
  h.events.length = 0;
  relay.receivedAt = 7001;
  h.now(7100); await h.adapter.refresh();
  assert(h.events.some(([event]) => event === 'unavailable'));
  assert.equal(h.caps.get('measure_power'), -200);
  assert.deepEqual(h.saved(), saved);
});

test('a stalled swap is bounded to one tick even with a fresh fallback', async t => {
  const { h } = handoverHarness(t);
  await h.adapter.start(); await h.sample(2000, 100);
  // A matching counter no longer needs a write. Exercise the stalled recovery write.
  h.caps.delete('meter_power.imported');
  const entered = deferred(); const release = deferred(); const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'meter_power.imported') { entered.resolve(); await release.promise; }
    return write(id, value);
  };
  h.now(7000);
  const pending = h.adapter.refresh();
  try {
    await entered.promise;
    h.now(7999); h.adapter.refresh(); assert.equal(h.available(), true);
    h.now(8000); h.adapter.refresh(); await new Promise(setImmediate);
    assert.equal(h.available(), false); assert.equal(h.caps.get('measure_power'), null);
  } finally { release.resolve(); await pending; }
  assert.equal(h.caps.get('measure_power'), -200);
  assert.equal(h.available(), true);
  assert.throws(() => h.adapter.currentPower());
});

test('failure to clear the outgoing standard watts escalates the handover and retries safely', async t => {
  const { h } = handoverHarness(t);
  await h.adapter.start(); await h.sample(2000, 100);
  const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'measure_power' && value === null) throw new Error('synthetic failure');
    return write(id, value);
  };
  h.now(7000); await h.adapter.refresh();
  assert.equal(h.available(), false);
  assert.throws(() => h.adapter.currentPower());
  h.port.setCapabilityValue = write;
  await h.adapter.refresh();
  assert.equal(h.available(), true);
  assert.equal(h.caps.get('measure_power'), -200);
  assert.equal(h.adapter.currentPowerObservation(7000), null);
});

test('published phase power is scoped to a fresh positive-import single-phase meter', async t => {
  for (const profile of [contract, { ...contract, singlePhaseOnly: true, importSign: 'negative' },
    { ...contract, singlePhaseOnly: true }]) {
    const h = harness(false, 5000, undefined, profile);
    t.after(() => h.adapter.close());
    await h.adapter.start(); await h.sample(2000, 0);
    const read = (meter, now) => h.adapter.publishedSinglePhaseWatts(meter, now);
    assert.equal(read(scope.device, 6999), profile.singlePhaseOnly && profile.importSign === 'positive' ? 0 : undefined);
    assert.equal(read('OFFICE', 6999), undefined);
    assert.equal(read(scope.device, 7000), undefined);
  }
});

test('single phase splits CT1 at zero across midnight and never bills a relay-only interval or disconnected CT2', async t => {
  let linked;
  const h = harness(false,5000,now => linked && now < linked.until ? linked : null);
  t.after(() => h.adapter.close());
  await h.adapter.start();
  const midnight = 86400000;
  await h.sample(midnight-2000,3600);
  await h.sample(midnight-1000,3600);
  await h.sample(midnight+1000,-3600);
  await h.sample(midnight+2000,-3600);
  // Two 1s rectangles and two 1s triangles.
  assert.equal(h.saved().importedWh,1.5);
  assert.equal(h.saved().exportedWh,1.5);
  const saved = structuredClone(h.saved());
  linked = { host:'ES21HOUSE0001', watts:7200, receivedAt:midnight+7000, until:midnight+11999 };
  h.now(midnight+7000);
  await h.adapter.refresh();
  assert.equal(h.caps.get('dual_ct_linked_grid_power'),7200);
  assert.deepEqual(h.saved(),saved);
  await h.sample(midnight+12000,-3600);
  await h.sample(midnight+13000,-3600);
  assert.equal(h.saved().importedWh,1.5);
  assert.equal(h.saved().exportedWh,2.5);
  assert.equal(h.caps.get('meter_power.imported'),0.002);
  assert.equal(h.caps.get('meter_power.exported'),0.003);
  assert.deepEqual([...h.caps.keys()].filter(k=>k.includes('ct2') && h.caps.get(k)!=null),[]);
});

test('a counter restored after admission must not be rolled back when Energy configuration completes', async t => {
  for (const id of ['meter_power.imported', 'meter_power.exported']) {
    const h = harness();
    t.after(() => h.adapter.close());
    h.port.getCapabilityValue = key => h.caps.get(key) ?? null;
    const setEnergy = h.port.setEnergy;
    h.port.setEnergy = async config => { await setEnergy(config); h.caps.set(id, 2); };
    await h.adapter.start();
    assert.equal(h.caps.get(id), 2);
    assert.equal(h.events.some(([op,key]) => op === 'cap' && key.startsWith('meter_power.')), false);
    assert.equal(h.adapter.diagnostics().active, false);
    assert.equal(h.available(), false);
    assert.equal(h.saved().importedWh, 0);
    assert.equal(h.saved().exportedWh, 0);
  }
});

test('a late export floor between ordered counter writes is protected even when import was missing', async t => {
  const h = harness();
  t.after(() => h.adapter.close());
  h.port.getCapabilityValue = key => h.caps.get(key) ?? null;
  const write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id,v) => {
    await write(id,v);
    if (id === 'meter_power.imported') h.caps.set('meter_power.exported', 2);
  };
  await h.adapter.start();
  assert.equal(h.caps.get('meter_power.exported'), 2);
  assert.equal(h.adapter.diagnostics().active, false);
  assert.equal(h.available(), false);
});

test('Dual CT restores only missing cumulative keys, including known zero, and never rewrites a matching pair', async t => {
  const h = harness();
  t.after(() => h.adapter.close());
  h.port.getCapabilityValue = key => h.caps.get(key) ?? null;
  await h.adapter.start();
  await h.sample(1000,3600);
  await h.sample(2000,3600);
  h.events.length = 0;
  h.caps.delete('meter_power.exported');
  await h.adapter.refresh();
  await h.adapter.refresh();
  assert.deepEqual(h.events.filter(([op,key]) => op === 'cap' && key.startsWith('meter_power.')),
    [['cap','meter_power.exported',0]]);
  assert.equal(h.caps.get('meter_power.imported'),0.001);
  assert.equal(h.available(),true);
});

test('Dual CT does not replace an invalid late counter or grant it authority', async t => {
  for (const value of [-1, NaN, Infinity, '2']) {
    const h = harness();
    t.after(() => h.adapter.close());
    h.caps.set('meter_power.exported',value);
    h.port.getCapabilityValue = key => h.caps.get(key);
    await h.adapter.start();
    assert.equal(h.adapter.diagnostics().status,'projection_failed');
    assert.equal(h.caps.get('meter_power.exported'),value);
    assert.equal(h.caps.has('meter_power.imported'),false);
    assert.equal(h.saved().exportedWh,0);
  }
});

test('a delayed linked clear cannot resurrect an expired direct value', async t => {
  const { h } = handoverHarness(t);
  await h.adapter.start();
  // A residual linked detail exists before the first direct projection.
  h.caps.set('dual_ct_linked_grid_power', -123);
  const entered = deferred(), release = deferred(), write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, v) => {
    if (id === 'dual_ct_linked_grid_power' && v === null) {
      entered.resolve();
      await release.promise;
    }
    return write(id,v);
  };
  const update = h.sample(1000, 300);
  await entered.promise;
  h.now(6000);
  release.resolve();
  await update;
  assert.equal(h.events.some(e => e[1] === 'measure_power' && e[2] === 300), false);
  assert.equal(h.available(), false);
  assert.equal(h.caps.get('measure_power'), null);
  assert.throws(() => h.adapter.currentPower());
});

test('failed withdrawal of linked watts stays unavailable until both tiles are safe, without replaying Energy', async t => {
  const { h } = handoverHarness(t);
  await h.adapter.start();
  await h.sample(1000, 3600);await h.sample(2000, 3600);
  h.now(7000); await h.adapter.refresh();
  const before = structuredClone(h.saved());
  const write=h.port.setCapabilityValue;
  h.port.setCapabilityValue=async (id,v) => {
    if (id==='dual_ct_linked_grid_power' && v===null) throw Error('synthetic SDK clear failure');
    return write(id,v);
  };
  await h.sample(8000, 450);
  assert.equal(h.available(),false);
  assert.throws(()=>h.adapter.currentPower());
  assert.equal(h.caps.get('measure_power'),null);
  h.port.setCapabilityValue=write;
  h.now(8500);await h.adapter.refresh(true);
  assert.equal(h.available(),true);
  assert.equal(h.caps.get('dual_ct_linked_grid_power'),null);
  assert.equal(h.caps.get('measure_power'),450);
  assert.equal(h.adapter.currentPower(),450);
  assert.deepEqual(h.saved(),before);
});

test('renew a labelled relay before its final tick without offline flicker or extending an old receipt',async t=>{
  const { h,relay }=handoverHarness(t);
  await h.adapter.start();
  await h.sample(1000,3600);await h.sample(2000,3600);
  h.now(7000);await h.adapter.refresh();
  h.events.length=0;
  const before=structuredClone(h.saved());
  assert.equal(h.adapter.needsLinkedRefresh(10500),false,'same receipt');
  Object.assign(relay,{receivedAt:10500,until:15500,watts:0,phaseOne:{meter:scope.device,power:0}});
  h.now(10500);
  assert.equal(h.adapter.needsLinkedRefresh(10500),true);
  await h.adapter.refresh();
  h.now(11500);await h.adapter.refresh(true);
  assert.equal(h.events.some(e=>e[0]==='unavailable'),false);
  assert.equal(h.caps.get('measure_power'),0);
  assert.equal(h.adapter.needsLinkedRefresh(14501),false,'cached zero');
  h.now(15500);await h.adapter.refresh(true);
  assert.equal(h.available(),false);
  assert.deepEqual(h.saved(),before);
});

test('same-meter relay received before expiry survives a delayed tick without an offline pulse', async t => {
  const { h, relay } = handoverHarness(t);
  await h.adapter.start();
  await h.sample(1000, 3600); await h.sample(2000, 3600);
  h.now(7000); await h.adapter.refresh();
  const saved = structuredClone(h.saved());
  h.events.length = 0;
  Object.assign(relay, { receivedAt: 10499, until: 15499, watts: 0, phaseOne: { meter: scope.device, power: 0 } });
  h.now(10499);
  assert.equal(h.adapter.needsLinkedRefresh(10499), false);
  h.now(11501); await h.adapter.refresh(true);
  assert.equal(h.events.some(e => e[0] === 'unavailable'), false);
  assert.equal(h.caps.get('measure_power'), 0);
  assert.equal(h.adapter.powerPublication(11501, 0).receiptAgeMs, 1002);
  assert.throws(() => h.adapter.currentPower());
  h.now(15499); await h.adapter.refresh(true);
  assert.equal(h.available(), false);
  assert.equal(h.caps.get('measure_power'), null);
  assert.deepEqual(h.saved(), saved);
});

test('a relay gap, changed host or missing label still withdraws the old reading', async t => {
  for (const change of [{ receivedAt: 11501 }, { host: 'OTHERHOST' }, { phaseOne: undefined }]) {
    const { h, relay } = handoverHarness(t);
    await h.adapter.start(); await h.sample(2000, 100);
    h.now(7000); await h.adapter.refresh();
    h.events.length = 0;
    Object.assign(relay, { receivedAt: 10499, until: 15499, ...change });
    h.now(11502); await h.adapter.refresh(true);
    assert.ok(h.events.some(e => e[0] === 'unavailable'));
    assert.throws(() => h.adapter.currentPower());
  }
});

test('a same-host relay renewal cannot leave stale power available during a blocked SDK write', async t => {
  const { h, relay } = handoverHarness(t);
  await h.adapter.start();
  await h.sample(2000, 100);
  h.now(7000); await h.adapter.refresh();
  const entered = deferred(), release = deferred(), write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'dual_ct_linked_grid_power' && value === 150) { entered.resolve(); await release.promise; }
    return write(id, value);
  };
  Object.assign(relay, { receivedAt: 10200, until: 15200, watts: 150, phaseOne: { meter: scope.device, power: 150 } });
  h.now(11501);
  const pending = h.adapter.refresh(true);
  try {
    await entered.promise;
    assert.equal(h.caps.get('measure_power'), null);
    assert.throws(() => h.adapter.currentPower());
    h.now(12501); h.adapter.refresh(true); await new Promise(setImmediate);
    assert.equal(h.available(), false);
    h.now(15200);
  } finally { release.resolve(); await pending; }
  assert.equal(h.available(), false);
  assert.equal(h.caps.get('measure_power'), null);
  assert.equal(h.caps.get('dual_ct_linked_grid_power'), null);
});

test('a delayed Homey refresh uses a contiguous direct CT1 replacement without an outage', async t => {
  for (const receipt of [5999, 6000, 6001]) {
    const { h } = handoverHarness(t);
    await h.adapter.start();
    await h.sample(1000, 100);
    h.events.length = 0;
    h.now(receipt);
    await h.session.observe(payload(0), topic, receipt);
    const checkpoint = structuredClone(h.saved());
    h.now(6100);
    await h.adapter.refresh(true);
    assert.equal(h.events.some(e => e[0] === 'unavailable'), receipt > 6000);
    assert.equal(h.caps.get('measure_power'), 0);
    assert.equal(h.adapter.currentPower(), 0);
    assert.deepEqual(h.saved(), checkpoint);
  }
});

test('blocked direct renewal clears outgoing watts and Flow freshness and fails closed after one tick', async t => {
  const { h, relay } = handoverHarness(t);
  relay.receivedAt = 50000;
  await h.adapter.start();
  await h.sample(1000, 100);
  const entered = deferred(), release = deferred(), write = h.port.setCapabilityValue;
  h.port.setCapabilityValue = async (id, value) => {
    if (id === 'measure_power' && value === 150) { entered.resolve(); await release.promise; }
    return write(id, value);
  };
  h.now(5900);
  await h.session.observe(payload(150), topic, 5900);
  h.now(6050);
  const pending = h.adapter.refresh(true);
  try {
    await entered.promise;
    assert.equal(h.caps.get('measure_power'), null);
    assert.equal(h.adapter.currentPowerObservation(6050), null);
    h.now(7050);
    h.adapter.refresh(true);
    await new Promise(setImmediate);
    assert.equal(h.available(), false);
    h.now(10900);
  } finally {
    release.resolve();
    await pending;
  }
  assert.equal(h.available(), false);
  assert.equal(h.caps.get('measure_power'), null);
  assert.equal(h.adapter.currentPowerObservation(10900), null);
});

test('a contract without single-phase qualification retains the original expiry behaviour', async t => {
  const h = harness(false, 5000, () => null);
  t.after(() => h.adapter.close());
  await h.adapter.start();
  await h.sample(1000, 100);
  h.events.length = 0;
  h.now(5900);
  await h.session.observe(payload(0), topic, 5900);
  h.now(6100);
  await h.adapter.refresh(true);
  assert.ok(h.events.some(e => e[0] === 'unavailable'));
  assert.equal(h.adapter.currentPower(), 0);
});

test('queue overflow withdraws live watts before a stalled checkpoint releases authority', async () => {
  const h=harness(false,5000);
  await h.adapter.start(); await h.sample(1000,1200);
  assert.equal(h.adapter.currentPower(),1200);
  const hold=deferred(),entered=deferred();
  const store=h.session.options.storage;
  const write=store.write;
  store.write=async v=>{entered.resolve();await hold.promise; return write(v);};
  const first=h.sample(2000,1200); await entered.promise;
  const burst=Array.from({length:8},(_,i)=>h.sample(2001+i,1200));
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(h.adapter.hasFreshDirectProjection(2010),false);
    assert.throws(()=>h.adapter.currentPower());
    assert.equal(h.caps.get('measure_power'),null);
    assert.equal(h.available(),false);
  } finally {
    hold.resolve();await Promise.all([first,...burst]);
  }
});

test('a connection reset with a blocked checkpoint hands off to the labelled relay, never to direct Flows or kWh',async t=>{
  const {h,relay}=handoverHarness(t);
  Object.assign(relay,{receivedAt:2100,until:7100});
  await h.adapter.start();await h.sample(1000,3600);
  const entered=deferred(),hold=deferred();
  const store=h.session.options.storage,write=store.write;
  store.write=async v=>{entered.resolve();await hold.promise;return write.call(store,v);};
  const pending=h.sample(2000,3600);await entered.promise;
  h.now(2200);
  const barrier=h.session.resetAnchor();
  try{
    await h.adapter.refresh();
    assert.equal(h.caps.get('measure_power'),-200);
    assert.equal(h.adapter.currentPowerObservation(2200),null);
    assert.throws(()=>h.adapter.currentPower());
    assert.equal(h.adapter.hasFreshDirectProjection(2200),false);
  }finally{
    hold.resolve();await Promise.all([pending,barrier]);store.write=write;
  }
  const saved=structuredClone(h.saved());
  assert.equal(saved.importedWh,1);
  await h.sample(5000,0);
  assert.deepEqual(h.saved(),saved);
  assert.equal(h.adapter.currentPower(),0);
});
