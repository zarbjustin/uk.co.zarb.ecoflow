'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const pairing = require('../.homeybuild/lib/pairing');
const { EcoFlowAppAuthClient } = require('../.homeybuild/lib/EcoFlowAppAuthClient');
const { collectStreamUnits } = require('../.homeybuild/lib/streamPairing');
const { EcoFlowClient } = require('../.homeybuild/lib/EcoFlowClient');
const drivers = {};
const original = Module._load;
try {
  Module._load = function (id, ...args) {
    if (id === 'homey') return { Driver: class {} };
    return original.call(this, id, ...args);
  };
  for (const id of ['stream_solar', 'stream_5000_solar', 'stream_micro']) {
    drivers[id] = require('../.homeybuild/drivers/' + id + '/driver');
  }
} finally { Module._load = original; }

const a = 'BK61EXAMPLE0001', b = 'BK41EXAMPLE0002', es = 'ES21EXAMPLE0003', es2 = 'ES22EXAMPLE0004';
const micro = 'BK01EXAMPLE0005', office = 'BK61EXAMPLE0006';
const tile = (sn, store = {}) => ({
  getData: () => ({ sn }), getStoreValue: key => store[key], getName: () => 'Existing roof',
});

function fixture(t, units) {
  const f = {
    units, routes: {}, broken: new Set(), paired: {}, shared: new Set(), calls: [], writes: [],
    account: 'synthetic', keys: { accessKey: 'example', secretKey: 'test' },
  };
  const inventory = () => f.units.map(sn => ({ sn, shared: f.shared.has(sn), name: 'Test ' + sn.slice(-4) }));
  const copy = require('../locales/en.json').solar5000;
  const homey = {
    settings: { get: key => f.keys[key], set: (...args) => f.writes.push(args) },
    drivers: { getDriver: id => ({ getDevices: () => f.paired[id] || [] }) },
    __: (key, vars = {}) => (copy[key.split('.')[1]] || key).replace(/__(\w+)__/g, (_, k) => vars[k]),
  };
  const client = {
    getDeviceList: async opts => { f.calls.push(['list', opts?.fresh]); return inventory(); },
    getQuotaAll: async () => ({}),
    getMainSn: async (sn, opts) => {
      f.calls.push([sn, opts?.fresh]);
      if (f.delay) await f.delay;
      if (f.broken.has(sn)) throw Error('synthetic failure');
      return f.routes[sn] ?? sn;
    },
  };
  t.mock.method(pairing, 'clientFromSettings', () => client);
  f.keys.appAuthEmail = 'synthetic@example.invalid';
  f.keys.appAuthPassword = 'test';
  t.mock.method(EcoFlowAppAuthClient.prototype, 'getSession', () => client.getSession());
  t.mock.method(EcoFlowAppAuthClient.prototype, 'getDeviceList', async () => inventory());
  client.getSession = async () => ({ userId: f.account, host: 'https://api-e.ecoflow.com' });
  f.client = client;
  f.open = async (id = 'stream_solar') => {
    const d = new drivers[id]();
    d.homey = homey;
    const h = {};
    await d.onPair({ setHandler: (name, fn) => { h[name] = fn; } });
    return { list: h.list_devices, add: async choice => h.add_device(choice), cancel: h.disconnect, login: h.app_login };
  };
  return f;
}

test('failed original main lookups never create standalone Solar choices, monitor fallback survives', async t => {
  const f = fixture(t, [a, b]);
  f.broken = new Set([a, b]);
  const pair = await f.open();
  await assert.rejects(pair.list(), /membership/);
  assert.deepEqual((await collectStreamUnits(f.client)).map(x => x.mainSn), [a, b]);
  f.units.push(office);
  const choices = await pair.list();
  assert.deepEqual(choices.map(c => c.data.sn), [office]);
  await pair.add(choices[0]);
});

test('original choices require a present self-confirmed main and never offer an ES main', async t => {
  const f = fixture(t, [a, b, es]);
  const p = await f.open();
  f.routes = { [a]: es, [b]: es };
  assert.deepEqual(await p.list(), []);
  f.routes = { [a]: office, [b]: office };
  await assert.rejects(p.list(), /membership/);
  f.routes = { [a]: b, [b]: a };
  await assert.rejects(p.list(), /membership/);
  f.routes = { [a]: b };
  f.shared.add(b);
  await assert.rejects(p.list(), /membership/);
  f.shared.clear();
  const choices = await p.list();
  assert.deepEqual(choices, [{ name: 'STREAM Solar System', data: { sn: b }, store: { mainSn: b } }]);
  await p.add(choices[0]);
  assert.ok(f.calls.every(([,fresh]) => fresh === true));
  assert.equal(f.calls.filter(([id]) => id === 'list').length, 6);
  await assert.rejects(p.add(choices[0]), /expired/);
});

test('5000 discovery isolates an unrelated unpaired failure but cannot ignore an unresolved paired source', async t => {
  const f = fixture(t, [es, es2, micro]);
  f.broken.add(es2);
  const pair = await f.open('stream_5000_solar');
  const choices = await pair.list();
  assert.deepEqual(choices.map(x => x.data.sn), [es]);
  f.paired.stream_micro = [tile(micro)];
  f.broken.add(micro);
  await assert.rejects(pair.add(choices[0]), /membership/);
  await assert.rejects(pair.list(), /membership/);
  assert.deepEqual(f.writes, []);
});

for (const [id, sn] of [['stream_solar', a], ['stream_5000_solar', es], ['stream_micro', micro]]) {
  test(id + ' rechecks inventory, ownership, main, tampering and credential changes before admission', async t => {
    const f = fixture(t, [sn, office]);
    const p = await f.open(id);
    const choice = async () => (await p.list()).find(d => d.data.sn === sn);
    let selected = await choice();
    selected.store = { ...selected.store, solarGeneration: { wh: 999 } };
    await assert.rejects(p.add(selected), /expired/);
    selected = await choice();
    f.shared.add(sn);
    await assert.rejects(p.add(selected));
    f.shared.clear();
    selected = await choice();
    f.routes[sn] = office;
    await assert.rejects(p.add(selected));
    f.routes = {};
    selected = await choice();
    f.keys.accessKey = 'changed';
    await assert.rejects(p.add(selected), /expired/);
    selected = await choice();
    f.broken.add(sn);
    await assert.rejects(p.add(selected));
    assert.deepEqual(f.writes, []);
  });
}

test('original Solar, converted Solar, 5000 and microinverter protect each other in both directions', async t => {
  const f = fixture(t, [a, es, es2, micro, office]);
  f.routes = { [micro]: a, [es]: a };
  const orig = await f.open(), five = await f.open('stream_5000_solar'), inv = await f.open('stream_micro');
  for (const owner of [{ stream_micro: [tile(micro)] }, { stream_5000_solar: [tile(es)] }]) {
    f.paired = owner;
    assert.deepEqual((await orig.list()).map(d => d.data.sn), [office]);
  }
  f.paired = { stream_solar: [tile(a)] };
  await assert.rejects(inv.list(), /Existing roof/);
  assert.deepEqual((await five.list()).map(d => d.data.sn), [es2]);
  f.paired = { stream_solar: [tile(office, { originalSolarBinding: { main: a } })] };
  await assert.rejects(inv.list(), /Existing roof/);
  assert.deepEqual((await five.list()).map(d => d.data.sn), [es2]);
  f.paired = {};
  const [item] = await inv.list();
  f.paired = { stream_solar: [tile(a)] };
  await assert.rejects(inv.add(item), /Existing roof/);
  assert.deepEqual(f.writes, []);
});

test('two simultaneous Add requests through different drivers cannot both claim a mixed installation', async t => {
  const f = fixture(t, [a, es]);
  f.routes[es] = a;
  const originalPair = await f.open(), five = await f.open('stream_5000_solar');
  const [one] = await originalPair.list(), [two] = await five.list();
  const results = await Promise.allSettled([originalPair.add(one), five.add(two)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /expired/);
  assert.deepEqual(f.writes, []);
});

test('5000 rejects a different account, a new member or disconnect while verification is pending', async t => {
  const f = fixture(t, [es]);
  const pair = await f.open('stream_5000_solar');
  let [choice] = await pair.list();
  f.account = 'other';
  await assert.rejects(pair.add(choice));
  [choice] = await pair.list();
  f.units.push(es2); f.routes[es2] = es;
  await assert.rejects(pair.add(choice));
  [choice] = await pair.list();
  let resume;
  f.delay = new Promise(resolve => { resume = resolve; });
  const pending = pair.add(choice);
  await new Promise(resolve => setImmediate(resolve));
  await pair.cancel();
  resume();
  await assert.rejects(pending);
  assert.deepEqual(f.writes, []);
});

test('Developer inventory bypasses the shared cache only on an explicit fresh read', async t => {
  const client = new EcoFlowClient({ accessKey: 'test-inventory', secretKey: 'synthetic' });
  let calls = 0;
  t.mock.method(client, 'request', async () => [{ sn: ++calls === 1 ? a : b }]);
  assert.equal((await client.getDeviceList())[0].sn, a);
  assert.equal((await client.getDeviceList())[0].sn, a);
  assert.equal((await client.getDeviceList({ fresh: true }))[0].sn, b);
  assert.equal(calls, 2);
});

test('a pending sign-in is not saved on verification failure and is committed after a verified Add', async t => {
  const f = fixture(t, [es]);
  delete f.keys.appAuthEmail;
  delete f.keys.appAuthPassword;
  const p = await f.open('stream_5000_solar');
  await p.login({ email: 'pending@example.invalid', password: 'fake' });
  const [first] = await p.list();
  f.broken.add(es);
  await assert.rejects(p.add(first));
  assert.deepEqual(f.writes, []);
  f.broken.clear();
  const [second] = await p.list();
  await p.add(second);
  assert.deepEqual(f.writes.map(([key]) => key), ['appAuthEmail', 'appAuthPassword', 'appAuthHost']);
});

test('unrelated systems can both be admitted and an older list cannot overwrite a later one', async t => {
  const f = fixture(t, [a, office]);
  const p = await f.open();
  let resume;
  f.delay = new Promise(resolve => { resume = resolve; });
  const stale = p.list();
  await new Promise(resolve => setImmediate(resolve));
  f.delay = null;
  const choices = await p.list();
  resume();
  await assert.rejects(stale, /expired/);
  assert.equal(choices.length, 2);
  await Promise.all(choices.map(p.add));
});

test('a newly paired contributor during Add invalidates the pending selection', async t => {
  const f = fixture(t, [a, micro]);
  f.routes[micro] = a;
  const p = await f.open();
  const [selected] = await p.list();
  let resume;
  f.delay = new Promise(resolve => { resume = resolve; });
  const adding = p.add(selected);
  await new Promise(resolve => setImmediate(resolve));
  f.paired.stream_micro = [tile(micro)];
  resume();
  await assert.rejects(adding, /expired/);
});

test('all pairing languages explain the 5000-main route and how to retain history', () => {
  for (const lang of ['en', 'de', 'nl']) {
    const copy = require('../locales/' + lang + '.json');
    assert.match(copy.pair.stream_solar.intro, /STREAM 5000 Solar/);
    for (const term of ['kWh', 'Insights', 'Flows']) assert.ok(copy.solar5000.keepHistory.includes(term));
  }
});

for (const [id, sn] of [['stream_solar', a], ['stream_micro', micro]]) {
  test(id + ' discovers and verifies the first account privately, committing only after a verified add', async t => {
    const f = fixture(t, [sn]);
    delete f.keys.accessKey; delete f.keys.secretKey;
    const d = new drivers[id]();
    const h = {};
    d.homey = {
      settings: { get: key => f.keys[key], set: (key, value) => { f.keys[key] = value; f.writes.push(key); } },
      drivers: { getDriver: () => ({ getDevices: () => [] }) },
      __: k => k,
    };
    t.mock.method(EcoFlowClient.prototype, 'getDeviceList', async () => [{ sn }]);
    t.mock.method(EcoFlowClient.prototype, 'getMainSn', async () => sn);
    pairing.clientFromSettings.mock.mockImplementation(() => assert.fail('pending keys should stay in the session'));
    await d.onPair({ setHandler: (k, fn) => { h[k] = fn; } });
    await h.login({ accessKey: 'synthetic', secretKey: 'fixture' });
    const [offered] = await h.list_devices();
    assert.equal(offered.data.sn, sn);
    assert.deepEqual(f.writes, []);
    await h.add_device(offered);
    assert.deepEqual(f.writes, ['accessKey', 'host', 'secretKey']);
    await h.disconnect();
  });
}
