'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
let Meter;
try {
  Module._load = function load(request, ...args) {
    if (request === 'homey') return { Device: class {} };
    return originalLoad.call(this, request, ...args);
  };
  Meter = require('../.homeybuild/drivers/smartmeter/device');
} finally { Module._load = originalLoad; }

class TestMeter extends Meter {
  constructor(source = 'grid') {
    super(); this.values = new Map(); this.store = { sourceSn: 'BK61HOST' };
    this.source = source; this.available = false; this.subscriptions = []; this.removed = [];
    this.timers = new Map(); let next = 0;
    this.homey = {
      settings: { get: key => ({ accessKey: 'test-key', secretKey: 'test-secret' })[key] },
      setInterval: callback => { this.timers.set(++next, callback); return next; },
      clearInterval: id => this.timers.delete(id),
      setTimeout: () => ++next, clearTimeout() {},
      app: {
        subscribeRealtime: async (sn, callback) => { this.subscriptions.push(sn); this.emit = callback; return true; },
        unsubscribeRealtime: sn => this.removed.push(sn),
      },
    };
  }
  getData() { return { sn: 'BK21METER' }; }
  getStoreValue(key) { return this.store[key]; }
  async setStoreValue(key, value) { this.store[key] = value; }
  getSetting(key) { return key === 'meter_source' ? this.source : 15; }
  hasCapability(key) { return this.values.has(key); }
  async addCapability(key) { this.values.set(key, null); }
  getCapabilityValue(key) { return this.values.get(key); }
  async setCapabilityValue(key, value) { this.values.set(key, value); }
  async setCapabilityOptions() {}
  getAvailable() { return this.available; }
  async setAvailable() { this.available = true; }
  async setUnavailable() { this.available = false; }
  log() {}
  error(...args) { throw new Error(args.join(' ')); }
  async onReady() { await super.onReady(); this.client = { getMainSn: async () => this.getReadSn(), getQuotaAll: async () => ({ powGetSysGrid: 10 }) }; }
}

test('meter preserves unrecoverable and unknown counter history while live power remains usable', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  for (const key of ['importWh', 'exportWh']) {
    for (const broken of [{ corrupt: true }, { version: 2, Wh: 1000 }, NaN, -1]) {
      const d = new TestMeter();
      d.store[key] = broken;
      const original = structuredClone(d.store);
      await d.onInit();
      await d.applyQuota({ powGetSysGrid: 3600 }, { source: 'mqtt', receivedAt: now });
      now += 1000;
      await d.applyQuota({ powGetSysGrid: -3600 }, { source: 'mqtt', receivedAt: now });
      await d.onUninit();
      assert.deepEqual(d.store, original, 'unrecoverable evidence must not be overwritten with zero or new intervals');
      assert.equal(d.values.get('meter_power.imported'), undefined);
      assert.equal(d.values.get('meter_power.exported'), undefined);
      assert.equal(d.values.get('measure_power'), -3600);
    }
  }
});

test('meter keeps custom capability titles/options and title-read failure cannot overwrite them', async () => {
  for (const unreadable of [false, true]) {
    const d = new TestMeter();
    const options = { title: { en: 'My boundary', de: 'Meine Grenze' }, decimals: 1, preventInsights: true };
    const applied = [];
    d.getCapabilityOptions = () => { if (unreadable) throw Error('synthetic SDK options failure'); return options; };
    d.setCapabilityOptions = async (cap, value) => applied.push([cap, value]);
    await d.onInit();
    for (const [, value] of applied) {
      assert.equal(value.title.en, 'My boundary');
      assert.equal(value.title.de, 'Meine Grenze');
      assert.equal(value.decimals, 1);
      assert.equal(value.preventInsights, true);
    }
    if (unreadable) assert.equal(applied.length, 0);
    await d.onUninit();
  }
});

test('meter preserves precise fractional floors through rounded projections and repeated restarts', async () => {
  const d = new TestMeter();
  Object.assign(d.store, { importWh: 1000.6, exportWh: 2000.4 });
  d.values.set('meter_power.imported', 1.001);
  d.values.set('meter_power.exported', 2);
  for (let restart = 0; restart < 3; restart++) {
    await d.onInit(); await d.onUninit();
    assert.equal(d.store.importWh, 1000.6);
    assert.equal(d.store.exportWh, 2000.4);
  }
});

test('meter preserves both rounded capability floors at startup and through sub-bin increments and restart', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const d = new TestMeter();
  Object.assign(d.store, { importWh: 1000.6, exportWh: 2000.6 });
  const floors = { 'meter_power.imported': 1.001, 'meter_power.exported': 2.001 };
  for (const [cap, value] of Object.entries(floors)) d.values.set(cap, value);
  const writes = []; const write = d.setCapabilityValue.bind(d);
  d.setCapabilityValue = async (cap, value) => {
    if (cap in floors && typeof value === 'number') writes.push([cap, value]);
    await write(cap, value);
  };
  for (let restart = 0; restart < 3; restart++) {
    await d.onInit();
    for (const power of [360, 360, -360]) {
      now += 1000;
      await d.applyQuota({ powGetSysGrid: power }, { source: 'mqtt', receivedAt: now });
    }
    await d.onUninit();
  }
  for (const [cap, value] of writes) {
    assert.ok(value >= floors[cap], `${cap} decreased from ${floors[cap]} to ${value}`);
    floors[cap] = value;
  }
  assert.ok(Math.abs(d.store.importWh - 1000.9) < 1e-8);
  assert.ok(Math.abs(d.store.exportWh - 2000.9) < 1e-8);
});

test('Live v1.10.3 meter upgrade/restart retains device identity, settings and totals without adopting Dual CT candidates', async t => {
  let now=100000; t.mock.method(Date,'now',()=>now);
  const baseline=require('./fixtures/live-v1.10.3-contract.json').drivers.find(d=>d.id==='smartmeter');
  const identity=Object.freeze({sn:'BK21SYNTHETICUPGRADE'});
  const first=new TestMeter('load');first.getData=()=>identity;
  for(const cap of baseline.capabilities)first.values.set(cap,null);
  Object.assign(first.store,{importWh:123456,exportWh:654321,sourceSn:'BK61SYNTHETICHOST',ownerMarker:'preserve'});
  const settings=()=>({meter_source:first.source,poll_interval:15});const savedSettings=settings();
  await first.onInit();
  assert.equal(first.getData(),identity);assert.deepEqual(first.subscriptions,[identity.sn]);
  assert.equal(first.values.get('meter_power.imported'),123.456);assert.equal(first.values.get('meter_power.exported'),654.321);
  await first.applyQuota({powGetSysGrid:3600,powGetSysLoad:9999},{source:'mqtt',receivedAt:now});
  now+=1000;
  await first.applyQuota({powGetSysGrid:3600},{source:'mqtt',receivedAt:now});
  assert.equal(first.values.get('meter_power.imported'),123.457);
  const before=first.values.get('meter_power.imported');
  await first.applyQuota({productType:421,515:1e6,773:{4:1e12}},{source:'mqtt',receivedAt:now});
  assert.equal(first.values.get('meter_power.imported'),before,'candidate record must never enter original accounting');
  assert.equal(first.getData(),identity);assert.deepEqual(settings(),savedSettings);
  await first.onUninit();assert.equal(first.timers.size,0);
  assert.equal(first.store.ownerMarker,'preserve');assert.equal(first.store.importWh,123457);
  now+=3600000;
  const restarted=new TestMeter('load');restarted.getData=()=>identity;restarted.store=structuredClone(first.store);
  for(const cap of baseline.capabilities)restarted.values.set(cap,first.values.get(cap));
  await restarted.onInit();
  await restarted.applyQuota({powGetSysGrid:7200},{source:'mqtt',receivedAt:now});
  assert.equal(restarted.values.get('meter_power.imported'),before,'no integration across app downtime');
  assert.equal(restarted.values.get('meter_power.exported'),654.321);
  assert.equal(restarted.getData(),identity);assert.equal(restarted.getReadSn(),'BK61SYNTHETICHOST');
  for(const cap of baseline.capabilities)assert.equal(restarted.hasCapability(cap),true,cap);
  await restarted.onUninit();assert.equal(restarted.timers.size,0);
});

test('meter subscribes to its own MQTT identity, keeps host REST, and releases timers/handler', async () => {
  const d = new TestMeter(); await d.onInit();
  assert.deepEqual(d.subscriptions, ['BK21METER']);
  assert.equal(d.getReadSn(), 'BK61HOST');
  d.emit({ gridConnectionVolL1: 240 }); await d.applyChain;
  assert.equal(d.getCapabilityValue('measure_voltage.l1'), 240);
  await d.onUninit();
  assert.deepEqual(d.removed, ['BK21METER']);
  assert.equal(d.timers.size, 0);
  d.emit({ gridConnectionVolL1: 111 }); await d.applyChain;
  assert.equal(d.getCapabilityValue('measure_voltage.l1'), 240);
});

test('original meter failed teardown closes its checkpoint without scheduling a retired retry', async () => {
  const d = new TestMeter();
  let next = 0;
  d.homey.setTimeout = fn => { d.timers.set(++next + 1000, fn); return next + 1000; };
  d.homey.clearTimeout = id => d.timers.delete(id);
  await d.onInit();
  d.energyCheckpoint.mark();
  d.setStoreValue = async () => { throw Error('synthetic terminal store failure'); };
  await assert.rejects(d.onUninit(), /terminal store failure/);
  assert.equal(d.timers.size, 0);
  assert.equal(d.energyCheckpoint.diagnostics().pending, true);
});

test('home-load setting never replaces native grid power or import/export direction', async () => {
  const d = new TestMeter('load'); await d.onInit();
  await d.applyQuota({ powGetSysGrid: -100, powGetSysLoad: 500 });
  assert.equal(d.getCapabilityValue('measure_power'), -100);
  assert.equal(d.getCapabilityValue('smartmeter_power_grid'), -100);
  assert.equal(d.getCapabilityValue('smartmeter_power_export'), 100);
  assert.equal(d.getCapabilityValue('measure_power.home_load'), 500);
  await d.onUninit();
});

test('direct power wins over REST and source changes anchor without adding historical energy', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const d = new TestMeter(); await d.onInit();
  await d.applyQuota({ powGetSysGrid: 3600 }, { source: 'mqtt', receivedAt: now });
  now += 1000;
  await d.applyQuota({ powGetSysGrid: 3600 }, { source: 'mqtt', receivedAt: now });
  assert.equal(d.getCapabilityValue('meter_power.imported'), 0.001);
  await d.applyQuota({ powGetSysGrid: 9999 }, { source: 'rest', receivedAt: now });
  assert.equal(d.getCapabilityValue('measure_power'), 3600);
  now += 91000;
  await d.applyQuota({ powGetSysGrid: 100 }, { source: 'rest', receivedAt: now });
  assert.equal(d.getCapabilityValue('meter_power.imported'), 0.001);
  await d.onUninit();
  assert.equal(d.store.importWh, 1);
});

test('stale phase values become unknown and a fresh frame restores them', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const d = new TestMeter(); await d.onInit();
  await d.applyQuota({ gridConnectionVolL1: 240 }, { source: 'mqtt', receivedAt: now });
  now += 181000;
  [...d.timers.values()][0](); await d.applyChain;
  assert.equal(d.getCapabilityValue('measure_voltage.l1'), null);
  await d.applyQuota({ gridConnectionVolL1: 241 }, { source: 'mqtt', receivedAt: now });
  assert.equal(d.getCapabilityValue('measure_voltage.l1'), 241);
  await d.onUninit();
});

test('grid threshold uses fresh signed readings and stale values throw even for inverted conditions', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const d = new TestMeter(); await d.onInit();
  await d.applyQuota({ powGetSysGrid: -300 }, { source: 'mqtt', receivedAt: now });
  assert.equal(d.gridPowerAbove('export', 200), true);
  assert.equal(d.gridPowerAbove('import', 0), false);
  assert.throws(() => d.gridPowerAbove('invalid', 1), /Invalid/);
  now += 91000;
  assert.throws(() => d.gridPowerAbove('export', 200), /Fresh grid power unavailable/);
  await d.onUninit();
});

test('counter records do not migrate totals or add historical energy', async t => {
  const now = 100000; t.mock.method(Date, 'now', () => now);
  const d = new TestMeter(); d.store.importWh = 200; d.store.exportWh = 50;
  await d.onInit();
  await d.applyQuota({ gridConnectionDataRecord: { todayActive: 1000000, totalReactiveEnergy: 10000, totalActiveEnergy: 990000 } },
    { source: 'mqtt', receivedAt: now });
  assert.equal(d.getCapabilityValue('meter_power.imported'), 0.2);
  assert.equal(d.getCapabilityValue('meter_power.exported'), 0.05);
  assert.equal(d.getMeterDiagnostics().nativeCounterMigrationEnabled, false);
  await d.onUninit();
});

test('same-source outage does not integrate unobserved time and stale home load expires', async t => {
  let now = 100000; t.mock.method(Date, 'now', () => now);
  const d = new TestMeter('load'); await d.onInit();
  await d.applyQuota({ powGetSysGrid: 3600, powGetSysLoad: 500 }, { source: 'rest', receivedAt: now });
  now += 181000;
  await d.applyQuota({ powGetSysGrid: 3600 }, { source: 'rest', receivedAt: now });
  [...d.timers.values()][0](); await d.applyChain;
  assert.equal(d.getCapabilityValue('meter_power.imported'), 0);
  assert.equal(d.getCapabilityValue('measure_power.home_load'), null);
  await d.onUninit();
});

test('meter upgrade retains a projected counter above the last checkpoint, including a one Wh tail', async () => {
  const meter = new TestMeter();
  Object.assign(meter.store, { importWh: 999, exportWh: 498 });
  meter.values.set('meter_power.imported', 1);
  meter.values.set('meter_power.exported', 0.5);
  await meter.onReady();
  assert.equal(meter.getCapabilityValue('meter_power.imported'), 1);
  assert.equal(meter.getCapabilityValue('meter_power.exported'), 0.5);
  await meter.onUninit();
  assert.equal(meter.store.importWh, 1000);
  assert.equal(meter.store.exportWh, 500);
});

test('linked meter rejects a relink during REST and reanchors when its stored host returns', async t => {
  let now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const meter = new TestMeter();
  await meter.onInit();
  meter.error = () => {};
  let main = meter.getReadSn();
  let relink = false;
  let reads = 0;
  meter.client = {
    getMainSn: async () => main,
    getQuotaAll: async () => { reads++; if (relink) main = 'BK61OTHER'; return { powGetSysGrid: 3600 }; },
  };
  now += 1000;
  await meter.poll();
  const initial = meter.importWh;
  now += 1000;
  relink = true;
  await meter.poll();
  assert.equal(meter.importWh, initial);
  await meter.poll();
  assert.equal(reads, 2);
  assert.throws(() => meter.gridPowerAbove('import', 1), /unavailable/);
  now += 5000;
  main = meter.getReadSn();
  relink = false;
  await meter.poll();
  assert.equal(meter.importWh, initial);
  now += 1000;
  await meter.poll();
  assert.equal(meter.importWh, initial + 1);
  main = 'BK61OTHER';
  await meter.poll();
  meter.emit({ powGetSysGrid: 0 });
  await meter.applyChain;
  assert.equal(meter.getAvailable(), true);
  assert.equal(meter.values.get('measure_power'), 0);
  assert.equal(meter.importWh, initial + 1);
  await meter.onUninit();
});

test('original meter retries the failed total projection during fresh idle without incrementing it', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const meter = new TestMeter();
  await meter.onInit();
  const set = meter.setCapabilityValue.bind(meter);
  let failed = false;
  meter.setCapabilityValue = async (cap, value) => {
    if (!failed && cap === 'meter_power.imported' && value > 0) { failed = true; throw Error('SDK busy'); }
    return set(cap, value);
  };
  const send = power => meter.applyQuota({ powGetSysGrid: power }, { source: 'mqtt', receivedAt: now });
  await send(3600);
  now += 1000;
  await send(3600);
  assert.equal(meter.getCapabilityValue('meter_power.imported'), 0);
  now += 1000;
  await send(0);
  assert.equal(meter.getCapabilityValue('meter_power.imported'), 0.001);
  assert.equal(meter.importWh, 1);
  await meter.onUninit();
});

test('legacy meter: split import/export persistence failure followed by two fresh driver instances', async t => {
  let now = 100000;
  t.mock.method(Date,'now',()=>now);
  const live = require('./fixtures/live-v1.10.3-contract.json').drivers.find(x=>x.id==='smartmeter');
  const settings = {meter_source:'grid',poll_interval:45};
  const custom = {title:{en:'My incomer',de:'Hausanschluss'},decimals:1};
  const identity = {sn:'BK21METERSYNTHETIC'};
  const saved = {sourceSn:'BK61HOST',importWh:1400.6,exportWh:2500.4};
  const values = new Map(live.capabilities.map(k=>[k,null]));
  values.set('meter_power.imported',1.401);values.set('meter_power.exported',2.5);
  function fresh() {
    const d = new TestMeter();d.store=saved;d.values=values;d.getData=()=>identity;
    d.getSetting=k=>settings[k];d.getCapabilityOptions=()=>structuredClone(custom);
    d.setCapabilityOptions=async (_k,v)=>{assert.deepEqual(v.title,custom.title);};
    return d;
  }
  const d=fresh();await d.onInit();
  for(const w of [3600,3600,-3600,-3600]) {now+=1000;await d.applyQuota({powGetSysGrid:w},{source:'mqtt',receivedAt:now});}
  const before = ['meter_power.imported','meter_power.exported'].map(k=>values.get(k));
  const save = d.setStoreValue.bind(d);
  d.setStoreValue=async(k,v)=>{if(k==='exportWh') throw Error('synthetic interrupted second write');await save(k,v);};
  await assert.rejects(d.onUninit(),/interrupted second write/);
  for(let i=0;i<2;i++) {
    now+=3600000;const recovered=fresh();await recovered.onInit();
    await recovered.applyQuota({powGetSysGrid:3600},{source:'mqtt',receivedAt:now});
    assert.deepEqual(['meter_power.imported','meter_power.exported'].map(k=>values.get(k)),before);
    assert.ok(live.capabilities.every(k=>recovered.hasCapability(k)));
    assert.deepEqual(recovered.getData(),identity);
    await recovered.onUninit();assert.equal(recovered.timers.size,0);
  }
});

test('grid recheck uses current applied grid watts including zero, never a load or old value', async t => {
  let now=100000;
  t.mock.method(Date,'now',()=>now);
  const d=new TestMeter('load');
  await d.onInit();
  t.after(()=>d.onUninit());
  assert.equal(d.verifiedGridWatts(),10); // onReady returns a fresh sample
  now+=1000;
  await d.applyQuota({powGetSysGrid:0,powGetSysLoad:600},{source:'rest',receivedAt:now});
  assert.equal(d.verifiedGridWatts(),0);
  now+=1000;
  await d.applyQuota({powGetSysGrid:-400},{source:'mqtt',receivedAt:now});
  assert.equal(d.verifiedGridWatts(),-400);
  d.values.set('measure_power',0);
  assert.throws(()=>d.verifiedGridWatts());
  d.values.set('measure_power',-400);
  d.available=false;
  assert.throws(()=>d.verifiedGridWatts());
  d.available=true;
  now+=91000;
  assert.throws(()=>d.verifiedGridWatts());
});

test('original meter restores a failed startup projection without a power report', async t => {
  const meter = new TestMeter();
  t.after(() => meter.onUninit());
  Object.assign(meter.store, { importWh: 1250, exportWh: 500 });
  const cap = 'meter_power.imported';
  const set = meter.setCapabilityValue.bind(meter);
  let calls = 0;
  meter.setCapabilityValue = async (id, value) => {
    if (id === cap && ++calls === 1) throw Error('SDK not ready');
    return set(id, value);
  };
  await meter.onReady();
  const tick = [...meter.timers.values()][0];
  assert.equal(calls, 1);
  assert.equal(meter.getCapabilityValue('meter_power.exported'), 0.5);
  tick(); await meter.applyChain;
  assert.equal(meter.getCapabilityValue(cap), 1.25);
  assert.equal(meter.getCapabilityValue('measure_power'), null);
  assert.equal(meter.lastTs, 0);
  await new Promise(resolve => setImmediate(resolve));
  tick(); await meter.applyChain;
  assert.equal(calls, 2);
  assert.equal(meter.getMeterDiagnostics().projectionFailures, 1);
});

test('original meter startup avoids rewriting a matching rounded tile', async t => {
  const meter = new TestMeter();
  t.after(() => meter.onUninit());
  Object.assign(meter.store, { importWh:1250.2, exportWh:500.8 });
  meter.values.set('meter_power.imported',1.25);
  meter.values.set('meter_power.exported',0.501);
  const set = meter.setCapabilityValue.bind(meter);
  let calls = 0;
  meter.setCapabilityValue = async (id,value) => {
    if (id.startsWith('meter_power.')) calls++;
    return set(id,value);
  };
  await meter.onReady();
  assert.equal(calls,0);
  assert.equal(meter.importWh,1250.2);
  assert.equal(meter.exportWh,500.8);
});

test('meter retains both late Homey floors through a second blank and breaks the interval at correction', async () => {
  const d = new TestMeter();
  Object.assign(d.store, {importWh:1250, exportWh:500});
  await d.onReady();
  try {
    d.lastTs = Date.now() - 1000;
    d.values.set('meter_power.imported', 1.5);
    d.values.set('meter_power.exported', 0.625);
    await d.projectEnergyCapabilities('retry');
    d.values.clear();
    await d.projectEnergyCapabilities('retry');
    assert.equal(d.values.get('meter_power.imported'), 1.5);
    assert.equal(d.values.get('meter_power.exported'), 0.625);
    assert.equal(d.lastTs, 0);
  } finally { await d.onUninit(); }
  assert.equal(d.store.importWh, 1500);
  assert.equal(d.store.exportWh, 625);
});

test('original meter ignores replays and never bills a reconnect or a switch between MQTT and REST',async t=>{
  let now=1000000;
  t.mock.method(Date,'now',()=>now);
  const d=new TestMeter();await d.onInit();t.after(()=>d.onUninit());
  const mqtt=(epoch,w,extra={})=>d.applyQuota({powGetSysGrid:w},{source:'mqtt',receivedAt:now,sourceSn:d.getRealtimeSn(),
    mqttDelivery:{connectionEpoch:epoch,isCurrent:()=>true,retained:false,duplicate:false,receivedAt:now,...extra}});
  const rest=()=>d.applyQuota({powGetSysGrid:-3600},{source:'rest',receivedAt:now,sourceSn:d.getReadSn()});
  const totals=()=>[d.getCapabilityValue('meter_power.imported'),d.getCapabilityValue('meter_power.exported')];
  await mqtt(3,3600);
  now+=1000;await mqtt(3,3600);
  assert.deepEqual(totals(),[.001,0]);
  for(const flags of [{duplicate:true},{retained:true},{isCurrent:()=>false}]){
    now+=1000;await mqtt(3,-3600,flags);
    assert.deepEqual(totals(),[.001,0]);
    assert.equal(d.verifiedGridWatts(),3600);
  }
  now+=1000;await mqtt(4,-3600);
  assert.deepEqual(totals(),[.001,0]);
  now+=500;await mqtt(3,3600);
  assert.equal(d.verifiedGridWatts(),-3600);
  now+=500;await mqtt(4,-3600);
  assert.deepEqual(totals(),[.001,.001]);
  now+=91000;await rest();
  assert.deepEqual(totals(),[.001,.001]);
  now+=1000;await rest();
  assert.deepEqual(totals(),[.001,.002]);
  now+=1000;await mqtt(4,3600);
  assert.deepEqual(totals(),[.001,.002]);
  now+=1000;await mqtt(4,3600);
  assert.deepEqual(totals(),[.002,.002]);
});

test('a queued stale MQTT grid report cannot refresh the meter or bill its interval',async t=>{
  let now=1000000;
  t.mock.method(Date,'now',()=>now);
  const d=new TestMeter();await d.onInit();t.after(()=>d.onUninit());
  const send=at=>d.applyQuota({powGetSysGrid:3600},{source:'mqtt',receivedAt:now,
    mqttDelivery:{connectionEpoch:2,isCurrent:()=>true,retained:false,duplicate:false,receivedAt:at}});
  await send(now);
  now+=91000;await send(now-90001);
  assert.throws(()=>d.verifiedGridWatts());
  assert.equal(d.getCapabilityValue('meter_power.imported'),0);
});

test('a replay cannot wake a meter or displace a live REST response already in flight', async t => {
  const now = 1000000;
  t.mock.method(Date, 'now', () => now);
  const d = new TestMeter();
  await d.onInit();
  t.after(() => d.onUninit());
  const live = { receivedAt: now, retained: false, duplicate: false, connectionEpoch: 1, isCurrent: () => true };
  const packet = { powGetSysGrid: -1200 };
  await d.setUnavailable();
  d.emit(packet, { ...live, retained: true });
  await d.queueDeviceWork(async () => {});
  assert.equal(d.available, false);
  d.readPollQuota = async () => {
    d.emit(packet, { ...live, duplicate: true });
    return { powGetSysGrid: 200 };
  };
  await d.poll();
  assert.equal(d.getCapabilityValue('measure_power'), 200);
  d.readPollQuota = async () => {
    d.emit(packet, live);
    return { powGetSysGrid: 150 };
  };
  await d.poll();
  assert.equal(d.getCapabilityValue('measure_power'), -1200);
});

test('meter never publishes or checkpoints a missing direction as zero on a quiet startup', async () => {
  const d = new TestMeter();
  d.values.set('meter_power.imported', 2.75);
  await d.onReady();
  try {
    const tick = [...d.timers.values()][0];
    tick(); await d.applyChain;
    assert.equal(d.values.get('meter_power.exported'), undefined);
  } finally { await d.onUninit(); }
  assert.equal(d.store.importWh, 2750);
  assert.equal(d.store.exportWh, undefined);
});

test('meter restores a known zero and waits for accepted grid evidence on the other side', async t => {
  const d = new TestMeter();
  d.store.exportWh = 0;
  await d.onReady();
  t.after(() => d.onUninit());
  assert.equal(d.values.get('meter_power.exported'), 0);
  await d.applyQuota({ powGetSysLoad: 800 }, {source:'rest',receivedAt:Date.now()});
  assert.equal(d.values.get('meter_power.imported'), undefined);
  await d.applyQuota({ powGetSysGrid: 0 }, {source:'mqtt',receivedAt:Date.now()});
  assert.equal(d.values.get('meter_power.imported'), 0);
});

for (const source of ['startup', 'late', 'idle']) {
  test('meter retains a confirmed zero across a blank restart from ' + source, async () => {
    const d = new TestMeter();
    const cap = 'meter_power.imported';
    if (source === 'startup') d.values.set(cap, 0);
    await d.onReady();
    try {
      if (source === 'late') {
        d.values.set(cap, 0);
        [...d.timers.values()][0](); await d.applyChain;
      }
      if (source === 'idle') await d.applyQuota({powGetSysGrid:0}, {source:'mqtt',receivedAt:Date.now()});
    } finally { await d.onUninit(); }
    assert.equal(d.store.importWh, 0);
    assert.equal(d.store.exportWh, source === 'idle' ? 0 : undefined);
    const next = new TestMeter();
    Object.assign(next.store, d.store);
    await next.onReady();
    try {
      assert.equal(next.values.get(cap), 0);
      assert.equal(next.values.get('meter_power.exported'), source === 'idle' ? 0 : undefined);
      assert.equal(next.energyCheckpoint.diagnostics().pending, false);
    } finally { await next.onUninit(); }
  });
}

test('idle grid anchors checkpoint once and a late positive tile supersedes the zero before flush', async () => {
  const d = new TestMeter();
  await d.onReady();
  try {
    await d.applyQuota({powGetSysGrid:0}, {source:'mqtt',receivedAt:Date.now()});
    assert.equal(d.energyCheckpoint.diagnostics().pending,true);
    d.values.set('meter_power.imported', 1.125);
    [...d.timers.values()][0](); await d.applyChain;
    await d.energyCheckpoint.flush();
    assert.equal(d.store.importWh,1125);
    assert.equal(d.store.exportWh,0);
    await d.applyQuota({powGetSysGrid:0}, {source:'mqtt',receivedAt:Date.now()});
    assert.equal(d.energyCheckpoint.diagnostics().pending,false);
  } finally { await d.onUninit(); }
});
