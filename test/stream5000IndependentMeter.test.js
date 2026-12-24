'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Study,epoch,fixed}=require('../scripts/stream-5000-fake-peer.cjs');

function setup(t, options) {
  const s=new Study(options);
  t.after(()=>s.journal.close());
  return s;
}
const trace=(samples)=>[0,100,200,...samples].map(n=>typeof n==='number'?{at:epoch+n,watts:0}:n);

test('a target echo cannot override contradictory local power, source or stale independent evidence',t=>{
  for(const [extra,values] of [
    [{independentWatts:100},{battery:-100}], [{independentWatts:100},{battery:0}],
    [{independentWatts:100},{battery:700}], [{independentWatts:100},{battery:null}],
    [{independentWatts:100,meterKind:'grid'},{}], [{meterId:'other'},{}],
    [{batteryAt:epoch-1},{}], [{measuredAt:epoch+501},{}],
  ]) {
    const s=setup(t);
    s.select();
    const out=s.step(500,extra,values);
    assert.ok(['releasing','review'].includes(out.state));
    assert.equal(out.evidence.restored,undefined);
    assert.equal(s.journal.size,1);
  }
  for(const extra of [{meterId:'synthetic-main'},{meterId:'SYNTHETIC-MEMBER'},{meterId:''},{meterKind:'grid'}]){
    assert.equal(setup(t).begin(fixed,extra).frame,undefined);
  }
});

test('scripted independent battery samples have their own timestamps, lag and noise, with no target fallback',t=>{
  const meterTrace=trace([{at:epoch+400,watts:102,noise:-1,delay:100},{at:epoch+650,watts:0,delay:50}]);
  const s=setup(t,{meterTrace});
  assert.equal(s.select().state,'awaiting-power');
  assert.equal(s.peer.observe(epoch+490).independentWatts,0);
  assert.equal(s.peer.observe(epoch+500).independentWatts,101);
  assert.equal(s.peer.observe(epoch+500).measuredAt,epoch+400);
  assert.equal(s.step(500,{at:epoch+350},{grid:-1000,load:2300}).state,'observed');
  s.deliver(s.step(600,{}, {},true),600);
  // The meter sampled at 650 and arrived at 700. Native control must
  // have been observed back before that sample, regardless of its delivery.
  assert.equal(s.step(700,{at:epoch+620,restoredAt:epoch+625}).state,'released');
  const premature=setup(t,{meterTrace});
  premature.select();
  premature.step(500,{at:epoch+350});
  premature.deliver(premature.step(600,{}, {},true),600);
  assert.equal(premature.step(700,{at:epoch+620}).reason,'restore-unconfirmed');
  assert.equal(premature.journal.size,1);
  const missing=setup(t,{meterTrace:trace([])});
  missing.select();
  assert.equal(missing.step(500).state,'releasing');
  assert.equal(setup(t,{meterTrace:[]}).begin().frame,undefined);
});

test('handback requires a clear point and target plus independent and local stop evidence', t=>{
  for(const [extra,values] of [
    [{independentWatts:0,physicalStop:true},{battery:100}],
    [{independentWatts:0,physicalStop:true},{battery:null}],
    [{physicalStop:false},{battery:0}],
    [{independentWatts:0},{faults:1}],
    [{independentWatts:0},{connection:'offGrid'}],
  ]) {
    const s=setup(t);
    s.select();s.step(500);s.deliver(s.step(900,{}, {},true),900);
    assert.equal(s.step(1100,extra,values).state,'review');
    assert.equal(s.journal.size,1);
  }
  const s=setup(t,{nativeResumeWatts:120});
  s.select();s.step(500);s.deliver(s.step(900,{}, {},true),900);
  assert.equal(s.peer.native,true);
  assert.equal(s.peer.power,120);
  assert.equal(s.step(1100).reason,'native-power-unverified');
  assert.equal(s.journal.size,1);
});

test('only two simultaneous zeros allow a ramp wait, including reductions in both directions', t=>{
  for(const sign of [1,-1])for(const reduce of [false,true])for(const local of [0,100,700,99999]){
    const s=setup(t);
    s.select(sign===1?fixed:{...fixed,mode:'discharge',stopAt:20});
    if(reduce){s.step(400);s.deliver(s.step(500,{}, {},false,50),500);}
    const r=s.step(700,{independentWatts:0},{battery:sign*local});
    assert.equal(r.state,local?'releasing':'awaiting-power');
  }
});
