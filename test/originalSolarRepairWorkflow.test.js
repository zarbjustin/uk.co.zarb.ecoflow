'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const html = fs.readFileSync(path.join(__dirname, '../drivers/stream_solar/repair/linked_solar.html'), 'utf8');

test('Solar Repair previews the right family before confirmation and recovers safely in all three locales', async () => {
  const browser = await chromium.launch();
  try {
    for (const language of ['en', 'nl', 'de']) {
      const labels = require('../locales/' + language + '.json');
      for (const width of [320, 900]) {
        const page = await browser.newPage({ offline: true, viewport: { width, height: 820 } });
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.setContent(`<html><body><script>
          const text = ${JSON.stringify(labels)};
          window.calls = [];
          window.Homey = {
            __: (name, vars = {}) => name.split('.').reduce((s,k) => s[k], text).replace('__count__', vars.count),
            emit: async event => {
              window.calls.push(event);
              if (window.fail) throw Error('source changed');
              return {suffix: event === 'review_original_source' ? '0002' : '0042', count: 2};
            },
          };
        </script>${html}</body></html>`);
        await page.evaluate(() => {
          for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = Homey.__(el.dataset.i18n);
        });
        const confirm = page.locator('#confirm');
        const status = page.getByRole('status');
        assert.equal(await confirm.isVisible(), false);
        await page.locator('#original').focus();
        await page.keyboard.press('Enter');
        await confirm.waitFor();
        assert.match(await status.textContent(), /0002/);
        assert.ok((await status.textContent()).includes(labels.original_solar.group.replace('__count__', '2')));
        assert.equal(await confirm.textContent(), labels.original_solar.useOriginal);
        assert.deepEqual(await page.evaluate(() => window.calls), ['review_original_source']);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.locator('#review').click();
        assert.match(await status.textContent(), /0042/);
        assert.equal(await confirm.textContent(), labels.solar5000.upgrade);
        await page.evaluate(() => { window.fail = true; });
        await page.locator('#original').click();
        assert.equal(await confirm.isVisible(), false);
        assert.equal(await status.textContent(), labels.original_solar.unavailable);
        await page.evaluate(() => { window.fail = false; });
        const original = width === 320;
        await page.locator(original ? '#original' : '#review').click();
        await confirm.click();
        assert.equal(await confirm.isVisible(), false);
        assert.deepEqual(await page.evaluate(() => window.calls.filter(e => e.startsWith('confirm_'))),
          [original ? 'confirm_original_source' : 'confirm_solar_source']);
        assert.equal(await status.textContent(), original ? labels.original_solar.restored : labels.solar5000.upgraded);
        assert.deepEqual(errors, []);
        await page.close();
      }
    }
  } finally { await browser.close(); }
});
