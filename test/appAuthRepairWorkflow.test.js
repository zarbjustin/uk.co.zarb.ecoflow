'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const { chromium } = require('playwright');
const drivers = ['stream_5000_unit', 'stream_5000_system', 'stream_ac5000', 'stream_unit', 'smartmeter_dual_ct_preview', 'smartmeter_dual_ct_energy'];
const html = fs.readFileSync(path.join(__dirname, '..', 'drivers', 'stream_unit', 'repair/app_account_repair.html'), 'utf8');
test('paired Home Battery local comparison is one explicit read and never submits account repair', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const source = fs.readFileSync(path.join(__dirname, '..', 'drivers/stream_5000_system/repair/app_account_repair.html'), 'utf8');
    await page.setContent('<div id="root"></div>');
    await page.evaluate(translations => {
      window.calls = []; window.Homey = {
        __: key => key.split('.').reduce((value, part) => value[part], translations),
        emit: async (name, host) => {
          window.calls.push([name, host]);
          if (window.calls.length > 1) throw Error('unavailable');
          return { receivedAt: 1000, systemSoc: 0, systemBatteryW: null, systemGridW: -12 };
        },
      };
    }, require('../locales/en.json'));
    await page.locator('#root').evaluate((root, content) => { root.innerHTML = content; }, source);
    for (const script of source.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) await page.addScriptTag({ content: script[1] });
    await page.locator('#local-comparison > summary').click();

    assert.deepEqual(await page.evaluate(() => window.calls), []);
    await page.locator('#local-read').click();
    assert.match(await page.locator('#local-result').innerText(), /0 %[\s\S]*Unavailable[\s\S]*-12 W/);
    await page.locator('#local-address').fill('192.168.1.5');
    await page.locator('#local-read').click();
    assert.equal(await page.locator('#local-result').innerText(), require('../locales/en.json').local_battery_comparison.failed);
    assert.deepEqual(await page.evaluate(() => window.calls), [['compare_local_readings', ''], ['compare_local_readings', '192.168.1.5']]);
  } finally { await browser.close(); }
});
test('every app-connected role offers the same source-preserving account repair view', () => {
  const support = name => fs.readFileSync(path.join(__dirname, '..', 'drivers', name, 'repair/app_account_repair.html'), 'utf8')
    .split('<!-- Local support panel')[1];
  const expected = support('stream_5000_unit');
  assert.ok(expected.includes("Homey.emit('check_local_support'"));
  for (const driver of drivers) {
    const manifest = require(`../drivers/${driver}/driver.compose.json`);
    assert.deepEqual(manifest.repair, [{ id: 'app_account_repair' }]);
    const view = fs.readFileSync(path.join(__dirname, '..', 'drivers', driver, 'repair/app_account_repair.html'), 'utf8');
    if (['stream_5000_system', 'stream_5000_unit', 'stream_ac5000'].includes(driver)) {
      assert.equal(support(driver), expected);
      const account = view.split('<!-- Local support panel')[0].split('<!-- Local meter comparison')[0];
      assert.equal(account.trimEnd(), html.trimEnd());
    } else assert.equal(view, html);
  }
});
test('desktop/mobile repair has no automatic requests, clears passwords, requires confirmation and never creates a device', async () => {
  const browser = await chromium.launch();
  try {
    for (const language of ['en', 'de', 'nl']) for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      const page = await browser.newPage({ viewport });
      await page.setContent('<div id="root"></div>'); await page.clock.install({ time: new Date(100000) });
      await page.evaluate(translations => {
        window.calls = []; window.Homey = { __(key) { return key.split('.').reduce((v, k) => v?.[k], translations) || key; },
          async emit(name, input) { window.calls.push(name);
            if (name === 'app_account_repair_login') { if (input.password !== 'synthetic-password') throw new Error('PRIVATE'); return { token: 'synthetic-review', expiresAt: Date.now() + 90000, affectedDevices: 2 }; }
            if (name === 'app_account_repair_confirm') return { saved: true };
            return true;
          } };
      }, require(`../locales/${language}.json`));
      await page.locator('#root').evaluate((root, content) => { root.innerHTML = content; }, html);
      await page.addScriptTag({ content: html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1] });
      assert.deepEqual(await page.evaluate(() => window.calls), []);
      await page.locator('#email').fill('synthetic@example.invalid'); await page.locator('#password').fill('synthetic-password'); await page.locator('#login').click();
      assert.equal(await page.locator('#password').inputValue(), ''); assert.equal(await page.locator('#confirm').isDisabled(), true);
      await page.locator('#consent').check(); await page.clock.runFor(90001);
      assert.equal(await page.locator('#review').isVisible(), false); assert.equal(await page.locator('#credentials').isVisible(), true);
      await page.locator('#password').fill('synthetic-password'); await page.locator('#login').click();
      assert.equal(await page.locator('#consent').isChecked(), false); await page.locator('#consent').check(); await page.locator('#confirm').click();
      assert.equal(await page.locator('#credentials').isVisible(), false);
      assert.equal(await page.locator('#status').innerText(), require(`../locales/${language}.json`).app_account_repair.saved);
      const calls = await page.evaluate(() => window.calls);
      assert.equal(calls.filter(name => name === 'app_account_repair_confirm').length, 1);
      assert.equal(calls.some(name => /^(?:add_device|createDevice)$/.test(name)), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); await page.close();
    }
  } finally { await browser.close(); }
});

test('local comparison and both daylight endpoints are explicit, translated and independent of login', async () => {
  const browser = await chromium.launch();
  try {
    const source = fs.readFileSync(path.join(__dirname, '..', 'drivers/stream_5000_system/repair/app_account_repair.html'), 'utf8');
    for (const language of ['en', 'nl', 'de']) {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const translations = require(`../locales/${language}.json`);
      const t = translations.local_battery_comparison;
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.setContent('<div id="root"></div>');
      await page.evaluate(messages => {
        window.calls = [];
        window.Homey = {
          __(key) { return key.split('.').reduce((v, k) => v?.[k], messages) || key; },
          async emit(name, input) {
            window.calls.push([name, input]);
            if (name === 'compare_local_readings') return {
              receivedAt: 1000, systemSoc: 0, systemGridW: -10, systemPvW: 800,
              readiness: {decision:'hold',evaluatedAt:1000,model:'ES21',firmware:'1.1.7.34',
                authority:{decision:'hold',storedBackup:100,
                  charge:{permittedWatts:null,zero:['meterInput','secret'],missing:['inverterInput']}},
                checks:{
                main:{status:'verified',reason:'snapshot',observedAt:950},
                target:{status:'unknown',reason:'separate',observedAt:null},
                charge:{status:'failed',reason:'zero',observedAt:960},
                grid:{status:'verified',reason:'snapshot',observedAt:1001},
                tasks:{status:'unknown',reason:'secret',observedAt:null},
              }},
              solar: { systemPvW: { value: 799, delta: -1, ageSec: 2, skewMs: 750 } },
              app: { systemBatteryW: { value: 400, ageSec: 1, delta: null, timing: 'changed', order: 'later', skewMs: 320 } },
              diagnostic: { loadStatus: 'invalid', loadReason: 'aboveRange', allLimitsZero: true, reserve: 100, floor: 0,
                validLimits: 8, zeroLimits: 8, chargeLimit: 0, availableCharge: 900, availableDischarge: null, dischargeLimit: 0 },
              cloud: { systemGridW: { value: 10, delta: 20, oppositeSign: true, ageSec: 1 } },
            };
            if (name !== 'compare_solar_endpoint') throw Error('unexpected request');
            if (input.phase === 'start') return { status: 'started', dueAt: 1801000 };
            return { status: 'measured', elapsedSec: 1800, startAt: 1000, endAt: 1801000, localWh: 400,
              homeyWh: 399, coverage: 1, precisionWh: 0.002, samples: 30, startSkewMs: 0, endSkewMs: 100 };
          },
        };
      }, translations);
      await page.locator('#root').evaluate((root, content) => { root.innerHTML = content; }, source);
      for (const script of source.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) await page.addScriptTag({ content: script[1] });
      await page.locator('#local-comparison > summary').click();
      assert.deepEqual(await page.evaluate(() => window.calls), []);
      await page.locator('#local-read').click();
      const instant = await page.locator('#local-result').innerText();
      const checks = page.locator('#local-checks');
      await checks.locator('summary').click();
      const content = await checks.innerText();
      const labels = translations.comparison_checks;
      for (const text of [...['title','limits','stored','linked','stop','blocked'].map(k=>translations.battery_simulation[k]),
        translations.local_limits.meterInput,translations.local_limits.inverterInput]) assert.ok(content.includes(text), text);
      for (const text of [labels.title,labels.intro,labels.verified,labels.failed,labels.unknown,labels.separate,
        labels.charge,labels.zero,labels.snapshot,'ES21','1.1.7.34']) assert.ok(content.includes(text));
      assert.doesNotMatch(content,/secret|undefined|comparison_checks\./);
      assert.equal(content.includes(labels.grid), false);
      assert.equal(await checks.evaluate(node=>node.scrollWidth<=node.clientWidth),true);
      assert.equal(await checks.locator('button,input').count(),0);
      for (const text of ['0 %', '800 W', '799 W', '2 s', 'Δ -1 W', t.opposite, t.gap, '750 ms',
        translations.local_support.invalid, t.aboveRange, t.limitsHeading, t.zeroLimits, t.backup, t.later, t.changed, '320 ms',
        translations.local_limits.availableCharge, '900 W', translations.local_limits.chargeLimit, '0 W',
        translations.local_limits.reserve, '100 %', translations.local_limits.floor]) assert.ok(instant.includes(text));
      const button = page.locator('#solar-compare');
      await button.click();
      assert.equal(await button.textContent(), t.finish);
      assert.ok((await page.locator('#solar-result').innerText()).includes(t.started));
      await button.click();
      assert.equal(await button.textContent(), t.start);
      const output = await page.locator('#local-comparison').innerText();
      for (const text of ['400 Wh', '399 Wh', '100 %', t.measured, t.precision]) assert.ok(output.includes(text));
      assert.doesNotMatch(output, /local_battery_comparison\.|undefined|NaN/);
      assert.deepEqual(await page.evaluate(() => window.calls), [
        ['compare_local_readings', ''], ['compare_solar_endpoint', { address: '', phase: 'start' }],
        ['compare_solar_endpoint', { address: '', phase: 'finish' }],
      ]);
      await page.locator('#local-address').fill('192.168.1.45');
      assert.equal(await checks.isVisible(),false);
      assert.equal(await checks.locator('p').textContent(),'');
      await page.locator('#local-read').click();
      assert.equal(await checks.isVisible(),false);
      await page.locator('#local-address').fill('');
      await page.clock.install();
      await page.locator('#local-read').click();
      assert.equal(await checks.isVisible(),true);
      await page.clock.fastForward(20001);
      assert.equal(await checks.isVisible(),false);
      assert.equal(await checks.locator('p').textContent(),'');
      for (const [battery, active] of [[-301,true], [200,true], [5,false], [-5,false], [0,false], [null,false]]) {
        await page.evaluate(watts => {
          window.Homey.emit = async () => ({
            receivedAt: 1000, systemBatteryW: watts,
            diagnostic: { loadStatus: 'unverified', validLimits: 8, zeroLimits: 8, allLimitsZero: true },
          });
        }, battery);
        await page.locator('#local-read').click();
        const update = await page.locator('#local-result').innerText();
        assert.ok(update.includes(t.zeroLimits));
        assert.ok(t.activeZero);
        assert.equal(update.includes(t.activeZero), active);
      }
      for (const [validLimits, zeroLimits, message] of [
        [0,0,t.partialLimits], [7,7,t.partialLimits], [8,3,t.mixedLimits], [8,0,t.positiveLimits],
      ]) {
        await page.evaluate(([validLimits,zeroLimits]) => {
          window.Homey.emit = async () => ({
            receivedAt: 1000,
            app: { systemBatteryW: { value: 350, ageSec: 2, delta: 20, timing: 'reused', order: 'earlier', skewMs: 2000 } },
            diagnostic: { loadStatus: 'unavailable', validLimits, zeroLimits, allLimitsZero: false },
          });
        }, [validLimits, zeroLimits]);
        await page.locator('#local-read').click();
        const update = await page.locator('#local-result').innerText();
        for (const expected of [message, t.earlier, t.reused, 'Δ 20 W']) assert.ok(update.includes(expected));
        if (validLimits < 8) assert.ok(update.includes(validLimits + '/8'));
        assert.equal(update.includes(t.zeroLimits), false);
        assert.equal(update.includes(t.activeZero), false);
        assert.equal(await page.locator('#local-result').evaluate(node=>node.scrollWidth <= node.clientWidth), true);
        assert.doesNotMatch(update, /local_battery_comparison\.|undefined|NaN/);
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('live comparison reads the cache only while opened and reports receipt skew on small screens', async () => {
  const browser = await chromium.launch();
  try {
    const source = fs.readFileSync(path.join(__dirname, '..', 'drivers/stream_5000_system/repair/app_account_repair.html'), 'utf8');
    for (const language of ['en','de','nl']) {
      const t = require('../locales/' + language + '.json');
      const page = await browser.newPage({ viewport: { width: 320, height: 760 } });
      await page.setContent('<div id="root"></div>');
      await page.evaluate(translations => {
        window.calls = [];
        window.Homey = {
          __: key => key.split('.').reduce((value, part) => value?.[part], translations),
          emit: async name => {
            window.calls.push(name);
            if (window.calls.length === 1) return null;
            if (window.calls.length === 4) return {
              validMs: 14000, status: 'unavailable', contactAge: 42, source: 'remote',
              widgetPreference: 'cloudOnly', health: { attempts: 15, recoveries: 1, retryInSec: 20 },
              reference: { value: 0, ageSec: 7, source: 'app' }, reportedState: 'idle',
              readings: { systemBatteryW: { value: 0, ageSec: 7, source: 'app' } },
            };
            return { validMs: 18000, status: 'ready', contactAge: 2, source: 'mixed',
              widgetPreference: 'preferLocal', health: { attempts: 14, recoveries: 1, checking: false },
              reliability: { powerMissingOnly: 1, socMissingOnly: 2, bothMissing: 3, powerReturns: 4, socReturns: 2,
                paired: 17, lowOpposite: 7, opposite: 1, difference500: 2, sameDirection500: 1 },
              continuity: { alignedMs: 5000, chargeResidualWh: -1, dischargeResidualWh: 0, pairedMs: 10000, homeyMs: 9000, unmatchedMs: 5000, breaks: 1,
                unmatchedByReason: { skew: 4000, repeated: 1000 }, missingSamples: 3, unmatchedInWh: 1, unmatchedOutWh: 0,
                localInWh: 0, localOutWh: 1, homeyInWh: 0, homeyOutWh: 2 },
              readings: {
              systemSoc: { value: 0, ageSec: 2, source: 'local' },
              systemBatteryW: { value: 6, ageSec: 2, source: 'local' } },
            reference: { value: 33, ageSec: 0, source: 'app' }, reportedState: 'charging',
            differenceW: window.calls.length === 2 ? -27 : null };
          },
        };
      }, t);
      await page.locator('#root').evaluate((root, content) => { root.innerHTML = content; }, source);
      for (const script of source.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) await page.addScriptTag({ content: script[1] });
      const panel = page.locator('#live-system');
      const toggle = panel.locator('summary');
      assert.deepEqual(await page.evaluate(() => window.calls), []);
      await toggle.click();
      await panel.getByText(t.local_monitor.off).waitFor({timeout: 2000});
      await toggle.click();
      await toggle.click();
      await panel.getByText('-27 W', {exact:true}).waitFor({timeout: 2000});
      const display = await panel.innerText();
      assert.match(display, /0 %[\s\S]*\+6 W[\s\S]*\+33 W/);
      assert.ok(display.includes(t.widgets.common.charging));
      assert.ok(display.includes(t.local_monitor.last + ' 2 ' + t.local_monitor.ago));
      assert.ok(display.includes(t.local_monitor.partial));
      for (const key of ['localGaps','fieldReturns','directionCounts','largeGaps','alignedDelta']) {
        assert.ok(display.includes(t.local_monitor[key]));
      }
      assert.ok(display.includes('1 / 2 / 3') && display.includes('7 / 1 / 17') && display.includes('-1 / 0 Wh'));
      for (const key of ['skew','repeated']) assert.ok(display.includes(t.local_monitor.reason[key]));
      for (const label of ['preferLocal','attempts','recoveries','energyHint','inOut','unpaired','missingSamples']) {
        assert.ok(display.includes(t.local_monitor[label]));
      }
      assert.match(display, /0 \/ 1 Wh · 10 s/);
      assert.match(display, /0 \/ 2 Wh · 9 s/);
      assert.doesNotMatch(display,/undefined|NaN|local_monitor\.|SYNTHETIC/);
      assert.ok(await panel.evaluate(e => e.scrollWidth <= e.clientWidth));
      await toggle.click();
      await toggle.click();
      await panel.getByText(t.local_monitor.unaligned).waitFor({timeout: 2000});
      await toggle.click();
      await toggle.click();
      await panel.getByText(t.local_monitor.fallback, { exact: false }).waitFor({timeout: 2000});
      const fallback = await panel.innerText();
      assert.ok(fallback.includes(t.local_monitor.delayed));
      assert.ok(fallback.includes(t.local_monitor.cloudOnly));
      assert.ok(fallback.includes(t.local_monitor.retry + ' 20 s'));
      assert.ok(fallback.includes(t.widgets.common.idle));
      assert.equal(fallback.match(/0 W/g)?.length, 1);
      assert.ok(fallback.includes(t.local_monitor.last + ' 42 ' + t.local_monitor.ago));
      assert.match(fallback, /0 W .* 7 s/);
      assert.ok(await panel.evaluate(e => e.scrollWidth <= e.clientWidth));
      assert.deepEqual(await page.evaluate(() => window.calls), Array(4).fill('local_monitor_snapshot'));
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      assert.equal(await panel.locator('dd').count(), 0);
      assert.deepEqual(await page.evaluate(() => window.calls), [...Array(4).fill('local_monitor_snapshot'), 'app_account_repair_cancel']);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('energy counter comparison makes two deliberate, translated reads with no credentials or settings', async () => {
  const browser = await chromium.launch();
  try {
    const source = fs.readFileSync(path.join(__dirname, '..', 'drivers/stream_5000_system/repair/app_account_repair.html'), 'utf8');
    for (const language of ['en','de','nl']) {
      const page = await browser.newPage({viewport:{width:320,height:730}});
      const t = require('../locales/' + language + '.json');
      await page.setContent('<div id="root"></div>');
      await page.evaluate(translations=>{
        window.calls=[];
        window.Homey={
          __:key=>key.split('.').reduce((v,k)=>v?.[k], translations),
          emit:async(name,phase)=>{
            window.calls.push([name,phase]);
            if(phase==='start')return {status:'started',earliest:60000,latest:1860000};
            return {status:'compared',samples:31,homeySec:1800,daily:{
              day:'2026-12-25',directMs:1000,relayMs:2000,unknownMs:3000,
              rows:[{name:'imported',observedMs:3000,missingMs:3000,nativeWh:45,comparedMs:3000,homeyWh:44,differenceWh:1}],
            },rows:[
              {name:'generated',nativeWh:1,homeyWh:1,differenceWh:0,elapsedSec:1800,skewSec:0,resolutionWh:0.1,status:'measured'},
              {name:'charged',nativeWh:12,elapsedSec:1800,homeyWh:10,integratedWh:10.2,differenceWh:2,resolutionWh:0.03,skewSec:2,status:'measured'},
              {name:'discharged',nativeWh:0,elapsedSec:1800,homeyWh:0,integratedWh:0,differenceWh:0,resolutionWh:0,skewSec:0,status:'stationary'},
              {name:'imported',status:'missing'},{name:'consumed',status:'decreased'},
            ]};
          },
        };
      },t);
      await page.locator('#root').evaluate((root,content)=>{root.innerHTML=content;},source);
      for (const script of source.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) await page.addScriptTag({content:script[1]});
      const panel = page.locator('#energy-check');
      await panel.locator('summary').click();
      assert.deepEqual(await page.evaluate(()=>window.calls),[]);
      await panel.getByText(t.counter_check.start,{exact:true}).click();
      assert.match(await panel.locator('[role=status]').innerText(),/\d/);
      await panel.getByText(t.counter_check.finish,{exact:true}).click();
      const result = await panel.innerText();
      assert.match(result,/EcoFlow 12 Wh[\s\S]*Homey 10 Wh/);
      for (const key of ['decreased','stationary','missing','delta','daily','direct','relay','unknown','missingTime','matched']) assert.ok(result.includes(t.counter_check[key]));
      assert.doesNotMatch(result,/undefined|NaN|counter_check\.|local_support\./);
      assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth));
      assert.deepEqual(await page.evaluate(()=>window.calls),['start','finish'].map(phase=>['compare_system_counters',phase]));
      await page.close();
    }
  } finally { await browser.close(); }
});

test('system overview is independent of login, local monitoring and settings in all three languages', async () => {
  const browser = await chromium.launch();
  try {
    const source = fs.readFileSync(path.join(__dirname, '..', 'drivers/stream_5000_system/repair/app_account_repair.html'), 'utf8');
    for (const language of ['en','de','nl']) {
      const translations = require('../locales/' + language + '.json');
      const words = translations.system_overview;
      const page = await browser.newPage({ viewport: { width: 320, height: 844 } });
      await page.clock.install({time:new Date(200000)});
      await page.setContent('<div id="root"></div>');
      await page.evaluate(t => {
        window.calls = [];
        window.Homey = {
          __: key => key.split('.').reduce((v, part) => v?.[part], t),
          emit: async (name, args) => {
            window.calls.push([name,args]);
            if (window.calls.length === 2) throw new Error('PRIVATE');
            if (window.calls.length > 2) await new Promise(resolve => { window.release = resolve; });
            return { validMs: 18000, local: 'off', rows: {
              mode:{value:'custom',source:'both',ageSec:3}, reserve:{value:true,source:'api',ageSec:2},
              level:{value:0,source:'api',ageSec:2}, upper:{value:100,source:'app',ageSec:3},
              input:{value:6500,source:'app',ageSec:3}, output:{value:null,source:'conflict'},
              feed:{value:false,source:'api',ageSec:2} } };
          },
        };
      }, translations);
      await page.locator('#root').evaluate((root, content) => { root.innerHTML = content; }, source);
      for (const script of source.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) await page.addScriptTag({ content: script[1] });
      const panel = page.locator('#system-overview');
      assert.deepEqual(await page.evaluate(() => window.calls), []);
      assert.equal(await page.locator('#root > :not(style):not(script)').first().getAttribute('id'),'system-overview');
      await panel.locator('summary').click();
      await panel.locator('dt').first().waitFor();
      const text = await panel.innerText();
      for (const expected of [words.title,words.snapshot,words.custom,words.on,words.off,'0%','100%',words.unknown,
        words.conflict,words.app,words.both,words.api,words.feed,words.local]) assert.ok(text.includes(expected),expected);
      assert.doesNotMatch(text,/undefined|PRIVATE|system_overview\./);
      assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth));
      await page.clock.fastForward(19000);
      assert.equal(await panel.locator('dt').count(),0);
      assert.equal(await panel.locator('[role=status]').innerText(),words.expired);
      await panel.locator('button').click();
      assert.equal(await panel.locator('[role=status]').innerText(),words.unavailable);
      assert.equal(await panel.locator('dt').count(),0);
      await panel.locator('button').click();
      await panel.locator('summary').click();
      await page.evaluate(()=>window.release());
      await page.clock.fastForward(7000);
      assert.equal(await panel.locator('dt').count(),0);
      assert.deepEqual(await page.evaluate(()=>window.calls),Array.from({length:3},()=>['system_overview',{}]));
      assert.equal(await page.locator('#password').inputValue(),'');
      assert.equal(await page.locator('#consent').isChecked(),false);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('grid and limits use one explicit read, preserve zero and remove expired, failed and late snapshots on mobile', async () => {
  const browser = await chromium.launch();
  try {
    const source = fs.readFileSync(path.join(__dirname, '..', 'drivers/stream_5000_system/repair/app_account_repair.html'), 'utf8');
    for (const lang of ['en','de','nl']) {
      const t = require('../locales/' + lang + '.json');
      const page = await browser.newPage({viewport:{width:320,height:800}});
      await page.clock.install({time:new Date(200000)});
      await page.setContent('<main id="root"></main>');
      await page.evaluate(translations => {
        window.calls = [];
        window.Homey = {
          __: key => key.split('.').reduce((v,k) => v?.[k],translations),
          emit: async (name,args) => {
            window.calls.push([name,args]);
            const n = window.calls.length;
            if (n === 2) return {error:'scope'};
            if (n === 3) throw Error('PRIVATE');
            if (n > 3) await new Promise(resolve=>{window.release=resolve;});
            return {firmware:'1.1.7.34',rows:[
              {key:'connection',status:'read',value:'offGrid'},
              {key:'availableCharge',status:'read',value:0,unit:'W'},
              {key:'availableDischarge',status:'read',value:3080,unit:'W'},
              {key:'reserve',status:'read',value:0,unit:'%'},
              {key:'floor',status:'invalid'},{key:'meterInput',status:'unsupported'},
              {key:'portInput',status:'read',value:2700,unit:'W'},
            ]};
          },
        };
      }, t);
      await page.locator('#root').evaluate((root, html) => {root.innerHTML=html;},source);
      for (const item of source.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) {
        await page.addScriptTag({content:item[1]});
      }
      const panel = page.locator('#local-limits');
      const check = panel.locator('button');
      const status = panel.locator('[role=status]');
      await panel.locator('summary').click();
      assert.deepEqual(await page.evaluate(()=>window.calls),[]);
      await check.click();
      const text = await panel.innerText();
      const words = t.local_limits;
      for (const expected of [words.title,words.snapshot,words.offGrid,words.note,words.current,words.battery,words.grid,
        words.availableDischarge,words.reserve,'0 W','0%','3080 W','2700 W','1.1.7.34',t.local_support.invalid,
        t.local_support.unsupported,t.local_support.unavailable]) assert.ok(text.includes(expected), expected);
      assert.doesNotMatch(text,/undefined|NaN|PRIVATE|local_limits\.|local_support\./);
      assert.equal(await panel.locator('dt').count(),12);
      assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth));
      await page.clock.fastForward(20100);
      assert.equal(await status.innerText(), t.system_overview.expired);
      assert.equal(await panel.locator('dt').count(),0);
      await check.click();
      assert.equal(await status.innerText(),words.scope);
      await check.click();
      assert.equal(await status.innerText(),words.unavailable);
      await check.click();
      assert.ok(await check.isDisabled());
      await page.clock.fastForward(11000);
      await page.evaluate(()=>window.release());
      assert.equal(await status.innerText(),words.unavailable);
      assert.equal(await panel.locator('dt').count(),0);
      await check.click();
      await panel.locator('summary').click();
      await page.evaluate(()=>window.release());
      assert.equal(await panel.locator('dt').count(),0);
      assert.deepEqual(await page.evaluate(()=>window.calls),Array.from({length:5},()=>['read_local_limits',{}]));
      assert.equal(await page.locator('#consent').isChecked(),false);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('one-off local checks release a lost request, discard late replies and expire without polling', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 760 } });
    await page.clock.install({ time: new Date(200000) });
    const source = fs.readFileSync(path.join(__dirname, '..', 'drivers/stream_5000_system/repair/app_account_repair.html'), 'utf8');
    const translations = require('../locales/en.json');
    await page.setContent('<div id="root"></div>');
    await page.evaluate(messages => {
      window.pending = [];
      window.Homey = {
        __: key => key.split('.').reduce((v, k) => v?.[k], messages) || key,
        emit: name => new Promise(resolve => window.pending.push({ name, resolve })),
      };
    }, translations);
    await page.locator('#root').evaluate((root, content) => { root.innerHTML = content; }, source);
    for (const script of source.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)) await page.addScriptTag({ content: script[1] });
    const summary = page.locator('#local-comparison > summary'), read = page.locator('#local-read');
    const result = page.locator('#local-result'), solar = page.locator('#solar-compare');
    const reply = (i, w) => page.evaluate(([index, watts]) => window.pending[index].resolve({
      receivedAt: Date.now(), systemBatteryW: watts,
    }), [i, w]);
    await summary.click();
    await read.click();
    await page.clock.fastForward(10001);
    assert.equal(await result.innerText(), translations.system_overview.expired);
    assert.ok(await solar.isEnabled());
    await read.click();
    await reply(0, 123);
    assert.equal(await result.innerText(), '');
    assert.ok(await read.isDisabled());
    await summary.click();
    await page.waitForFunction(() => !document.querySelector('#local-read').disabled);
    await summary.click();
    await read.click();
    await reply(2, 789);
    await reply(1, 456);
    assert.match(await result.innerText(), /789 W/);
    assert.doesNotMatch(await result.innerText(), /123 W|456 W/);
    await page.clock.fastForward(20001);
    assert.equal(await result.innerText(), translations.system_overview.expired);
    await solar.click();
    await summary.click();
    await summary.click();
    assert.ok(await read.isDisabled());
    await page.evaluate(() => window.pending[3].resolve({ status: 'started', dueAt: Date.now() + 1800000 }));
    assert.ok(await read.isEnabled());
    await page.evaluate(() => { window.Homey.emit = async () => { throw Error('scope'); }; });
    await read.click();
    assert.equal(await result.innerText(), translations.local_limits.scope);
    await page.evaluate(() => { window.Homey.emit = async () => { throw Error('private details'); }; });
    await read.click();
    assert.equal(await result.innerText(), translations.local_battery_comparison.failed);
    assert.deepEqual(await page.evaluate(() => window.pending.map(p => p.name)), [
      'compare_local_readings', 'compare_local_readings', 'compare_local_readings', 'compare_solar_endpoint',
    ]);
  } finally { await browser.close(); }
});

test('checking the timeline and optional health on demand never submits account repair or stores an address',async()=>{
 const browser=await chromium.launch();
 try{
  for(const lang of ['en','de','nl']){
   const page=await browser.newPage({viewport:{width:320,height:680},colorScheme:'dark'});
   const errors=[];page.on('pageerror',e=>errors.push(e.message));
   const source=fs.readFileSync(path.join(__dirname,'../drivers/stream_5000_system/repair/app_account_repair.html'),'utf8');
   const translations=require('../locales/'+lang+'.json');
   await page.setContent('<div id="root"></div>');
   await page.evaluate(t=>{
     window.calls=[];window.Homey={__:k=>k.split('.').reduce((o,p)=>o?.[p],t),emit:async (id,host)=>{
       window.calls.push([id,host]);
       if(id==='schedule_evidence')return {mode:'custom',state:'clockMatch',kind:'discharge',start:1385,end:60,watts:0};
       if(id==='read_system_health')return {grid:null,firmware:'1.2.3.4',offline:0,systemFaults:0,mainErrors:1,packs:[96,null]};
       throw Error(id);
     }};
   },translations);
   await page.locator('#root').evaluate((root,content)=>{root.innerHTML=content;},source);
   for(const block of source.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g))await page.addScriptTag({content:block[1]});
   const labels=translations.installation_evidence;
   await page.click('#installation-evidence summary');
   assert.deepEqual(await page.evaluate(()=>window.calls),[]);
   await page.click('#schedule-evidence');
   const schedule=await page.textContent('#schedule-report');
   assert.ok(schedule.includes('23:05 – 01:00')&&schedule.includes('0 W')&&schedule.includes(labels.clockMatch));
   await page.fill('#health-host','192.168.1.4');
   await page.click('#health-read');
   const text=await page.textContent('#health-report');
   assert.ok(text.includes(labels.unknown)&&text.includes('96%')&&!text.includes('undefined'));
   assert.equal(await page.evaluate(()=>document.getElementById('installation-evidence').scrollWidth<=document.getElementById('installation-evidence').clientWidth),true);
   assert.deepEqual(await page.evaluate(()=>window.calls),[['schedule_evidence',undefined],['read_system_health','192.168.1.4']]);
   assert.deepEqual(errors,[]);
   await page.close();
  }
 }finally{await browser.close();}
});
