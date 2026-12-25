'use strict';
const {test}=require('node:test');
const a=require('node:assert/strict');
const {taskTimeline}=require('../.homeybuild/lib/streamTaskTimeline');
const {PropertyAdvice,headroom}=require('../.homeybuild/lib/propertyAdvice');
const {Edge}=require('../.homeybuild/lib/energyFlows');
const {HourlySolar,parseHours}=require('../.homeybuild/lib/hourlySolar');
const {parseRadiation}=require('../.homeybuild/lib/solarForecast');
const T=Date.UTC(2026,11,18,12);
const hour=3600000;
const sample=(value,at=T,epoch=1)=>({value,at,until:at+10000,epoch});
const enabled={enabled:true,startMinute:1380,endMinute:360,chargeW:300};

function schedule(now,tasks=[enabled],age=100,mode='custom',zone='UTC'){
 const row=value=>({value,at:now-age,stale:false,clockZone:zone});
 return taskTimeline({tasks:row(tasks),mode:row(mode)},now,'UTC',-150);
}
test('task windows wrap midnight, use exclusive end and never imply that charging is active',()=>{
 for(const h of [23,0,5]){
   const r=schedule(T+(h-12)*hour);
   a.equal(r.state,'clockMatch');a.equal(r.watts,-150);a.equal(r.kind,'charge');
   a.equal(r.active,undefined);
 }
 a.equal(schedule(T-6*hour).state,'nextWindow');
 a.equal(schedule(T,[]).state,'noneVisible');
 a.equal(schedule(T,[enabled,{enabled:true,startMinute:360,endMinute:480,dischargeW:100}]).state,'nextWindow');
 for(const startMinute of [60,1350])a.equal(schedule(T,[enabled,{enabled:true,startMinute,endMinute:1390,dischargeW:1}]).state,'overlap');
});
test('task windows reject ambiguous fields, clock changes, AI and stale or future receipts',()=>{
 for(const p of [{chargeW:undefined},{endMinute:1380},{startMinute:-1},{startMinute:0.1},{dischargeW:0},{chargeW:-1},{enabled:1}])
   a.equal(schedule(T,[{...enabled,...p}]).state,'unknown');
 for(const args of [[-1],[180000],[0,'intelligent_plus'],[0,'custom','Europe/London']])
   a.equal(schedule(T,[enabled],...args).state,'unknown');
 a.equal(schedule(T,[enabled],179999).state,'nextWindow');
});
const arg={source:'p1',scope:'whole_property',sign:'export_positive',watts:-4000,observed:T/1000,expires:10};
test('reference requires an independent declared meter with scope, direction, timestamp, proximity and expiry',()=>{
 const calc=new PropertyAdvice();
 for(const p of [{source:'ecoflow'},{sign:'?'},{observed:T},{scope:'ct2'},{scope:'unconfirmed'},{watts:NaN},
   {watts:'1'},{expires:0},{expires:31},{observed:T/1000+1}]){
   a.throws(()=>calc.compare({...arg,...p},sample(4030),T,'grid'));
 }
 a.throws(()=>calc.compare(arg,undefined,T,'grid'));
 a.throws(()=>calc.compare({...arg,expires:2},sample(4030,T-2000),T,'grid'));
 a.throws(()=>calc.compare({...arg,scope:'inside_property',source:'evse',limit:4000,watts:10},sample(4030),T,'other'));
 a.throws(()=>calc.compare(arg,sample(4030,T+5001),T+6000,'grid'));
 a.throws(()=>calc.compare(arg,sample(4030,T+5000),T+10000,'grid'));
 a.deepEqual(calc.compare(arg,sample(4030,T+5000),T+9999,'grid'),{direct_w:4030,reference_w:4000,difference_w:30});
 a.throws(()=>calc.compare({...arg,source:'tibber'},sample(4030),T,'grid'));
});
test('headroom ignores export as extra capacity, counts EV load once, indicates excess, never supplies Energy',()=>{
 const calc=new PropertyAdvice();
 a.equal(headroom(sample(-7200),5000,T).value,5000);
 a.equal(headroom(sample(1200),5000,T).value,3800);
 a.equal(headroom(sample(1200),5000,T+10000),undefined);
 const ev={source:'evse',scope:'inside_property',watts:2500,limit:4000,observed:T/1000,expires:10};
 a.deepEqual(calc.compare(ev,sample(4400),T,'ev'),{headroom_w:-400,ev_peak:true});
 a.throws(()=>calc.compare(ev,sample(4400),T,'ev'));
 a.deepEqual(calc.compare({...ev,observed:T/1000+1,watts:0},sample(4400),T+1000,'ev'),{headroom_w:-400,ev_peak:false});
});
test('low headroom requires uninterrupted low direct readings, rearms on recovery and drops relay-only gaps',()=>{
 const edge=new Edge();
 const push=(sec,w,epoch=1)=>edge.observe('meter_headroom_held',{level:200,limit:5000,seconds:5},
   w===undefined?{source:'linked'}:{direct:sample(w,T+sec*1000,epoch)},T+sec*1000);
 a.equal(push(0,4900),undefined);a.equal(push(4,4800),undefined);a.equal(push(5,4900),undefined);
 a.equal(push(8),undefined);a.equal(push(10,4900),undefined);a.equal(push(14,4900),undefined);
 a.equal(push(15,5001),-1);a.equal(push(16,5100),undefined);a.equal(push(17,-20),undefined);
 a.equal(push(18,4900),undefined);a.equal(push(23,4900,2),undefined);a.equal(push(28,4900,2),100);
});
const weather={hourly:{time:['2026-12-18T13:00'],shortwave_radiation:[200]},hourly_units:{shortwave_radiation:'W/m²'},
 daily:{shortwave_radiation_sum:[10,12]}};
function solar(changes={},data=parseRadiation(weather).hours){
 const h=new HourlySolar();
 h.forecast(data,0.67,T-10000,T-100,'UTC','group');
 for(let n=0;n<=60;n++){
   const at=T+n*60000;
   if(changes.omit===n)continue;
   const point={value:500,at,until:at+180000,epoch:n>=changes.switch?2:1};
   h.observe(point,n>=changes.relink?'new':'main',at);
   if(n===changes.rewind)h.observe({...point,at:at-60000},'main',at);
 }
 return ()=>h.result(T+hour,'main',changes.key??'group');
}
test('hourly estimate uses preceding interval, correct Wh units, no manual goal and complete measured coverage',()=>{
 const r=solar()();a.ok(Math.abs(r.measured_wh-500)<1e-8);a.ok(Math.abs(r.expected_wh-482.4)<1e-9);
 a.ok(Math.abs(r.difference_wh-17.6)<1e-9);a.equal(r.hour_start,T/1000);
 for(const p of [{switch:45},{relink:4},{omit:0},{omit:60},{rewind:20},{key:'other'}])a.throws(solar(p));
 a.throws(solar({},[{end:'2026-12-18T13:00',radiation:0}]));
 a.equal(parseHours({...weather,hourly_units:{}}),undefined);
 a.deepEqual(parseHours({...weather,hourly:{time:Array(2).fill('2026-12-18T13:00'),shortwave_radiation:[200,201]}}),[]);
});
test('missing midday readings and ambiguous daylight saving time labels cannot give a forecast alert',()=>{
 const h=new HourlySolar();
 h.forecast(parseHours(weather),0.67,T-1000,T-1,'UTC','group');
 h.observe(sample(500),'main',T);
 h.observe(sample(500,T+hour),'main',T+hour);
 a.throws(()=>h.result(T+hour,'main','group'));
 const t=Date.UTC(2026,9,25,0);
 h.forecast([{end:'2026-10-25T01:00',radiation:200}],0.67,t-1000,t-1,'Europe/London','fall');
 for(let i=0;i<=60;i++){
   const at=t+i*60000;
   h.observe({value:100,epoch:1,at,until:at+120000},'main',at);
 }
 a.throws(()=>h.result(t+hour,'main','fall'));
});
