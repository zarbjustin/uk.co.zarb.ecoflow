'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EcoFlowClient } = require('../.homeybuild/lib/EcoFlowClient');
const { registerCredentialHandlers } = require('../.homeybuild/lib/pairing');
const api = require('../.homeybuild/api');
const keys = { accessKey: 'TEST-ACCESS', secretKey: 'TEST-SECRET', host: 'https://api-e.ecoflow.com/' };
const old = { accessKey: 'original', secretKey: 'original-secret', host: 'https://api.ecoflow.com', mqtt_enabled: true };
const item = { name: 'Example', data: { sn: 'SYNTHETIC', outlet: 1 }, store: { mainSn: 'SYNTHETIC' } };
function fixture(values = {}) {
  const store = { ...values };
  const writes = [];
  const homey = { settings: {
    get: key => store[key],
    set(key, value) { store[key] = value; writes.push({ ...store }); },
    unset(key) { delete store[key]; writes.push({ ...store }); },
  } };
  const call = body => api.developerConnection({ homey, body });
  const start = (list = async () => [structuredClone(item)], beforeAdd) => {
    const handlers = {};
    const account = registerCredentialHandlers({ homey, id: 'stream_socket' },
      { setHandler(key, handler) { handlers[key] = handler; } });
    account.bind(list, beforeAdd);
    return { ...handlers, account };
  };
  return { store, writes, homey, call, start, status: () => call({ action: 'status' }) };
}

test('only an offered unit and outlet can commit the first developer account', async t => {
  t.mock.method(EcoFlowClient.prototype, 'getDeviceList', async () => []);
  const f = fixture(); const p = f.start();
  await p.login(keys);
  assert.ok(p.account.pendingClient());
  await assert.rejects(p.add_device(item));
  const [offer] = await p.list_devices();
  offer.data.outlet = 2;
  await assert.rejects(p.add_device(offer));
  await assert.rejects(p.add_device({ ...item, store: { mainSn: 'unlisted' } }));
  assert.deepEqual(f.writes, []);
  await p.add_device(item);
  assert.deepEqual(f.store, { ...keys, host: 'https://api-e.ecoflow.com' });
  assert.equal(p.account.pendingClient(), undefined);
  await assert.rejects(p.add_device(item));
  await assert.rejects(f.start().login(keys));
  assert.equal(f.writes.length, 3);
});

test('empty discovery, cancelled sessions and delayed sign-in cannot persist credentials', async t => {
  let resolve;
  const list = t.mock.method(EcoFlowClient.prototype, 'getDeviceList', async () => []);
  const f = fixture(); const p = f.start(async () => []);
  await p.login(keys);
  assert.deepEqual(await p.list_devices(), []);
  await assert.rejects(p.add_device(item));
  await p.disconnect();
  assert.equal(p.account.pendingClient(), undefined);
  await assert.rejects(p.list_devices());
  list.mock.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const q = f.start();
  const login = q.login(keys);
  await q.disconnect(); resolve([]);
  await assert.rejects(login, /expired/);
  assert.deepEqual(f.writes, []);
});

test('a fresher login, relist, cancellation or competing device add wins over an in-flight add', async t => {
  t.mock.method(EcoFlowClient.prototype, 'getDeviceList', async () => []);
  for (const action of ['login', 'list_devices', 'disconnect', 'competitor']) {
    const f = fixture();
    let release;
    const p = f.start(undefined, () => new Promise(resolve => { release = resolve; }));
    await p.login(keys); await p.list_devices();
    const add = p.add_device(item);
    if (action === 'competitor') {
      const other = f.start();
      await other.login({ ...keys, accessKey: 'other' });
      await other.list_devices();
      await other.add_device(item);
    } else await p[action](keys);
    release();
    await assert.rejects(add, /expired/);
    assert.equal(f.store.accessKey, action === 'competitor' ? 'other' : undefined);
  }
});

test('developer status, realtime only change and confirmed disconnect are isolated from app sign-in', async () => {
  const f = fixture({ ...old, appAuthPassword: 'separate-password', counter: 123 });
  const first = await f.status();
  assert.doesNotMatch(JSON.stringify(first), /original|password|accessKey|secretKey/i);
  for (const body of [null, [], {}, { action: 'disconnect', confirm: true }, { action: 'disconnect', revision: first.revision, confirm: 1 },
    { action: 'realtime', mqtt: 'false', revision: first.revision }, { action: 'realtime', mqtt: false, revision: first.revision, secretKey: 'test' }]) {
    await assert.rejects(f.call(body));
  }
  assert.equal(f.writes.length, 0);
  const next = await f.call({ action: 'realtime', mqtt: false, revision: first.revision });
  assert.equal(f.store.secretKey, old.secretKey);
  assert.equal(f.writes.length, 1);
  await assert.rejects(f.call({ action: 'disconnect', confirm: true, revision: first.revision }));
  const final = await f.call({ action: 'disconnect', confirm: true, revision: next.revision });
  assert.equal(final.configured, false);
  assert.deepEqual(f.store, { appAuthPassword: 'separate-password', counter: 123, mqtt_enabled: false });
});

test('every interrupted storage step restores the old account without a mixed credential pair', async t => {
  t.mock.method(EcoFlowClient.prototype, 'getDeviceList', async () => []);
  for (let at = 1; at <= 5; at++) {
    const f = fixture(old);
    const { revision } = await f.status();
    let step = 0;
    for (const op of ['set', 'unset']) {
      const original = f.homey.settings[op];
      f.homey.settings[op] = (...args) => {
        original(...args);
        if (++step === at) throw Error('PRIVATE');
      };
    }
    await assert.rejects(f.call({ action: 'replace', revision, mqtt: false, ...keys }), e => !e.message.includes('PRIVATE'));
    assert.deepEqual(f.store, old);
    for (const state of f.writes) {
      if (state.secretKey === old.secretKey) assert.equal(state.accessKey, old.accessKey);
      if (state.secretKey === keys.secretKey) assert.equal(state.accessKey, keys.accessKey);
    }
  }
});

test('late validation cannot undo disconnect, malformed or incomplete pairs fail before network', async t => {
  let release;
  const list = t.mock.method(EcoFlowClient.prototype, 'getDeviceList', () => new Promise(resolve => { release = resolve; }));
  const f = fixture(old);
  const { revision } = await f.status();
  const replacement = { action: 'replace', revision, mqtt: false, ...keys };
  for (const patch of [{ secretKey: '' }, { host: 'https://invalid.example' }, { accessKey: {} }, { secretKey: 'bad\n' }]) {
    await assert.rejects(f.call({ ...replacement, ...patch }));
  }
  assert.equal(list.mock.callCount(), 0);
  const saving = f.call(replacement);
  await f.call({ action: 'disconnect', confirm: true, revision });
  release([]);
  await assert.rejects(saving);
  assert.equal((await f.status()).present, false);
});

test('an old settings page cannot disconnect an account after an intervening change and restoration', async () => {
  const f = fixture(old);
  const { revision } = await f.status();
  const disabled = await f.call({ action: 'realtime', mqtt: false, revision });
  await f.call({ action: 'realtime', mqtt: true, revision: disabled.revision });
  await assert.rejects(f.call({ action: 'disconnect', revision, confirm: true }));
  assert.deepEqual(f.store, old);
});

test('validation endpoint stays read only, emits fixed errors and requires a complete pair', async t => {
  const f = fixture(old);
  t.mock.method(EcoFlowClient.prototype, 'getDeviceList', async () => { throw Error('PRIVATE'); });
  for (const body of [null, {}, keys]) {
    await assert.rejects(api.validateCredentials({ homey: f.homey, body }), e => !e.message.includes('PRIVATE'));
  }
  assert.deepEqual(f.writes, []);
});

test('both account endpoints require Homey authentication and have no public override', () => {
  for (const manifest of [require('../app.json'), require('../.homeycompose/app.json')]) {
    for (const name of ['developerConnection', 'validateCredentials']) {
      assert.equal(manifest.api[name].method, 'POST');
      assert.notEqual(manifest.api[name].public, true);
    }
  }
});
