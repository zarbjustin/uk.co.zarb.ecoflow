'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DualCtLinkedEs21, resolveLinkedEs21 } = require('../.homeybuild/lib/dualCtLinkedEs21');
const { es21MeterBlockWatts, es21MeterReading } = require('../.homeybuild/lib/streamAc5000Protocol');
const { scalar, nested, varint } = require('./helpers/dualCtSynthetic');

const meter = 'DUALCTHOUSE01';
const officeMeter = 'OFFICECT0001';
const house = 'ES21HOUSE0001';
const office = 'ES21OFFICE001';
function inventory() {
  const app = [[meter, 'Smart Meter Dual CT'], [officeMeter, 'Smart Meter'], [house, 'STREAM 5000'], [office, 'STREAM 5000']]
    .map(([sn, productName]) => ({ sn, productName, shared: false }));
  const links = new Map([[meter, house], [officeMeter, office], [house, house], [office, office]]);
  const client = { getDeviceList: async () => app, getMainSn: async (sn, options) => {
    assert.equal(options.fresh, true); assert(options.signal); return links.get(sn);
  } };
  return { app, links, client };
}
test('linked ES21 resolves the owned property main and rejects Office overlap, unknown membership, shared and duplicate devices', async () => {
  const { app, links, client } = inventory();
  const resolve = () => resolveLinkedEs21(client, meter, app);
  assert.equal(await resolve(), house);
  links.set(officeMeter, house); assert.equal(await resolve(), null);
  links.delete(officeMeter); assert.equal(await resolve(), null);
  links.set(officeMeter, office); links.set(house, office); assert.equal(await resolve(), null);
  links.set(house, house); app[2].shared = true; assert.equal(await resolve(), null);
  app[2].shared = false; app.push(app[2]); assert.equal(await resolve(), null);
});
test('slow inventory never starts main-unit requests once the proof deadline has passed', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const { app, client } = inventory();
  const lookup = t.mock.method(client, 'getMainSn');
  client.getDeviceList = async () => { now += 15000; return app; };
  const result = await resolveLinkedEs21(client, meter, app);
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(result, null);
});

test('meter verification reads each peer only once, rechecks the main and the meter, and stops on peer rejection', async t => {
  const { app, links, client } = inventory();
  const another = 'EXTRAOFFICE01';
  app.push({ sn: another, productName: 'Smart Meter', shared: false });
  links.set(another, office);
  const lookup = t.mock.method(client, 'getMainSn');
  const resolve = () => resolveLinkedEs21(client, meter, app);
  assert.equal(await resolve(), house);
  assert.deepEqual(lookup.mock.calls.map(c => c.arguments[0]), [meter, officeMeter, another, house, meter]);
  lookup.mock.resetCalls();
  lookup.mock.mockImplementation(async sn => {
    if (sn === officeMeter) throw Error('429');
    return links.get(sn);
  });
  await assert.rejects(resolve(), /429/);
  assert.deepEqual(lookup.mock.calls.map(c => c.arguments[0]), [meter, officeMeter, another]);
});

test('relink during identity lookup cancels proof; late completion cannot revive previous ownership', async t => {
  const { app, client, links } = inventory();
  const lookup = client.getMainSn;
  client.getMainSn = async (...args) => { const host = await lookup(...args); if (args[0] === house) links.set(meter, office); return host; };
  assert.equal(await resolveLinkedEs21(client, meter, app), null);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const binding = new DualCtLinkedEs21();
  let release;
  const pending = binding.refresh(() => new Promise(done => { release = done; }));
  now++;
  await binding.refresh(async () => office);
  release(house); await pending;
  const sample = (host, receivedAt, watts = 0) => ({ host, watts, receivedAt, until: receivedAt + 30000 });
  const read = value => binding.sample(now, () => value);
  assert.equal(read(sample(office, now)), null);
  now++;
  assert.equal(read(sample(house, now)), null);
  assert.equal(read(sample(office, now + 1)), null);
  const zero = sample(office, now);
  assert.equal(read(zero).watts, 0);
  now += 5000; assert.equal(read(zero), null);
  now += 70000; assert.equal(read(sample(office, now)), null);
});
test('a late renewal can schedule a retry, never authorise display, and cannot survive relinking or teardown', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const link = new DualCtLinkedEs21();
  await link.refresh(async () => house);
  now += 60000;
  await link.refresh(async () => { now += 15000; return house; });
  assert.equal(link.host(now), null);
  now += 44999;
  assert.equal(link.renewalTarget(now), null);
  now++;
  assert.equal(link.renewalTarget(now), house);
  assert.equal(link.sample(now, () => assert.fail('no verified host')), null);
  await link.refresh(async () => office);
  now++;
  assert.equal(link.renewalTarget(now), office);
  assert.equal(link.sample(now, () => ({ host: house, watts: 100, receivedAt: now, until: now + 5000 })), null);
  await link.refresh(async () => null);
  now += 60000;
  assert.equal(link.renewalTarget(now), office, 'successful re-verification resets backoff');
  let release;
  const pending = link.refresh(() => new Promise(resolve => { release = resolve; }));
  link.reset();
  release(office); await pending;
  now += 60000;
  assert.equal(link.renewalTarget(now), null);
  assert.equal(link.host(now), null);
});

test('only a single explicit signed meter block is eligible, including zero and export', () => {
  const bytes = (id, b) => Buffer.concat([varint(id * 8 + 2), varint(b.length), b]);
  const int = (id, n) => Buffer.concat([varint(id * 8), varint(n)]);
  const frame = (data, sn = house, enc = 0) => bytes(1, Buffer.concat([bytes(1, data), int(6, enc), int(8, 254), int(9, 39), bytes(25, Buffer.from(sn))]));
  const watts = data => es21MeterBlockWatts(frame(data), house);
  assert.equal(watts(nested(15, [[3, -430]])), -430);
  assert.equal(watts(nested(16, [[16, 0]])), 0);
  for (const data of [nested(11, [[1, 600]]), nested(15, [[2, 300]]), nested(15, [[3, 1], [3, 2]]),
    Buffer.concat([nested(15, [[3, 100]]), nested(16, [[16, 100]])]), nested(15, [[3, NaN]]), bytes(15, int(3, 100))]) {
    assert.equal(watts(data), null);
  }
  const grid = bytes(15, scalar(3, 500));
  assert.equal(es21MeterReading(frame(grid, office), house), null);
  assert.equal(es21MeterReading(frame(grid, house, 1), house), null);
  assert.equal(es21MeterReading(frame(grid).subarray(0, -1), house), null);
});


test('ES21 phase fields require one labelled meter block and explicit matching Phase 1 and net watts', () => {
  const pack = (id, b) => Buffer.concat([varint(id * 8 + 2), varint(b.length), b]);
  const number = (id, n) => Buffer.concat([varint(id * 8), varint(n)]);
  const meter = 'ES81SYNTHETIC';
  const label = pack(3, Buffer.from(meter));
  const net = scalar(16, 15000);
  const watts = scalar(4, 15000);
  const block = (...fields) => pack(16, Buffer.concat(fields));
  const decode = (data, reporter = house) => es21MeterReading(pack(1, Buffer.concat([
    pack(1, data), number(8, 254), number(9, 39), ...(reporter ? [pack(25, Buffer.from(reporter))] : []),
  ])), house);
  assert.deepEqual(decode(block(label, watts, scalar(7, 234), scalar(10, 65), net)).phaseOne,
    { meter, power: 15000, voltage: 234, current: 65 });
  assert.deepEqual(decode(block(label, scalar(4, 0), scalar(10, 0), scalar(16, 0))).phaseOne,
    { meter, power: 0, voltage: undefined, current: 0 });
  assert.equal(decode(block(label, watts, net)).phaseOne.current, undefined);
  for (const b of [block(net), block(watts, net), block(label, label, watts, net), block(label, watts, watts, net),
    block(label, scalar(4, 50), net), block(label, watts, scalar(5, 50), net), block(label, number(4, 42), net),
    Buffer.concat([block(label, watts, net),block(label, scalar(10, 65))])]) {
    const result = decode(b); assert.equal(result.watts, 15000); assert.equal(result.phaseOne, undefined);
  }
  assert.equal(decode(block(label, watts, net), null).phaseOne, undefined);
  assert.equal(decode(block(label, watts, net), office), null);
});

test('same-host renewal retains only a still-valid labelled receipt under the original proof and deadline', async t => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const link = new DualCtLinkedEs21();
  await link.refresh(async () => house);
  const at = (time, host = house) => ({ host, watts: 100, phaseOne: { meter, power: 100 }, receivedAt: time, until: time + 5000 });
  const read = s => link.sample(now, () => s);
  now += 60000;
  const before = at(now - 900);
  let finish;
  const renewing = link.refresh(() => new Promise(done => { finish = done; }));
  assert.equal(read(before)?.until, before.until);
  now += 1100; finish(house); await renewing;
  assert.equal(read(before)?.until, before.until);
  assert.equal(read({ ...before, phaseOne: undefined }), null, 'net-only cannot use the old proof after renewal');
  now = before.until;
  assert.equal(read(before), null);
  assert.equal(read(at(now)).watts, 100);
  // Even if a new proof exists, the intervening sample cannot inherit it.
  now = 144000;
  const nearExpiry = at(now);
  await link.refresh(async () => house);
  assert.equal(read(nearExpiry)?.until, 145000);
  now = 145000;
  assert.equal(read(nearExpiry), null);
  assert.equal(read(at(now)).watts, 100);
});

test('renewal failure, re-link, expiry or credential reset cannot reuse or resurrect a previous ES21 sample', async t => {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const link = new DualCtLinkedEs21();
  const read = (host = house, receivedAt = now) => link.sample(now, () => ({
    host, watts: 0, phaseOne: { meter, power: 0 }, receivedAt, until: receivedAt + 5000,
  }));
  for (const resolve of [async () => null, async () => { throw Error('inventory'); }, async () => office]) {
    await link.refresh(async () => house);
    now++;
    assert.ok(read());
    await link.refresh(resolve);
    assert.equal(read(), null);
    assert.equal(read(office), null);
    now++;
    assert.equal(read(), null);
  }
  for (const reset of [false, true]) {
    await link.refresh(async () => house);
    now += 60000;
    let done;
    const pending = link.refresh(() => new Promise(resolve => { done = resolve; }));
    if (reset) link.reset();
    else now += 15000;
    assert.equal(read(), null);
    done(house); await pending; now++;
    assert.equal(read(), null);
  }
});
