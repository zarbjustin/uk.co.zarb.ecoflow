'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { check, inspect, checkFrame } = require('../scripts/check-stream-5000-modbus-package.cjs');
test('compiled Modbus reader uses only reviewed FC03 spans', async () => {
  const counts = await check(path.join(__dirname,'../.homeybuild'));
  assert.equal(counts.snapshot,27);
  assert.equal(counts.target,11);
  assert.equal(counts.fallback,10);
  assert.equal(counts.health,24); // Manual only, three read-only SOC fields bracketed by pack counts.
  assert.equal(counts.grouped,6);
  assert.equal(counts.member,5);
  assert.equal(Object.keys(counts).length,13);
});
test('package gate detects study leakage, another TCP entry point, writes and oversize reads', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'study-check-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  for (const [name,content] of [['stream-5000-study-channel.cjs',''],['stream-5000-practice-fixtures.cjs',''],['api.js','class FakePeer {}'],['index.js',"require('node:net')"]]) {
    const file = path.join(dir,name);
    fs.writeFileSync(file,content);
    assert.throws(() => inspect(dir));
    fs.unlinkSync(file);
  }
  const frame = Buffer.from([0,1,0,0,0,6,1,3,0x9c,0x44,0,8]);
  checkFrame(frame,1,3,8);
  for (const fn of [6,16,23]) {
    frame[7] = fn;
    assert.throws(()=>checkFrame(frame,1,3,8),/FC03/);
  }
  frame[7]=3;
  frame[11]=9;
  assert.throws(()=>checkFrame(frame,1,3,8));
  frame.writeUInt16BE(40607,8);
  assert.throws(()=>checkFrame(frame,1,606,9),/heartbeat/);
});

test('bundled practice cannot depend on a Flow, network or persisted opt-in', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'practice-check-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const name='drivers/stream_5000_system/repair/app_account_repair.html';
  const file=path.join(dir,name);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const source=fs.readFileSync(name,'utf8');
  fs.writeFileSync(file,source);
  inspect(dir);
  for (const injection of ["Homey.emit('run')","fetch('/send')","localStorage.setItem('allow','1')",
    "navigator.sendBeacon('x')",'<script src="external.js"></script>']) {
    fs.writeFileSync(file,source.replace('<!-- Local support panel.',injection+'<!-- Local support panel.'));
    assert.throws(()=>inspect(dir),/practice must stay local/);
  }
});
