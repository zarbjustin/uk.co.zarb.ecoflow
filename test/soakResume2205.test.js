'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

test('offline observer survives process loss without competing with a collector or replaying a slot',()=>{
  const r = spawnSync('python3',['-IB',path.join(__dirname,'soakResume2205.py')],{encoding:'utf8',timeout:15000});
  assert.equal(r.status,0,r.stderr);
});
