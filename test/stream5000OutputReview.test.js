'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { monitoringView } = require('../.homeybuild/lib/stream5000LocalMonitor');
const { comparePower, comparisonTags } = require('../.homeybuild/lib/stream5000PairDiagnostics');
const { getFlow } = require('../widgets/stream_flow/api');

const now = 1000000;
const row = (value,age) => ({ systemBatteryW: { value, receivedAt:now-age } });

test('signed watts, Flow tags, fallback and display timing across 43,681 observations', () => {
  const ages = [-1,0,1,4999,5000,5001,9999,10000,10001,14999,15000,19999,20000,20001,24999,25000,29999,30000,30001];
  const watts = [-1500,-6,-5,-3,-0.4,0,0.4,3,5,6,1500];
  let paired=0, wide=0, cases=0;
  for (const a of watts) for (const b of watts) for (const i of ages) for (const j of ages) {
    const v = monitoringView(row(a,i),row(b,j),undefined,'ready',now);
    const p = comparePower({value:a,at:now-i},{value:b,at:now-j},now);
    const local=i>=0 && i<20000, remote=j>=0 && j<30000, gap=Math.abs(i-j);
    assert.equal(v.readings.systemBatteryW?.value,local?a:remote?b:undefined);
    assert.equal(v.readings.systemBatteryW?.source,local?'local':remote?'app':undefined);
    assert.equal(!!p,local && remote && gap<5000);
    assert.equal(v.differenceW,local && remote && gap<=10000 ? a-b : null);
    assert.equal(v.timing,!local || !remote ? undefined : gap<5000?'paired':gap<=10000?'wide':'unaligned');
    if (p) {
      assert.deepEqual(comparisonTags(p),{local_watts:a,cloud_watts:b,difference_watts:a-b,receipt_gap_ms:gap});
      assert.equal(p.opposite,a*b<0 && Math.min(Math.abs(a),Math.abs(b))>5);
      paired++;
    } else if (v.differenceW !== null) wide++;
    cases++;
  }
  assert.deepEqual([cases,paired,wide],[43681,5929,7865]);
});

test('live widget and Repair show the same near-idle and timing hints in three languages', async () => {
  const widget = fs.readFileSync(path.join(__dirname,'../widgets/stream_flow/public/index.html'),'utf8');
  const repair = fs.readFileSync(path.join(__dirname,'../drivers/stream_5000_system/repair/app_account_repair.html'),'utf8');
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({offline:true,viewport:{width:280,height:600}});
    for (const language of ['en','de','nl']) {
      const labels = require('../locales/'+language+'.json');
      const t = labels.local_monitor;
      const cases = [
        [0.4,-0.4,0,'battery'],[3,-4,0,'battery'],[1000,-900,4999,'opposite'],
        [1000,-900,5000,'wide'],[1000,-900,10000,'wide'],[1000,-900,10001,'unaligned'],
        [104,101,0,'battery'],[-2600,10000,0,'opposite'],[600,-595,0,'displayOnly'],
        [100,-99,0,'reconnecting'],
      ];
      for (const [a,b,age,key] of cases) {
        const dev = key==='displayOnly';
        const local = { ...row(a,0), systemSoc:{value:100,receivedAt:now} };
        const view = monitoringView(local,dev?{}:row(b,age),dev?row(b,age):undefined,
          'ready',now,undefined,true,key==='reconnecting'?now:0);
        const device = {getId:()=>'tile',getName:()=>'Battery',getSetting:k=>k==='local_monitoring_enabled',
          getLocalMonitoring:()=>view};
        const homey = {drivers:{getDriver:k=>({getDevices:()=>k==='stream_5000_system'?[device]:[]})}};
        const data = await getFlow({homey,query:{deviceId:'tile'}});
        assert.equal(data.state,null);
        const page = await context.newPage();
        await page.setContent(widget);
        await page.evaluate(({data,labels})=>{
          const tr = key=>key.split('.').reduce((p,k)=>p?.[k],labels);
          for (const el of document.querySelectorAll('[data-i18n]')) el.textContent=tr(el.dataset.i18n);
          window.onHomeyReady({ready(){}, getDeviceIds:()=>['tile'],__:tr, api:async()=>data});
        },{data,labels});
        const text = id=>page.locator('#'+id).innerText();
        assert.equal(await text('battery'),Math.abs(a)+' W');
        const foot = await text('foot');
        assert.ok(foot.startsWith(t[key]),foot);
        assert.equal(foot.includes(t.opposite),key==='opposite');
        if (key==='battery'||key==='opposite'||key==='wide') assert.ok(foot.endsWith((b>0?'+':'')+b+' W'));
        if (Math.abs(a)<=5) assert.ok((await text('batterySub')).includes(t.nearIdle));
        assert.ok(await page.locator('.card').evaluate(c=>c.scrollHeight<=c.clientHeight && c.scrollWidth<=c.clientWidth));
        await page.close();

        const panel = await context.newPage();
        await panel.setContent('<div id="root"></div>');
        await panel.evaluate(({repair,labels,view})=>{
          window.Homey={__:k=>k.split('.').reduce((p,j)=>p?.[j],labels),emit:async()=>view};
          document.querySelector('#root').innerHTML=repair;
        },{repair,labels,view});
        for (const script of repair.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) {
          await panel.addScriptTag({content:script[1]});
        }
        await panel.locator('#live-system summary').click();
        const detail=panel.locator('#live-system');
        await detail.locator('dd').first().waitFor({timeout:2000});
        const body=await detail.innerText();
        assert.ok(body.includes(t[key]),key);
        assert.equal(body.includes(t.opposite),key==='opposite');
        if (Math.abs(a)<=5) assert.ok(body.includes(t.nearIdle));
        assert.doesNotMatch(body,/undefined|NaN|local_monitor\./);
        await panel.close();
      }
    }
  } finally { await browser.close(); }
});
