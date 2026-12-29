'use strict';

// Run against the actual Homey build and the unpacked review archive. Enforce
// the reviewed reader plans, including word spans, independently of the source.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const readerPath = 'lib/stream5000LocalComparison.js';
function inspect(root, dir = '') {
  for (const entry of fs.readdirSync(path.join(root,dir), {withFileTypes:true})) {
    const name = path.posix.join(dir,entry.name);
    assert(!entry.isSymbolicLink(), 'unexpected link ' + name);
    // First-party guard only. Locked dependencies are checked separately.
    if (name === 'node_modules') continue;
    assert(!/^(?:scripts|test|docs)$|stream-5000-(?:rehearsal|pilot-review|study|request-decoder|control-pilot|fake-peer|fault-study|practice-fixtures)|\.witness$|\.sqlite$|^env\.json$/i.test(name), 'excluded file ' + name);
    if (entry.isDirectory()) { inspect(root,name); continue; }
    if (!/\.(?:[cm]?js|html?)$/.test(name)) continue;
    const code = fs.readFileSync(path.join(root,name),'utf8');
    assert(!/StudyJournal|StudyChannel|StudyFlowEvents|RequestDecoder|stream-5000-(?:control-pilot|rehearsal|pilot-review)|simulated-control|class FakePeer/.test(code), 'study code ' + name);
    if (name === 'drivers/stream_5000_system/repair/app_account_repair.html') {
      const start = code.indexOf('<details id="power-practice"');
      const end = code.indexOf('<!-- Local support panel.',start);
      assert(start >= 0 && end > start, 'missing practice boundary');
      const practice = code.slice(start,end);
      assert(practice.includes('id="practice-outcomes"'), 'missing examples');
      assert(!/Homey(?!\.__\()|\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|localStorage|sessionStorage|sendBeacon|postMessage)\b|<form|<script[^>]*\bsrc=/i.test(practice),
        'practice must stay local');
    }
    const net = /(?:require\s*\(\s*|import\s*\(\s*|from\s*)['"](?:node:)?net['"]/;
    if (name !== readerPath) assert(!net.test(code), 'unexpected TCP client ' + name);
    else {
      assert(net.test(code));
      assert.deepEqual(code.match(/\b\w+\.write\s*\([^)]*\)/g), ['socket.write(frame)']);
    }
  }
}

const link = [0x1001,0x1004];
const main = (...keys) => [3,...link,...keys,...link];
const live = [0x20e,0x20c,0x208,0x20a];
const totals = [0x8b0,0x8c0,0x870,0x880,0x8d0,0x1200];
const limits = [0x2400,0x1400,0x1401,0x1600,0x1602,0x2200,0x2201,0x217,0x160e,0x160c,0x1604,0x1606];
const single = new Set([0x1000,0x1002,0x2010,0x2300,0x2301,0x2302,0x1001,0x20e,0x820,0x821,0x822,0x823,0x2400,0x1400,0x1401,0x217,0x2200,0x2201,0x800,0x1610,0x1611]);
function checkFrame(frame, tx, offset, words) {
  assert.equal(frame.length,12);
  assert.deepEqual([...frame.subarray(0,8)],[0,tx,0,0,0,6,1,3], 'expected FC03');
  const addr = frame.readUInt16BE(8);
  assert.equal(addr,40001+offset);
  assert.equal(frame.readUInt16BE(10), words);
  assert(!(addr <= 40608 && addr + words > 40608), 'heartbeat');
}
async function exercise(reader) {
  const host = '192.168.1.45';
  const report = {};
  const run = async (name, method, plan, ...args) => {
    const member = name === 'member';
    const serial = name === 'ac' ? 'ES22SYNTHETIC001' : 'ES21SYNTHETIC001';
    const socket = new EventEmitter();
    let count = 0, connections = 0, closed = false;
    socket.destroy = () => { closed = true; socket.emit('close'); };
    socket.write = frame => {
      assert(!closed);
      const offset = plan[count++];
      const rejected = name === 'fallback' && count === 4;
      const grouped = rejected || (['quick','solar','grouped'].includes(name) && offset === 0x208);
      const words = grouped ? 7 : offset===3 ? 8 : single.has(offset) ? 1 : 2;
      checkFrame(frame,count,offset,words);
      if (rejected) {
        queueMicrotask(() => socket.emit('data',Buffer.from([0,4,0,0,0,3,1,0x83,2])));
        return true;
      }
      const data = Buffer.alloc(2*words);
      if (offset===3) data.write(serial);
      if (offset===11) data.writeUInt32BE(0x01010722);
      if (offset===0x1001) data.writeUInt16BE(member ? 0 : 1);
      if (offset===0x1004) data.writeUInt32BE(42);
      if (offset===0x2400) data.writeUInt16BE(1);
      const head = Buffer.from([0,count,0,0,0,3+data.length,1,3,data.length]);
      queueMicrotask(() => {
        socket.emit('data',head);
        socket.emit('data',data);
      });
      return true;
    };
    const connect = address => {
      assert.equal(++connections,1);
      assert.deepEqual(address,{host,port:502});
      queueMicrotask(() => socket.emit('connect'));
      return socket;
    };
    const signal = ['quick','solar','support','ac'].includes(name) ? [] : [new AbortController().signal];
    await reader[method](host,serial,...signal,connect,502,...args);
    assert(closed && count === plan.length, name + ' incomplete');
    report[name] = count;
  };
  await run('quick','readLocalStream5000',[3,0x208]);
  await run('solar','readLocalStream5000',[3,0x208,0x8d0],true);
  for (const name of ['support','ac']) await run(name,'checkLocalStream5000',
    [3,11,...link,...live.slice(0,3),0x206,0x20a,...totals,0x820,0x821,0x822,0x823,
      ...(name==='ac'?[]:[0x2104,0x2106,0x2108,0x210a]),...link]);
  await run('member','readLocalMonitor',main(),true);
  await run('individual','readLocalMonitor',main(...live));
  await run('grouped','readLocalMonitor',main(0x208),false,{individual:false});
  const poll = {individual:false};
  await run('fallback','readLocalMonitor',main(0x208,...live),false,poll);
  assert.equal(poll.individual,true);
  await run('health','readLocalHealth',main(11,0x1000,0x1002,0x800,0x2010,0x2400,0x2202,0x2204,
    0x820,0x821,0x822,0x823,0x2300,0x2301,0x2302,0x820,0x1002,0x1000,11));
  await run('limits','readLocalLimits',main(11,...limits,11));
  await run('counters','readLocalCounters',main(11,...totals,11));
  await run('target','readControlState',main(11,0x1610,0x1611,0x1611,0x1610,11));
  await run('snapshot','readPowerSnapshot',main(11,0x1610,0x800,...limits,...live.slice(0,3),0x206,0x20a,0x1610,11));
  return report;
}
async function check(root) {
  inspect(root);
  return exercise(require(path.resolve(root,readerPath)));
}
module.exports = {check, inspect, checkFrame, exercise};
if (require.main === module) check(process.argv[2] || '.homeybuild')
  .then(report => console.log(JSON.stringify(report))).catch(err => { console.error(err); process.exitCode = 1; });
