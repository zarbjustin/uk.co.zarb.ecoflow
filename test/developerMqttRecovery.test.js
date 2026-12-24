'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { Duplex } = require('node:stream');
const mqtt = require('mqtt');
const packets = require('mqtt-packet');
const { EcoFlowClient } = require('../.homeybuild/lib/EcoFlowClient');
const { createSupportSnapshot } = require('../.homeybuild/lib/supportSnapshot');
const sn = 'ES21SYNTHETIC';
const topic = kind => '/open/example/' + sn + '/' + kind;
const settle = async () => {
  for (let n = 0; n < 6; n++) await new Promise(resolve => setImmediate(resolve));
};

let connect;
let EcoFlowMqtt;
const originalLoad = Module._load;
try {
  Module._load = function (name, ...args) {
    if (name === 'mqtt') return { connect: (...options) => connect(...options) };
    return originalLoad.call(this, name, ...args);
  };
  EcoFlowMqtt = require('../.homeybuild/lib/EcoFlowMqtt').EcoFlowMqtt;
} finally { Module._load = originalLoad; }

// Real locked client and MQTT 5 packets. The duplex and timers are local to this test.
async function rig(t) {
  const timers = new Set();
  const realTimeout = global.setTimeout, realClear = global.clearTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    if (![100, 200, 400, 800, 1600, 3200, 5000, 10000, 20000, 40000, 80000, 160000, 300000].includes(ms)) {
      return realTimeout(fn, ms, ...args);
    }
    const timer = { fn, ms };
    timers.add(timer);
    return timer;
  });
  t.mock.method(global, 'clearTimeout', timer => { if (!timers.delete(timer)) realClear(timer); });
  t.mock.method(EcoFlowClient.prototype, 'getCertification', async () => ({
    protocol: 'mqtts', url: 'mqtt-e.ecoflow.com', port: 8883, certificateAccount: 'example', certificatePassword: 'fake',
  }));
  const sockets = [], log = [];
  connect = (_, options) => {
    const parser = packets.parser({ protocolVersion: 5 });
    const wire = new Duplex({ read() {}, write(chunk, encoding, done) { parser.parse(chunk); done(); } });
    const reply = packet => queueMicrotask(() => {
      if (!wire.destroyed) wire.push(packets.generate(packet, { protocolVersion: 5 }));
    });
    const requests = [];
    parser.on('packet', packet => {
      if (packet.cmd === 'connect') reply({ cmd: 'connack', reasonCode: 0, sessionPresent: false });
      if (packet.cmd === 'subscribe') requests.push(packet);
      if (packet.cmd === 'disconnect') wire.push(null);
    });
    const client = new mqtt.MqttClient(() => wire, options);
    sockets.push({ wire, client, requests, reply });
    return client;
  };
  const broker = new EcoFlowMqtt({ accessKey: 'fake', secretKey: 'fake', log: (...args) => log.push(args) });
  t.after(async () => {
    await broker.end();
    for (const s of sockets) s.wire.destroy();
  });
  await broker.connect();
  const socket = () => sockets.at(-1);
  const requests = kind => socket().requests.filter(r => r.subscriptions[0].topic === topic(kind));
  const route = kind => broker.subscriptions.get(topic(kind));
  async function fire(kind, ms) {
    const timer = route(kind)?.timer;
    assert.ok(timers.delete(timer), 'expected a live ' + kind + ' timer');
    if (ms) assert.equal(timer.ms, ms);
    timer.fn();
    await settle();
  }
  async function ready() {
    await settle();
    for (const kind of ['quota', 'status']) {
      if (route(kind)?.state === 'waiting') await fire(kind);
    }
  }
  async function ack(kind, qos = 0, id = requests(kind).at(-1).messageId) {
    socket().reply({ cmd: 'suback', messageId: id, granted: [qos] });
    await settle();
  }
  return { broker, socket, sockets, requests, route, timers, fire, ready, ack, log };
}

test('Developer broker denial retries only the affected topic and delivers once to each subscriber', async t => {
  const r = await rig(t);
  let frames = 0;
  const first = () => frames++;
  r.broker.subscribe(sn, first);
  r.broker.subscribe(sn, first);
  r.broker.subscribe(sn, () => frames++);
  await r.ready();
  await r.ack('status');
  await r.ack('quota', 0x87);
  assert.equal(r.route('quota').state, 'denied');
  await r.fire('quota', 5000);
  assert.equal(r.requests('quota').length, 2);
  assert.equal(r.requests('status').length, 1);
  await r.ack('quota');
  assert.equal(r.timers.size, 0);
  assert.equal(frames, 0);
  assert.equal(r.broker.getDeliveryDiagnostics(sn).quota.receiptAgeSec, null);
  r.socket().reply({ cmd: 'publish', topic: topic('quota'), qos: 0, retain: false, dup: false,
    payload: Buffer.from('{"sysEnergyStreamReport-pvPwr":0}') });
  await settle();
  assert.equal(frames, 2);
  assert.equal(r.broker.getDeliveryDiagnostics(sn).quota.receiptAgeSec, 0);
  assert.equal(r.sockets.length, 1);
  assert.ok(!JSON.stringify(r.log).includes(sn));
});

test('missing SUBACKs stay bounded and final removal fences a late grant from a new owner', async t => {
  const r = await rig(t);
  const cb = () => {};
  r.broker.subscribe(sn, cb);
  await r.ready();
  await r.ack('status');
  const former = r.requests('quota')[0].messageId;
  for (const delay of [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000]) {
    await r.fire('quota', 10000);
    assert.equal(r.route('quota').state, 'timed_out');
    await r.fire('quota', delay);
    assert.equal(Object.keys(r.socket().client.outgoing).length, 1);
    assert.equal(r.timers.size, 1);
  }
  r.broker.unsubscribe(sn, cb);
  assert.equal(r.timers.size, 0);
  assert.equal(Object.keys(r.socket().client.outgoing).length, 0);
  r.broker.subscribe(sn, cb);
  await r.ready();
  assert.notEqual(r.requests('quota').at(-1).messageId, former);
  await r.ack('quota', 0, former);
  assert.equal(r.route('quota').state, 'pending');
  await r.ack('quota');
  await r.ack('status');
  assert.equal(r.route('quota').state, 'active');
});

test('persistent permission denial stops retrying until reconnection and shutdown cancels pending work', async t => {
  const r = await rig(t);
  r.broker.subscribe(sn, () => {});
  await r.ready();
  await r.ack('quota');
  await r.ack('status', 0x87);
  await r.fire('status', 5000);
  await r.ack('status', 0x87);
  assert.equal(r.timers.size, 0);
  assert.equal(r.route('status').state, 'denied');
  assert.equal(r.route('quota').state, 'active');
  await r.broker.reconnect();
  await r.ready();
  assert.equal(r.requests('status').length, 1);
  await r.ack('quota', 0x80);
  assert.equal(r.route('quota').state, 'rejected');
  const late = r.route('quota').timer;
  await r.broker.end();
  late.fn();
  assert.equal(r.timers.size, 0);
  assert.equal(r.broker.subscriptions.size, 0);
});

test('Developer support evidence includes no device names, topics, secrets, raw errors or arbitrary fields', () => {
  const device = { getData: () => ({ sn }), getStoreValue: name => name === 'solarSystemMain' ? 'verified-main' : null };
  const report = createSupportSnapshot({
    drivers: { getDriver: id => ({ getDevices: () => id === 'stream_5000_solar' ? [device] : [] }) },
    app: { getDeveloperDelivery: main => {
      assert.equal(main, 'verified-main');
      return { connected: true, topic: sn, status: { state: 'private error' },
        quota: { state: 'timed_out', failures: 1, receiptAgeSec: null, secret: sn } };
    } },
  });
  assert.deepEqual(report.developerDelivery, [{ driverId: 'stream_5000_solar', deviceIndex: 0, connected: true,
    quota: { state: 'timed_out', failures: 1, receiptAgeSec: null }, status: null }]);
});

test('synchronous failure, malformed grants and rotated credentials never promote an obsolete attempt', async t => {
  const r = await rig(t);
  const client = r.socket().client;
  const oldSubscribe = client.subscribe.bind(client);
  const late = [];
  t.mock.method(client, 'subscribe', (name, options, cb) => {
    if (name !== topic('quota')) return oldSubscribe(name, options, cb);
    if (!late.length) {
      late.push(cb);
      throw Error('synthetic write failure');
    }
    late.push(cb);
    cb(null, [{ topic: topic('status'), qos: 0 }]);
  });
  r.broker.subscribe(sn, () => {});
  await r.ready();
  await r.ack('status');
  assert.equal(r.route('quota').state, 'rejected');
  await r.fire('quota', 5000);
  assert.equal(r.route('quota').failures, 2);
  const timer = r.route('quota').timer;
  r.broker.updateOptions({ accessKey: 'next', secretKey: 'fake' });
  await r.broker.reconnect();
  await r.ready();
  for (const grant of late) grant(null, [{ topic: topic('quota'), qos: 0 }]);
  timer.fn();
  assert.equal(r.requests('quota').length, 1);
  assert.equal(r.route('quota').state, 'pending');
  await r.ack('quota');
  await r.ack('status');
  assert.equal(r.timers.size, 0);
});

test('support evidence follows realtime sources and omits legacy app-account Solar', () => {
  const dev = (id, store) => ({ getData: () => ({ sn: id }), getStoreValue: key => store[key] });
  const devices = {
    smartmeter: [dev('meter', { sourceSn: 'rest-host' })],
    stream_solar: [dev('unit', { mainSn: 'original-main' }), dev('converted', { mainSn: 'old', originalSolarBinding: { main: 'active' } })],
    stream_micro: [dev('micro', {})],
    stream_5000_solar: [dev('legacy', {}), { ...dev('anchor', { solarSystemMain: 'system-main' }),
      getSystemSolarDiagnostics: () => ({ listenerRegistered: true, sourceCheckAgeSec: 10, lastPvAgeSec: 5, raw: sn }) }],
  };
  const routes = [];
  const report = createSupportSnapshot({
    drivers: { getDriver: id => ({ getDevices: () => devices[id] || [] }) },
    app: { getDeveloperDelivery: id => { routes.push(id); return null; } },
  });
  assert.deepEqual(routes.sort(), ['active', 'meter', 'micro', 'original-main', 'system-main']);
  assert.deepEqual(report.developerDelivery[0], {
    driverId: 'stream_5000_solar', deviceIndex: 1, connected: false, quota: null, status: null,
    listenerRegistered: true, sourceCheckAgeSec: 10, lastPvAgeSec: 5,
  });
});

test('an initial certificate outage keeps one-time device registrations for the scheduled recovery', async t => {
  const r = await rig(t);
  await r.broker.end();
  let App;
  try {
    Module._load = function (name, ...args) {
      if (name === 'homey') return { App: class {} };
      return originalLoad.call(this, name, ...args);
    };
    App = require('../.homeybuild/app');
  } finally { Module._load = originalLoad; }
  const app = new App();
  app.homey = { settings: { get: k => ({ accessKey: 'fake', secretKey: 'fake' })[k] } };
  app.log = () => {};
  app.error = () => {};
  t.after(() => app.mqtt?.end());
  t.mock.method(Math, 'random', () => 0);
  const cert = EcoFlowClient.prototype.getCertification.mock;
  cert.mockImplementationOnce(async () => { throw Error('temporary'); });
  let received = 0;
  const first = () => received++;
  assert.equal(await app.subscribeRealtime(sn, first), true);
  const retry = app.mqtt.reconnectTimer;
  assert.equal(retry.ms, 5000);
  assert.equal(await app.subscribeRealtime(sn, () => received++), true);
  assert.equal(app.mqtt.reconnectTimer, retry);
  assert.equal(r.sockets.length, 1, 'joining during backoff must not open another session');
  app.unsubscribeRealtime(sn, first);
  r.timers.delete(retry);
  retry.fn();
  await settle();
  assert.equal(r.sockets.length, 2);
  for (const kind of ['quota', 'status']) {
    const route = app.mqtt.subscriptions.get(topic(kind));
    if (route.state === 'waiting') {
      r.timers.delete(route.timer);
      route.timer.fn();
      await settle();
    }
    assert.equal(r.requests(kind).length, 1);
    await r.ack(kind);
  }
  r.socket().reply({ cmd: 'publish', topic: topic('quota'), qos: 0, retain: false, dup: false,
    payload: Buffer.from('{"sysEnergyStreamReport-pvPwr":450}') });
  await settle();
  assert.equal(received, 1);
  assert.equal(app.getDeveloperDelivery(sn).quota.state, 'active');
  assert.equal(r.timers.size, 0);
});

test('a status frame without a status cannot clear Solar or refresh its delivery evidence', async t => {
  const r = await rig(t);
  const online = [];
  r.broker.subscribe(sn, () => {}, state => online.push(state));
  await r.ready();
  await r.ack('status');
  await r.ack('quota');
  const send = async data => {
    r.socket().reply({ cmd: 'publish', topic: topic('status'), qos: 0, retain: false, dup: false,
      payload: Buffer.from(JSON.stringify(data)) });
    await settle();
  };
  await send({ params: {} });
  await send({ status: null });
  assert.deepEqual(online, []);
  assert.equal(r.broker.getDeliveryDiagnostics(sn).status.receiptAgeSec, null);
  await send({ params: { status: 0 } });
  await send({ status: 1 });
  assert.deepEqual(online, [false, true]);
  assert.equal(r.broker.getDeliveryDiagnostics(sn).quota.receiptAgeSec, null);
});

test('Solar support follows the verified reporter and never borrows the retired main subscription', () => {
  const routes = [];
  const tile = main => ({
    getData: () => ({ sn: 'paired-anchor' }),
    getStoreValue: key => key === 'mainSn' ? 'retired-host' : undefined,
    getOriginalSolarReporter: () => main,
  });
  const report = createSupportSnapshot({
    drivers: { getDriver: id => ({ getDevices: () => id === 'stream_solar' ? [tile('new-main'), tile(undefined)] : [] }) },
    app: { getDeveloperDelivery: id => { routes.push(id); return { connected: true }; } },
  });
  assert.deepEqual(routes, ['new-main']);
  assert.equal(report.developerDelivery.length, 1);
  assert.equal(report.developerDelivery[0].connected, true);
  assert.doesNotMatch(JSON.stringify(report.developerDelivery), /new-main|retired-host|paired-anchor/);
});

test('only exact TLS developer brokers receive the certificate and errors stay private', async t => {
  const r = await rig(t);
  const valid = { protocol: 'mqtts', url: 'mqtt.ecoflow.com', port: '8883', certificateAccount: 'example', certificatePassword: 'fake' };
  const cert = EcoFlowClient.prototype.getCertification.mock;
  for (const value of [null, {}, ...[
    { protocol: 'mqtt' }, { protocol: 'ws' }, { url: 'mqtt.ecoflow.com.example.invalid' },
    { url: 'mqtt-e.ecoflow.com@invalid' }, { url: ['mqtt.ecoflow.com'] }, { port: '8883/' }, { port: 1883 },
    { certificateAccount: 'test/#' }, { certificateAccount: 1 }, { certificatePassword: [] }, { certificatePassword: ' ' },
  ].map(patch => ({ ...valid, ...patch }))]) {
    cert.mockImplementationOnce(async () => value);
    const broker = new EcoFlowMqtt({ accessKey: 'fake', secretKey: 'fake' });
    try {
      await assert.rejects(broker.connect(), /Invalid developer MQTT certification/);
      assert.equal(broker.account, '');
      assert.equal(r.sockets.length, 1);
    } finally { await broker.end(); }
  }
  cert.mockImplementationOnce(async () => valid);
  await r.broker.reconnect();
  assert.equal(r.socket().client.options.rejectUnauthorized, true);
  r.socket().client.emit('error', new Error('PRIVATE BROKER MESSAGE'));
  assert.doesNotMatch(JSON.stringify(r.log), /PRIVATE/);
});

test('revocation during certification aborts the old HTTP request and ignores late credentials', async t => {
  const r = await rig(t);
  let signal; let release;
  EcoFlowClient.prototype.getCertification.mock.mockImplementationOnce(s => {
    signal = s;
    return new Promise(resolve => { release = resolve; });
  });
  const broker = new EcoFlowMqtt({ accessKey: 'fake', secretKey: 'fake' });
  const connecting = broker.connect();
  const done = broker.end();
  release({ protocol: 'mqtts', url: 'mqtt.ecoflow.com', port: '8883', certificateAccount: 'example', certificatePassword: 'fake' });
  await assert.rejects(connecting);
  await done;
  assert.equal(signal?.aborted, true);
  assert.equal(r.sockets.length, 1);
  assert.equal(broker.recovering, false);
  await assert.rejects(broker.connect(), /ended/);
});

test('developer delivery is limited to the current account and exact registered route', async t => {
  const r = await rig(t);
  let count = 0;
  r.broker.subscribe(sn, () => count++);
  await r.ready(); await r.ack('quota');
  for (const target of [topic('quota').replace('example', 'retired'), topic('quota') + '/extra',
    topic('quota').replace('/open/', '/other/')]) {
    r.socket().client.emit('message', target, Buffer.from('{"w":1}'));
  }
  assert.equal(count, 0);
  r.socket().client.emit('message', topic('quota'), Buffer.from('{"w":1}'));
  assert.equal(count, 1);
});

test('repeated reconnects fence abandoned retry timers and retain just the live topics',async t=>{
  const r=await rig(t);
  const listener=()=>{};
  r.broker.subscribe(sn,listener);
  for(let n=0;n<32;n++){
    await r.ready();
    await r.ack('status');
    await r.ack('quota',0x87);
    const obsolete=r.route('quota').timer;
    assert.ok(obsolete);
    await r.broker.reconnect();
    await r.ready();
    obsolete.fn();await settle();
    assert.equal(r.requests('quota').length,1);
    assert.equal(r.requests('status').length,1);
    assert.equal(r.broker.subscriptions.size,2);
    assert.ok(!r.timers.has(obsolete));
    assert.ok(r.timers.size<=2);
  }
  await r.ack('quota');await r.ack('status');
  r.broker.unsubscribe(sn,listener);
  await r.broker.end();
  assert.equal(r.broker.subscriptions.size,0);
  assert.equal(r.timers.size,0);
});
