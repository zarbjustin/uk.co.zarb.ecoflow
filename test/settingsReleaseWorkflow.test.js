'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

test('release settings separate connections, Energy consent and Support without starting diagnostics or changing settings', async () => {
  const browser = await chromium.launch();
  try {
    for (const language of ['en', 'de', 'nl']) {
      const translations = require(`../locales/${language}.json`);
      for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
        const page = await browser.newPage({ viewport });
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(pathToFileURL(path.join(__dirname, '..', 'settings', 'index.html')).href);
        await page.evaluate(translations => {
          window.requests = []; window.writes = [];
          window.onHomeyReady({ ready() {},
            get(key, cb) { cb(null, key === 'stream5000BetaEnabled' ? true : null); },
            set(key, value, cb) { window.writes.push({ key, value }); cb(null); },
            __(key) { return key.split('.').reduce((value, part) => value?.[part], translations) || key; },
            api(method, url, body, cb) { window.requests.push({ method, url, body }); cb(null, {}); },
          });
        }, translations);
        assert.equal(await page.locator('#supportPanel').getAttribute('open'), null);
        assert.equal(await page.locator('#energySetup').getAttribute('open'), null);
        assert.equal(await page.locator('#developerConnection').getAttribute('open'), null);
        assert.equal(await page.locator('#startDualCtResearch').isVisible(), false);
        assert.equal(await page.locator('#clearAppAuth').isVisible(), false);
        await page.locator('#connections > summary').click();
        assert.equal(await page.locator('#appConnectionTitle').innerText(), translations.settings.setup.appConnectionTitle);
        assert.equal(await page.locator('#supportTitle').innerText(), translations.settings.setup.supportTitle);
        await page.locator('#energySetupTitle').click();
        assert.equal(await page.locator('#stream5000AggregatePairingEnabled').isChecked(), false);
        assert.equal(await page.locator('#energyAvailability').innerText(), translations.settings.setup.energyAvailability);
        assert.equal(await page.locator('#energyGridHelp').innerText(), translations.settings.setup.energyGridHelp);
        await page.locator('#supportTitle').click();
        await page.locator('#dualCtTitle').click();
        assert.equal(await page.locator('#startDualCtResearch').isVisible(), true);
        assert.deepEqual(await page.evaluate(() => ({ requests: window.requests, writes: window.writes })), { requests: [], writes: [] });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.deepEqual(errors, []);
        await page.close();
      }
    }
  } finally { await browser.close(); }
});

test('Developer settings load on demand, keep stored keys out of the page, and require confirmation to disconnect', async () => {
  const browser = await chromium.launch();
  try {
    for (const language of ['en', 'de', 'nl']) {
      const translations = require('../locales/' + language + '.json');
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(pathToFileURL(path.join(__dirname, '..', 'settings', 'index.html')).href);
      await page.evaluate(text => {
        window.events = []; window.accept = false;
        window.onHomeyReady({
          ready() {},
          get(key, cb) {
            if (['accessKey', 'secretKey'].includes(key)) throw new Error('Key requested by browser');
            cb(null, null);
          },
          set() { throw new Error('Unexpected direct save'); },
          __(key) { return key.split('.').reduce((value, part) => value?.[part], text) || key; },
          confirm(message, level, cb) { window.confirmation = { message, level }; cb(null, window.accept); },
          api(method, url, body, cb) {
            if (url !== '/developer-connection' || method !== 'POST') throw Error('Unexpected endpoint');
            window.events.push(body);
            cb(null, { revision: String(window.events.length), host: 'https://api.ecoflow.com',
              present: body.action !== 'disconnect', configured: body.action !== 'disconnect', mqtt: body.mqtt ?? true });
          },
        });
      }, translations);
      await page.locator('#connections > summary').click();
      await page.locator('#developerConnectionTitle').click();
      await page.waitForFunction(() => !document.getElementById('save').disabled);
      assert.equal(await page.locator('#developerState').innerText(), translations.settings.setup.developerConnected);
      assert.equal(await page.locator('#secretKey').inputValue(), '');
      await page.locator('#mqtt').uncheck();
      await page.locator('#save').click();
      await page.locator('#accessKey').fill('synthetic');
      await page.locator('#save').click();
      assert.equal(await page.locator('#saved').innerText(), translations.settings.setup.developerBoth);
      await page.locator('#secretKey').fill('fixture');
      await page.locator('#save').click();
      assert.equal(await page.locator('#accessKey').inputValue(), '');
      assert.equal(await page.locator('#secretKey').inputValue(), '');
      await page.locator('#disconnectDeveloper').click();
      assert.equal(await page.evaluate(() => window.events.length), 3);
      assert.deepEqual(await page.evaluate(() => window.confirmation), { level: 'warning', message: translations.settings.setup.developerConfirm });
      await page.evaluate(() => { window.accept = true; });
      await page.locator('#disconnectDeveloper').click();
      assert.deepEqual(await page.evaluate(() => window.events), [
        { action: 'status' }, { action: 'realtime', revision: '1', mqtt: false },
        { action: 'replace', revision: '2', accessKey: 'synthetic', secretKey: 'fixture', host: 'https://api.ecoflow.com', mqtt: false },
        { action: 'disconnect', revision: '3', confirm: true },
      ]);
      assert.equal(await page.locator('#disconnectDeveloper').isVisible(), false);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});

test('settings header keeps the bundled Zarb wordmark clear of the title across widths and colour schemes', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ colorScheme: 'light' });
    const settings = pathToFileURL(path.join(__dirname, '..', 'settings', 'index.html'));
    await page.goto(settings.href);
    const image = page.getByRole('img', { name: 'Zarb Limited', exact: true });
    const title = page.getByRole('heading', { level: 1, name: 'EcoFlow STREAM', exact: true });
    for (const scheme of ['light', 'dark', 'light']) {
      await page.emulateMedia({ colorScheme: scheme });
      const expected = new URL('branding/blue-green-logo-for-' + scheme + '.svg', settings).href;
      await page.waitForFunction(url => document.querySelector('.settings-heading img').currentSrc === url, expected);
      await image.evaluate(img => img.decode());
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        for (const scale of [1, 1.6]) {
          await title.evaluate((el, factor) => { el.style.fontSize = factor === 1 ? '' : (22 * factor) + 'px'; }, scale);
          const logo = await image.boundingBox();
          const heading = await title.boundingBox();
          const row = await page.locator('.settings-heading').boundingBox();
          const intro = await page.locator('#connectionIntro').boundingBox();
          assert.ok(logo.width > 0 && Math.abs(logo.height - logo.width * 133 / 276) < 0.1);
          assert.ok(logo.x >= heading.x + heading.width + 12);
          assert.ok(Math.abs(row.x + row.width - logo.x - logo.width) <= 5);
          assert.ok(logo.x + logo.width <= width && logo.y + logo.height <= intro.y);
          assert.ok(heading.y + heading.height <= intro.y);
          assert.ok(await title.evaluate(el => el.scrollWidth <= el.clientWidth));
          assert.ok(await page.locator('.settings-heading').evaluate(el => el.scrollWidth <= el.clientWidth));
        }
      }
    }
  } finally { await browser.close(); }
});
