'use strict';
const {test}=require('node:test');
const a=require('node:assert/strict');
const {rehearse,reconcile}=require('../scripts/stream-5000-rehearsal.cjs');
const {runStudy}=require('../scripts/stream-5000-fault-study.cjs');
const limitKeys=['chargeLimit','dischargeLimit','portInput','portOutput','meterInput','meterOutput','inverterInput','inverterOutput'];
function sample(at) {
  const family='ES21',system='A',firmware='1.1.7.34';
  return {family,system,firmware,at,main:'one',route:'one',revision:7,complete:true,
    members:['one','two'].map((id,i)=>({id,family,system,firmware,role:i?'member':'main',participates:true})),
    session:'test',mode:'custom',tasksRevision:2,nativeTaskClear:true,coordinatorIdle:true,
    exclusive:true,externalOwner:false,pending:false,point:0,target:0,localFresh:true,
    independentStop:true,controller:'none',manualOverride:false,
    level:{reserve:20},effectiveReserve:20,capacity:{availableCharge:750,availableDischarge:500},
    watts:Object.fromEntries(limitKeys.map(k=>[k,600]))};
}
function trace(){
  const before=sample(10000),after=sample(11000);
  const events=['stop','ack','native','meter'].map((kind,i)=>({
    route:after.main,tasksRevision:2,exclusive:true,manualOverride:false,controller:'none',
    kind,ticket:42,at:[11100,12350,12500,12800][i],main:'one',system:'A',revision:7,session:'test',firmware:after.firmware,
  }));
  events[1].accepted=true;
  Object.assign(events[2],{point:0,target:0,native:true,pending:false});
  Object.assign(events[3],{independent:true,recovered:true});
  return {before,after,events,now:11010,timing:{setupByStage:[0,0,0],readMs:Array(21).fill(50),pauseMs:Array(21).fill(0),replyMs:200,marginMs:300}};
}
function expect(t,reason){
  const r=rehearse(t);
  a.deepEqual(r,{reason,physicalControls:false,resume:false,decision:'hold'});
}
test('paired system power buckets reject recycled, ambiguous and skewed observations',()=>{
  function pair(now,a,b,skew=0) {
    return {now,local:{at:now,value:a},cloud:{at:now-skew,value:b},sameGroup:true,direct:true,localScope:'system',cloudScope:'system'};
  }
  const rows=[pair(50000,-31,31),pair(51000,-32,31),pair(52000,-5,6),pair(53000,0,0),
    pair(54000,0,1,1000),pair(54000,1,1),pair(55000,0,1,5000),pair(56000,0,1,30000),
    pair(57000,NaN,1),pair(58000,0,1,-1),{...pair(59000,1,2),direct:false},
    {...pair(60000,2,1),localScope:'pack'},{...pair(61000,2,1),sameGroup:false},pair(62000,-6,6,4999)];
  a.deepEqual(reconcile(rows),{lowOpposite:2,opposite:1,oneIdle:1,agree:1,replay:2,timing:1,stale:1,invalid:2,scope:3});
});
test('positive capacity cannot replace zero, missing or malformed directional bounds',()=>{
  for(const stage of ['before','after']) {
    for(const key of limitKeys) for(const v of [0,-1,1.2,Infinity,NaN,100001,'1',null,undefined,0xffffffff]){
      const t=trace();t[stage].watts[key]=v;expect(t,'limits');
    }
    for(const key of ['availableCharge','availableDischarge']) for(const v of [0,65535,-3,null]){
      const t=trace();t[stage].capacity[key]=v;expect(t,'limits');
    }
  }
  const t=trace();t.after.watts.portInput=400;expect(t,'changed-limit');
  const r=trace();r.after.level.reserve=100;expect(r,'reserve');
  for(const family of ['ES22','ES21']){
    const s=trace();
    for(const x of [s.before,s.after]){
      x.family=family;x.firmware='9.9.9.9';for(const m of x.members)Object.assign(m,{family,firmware:x.firmware});
    }
    expect(s,'firmware');
  }
});
test('main-only scope, controller contention, mixed packs and relink fail closed',()=>{
  for(const [patch,why] of [[{controller:'home-assistant'},'controller'],[{controller:'homey'},'controller'],
    [{manualOverride:true},'controller'],[{mode:'intelligent-plus'},'controller'],[{nativeTaskClear:false},'schedule'],
    [{pending:true},'ownership'],[{target:-50},'ownership'],[{point:1},'ownership'],[{route:'two'},'routing'],
    [{independentStop:false},'unverified']]){
    const t=trace();for(const s of [t.before,t.after])Object.assign(s,patch);expect(t,why);
  }
  for(const [patch,why] of [[{family:'UltraX'},'routing'],[{participates:null},'scope'],[{system:'B'},'scope'],
    [{firmware:'unknown'},'firmware'],[{id:'ONE'},'scope']]){
    const t=trace();for(const s of [t.before,t.after])Object.assign(s.members[1],patch);expect(t,why);
  }
  const t=trace();t.after.main='two';t.after.members.reverse();t.after.members[0].role='main';
  t.after.members[1].role='member';expect(t,'scope');
  expect({...trace(),now:15000},'age');
});
test('strict deadline, loss, late acknowledgements and interrupted handback never resume',()=>{
  expect(trace(),'simulated-recovery');
  for(const i of [0,1,2,3]){
    for(const patch of [{session:'restart'},{system:'office'},{revision:8},{main:'two'},{firmware:'new'},{ticket:77},{kind:'disconnect'}]){
      const t=trace();Object.assign(t.events[i],patch);expect(t,'review');
    }
    const t=trace();t.events.splice(i,1);expect(t,'review');
    const d=trace();d.events.push(d.events[i]);expect(d,'review');
  }
  for(const [i,patch,why] of [[1,{accepted:false},'ack'],[1,{at:13500},'timing'],[2,{target:1},'retained'],
    [2,{pending:true},'retained'],[2,{native:false},'retained'],[3,{independent:false},'meter'],
    [3,{at:13099},'simulated-recovery'],[3,{at:13100},'late']]){
    const t=trace();Object.assign(t.events[i],patch);expect(t,why);
  }
  const t=trace();t.timing.replyMs=950;expect(t,'timing');
});
test('seeded linked pilot faults always terminate in simulated release or review',()=>{
  const results=runStudy(512,211093);
  a.equal(results.released+results.review,512);
  a.ok(results.released>0 && results.review>0);
});
test('malformed traces, missing tickets and outside intervention cannot confirm recovery',()=>{
  const t=trace();
  expect({...t,timing:null},'timing');
  for(const event of [null,undefined,{}, {...t.events[0],ticket:null}]){
    expect({...t,events:[event,...t.events.slice(1)]},'review');
  }
  for(const patch of [{controller:'other'},{route:'two'},{exclusive:false},{tasksRevision:3},{manualOverride:true}]){
    for(const i of [0,1,2,3]){
      const r=trace();Object.assign(r.events[i],patch);expect(r,'intervention');
    }
  }
  t.after.capacity.availableDischarge=400;
  expect(t,'changed-limit');
});
test('an out-of-scope pair cannot poison the clocks of the paired system',()=>{
  const local={value:100,at:15000},cloud={...local};
  const good={local,cloud,now:16000,sameGroup:true,direct:true,localScope:'system',cloudScope:'system'};
  const res=reconcile([{...good,localScope:'unit',now:20000},good,{...good,now:17000}]);
  a.equal(res.scope,1);a.equal(res.agree,1);a.equal(res.replay,1);
});

test('firmware, route, membership and ownership matrix never grants control', () => {
  let cases = 0;
  let simulated = 0;
  for (const family of ['ES21', 'ES22']) {
    for (const firmware of ['1.1.7.34', '1.1.8.15', 'unknown']) {
      for (const route of ['one', 'two']) {
        for (const group of ['single', 'pair', 'mixed']) {
          for (const controller of ['none', 'external', undefined]) {
            const t = trace();
            for (const s of [t.before, t.after]) {
              Object.assign(s, {family, firmware, route, controller});
              for (const member of s.members) Object.assign(member, {family, firmware});
              if (group === 'single') s.members.pop();
              if (group === 'mixed') s.members[1].family = 'UltraX';
            }
            for (const event of t.events) Object.assign(event, {firmware, route, controller});
            const result = rehearse(t);
            a.equal(result.decision, 'hold');
            a.equal(result.resume, false);
            a.equal(result.physicalControls, false);
            const eligible = family === 'ES21' && firmware === '1.1.7.34'
              && group !== 'mixed' && route === 'one' && controller === 'none';
            a.equal(result.reason === 'simulated-recovery', eligible, JSON.stringify({family, firmware, route, group, controller}));
            if (eligible) simulated++;
            cases++;
          }
        }
      }
    }
  }
  a.equal(cases, 108);
  a.equal(simulated, 2);
});

test('an ACK and a native echo cannot stand in for independent recovery before the stop deadline', () => {
  for (const lag of [1999, 2000, 2001]) {
    for (const recovered of [undefined, false, true]) {
      const t = trace();
      t.events[3].at = t.events[0].at + lag;
      t.events[3].recovered = recovered;
      if (lag >= 2000) expect(t, 'late');
      else expect(t, recovered ? 'simulated-recovery' : 'meter');
    }
  }
  for (const stage of ['before', 'after']) {
    const t = trace();
    t[stage].independentStop = false;
    expect(t, 'unverified');
    const conflict = trace();
    conflict[stage].members[1].role = 'main';
    expect(conflict, 'scope');
    const unknown = trace();
    delete unknown[stage].externalOwner;
    expect(unknown, 'ownership');
  }
});
