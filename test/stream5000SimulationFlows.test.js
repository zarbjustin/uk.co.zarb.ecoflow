'use strict';
const test=require('node:test');
const a=require('node:assert/strict');
const {example,BatterySimulation,registerBatterySimulation}=require('../.homeybuild/lib/stream5000Simulation');
const defaults={scenario:'clear',strategy:'discharge',watts:150,minutes:5};
function setup(){
  const fns={}, signals=[];
  const card=id=>({registerRunListener:fn=>{a.ok(!fns[id]); fns[id]=fn;},
    trigger:async(device,tokens,state)=>signals.push({device,tokens,state,id})});
  const homey={__:k=>k,flow:{getDeviceTriggerCard:card,getConditionCard:card,getActionCard:card}};
  registerBatterySimulation(homey);
  function create(){
    const cache=new BatterySimulation();
    return {epoch:1,currentSimulation(){return cache.current(this.epoch);},
      simulateBattery(input,back,publish){return cache.run(input,back,this.epoch,publish);}};
  }
  const device=create();
  return {device,create,signals,
    plan:args=>fns.stream_5000_simulate_plan({device,...defaults,...args}),
    back:scenario=>fns.stream_5000_simulate_return({device,scenario}),
    check:check=>fns.stream_5000_simulation_check({device,check}),
    when:(event,state,d=device)=>fns.stream_5000_simulation_event({device:d,event},state)};
}

test('simulated WHEN, IF and THEN are scoped, expiring and separate from physical preview and controls',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const {device,create,signals,plan,back,check,when}=setup();
  a.throws(()=>check('native'),/expired/);
  await plan({strategy:'solar',watts:500});
  const {state,id,tokens}=signals[0];
  a.equal(id,'stream_5000_simulation_event');a.deepEqual(tokens,{example:'battery_simulation.simulated · battery_simulation.ready · battery_simulation.solar · 150 W · 5 min'});
  a.equal(device.currentSimulation().result.watts,150);
  a.equal(when('ready',state),true);
  a.equal(when('interrupted',state),false);
  a.equal(when('ready',state,create()),false);
  a.equal(check('ready'),true);a.equal(check('native'),false);
  await a.rejects(plan({}),/invalid/);a.equal(signals.length,1);
  t.mock.timers.tick(10000);
  await back('confirmed');
  a.equal(when('ready',state),false);a.equal(when('restored',signals[1].state),true);
  a.equal(check('native'),true);a.throws(()=>check('capacity'),/expired/);
  t.mock.timers.tick(14999);a.equal(check('native'),true);
  t.mock.timers.tick(1);a.throws(()=>check('native'),/expired/);
  a.equal(when('restored',signals[1].state),false);
  await back('lost');
  a.equal(when('unknown',signals[2].state),true);
  for(const key of ['native','ready','reserve','capacity','invalid'])a.throws(()=>check(key),/expired/);
  device.epoch++;
  a.equal(when('unknown',signals[2].state),false);
  device.epoch=null;
  t.mock.timers.tick(20000);await a.rejects(plan({}),/invalid/);a.equal(signals.length,3);
});

test('all examples reject unsafe fields, impossible values and unknown cases',()=>{
  for(const args of [{strategy:'return'},{scenario:'confirmed'},{minutes:31},{watts:501},
    {watts:0},{watts:1.5},{minutes:0},{minutes:NaN},{watts:'200'}]){
    a.throws(()=>example({...defaults,...args},false));
  }
  a.throws(()=>example(defaults,true));
  for(const strategy of ['solar','charge','discharge']){
    for(const scenario of ['clear','scheduled','reserve','other','lost','limited']){
      const r=example({...defaults,strategy,scenario},false);
      const allowed=scenario==='clear'||(scenario==='reserve'&&strategy!=='discharge');
      a.equal(r.event,allowed?'ready':scenario==='lost'?'unknown':'interrupted');
      a.equal(r.watts,allowed?150:null);a.equal(r.minutes,allowed?5:null);
      if(scenario==='limited')a.equal(r.capacity,false);
      if(scenario==='other')a.equal(r.native,false);
      if(scenario==='scheduled')a.equal(r.native,true);
      if(scenario==='reserve')a.equal(r.above,false);
    }
  }
  a.equal(example({...defaults,scenario:'limited',watts:50},false).event,'ready');
});
test('failed dispatch, clock reversal, lifecycle changes and loops cannot revive an example',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const sim=new BatterySimulation();
  await a.rejects(sim.run(defaults,false,1,async()=>{throw Error('internal');}),/^Error: event$/);
  a.equal(sim.current(1),undefined);
  t.mock.timers.tick(12000);
  await sim.run(defaults,false,1,async()=>{
    t.mock.timers.tick(11000);
    await a.rejects(sim.run(defaults,false,1,async()=>{}),/busy/);
  });
  a.equal(sim.current(1,111999),undefined);a.equal(sim.current(1),undefined);
  await sim.run(defaults,false,1,async()=>{});
  sim.clear();a.equal(sim.current(1),undefined);
});

test('fictional outcomes never imply confirmed handback or authority',async()=>{
  for(const event of ['target','expired','conflict','stopped','cancelled']){
    const f=setup();
    if(['cancelled','stopped'].includes(event))await f.back(event);
    else await f.plan({scenario:event});
    const {state}=f.signals[0];
    a.equal(f.when(event,state),true);
    a.equal(f.when('restored',state),false);
    a.equal(f.when(event,state,f.create()),false);
    a.equal(f.check('ready'),false);
    for(const key of ['native','healthy','chargeOK','dischargeOK','capacity','reserve','surplus'])a.throws(()=>f.check(key));
    if(event==='conflict')a.equal(f.check('exclusive'),false);
    else a.throws(()=>f.check('exclusive'));
  }
});
test('simulated conditions require evidence for the requested strategy',async()=>{
  for(const strategy of ['charge','discharge','solar']){
    for(const scenario of ['clear','other','limited','scheduled','lost','reserve']){
      const f=setup();
      await f.plan({strategy,scenario});
      if(scenario==='lost'){
        for(const key of ['healthy','exclusive','chargeOK','dischargeOK','surplus'])a.throws(()=>f.check(key));
        continue;
      }
      a.equal(f.check('exclusive'),!['other','scheduled'].includes(scenario));
      a.equal(f.check('healthy'),true);
      for(const [plan,condition] of [['charge','chargeOK'],['discharge','dischargeOK'],['solar','surplus']]){
        if(plan!==strategy)a.throws(()=>f.check(condition));
        else a.equal(f.check(condition),plan==='solar'||scenario==='clear'||(plan==='charge'&&scenario==='reserve'));
      }
    }
  }
});
test('a known outage or zero surplus differs from missing evidence',async()=>{
  const f=setup();
  await f.plan({scenario:'offline'});
  a.equal(f.check('healthy'),false);
  a.throws(()=>f.check('exclusive'));
  const s=setup();
  await a.rejects(s.plan({scenario:'noSurplus'}));
  await s.plan({scenario:'noSurplus',strategy:'solar'});
  a.equal(s.check('surplus'),false);
  a.equal(s.check('ready'),false);
  a.equal(s.device.currentSimulation().result.watts,null);
});

test('expiry event text stays distinct from an expired condition in every locale',async()=>{
  const f=setup();
  await f.plan({scenario:'expired'});
  a.equal(f.signals[0].tokens.example,'battery_simulation.simulated · battery_simulation.planExpired');
  for(const [lang,expected] of Object.entries({en:'Plan expired',de:'Plan abgelaufen',nl:'Plan verlopen'})){
    const words=require('../locales/'+lang+'.json').battery_simulation;
    a.equal(words.planExpired,expected);
    a.notEqual(words.expired,expected);
  }
});

test('a clock reversal within the same simulation interval invalidates the condition and its WHEN',async t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const f=setup();
  await f.plan({});
  t.mock.timers.tick(14000);
  a.equal(f.check('ready'),true);
  t.mock.timers.setTime(101000);
  a.equal(f.when('ready',f.signals[0].state),false);
  a.throws(()=>f.check('ready'),/expired/);
  t.mock.timers.setTime(114001);
  a.throws(()=>f.check('ready'),/expired/);
});
