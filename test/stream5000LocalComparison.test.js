'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Socket, createServer, createConnection } = require('node:net');
const { once } = require('node:events');
const { readLocalStream5000, discoveredBatteryEndpoint } = require('../.homeybuild/lib/stream5000LocalComparison');

const sn = 'ES21SYNTHETIC001';
const host = '192.168.1.5';
async function exchange(t, reply, serial = sn, port = 502, total = false) {
  const requests = [];
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', data => {
      requests.push([...data]);
      const stage = requests.length;
      const body = Buffer.alloc(stage === 1 ? 16 : stage === 2 ? 14 : 4);
      if (stage === 1) body.write(serial);
      else if (stage === 3) body.writeFloatBE(12.125);
      else {
        body.writeFloatBE(-311.5); body.writeFloatBE(99, 4); body.writeFloatBE(210.25, 8); body.writeUInt16BE(0, 12);
      }
      const frame = Buffer.concat([Buffer.from([0, stage, 0, 0, 0, body.length + 3, 1, 3, body.length]), body]);
      reply(socket, frame, stage);
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(done => server.close(done)));
  const run = () => readLocalStream5000(host, serial, options => {
    assert.deepEqual(options, { host, port });
    return createConnection({ host: '127.0.0.1', port: server.address().port });
  }, port, total);
  return { run, requests };
}
test('one explicit comparison reads paired identity then system telemetry, preserving signed and zero values', async t => {
  for (const serial of [sn, 'ES22SYNTHETIC001']) {
    const h = await exchange(t, (socket, frame) => {
      socket.write(frame.subarray(0, 5)); setImmediate(() => socket.write(frame.subarray(5)));
    }, serial);
    const sample = await h.run();
    assert.deepEqual(sample, { systemGridW: -311.5, systemPvW: 99, systemBatteryW: 210.25, systemSoc: 0, receivedAt: sample.receivedAt });
    assert.ok(Number.isFinite(sample.receivedAt));
    assert.deepEqual(h.requests, [
      [0,1,0,0,0,6,1,3,0x9c,0x44,0,8],
      [0,2,0,0,0,6,1,3,0x9e,0x49,0,7],
    ]);
  }
});
test('changed address or mismatched unit cannot supply system values', async t => {
  const h = await exchange(t, (socket, frame) => { frame.write('ES22', 9); socket.end(frame); });
  await assert.rejects(h.run(), /identity/);
  assert.equal(h.requests.length, 1);
});
test('missing or non-finite fields stay unknown independently', async t => {
  const h = await exchange(t, (socket, frame, stage) => {
    if (stage === 2) { frame.writeFloatBE(NaN, 9); frame.writeUInt16BE(65535, 21); }
    socket.write(frame);
  });
  const result = await h.run();
  assert.equal(result.systemGridW, null); assert.equal(result.systemSoc, null); assert.equal(result.systemBatteryW, 210.25);
});
test('wrong transaction, unit, function, length and truncated replies never initiate a second read', async t => {
  for (const i of [1, 2, 5, 6, 7, 8, -1]) {
    const h = await exchange(t, (socket, frame) => {
      if (i === -1) socket.end(frame.subarray(0, 7));
      else { frame[i] ^= 1; socket.end(frame); }
    });
    await assert.rejects(h.run(), /protocol|unavailable/);
    assert.equal(h.requests.length, 1);
  }
});
test('unqualified hosts and unsupported models never open a socket', async () => {
  const never = () => assert.fail('unexpected connection');
  for (const addr of ['127.0.0.1', 'localhost', '8.8.8.8', '172.32.1.1', '169.254.1.2', {}, '10.0.0.1:502']) {
    await assert.rejects(readLocalStream5000(addr, sn, never), /invalid/);
  }
  await assert.rejects(readLocalStream5000(host, 'BK61SYNTHETIC001', never), /invalid/);
});
test('silent connection expires without retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new Socket();
  const result = readLocalStream5000(host, sn, () => socket);
  t.mock.timers.tick(4000);
  await assert.rejects(result, /timeout/);
  assert.equal(socket.destroyed, true);
});

test('discovery honours the paired serial and service port, then verifies the wire identity', async t => {
  const serial = 'ES22SYNTHETIC001';
  const service = { address: host, port: '1502', txt: { serial: serial.toLowerCase() } };
  const endpoint = discoveredBatteryEndpoint(service, serial);
  assert.deepEqual(endpoint, { host, port: 1502 });
  const h = await exchange(t, (socket, frame) => socket.write(frame), serial, endpoint.port);
  assert.equal((await h.run()).systemSoc, 0);
  for (const bad of [undefined, { ...service, txt: { serial: sn } }, { ...service, address: '8.8.8.8' },
    ...[undefined, '', '1e3', 0, 65536, -1, 1.5].map(port => ({ ...service, port }))]) {
    assert.throws(() => discoveredBatteryEndpoint(bad, serial), /discovery/);
  }
});

function loadSystemDriver() {
  const Module = require('node:module');
  const original = Module._load;
  let Driver;
  try {
    Module._load = function load(name, ...args) {
      return name === 'homey' ? { Driver: class {} } : original.call(this, name, ...args);
    };
    Driver = require('../.homeybuild/drivers/stream_5000_system/driver.js');
  } finally { Module._load = original; }
  return Driver;
}

test('Repair resolves only the paired service on an explicit blank-address request and preserves manual access', async t => {
  const Driver = loadSystemDriver();
  const reader = require('../.homeybuild/lib/stream5000LocalComparison');
  const reads = [];
  t.mock.method(reader, 'readLocalStream5000', async (...args) => { reads.push(args); return { receivedAt: Date.now(), systemPvW: 0 }; });
  const driver = new Driver();
  const handlers = new Map();
  const results = { other: { id: 'ES22SYNTHETIC001', address: host, port: 502, txt: { serial: 'ES22SYNTHETIC001' } } };
  driver.homey = { settings: { get: () => null }, discovery: { getStrategy(id) {
    assert.equal(id, 'stream5000_local');
    return { getDiscoveryResults: () => results };
  } } };
  const session = { setHandler: (id, fn) => handlers.set(id, fn) };
  const {LocalSession}=require('../.homeybuild/lib/stream5000LocalSession');
  driver.homey.setTimeout=setTimeout; driver.homey.clearTimeout=clearTimeout;
  const device={homey:driver.homey, getData:()=>({sn}),getSetting:()=>false,getComparisonReadings:()=>({})};
  const local=new LocalSession(device);
  t.mock.method(reader,'readPowerSnapshot',async(address,serial,signal,connect,port)=>{
    assert.ok(signal instanceof AbortSignal);
    reads.push([address,serial,connect,port]);
    const at=Date.now();
    return {groupKey:'verified',values:{pv:0},receipts:{pv:at},loadStatus:'unavailable',at,last:at};
  });
  await driver.onRepair(session, {...device,compareLocalSystem:signal=>local.comparisonSample(signal)});
  const compare = handlers.get('compare_local_readings');
  assert.equal(reads.length, 0);
  await assert.rejects(compare(''), /discovery/);
  results.paired = { id: sn.toLowerCase(), address: host, port: '1502', txt: { serial: sn } };
  assert.equal((await compare('')).systemPvW,0);
  await assert.rejects(compare(null), /invalid/);
  results.duplicate = results.paired;
  await assert.rejects(compare(''), /discovery/);
  await compare(host);
  assert.deepEqual(reads, [[host, sn, undefined, 1502], [host, sn]]);
});

test('reject implausible watts per field, including 167 MW, without treating missing solar as zero', async t => {
  for (const pv of [167000000, -2, NaN, Infinity, 0]) {
    const h = await exchange(t, (socket, frame, stage) => {
      if (stage === 2) {
        frame.writeFloatBE(-167000000, 9); frame.writeFloatBE(pv, 13); frame.writeFloatBE(167000000, 17);
      }
      socket.write(frame);
    });
    const sample = await h.run();
    assert.equal(sample.systemGridW, null);
    assert.equal(sample.systemPvW, pv === 0 ? 0 : null);
    assert.equal(sample.systemBatteryW, null);
    assert.equal(sample.systemSoc, 0);
    assert.equal(h.requests.length, 2);
  }
});

test('only explicit daylight snapshots request two words at 0x08D0 after a verified identity', async t => {
  for (const serial of [sn, 'ES22SYNTHETIC001']) {
    const h = await exchange(t, (socket, frame) => socket.write(frame), serial, 502, true);
    const sample = await h.run();
    assert.equal(sample.solarKwh, 12.125);
    assert.ok(sample.totalReceivedAt >= sample.receivedAt);
    assert.deepEqual(h.requests[2], [0,3,0,0,0,6,1,3,0xa5,0x11,0,2]);
    assert.equal(h.requests.length, 3);
  }
  const h = await exchange(t, (socket, frame) => { frame.write('ES22', 9); socket.end(frame); }, sn, 502, true);
  await assert.rejects(h.run(), /identity/);
  assert.equal(h.requests.length, 1);
});

test('the live Repair handlers compare one matched system, reject concurrent reads and keep the daylight start per session', async t => {
  const Driver = loadSystemDriver();
  const reader = require('../.homeybuild/lib/stream5000LocalComparison');
  let now = 100000, release;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  t.mock.method(reader, 'readLocalStream5000', async (...args) => {
    calls.push(args);
    if (calls.length === 1) await new Promise(resolve => { release = resolve; });
    return { receivedAt: now, systemPvW: 1000, systemSoc: 0, systemGridW: 0, systemBatteryW: 0,
      totalReceivedAt: now, solarKwh: now === 100000 ? 1 : 1.5 };
  });
  const driver = new Driver();
  const scope = {};
  const solar = { getSolarComparison: address => {
    assert.equal(address, sn);
    const first = now === 100000;
    return { main: sn, watts: 1000, scope, tileKwh: first ? 2 : 2.5, wh: first ? 2000 : 2500,
      receivedAt: now, samples: first ? 1 : 61, coveredMs: now - 100000 };
  } };
  const device = { getData: () => ({ sn }), getComparisonReadings: () => ({ systemSoc: { value: 0, receivedAt: now } }) };
  driver.homey = {
    settings: { get: () => null },
    drivers: { getDriver: id => ({ getDevices: () => id === 'stream_5000_solar' ? [solar] : [] }) },
    app: { latestStream5000Report: address => ({ main: address, fields: { systemPvW: { value: 990, receivedAt: now } } }) },
  };
  const open = async () => {
    const handlers = {};
    await driver.onRepair({ setHandler: (id, handler) => { handlers[id] = handler; } }, device);
    return handlers;
  };
  const a = await open(), b = await open();
  const pending = a.compare_local_readings(host);
  await assert.rejects(b.compare_solar_endpoint({ phase: 'start', address: host }), /busy/);
  release();
  const reading = await pending;
  assert.equal(reading.solar.systemPvW.delta, 0);
  assert.equal(reading.cloud.systemPvW.delta, -10);
  assert.equal(reading.app.systemSoc.value, 0);
  assert.equal(reading.solarKwh, undefined);
  assert.deepEqual(calls, [[host, sn]]);
  await assert.rejects(a.compare_solar_endpoint({ phase: 'retry', address: host }), /invalid/);
  const snapshot = (h, phase) => h.compare_solar_endpoint({ phase, address: host });
  assert.equal((await snapshot(a, 'start')).status, 'started');
  now += 1800000;
  assert.equal((await snapshot(b, 'finish')).status, 'unknown');
  const result = await snapshot(a, 'finish');
  assert.equal(result.status, 'measured');
  assert.equal(result.localWh, 500);
  assert.equal(result.homeyWh, 500);
  assert.deepEqual(calls.slice(1), Array(3).fill([host, sn, undefined, undefined, true]));
});

test('a rejected discovery reply cannot seed a Solar interval in Repair', async t => {
  const Driver = loadSystemDriver();
  const driver = new Driver();
  const reader = require('../.homeybuild/lib/stream5000LocalComparison');
  const service = { id: sn, address: host, port: 502, txt: { serial: sn } };
  const scope = {};
  let now = 100000, move = true;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(reader, 'readLocalStream5000', async () => {
    if (move) { service.port = 1502; move = false; }
    return { receivedAt: now, systemPvW: 1000, totalReceivedAt: now, solarKwh: (now - 100000) / 3600000 + 1 };
  });
  const solar = { getSolarComparison: () => ({
    main: sn, watts: 1000, scope, tileKwh: (now - 100000) / 3600000 + 2,
    wh: (now - 100000) / 3600 + 2000, receivedAt: now,
    samples: (now - 100000) / 30000 + 1, coveredMs: now - 100000,
  }) };
  driver.homey = {
    settings: { get: () => null },
    discovery: { getStrategy: () => ({ getDiscoveryResults: () => ({ service }) }) },
    drivers: { getDriver: id => ({ getDevices: () => id === 'stream_5000_solar' ? [solar] : [] }) },
  };
  const handlers = {};
  await driver.onRepair({ setHandler: (id, fn) => { handlers[id] = fn; } }, { getData: () => ({ sn }) });
  const snapshot = phase => handlers.compare_solar_endpoint({ phase, address: '' });
  await assert.rejects(snapshot('start'), /discovery/);
  now += 1800000;
  assert.equal((await snapshot('finish')).status, 'unknown');
  assert.equal((await snapshot('start')).status, 'started');
  now += 1800000;
  const result = await snapshot('finish');
  assert.equal(result.status, 'measured');
  assert.equal(result.homeyWh, 500);
  assert.equal(result.localWh, 500);
});

test('automatic comparison discards a changed pairing and sanitises unexpected failures', async () => {
  const Driver = loadSystemDriver();
  const driver = new Driver();
  driver.homey = { settings: { get: () => null } };
  const handlers = new Map();
  let serial = sn, fail = false;
  await driver.onRepair({ setHandler: (name, fn) => handlers.set(name, fn) }, {
    getData: () => ({ sn: serial }),
    async compareLocalSystem() {
      if (fail) throw Error('private address, raw diagnostic or serial');
      serial = 'ES21SYNTHETIC002';
      return { systemBatteryW: 300 };
    },
  });
  const read = handlers.get('compare_local_readings');
  await assert.rejects(read(''), { message: 'unavailable' });
  fail = true;
  await assert.rejects(read(''), { message: 'unavailable' });
});

test('a corrupted power or energy response after a valid identity cannot produce a partial comparison',async t=>{
  for(const badStage of [2,3])for(const byte of [0,1,2,3,4,5,6,7,8]){
    const h=await exchange(t,(socket,frame,stage)=>{
      if(stage!==badStage)return socket.write(frame);
      frame[byte]^=1;
      socket.end(frame);
    },sn,502,true);
    await assert.rejects(h.run(),/protocol|unavailable/);
    assert.equal(h.requests.length,badStage);
    assert.ok(h.requests.every(req=>req[7]===3));
  }
});

test('a late socket event cannot bypass the explicit comparison deadline when timers are queued', async t => {
  let time = 100000;
  t.mock.method(Date, 'now', () => time);
  for (const stage of [1, 2]) {
    const h = await exchange(t, (socket, frame, n) => {
      if (n === stage) time += 4000;
      socket.write(frame);
    });
    await assert.rejects(h.run(), /timeout/);
    assert.equal(h.requests.length, stage);
  }
});
