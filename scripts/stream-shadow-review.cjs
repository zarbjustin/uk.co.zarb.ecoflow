'use strict';
// Synthetic, offline analysis only. No transports, credentials or actions.
// The result deliberately has no setpoint, schedule, owner token or execution path.
const { profitable, spareSolar } = require('../.homeybuild/lib/energyAdvice');
const { headroom } = require('../.homeybuild/lib/propertyAdvice');

function replay(samples) {
  let last=0, group, previous, watermark=0;
  if(!Array.isArray(samples)||samples.length>10000)throw Error('trace');
  return samples.map(s=>{
    if(!s||!Number.isSafeInteger(s.at)||s.at<=last){
      previous=undefined;
      return 'replay';
    }
    const continuous=last>0&&s.at-last<=5000&&s.group===group;
    last=s.at;group=s.group;
    if(!group||s.direct!==true||s.online!==true||s.exclusive!==true||s.selector!==0||s.retained!==0
      ||s.nativeScheduleClear!==true||s.fresh!==true||!Number.isSafeInteger(s.receivedAt)
      ||s.receivedAt<=0||s.at<s.receivedAt||s.at-s.receivedAt>=5000){
      previous=undefined;return 'hold';
    }
    // Every recovery must begin with new evidence. Losing the adjacent
    // sample does not license reuse of the last successful receipt.
    if(s.receivedAt<=watermark){previous=undefined;return 'replay';}
    watermark=s.receivedAt;
    const recent=previous&&continuous&&s.receivedAt-previous<5000;

    const sample=value=>({epoch:group,at:s.receivedAt,until:s.receivedAt+5000,value});
    const room=headroom(sample(s.grid),s.peak,s.at);
    const solar=spareSolar(...[s.pv,s.load,s.grid,s.battery].map(sample),s.at);
    if(!room||!solar||![s.soc,s.reserve].every(n=>Number.isFinite(n)&&n>=0&&n<=100)){
      previous=undefined;return 'hold';
    }
    previous=s.receivedAt;
    if(!recent)return 'waiting';
    if(room.value<0)return s.soc<=s.reserve?'reserve-conflict':'peak-import';
    if(solar.value>0)return 'surplus';
    try {
      return profitable(s.price,s.later,s.efficiency,s.margin)?'tariff-opportunity':'neutral';
    }catch{previous=undefined;return 'hold';}
  });
}
module.exports={replay};
