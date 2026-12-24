'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const A = 'BK61SYNTHETICOLD';
const B = 'BK61SYNTHETICMAIN';
const C = 'BK61SYNTHETICOTHER';
const originalLoad = Module._load;
let Driver;
try {
  Module._load = function load(request, ...args) {
    if (request === 'homey') return { Driver: class { getDevices() { return this.existing; } } };
    if (request === '../../lib/pairing') return {
      registerCredentialHandlers(_driver, session) { return { pendingClient: () => undefined, bind: list => session.setHandler('list_devices', list) }; },
      clientFromSettings: driver => driver.client,
    };
    return originalLoad.call(this, request, ...args);
  };
  Driver = require('../.homeybuild/drivers/stream/driver');
} finally { Module._load = originalLoad; }

async function harness(existing = []) {
  const driver = new Driver(); driver.existing = existing;
  driver.client = {
    getDeviceList: async () => [{ sn: B, deviceName: 'Synthetic battery' }],
    getMainSn: async () => B,
    getQuotaAll: async () => ({}),
  };
  driver.homey = { drivers: { getDriver: id => id === 'stream' ? driver : { getDevices: () => [] } } };
  const handlers = {};
  await driver.onPair({ setHandler: (name, fn) => { handlers[name] = fn; } });
  return { driver, list: handlers.list_devices };
}

test('aggregate pairing excludes the verified active source of an existing immutable identity', async () => {
  const existing = { getData: () => ({ sn: A }), getAggregateSourceSn: () => B };
  const h = await harness([existing]);
  await assert.rejects(h.list(), /existing Home Battery/);
  assert.equal(existing.getData().sn, A);
});

test('aggregate pairing retains distinct installations and fails closed on unavailable aggregate inventory', async () => {
  const h = await harness([{ getData: () => ({ sn: A }), getAggregateSourceSn: () => C }]);
  assert.equal((await h.list())[0].data.sn, B);
  h.driver.homey.drivers.getDriver = () => { throw Error('synthetic unavailable inventory'); };
  await assert.rejects(h.list(), /inventory/i);
});

test('original pairing distinguishes AC 5000, Developer API denial and missing positive model evidence', async () => {
  const { EcoFlowApiError } = require('../.homeybuild/lib/EcoFlowClient');
  const h = await harness();
  h.driver.client.getDeviceList = async () => [{ sn: 'ES22SYNTHETIC' }];
  h.driver.client.getQuotaAll = async () => assert.fail('wrong protocol');
  await assert.rejects(h.list(), /5000.*EcoFlow app/i);
  h.driver.client.getDeviceList = async () => [{ sn: 'BK61SYNTHETIC' }];
  h.driver.client.getQuotaAll = async () => { throw new EcoFlowApiError('1006', 'private'); };
  await assert.rejects(h.list(), e => /1006.*Developer/i.test(e.message) && !e.message.includes('private'));
  h.driver.client.getDeviceList = async () => [{ sn: 'ZZ99SYNTHETIC', productName: 'STREAM' }];
  h.driver.client.getQuotaAll = async () => ({});
  await assert.rejects(h.list(), /supported/i);
});
