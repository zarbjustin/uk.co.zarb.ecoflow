'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scopeStudy, ownershipStudy } = require('../scripts/stream-5000-participant-study.cjs');
const mk = (id, system, family, role, participates) => ({ id, system, family, role, participates });
const base = { system: 'sys-1', main: 'm-1', at: 1, revision: 1, complete: true,
  members: [mk('m-1','sys-1','ES21','main',true), mk('u-1','sys-1','ES21','member',true),
    mk('u-2','sys-1','UltraX','member',true), mk('x-1','sys-1','UltraX','member',true),
    mk('y-1','sys-1','ACPro','member',true), mk('z-1','sys-1','ACPro','member',true)] };
const own = (o = {}) => ({ ...base, at: 2, session: 's-1', mode: 'full', tasksRevision: 1, nativeTaskClear: true,
  coordinatorIdle: true, exclusive: true, externalOwner: false, pending: false, point: 0, target: 0,
  localFresh: true, independentStop: true, ...o });
const snap = (over = {}) => scopeStudy(base, { ...base, at: base.at + 1, ...over });

test('6 participants, 2 generations', () => {
  const r = scopeStudy(base, { ...base, at: 2 });
  assert.equal(r.participants, 6);
  assert.equal(r.generations, 2);
});

test('order independence', () => {
  const rev = { ...base, at: 2, members: [...base.members].reverse() };
  assert.deepEqual(snap(), scopeStudy(base, rev));
});

test('ACPro changing participation invalidates both snapshots', () => {
  const r = scopeStudy(base, { ...base, at: 2,
    members: base.members.map(m => m.id === 'y-1' ? { ...m, participates: false } : m) });
  assert.equal(r.status, 'conflict');
  assert.equal(r.participants,null);
});

test('partial records', () => {
  assert.equal(snap({ complete:false, members: base.members.slice(0, 3) }).status, 'incomplete');
});

test('relink to competing system', () => {
  const r = scopeStudy(base, { ...base, at: 2, system: 'other-sys' });
  assert.equal(r.status, 'conflict');
});

test('old main switch', () => {
  const r = scopeStudy(base, { ...base, at: 2, main: 'u-2' });
  assert.equal(r.status, 'conflict');
});

test('device added', () => {
  const r = scopeStudy(base, { ...base, at: 2,
    members: [...base.members, mk('new', 'sys-1', 'ES22', 'member', true)] });
  assert.equal(r.status, 'conflict');
});

test('duplicates case', () => {
  const r = scopeStudy(base, { ...base, at: 2,
    members: [...base.members, mk('M-1', 'sys-1', 'ES21', 'member', true)] });
  assert.equal(r.status, 'conflict');
});

test('role change', () => {
  const r = scopeStudy(base, { ...base, at: 2,
    members: base.members.map(m => m.id === 'u-1' ? { ...m, role: 'main' } : m) });
  assert.equal(r.status, 'conflict');
});

test('task/revision change', () => {
  assert.equal(ownershipStudy(own({at:1}), own({ tasksRevision: 2 })).reason, 'native-change');
});

test('other controllers', () => {
  assert.equal(ownershipStudy(own({at:1}), own({ externalOwner: true })).reason, 'ownership');
});

test('report stale', () => {
  assert.equal(ownershipStudy(own({at:1}), own({ localFresh: false })).reason, 'unverified');
});

test('no stop', () => {
  assert.equal(ownershipStudy(own({at:1}), own({ independentStop: false })).reason, 'unverified');
});

test('coordinator', () => {
  assert.equal(ownershipStudy(own({at:1}), own({ coordinatorIdle: false })).reason, 'schedule');
});

test('point', () => {
  assert.equal(ownershipStudy(own({at:1}), own({ point: 1 })).reason, 'ownership');
});

test('retained target', () => {
  assert.equal(ownershipStudy(own({at:1}), own({ target: 1 })).reason, 'ownership');
});

test('no private IDs leak', () => {
  const r = ownershipStudy(own({at:1}), own());
  assert.ok(!JSON.stringify(r).includes('sys-1'));
  assert.ok(!JSON.stringify(r).includes('m-1'));
});

test('two idle ES21s do not exclude the other four units under load',()=>{
  const members=base.members.map(m=>({...m,watts:m.family==='ES21'?0:250}));
  assert.deepEqual(ownershipStudy(own({at:1,members}),own({members})),{
    reason:'rehearsal',scope:{status:'consistent',participants:6,generations:2},simulationOnly:true,
  });
  for(const [field,value] of [['system','Office'],['id','alias'],['family','ES22'],['role','main'],['participates',false]]) {
    const changed=structuredClone(members);
    changed[2][field]=value;
    assert.equal(snap({members:changed}).status,'conflict');
  }
  for(const key of Object.keys(members[2]).filter(k=>k!=='watts')) {
    const partial=structuredClone(members);delete partial[2][key];
    assert.equal(snap({members:partial}).status,'incomplete');
  }
  const partial=structuredClone(members);delete partial[4];
  assert.equal(snap({members:partial}).status,'incomplete');
});

test('no controller substitution, cached observation or automatic takeover',()=>{
  for(const [key,field] of Object.entries({at:5002,session:'restart',revision:2,mode:'native',
    pending:true,point:1,exclusive:false,nativeTaskClear:false,localFresh:false,independentStop:false,
    target:-100,externalOwner:true,tasksRevision:2,coordinatorIdle:false})) {
    for(const v of [null,field]) {
      const r=ownershipStudy(own({at:1}),own({[key]:v}));
      assert.notEqual(r.reason,'rehearsal',key);
      assert.equal(r.simulationOnly,true);
    }
  }
});
