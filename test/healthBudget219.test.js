'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {exercise}=require('../scripts/check-stream-5000-modbus-package.cjs');
const reader=require('../.homeybuild/lib/stream5000LocalComparison');

// Virtual-clock feasibility only. Never start a timer or contact a device.
// One worker per main. A timeout consumes the whole 8 s group deadline.
// The 2 s guard band must remain available before the next 10 s poll.
function replay(observe,counts){
 const owners=new Map(), extra=[], polls=[];
 for(let n=0;n<180;n++) {
   const now=n*10000;
   const duration=n===60 ? 8000 : n===90 ? 2100 : 500;
   polls.push({at:now,ms:duration,failed:duration===8000});
   if(!observe)continue;
   for(const main of ['A','A']) {
     const row=owners.get(main)||{due:0,fail:0};
     if (now<row.due || duration>1500)continue;
     const failed=n>=30&&n<=120;
     const budget=10000-duration-2000;
     const requested=counts.health+2*counts.member;
     const ms=Math.min(budget,failed?8000:requested*20);
     extra.push({at:now+duration,ms,budget,requested,failed});
     const fail=failed?Math.min(row.fail+1,3):0;
     owners.set(main,{due:now+300000*2**fail,fail});
   }
 }
 return {extra,polls};
}

test('a simulated low-rate reader skips contention, coalesces the same main and backs off without delaying regular reads',async()=>{
 const counts=await exercise(reader);
 const base=replay(false,counts),trial=replay(true,counts);
 assert.deepEqual(base.polls,trial.polls);
 assert.equal(base.extra.length,0);
 assert.deepEqual(trial.extra.map(o=>o.at),[500,300500,910500]);
 for(const r of trial.extra) {
   assert.equal(r.requested,34);
   assert.ok(r.ms<=r.budget);
 }
 assert.equal(trial.extra.filter(r=>r.failed).length,2);
});
