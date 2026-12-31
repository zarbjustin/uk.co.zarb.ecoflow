'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {reviewSavedModes}=require('../scripts/stream-upgrade-review.cjs');
const owner='homey:app:uk.co.zarb.ecoflow';
function fixture(){
  const obj={devices:{PRIVATE123:{id:'PRIVATE123',driverId:owner+':stream'},
    OTHER:{id:'OTHER',driverId:'homey:app:unrelated:stream'}},standard:{a:{actions:[]}},advanced:{b:{cards:{}}}};
  const code="throw new Error('PRIVATE123')";
  obj.standard.a.actions=[
    {id:'set_operating_mode',uri:owner,args:{mode:'scheduled'}},
    {id:'homey:device:OTHER:set_operating_mode',args:{mode:'tou'}},
    {id:'homey:device:PRIVATE123:set_stream_operating_mode',args:{mode:'ai'}},
    {id:'homey:device:MISSING:set_operating_mode',args:{mode:'ai'}},
  ];
  obj.advanced.b.cards={
    one:{type:'action',id:owner+':set_operating_mode',args:{mode:'tou'}},
    two:{type:'action',id:owner+':set_operating_mode',args:{mode:{value:'scheduled'}}},
    three:{type:'action',id:'homey:app:com.athom.homeyscript:run',args:{code}},
    four:{type:'condition',id:owner+':set_operating_mode',args:{mode:'tou'}},
    five:{type:'action',id:'homey:app:com.athom.homeyscript:run',args:{id:'redacted'}},
  };
  return obj;
}
test('saved mode inventory distinguishes script references, dynamic arguments, Standard and Advanced actions without execution',()=>{
  const saved=fixture();const copy=structuredClone(saved);
  const result=reviewSavedModes(saved);
  assert.deepEqual(result.standard,{flows:1,actions:4,scheduled:1,timeOfUse:0,supported:1,unresolved:1,scriptsToInspect:0,scriptReferences:0});
  assert.deepEqual(result.advanced,{flows:1,actions:4,scheduled:0,timeOfUse:1,supported:0,unresolved:1,scriptsToInspect:1,scriptReferences:1});
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|redacted|throw|ecoflow/i);
  assert.deepEqual(saved,copy);
});
test('an incomplete upgrade inventory never becomes a clean mode audit',()=>{
  for(const change of [x=>delete x.standard,x=>delete x.advanced.b.cards,x=>delete x.devices.PRIVATE123.id,x=>delete x.standard.a.actions]){
    const input=fixture();change(input);assert.throws(()=>reviewSavedModes(input));
  }
});
test('malformed owners cannot conceal an unresolved saved mode action or break the inventory',()=>{
  const x=fixture();
  x.standard.a.actions[0].uri=['homey:device:PRIVATE123'];
  const result=reviewSavedModes(x);
  assert.equal(result.standard.unresolved,2);
  assert.equal(result.standard.scheduled,0);
});
