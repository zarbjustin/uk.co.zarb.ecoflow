'use strict';
// Synthetic elapsed times. No transport. Use exactly the same three stages
// and absolute budget as the existing linked stop exercise.
const { schedule } = require('./stream-5000-stop-study.cjs');
const { stopBudget } = require('./stream-5000-control-pilot.cjs');
const plan=schedule(false);
const starts=plan.flatMap((key,i)=>key.endsWith('.serial')?[i]:[]);
const valid=(v,min=0,max=60000)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
function dense(a,n,min=0,max=60000) {
  if(!Array.isArray(a)||a.length!==n)return false;
  for(let i=0;i<n;i++) if(!Object.hasOwn(a,i)||!valid(a[i],min,max))return false;
  return true;
}
function timingPlan(input) {
  const {setupByStage, readMs, pauseMs, replyMs, marginMs, clocks}=input??{};
  let reads=0, elapsedMs=0;
  const result=(status,dispatched=false)=>({status,dispatched,reads,elapsedMs});
  if(plan.length!==21 || starts.join()!=='0,5,16' || !dense(setupByStage,3) || !dense(readMs,21,1)
    || !dense(pauseMs,21) || !valid(replyMs,1) || !valid(marginMs)
    || (clocks!==undefined&&!dense(clocks,22,0,Number.MAX_SAFE_INTEGER)))return result('invalid');
  for(let i=0;i<plan.length;i++) {
    const stage=starts.indexOf(i);
    if(stage>=0)elapsedMs+=setupByStage[stage];
    if(elapsedMs>=stopBudget)return result('withheld');
    reads++;
    elapsedMs+=readMs[i]+pauseMs[i];
    if(clocks&&(clocks[reads]<clocks[i]||Math.abs(clocks[reads]-clocks[0]-elapsedMs)>50))return result('clock');
    if(elapsedMs>=stopBudget)return result('withheld');
  }
  // Only the preselected margin is available before the synthetic dispatch.
  if(elapsedMs+marginMs>=stopBudget)return result('withheld');
  elapsedMs+=replyMs;
  return result(elapsedMs<stopBudget?'timely':'late',true);
}
function sweep() {
  const counts={timely:0,late:0,withheld:0};
  for(const cold of [true,false]) for(const gap of [0,40,200,700,1800]) for(let index=0;index<21;index++)
    for(const read of [25,50,75,100]) for(const replyMs of [50,300,700]) {
      const pauseMs=Array(21).fill(0);
      pauseMs[index]=gap;
      const t=timingPlan({setupByStage:cold?[100,100,100]:[0,0,0],readMs:Array(21).fill(read),pauseMs,replyMs,marginMs:300});
      if(!Object.hasOwn(counts,t.status))throw Error('unrecognised trial');
      counts[t.status]++;
    }
  return counts;
}
module.exports={timingPlan,sweep};
if(require.main===module) console.log(JSON.stringify(sweep()));
