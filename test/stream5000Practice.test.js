'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');

test('practice is isolated from live readings, account Repair, settings and Flow previews in all languages', async () => {
  const source=fs.readFileSync('drivers/stream_5000_system/repair/app_account_repair.html','utf8');
  const practice=source.slice(source.indexOf('<details id="power-practice"'), source.indexOf('<!-- Local support panel.'));
  assert.doesNotMatch(practice,/Homey\.emit|fetch\(|XMLHttpRequest|WebSocket|localStorage|sessionStorage/);
  const browser=await chromium.launch();
  try {
    for (const lang of ['en','de','nl']) {
      const dict=require('../locales/'+lang+'.json');
      const text=dict.power_practice;
      const page=await browser.newPage({viewport:{width:320,height:800}});
      const errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.clock.install({time:new Date('2026-07-01T09:00:00Z')});
      await page.evaluate(words=>{
        window.calls=[];
        window.Homey={
          __:key=>key.split('.').reduce((o,k)=>o?.[k],words),ready:()=>{},
          emit:async name=>{
            calls.push(name);
            if (calls.length===2) return new Promise(resolve=>{window.reply=resolve;});
            if (calls.length===3) return {error:'unavailable'};
            return {point:0,target:-65,validMs:13000};
          },
        };
      },dict);
      await page.setContent(source);
      const panel=page.locator('#power-practice');
      const action=name=>panel.locator('button[data-copy="'+name+'"]').click();
      const status=()=>panel.locator('[role=status]').innerText();
      const mode=panel.locator('[name=direction]');
      const outcome=panel.locator('[name=outcome]');
      await panel.locator('summary').click();
      assert.ok((await panel.innerText()).includes(text.badge));
      assert.ok((await panel.innerText()).includes('23:05–23:06'));
      for(const direction of ['charge','discharge']){
        await mode.selectOption(direction);
        for(const option of ['normal','lost','conflict']){
          await outcome.selectOption(option);
          await action('start');
          assert.ok(await mode.isDisabled());
          if(option==='conflict') {
            assert.equal(await status(),text.blocked);
            assert.equal(await panel.locator('li').count(),0);
          } else {
            assert.ok((await panel.locator('li').first().innerText()).includes(text[direction]));
            if(direction==='charge') await action('stop');
            else await page.clock.fastForward(60001);
            assert.equal(await status(),text.pending);
            assert.equal(await panel.locator('li').last().innerText(),direction==='charge'?text.manual:text.expired);
            await action('verify');
            assert.equal(await status(),option==='normal'?text.confirmed:text.unknown);
          }
          assert.doesNotMatch(await panel.innerText(),/undefined|NaN|power_practice\./);
          assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth));
          await action('reset');
          assert.equal(await panel.locator('li').count(),0);
        }
      }
      await outcome.selectOption('normal');
      await action('start');
      await panel.locator('summary').click();
      await page.clock.fastForward(60010);
      await panel.locator('summary').click();
      assert.equal(await status(),'');
      assert.equal(await panel.locator('li').count(),0);
      assert.deepEqual(await page.evaluate(()=>window.calls),[]);
      const read=page.locator('#target-check');
      const msg=()=>read.locator('[role=status]').innerText();
      await read.locator('summary').click();
      await read.locator('button').click();
      assert.ok((await msg()).includes('-65 W'));
      assert.ok((await msg()).includes(text.retained));
      await page.clock.fastForward(13001);
      assert.equal(await msg(),dict.power_preview.expired);
      await read.locator('button').click();
      await read.locator('summary').click();
      await page.waitForFunction(()=>!document.querySelector('#target-check button').disabled);
      await page.evaluate(()=>window.reply({point:0,target:333,validMs:10000}));
      await read.locator('summary').click();
      assert.equal(await msg(),'');
      await read.locator('button').click();
      assert.equal(await msg(),text.absent);
      assert.deepEqual(await page.evaluate(()=>window.calls),Array(3).fill('inspect_local_target'));
      assert.deepEqual(errors,[]);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('Repair counts a slow linked read once and never displays readings beyond the original deadline', async () => {
  const source = fs.readFileSync('drivers/stream_5000_system/repair/app_account_repair.html','utf8');
  const words = require('../locales/en.json');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.clock.install({time:new Date('2026-12-23T10:00:00Z')});
    await page.clock.pauseAt(new Date('2026-12-23T10:00:01Z'));
    await page.evaluate(dict => {
      window.Homey = {
        __:key=>key.split('.').reduce((o,k)=>o?.[k],dict),
        ready:()=>{},
        emit:async () => new Promise(resolve => { window.deliver = validMs => resolve({
          point:0, target:-87, validMs, model:'ES21', version:'1.2.3.4', mode:'charge',
          soc:41, watts:87, maxWh:8,
        }); }),
      };
    }, words);
    await page.setContent(source);
    for (const id of ['target-check','power-preview']) {
      const panel=page.locator('#'+id);
      const status=()=>panel.locator('[role=status]').innerText();
      await panel.locator('summary').click();
      const read=async (elapsed,validMs)=>{
        await panel.locator('button').click();
        await page.clock.fastForward(elapsed);
        await page.evaluate(left=>window.deliver(left),validMs);
      };
      // 7.8 s in Homey plus 0.2 s in transit leaves 7 s from the original click.
      await read(8000,7200);
      assert.match(await status(),/87 W/,id);
      await page.clock.fastForward(6999);
      assert.match(await status(),/87 W/,id);
      await page.clock.fastForward(1);
      assert.equal(await status(),words.power_preview.expired);
      // A shorter device deadline must also be honoured.
      await read(1000,2000);
      await page.clock.fastForward(1999);
      assert.match(await status(),/87 W/,id);
      await page.clock.fastForward(1);
      assert.equal(await status(),words.power_preview.expired);
      // A late response cannot bring an expired reading back.
      await read(15001,7000);
      assert.equal(await status(),words.power_preview.expired);
    }
  } finally { await browser.close(); }
});
