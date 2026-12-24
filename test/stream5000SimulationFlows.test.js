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
