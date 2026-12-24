'use strict';
const { test } = require('node:test');
const a = require('node:assert/strict');
const { timingPlan, sweep } = require('../scripts/stream-5000-stop-jitter.cjs');
const { trial } = require('../scripts/stream-5000-stop-study.cjs');
const tick = (extra={})=>({setupByStage:[100,100,100],readMs:Array(21).fill(50),
  pauseMs:Array(21).fill(0),replyMs:100,marginMs:300,...extra});

test('new model agrees with existing linked pilot on all 63 uniform cases',()=>{
  for(const setup of [0,100,300]) for(const perRead of [10,25,50,75,100,150,200]) for(const ack of [25,100,300]){
    const r=trial({paired:false,setup,perRead,ack,replyMargin:300});
    const t=timingPlan(tick({setupByStage:[setup,0,0],readMs:Array(21).fill(perRead),replyMs:ack}));
    a.equal(t.dispatched,r.sent===1);a.equal(t.status==='timely',r.accepted);
  }
});
test('nonuniform pauses and setup affect the original budget, acknowledgement uses remaining time',()=>{
  a.deepEqual(sweep(),{timely:882,late:126,withheld:1512});
  for(let i=0;i<21;i++){
    const t=tick();t.pauseMs[i]=350;
    a.equal(timingPlan(t).status,'withheld');
    t.pauseMs[i]=349;
    for(const [replyMs,status] of [[300,'timely'],[301,'late'],[900,'late']]){
      const r=timingPlan({...t,replyMs});a.equal(r.status,status);a.equal(r.dispatched,true);
      a.equal(r.elapsedMs,1699+replyMs);
    }
  }
  for(const [stage,reads] of [[0,0],[1,5],[2,16]]){
    const t=tick();t.setupByStage[stage]=2000;
    a.equal(timingPlan(t).reads,reads);a.equal(timingPlan(t).status,'withheld');
  }
});
test('clock recovery at the end cannot hide intermediate suspension, reversal or a sparse array',()=>{
  const clocks=[0]; for(let i=0;i<21;i++)clocks.push(clocks[i]+50+([0,5,16].includes(i)?100:0));
  a.equal(timingPlan(tick({clocks})).status,'timely');
  for(let i=1;i<=21;i++){
    const bad=[...clocks];bad[i]-=51;
    a.equal(timingPlan(tick({clocks:bad})).status,'clock');
  }
  const hole=tick();delete hole.pauseMs[7];
  for(const t of [null,{},hole,tick({readMs:Array(21).fill(0)}),tick({clocks:null}),tick({marginMs:-1}),
    tick({replyMs:0}),tick({replyMs:Infinity}),tick({replyMs:1.5})])a.equal(timingPlan(t).status,'invalid');
});
