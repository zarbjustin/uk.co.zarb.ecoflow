'use strict';
const {test}=require('node:test'),a=require('node:assert/strict');
const {replay}=require('../scripts/stream-shadow-review.cjs');
const good={group:'example',direct:true,online:true,exclusive:true,selector:0,retained:0,nativeScheduleClear:true,
 fresh:true,grid:4200,peak:4000,pv:0,battery:0,load:4200,soc:20,reserve:10,price:1,later:10,margin:0,efficiency:90};
const trace=(...rows)=>rows.map((x,i)=>({at:(i+1)*1000,receivedAt:(i+1)*1000,...good,...x}));
test('offline controller scenarios isolate peak, export, tariff and reserve with no setpoint',()=>{
 const result=replay(trace({},{},{reserve:20},{grid:-300,pv:800,load:500},{grid:200,load:200},
   {grid:200,load:200,price:100},{grid:200,load:200,price:null}));
 a.deepEqual(result,['waiting','peak-import','reserve-conflict','surplus','tariff-opportunity','neutral','hold']);
});
test('contention, delayed reads and network loss require fresh independent observations after recovery',()=>{
 for(const p of [{online:false},{direct:false},{selector:1},{retained:1},{exclusive:false},{nativeScheduleClear:null},
   {receivedAt:8000},{fresh:false}])a.deepEqual(replay(trace({},p,{},{})),['waiting','hold','waiting','peak-import']);
 a.deepEqual(replay(trace({},{at:1000},{group:'other'},{group:'other'})),['waiting','replay','waiting','peak-import']);
});

test('STREAM 3000 remains outside the driver and cannot inherit expanded pack or ES21 evidence',()=>{
 const {profile,qualify}=require('../scripts/stream-3000-profile.cjs');
 const {isSupportedStream5000Sn}=require('../.homeybuild/lib/stream5000Models');
 const evidence={product:'STREAM 3000',host:true,expansion:false,prefix:'ES61',identityVerified:true,
   role:'main',sameGroup:true,sameFirmware:true,serialBeforeAfter:true,distinctEndpoint:true,
   matchedNativeCharge:true,matchedNativeDischarge:true,matchedNativeIdle:true,
   verifiedFields:Object.fromEntries(profile.readOnly.map(n=>[n,true]))};
 a.equal(isSupportedStream5000Sn('ES61SYNTHETIC001'),false);
 a.deepEqual(qualify(evidence),{pending:[],profileOnly:true,admitted:false});
 for(const patch of [{expansion:true},{product:'Expansion 3000'},{prefix:'ES21'},{role:'member'},{sameGroup:false},
   {verifiedFields:{}},{matchedNativeIdle:false},{serialBeforeAfter:false},{distinctEndpoint:false}]){
   a.ok(qualify({...evidence,...patch}).pending.length>0);
 }
});
test('a timing gap or malformed reading invalidates a pending opportunity',()=>{
 a.deepEqual(replay(trace({},{grid:NaN},{},{})),['waiting','hold','waiting','peak-import']);
 a.deepEqual(replay(trace({},{at:9000,receivedAt:9000})),['waiting','waiting']);
 a.deepEqual(replay(trace({},{receivedAt:1000})),['waiting','replay']);
});

test('duplicate and stale receipts interrupt the simulated decision even across a missing sample',()=>{
 for(const patch of [{at:1000},{receivedAt:1000}]){
   a.deepEqual(replay(trace({},patch,{},{})),['waiting','replay','waiting','peak-import']);
 }
 a.deepEqual(replay(trace({},{online:false},{receivedAt:1000},{},{})),['waiting','hold','replay','waiting','peak-import']);
 a.deepEqual(replay(trace({},{grid:200,load:200,price:null},{},{})),['waiting','hold','waiting','peak-import']);
 a.deepEqual(replay(trace({},{at:6000,receivedAt:6000})),['waiting','waiting']);
});
