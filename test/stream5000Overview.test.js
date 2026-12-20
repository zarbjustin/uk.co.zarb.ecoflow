'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readOverview, OverviewSession, systemOverview } = require('../.homeybuild/lib/stream5000Overview');
const anchor = 'ES21TEST0001', main = 'ES21TEST0002';
const quota = {
  workMode: 'TIMER_TASK',
  'bpBackupConfig-backupSocOnOff': true,
  'bpBackupConfig-backupSoc': 0,
  'powerParameterConfig-feedToGridLimitOnOff': false,
  extra: 'PRIVATE',
};
const read = (data, target=main) => readOverview({
  getMainSn: async () => target, getQuotaAll: async () => data,
}, anchor, new AbortController().signal);
const config = entries => ({values:Object.fromEntries(Object.entries(entries)
  .map(([k,value])=>[k,{value,stale:false,ageSec:4}]))});
test('overview checks both sides of a linked read and exposes only allowlisted settings, including zero and false', async () => {
  const calls = [], signal = new AbortController().signal;
  const sample = await readOverview({
    async getMainSn(sn, options) { calls.push(sn); assert.deepEqual(options,{fresh:true,signal}); return main; },
    async getQuotaAll(sn, options) { calls.push(sn); assert.deepEqual(options,{fresh:true,signal}); return quota; },
  },anchor,signal);
  assert.deepEqual(calls,[anchor,main,anchor]);
  const settings = config({mode:'custom',backupReserveEnabled:true,backupReservePct:0,
    maxGridInputW:5800,maxGridOutputW:0,minDischargeSocPct:0,maxChargeSocPct:100, tasks:[{private:'PRIVATE'}]});
  const view = systemOverview({sample,started:sample.received-20},settings,sample.received+500);
  assert.deepEqual(Object.values(view.rows).map(x=>x.value),['custom',true,0,0,100,5800,0,false]);
  assert.deepEqual(view.rows.reserve,{value:true,source:'both',ageSec:5});
  assert.deepEqual(view.rows.feed,{value:false,source:'api',ageSec:1});
  assert.doesNotMatch(JSON.stringify(view),/PRIVATE|ES21|tasks|SN|quota/);
  assert.equal(view.validMs,29480);
});
test('main switch, cancellation and a foreign model cannot expose system state', async () => {
  const a=new AbortController();let calls=0;
  await assert.rejects(readOverview({getMainSn:async()=>++calls===1?main:anchor,getQuotaAll:async()=>quota},anchor,a.signal));
  await assert.rejects(read(quota,'BK61TEST0001'));
  await assert.rejects(readOverview({getMainSn:async()=>main,getQuotaAll:async()=>{a.abort();return quota;}},anchor,a.signal));
  await assert.rejects(readOverview({},'invalid',new AbortController().signal));
  assert.equal((await read(quota,'ES22TEST0001')).mode,'timer_task');
});
test('distinct public modes survive and unknown modes, nonboolean flags and invalid limits stay unknown', async () => {
  for(const [workMode,expected] of [['POU_MODE','pou_mode'],['EMERGENCY_STOP','emergency_stop'],
    ['SELF_CONSUMPTION','self_consumption'],['AI_MODE','ai_mode'],['constructor',null],['__proto__',null]]){
    const sample=await read({workMode,'bpBackupConfig-backupSocOnOff':1,'bpBackupConfig-backupSoc':-5,
      'powerParameterConfig-feedToGridLimitOnOff':'false'});
    const rows=systemOverview({sample,started:sample.received},undefined,sample.received).rows;
    assert.equal(rows.mode.value,expected);
    for (const key of ['reserve','level','feed','input','output','upper','lower']) assert.equal(rows[key].value,null);
  }
});
test('per-field expiry, conflicting values and stale scope do not borrow unrelated freshness', async () => {
  const sample=await read(quota), now=sample.received;
  const receipt={sample,started:now};
  const values=config({mode:'self_powered',backupReserveEnabled:false,backupReservePct:75,
    minDischargeSocPct:2,maxChargeSocPct:102,maxGridInputW:0,maxGridOutputW:999});
  values.values.minDischargeSocPct.stale=true;
  values.values.maxGridInputW.ageSec=1199;
  values.values.maxGridOutputW.ageSec=1198;
  const view=systemOverview(receipt,values,now);
  for (const key of ['mode','reserve','level']) assert.deepEqual(view.rows[key],{value:null,source:'conflict'});
  for (const key of ['input','lower','upper']) assert.equal(view.rows[key].value,null);
  assert.equal(view.rows.output.value,999);assert.equal(view.validMs,1000);
  assert.equal(view.rows.feed.value,false);
  for(const time of [now+30000,now-1,Infinity,NaN])assert.throws(()=>systemOverview(receipt,values,time));
});
test('concurrent reads share one request. A cleared, expired or changed-account result cannot revive it', async t => {
  let now=100000,calls=0; t.mock.method(Date,'now',()=>now);
  const session=new OverviewSession();
  const load=async()=>{calls++;return {received:now}};
  const request=()=>session.read(anchor,0,load);
  await Promise.all([request(),request()]);assert.equal(calls,1);
  now+=29999;await request();assert.equal(calls,1);
  now++;await request();assert.equal(calls,2);
  await session.read(anchor,1,load);await session.read(main,1,load);assert.equal(calls,4);
  let release;const late=session.read(anchor,1,signal=>new Promise(resolve=>{release=()=>{assert.ok(signal.aborted);resolve({received:now})}}));
  session.clear();release();await assert.rejects(late);
  await assert.rejects(session.read(anchor,1,async()=>({received:now-1})));
  session.clear();
  await assert.rejects(session.read(anchor,1,async()=>({received:now+5000})));
});
