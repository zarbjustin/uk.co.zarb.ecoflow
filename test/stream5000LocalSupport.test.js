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
    const grouped = offset === 0x208 && frame.readUInt16BE(10) === 7;
    const words = grouped ? 7 : offset === 3 ? 8 : [0x1000, 0x1002, 0x2010, 0x2300, 0x2301, 0x2302, 0x1001, 0x20e, 0x820, 0x821, 0x822, 0x823,
      0x2400, 0x1400, 0x1401, 0x217, 0x2200, 0x2201, 0x0800, 0x1610, 0x1611].includes(offset) ? 1 : 2;
    const repeat = requests.includes(offset);
    requests.push(offset);
    assert.equal(frame.length, 12);
    assert.deepEqual([...frame.subarray(0, 8)], [0, requests.length, 0, 0, 0, 6, 1, 3]);
    assert.equal(frame.readUInt16BE(10), words);
    const data = Buffer.alloc(words * 2);
    if (offset === 3) data.write(options.identity || options.serial || sn);
    else if (grouped) {
      data.writeFloatBE(-680); data.writeFloatBE(0,4); data.writeFloatBE(251.5,8); data.writeUInt16BE(42,12);
    }
    else if (offset === 11) data.writeUInt32BE(0x01010722);
    else if (offset === 0x1001) data.writeUInt16BE(repeat ? options.endRole ?? options.role ?? 1 : options.role ?? 1);
    else if (offset === 0x1004) data.writeUInt32BE(repeat && options.relink ? 987654320 : 987654321);
    else if (offset === 0x820) data.writeUInt16BE(options.packs ?? 2);
    else if (words === 1) data.writeUInt16BE(offset === 0x20e ? 0 : 52);
    else data.writeFloatBE(offset === 0x20c ? -35.5 : offset === 0x880 ? 0 : 123.125);
    options.change?.(offset, data, repeat);
    const code = grouped ? options.blockError : options.exception?.[offset];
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
  const live = (signal = new AbortController().signal, member = false, poll) =>
    reader.readLocalMonitor(host, options.serial || sn, signal, connect, 1502, member, poll);
  const energy = () => reader.readLocalCounters(host, options.serial || sn, new AbortController().signal, connect, 1502);
  const limits = (signal = new AbortController().signal) => reader.readLocalLimits(host, options.serial || sn, signal, connect, 1502);
  const preview = () => reader.readPowerSnapshot(host, options.serial || sn, new AbortController().signal, connect, 1502);
  const inspect = () => reader.readControlState(host, options.serial || sn, new AbortController().signal, connect, 1502);
  return { requests, run, socket, live, energy, limits, preview, inspect, connect };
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

async function handlers(id, getData, services = {}, methods = {}) {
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
  await driver.onRepair({ setHandler: (name, fn) => { map[name] = fn; } }, {getData, ...methods});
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
    const invalid = await fixture({ change(offset, b) {
      if (offset === 0x206) b.writeFloatBE(100001);
    } }).run();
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
      }, {messages,results:[{error:'discovery'},success,member,invalid]});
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
      assert.ok(result.includes(messages.local_battery_comparison.loadUnverified));
      assert.doesNotMatch(result,/undefined|NaN|local_support\.|987654321|ES21/);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      await button.click();
      const other=await report.innerText();
      assert.ok(other.includes(messages.local_support.withheld));
      assert.doesNotMatch(other,/-35[,.]5 W|kWh/);
      await button.click();
      const rejected = await report.innerText();
      assert.ok(rejected.includes(messages.local_battery_comparison.aboveRange));
      assert.doesNotMatch(rejected, /100[., ]?001|undefined|local_battery_comparison\./);
      assert.deepEqual(await page.evaluate(()=>window.calls),['',host,host,host].map(a=>['check_local_support',a]));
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

// Expected wire addresses from EcoFlow's Local API catalogue, independent of the offset table.
const example = {
  49217: 1, 45121: 0, 45122: 2750, 45633: 66001, 45635: 0,
  48705: 12, 48706: 100, 40536: 0, 45647: 2800, 45645: 800, 45637: 3700, 45639: 600,
};
const dataFor = values => (offset, data) => {
  const address = offset + 40001;
  if (address in values) data.writeUIntBE(values[address], 0, data.length);
};

test('ES21 and ES22 limits use exact FC03 words and distinguish capability, battery caps, port and meter directions', async () => {
  for (const serial of [sn, 'ES22SYNTHETIC001']) {
    const f = fixture({ serial, change: dataFor(example) });
    const r = await f.limits();
    assert.deepEqual(f.requests.map(n => n + 40001), [
      40004, 44098, 44101, 40012, 49217, 45121, 45122, 45633, 45635, 48705, 48706, 40536,
      45647, 45645, 45637, 45639, 40012, 44098, 44101,
    ]);
    assert.equal(r.version, '1.1.7.34');
    assert.equal(r.rows.length, 12);
    assert.ok(r.rows.every(row => row.status === 'read'));
    assert.deepEqual(Object.fromEntries(r.rows.map(row => [row.key, [row.value,row.unit]])), {
      connection:['onGrid',undefined], availableCharge:[0,'W'], availableDischarge:[2750,'W'],
      chargeLimit:[66001,'W'], dischargeLimit:[0,'W'], floor:[12,'%'], ceiling:[100,'%'], reserve:[0,'%'],
      portInput:[2800,'W'], portOutput:[800,'W'], meterInput:[3700,'W'], meterOutput:[600,'W'],
    });
    assert.ok(f.socket.closed);
  }
});

test('grid status comes only from its enum and unsupported, refused or invalid limits never masquerade as zero', async () => {
  const off = await fixture({ change:dataFor({...example,49217:0,45121:900}) }).limits();
  assert.equal(byKey(off,'connection').value,'offGrid');
  assert.equal(byKey(off,'availableCharge').value,900);
  const r = await fixture({
    change:dataFor({...example,49217:2,45121:65535,45635:0xffffffff,45633:100001,40536:101,48705:91,48706:90}),
    exception:{ [0x1401]:2, [0x160c]:3 },
  }).limits();
  for (const key of ['connection','availableCharge','chargeLimit','dischargeLimit','reserve','floor','ceiling']) {
    assert.deepEqual(byKey(r,key), {key,status:'invalid'});
  }
  assert.deepEqual(byKey(r,'availableDischarge'),{key:'availableDischarge',status:'unsupported'});
  assert.deepEqual(byKey(r,'portOutput'),{key:'portOutput',status:'unavailable'});
  assert.equal(byKey(r,'meterOutput').value,600);
  const partial = await fixture({exception:{[0x2400]:2,[0x2200]:2},change:dataFor(example)}).limits();
  assert.equal(byKey(partial,'connection').status,'unsupported');
  assert.equal(byKey(partial,'ceiling').value,100);
  assert.equal(byKey(partial,'reserve').value,0);
});

test('limits discard incomplete, relinked, unverified and mismatched firmware samples without a retry', async () => {
  for (const options of [{endRole:0},{role:0},{relink:true},{exception:{11:2}},
    {change(offset,b,repeat) { if (offset === 11 && repeat) b.writeUInt32BE(0x01010723); }},
    {close:0x1602}, {corrupt:0x2400}, {exception:{[0x1400]:6}}, {identity:'ES21SYNTHETIC002'}]) {
    const f = fixture(options);
    await assert.rejects(f.limits(), /scope|identity|unavailable|protocol|busy/);
    assert.ok(f.socket.closed);
    assert.equal(f.requests.filter(x=>x===3).length,1);
    if (options.identity) assert.deepEqual(f.requests,[3]);
  }
  const f = fixture({silent:0x1600});
  const request = new AbortController();
  const pending = f.limits(request.signal);
  await new Promise(resolve => setImmediate(resolve));
  request.abort();
  await assert.rejects(pending,/unavailable/);
  assert.ok(f.socket.closed);
  assert.equal(f.requests.at(-1),0x1600);
});

test('only Home Battery exposes the fixed limits request and disconnect cancels pending work without leaking errors', async () => {
  for (const id of ['stream_5000_unit','stream_ac5000']) {
    assert.equal((await handlers(id, () => ({sn}))).read_local_limits,undefined);
  }
  let active, release, calls = 0;
  const api = await handlers('stream_5000_system', () => ({sn}), {}, {
    async readLocalLimits(signal, ...extra) {
      assert.deepEqual(extra, []);
      calls++;
      if (calls === 1) throw Error('PRIVATE raw response');
      if (calls === 2) throw Error('identity');
      active = signal;
      return new Promise(resolve => { release = resolve; });
    },
  });
  assert.equal(calls,0);
  assert.deepEqual(await api.read_local_limits({host,offset:0}),{error:'unavailable'});
  assert.deepEqual(await api.read_local_limits(),{error:'scope'});
  const pending = api.read_local_limits();
  await api.disconnect();
  assert.ok(active.aborted);
  release({rows:[{key:'connection',value:'onGrid'}]});
  assert.deepEqual(await pending,{error:'unavailable'});
  assert.deepEqual(await api.read_local_limits(),{error:'unavailable'});
  assert.equal(calls,3);
});

test('one grouped poll gives four fields from the same reply without reading load, counters or controls', async () => {
  for (const serial of [sn,'ES22SYNTHETIC001']) {
    const f=fixture({serial});
    const plan={individual:false};
    const {fields}=await f.live(undefined,false,plan);
    assert.deepEqual(f.requests,[3,...final,0x208,...final]);
    assert.deepEqual(Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.value])),{
      systemSoc:42,systemBatteryW:251.5,systemGridW:-680,systemPvW:0,
    });
    assert.equal(new Set(Object.values(fields).map(v=>v.receivedAt)).size,1);
    assert.equal(plan.individual,false);
    const member=fixture({serial,role:0});
    assert.deepEqual((await member.live(undefined,true,plan)).fields,{});
    assert.deepEqual(member.requests,[3,...final,...final]);
  }
  const f=fixture({change(offset,bytes){if(offset===0x208){bytes.writeFloatBE(NaN,8);bytes.writeUInt16BE(101,12);}}});
  const {fields}=await f.live(undefined,false,{individual:false});
  assert.deepEqual(Object.keys(fields).sort(),['systemGridW','systemPvW']);
});

test('a rejected block splits once within the original socket and later polls remember only this session', async () => {
  for (const blockError of [2,3]) {
    const plan={individual:false};
    const f=fixture({blockError,exception:{[0x20a]:2}});
    const {fields}=await f.live(undefined,false,plan);
    assert.equal(plan.individual,true);
    assert.deepEqual(f.requests,[3,...final,0x208,0x20e,0x20c,0x208,0x20a,...final]);
    assert.equal(fields.systemSoc.value,0);
    assert.equal(fields.systemBatteryW.value,-35.5);
    assert.equal(fields.systemPvW,undefined);
    const next=fixture();
    await next.live(undefined,false,plan);
    assert.deepEqual(next.requests,[3,...final,0x20e,0x20c,0x208,0x20a,...final]);
  }
});

test('busy, corrupt, disconnected and invalid scopes cannot trigger a second read strategy or accept partial data',async()=>{
  for (const options of [{blockError:6},{blockError:4},{close:0x208},{corrupt:0x208},
    {endRole:0},{relink:true},{role:0},{blockError:2,relink:true}]) {
    const f=fixture(options), plan={individual:false};
    await assert.rejects(f.live(undefined,false,plan));
    assert.equal(plan.individual,false);
    if (!options.relink) assert.ok(f.requests.length<=6);
    assert.ok(f.socket.closed);
  }
  for (const offset of final) {
    await assert.rejects(fixture({exception:{[offset]:3}}).live(undefined,false,{individual:false}), /unavailable/);
  }
  await assert.rejects(fixture({exception:{[0x1004]:3},role:0}).live(undefined,false,{individual:false}), /scope/);
});

test('separate read-only inspection returns a stable selected point and signed target, even when idle',async()=>{
  for(const serial of [sn,'ES22SYNTHETIC001']) for(const [point,target] of [[0,-200],[0,0],[1,100]]) {
    const f=fixture({serial,change:(offset,b)=>{
      if(offset===0x1610) b.writeUInt16BE(point);
      if(offset===0x1611) b.writeInt16BE(target);
    }});
    const out=await f.inspect();
    assert.deepEqual([out.point,out.target,out.version],[point,target,'1.1.7.34']);
    assert.deepEqual(f.requests.map(n=>n+40001),[40004,44098,44101,40012,45649,45650,45650,45649,40012,44098,44101]);
    assert.ok(f.socket.closed);
  }
});
test('incomplete or conflicting point, target, group, main, firmware and identity evidence never implies zero',async()=>{
  for(const options of [{identity:'ES21OTHER'}, {role:0}, {endRole:0}, {relink:true},
    {exception:{[0x1611]:2}}, {exception:{[0x1610]:3}}, {corrupt:0x1611},
    {change:(o,b)=>{if(o===0x1611)b.writeInt16BE(-32768);}},
    ...[11,0x1610,0x1611].map(offset=>({change:(o,b,again)=>{if(o===offset&&again)b[0]++;}}))]) {
    await assert.rejects(fixture(options).inspect());
  }
});
test('manual inspection is system-only, redacted, throttled and cancelled on disconnect',async t=>{
  let now=100000, reads=0;
  t.mock.method(Date,'now',()=>now);
  for(const id of ['stream_5000_unit','stream_ac5000'])assert.equal((await handlers(id,()=>({sn}))).inspect_local_target,undefined);
  let finish;
  const api=await handlers('stream_5000_system',()=>({sn}),{},{
    async inspectControlState(signal) {
      reads++;
      const at=now;
      if(reads===2)now+=15000;
      if(reads===3)throw Error('private');
      if(reads===4)await new Promise(resolve=>{finish=()=>{assert.ok(signal.aborted);resolve();};});
      return {sn,host,groupKey:'private',point:0,target:-57,version:'1.1.7.34',at};
    },
  });
  const error={error:'unavailable'};
  assert.deepEqual(await api.inspect_local_target(),{point:0,target:-57,version:'1.1.7.34',validMs:15000});
  assert.deepEqual(await api.inspect_local_target(),error);
  assert.equal(reads,1);
  now+=10001;
  assert.deepEqual(await api.inspect_local_target(),error);
  assert.deepEqual(await api.inspect_local_target(),error);
  now+=10001;
  const pending=api.inspect_local_target();
  await api.disconnect();
  finish();
  assert.deepEqual(await pending,error);
  assert.deepEqual(await api.inspect_local_target(),error);
  assert.equal(reads,4);
});

test('support never publishes a plausible main load as measured or leaks a rejected value', async () => {
  for (const serial of [sn, 'ES22SYNTHETIC001']) {
    for (const [watts, reason] of [[351], [0], [100000], [-1,'negative'], [100001,'aboveRange'], [NaN,'nonFinite']]) {
      const result = await fixture({ serial, change(offset, b) {
        if (offset === 0x206) b.writeFloatBE(watts);
      } }).run();
      const load = byKey(result, 'load');
      assert.deepEqual(load, reason ? { key: 'load', status: 'invalid', loadReason: reason }
        : { key: 'load', status: 'unverified' });
      assert.equal(byKey(result, 'grid').value, 123.125);
    }
    for (const [code, status] of [[2,'unsupported'], [3,'unavailable']]) {
      const r = await fixture({ serial, exception: { 0x206: code } }).run();
      assert.deepEqual(byKey(r, 'load'), { key: 'load', status });
    }
  }
});

test('plausible Modbus load cannot qualify a surplus preview or trigger its Flow', async () => {
  const { PowerPreview, previewError } = require('../.homeybuild/lib/stream5000Preview');
  const { powerPlan } = require('../.homeybuild/lib/stream5000PowerPlan');
  const f = fixture({ change(offset, b) {
    dataFor({ ...example, 45121: 750, 45649: 0, 42049: 0, 45643: 500, 45641: 400, 40527: 50 })(offset, b);
    const watts = { 40519: 351, 40521: -300, 40523: 651, 40525: 0 }[offset + 40001];
    if (watts !== undefined) b.writeFloatBE(watts);
  } });
  const request = { mode: 'solar', watts: 450, minutes: 1, stopAt: 80 };
  const preview = new PowerPreview();
  let snapshot, notified = false;
  await assert.rejects(preview.run(request, async () => {
    snapshot = await f.preview();
    return { snapshot, current: () => true };
  }, () => { notified = true; }), e => previewError(e) === 'solarLoad');
  assert.equal(notified, false);
  assert.equal(preview.latest(Date.now()), undefined);
  assert.equal(snapshot.loadStatus, 'unverified');
  assert.equal(snapshot.values.load, null);
  assert.equal(powerPlan({ ...request, mode: 'charge' }, snapshot, snapshot.last).watts, 450);
  assert.equal(f.requests.length, 27);
});

test('activity and positive capability do not make six zero limits usable in either direction', async () => {
  const { linkedComparison } = require('../.homeybuild/lib/stream5000Comparison');
  const { powerPlan } = require('../.homeybuild/lib/stream5000PowerPlan');
  for (const battery of [-400, 400]) {
    const f = fixture({ change(offset, b) {
      dataFor({ ...example, 45121: 750, 45122: 600, 45649: 0, 42049: 0, 40527: 50 })(offset, b);
      if (offset >= 0x1600 && offset <= 0x160e) b.writeUInt32BE(0);
      if (offset === 0x20c) b.writeFloatBE(battery);
      if (offset === 0x206) b.writeFloatBE(100001);
    } });
    const sample = await f.preview();
    const r = linkedComparison(sample, sn, {}, undefined, null, sample.last);
    assert.equal(r.systemBatteryW, battery);
    assert.equal(r.diagnostic.allLimitsZero, true);
    assert.equal(r.diagnostic.availableCharge, 750);
    assert.equal(r.diagnostic.availableDischarge, 600);
    assert.equal(r.diagnostic.loadReason, 'aboveRange');
    assert.equal(r.readiness.decision, 'hold');
    for (const mode of ['charge', 'discharge', 'solar']) {
      const stopAt = mode === 'discharge' ? 20 : 80;
      assert.throws(() => powerPlan({ mode, stopAt, watts: 100, minutes: 1 }, sample, sample.last), /limits/);
      if (mode !== 'solar') assert.equal(r.readiness.checks[mode].reason, 'zero');
    }
    assert.equal(f.requests.length, 27);
  }
});

test('power preview is one FC03 plan on the paired main without targets or heartbeat', async () => {
  for (const serial of [sn,'ES22SYNTHETIC001']) {
    const f=fixture({serial,change:dataFor({...example,45649:0,42049:0,45643:500,45641:400})});
    const result=await f.preview();
    assert.equal(result.model,serial.slice(0,4));
    assert.equal(result.version,'1.1.7.34');
    assert.deepEqual(f.requests.map(n=>n+40001),[
      40004,44098,44101,40012,45649,42049,49217,45121,45122,45633,45635,48705,48706,40536,
      45647,45645,45637,45639,40527,40525,40521,40519,40523,45649,40012,44098,44101,
    ]);
    assert.equal(result.values.inverterInput,undefined);
    assert.equal(result.values.inverterOutput,undefined);
    assert.equal(result.values.faults,0);
    assert.equal(result.values.pointAfter,0);
    assert.equal(f.socket.closed,true);
  }
});
test('preview refuses changed identity, role, firmware, group, occupied control point and incomplete replies',async()=>{
  for(const options of [{role:0},{endRole:0},{relink:true},{identity:'ES22SYNTHETIC001'},{corrupt:0x1610},
    {exception:{11:2}},{close:0x1600},{change(o,b,repeat){if(o===11&&repeat)b.writeUInt32BE(0x1010723);}}]){
    const f=fixture(options);
    await assert.rejects(f.preview());
    assert.equal(f.socket.closed,true);
  }
  const {powerPlan}=require('../.homeybuild/lib/stream5000PowerPlan');
  for (const missing of [0x0800,0x1610,0x1604,0x1400,0x20e,0x2400,null]){
    const snapshot=await fixture({exception:missing?{[missing]:2}:{},change(o,b,repeat){
      dataFor({...example,45121:700,45643:500,45641:400,45649:0,42049:0})(o,b);
      if(!missing&&o===0x1610&&repeat)b.writeUInt16BE(1);
    }}).preview();
    assert.throws(()=>powerPlan({mode:'charge',stopAt:80,watts:100,minutes:5},snapshot,Date.now()),
      /limits|occupied|grid|faults/);
  }
});
test('Repair exposes preview on the system only and never sends internals or credentials',async()=>{
  for(const id of ['stream_5000_unit','stream_ac5000'])assert.equal((await handlers(id,()=>({sn}))).preview_local_power,undefined);
  let n=0;
  const api=await handlers('stream_5000_system',()=>({sn}),{},{
    async previewPower(a,signal) {
      assert.ok(signal instanceof AbortSignal);
      if(!n++) throw Error('private credentials');
      return {model:'ES21',version:'1.2.3.4',watts:100,soc:20,maxWh:10,expires:Date.now()+10000,mode:'charge',sn,host};
    }
  });
  assert.deepEqual(await api.preview_local_power({}),{error:'unavailable'});
  const out=await api.preview_local_power({});
  assert.deepEqual(Object.keys(out).sort(),['maxWh','mode','model','soc','validMs','version','watts']);
  await api.disconnect();
  assert.deepEqual(await api.preview_local_power({}),{error:'unavailable'});
});

test('one linked comparison uses only 5 + 27 + 5 FC03 reads and never takes a member echo or a second support socket', async t => {
  const { LocalSession } = require('../.homeybuild/lib/stream5000LocalSession');
  const member = 'ES21SYNTHETIC002', main = sn;
  const discovery = [member,main].map(id=>({id,address:host,port:1502,txt:{serial:id}}));
  const unit = {getData:()=>({sn:main})};
  const homey = {
    app:{latestStream5000Report:()=>({main,fields:{systemBatteryW:{value:-921,receivedAt:Date.now()}}})},
    setTimeout, clearTimeout, settings:{get:()=>null},
    drivers:{getDriver:id=>({getDevices:()=>id==='stream_5000_unit'?[unit]:[]})},
    discovery:{getStrategy:()=>({getDiscoveryResults:()=>discovery})},
  };
  const owner = {homey, getData:()=>({sn:member}),getSetting:()=>false,
    getComparisonReadings:()=>({systemBatteryW:{value:-920,receivedAt:Date.now()}})};
  const session = new LocalSession(owner);
  const api = await handlers('stream_5000_system',owner.getData,{},{
    compareLocalSystem:signal=>session.comparisonSample(signal),
  });
  const originalMember=reader.readLocalMonitor, originalMain=reader.readPowerSnapshot;
  let wires=[],stale=false;
  t.mock.method(reader,'readLocalMonitor',async(addr,serial,signal,unused,port,memberOnly)=>{
    assert.equal(serial,member);assert.equal(memberOnly,true);
    const f=fixture({serial,role:0,relink:stale && wires.length===2});wires.push(f);
    return originalMember(addr,serial,signal,f.connect,port,memberOnly);
  });
  t.mock.method(reader,'readPowerSnapshot',async(addr,serial,signal,unused,port)=>{
    assert.equal(serial,main);
    const f=fixture({serial,change(offset,b){
      if(offset===0x20c)b.writeFloatBE(-900);
      if(offset===0x206)b.writeFloatBE(22000000);
      if(offset===0x217)b.writeUInt16BE(100);
      if(offset===0x2200||offset===0x1610||offset===0x800)b.writeUInt16BE(0);
      if(offset>=0x1600 && offset<=0x160e)b.writeUInt32BE(0);
    }});wires.push(f);
    return originalMain(addr,serial,signal,f.connect,port);
  });
  for(const name of ['readLocalStream5000','checkLocalStream5000'])t.mock.method(reader,name,()=>assert.fail('unexpected supplementary read'));
  const r=await api.compare_local_readings('');
  assert.deepEqual(wires.map(f=>f.requests.length),[5,27,5]);
  assert.ok(wires.every(f=>f.socket.closed));
  assert.deepEqual(wires[0].requests,[3,0x1001,0x1004,0x1001,0x1004]);
  assert.deepEqual(wires[2].requests,wires[0].requests);
  assert.equal(r.systemBatteryW,-900);assert.equal(r.app.systemBatteryW.delta,-20);
  assert.equal(r.cloud.systemBatteryW.delta,-21);
  assert.equal(r.readiness.decision,'hold');
  assert.equal(r.readiness.firmware,'1.1.7.34');
  assert.equal(r.readiness.checks.main.status,'verified');
  assert.equal(r.readiness.checks.charge.status,'failed');
  assert.equal(r.readiness.checks.discharge.status,'failed');
  assert.equal(r.readiness.checks.selector.status,'verified');
  assert.equal(r.readiness.checks.backup.status,'unknown');
  assert.equal(r.readiness.checks.target.status,'unknown');
  assert.deepEqual(r.diagnostic,{
    loadStatus:'invalid',loadReason:'aboveRange',allLimitsZero:true,reserve:100,floor:0,
    streamLimits:['chargeLimit','dischargeLimit','portInput','portOutput','meterInput','meterOutput'].map(key=>({key,status:'read',value:0})),
    validLimits:6,zeroLimits:6,availableCharge:52,availableDischarge:52,chargeLimit:0,dischargeLimit:0,
  });
  assert.doesNotMatch(JSON.stringify(r),/SYNTHETIC|groupKey|192\.168|22000000|receipt(s|Key)|secret/);
  assert.equal(session.snapshot(),null);
  // Cache changed while the same 37-read plan ran. Suppress the delta only for that source.
  let reads=0;wires=[];
  owner.getComparisonReadings=()=>({systemBatteryW:{value:++reads===1?-920:1200,receivedAt:Date.now()}});
  const changed=await api.compare_local_readings('');
  assert.equal(reads,2);
  assert.deepEqual(wires.map(f=>f.requests.length),[5,27,5]);
  assert.equal(changed.app.systemBatteryW.timing,'changed');
  assert.equal(changed.app.systemBatteryW.value,1200);
  assert.equal(changed.app.systemBatteryW.delta,null);
  assert.equal(changed.app.systemBatteryW.oppositeSign,false);
  assert.equal(changed.cloud.systemBatteryW.delta,-21);
  stale=true;wires=[];
  await assert.rejects(api.compare_local_readings(''),/scope/);
  assert.deepEqual(wires.map(f=>f.requests.length),[5,27,5]);
  session.stop();
});

test('load diagnostics distinguish absent, unsupported, invalid and unqualified readings without fabricating limits', async () => {
  for(const [options,expected,reason] of [
    [{exception:{0x206:2}},'unsupported'],[{exception:{0x206:3}},'unavailable'],
    [{change(o,b){if(o===0x206)b.writeFloatBE(-1)}},'invalid','negative'],
    [{change(o,b){if(o===0x206)b.writeFloatBE(NaN)}},'invalid','nonFinite'],
    [{change(o,b){if(o===0x206)b.writeFloatBE(Infinity)}},'invalid','nonFinite'],
    [{change(o,b){if(o===0x206)b.writeFloatBE(100001)}},'invalid','aboveRange'],
    [{change(o,b){if(o===0x206)b.writeFloatBE(100000)}},'unverified'],
    [{change(o,b){if(o===0x206)b.writeFloatBE(0)}},'unverified'],
    [{serial:'ES22SYNTHETIC001'},'unverified'],
  ]){
    const f=fixture(options),sample=await f.preview();
    assert.equal(sample.values.load,null);
    assert.equal(sample.loadStatus,expected);
    assert.equal(sample.loadReason,reason);
    const {linkedComparison}=require('../.homeybuild/lib/stream5000Comparison');
    const result=linkedComparison(sample,sn,{},undefined,null,Date.now());
    assert.equal(result.diagnostic.loadStatus,expected);
    assert.equal(result.diagnostic.loadReason,reason);
    assert.equal(result.systemLoadW,undefined);
    if(reason){
      sample.receipts.load=null;
      const invalid=linkedComparison(sample,sn,{},undefined,null,Date.now());
      assert.equal(invalid.diagnostic.loadStatus,'unavailable');
      assert.equal(invalid.diagnostic.loadReason,undefined);
    }
    assert.equal(f.requests.length,27);
    assert.ok(sample.receipts.battery>=sample.at && sample.receipts.battery<=sample.last);
  }
});

test('grouped live and individual diagnostic decoders agree on signed battery, grid, solar and SOC', async () => {
  for (const serial of [sn, 'ES22SYNTHETIC001']) {
    for (const battery of [-985.5, -50, -0.25, 0, 0.25, 100, 524.125, 1100]) {
      const change = (offset, bytes) => {
        if (offset === 0x208 && bytes.length === 14) {
          bytes.writeFloatBE(-440); bytes.writeFloatBE(800, 4);
          bytes.writeFloatBE(battery, 8); bytes.writeUInt16BE(65, 12);
        } else if (offset === 0x208) bytes.writeFloatBE(-440);
        else if (offset === 0x20a) bytes.writeFloatBE(800);
        else if (offset === 0x20c) bytes.writeFloatBE(battery);
        else if (offset === 0x20e) bytes.writeUInt16BE(65);
      };
      const { fields } = await fixture({ serial, change }).live(undefined, false, { individual: false });
      const { values } = await fixture({ serial, change }).preview();
      for (const [name, field, expected] of [
        ['battery', 'systemBatteryW', battery], ['soc', 'systemSoc', 65],
        ['pv', 'systemPvW', 800], ['grid', 'systemGridW', -440],
      ]) {
        assert.equal(fields[field].value, expected);
        assert.equal(values[name], expected);
      }
    }
  }
});

test('wire sentinel and missing limit stay distinct through the preview and Repair boundary', async () => {
  const { powerPlan } = require('../.homeybuild/lib/stream5000PowerPlan');
  for (const [value, reason] of [[65535,'invalid'],[null,'missing'],[0,'zero'],[99,'low']]) {
    const f = fixture({
      exception: value === null ? {0x1400:2} : {},
      change: dataFor({...example,45121:value ?? 0,45649:0,42049:0,45643:500,45641:400}),
    });
    const sample = await f.preview();
    const api = await handlers('stream_5000_system',()=>({sn}),{},{
      async previewPower(request) { return powerPlan(request,sample,sample.last); },
    });
    assert.deepEqual(await api.preview_local_power({mode:'charge', watts:100, minutes:1, stopAt:80}),
      {error:'limits', bound:'availableCharge',reason});
    assert.equal(f.requests.length,27);
  }
});

test('a demoted main or missing role/group stops before any scoped telemetry or target read', async () => {
  for (const method of ['inspect','preview','energy','limits','live']) {
    for (const opts of [{role:0},{role:9},{exception:{[0x1001]:2}},{exception:{[0x1004]:3}},
      {change(o,b){if(o===0x1004)b.writeUInt32BE(0);}}]) {
      const f=fixture(opts);
      await assert.rejects(f[method](), /scope|unavailable/);
      assert.ok(f.socket.closed);
      assert.deepEqual(f.requests, [3, ...final], method);
    }
  }
});

// Exercise the production LocalSession and the real read-only decoder with synthetic sockets.
function linkedRig(t) {
  const { LocalSession } = require('../.homeybuild/lib/stream5000LocalSession');
  const anchor='ES21SYNTHETIC002', first=sn, next='ES21SYNTHETIC003';
  const units=[first,next].map(serial=>({getData:()=>({sn:serial})}));
  const services=[first,next,anchor].map(id=>({id,address:host,port:1502,txt:{serial:id}}));
  const rig={anchor,first,next,units,resolved:first,main:first,wires:[],group:1};
  const homey={
    app:{latestStream5000Report:()=>rig.resolved?{main:rig.resolved,fields:{systemSoc:{value:50,receivedAt:Date.now()}}}:undefined},
    setTimeout,clearTimeout,settings:{get:()=>null},
    drivers:{getDriver:id=>({getDevices:()=>id==='stream_5000_unit'?units:[]})},
    discovery:{getStrategy:()=>({getDiscoveryResults:()=>services})},
  };
  const owner={homey,getData:()=>({sn:anchor}),getSetting:()=>false,getComparisonReadings:()=>({}),
    setStoreValue:()=>assert.fail('one-off read must not change the binding')};
  const session=new LocalSession(owner);
  t.after(()=>session.stop());
  rig.inspect=()=>session.controlStateSample(new AbortController().signal);
  for (const method of ['readLocalMonitor','readControlState']) {
    const read=reader[method];
    t.mock.method(reader,method,async (addr,serial,signal,connect,port,...rest)=>{
      const role=serial===rig.main?1:0;
      const f=fixture({serial,role,change(offset,data,repeat){
        if(offset===0x1004)data.writeUInt32BE(serial===anchor?1:rig.group);
        if(offset===0x1610)data.writeUInt16BE(0);
        if(offset===0x1611)data.writeInt16BE(-100);
        rig.onRead?.(serial,offset,data,repeat);
      }});
      rig.wires.push({serial,requests:f.requests});
      return read(addr,serial,signal,f.connect,port,...rest);
    });
  }
  return rig;
}

test('a stable member anchor follows only the freshly verified main across a relink',async t=>{
  const r=linkedRig(t);
  const route=()=>r.wires.filter(w=>w.requests.includes(0x1611)).map(w=>w.serial);
  assert.equal((await r.inspect()).target,-100);
  assert.deepEqual(route(),[r.first]);
  r.main=r.next;
  await assert.rejects(r.inspect(),/scope/);
  assert.deepEqual(route(),[r.first]);
  r.resolved=r.next;
  assert.equal((await r.inspect()).target,-100);
  assert.deepEqual(route(),[r.first,r.next]);
  assert.ok(r.wires.filter(w=>w.serial===r.anchor).every(w=>w.requests.every(o=>[3,...final].includes(o))));
  r.resolved=r.main=r.anchor;
  assert.equal((await r.inspect()).target,-100);
  assert.deepEqual(route(),[r.first,r.next,r.anchor]);
});

test('do not read a target for a foreign group, a disputed routing decision or an unverified member fallback',async t=>{
  const r=linkedRig(t);
  r.group=3;
  await assert.rejects(r.inspect(),/scope/);
  r.group=1;
  r.onRead=(serial,offset)=>{if(serial===r.first&&offset===0x1004)r.resolved=r.next;};
  await assert.rejects(r.inspect(),/scope/);
  r.onRead=null;
  r.resolved=undefined;
  await assert.rejects(r.inspect(),/scope/);
  assert.ok(r.wires.every(w=>!w.requests.some(o=>[0x1610,0x1611].includes(o))));
});

test('relink while inspecting or replacing a paired unit discards the result and never silently retries',async t=>{
  const r=linkedRig(t);
  r.onRead=(serial,offset)=>{if(offset===0x1611)r.resolved=r.next;};
  await assert.rejects(r.inspect(),/scope/);
  assert.deepEqual(r.wires.filter(w=>w.requests.includes(0x1611)).map(w=>w.serial),[r.first]);
  r.resolved=r.main=r.next;
  r.onRead=null;
  r.units.push({getData:()=>({sn:r.next})});
  const n=r.wires.length;
  await assert.rejects(r.inspect(),/scope/);
  assert.equal(r.wires.length,n);
  r.units.pop();
  assert.equal((await r.inspect()).target,-100);
});

test('a new election between selector and target reads stops before the next protected request', async t => {
  const r = linkedRig(t);
  for (const trigger of [0x000b, 0x1610, 0x1611]) {
    r.resolved = r.first;
    r.onRead = (serial, offset) => {
      if (serial === r.first && offset === trigger) r.resolved = r.next;
    };
    await assert.rejects(r.inspect(), /scope/);
    const expected = [3, ...final, 0x000b, 0x1610, 0x1611];
    assert.equal(r.wires.at(-1).serial, r.first);
    assert.deepEqual(r.wires.at(-1).requests, expected.slice(0, expected.indexOf(trigger) + 1));
  }
});

test('1.3.4 six STREAM limits exclude DELTA offsets, classify incomplete values and keep control on hold',async()=>{
  const {linkedComparison}=require('../.homeybuild/lib/stream5000Comparison');
  const {powerPlan,recheckBatteryPlan}=require('../.homeybuild/lib/stream5000PowerPlan');
  const req={mode:'charge',stopAt:80,watts:100,minutes:1};
  for(const serial of [sn,'ES22SYNTHETIC001']){
    const params={...example,45121:500,45122:600,45649:0,42049:0,40527:50,45633:500,45635:600};
    const f=fixture({serial,change:dataFor(params)});
    const v=await f.preview();
    const check=data=>linkedComparison(data,serial,{},undefined,null,data.last);
    assert.equal(f.requests.some(offset=>offset===0x160a||offset===0x1608),false);
    assert.equal(v.limitProfile,'stream134');
    const r=check(v);
    assert.equal(r.diagnostic.validLimits,6);
    assert.equal(r.readiness.checks.charge.status,'unknown');
    assert.equal(r.readiness.checks.discharge.status,'unknown');
    assert.equal(r.readiness.authority.charge.permittedWatts,null);
    assert.equal(r.readiness.decision,'hold');
    assert.throws(()=>recheckBatteryPlan(req,{...v,values:{...v.values,point:1,pointAfter:1}},v.last),/limits/);
    for(const field of r.diagnostic.streamLimits){
      const key=field.key;
      const side=/Output|discharge/.test(key)?'discharge':'charge';
      const action={...req,mode:side,stopAt:side==='charge'?80:20};
      for(const value of [0,null,Infinity,-1,100001]){
        const snap={...v,values:{...v.values,[key]:value,inverterInput:999,inverterOutput:999}};
        assert.throws(()=>powerPlan(action,snap,v.last),/limits/);
        assert.notEqual(check(snap).readiness.checks[side].status,'verified');
      }
    }
    const bad=await fixture({serial,change:dataFor({...params,45637:100001}),exception:{[0x1600]:2}}).preview();
    const diagnostic=check(bad).diagnostic;
    assert.equal(diagnostic.validLimits,4);
    assert.equal(diagnostic.streamLimits.find(x=>x.key==='chargeLimit').status,'unsupported');
    assert.equal(diagnostic.streamLimits.find(x=>x.key==='meterInput').status,'invalid');
    assert.equal(check({...v,model:'XX00'}).readiness.model,null);
  }
});

test('system health reads are voluntary and role-fenced, independent of grid connectivity and never expose identifiers',async()=>{
 const good=(off,b)=>{
   if(off===0x1000)b.writeUInt16BE(3);
   if(off===0x1002)b.writeUInt16BE(2);
   if(off===0x2202)b.writeFloatBE(13);
   if(off===0x2204)b.writeFloatBE(24);
   if(off===0x2400)b.writeUInt16BE(1);
   if(off===0x800)b.writeUInt16BE(0);
   if(off===0x2010)b.writeUInt16BE(1);
 };
 const run=(opts={},serial=sn)=>{
   const f=fixture({change:good,serial,...opts});
   return reader.readLocalHealth(host,serial,new AbortController().signal,f.connect,1502);
 };
 for(const serial of [sn,'ES22SYNTHETIC001']){
   const {summary}=await run({},serial);
   assert.deepEqual(summary,{firmware:'1.1.7.34',expected:3,online:2,slotSoc:[52,52],offline:1,systemFaults:0,mainErrors:1,
     grid:'onGrid',coolest:13,warmest:24,packs:[52,52]});
   assert.ok(!JSON.stringify(summary).includes(serial));
 }
 for (const opts of [{role:0},{endRole:0},{relink:true},{change(off,b,repeat){good(off,b);if(off===11&&repeat)b.writeUInt32BE(1);}}])
   await assert.rejects(run(opts),/scope/);
 await assert.rejects(run({identity:'ES21SYNTHETIC077'}),/identity/);
 await assert.rejects(run({},'ES61SYNTHETIC001'),/invalid/);
 for(const change of [0,4,65535]){
   const {summary}=await run({change(off,b){good(off,b);if(off===0x1002)b.writeUInt16BE(change);}});
   assert.equal(summary.offline,null);
 }
 const {summary}=await run({change(off,b,repeat){
   good(off,b);if(off===0x1000&&repeat)b.writeUInt16BE(7);
   if(off===0x2204)b.writeFloatBE(-5);
   if(off===0x2301)b.writeUInt16BE(101);
 },exception:{[0x2400]:2}});
 assert.equal(summary.offline,null);assert.equal(summary.grid,null);assert.equal(summary.coolest,null);
 assert.equal(summary.warmest,null);assert.deepEqual(summary.packs,[52,null]);
 const f=fixture();
 await assert.rejects(reader.readLocalHealth(host,sn,new AbortController().signal,f.connect,1502,()=>false),/scope/);
 assert.deepEqual(f.requests,[3,0x1001,0x1004]);
});

test('Sprint 163 offline profiles retain the grouped read budget and distinguish main, member, error, genuine zero and invalid sentinel', async()=>{
  const matrix = require('../docs/STREAM_218_FIRMWARE_MATRIX.json');
  const {classifySupport}=require('../.homeybuild/lib/streamCompatibility');
  const offsets=k=>matrix.protocol.offsetsHex[k].map(h=>parseInt(h,16));
  assert.equal(matrix.protocol.function,3);
  assert.equal(matrix.pins.later,null);
  for (const serial of [sn,'ES22SYNTHETIC001']) {
    for (const isMember of [true,false]){
      const role=isMember?0:1;
      const main=fixture({serial,role});
      await main.live(undefined,isMember,{individual:false});
      assert.deepEqual(main.requests,offsets(isMember?'member':'mainGrouped'));
      const probe=fixture({serial,role,exception:{[0x0880]:2},change:(o,b)=>{
        if(o===11)b.writeUInt32BE(0x0101080f);
        if(o===0x0208)b.writeFloatBE(NaN);
      }});
      const r=classifySupport(serial,await probe.run());
      assert.equal(r.firmware,'1.1.8.15');
      assert.equal(r.role,isMember?'member':'main');
      assert.equal(r.fields.soc,isMember?'readable':'read');
      assert.equal(r.fields.exported,'unsupported');
      assert.equal(r.fields.grid,'invalid');
      assert.equal(r.fields.input1,serial===sn?'read':undefined);
      assert.equal(probe.requests.some(v=>offsets('excluded').includes(v)),false);
      assert.ok(matrix.profiles.some(p=>p.model.toLowerCase()===r.model&&p.transport==='modbus'&&p.role===r.role
        && p.firmware===null&&p.control==='unqualified'));
    }
  }
});

test('poll profiling counts segmented, grouped and exception replies once without additional wire operations',async t=>{
  const {LinkedPollTiming}=require('../.homeybuild/lib/linkedPollTiming');
  const timing=new LinkedPollTiming(),signal=new AbortController().signal;
  let at=100000;t.mock.method(Date,'now',()=>at);
  reader.groupReadDeadline(signal,8000,timing);
  const f=fixture({blockError:2,change(offset){if(offset===0x20e)at+=1200;}});
  await f.live(signal,false,{individual:false});
  assert.equal(f.requests.length,10);
  const w=timing.recovery().wire;
  assert.equal(w.connect.count,1);assert.equal(w.identity.count,1);
  assert.equal(w.grouped.count,1);assert.equal(w.grouped.exceptions,1);
  assert.equal(w.individual.count,4);assert.equal(w.individual.slow,1);
  assert.equal(w.verify.count,2);assert.equal(w.recheck.count,2);
  assert.doesNotMatch(JSON.stringify(w),/SYNTHETIC|192\.168|groupKey/);
});
