'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { chromium } = require('playwright');
const api = require('../.homeybuild/api');
const app = require('../app.json');
const pair = { localAgeMs: 0, cloudAgeMs: 5000, gapMs: 5000,
  localStatus: 'ready', cloudStatus: 'ready', result: 'timing' };
const system = { driver: 'stream_5000_system', available: true, local: true,
  cloudOnly: false, reserve: false, preview: true, practice: true, comparison: pair };
const data = { version: '2.12.0', partial: false, devices: [system,
  { ...system, practice: false, available: false, comparison: null },
  { driver: 'smartmeter', available: true, role: 'included' },
  { driver: 'smartmeter_dual_ct_energy', available: true, role: 'unreviewed' }] };

test('private overview reads only fixed device settings, never identifiers, network or commands', async () => {
  assert.deepEqual(app.api.settingsOverview, { method: 'GET', path: '/settings-overview' });
  const keys = [], ids = [];
  const d = {
    simulationAvailable(){return true;},
    getSetting(k) { keys.push(k); return ['local_monitoring_enabled','local_power_preview'].includes(k); },
    getAvailable() { return true; },
    getPowerComparisonDiagnostics() { return { ...pair, raw: 'PRIVATE', watts: 123456 }; },
  };
  const homey = { manifest: app, drivers: { getDriver(id) {
    ids.push(id);
    return { getDevices() { return id === system.driver ? [d] : []; } };
  } } };
  const result = await api.settingsOverview({ homey, body: { target: 'PRIVATE' } });
  assert.deepEqual(result, { version: app.version, partial: false, devices: [system] });
  assert.deepEqual(keys, ['local_monitoring_enabled','local_widget_cloud_only','local_power_preview','reserve_request_enabled']);
  assert.deepEqual(ids.sort(),app.drivers.map(x=>x.id).sort());
});

test('partial inventories, malformed readings and disabled or unavailable systems fail closed', async () => {
  let reads = 0;
  const device = (available, local) => ({ getAvailable: () => available,
    getSetting: () => local, getPowerComparisonDiagnostics() { reads++; return { ...pair, result: 'PRIVATE' }; } });
  const homey = { drivers: { getDriver(id) {
    if (id === 'stream') throw Error('PRIVATE');
    return { getDevices: () => id === system.driver ? [device(false,true),device(true,false),device(true,true)] : [] };
  } } };
  const result = await api.settingsOverview({ homey });
  assert.equal(result.partial, true);
  assert.equal(reads, 1);
  assert.equal(result.devices.length,3);
  assert.ok(result.devices.every(d => d.comparison === null));
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
});

async function open(browser, lang = 'en', width = 390, colorScheme = 'light') {
  const page = await browser.newPage({ viewport: {width,height:844}, colorScheme });
  await page.goto(pathToFileURL(path.join(__dirname,'..','settings','index.html')).href);
  await page.evaluate(({text,data}) => {
    window.events = []; window.reply = data;
    window.onHomeyReady({
      ready() {},
      get(k,cb) { cb(null, k==='appAuthEmail' ? 'x'.repeat(60)+'@example.invalid' : null); },
      set(k) { events.push(['write',k]); },
      unset(k,cb) { events.push(['remove',k]); cb(null); },
      confirm(_message,kind,cb) { events.push(['confirm',kind]); window.answer = cb; },
      __(k) { return k.split('.').reduce((v,s)=>v?.[s],text) || k; },
      api(method,url,body,cb) {
        events.push([method,url,body]);
        if (window.defer) window.pending = cb;
        else cb(null,window.reply);
      },
    });
  }, {text:require('../locales/'+lang+'.json'),data});
  return page;
}

test('overview on mobile in both themes and three languages keeps controls separate and does not auto-poll',async t=>{
  const b = await chromium.launch();
  t.after(()=>b.close());
  for (const lang of ['en','nl','de']) for (const theme of ['light','dark']) {
    const page = await open(b,lang,320,theme);
    const labels = require('../locales/'+lang+'.json').overview;
    assert.deepEqual(Object.keys(labels).sort(),Object.keys(require('../locales/en.json').overview).sort());
    assert.deepEqual(await page.evaluate(()=>window.events),[]);
    await page.click('#checkOverview');
    for(const id of ['connections','modbusPanel','energySetup','automationPanel','supportPanel']) await page.click('#'+id+' > summary');
    assert.equal(await page.textContent('#appVersion'),'v2.12.0');
    const local = await page.innerText('#localRows');
    for (const text of [labels.timing,labels.unavailable,'0 ms','5000 ms']) assert.ok(local.includes(text));
    assert.ok((await page.innerText('#energyRows')).includes(labels.overlap));
    assert.ok((await page.innerText('#flowRows')).includes(labels.preview));
    const flowText=await page.innerText('#flowRows');
    for(const key of ['practice','control','disabled','limits','stopPath','permission','ownership','note']){
      assert.ok(flowText.includes(labels['pilot_'+key]),key);
    }
    assert.doesNotMatch(await page.innerText('body'),/@example|overview\./);
    await page.click('#revealEmail');
    assert.match(await page.innerText('#appAuthState'),/@example.invalid/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),320);
    assert.deepEqual(await page.evaluate(()=>window.events),[['GET','/settings-overview',null]]);
    await page.close();
  }
});

test('cancel and failed confirmations preserve the account and double taps cannot duplicate removal', async t=>{
  const b=await chromium.launch(); t.after(()=>b.close());
  const p=await open(b);
  await p.click('#connections > summary');
  await p.click('#accountManagementTitle');
  for (const decision of ['cancel','error','approve']) {
    await p.click('#clearAppAuth');
    assert.equal(await p.isDisabled('#clearAppAuth'),true);
    await p.evaluate(d => {
      document.getElementById('clearAppAuth').click();
      window.answer(d==='error' ? Error('PRIVATE') : null,d!=='cancel');
    },decision);
    if(decision!=='approve') assert.equal(await p.evaluate(()=>events.some(e=>e[0]==='remove')),false);
  }
  assert.deepEqual(await p.evaluate(()=>events),[...Array(3).fill(['confirm','warning']),
    ['remove','appAuthPassword'],['remove','appAuthEmail'],['remove','appAuthHost']]);
});

test('status timeout clears prior results, ignores late callbacks and supports manual recovery',async t=>{
  const b=await chromium.launch(); t.after(()=>b.close());
  const p=await open(b);
  await p.clock.install();
  await p.click('#checkOverview');
  await p.evaluate(()=>{window.defer=true;});
  await p.click('#checkOverview');
  await p.clock.fastForward(11000);
  await p.evaluate(()=>window.pending(null,window.reply));
  assert.equal(await p.textContent('#localRows'),'');
  assert.match(await p.textContent('#overviewMessage'),/unavailable/);
  await p.evaluate(()=>{
    window.defer=false;
    window.reply.devices[0].comparison={localAgeMs:20000,cloudAgeMs:100,localStatus:'expired',cloudStatus:'ready',result:'local'};
    window.reply.devices[2].role='not_included';
  });
  await p.click('#checkOverview');
  assert.match(await p.textContent('#localRows'),/Only the cloud/);
  assert.doesNotMatch(await p.textContent('#energyRows'),/Multiple grid/);
});

test('leaving the settings page masks email and invalidates any pending overview without a new request',async t=>{
  const b=await chromium.launch(); t.after(()=>b.close());
  const p=await open(b);
  assert.equal(await p.evaluate(()=>new Set([...document.querySelectorAll('[id]')].map(e=>e.id)).size === document.querySelectorAll('[id]').length),true);
  await p.click('#connections > summary');
  await p.click('#revealEmail');
  await p.evaluate(()=>{window.defer=true;});
  await p.click('#checkOverview');
  await p.evaluate(()=>{
    dispatchEvent(new Event('pagehide'));
    window.pending(null,window.reply);
    dispatchEvent(new Event('pageshow'));
  });
  assert.equal(await p.textContent('#overviewRows'),'');
  assert.doesNotMatch(await p.textContent('#appAuthState'),/@example.invalid/);
  assert.deepEqual(await p.evaluate(()=>events),[['GET','/settings-overview',null]]);
  assert.equal(await p.isEnabled('#checkOverview'),true);
});

test('mixed systems count each Home Battery once and keep unit monitors separate', async t => {
  const b = await chromium.launch();
  t.after(() => b.close());
  const page = await open(b);
  const present = new Set(['stream', 'stream_5000_system', 'stream_unit', 'stream_5000_unit']);
  const homey = { manifest: app, drivers: { getDriver(id) {
    return { getDevices: () => present.has(id) ? [{ getAvailable: () => true, getSetting: () => false }] : [] };
  } } };
  const snapshot = await api.settingsOverview({ homey });
  assert.equal(snapshot.partial, false);
  await page.evaluate(value => { window.reply = value; }, snapshot);
  await page.click('#checkOverview');
  await page.click('#energySetupTitle');
  const rows = await page.locator('#energyRows .overview-line').evaluateAll(elements =>
    Object.fromEntries(elements.map(row => [row.firstChild.textContent, row.lastChild.textContent])));
  assert.equal(rows['Home batteries'], '2');
  assert.equal(rows['Unit monitors'], '2');
  assert.equal(rows['Solar systems'], '0');
});

test('only consistent fresh receipt pairs can report direction, with no raw telemetry',async()=>{
  const {receiptSummary}=require('../.homeybuild/lib/receiptSummary');
  const good={...pair,cloudAgeMs:4999,gapMs:4999,result:'paired',direction:'lowOpposite'};
  const read=patch=>receiptSummary({getPowerComparisonDiagnostics:()=>({...good,watts:10,serial:'private',...patch})});
  assert.deepEqual(read({}),good);
  assert.equal(read({direction:'private'}).direction,undefined);
  for(const patch of [{localAgeMs:null},{localAgeMs:20000,cloudAgeMs:20000,gapMs:0},
    {cloudAgeMs:5000,gapMs:5000},{localStatus:'expired'},{cloudStatus:'unapplied'},{gapMs:5},{result:'local'}]){
    assert.equal(read(patch),null);
  }
});

test('paired low-power explanation clears on fallback and on a stale refresh',async t=>{
  const b=await chromium.launch();t.after(()=>b.close());
  const p=await open(b);
  const labels=require('../locales/en.json').overview;
  await p.evaluate(()=>{Object.assign(window.reply.devices[0].comparison,{
    result:'paired',gapMs:50,cloudAgeMs:50,direction:'lowOpposite',
  });});
  await p.click('#checkOverview');
  assert.ok((await p.textContent('#localRows')).includes(labels.lowOpposite));
  for(const key of ['permissionHelp','limitsHelp','ownershipHelp','stopHelp']){
    assert.ok((await p.textContent('#flowRows')).includes(labels[key]));
  }
  await p.evaluate(()=>{Object.assign(window.reply.devices[0].comparison,{localStatus:'expired',result:'local'});});
  await p.click('#checkOverview');
  assert.ok(!(await p.textContent('#localRows')).includes(labels.lowOpposite));
  assert.ok((await p.textContent('#localRows')).includes(labels.fallback));
});

function systemSnapshot() {
  const totals = {expected:2,present:2};
  const field = (source, ageSec) => ({source,ageSec});
  const task = {startMinute:1390,endMinute:370,chargeW:500};
  const house = {...system,label:'House',link:'member',model:'STREAM 5000',firmware:'1.2.3.4',
    counters:totals,monitors:[{model:'STREAM 5000',role:'main'},{model:'STREAM 5000',role:'member'}],
    config:{settings:{mode:'custom',lower:0,upper:90,reserve:false,level:0,input:5000,output:800,tasks:[task]},oldestSec:91},
    widget:{status:'ready',fields:{systemBatteryW:field('local',2),systemSoc:field('local',4),
      systemGridW:field('app',1),systemLoadW:field('cloud',10),systemPvW:field('solar',0)}}};
  const office = {driver:'stream',label:'Office',link:'main',available:true,counters:totals,
    config:{settings:{mode:'self_powered',lower:3,upper:100}},widget:{fields:{systemBatteryW:field('cloud',2)}}};
  return {version:'2.16.1',partial:false,devices:[house,office,
    {driver:'smartmeter_dual_ct_energy',source:'direct',available:true,counters:totals,role:'included'},
    {driver:'stream_5000_solar',available:true,counters:{expected:1,present:1}},
    {driver:'stream_micro',available:false,counters:{expected:1,present:1}}]};
}

test('system cards keep main and original settings apart in mobile layouts and use one cached request',async t=>{
  const b=await chromium.launch(); t.after(()=>b.close());
  for(const lang of ['en','nl','de']) for(const theme of ['light','dark']) {
    const p=await open(b,lang,320,theme);
    const dict=require('../locales/'+lang+'.json');
    const labels=dict.systems_panel;
    assert.deepEqual(Object.keys(labels).sort(), Object.keys(require('../locales/en.json').systems_panel).sort());
    await p.evaluate(snapshot=>{window.reply=snapshot;},systemSnapshot());
    await p.click('#checkOverview');
    const cards=p.locator('#systemRows article');
    assert.equal(await cards.count(),2);
    assert.match(await p.innerText('#overviewRows'),/8 \/ 8/);
    await p.locator('#systemRows details').evaluateAll(nodes=>nodes.forEach(n=>{n.open=true;}));
    const first=await cards.first().innerText();
    for(const label of ['House','1.2.3.4','0%','800 W','23:10 – 06:10','500 W',
      labels.member,labels.fallbackShort,labels.solarTile,dict.overview.local,dict.overview.pilot_disabled]) {
      assert.ok(first.includes(label),label);
    }
    assert.doesNotMatch(await cards.last().innerText(),/1\.2\.3\.4|800 W|23:10|500 W/);
    assert.ok((await p.innerText('#systemRows')).includes(labels.direct));
    assert.doesNotMatch(await p.innerText('#systemRows'),/systems_panel\.|overview\.|undefined|null/);
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),320);
    assert.deepEqual(await p.evaluate(()=>events),[['GET','/settings-overview',null]]);
    await p.close();
  }
});

test('overview distinguishes missing counters and schedules from zero and clears obsolete details',async t=>{
  const b=await chromium.launch(); t.after(()=>b.close());
  const p=await open(b);
  const snapshot=systemSnapshot();
  const [d]=snapshot.devices;
  d.label='<img src=x onerror="alert(1)">';
  d.counters={expected:2,present:1};
  delete d.config.settings.tasks;
  d.config.expired=true;
  await p.evaluate(value=>{window.reply=value;},snapshot);
  await p.click('#checkOverview');
  assert.equal(await p.locator('#systemRows img').count(),0);
  assert.match(await p.innerText('#overviewRows'),/7 \/ 8/);
  assert.match(await p.innerText('#overviewRows'),/missing/);
  const first=p.locator('#systemRows article details').first();
  await first.locator('summary').click();
  assert.match(await first.innerText(),/out of date/);
  assert.match(await first.innerText(),/Enabled schedules\s+Unknown/);
  d.config.settings.tasks=[];
  await p.evaluate(value=>{window.reply=value;},snapshot);
  await p.click('#checkOverview');
  await first.locator('summary').click();
  assert.match(await first.innerText(),/Enabled schedules\s+0/);
  await p.evaluate(()=>{window.reply={version:'2.16.1',partial:true,devices:[]};});
  await p.click('#checkOverview');
  assert.doesNotMatch(await p.textContent('#systemRows'),/1\.2\.3\.4|800 W|23:10|500 W|Office/);
  await p.evaluate(()=>dispatchEvent(new Event('pagehide')));
  assert.equal(await p.textContent('#systemRows'),'');
  assert.ok((await p.evaluate(()=>events)).every(([verb])=>verb==='GET'));
});

test('2.20.1 local history, Solar evidence and opt-in report are private, translatable and passive on narrow and desktop layouts',async t=>{
  const b=await chromium.launch(); t.after(()=>b.close());
  for (const [lang,width,theme] of [['en',320,'dark'],['de',320,'light'],['nl',320,'dark'],['en',920,'light'],['de',920,'dark'],['nl',920,'light']]) {
    const p=await open(b,lang,width,theme);
    const snapshot=systemSnapshot();
    const [house,office,ct,solar]=snapshot.devices;
    const labels=require('../locales/'+lang+'.json').checks;
    assert.deepEqual(Object.keys(labels).sort(),Object.keys(require('../locales/en.json').checks).sort());
    house.label='East';office.label='East';
    house.packs=0;house.meterIndex=2;house.solarIndex=3;
    house.health={lost:1,returned:1,longestMs:12500,socLost:0,socReturned:0,opening:1,reading:0,closing:0,
      other:0,steps:1,persistent:0,settled:1,raw:'PRIVATE'};
    house.support={model:'es21',firmware:'1.1.8.15',status:'checked',role:'main',sn:'PRIVATE',fields:{grid:'read',secret:'PRIVATE'}};
    house.checks=[{start:1000000000000,end:1000001800000,state:'compared',rows:[
      {name:'charged',status:'measured',nativeWh:250,homeyWh:250,differenceWh:0,elapsedSec:1800,resolutionWh:0.15,skewSec:1},
      {name:'exported',status:'native',nativeWh:80,elapsedSec:1800,resolutionWh:0.04,excluded:'relay'}]}];
    ct.ct={losses:4,returns:3,gapSec:90,history:{expired:3,netOnly:1,otherGap:0,unavailable:7,
      noWatts:3,unresolved:0,current:{cause:'netOnly',ms:1000,raw:'PRIVATE'},
      last:{cause:'expired',ms:2999,via:'direct',ageSec:60,host:'PRIVATE'}}};
    Object.assign(house.health,{steps:63,persistent:5,settled:31,
      comparison:{total:69,pairs:704,pending:0,middle:32,broken:1,withoutStep:3,unanchored:3,localLater:600,
        cloudLater:104,together:0,localLarge:60,cloudLarge:9,togetherLarge:0,single:57,double:5,cut:1,sustained:0,
        longestRun:2,secret:'PRIVATE'},
      timing:{main:{attempts:5,lastMs:610,peakMs:3000,leftMs:5000,address:'PRIVATE'},
        failure:{stage:'closing',fallback:'cloud',leftMs:400,spentMs:401,serial:'PRIVATE'}}});
    solar.generation={status:'mismatch',kind:'linked',members:2,originals:1,receiptSec:0,creditSec:320,durationMs:60100,confirmedSec:315,inputs:[]};
    await p.evaluate(value=>{window.reply=value;},snapshot);
    await p.click('#checkOverview');
    await p.locator('#systemRows details').evaluateAll(nodes=>nodes.forEach(n=>{n.open=true;}));
    const text=await p.innerText('#systemRows');
    const rev=require('../locales/'+lang+'.json').recovery_view;
    for(const phrase of [rev.total,rev.single,rev.sustained,rev.middle,rev.broken,rev.current,rev.via,rev.main,
      rev.closing,rev.cloud,'69 / 704','2.999 s',labels.health,labels.mismatch,labels.relay,labels.independent,labels.setup,'250 Wh','0 Wh','East · 1','East · 2']) {
      assert.ok(text.includes(phrase),phrase);
    }
    assert.doesNotMatch(text,/checks\.|undefined|null|NaN|PRIVATE/);
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),width);
    await p.locator('.support-check button').click();
    const report=await p.locator('.support-report').inputValue();
    assert.doesNotMatch(report,/PRIVATE|East|100000000|250|60100|315|raw|secret|password|email/);
    const safe=JSON.parse(report).devices;
    assert.equal(safe[0].compatibility.fields.grid,'read');
    assert.equal(safe[0].recovery.middle,32);
    assert.equal(safe[0].recovery.pending,0);
    assert.equal(safe[0].stages.failure.fallback,'cloud');
    assert.deepEqual(safe.find(x=>x.ct).ct.last,{ms:2999,cause:'expired',via:'direct'});
    assert.deepEqual(await p.evaluate(()=>events),[['GET','/settings-overview',null]]);
    await p.evaluate(()=>{window.reply={version:'2.18.0',partial:true,devices:[]};});
    await p.click('#checkOverview');
    assert.equal(await p.locator('.support-report').count(),0);
    await p.close();
  }
});
