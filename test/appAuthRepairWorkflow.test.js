'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const { chromium } = require('playwright');
const drivers = ['stream_5000_unit', 'stream_5000_system', 'stream_ac5000', 'stream_unit', 'smartmeter_dual_ct_preview', 'smartmeter_dual_ct_energy'];
const html = fs.readFileSync(path.join(__dirname, '..', 'drivers', drivers[0], 'repair/app_account_repair.html'), 'utf8');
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
    await page.locator('#local-comparison summary').click();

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
  for (const driver of drivers) {
    const manifest = require(`../drivers/${driver}/driver.compose.json`);
    assert.deepEqual(manifest.repair, [{ id: 'app_account_repair' }]);
    const view = fs.readFileSync(path.join(__dirname, '..', 'drivers', driver, 'repair/app_account_repair.html'), 'utf8');
    if (driver === 'stream_5000_system') assert.equal(view.split('<!-- Local meter comparison')[0].trimEnd(), html.trimEnd());
    else assert.equal(view, html);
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
