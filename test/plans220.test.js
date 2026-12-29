'use strict';
const { test }=require('node:test');
const assert=require('node:assert/strict');
const {windowAdvice,saveAdvice,currentAdvice,hasShortfall,PeakAdvice}=require('../.homeybuild/lib/windowAdvice');
const {ScheduleActivity}=require('../.homeybuild/lib/scheduleActivity');
const T=Date.UTC(2026,11,25,23,59);
const power=(at,value,epoch=1)=>({epoch,at,until:at+150000,value});
const plan={from:T/1000,end:T/1000+10800,efficiency:90,watts:650,forecast:0,kind:'none',buy:25,sell:13,unit:'GBp',lifetime:300};
test('a three-hour window applies losses once and keeps signed import, export and currency separate',()=>{
 assert.deepEqual(windowAdvice(plan,power(T,1.5),T).tags,{usable_kwh:1.5,demand_kwh:1.95,delivered_kwh:1.35,
 shortfall_kwh:0.6,import_cost:0.15,export_rate:0.13,currency:'GBP',forecast_minutes:0});
 const net=windowAdvice({...plan,unit:'GBP',buy:-.25,sell:.13},power(T,1.5),T).tags;
 assert.equal(net.import_cost,-.15);
 assert.equal(net.export_rate,.13);
 assert.equal(windowAdvice({...plan,unit:'ct',buy:-25},power(T,1.5),T).tags.currency,'EUR');
 assert.equal(windowAdvice({...plan,unit:'EUR',buy:-.25},power(T,1.5),T).tags.import_cost,-.15);
});
test('absolute timestamps give one result across midnight and both UK clock changes',()=>{
 for(const [start,hours] of [[T,3],[Date.UTC(2026,2,29,0),2],[Date.UTC(2026,9,24,23),4]]){
  const r=windowAdvice({...plan,from:start/1000,end:start/1000+hours*3600,watts:1000},power(start,1),start);
  assert.equal(r.tags.demand_kwh,hours);
  assert.equal(r.tags.shortfall_kwh,hours-.9);
 }
});
test('unknown forecast, absent reserve-derived capacity and malformed or stale windows cannot yield advice',()=>{
 for(const changes of [{unit:'p'},{kind:'auto'},{forecast:1},{forecast:-1},{efficiency:0},{efficiency:110},
   {from:plan.from+1},{from:plan.from-31},{watts:Infinity},{buy:NaN},{lifetime:0},{end:plan.from},{end:plan.from+86401}]){
  assert.throws(()=>windowAdvice({...plan,...changes},power(T,1),T));
 }
 assert.throws(()=>windowAdvice(plan,undefined,T));
 assert.throws(()=>windowAdvice(plan,power(T-150000,1),T));
});
function fixture(main='ES22TEST0000'){
 const ctx={main,epoch:1,amount:1.5,mode:'generating',members:[main,'BK61TEST0000'],enabled:true};
 const solar={getAvailable:()=>true,settingsSolar:()=>({kind:'linked',main:ctx.main,members:ctx.members,progress:{status:ctx.mode}})};
 ctx.tiles=[solar];
 ctx.device={energyReporter:()=>ctx.main,getAvailable:()=>ctx.enabled,
  homey:{drivers:{getDriver:id=>({getDevices:()=>id==='stream_solar'?ctx.tiles:[]})}},
  energyWatch:{view:()=>({usable:{...power(T,ctx.amount,ctx.epoch),basis:'capacity'}})}};
 return ctx;
}
const run=(f,opts={})=>saveAdvice({...plan,kind:'system',forecast:.3,device:f.device,...opts},T);
test('linked original PV counts once in an AC 5000 estimate and the condition expires even if inverted',()=>{
 const f=fixture();
 const r=run(f);assert.equal(r.shortfall_kwh,.3);assert.equal(r.forecast_minutes,180);
 assert.equal(hasShortfall(f.device,T+1000),true);
 assert.equal(currentAdvice(f.device,T+500).remainingMs,149500);
 assert.throws(()=>!hasShortfall(f.device,T+150000));
 assert.equal(currentAdvice(f.device,T+1),undefined);
 assert.equal(run(f,{forecast:3}).shortfall_kwh,0);
 assert.equal(hasShortfall(f.device,T+1),false);
});
test('a stale or conflicting Solar source, changed topology, offline period, expiry or reconnect invalidates the plan',()=>{
 for(const change of [f=>f.tiles.push(f.tiles[0]),f=>f.tiles=[],f=>f.mode='unverified',f=>f.epoch++,f=>f.main='ES21TEST0001',
 f=>f.members[1]='BK61TEST1234',f=>f.amount=1,f=>f.enabled=false]){
   const f=fixture();run(f);change(f);
   assert.throws(()=>!hasShortfall(f.device,T+1));assert.equal(currentAdvice(f.device,T+1),undefined);
 }
 const f=fixture();f.tiles=[];assert.throws(()=>run(f));
 run(f,{kind:'none',forecast:0,lifetime:3});assert.equal(hasShortfall(f.device,T+2999),true);
 assert.throws(()=>!hasShortfall(f.device,T+3000));
});
test('plans stay on the selected device and an unsuccessful update retires the earlier advice',()=>{
 const a=fixture('ES21TEST0000'), b=fixture('BK61TEST0001');
 run(a);assert.equal(currentAdvice(b.device,T),undefined);
 assert.throws(()=>run(a,{kind:'invalid'}));assert.throws(()=>hasShortfall(a.device,T));
});
const task={enabled:true,startMinute:1380,endMinute:360,chargeW:500};
function schedule(m,t,actual,opts={}) {
 const row=value=>({at:t-20,value,stale:false,clockZone:'Europe/London'});
 const fields={mode:row('custom'),tasks:row(opts.tasks??[task]),...opts.fields};
 return m.inspect(opts.main??'A',fields,opts.zone??'Europe/London',
   actual==null?undefined:power(opts.sampleAt??t,actual,opts.epoch),t,opts.advance??true);
}
test('23:00–06:00 mismatch crosses midnight once, with exactly one recovery on measured direction',()=>{
 const m=new ScheduleActivity();const events=[];
 for(let n=0;n<=16;n++){
   const v=schedule(m,T+n*10000,n<15?0:80);
   if(v.change) events.push([n,v.change]);
   if(n===12) {
     assert.equal(v.seconds,120);
     assert.equal(v.status,'mismatch');
     assert.equal(schedule(m,T+n*10000,0,{advance:false}).event.id,v.event.id);
   }
   if(n===15){assert.equal(v.status,'match');assert.equal(v.measured,80);assert.equal(v.watts,500);}
 }
 assert.deepEqual(events,[[12,'mismatch'],[15,'recovery']]);
 assert.equal(schedule(m,T+361*60000,300).status,'clock');
});
test('schedule targets and measured watts use the same sign for discharging and charging',()=>{
 for (const [row,watts,measured] of [
   [{...task,chargeW:undefined,dischargeW:100},-100,-92],
   [task,500,497],
   [{...task,chargeW:undefined,dischargeW:100},-100,92],
 ]) {
   const v=schedule(new ScheduleActivity(),T,measured,{tasks:[row]});
   assert.equal(v.watts,watts);
   assert.equal(v.measured,measured);
   assert.equal(v.status,watts*measured>0?'match':'waiting');
 }
});
test('idle versus absent, zero targets, ambiguous tasks and stale settings remain distinct',()=>{
 const m=new ScheduleActivity();
 assert.equal(schedule(m,T,null).status,'gap');
 assert.equal(schedule(m,T,0).status,'waiting');
 assert.equal(schedule(m,T,-6,{tasks:[{...task,chargeW:undefined,dischargeW:100}]}).status,'match');
 assert.equal(schedule(m,T,0,{tasks:[{...task,chargeW:0}]}).status,'zero');
 assert.equal(schedule(m,T,500,{tasks:[task,task]}).status,'overlap');
 assert.equal(schedule(m,T,500,{zone:'bad'}).status,'unknown');
 assert.equal(schedule(m,T,500,{fields:{mode:{value:'custom',stale:false,at:T-180000}}}).status,'unknown');
 assert.equal(schedule(m,T,500,{fields:{tasks:{value:[task],at:T-180000,clockZone:'Europe/London',stale:false}}}).status,'unknown');
 assert.equal(schedule(m,T,500,{sampleAt:T-30000}).status,'gap');
});
test('relink, lost receipt, replaced task or unmatched repeated receipt cannot manufacture a recovery',()=>{
 for(const opts of [{main:'B'},{epoch:2},{tasks:[{...task,chargeW:501}]},{sampleAt:T}]){
  const m=new ScheduleActivity();
  for(let n=0;n<=12;n++)schedule(m,T+n*10000,-50);
  assert.equal(schedule(m,T+130000,100,opts).change,undefined);
 }
 const m=new ScheduleActivity();
 for(let n=0;n<=12;n++)schedule(m,T+n*10000,0);
 assert.equal(schedule(m,T+150000,100).change,undefined);
 m.reset();assert.equal(schedule(m,T+151000,60).change,undefined);
});
const load={request:700,limit:4000,controller:'practice',priority:'clear',observed:T/1000,seconds:30};
test('direct CT1 already includes downstream loads, negative import is no bonus and a meter cannot imply PV',()=>{
 const p=new PeakAdvice();
 assert.deepEqual(p.assess(load,power(T,3200),T),{eligible:true,reason:'within',headroom_w:800,assumed_w:700,valid_seconds:30});
 const r=new PeakAdvice().assess({...load,request:4250},power(T,-500),T);
 assert.equal(r.eligible,false);assert.equal(r.headroom_w,4000);assert.equal(r.surplus,undefined);
 assert.equal(new PeakAdvice().assess(load,undefined,T).reason,'meter');
 assert.equal(new PeakAdvice().assess(load,power(T-5001,0),T).reason,'meter');
});
test('an out-of-order priority, conflicting controller or missing tag yields no recommendation',()=>{
 for(const opts of [{controller:'unknown'},{controller:'external'},{priority:undefined},{priority:'busy'}]){
   const a=new PeakAdvice();assert.deepEqual(a.assess({...load,...opts},power(T,10),T),{eligible:false,reason:'ownership'});
   assert.equal(a.assess(load,power(T,10),T).reason,'timing');
   assert.equal(a.assess({...load,observed:T/1000+1},power(T+1000,10),T+1000).reason,'ownership');
 }
 assert.equal(new PeakAdvice().assess(load,power(T,1),T+30000).reason,'expired');
 assert.equal(new PeakAdvice().assess({...load,observed:T/1000+1},power(T,1),T).reason,'timing');
});
test('all eight Flow examples correspond to localised, installed card contracts',()=>{
 const m=require('../app.json'); const cards=Object.values(m.flow).flat();
 for(const lang of ['en','de','nl']){
   const l=require('../locales/'+lang+'.json');
   assert.equal(Object.keys(l.recipe_cards).length,8);
   for(const [id,title] of Object.entries(l.recipe_cards)){
     const c=cards.find(item=>item.id===id);
     assert.equal(c.title[lang],title);assert.ok(c.args[0].filter.startsWith('driver_id='));
   }
 }
});
