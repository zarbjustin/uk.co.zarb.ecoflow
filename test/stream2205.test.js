'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {LocalMonitor,localPin}=require('../.homeybuild/lib/stream5000LocalMonitor');
const {PollTimeout}=require('../.homeybuild/lib/streamReliability');

function retryFixture(latency){
  let now=100000,calls=0;
  const pin=g=>localPin('anchor','main','revision',g);
  const m=new LocalMonitor(pin('g'),async()=>{
    if (++calls>1 && calls<5) throw new PollTimeout('main');
    now+=latency;
    const p={receivedAt:now,value:0};
    return {groupKey:'g',fields:{systemBatteryW:p,systemSoc:p}};
  },pin,()=>now);
  return {m,get calls(){return calls;},tick:offset=>{now=100000+offset;return m.tick();}};
}
test('a nearly exhausted linked budget does not accelerate repeated main failures',async()=>{
  for(const latency of [5999,6000,7999]){
    const f=retryFixture(latency);
    for(const t of [0,10000,30000,50000])await f.tick(t);
    assert.equal(f.calls,latency<6000?4:3);
    if(latency>=6000){await f.tick(70000);assert.equal(f.calls,4);}
    assert.equal(f.m.batteryPoint(),undefined);
  }
});
test('extended outage honours the full minute but a slightly early wake need not add another ten seconds',async()=>{
  const f=retryFixture(100);
  for(const t of [0,10000,30000,50000])await f.tick(t);
  assert.equal(await f.tick(108999),undefined);
  assert.equal(await f.tick(109200),800);
  assert.equal(f.calls,4);
  await f.tick(110000);
  assert.equal(f.calls,5);
  assert.equal(f.m.healthSnapshot().powerReturns,1);
  assert.equal(f.m.batteryPoint().value,0);
});

const { DualCtSinglePhaseFeed }=require('../.homeybuild/lib/dualCtRecoveryDiagnostics');
const { WidgetStudy,widgetSummary,PairStudy }=require('../.homeybuild/lib/streamReliability');
const { comparePower }=require('../.homeybuild/lib/stream5000PairDiagnostics');
const { streamData }=require('../widgets/stream_common');
const { readLocalMonitor }=require('../.homeybuild/lib/stream5000LocalComparison');
const { EventEmitter }=require('node:events');

test('a reconnect ends at a matching publication, retries and blind time are not tile outages',()=>{
  const f=new DualCtSinglePhaseFeed();
  f.reconnecting(1);
  f.observeTile(100,false,false);
  f.reconnecting(500);
  assert.equal(f.reconnectSnapshot().started,0);
  f.observeTile(1000,true,true,{source:'direct',matchesTile:true});
  f.reconnecting(2000);
  f.reconnecting(32000);
  f.observeTile(33000,false,false);
  assert.equal(f.reconnectSnapshot().pending,true);
  f.observeTile(34000,true,true,{source:'relay',matchesTile:true});
  const r=f.reconnectSnapshot();
  assert.equal(r.started,1);
  assert.equal(r.repeated,1);
  assert.equal(r.elapsedMs,32000);
  assert.equal(r.relay,1);
  assert.equal(r.pending,false);
  assert.equal(f.powerCoverage().recoveries,0);
  f.reconnecting(36000);
  f.observeTile(2000,true,true,{source:'direct',matchesTile:true});
  f.reconnecting(3000);
  f.observeTile(4000,true,true,{source:'direct',matchesTile:true});
  assert.equal(f.reconnectSnapshot().interrupted,1);
  assert.equal(f.reconnectSnapshot().direct,1);
  assert.equal(f.reconnectSnapshot().elapsedMs,33000);
});

test('close receipt discrepancy needs independent aligned pairs and ends on interruption',()=>{
  for(const swap of [false,true]){
    const p=new PairStudy();
    const sample=(at,skew=10)=>p.observe(comparePower({at,value:swap?-310:-1300},
      {at:at+skew,value:swap?-1300:-310},at+skew));
    sample(100000);sample(100000);p.interrupt();sample(106000);sample(112000,1000);
    sample(118000);sample(124000);
    assert.equal(p.snapshot().repeatedCloseLocalLarger,swap?0:1);
    assert.equal(p.snapshot().repeatedCloseCloudLarger,swap?1:0);
  }
});
test('widget fallback at zero is separate from missing data and optional diagnostics cannot break the response',()=>{
  const study=new WidgetStudy();
  const d={getId:()=> 'chosen',getName:()=> 'A',getSetting:k=>k==='local_monitoring_enabled',
    getLocalMonitoring:()=>({validMs:1000,readings:{systemBatteryW:{source:'local',value:0},systemSoc:{source:'cloud',value:0}}}),
    recordDiagramSources:(...args)=>study.record(...args)};
  const h={drivers:{getDriver:id=>({getDevices:()=>id==='stream_5000_system'?[d]:[]})}};
  const run=()=>streamData(h,{deviceId:'chosen'},{liveMonitor:true});
  assert.equal(run().soc,0);
  assert.equal(study.snapshot().powerLocal,1);
  assert.equal(study.snapshot().socFallback,1);
  const original=d.getLocalMonitoring;
  d.getLocalMonitoring=()=>{throw Error('PRIVATE');};
  assert.equal(run().ok,false);
  assert.equal(study.snapshot().powerMissing,1);
  assert.equal(study.snapshot().socMissing,1);
  d.getLocalMonitoring=original;
  d.recordDiagramSources=()=>{throw Error('PRIVATE');};
  assert.equal(run().battery,0);
  assert.deepEqual(widgetSummary({...study.snapshot(),key:'PRIVATE'}),study.snapshot());
  assert.equal(widgetSummary({...study.snapshot(),requests:20}),null);
});
test('synchronous transport write failure is contained and the socket is closed',async()=>{
  const socket=new EventEmitter();
  let closed=false;
  socket.destroy=()=>{closed=true;};
  socket.write=()=>{throw Error('PRIVATE');};
  await assert.rejects(readLocalMonitor('192.168.1.4','ES21SYNTHETIC001',new AbortController().signal,()=>{
    queueMicrotask(()=>socket.emit('connect'));
    return socket;
  }),/unavailable/);
  assert.equal(closed,true);
});
