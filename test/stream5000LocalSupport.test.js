'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const reader = require('../.homeybuild/lib/stream5000LocalComparison');
const { checkLocalStream5000: check } = reader;
const sn = 'ES21SYNTHETIC001';
const host = '192.168.1.4';
const byKey = (r, key) => r.rows.find(row => row.key === key);
const common = [3, 11, 0x1001, 0x1004, 0x20e, 0x20c, 0x208, 0x206, 0x20a, 0x8b0, 0x8c0,
  0x870, 0x880, 0x8d0, 0x1200, 0x820, 0x821, 0x822, 0x823];
const pv = [0x2104, 0x2106, 0x2108, 0x210a];
const final = [0x1001, 0x1004];

// Synthetic wire, never opens a real network connection. Deliver segmented responses.
function fixture(options = {}) {
  const requests = [];
  const socket = new EventEmitter();
  socket.destroy = () => { socket.closed = true; socket.emit('close'); };
  socket.write = frame => {
    const offset = frame.readUInt16BE(8) - 40001;
    const words = offset === 3 ? 8 : [0x1001, 0x20e, 0x820, 0x821, 0x822, 0x823].includes(offset) ? 1 : 2;
    const repeat = requests.includes(offset);
    requests.push(offset);
    assert.equal(frame.length, 12);
    assert.deepEqual([...frame.subarray(0, 8)], [0, requests.length, 0, 0, 0, 6, 1, 3]);
    assert.equal(frame.readUInt16BE(10), words);
    const data = Buffer.alloc(words * 2);
    if (offset === 3) data.write(options.identity || options.serial || sn);
    else if (offset === 11) data.writeUInt32BE(0x01010722);
    else if (offset === 0x1001) data.writeUInt16BE(repeat ? options.endRole ?? options.role ?? 1 : options.role ?? 1);
    else if (offset === 0x1004) data.writeUInt32BE(repeat && options.relink ? 987654320 : 987654321);
    else if (offset === 0x820) data.writeUInt16BE(options.packs ?? 2);
    else if (words === 1) data.writeUInt16BE(offset === 0x20e ? 0 : 52);
    else data.writeFloatBE(offset === 0x20c ? -35.5 : offset === 0x880 ? 0 : 123.125);
    options.change?.(offset, data);
    const code = options.exception?.[offset];
    const header = Buffer.from([0, requests.length, 0, 0, 0, 3, 1, 0x83, code || 0]);
    if (!code) { header[5] += data.length; header[7] = 3; header[8] = data.length; }
    const reply = Buffer.concat(code ? [header] : [header, data]);
    if (options.corrupt === offset) reply[1]++;
    if (options.silent === offset) return;
    queueMicrotask(() => {
      if (options.close === offset) return socket.destroy();
      socket.emit('data', reply.subarray(0, 8));
      socket.emit('data', reply.subarray(8));
    });
  };
  const connect = address => {
    assert.deepEqual(address, { host, port: 1502 });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  };
  const run = () => check(host, options.serial || sn, connect, 1502);
  const live = (signal = new AbortController().signal, member = false) =>
    reader.readLocalMonitor(host, options.serial || sn, signal, connect, 1502, member);
  const energy = () => reader.readLocalCounters(host, options.serial || sn, new AbortController().signal, connect, 1502);
  return { requests, run, socket, live, energy };
}
test('only requested FC03 points for ES21 and ES22, wire identity first, no private IDs, controls or heartbeat', async () => {
  for (const serial of [sn, 'ES22SYNTHETIC001']) {
    const f = fixture({ serial });
    const result = await f.run();
    assert.equal(f.socket.closed, true);
    assert.deepEqual(f.requests, [...common, ...(serial === sn ? pv : []), ...final]);
    assert.equal(result.showSystem, true);
    assert.equal(byKey(result, 'firmware').value, '1.1.7.34');
    assert.equal(byKey(result, 'role').value, 'main');
    assert.equal(byKey(result, 'soc').value, 0);
    assert.equal(byKey(result, 'battery').value, -35.5);
    assert.equal(byKey(result, 'exported').value, 0);
    assert.equal(byKey(result, 'generated').value, 123.125);
    assert.equal(byKey(result, 'pack2').value, 52);
    assert.equal(byKey(result, 'pack3'), undefined);
    assert.doesNotMatch(JSON.stringify(result), /ES2|SYNTHETIC|192\.168|98765432/);
  }
});
test('missing register and rejected request stay distinct and do not zero or hide a neighbouring counter', async () => {
  const f = fixture({ exception: { [0x8b0]: 2, [0x870]: 3 } });
  const r = await f.run();
  assert.deepEqual(byKey(r, 'charged'), { key: 'charged', status: 'unsupported' });
  assert.deepEqual(byKey(r, 'imported'), { key: 'imported', status: 'unavailable' });
  assert.equal(byKey(r, 'discharged').value, 123.125);
  assert.equal(byKey(r, 'exported').value, 0);
});
test('bad floats, negative energy, missing packs, firmware sentinels and invalid SOC never become readings', async () => {
  const r = await fixture({ packs: 0, change(offset, data) {
    if (offset === 11 || offset === 0x20e) data.fill(255);
    if (offset === 0x208) data.writeFloatBE(Infinity);
    if (offset === 0x20a || offset === 0x880) data.writeFloatBE(-1);
    if (offset === 0x20c) data.writeFloatBE(167000000);
  } }).run();
  for (const k of ['firmware','soc','grid','battery','pv','exported']) {
    assert.deepEqual(byKey(r,k), { key: k, status: 'invalid' });
  }
  assert.equal(byKey(r,'pack1'), undefined);
  assert.equal(byKey(r,'packs').value, 0);
});
test('member echoes, ambiguous roles, missing group and mid-check elections never yield system numbers', async () => {
  for (const options of [{role:0}, {role:9}, {endRole:0}, {relink:true}, {exception:{[0x1004]:2}}]) {
    const r = await fixture(options).run();
    assert.equal(r.showSystem, false);
    for (const key of ['grid','battery','pv','load','soc','discharged','charged','imported','exported','generated','consumed']) {
      assert.deepEqual(byKey(r,key), { key, status: 'readable' });
    }
    assert.equal(byKey(r, 'pack1').value, 52);
    assert.equal(byKey(r, 'input1').value, 123.125);
  }
});
test('wrong serial, unexpected frame and exception on D1 fail closed with no later requests', async () => {
  for (const options of [{identity:'ES21SYNTHETIC002'}, {corrupt:3}, {exception:{3:2}}]) {
    const f = fixture(options);
    await assert.rejects(f.run(), /identity|protocol|unavailable/);
    assert.deepEqual(f.requests,[3]);
    assert.ok(f.socket.closed);
  }
  const f = fixture({corrupt:0x208});
  await assert.rejects(f.run(), /protocol/);
  assert.equal(f.requests.at(-1), 0x208);
  const never = () => assert.fail('unexpected socket');
  for (const addr of ['127.0.0.1', '169.254.1.1', '8.8.8.8', 'battery.local', {host,offset:42}]) {
    await assert.rejects(check(addr,sn,never), /invalid/);
  }
  await assert.rejects(check(host,'BK61SYNTHETIC001',never), /invalid/);
});
test('a disconnect or busy device stops the check and marks remaining addresses untested', async () => {
  for (const options of [{close:0x206}, {exception:{[0x206]:6}}]) {
    const f=fixture(options);
    const r=await f.run();
    assert.equal(r.stopped, options.close?'unavailable':'busy');
    assert.equal(f.requests.at(-1),0x206);
    assert.equal(byKey(r,'firmware').value,'1.1.7.34');
    assert.equal(byKey(r,'generated').status,'untested');
    assert.equal(byKey(r,'battery').value,undefined);
  }
});
test('one global deadline ends a partial read without retries or late socket activity', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = fixture({silent:0x1001});
  const pending=f.run();
  await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(8000);
  const r=await pending;
  assert.equal(r.stopped,'timeout');
  assert.equal(byKey(r,'role').status,'untested');
  f.socket.emit('data', Buffer.alloc(9));
  assert.ok(f.socket.closed);
  assert.deepEqual(f.requests,[3,11,0x1001]);
});

async function handlers(id, getData, services = {}) {
  const Module = require('node:module');
  const original = Module._load;
  let Driver;
  try {
    Module._load = function load(name, ...args) {
      return name === 'homey' ? { Driver: class {} } : original.call(this, name, ...args);
    };
    Driver = require('../.homeybuild/drivers/' + id + '/driver.js');
  } finally { Module._load = original; }
  const driver = new Driver();
  driver.homey = { settings: { get: () => null }, discovery: { getStrategy(name) {
    assert.equal(name, 'stream5000_local');
    return { getDiscoveryResults: () => services };
  } } };
  const map = {};
  await driver.onRepair({ setHandler: (name, fn) => { map[name] = fn; } }, {getData});
  return map;
}

test('paired monitors and Home Battery share a per-serial lock and reject a changed binding', async t => {
  let serial = sn, release;
  const calls = [];
  const service = { id: sn, address: host, port: '1502', txt: {serial: sn} };
  const services = { a: service };
  t.mock.method(reader,'checkLocalStream5000', async (...args) => {
    calls.push(args);
    if (calls.length === 1) await new Promise(resolve => { release = resolve; });
    if (calls.length === 2) throw Error('private address or raw serial');
    return { rows: [] };
  });
  const monitor = await handlers('stream_5000_unit', () => ({ sn: serial }), services);
  const system = await handlers('stream_5000_system', () => ({ sn }));
  const legacy = await handlers('stream_ac5000', () => ({ sn: 'ES22SYNTHETIC001' }));
  assert.equal(calls.length,0);
  const pending = monitor.check_local_support('');
  await assert.rejects(system.compare_local_readings(host), /busy/);
  assert.deepEqual(await system.check_local_support(host), { error:'busy' });
  serial = 'ES21SYNTHETIC002';
  release();
  assert.deepEqual(await pending, {error:'identity'});
  serial = sn;
  services.b = service;
  assert.deepEqual(await monitor.check_local_support(''), {error:'discovery'});
  assert.deepEqual(await legacy.check_local_support(host), {error:'unavailable'});
  assert.deepEqual(await system.check_local_support(host), {rows:[]});
  assert.deepEqual(calls, [[host,sn,undefined,1502],[host,'ES22SYNTHETIC001',undefined,undefined],
    [host,sn,undefined,undefined]]);
});

test('mobile support check is explicit, localised, separate from account sign-in and clears old results', async () => {
  const browser = await chromium.launch();
  try {
    const source = fs.readFileSync(path.join(__dirname,'../drivers/stream_5000_unit/repair/app_account_repair.html'),'utf8');
    const success = await fixture({exception:{[0x870]:2}}).run();
    const member = await fixture({role:0}).run();
    for (const language of ['en','de','nl']) {
      const messages = require('../locales/' + language + '.json');
      const page = await browser.newPage({viewport:{width:360,height:740}});
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.evaluate(({ messages, results }) => {
        window.calls = [];
        window.Homey = {
          __: key => key.split('.').reduce((obj,k)=>obj[k],messages),
          emit: async (name,value) => { window.calls.push([name,value]); return results.shift(); },
        };
      }, {messages,results:[{error:'discovery'},success,member]});
      await page.setContent(source);
      const panel=page.locator('#local-support');
      await panel.locator('summary').click();
      const report=panel.locator('[role=status]');
      const button=panel.locator('button');
      assert.deepEqual(await page.evaluate(()=>window.calls), []);
      await button.click();
      assert.match(await report.innerText(),/6\.18\.0/);
      await panel.locator('input').fill(host);
      assert.equal(await report.innerText(),'');
      await button.click();
      const result=await report.innerText();
      assert.match(result,/1\.1\.7\.34/);
      assert.match(result,/-35[,.]5 W/);
      assert.match(result,/0 %/);
      assert.ok(result.includes(messages.local_support.unsupported));
      assert.doesNotMatch(result,/undefined|NaN|local_support\.|987654321|ES21/);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await button.click();
      const other=await report.innerText();
      assert.ok(other.includes(messages.local_support.withheld));
      assert.doesNotMatch(other,/-35[,.]5 W|kWh/);
      assert.deepEqual(await page.evaluate(()=>window.calls),['',host,host].map(a=>['check_local_support',a]));
      assert.deepEqual(errors,[]);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('firmware is evidence, never a hard-coded allow-list or a substitute for a successful read', async () => {
  for (const word of [0x0101071c,0x01020809,0]) {
    const result = await fixture({ change(offset,data) {
      if (offset === 11) data.writeUInt32BE(word);
    } }).run();
    assert.equal(byKey(result,'firmware').value, word === 0 ? undefined : word === 0x0101071c ? '1.1.7.28' : '1.2.8.9');
    assert.equal(byKey(result,'grid').value,123.125);
  }
});

test('live system reads use only identity, stable scope and four FC03 fields, with no totals or load', async () => {
  for (const serial of [sn, 'ES22SYNTHETIC001']) {
    const f = fixture({ serial });
    const { fields, groupKey } = await f.live();
    assert.deepEqual(f.requests, [3, ...final, 0x20e, 0x20c, 0x208, 0x20a, ...final]);
    assert.match(groupKey, /^[a-f0-9]{64}$/);
    assert.equal(fields.systemSoc.value, 0);
    assert.equal(fields.systemBatteryW.value, -35.5);
    assert.equal(fields.systemGridW.value, 123.125);
    assert.equal(fields.systemPvW.value, 123.125);
    assert.equal(fields.systemLoadW, undefined);
    assert.equal(f.socket.closed, true);
  }
  const member = fixture({ role: 0 });
  assert.deepEqual((await member.live(undefined, true)).fields, {});
  assert.deepEqual(member.requests, [3, ...final, ...final]);
});

test('unsupported local PV and invalid battery watts do not destroy valid SOC or grid', async () => {
  const f = fixture({ exception: { [0x20a]: 2 }, change(offset, data) {
    if (offset === 0x20c) data.writeFloatBE(NaN);
  } });
  assert.deepEqual(Object.keys((await f.live()).fields), ['systemSoc', 'systemGridW']);
});

test('no partial, relinked, malformed, foreign or member data leaks from the live reader', async () => {
  for (const options of [{ role: 0 }, { endRole: 0 }, { relink: true }, { role: 7 }, { exception: { [0x1004]: 2 } },
    { exception: { [0x20a]: 6 } }, { corrupt: 0x208 }, { close: 0x20a }, { identity: 'ES21SYNTHETIC002' }]) {
    const f = fixture(options);
    await assert.rejects(f.live());
    assert.ok(f.socket.closed);
    if (options.identity) assert.deepEqual(f.requests, [3]);
  }
  await assert.rejects(fixture().live(undefined, true), /scope/);
});

test('cancellation ends a stalled read immediately and an already cancelled poll never connects', async () => {
  const f = fixture({ silent: 0x20c });
  const abort = new AbortController();
  const read = f.live(abort.signal);
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  await assert.rejects(read, /unavailable/);
  assert.equal(f.socket.closed, true);
  assert.deepEqual(f.requests, [3, ...final, 0x20e, 0x20c]);
  const next = fixture();
  await assert.rejects(next.live(abort.signal), /cancelled/);
  assert.deepEqual(next.requests, []);
});

test('explicit counter check isolates exceptions, uses six official lifetime registers and brackets firmware', async () => {
  const f = fixture({exception:{[0x870]:2}, change(offset, data) {
    if (offset === 0x8b0) data.writeFloatBE(123.75);
    if (offset === 0x8c0) data.writeFloatBE(0);
    if (offset === 0x1200) data.writeFloatBE(-1);
  }});
  const sample = await f.energy();
  assert.deepEqual(f.requests, [3, ...final, 11, 0x8b0, 0x8c0, 0x870, 0x880, 0x8d0, 0x1200, 11, ...final]);
  assert.equal(sample.version, '1.1.7.34');
  assert.equal(sample.counters.charged.kWh, 123.75);
  assert.equal(sample.counters.discharged.kWh, 0);
  assert.ok(sample.counters.charged.at > 0);
  assert.equal(sample.counters.imported, undefined);
  assert.equal(sample.counters.consumed, undefined);
  assert.ok(f.socket.closed);
});

test('counter read fails closed on member echoes, malformed replies, mid-read firmware or topology change', async () => {
  let firmware = 0;
  for (const options of [{role:0},{endRole:0},{relink:true},{identity:'ES21SYNTHETIC002'},
    {serial:'ES22SYNTHETIC001',close:0x870},{corrupt:0x8c0},{exception:{[0x8b0]:2,[0x8c0]:2}},
    {exception:{11:2}}, {change(offset,data) { if (offset === 11 && firmware++) data.writeUInt32BE(0x01010723); }}]) {
    const f = fixture(options);
    await assert.rejects(f.energy());
    assert.equal(f.socket.closed, true);
  }
});
