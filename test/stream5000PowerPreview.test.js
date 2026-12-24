'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { powerPlan } = require('../.homeybuild/lib/stream5000PowerPlan');
const { PowerPreview, registerPowerPreview } = require('../.homeybuild/lib/stream5000Preview');
const { Pilot, writeFrame, StudyJournal } = require('../scripts/stream-5000-control-pilot.cjs');

const T = Date.UTC(2026, 11, 23, 23, 5);
const fixed = { mode:'charge', watts:100, minutes:1, stopAt:80 };
const discharge = { ...fixed, mode:'discharge', stopAt:20 };
const solar = { ...fixed, mode:'solar', watts:450 };
const sample = (dt=0, values={}, extra={}) => ({
  model:'ES21', version:'1.2.3.4', qualified:'ES21/1.2.3.4', role:'main', main:'alpha', group:'one',
  members:['member'],accountRevision:'first',tasksClear:true,reserveIdle:true,coordinatorIdle:true,
  batteryAt:T+dt,meterId:'independent-sensor',meterKind:'battery',
  measuredAt:T+dt,independentWatts:0,targetAfter:extra.target??0,
  link:'link', owner:'test', session:'session', permission:'simulated-control', attended:true,
  nativeStop:true, exclusive:true, releaseVerified:true, directionVerified:true,
  at:T+dt, last:T+dt, authorisedUntil:T+60000, target:0,
  values: { connection:'onGrid', faults:0, point:0, pointAfter:0, availableCharge:750, availableDischarge:600,
    chargeLimit:600, dischargeLimit:550, inverterInput:800, inverterOutput:800, portInput:600, portOutput:600,
    meterInput:600, meterOutput:600, soc:50, reserve:20, floor:10, ceiling:90,
    grid:-300, load:300, pv:650, battery:0, ...values },
  ...extra,
});
const calc = (intent, v={}, extra={}, price) => powerPlan(intent, sample(0,v,extra), T, price);

test('previews are integer, time bounded, direction-specific and limited by all four connection points', () => {
  assert.equal(calc(fixed).maxWh,2);
  assert.equal(calc({...fixed,minutes:30,watts:500}).maxWh,250);
  assert.equal(calc(discharge, {availableCharge:0}).watts,100);
  for (const [input,keys] of [[fixed,['availableCharge','chargeLimit','inverterInput','meterInput','portInput']],
    [discharge,['availableDischarge','dischargeLimit','inverterOutput','meterOutput','portOutput']]]) {
    for (const key of keys) for (const n of [undefined,null,NaN,Infinity,0,99,100.5,'100']) {
      assert.throws(()=>calc(input,{[key]:n}),/limits/);
    }
  }
  for (const edit of [{mode:'hold'},{mode:'auto'},{watts:-1},{watts:0},{watts:501},{watts:1.5},{watts:'100'},
    {minutes:31},{minutes:0},{minutes:0.5},{stopAt:101},{stopAt:NaN}]) {
    assert.throws(()=>calc({...fixed,...edit}),/invalid/);
  }
  for (const bad of [{faults:null},{faults:1},{connection:'offGrid'},{point:2},{pointAfter:1},
    {floor:95},{ceiling:79},{reserve:null},{soc:80},{soc:null}]) assert.throws(()=>calc(fixed,bad));
  for (const bad of [{floor:21},{reserve:21},{soc:20}]) assert.throws(()=>calc(discharge,bad),/level/);
  assert.equal(calc(fixed,{soc:0}).soc,0);
  for (const bad of [{at:T-15000,last:T-14500},{at:T+1},{at:T-5001},{last:T-1},{version:''},{model:'BK61'}]) {
    assert.throws(()=>calc(fixed,{},bad),/unavailable/);
  }
});

test('power previews reject reserved 16-bit capabilities without truncating 32-bit limits', () => {
  for (const [intent, capability, limit] of [[fixed,'availableCharge','chargeLimit'],
    [discharge,'availableDischarge','dischargeLimit']]) {
    for (const n of [65535, 65536, 100000]) assert.throws(() => calc(intent, { [capability]: n }), /limits/);
    assert.equal(calc(intent, { [capability]: 65534, [limit]: 66001 }).watts, 100);
  }
});

test('solar cannot spend battery discharge or missing load, and keeps an export margin', () => {
  assert.equal(calc(solar).watts,250);
  assert.equal(calc(solar,{battery:200}).watts,100);
  assert.equal(calc(solar,{inverterInput:80}).watts,80);
  for (const bad of [{grid:0},{grid:-50.5},{pv:null},{pv:0},{load:null},{load:NaN},{battery:-1},{battery:null}]) {
    assert.throws(()=>calc(solar,bad),/solar/);
  }
});

test('a tariff window must cover the entire request after efficiency and margin', () => {
  const price = {cost:-2, future:4, efficiency:90, margin:1, from:T, until:T+60000};
  assert.equal(calc(fixed, {}, {}, price).watts,100);
  for(const edit of [{from:T+1},{until:T+59999},{cost:4},{margin:20},{efficiency:0}]) {
    assert.throws(()=>calc(fixed,{},{},{...price,...edit}));
  }
  assert.throws(()=>calc(discharge,{},{},price));
});

test('Modbus frame allowlist covers signed limits, point release and heartbeat only',()=>{
  assert.equal(writeFrame(1,'target',-100).toString('hex'),'0001000000060106b252ff9c');
  assert.equal(writeFrame(2,'point',0).readUInt16BE(8),45649);
  assert.equal(writeFrame(3,'heartbeat',1).readUInt16BE(8),40608);
  for(const [key,val] of [['target',0],['target',501],['target',-501],['target',0.5],['heartbeat',0],['point',2],['reserve',1],['__proto__',1],[['target'],999]]) {
    assert.throws(()=>writeFrame(5,key,val));
  }
});
function echo(p, operation, now, target = 0, point = 0) {
  const observed = sample(now-1-T,{point,pointAfter:point,battery:point*target},{target,independentWatts:point*target});
  const sent=p.take(operation,now-1,observed);
  return p.acknowledge(sent.frame,now,sent.ticket);
}
function start(journal=new StudyJournal(':memory:', true), input=fixed) {
  const p=new Pilot(journal);
  const a=p.start(sample(),input,T);
  const target=input.mode==='charge'?100:-100;
  assert.equal(a.frame.readInt16BE(10),target);
  assert.equal(echo(p,a,T+10).state,'staged');
  const b=p.step(sample(100,{}, {target}),T+100);
  assert.equal(b.frame.readUInt16BE(8),40608);
  assert.equal(echo(p,b,T+110,target).state,'primed');
  const c=p.step(sample(200,{}, {target}),T+200);
  assert.equal(c.frame.readUInt16BE(8),45649);
  assert.equal(echo(p,c,T+220,target).state,'awaiting-power');
  return p;
}
const active=(dt,edits={},values={})=>sample(dt,{point:1,pointAfter:1,battery:edits.target??100,...values},{target:100,independentWatts:100,measuredAt:T+dt,...edits});
test('echo, measured power, release request and independent restoration are four different outcomes',()=>{
  for (const input of [fixed,discharge]){
    const journal=new StudyJournal(':memory:', true), p=start(journal,input);
    const target=input===discharge?-100:100;
    assert.equal(p.step(active(500,{target,independentWatts:0},{battery:0}),T+500).state,'awaiting-power');
    assert.equal(p.step(active(5000,{target,independentWatts:target}),T+5000).state,'observed');
    const stop=p.step(active(6000,{target}),T+6000,true);
    assert.equal(stop.state,'releasing');
    assert.equal(stop.frame.readInt16BE(10),0);
    assert.equal(stop.frame.readUInt16BE(8),45649);
    assert.equal(echo(p,stop,T+6001,target,1).state,'verifying-release');
    assert.equal(journal.size,1);
    assert.equal(p.step(sample(7000,{}, {nativeRestored:true,physicalStop:true,restoredAt:T+7000}),T+7000).state,'released');
    assert.equal(journal.size,0);
    assert.equal(p.start(sample(),input,T).state,'refused');
  }
});
test('preflight refuses permission, owner, model, stop, firmware and expired approval gaps before staging',()=>{
  for(const bad of [{owner:''},{group:null},{session:''},{role:'member'},{exclusive:false},{attended:false},
    {permission:'view-only'},{permission:'control'},{releaseVerified:false},{directionVerified:false},{target:300},
    {nativeStop:false},{version:'1.2.3.5'},{model:'ES22'},{authorisedUntil:T+59999}]) {
    const j=new StudyJournal(':memory:', true);
    const result=new Pilot(j).start(sample(0,{},bad),fixed,T);
    assert.equal(result.state,'review');assert.equal(result.frame,undefined);assert.equal(j.size,0);
  }
  const es22=sample(0,{},{model:'ES22',qualified:'ES22/1.2.3.4'});
  assert.equal(new Pilot(new StudyJournal(':memory:', true)).start(es22,fixed,T).state,'staging');
});
test('missing, corrupt or late acknowledgements never retry and keep ownership quarantined on restart',()=>{
  for(const damage of ['timeout','exception','stale','wrong-register','wrong-value','wrong-unit','short','extra']){
    const j=new StudyJournal(':memory:', true),p=new Pilot(j);
    let {frame,ticket}=p.take(p.start(sample(),fixed,T),T,sample());
    if(damage==='exception')frame[7]=0x86;
    if(damage==='stale')frame[1]++;
    if(damage==='wrong-register')frame[9]++;
    if(damage==='wrong-value')frame[11]++;
    if(damage==='wrong-unit')frame[6]++;
    if(damage==='short')frame=frame.subarray(0,11);
    if(damage==='extra')frame=Buffer.concat([frame,frame]);
    assert.equal(p.acknowledge(frame,damage==='timeout'?T+2000:T+2,ticket).state,'review');
    assert.equal(new Pilot(j).start(sample(),fixed,T).state,'review');
    assert.equal(p.step(active(4000),T+4000).frame,undefined);
  }
});
test('changed group, firmware, owner, duplicate receipt, lost link or a competing writer prevents further frames',()=>{
  for(const bad of [{main:'beta'},{group:'two'},{link:'new'},{owner:'another'},{session:'next'},{exclusive:false},
    {role:'member'},{at:T+200},{last:T+1001},{version:'other',qualified:'ES21/other'},{target:99}]) {
    const p=start();
    const result=p.step(active(1000,bad),T+1000);
    assert.equal(result.state,'review');assert.equal(result.frame,undefined);
  }
});
test('connection loss can leave a target active or expire it, neither is a confirmed release',()=>{
  for (const retained of [true,false]){
    const j=new StudyJournal(':memory:', true),p=start(j);
    assert.equal(p.step(active(1000),T+1000).state,'observed');
    assert.equal(p.tick(T+16000).state,'review');
    assert.equal(p.step(retained?active(65000):sample(65000),T+65000).state,'review');
    assert.equal(j.size,1);
  }
});
test('heartbeat is conditional on fresh receipts and never extends the fixed end',()=>{
  const p=start();
  for(const t of [5000,10000,15000,20000,25000,30000,35000,40000,45000,50000,55000,58000]){
    const out=p.step(active(t),T+t);
    if(t===25000||t===45000||t===58000){
      assert.equal(out.frame.readUInt16BE(8),t===58000?45649:40608);
      echo(p,out,T+t+1,100,1);
    }else assert.equal(out.frame,undefined);
  }
  assert.equal(p.step(sample(61000,{},{physicalStop:true}),T+61000).state,'review');
});
test('fresh risk changes trigger only a release, never a zero target or a speculative retry',()=>{
  for(const [edit,values] of [[{independentWatts:-100},{}],[{independentWatts:0},{}],[{independentWatts:null},{}],
    [{},{soc:80}],[{},{faults:1}],[{},{connection:'offGrid'}],[{},{portInput:0}]]){
    const p=start();
    const stop=p.step(active(11000,edit,values),T+11000);
    assert.equal(stop.state,'releasing');assert.equal(stop.frame.readUInt16BE(8),45649);
    assert.equal(p.tick(T+13000).state,'review');
  }
});

test('control study refuses orphan renewals, duplicate samples, stale watchdog and unexpected target selection',()=>{
  for (const bad of [{at:T+1000,last:T+1000},{target:0},{target:-100},{values:{point:1,pointAfter:0}}]){
    const p=start();
    p.step(active(1000),T+1000);
    assert.equal(p.step(active(2000,bad),T+2000).state,'review');
  }
  const stalled=start();
  assert.equal(stalled.step(active(16000),T+16000).state,'review');
  const p=new Pilot(new StudyJournal(':memory:', true));
  p.start(sample(),fixed,T);
  assert.equal(p.step(sample(1),T+1).state,'review');
  assert.equal(p.acknowledge(writeFrame(1,'target',100),T+2).state,'review');
});

test('preview IDs expire and old, invalid, interrupted or repeated reads cannot qualify a Flow',async t=>{
  let now=T;
  t.mock.method(Date,'now',()=>now);
  const previews=new PowerPreview();
  let events=0;
  const notify=()=>events++;
  const read=async()=>({snapshot:sample(now-T),current:()=>true});
  await previews.run(fixed,read,notify);
  assert.equal(events,1);
  const first=previews.latest(now);
  assert.ok(first);
  await assert.rejects(previews.run(fixed,read,notify),/busy/);
  assert.equal(previews.latest(now+15000),undefined);
  now+=20000;
  const stop=new AbortController();
  let pending;
  const inflight=previews.run(fixed,()=>new Promise(resolve=>{pending=resolve;}),notify,stop.signal);
  await assert.rejects(previews.run(fixed,read,notify),/busy/);
  stop.abort();
  pending(await read());
  await assert.rejects(inflight,/unavailable/);
  now+=20000;
  await assert.rejects(previews.run(fixed,async()=>({snapshot:sample(),current:()=>true}),notify),/unavailable/);
  now+=20000;
  let pin=true;
  await previews.run(fixed,async()=>({snapshot:sample(now-T),current:()=>pin}),notify);
  assert.notEqual(first.id,previews.latest(now).id);
  pin=false;
  assert.equal(previews.latest(now),undefined);
  assert.equal(events,2);
});

test('all three Flow contracts enforce aggregate, opt-in, expiry, languages and errors without internal details',async()=>{
  const manifest=require('../app.json');
  const setting=manifest.drivers.flatMap(d=>d.settings?.filter(s=>s.id==='local_power_preview').map(s=>[d.id,s.value])??[]);
  assert.deepEqual(setting,[['stream_5000_system',false]]);
  const handlers={};
  const get=id=>({registerRunListener:fn=>{assert(!handlers[id]);handlers[id]=fn;}});
  registerPowerPreview({__:k=>k,flow:{getActionCard:get,getConditionCard:get,getDeviceTriggerCard:get}});
  assert.equal(Object.keys(handlers).length,3);
  for(const id of Object.keys(handlers)){
    const card=Object.values(manifest.flow).flat().find(c=>c.id===id);
    assert.equal(card.args[0].filter,'driver_id=stream_5000_system');
    for(const lang of ['en','de','nl']){
      assert.ok(card.title[lang]&&card.hint[lang]);
      for(const a of card.args.slice(1)) assert.ok(card.titleFormatted[lang].includes('[['+a.name+']]'));
    }
  }
  let last;
  const device={latestPowerPreview:()=>last,previewPower:async i=>{assert.deepEqual(i,fixed);last={id:42,plan:calc(i)};}};
  const a={device,strategy:'charge',watts:100,minutes:1,stopAt:80};
  const yes=handlers.stream_5000_preview_at_least;
  const fire=handlers.stream_5000_power_previewed;
  assert.throws(()=>yes(a),/unavailable/);
  assert.equal(fire(a,{}),false);
  assert.ok(await handlers.stream_5000_preview_power(a));
  assert.equal(fire(a,{id:41}),false);
  assert.equal(fire(a,{id:42}),true);
  assert.equal(yes(a),true);
  assert.equal(yes({...a,watts:101}),false);
  assert.equal(yes({...a,strategy:'solar'}),false);
  await assert.rejects(handlers.stream_5000_preview_power({...a,watts:501}),/invalid/);
  device.previewPower=async i=>calc(i,{portInput:0});
  await assert.rejects(handlers.stream_5000_preview_power(a),
    {message:'power_preview.limits · local_limits.portInput · power_preview.reason.zero'});
  device.previewPower=async()=>{throw Error('private-data');};
  await assert.rejects(handlers.stream_5000_preview_power(a),{message:'power_preview.unavailable'});
});

test('Repair panel is opt-in, mobile safe, localised and clears changed, late and expired previews',async()=>{
  const source=fs.readFileSync('drivers/stream_5000_system/repair/app_account_repair.html','utf8');
  const browser=await chromium.launch();
  try{
    for(const lang of ['en','de','nl']){
      const words=require('../locales/'+lang+'.json');
      const page=await browser.newPage({viewport:{width:320,height:840}});
      await page.clock.install({time:new Date(100000)});
      await page.evaluate(dict=>{
        window.calls=[];
        window.Homey={__:k=>k.split('.').reduce((obj,key)=>obj?.[key],dict),emit:async(name,args)=>{
          calls.push([name,args]);
          if(calls.length===2)await new Promise(ok=>{window.delayed=ok;});
          if(calls.length===4)return {error:'solar'};
          if(calls.length===5)return {error:'solarLoad'};
          if(calls.length===6)return {error:'limits',bound:'inverterInput',reason:'zero'};
          if(calls.length===7)return {error:'limits',bound:'private',reason:'unexpected'};
          return {model:'ES21',version:'1.2.3.4',soc:0,mode:args.mode,watts:100,maxWh:9,validMs:12000};
        }};
      },words);
      await page.setContent(source);
      const panel=page.locator('#power-preview');
      const click=()=>panel.locator('button').click();
      const status=()=>panel.locator('[role=status]').innerText();
      await panel.locator('summary').click();
      assert.deepEqual(await page.evaluate(()=>window.calls),[]);
      await click();
      assert.deepEqual(await page.evaluate(()=>window.calls),[['preview_local_power',{...fixed,minutes:5}]]);
      assert.match(await status(),/100 W/);
      assert.match(await status(),/0%/);
      assert.doesNotMatch(await panel.innerText(),/undefined|power_preview\.|NaN/);
      assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth));
      await page.clock.fastForward(15001);
      assert.equal(await status(),words.power_preview.expired);
      await click();
      await panel.locator('[name=watts]').fill('0');
      await page.evaluate(()=>window.delayed());
      assert.equal(await status(),'');
      await click();
      assert.equal(await status(),words.power_preview.invalid);
      assert.equal(await page.evaluate(()=>window.calls.length),2);
      await panel.locator('[name=watts]').fill('100');
      await panel.locator('select').selectOption('solar');
      const solarLabel=require('../app.json').flow.actions.find(c=>c.id==='stream_5000_preview_power')
        .args[1].values.find(v=>v.id==='solar').title[lang];
      assert.equal(await panel.locator('option:checked').textContent(),solarLabel);
      await click();
      assert.ok((await status()).includes(solarLabel+' · 100 W'));
      await click();
      assert.equal(await status(),words.power_preview.solar);
      await click();
      assert.equal(await status(),words.power_preview.solarLoad);
      await click();
      assert.equal(await status(),[words.power_preview.limits,words.local_limits.inverterInput,
        words.power_preview.reason.zero].join(' · '));
      await click();
      assert.equal(await status(),words.power_preview.limits);
      assert.ok(!(await status()).includes('100 W'));
      await page.close();
    }
  }finally{await browser.close();}
});

test('a supervised reduction requires a new echo and measured response, never extends time or reverses direction',()=>{
  for(const sign of [1,-1]){
    const p=start(new StudyJournal(':memory:', true),sign===1?fixed:discharge);
    const report=(dt,w)=>active(dt,{target:sign*w,independentWatts:sign*w});
    assert.equal(p.step(report(1000,100),T+1000).state,'observed');
    const next=p.step(report(2000,100),T+2000,false,50);
    assert.equal(next.frame.readInt16BE(10),sign*50);
    assert.equal(echo(p,next,T+2010,sign*100,1).state,'awaiting-power');
    assert.equal(p.step(report(3000,50),T+3000).state,'observed');
    assert.equal(p.step(report(4000,50),T+4000,false,100).state,'releasing');
  }
  const p=start();
  assert.equal(p.step(active(5000,{measuredAt:T+500}),T+5000).state,'releasing');
});

test('failed tariff and solar checks cannot create or renew a plan',()=>{
  const price={cost:10,future:12,efficiency:90,margin:1,from:T,until:T+60000};
  assert.equal(new Pilot(new StudyJournal(':memory:', true)).start(sample(),fixed,T,price).state,'review');
  const p=new Pilot(new StudyJournal(':memory:', true));
  const target=p.start(sample(),solar,T);
  assert.equal(target.frame.readInt16BE(10),250);
  echo(p,target,T+1);
  assert.equal(p.step(sample(100,{grid:0},{target:250}),T+100).state,'review');
});

test('preview explains only the failing directional bound and preserves zero, missing and invalid distinctions', () => {
  const { previewFailure } = require('../.homeybuild/lib/stream5000Preview');
  for (const [intent,keys] of [[fixed,['availableCharge','chargeLimit','portInput','meterInput','inverterInput']],
    [discharge,['availableDischarge','dischargeLimit','portOutput','meterOutput','inverterOutput']]]) {
    for (const key of keys) for (const [n,reason] of [[null,'missing'],[undefined,'missing'],[-1,'invalid'],
      [0,'zero'],[99,'low'],[100001,'invalid']]) {
      assert.throws(() => calc(intent, { [key]: n }), error => {
        assert.deepEqual(previewFailure(error),{error:'limits', bound:key, reason});
        return true;
      });
    }
  }
  assert.throws(() => calc(fixed, {meterInput:null}, {invalidKeys:['meterInput']}), error => {
    assert.deepEqual(previewFailure(error),{error:'limits',bound:'meterInput',reason:'invalid'});
    return true;
  });
  assert.deepEqual(previewFailure(Object.assign(Error('limits'), {bound:'private',reason:'private'})),{error:'limits'});
  assert.deepEqual(previewFailure(Error('private')),{error:'unavailable'});
  assert.equal(calc(solar, { inverterInput: 10 }).watts, 10);
  assert.equal(calc(fixed,{dischargeLimit:null}).watts, 100);
});
