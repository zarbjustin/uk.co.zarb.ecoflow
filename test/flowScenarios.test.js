'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const manifest = require('../app.json');
const { Edge, EnergyWatch, evaluate, registerEnergyCards, snapshot } = require('../.homeybuild/lib/energyFlows');
const { withCapacity, spareSolar, meetsDemand } = require('../.homeybuild/lib/energyAdvice');
const T = 100000;
const s = (value, at=T, epoch=7, until=at+10000) => ({value, at, epoch, until});
const settle = () => new Promise(resolve=>setImmediate(resolve));
function handlers() {
  const listeners = new Map();
  const card = id => ({ registerRunListener(fn) { assert(!listeners.has(id),id); listeners.set(id,fn); } });
  registerEnergyCards({flow:{getActionCard:card, getDeviceTriggerCard:card, getConditionCard:card}});
  return listeners;
}
function supply(at, pvSession, batteryEpoch, watts) {
  const solar={...s(watts,at,6),companion:pvSession};
  const surplus=spareSolar(solar,s(200,at,batteryEpoch),s(-1000,at,batteryEpoch),s(0,at,batteryEpoch),at);
  return {solar,surplus};
}

test('all sixteen additions register exactly once, include each argument and translate each tag',async ()=>{
  const map=handlers();
  const Module = require('node:module');
  const load = Module._load;
  let Driver;
  try {
    Module._load = function(name,...args) {return name==='homey'?{Device:class{},Driver:class{}}:load.call(this,name,...args);};
    Driver = require('../.homeybuild/drivers/stream_unit/driver');
  } finally {Module._load=load;}
  const driver = new Driver();
  driver.log=()=>{};
  driver.homey={flow:{getDeviceTriggerCard:id=>({registerRunListener:listener=>{
    assert(!map.has(id)); map.set(id,listener);
  }})}};
  await driver.onInit();
  const newCards={
    triggers:['solar_surplus_low_held','meter_headroom_above_held','battery_temperature_low','stream_unit_became_idle'],
    conditions:['stream_unit_level','stream_unit_activity','smartmeter_grid_power_at_most','meter_ct2_current',
      'meter_headroom_at_least','solar_generation_power','solar_surplus_at_most','battery_at_limit','battery_temperature'],
    actions:['meter_read_headroom','solar_read_surplus','battery_read_runtime'],
  };
  for(const [group,ids] of Object.entries(newCards)) for(const id of ids) {
    const c=manifest.flow[group].find(row=>row.id===id);
    assert(c && map.has(id),id);
    assert.equal(c.args[0].name,'device');
    if(group==='actions') assert.equal(c.advanced,true);
    for(const lang of ['en','nl','de']){
      assert(c.title[lang].length>0,id);
      if(c.hint) assert(c.hint[lang].length>0,id);
      const fmt=c.titleFormatted?.[lang]??'';
      const placeholders=Array.from(fmt.matchAll(/\[\[(\w+)\]\]/g),m=>m[1]);
      assert.deepEqual(placeholders.sort(),c.args.slice(1).map(a=>a.name).sort(),id);
      for(const a of [...c.args.slice(1),...(c.tokens||[])]) {
        assert(a.title[lang],id);
        for(const v of a.values||[]) assert(v.title[lang],id);
      }
    }
  }
});

test('registered rechecks use the selected physical unit and clamp opposite grid directions to zero',()=>{
  const map=handlers();
  for(const kind of ['level','activity']){
    const device={unitCondition:(field,a)=>field===kind&&a.device===device};
    assert.equal(map.get('stream_unit_'+kind)({device}),true);
  }
  const check=(value,direction,watts)=>map.get('smartmeter_grid_power_at_most')({device:{verifiedGridWatts:()=>value},direction,watts});
  for(const dir of ['import','export']) {
    const sign=dir==='import'?1:-1;
    assert(check(0,dir,0));
    assert(check(sign*500,dir,500));
    assert(!check(sign*501,dir,500));
    assert(check(-sign*500,dir,0));
  }
  for(const x of [undefined,null,'0',NaN,Infinity,100001]){
    assert.throws(()=>check(x,'import',10));
    assert.throws(()=>check(0,'import',x));
  }
  assert.throws(()=>check(0,'bad',0));
});

test('direct CT1 alone can supply headroom, export cannot boost it, CT2 is independent',()=>{
  const a={limit:3000,level:500};
  const view={direct:s(2500),ct2:s(0)};
  assert(evaluate('meter_headroom_at_least',a,view,T));
  assert(evaluate('meter_ct2_current',{},view,T));
  assert(!evaluate('meter_ct2_current',{},{direct:s(0)},T));
  assert(!evaluate('meter_ct2_current',{},{ct2:s(1,T+1)},T));
  assert.deepEqual(snapshot('meter_read_headroom',a,view,T),{direct_w:2500,import_w:2500,export_w:0,headroom_w:500});
  assert.deepEqual(snapshot('meter_read_headroom',a,{direct:s(-500)},T),{direct_w:-500,import_w:0,export_w:500,headroom_w:3000});
  assert.equal(snapshot('meter_read_headroom',a,{direct:s(3100)},T).headroom_w,-100);
  for(const v of [{source:'linked',ct2:s(1)},{direct:s(1,T+1)},{direct:s(1,T-10000)},{direct:s(100001)}]) {
    assert.throws(()=>evaluate('meter_headroom_at_least',a,v,T));
    assert.throws(()=>snapshot('meter_read_headroom',a,v,T));
  }
  for(const limit of [0, -1, 100001, '1000', NaN]) assert.throws(()=>snapshot('meter_read_headroom',{limit},view,T));
  assert.throws(()=>evaluate('meter_headroom_at_least',{limit:100,level:101},view,T));
});

test('headroom requires sustained newer direct receipts and restarts after relay gaps',()=>{
  const edge=new Edge();
  const run=(t,w,epoch=1)=>edge.observe('meter_headroom_above_held',{limit:3000,level:500,seconds:2},
    w===null?{source:'linked'}:{direct:s(w,T+t,epoch)},T+t);
  assert.equal(run(0,2400),undefined);
  assert.equal(run(2000,2500),undefined);
  assert.equal(run(2100,2400),undefined);
  assert.equal(run(4000,null),undefined);
  assert.equal(run(4200,2000),undefined);
  assert.equal(run(6200,2000,2),undefined);
  assert.equal(run(8199,2000,2),undefined);
  assert.equal(run(8200,2000,2),1000);
  assert.equal(run(11000,2000,2),undefined);
});

test('Solar checks distinguish a real zero, strict comparisons, missing generation and missing load',()=>{
  const v=supply(T,1,2,0);
  assert(evaluate('solar_surplus_at_most',{level:0},v,T));
  assert(evaluate('solar_generation_power',{level:1,direction:'below'},v,T));
  assert(!evaluate('solar_generation_power',{level:0,direction:'below'},v,T));
  assert(evaluate('solar_generation_power',{level:0,direction:'at_most'},v,T));
  assert(!evaluate('solar_generation_power',{level:0,direction:'above'},v,T));
  assert.throws(()=>evaluate('solar_generation_power',{level:0,direction:'bad'},v,T));
  assert.throws(()=>evaluate('solar_surplus_at_most',{level:0},{solar:s(0)},T));
  assert.throws(()=>evaluate('solar_generation_power',{level:1,direction:'below'},v,T+10000));
  assert.deepEqual(snapshot('solar_read_surplus',{},v,T),{generation_w:0,surplus_w:0});
  const solar=s(850);
  const surplus=spareSolar(solar,s(200,T-5000),s(-800),s(100),T);
  assert.deepEqual(snapshot('solar_read_surplus',{},{solar,surplus},T),{generation_w:850,surplus_w:550});
  for(const x of [{epoch:4},{pvSession:4},{at:T-5001},{until:T},{value:-1},{value:900},{companion:null}])
    assert.throws(()=>snapshot('solar_read_surplus',{},{solar,surplus:{...surplus,...x}},T));
  assert.equal(spareSolar(solar,s(200,T,8),s(-800),s(100),T),undefined);
  assert.equal(spareSolar(solar,s(200),s(-800,T,8),s(100),T),undefined);
});

test('battery limits are inclusive, require matching sessions and do not infer a disabled reserve',()=>{
  for(const [limit,level,sign] of [['reserve',20,1],['ceiling',80,-1]]){
    const check=(soc,field=s(level))=>evaluate('battery_at_limit',{limit},{charge:s(soc),[limit]:field},T);
    assert(check(level));
    assert(!check(level+sign));
    assert(check(level-sign));
    for(const field of [s(20,T,3),s(20,T-10000),s(-1),s(101),null]) assert.throws(()=>check(level,field));
    assert.throws(()=>check(101));
  }
  assert.throws(()=>evaluate('battery_at_limit',{limit:'wrong'},{charge:s(40),ceiling:s(80)},T));
  assert(evaluate('battery_temperature',{direction:'below',level:0},{temperature:s(-5)},T));
  assert(!evaluate('battery_temperature',{direction:'above',level:25},{temperature:s(25)},T));
  assert.throws(()=>evaluate('battery_temperature',{direction:'below',level:40},{charge:s(0)},T));
  assert.throws(()=>evaluate('battery_temperature',{direction:'above',level:-41},{temperature:s(25)},T));
});

test('runtime is truncated, honours the higher floor and reserve, and agrees with demand at minute boundaries',()=>{
  const estimate=(view,watts=1000,efficiency=90)=>snapshot('battery_read_runtime',{watts,efficiency},view,T);
  const capacity=(charge,floor,reserve,ceiling)=>withCapacity({
    charge:s(charge),floor:s(floor),reserve:s(reserve),ceiling:s(ceiling),
  },10,T);
  assert.deepEqual(estimate(capacity(40,20,5,90)),{usable_kwh:2,minutes:108});
  assert.deepEqual(estimate(capacity(40,5,20,90)),{usable_kwh:2,minutes:108});
  assert.deepEqual(estimate(capacity(10,20,5,90)),{usable_kwh:0,minutes:0});
  assert.throws(()=>estimate(capacity(40,70,20,60)));
  assert.throws(()=>estimate({space:s(3)}));
  for(const value of [0,0.5,1,4.12,20,200]) for(const watts of [101,500,1000,20000]) {
    const {minutes}=estimate({usable:s(value)},watts,85);
    const ref=Math.floor(value*1000*85*60/(100*watts));
    assert.equal(minutes,ref);
    for(const delta of [-1,0,1]) {
      const m=minutes+delta;
      if(m>=1 && m<=1440) assert.equal(meetsDemand(value,watts,m,85),m<=minutes);
    }
  }
  for(const x of [0,NaN,100001,-1,'10',null]){
    assert.throws(()=>estimate({usable:s(1)},x));
    assert.throws(()=>estimate({usable:s(1)},1000,x));
  }
  assert.throws(()=>estimate({usable:s(1,T-10000)}));
  assert.throws(()=>estimate({usable:s(1)},1000,101));
});

test('the three Advanced Flow actions publish only their declared numeric tags and reject missing input',async t=>{
  t.mock.method(Date,'now',()=>T);
  const map=handlers();
  for(const [id,args,view] of [
    ['meter_read_headroom',{limit:3000},{direct:s(1000)}],
    ['solar_read_surplus',{},supply(T,1,5,1000)],
    ['battery_read_runtime',{watts:500,efficiency:90},{usable:s(1)}],
  ]){
    let reads=0;
    const watch=new EnergyWatch({homey:{clock:{getTimezone:()=>{throw Error('unexpected daily update');}}}},(now,include)=>{
      assert.equal(include,id==='solar_read_surplus');
      assert.equal(now,T);
      return ++reads===1 ? Object.freeze({...view,counter:s(1)}) : {};
    });
    const run=()=>map.get(id)({...args,device:{energyWatch:watch}});
    const tokens=await run();
    const spec=manifest.flow.actions.find(c=>c.id===id);
    assert.deepEqual(Object.keys(tokens).sort(),spec.tokens.map(x=>x.name).sort());
    assert(Object.values(tokens).every(Number.isFinite));
    assert.equal(reads,1);
    await assert.rejects(run);
  }
});

test('a Solar hold rejects delayed dispatch if its session changes or the reading is lost even briefly',async t=>{
  const id='solar_surplus_low_held';
  let now=T, input=supply(now,1,8,200), tick;
  t.mock.method(Date,'now',()=>now);
  const card=new EventEmitter();
  const args={level:0,seconds:1};
  const calls=[];
  card.getArgumentValues=async()=>[args,args,{level:-1,seconds:1},{level:0,seconds:0}];
  card.trigger=async(_device,tokens,state)=>{calls.push({tokens,state});await settle();};
  const dev={ homey:{flow:{getDeviceTriggerCard:key=>key===id?card:null},
    setInterval:fn=>{tick=fn;return 1;},clearInterval:()=>{tick=null;}}};
  const watch=new EnergyWatch(dev,(_now,surplus)=>{ assert(surplus); return input; });
  watch.start('solar');await settle();
  t.after(()=>watch.stop());
  const step=(ms,session,battery=8)=>{now=T+ms;input=supply(now,session,battery,200);tick();};
  tick();now+=1000;tick();assert.equal(calls.length,0,'same receipt cannot finish a hold');
  step(1100,1);
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].tokens,{reading:0});
  const accept=()=>watch.accepts(id,args,calls.at(-1).state);
  assert(accept());
  input=supply(now,2,8,200);assert(!accept());
  step(1200,2);
  step(2000,2,9);step(2400,2,9);
  assert.equal(calls.length,1);
  step(3000,2,9);
  assert.equal(calls.length,2);assert(accept());
  input={};tick();assert(!accept());
  step(3200,2,9);
  assert(!accept(),'a queued event cannot revive when data returns');
  watch.stop();assert.equal(tick,null);
});

test('running the new surplus condition only requests matching battery inputs when needed', t=>{
  t.mock.method(Date,'now',()=>T);
  const map=handlers();
  const reads=[];
  const device={energyWatch:new EnergyWatch({},(now,include)=>{reads.push(include);return supply(now,1,2,300);})};
  assert(map.get('solar_generation_power')({device,direction:'above',level:200}));
  assert(map.get('solar_surplus_at_most')({device,level:100}));
  assert.deepEqual(reads,[false,true]);
});

test('changing the Solar session resets an active timer and permits one new sustained alert', () => {
  const edge=new Edge();
  let ms=1000;
  const obs = pvSession => edge.observe('solar_surplus_low_held',{level:100,seconds:2},{
    surplus:{at:ms,until:ms+5000,value:50,epoch:1,companion:2,pvSession},
  },ms);
  assert.equal(obs('a'),undefined);
  ms+=1000;assert.equal(obs('a'),undefined);
  ms+=1000;assert.equal(obs('a'),50);
  ms+=1000;assert.equal(obs('b'),undefined);
  ms+=1000;assert.equal(obs('b'),undefined);
  ms+=1000;assert.equal(obs('c'),undefined);
  ms+=1999;assert.equal(obs('c'),undefined);
  ms+=1;assert.equal(obs('c'),50);
  ms+=3000;assert.equal(obs('c'),undefined);
});

test('a low temperature requires a new crossing, never the first cold report following a gap',()=>{
  const edge=new Edge();
  const run=(ms,value,epoch=1)=>edge.observe('battery_temperature_low',{level:5},
    value===undefined?{}:{temperature:s(value,T+ms,epoch)},T+ms);
  assert.equal(run(0,2),undefined);
  assert.equal(run(100,5),undefined);
  assert.equal(run(200,4),4);
  assert.equal(run(300,1),undefined);
  assert.equal(run(400,10),undefined);
  assert.equal(run(500,undefined),undefined);
  assert.equal(run(600,-1),undefined);
  assert.equal(run(700,7),undefined);
  assert.equal(run(800,2,2),undefined);
  assert.equal(run(900,5,2),undefined);
  assert.equal(run(1000,0,2),0);
});

test('an efficiency of 90 percent gives complete minutes and rejects fractional percent syntax',()=>{
  // 1500 Wh * 90% = 1350 Wh delivered. At 650 W, 124 complete minutes fit, 125 do not.
  const run = efficiency => snapshot('battery_read_runtime',{watts:650,efficiency},{usable:s(1.5)},T);
  assert.equal(run(90).minutes,124);
  assert.throws(()=>run(0.9));
  assert.equal(meetsDemand(1.5,650,124,90),true);
  assert.equal(meetsDemand(1.5,650,125,90),false);
});

test('a long scheduler pause cannot bridge a hold, even when the samples have a longer lifetime',()=>{
  const edge=new Edge();
  const step=ms=>edge.observe('solar_surplus_low_held',{level:50,seconds:5},
    {surplus:s(10,T+ms,1,T+ms+30000)},T+ms);
  assert.equal(step(0),undefined);
  assert.equal(step(4000),undefined);
  assert.equal(step(20000),undefined);
  assert.equal(step(24999),undefined);
  assert.equal(step(25000),10);
});

test('only a matching pending rule can be revoked by failure to read its inputs at dispatch',async t=>{
  const id='meter_headroom_above_held';
  let now=T,failed=false,tick,state;
  t.mock.method(Date,'now',()=>now);
  const card=new EventEmitter();
  const args={limit:3000,level:1000,seconds:1};
  card.getArgumentValues=async()=>[args];
  card.trigger=async(_device,_tokens,st)=>{state=st;await settle();};
  const watch=new EnergyWatch({homey:{flow:{getDeviceTriggerCard:key=>key===id?card:null},
    setInterval:fn=>{tick=fn;return 1;},clearInterval:()=>{tick=null;}}},()=>{
    if(failed) throw Error('unavailable');
    return {direct:s(500,now)};
  });
  t.after(()=>watch.stop());
  watch.start('meter');await settle();
  tick();now+=1000;tick();
  assert(state);
  assert(!watch.accepts(id,{...args,level:900},state));
  assert(watch.accepts(id,args,state));
  failed=true;
  assert(!watch.accepts(id,args,state));
  failed=false;
  assert(!watch.accepts(id,args,state),'no retry against a later successful read');
});

test('relay cannot certify fresh CT1 and a suspended interval cannot emit a false solar recovery',()=>{
  for(const [id,key] of [['meter_reading_health','direct'],['solar_reporting_health','solar']]){
    for(const change of ['lost','recovered']){
      const edge=new Edge();
      const read=(ms,present)=>edge.observe(id,{change,seconds:20},
        {source:'linked',[key]:present?s(0,T+ms):undefined},T+ms);
      assert.equal(read(0,true),undefined);
      assert.equal(read(5000,false),undefined);
      assert.equal(read(15000,false),undefined);
      assert.equal(read(25000,false),change==='lost'?'lost':undefined);
      assert.equal(read(26000,true),change==='recovered'?'recovered':undefined);
      assert.equal(read(30000,false),undefined);
      assert.equal(read(60000,false),undefined);
      assert.equal(read(61000,true),undefined);
    }
  }
});
