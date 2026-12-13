'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Socket, createServer, createConnection } = require('node:net');
const { once } = require('node:events');
const { readLocalStream5000, discoveredBatteryEndpoint } = require('../.homeybuild/lib/stream5000LocalComparison');

const sn = 'ES21SYNTHETIC001';
const host = '192.168.1.5';
async function exchange(t, reply, serial = sn, port = 502) {
  const requests = [];
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.on('data', data => {
      requests.push([...data]);
      const stage = requests.length;
      const body = Buffer.alloc(stage === 1 ? 16 : 14);
      if (stage === 1) body.write(serial);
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
  }, port);
  return { run, requests };
}
test('one explicit comparison reads paired identity then system telemetry, preserving signed and zero values', async t => {
  for (const serial of [sn, 'ES22SYNTHETIC001']) {
    const h = await exchange(t, (socket, frame) => {
      socket.write(frame.subarray(0, 5)); setImmediate(() => socket.write(frame.subarray(5)));
    }, serial);
    const sample = await h.run();
    assert.deepEqual(sample, { systemGridW: -311.5, systemBatteryW: 210.25, systemSoc: 0, receivedAt: sample.receivedAt });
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

test('Repair resolves only the paired service on an explicit blank-address request and preserves manual access', async t => {
  const Module = require('node:module');
  const original = Module._load;
  let Driver;
  try {
    Module._load = function load(name, ...args) {
      return name === 'homey' ? { Driver: class {} } : original.call(this, name, ...args);
    };
    Driver = require('../.homeybuild/drivers/stream_5000_system/driver.js');
  } finally { Module._load = original; }
  const reader = require('../.homeybuild/lib/stream5000LocalComparison');
  const reads = [];
  t.mock.method(reader, 'readLocalStream5000', async (...args) => { reads.push(args); });
  const driver = new Driver();
  const handlers = new Map();
  const results = { other: { id: 'ES22SYNTHETIC001', address: host, port: 502, txt: { serial: 'ES22SYNTHETIC001' } } };
  driver.homey = { settings: { get: () => null }, discovery: { getStrategy(id) {
    assert.equal(id, 'stream5000_local');
    return { getDiscoveryResults: () => results };
  } } };
  const session = { setHandler: (id, fn) => handlers.set(id, fn) };
  await driver.onRepair(session, { getData: () => ({ sn }) });
  const compare = handlers.get('compare_local_readings');
  assert.equal(reads.length, 0);
  await assert.rejects(compare(''), /discovery/);
  results.paired = { id: sn.toLowerCase(), address: host, port: '1502', txt: { serial: sn } };
  await compare('');
  results.duplicate = results.paired;
  await assert.rejects(compare(''), /discovery/);
  await compare(host);
  assert.deepEqual(reads, [[host, sn, undefined, 1502], [host, sn]]);
});
