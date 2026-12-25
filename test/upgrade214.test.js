'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const app=require('../app.json');
const baseline=require('./fixtures/upgrade214.json');
// Source 93ce708573e92c5dcd0a607f29342f4d14359c1a. Do not regenerate against the candidate.
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
test('2.1.4 upgrade preserves installed driver, Energy, settings and capability definitions',()=>{
  assert.deepEqual(app.permissions,baseline.permissions);
  assert.equal(app.sdk,3);
  for(const [id,hash] of Object.entries(baseline.drivers)){
    const driver=app.drivers.find(d=>d.id===id);
    assert.ok(driver,id);
    const settings=driver.settings?.filter(s=>id!=='stream_5000_system'||s.id!=='local_power_preview');
    // 2.11 changed only the wording of the existing local-monitoring checkbox.
    const settingsContract=settings?.map(s=>{
      if(id!=='stream_5000_system'||s.id!=='local_monitoring_enabled')return s;
      const {label,hint,...fields}=s;
      return fields;
    });
    assert.equal(digest([driver.class,driver.energy,driver.capabilities,settingsContract]),hash,id);
  }
  const s=app.drivers.find(d=>d.id==='stream_5000_system').settings;
  for(const id of ['local_power_preview','local_monitoring_enabled','reserve_request_enabled']){
    assert.equal(s.find(x=>x.id===id).value,false);
  }
});
test('all 83 earlier Flow argument and token definitions remain intact',()=>{
  let count=0;
  for(const [kind,cards] of Object.entries(baseline.flow))for(const [id,hash] of Object.entries(cards)){
    const card=app.flow[kind].find(c=>c.id===id);
    assert.ok(card,id);
    assert.equal(digest([card.args,card.tokens]),hash,id);
    count++;
  }
  assert.equal(count,83);
});
test('existing API paths preserved and only reviewed private endpoints added since 2.1.4',()=>{
  assert.deepEqual(app.api,{...baseline.api,settingsOverview:{method:'GET',path:'/settings-overview'},
    developerConnection:{method:'POST',path:'/developer-connection'}});
  for(const endpoint of Object.values(app.api))assert.notEqual(endpoint.public,true);
});
