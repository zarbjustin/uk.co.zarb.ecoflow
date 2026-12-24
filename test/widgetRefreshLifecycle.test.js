'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ids = ['stream_flow', 'stream_balance', 'stream_battery_plan', 'stream_solar_forecast', 'stream_tariff_opportunity'];
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function deferred() {
  let resolve; let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function harness(id, selection = ['selected-system']) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'widgets', id, 'public/index.html'), 'utf8');
  const elements = new Map();
  for (const [, name] of html.matchAll(/id="([^"]+)"/g)) {
    const classes = new Set();
    elements.set(name, { textContent: '', innerHTML: '', style: {}, classList: {
      add: value => classes.add(value), contains: value => classes.has(value),
      toggle: (value, enabled) => enabled ? classes.add(value) : classes.delete(value),
    } });
  }
  const card = elements.get('card') || { classList: { add() {}, toggle() {} } };
  const timers = new Map(); const listeners = {}; const requests = []; let next = 0;
  const context = vm.createContext({
    document: { getElementById: name => elements.get(name), querySelector: () => card },
    window: { addEventListener: (name, fn) => { listeners[name] = fn; } },
    setInterval: (fn, ms) => { timers.set(++next, { fn, ms, interval: true }); return next; },
    clearInterval: handle => timers.delete(handle),
    setTimeout: (fn, ms) => { timers.set(++next, { fn, ms, interval: false }); return next; },
    clearTimeout: handle => timers.delete(handle),
  });
  for (const [, script] of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) vm.runInContext(script, context);
  context.onHomeyReady({
    __: key => key, getSettings: () => ({}), getDeviceIds: () => selection, ready() {},
    api: (_method, url) => { const request = deferred(); requests.push({ ...request, url }); return request.promise; },
  });
  return { elements, timers, requests, listeners, select: ids => { selection = ids; },
    tick: () => { for (const timer of [...timers.values()]) if (timer.interval) timer.fn(); },
    timeout: () => { for (const [key, timer] of [...timers]) if (!timer.interval) { timers.delete(key); timer.fn(); } },
  };
}
const response = name => ({ ok: true, name, available: true });
for (const id of ids) {
  test(`${id}: timed-out request retries and late success cannot overwrite recovered data`, async () => {
    const h = harness(id);
    h.tick(); assert.equal(h.requests.length, 1, 'ordinary slow requests do not overlap');
    h.timeout(); await flush();
    assert.equal(h.elements.get('title').textContent, 'widgets.common.data_unavailable');
    h.tick(); assert.equal(h.requests.length, 2);
    h.requests[0].resolve(response('Obsolete')); await flush();
    assert.notEqual(h.elements.get('title').textContent, 'Obsolete');
    h.tick(); assert.equal(h.requests.length, 2, 'obsolete completion cannot unlock the current request');
    h.requests[1].resolve(response('Recovered')); await flush();
    assert.equal(h.elements.get('title').textContent, 'Recovered');
    h.tick(); assert.equal(h.requests.length, 3, 'refresh continues after recovery');
    h.listeners.pagehide(); assert.equal(h.timers.size, 0);
  });
  test(`${id}: restored page resumes exactly one timer and discards pre-hide completion`, async () => {
    const h = harness(id);
    h.listeners.pagehide(); assert.equal(h.timers.size, 0);
    h.listeners.pageshow(); h.listeners.pageshow();
    assert.equal(h.requests.length, 2);
    assert.equal([...h.timers.values()].filter(t => t.interval).length, 1);
    h.requests[1].resolve(response('Restored')); await flush();
    h.requests[0].reject(new Error('old session')); await flush();
    assert.equal(h.elements.get('title').textContent, 'Restored');
    h.tick(); assert.equal(h.requests.length, 3);
    assert.ok(h.requests.every(r => r.url.includes('deviceId=selected-system')));
    h.listeners.pagehide(); assert.equal(h.timers.size, 0);
  });
}

for (const id of ids) {
  test(id + ': rebinding, missing selection and timeouts clear previous readings', async () => {
    const h = harness(id);
    const field = { stream_flow: 'soc', stream_balance: 'solar', stream_battery_plan: 'soc',
      stream_solar_forecast: 'solar', stream_tariff_opportunity: 'soc' }[id];
    h.requests[0].resolve({ ...response('First'), soc: 0, solarToday: 1.2 }); await flush();
    const reading = h.elements.get(field);
    assert.match(reading.textContent, /0%|1[.,]2/);
    h.tick(); h.select(['other']);
    h.requests[1].resolve({ ...response('Old'), soc: 88, solarToday: 8 }); await flush();
    assert.equal(h.elements.get('title').textContent, 'widgets.common.select_device');
    assert.equal(reading.textContent, '—');
    h.tick(); assert.match(h.requests[2].url, /deviceId=other/);
    h.requests[2].resolve({ ...response('Second'), soc: 77, solarToday: 3 }); await flush();
    assert.equal(h.elements.get('title').textContent, 'Second');
    h.tick(); h.timeout(); await flush();
    assert.equal(reading.textContent, '—');
    h.select([]); h.tick(); await flush();
    assert.equal(h.requests.length, 4, 'do not reassign an unbound selection to another battery');
    assert.equal(h.elements.get('title').textContent, 'widgets.common.select_device');
  });
}

test('Energy Flow clears missing directions, preserves real zero and uses translated battery states', async () => {
  const h = harness('stream_flow');
  const text = id => h.elements.get(id).textContent;
  for (const [grid, arrow, state, direction] of [
    [420, '←', 'charging', 'importing'], [-420, '→', 'discharging', 'exporting'],
    [0, '↔', 'idle', null], [null, '', null, null],
  ]) {
    h.requests.at(-1).resolve({ ...response('House'), soc: grid == null ? null : 0, grid, state, solar: grid == null ? null : 100 });
    await flush();
    assert.equal(text('soc'), grid == null ? '—' : '0%');
    assert.equal(text('gridArrow'), arrow);
    assert.equal(text('solarArrow'), grid == null ? '' : '→');
    assert.equal(text('batterySub'), state ? 'widgets.common.' + state : '');
    assert.equal(text('gridSub'), direction ? 'widgets.flow.' + direction : '');
    if (grid === 0) assert.equal(text('grid'), '0 W');
    if (grid == null) assert.equal(text('grid'), '—');
    h.tick();
  }
  h.listeners.pagehide();
});

test('Battery Plan separates a missing estimate from an unavailable battery and keeps the source of real estimates', async () => {
  const h = harness('stream_battery_plan');
  for (const [state, source, label] of [['idle', null, 'no_estimate'], ['charging', null, 'no_estimate'],
    ['discharging', 'device_reported', 'device_reported'], ['discharging', 'calculated', 'calculated_estimate']]) {
    h.requests.at(-1).resolve({ ...response('House'), soc: 0, state, mode: 'self_powered',
      timeToEmptySource: source, timeToEmpty: source ? 45 : null });
    await flush();
    assert.equal(h.elements.get('title').textContent, 'House');
    assert.equal(h.elements.get('soc').textContent, '0%');
    assert.equal(h.elements.get('state').textContent, 'widgets.common.' + state);
    assert.equal(h.elements.get('mode').textContent, 'widgets.battery_plan.self_powered');
    assert.equal(h.elements.get('empty').textContent, source ? '45m' : '—');
    assert.equal(h.elements.get('emptySource').textContent, 'widgets.battery_plan.' + label);
    h.tick();
  }
  h.requests.at(-1).resolve({ ok: false, reason: 'unavailable' });
  await flush();
  assert.equal(h.elements.get('title').textContent, 'widgets.common.waiting');
  assert.equal(h.elements.get('soc').textContent, '—');
  h.listeners.pagehide();
});

test('narrow live battery widgets render real zero and translated status in all three languages', async () => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  try {
    for (const id of ['stream_flow', 'stream_battery_plan']) {
      const html = fs.readFileSync(path.join(__dirname, '..', 'widgets', id, 'public/index.html'), 'utf8');
      for (const lang of ['en', 'nl', 'de']) {
        const page = await browser.newPage({ viewport: { width: 280, height: 254 } });
        const messages = require('../locales/' + lang + '.json').widgets;
        await page.setContent(html);
        await page.evaluate(copy => {
          const translate = key => key.split('.').slice(1).reduce((obj, part) => obj[part], copy);
          for (const label of document.querySelectorAll('[data-i18n]')) label.textContent = translate(label.dataset.i18n);
          window.onHomeyReady({ __: translate, getSettings: () => ({}), getDeviceIds: () => ['paired'], ready() {},
            api: async () => ({ ok: true, name: 'STREAM 5000 Home Battery', state: 'idle', soc: 0, battery: 0,
              solar: 15000, grid: 500, home: 15500, mode: 'self_powered', powerAgeSec: 7, solarToday: 10.21 }) });
        }, messages);
        assert.equal(await page.locator('#soc').innerText(), '0%');
        assert.equal(await page.locator(id === 'stream_flow' ? '#batterySub' : '#state').innerText(), messages.common.idle);
        if (id === 'stream_flow') assert.equal(await page.locator('#gridSub').innerText(), messages.flow.importing);
        else assert.equal(await page.locator('#emptySource').innerText(), messages.battery_plan.no_estimate);
        const fit = await page.locator('.card,.node .power,.stat,.grid,.soc-row,.source').evaluateAll(
          els => els.every(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
        );
        assert.ok(fit, id + ' ' + lang);
        await page.close();
      }
    }
  } finally { await browser.close(); }
});

test('narrow dashboard shows complete localised guidance instead of the old battery readings', async () => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  try {
    for (const id of ids) {
      const page = await browser.newPage({ viewport: { width: 280, height: 254 } });
      const html = fs.readFileSync(path.join(__dirname, '..', 'widgets', id, 'public/index.html'), 'utf8');
      for (const lang of ['en', 'nl', 'de']) {
        const messages = require('../locales/' + lang + '.json').widgets.common;
        await page.setContent(html);
        await page.evaluate(copy => window.onHomeyReady({
          __: key => copy[key.split('.').pop()], getSettings: () => ({}), getDeviceIds: () => ['deleted'],
          ready() {}, api: async () => ({ ok: false, reason: 'device_not_found' }),
        }), messages);
        const title = page.getByRole('status');
        assert.equal(await title.innerText(), messages.select_device);
        assert.ok(await title.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight), id);
        assert.equal(await page.locator('.card').innerText(), messages.select_device);
      }
      await page.close();
    }
  } finally { await browser.close(); }
});

test('live widget labels local watts separately and clears the display on expiry or suspension', async () => {
  const h = harness('stream_flow');
  const local = { ...response('System'), battery: 6, soc: 2, home: 200, grid: 233, solar: 0,
    localView: { source: 'mixed', batteryLocal: true, gridLocal: true, solarLocal: true, validMs: 10000, referenceW: 33 } };
  h.requests[0].resolve(local);
  await flush();
  assert.equal(h.elements.get('battery').textContent, '6 W');
  assert.equal(h.elements.get('batterySub').textContent, 'local_monitor.local · local_monitor.input');
  assert.equal(h.elements.get('flowGridSource').textContent, 'local_monitor.local');
  assert.equal(h.elements.get('flowHomeSource').textContent, 'local_monitor.remote');
  assert.equal(h.elements.get('flowSolarSource').textContent, 'local_monitor.local');
  assert.match(h.elements.get('foot').textContent, /battery · local_monitor.remote \+33 W/);
  h.timeout();
  assert.equal(h.elements.get('battery').textContent, '—');
  h.tick();
  h.requests[1].resolve({ ...local, battery: 0 });
  await flush();
  assert.match(h.elements.get('batterySub').textContent, /zero/);
  h.listeners.pagehide();
  assert.equal(h.elements.get('soc').textContent, '—');
  assert.equal(h.timers.size, 0);
});

for (const id of ['stream_system_health', 'stream_energy_summary']) {
  test(id + ' expires a reading, ignores late responses and clears a changed selection', async () => {
    const h = harness(id);
    const text = () => h.elements.get('large').textContent;
    const data = { ok: true, name: 'Selected', ttl: 14000, watts: 0, usable: 0, localStatus: 'off' };
    h.tick(); assert.equal(h.requests.length, 1);
    h.timeout(); h.tick();
    h.requests[0].resolve(data); await flush(); assert.equal(text(), '—');
    h.requests[1].resolve(data); await flush(); assert.match(text(), /^0/);
    h.timeout(); assert.equal(text(), '—');
    h.tick(); h.select(['different']);
    h.requests[2].resolve(data); await flush(); assert.equal(text(), '—');
    h.listeners.pagehide();
    assert.equal(h.timers.size, 0);
    h.listeners.pageshow();
    assert.match(h.requests[3].url, /different/);
    h.listeners.pagehide();
  });
}

test('live widget changes only expired values, labels SOC and cancels queued fallback on a failed refresh', async () => {
  const h = harness('stream_flow');
  const text = id => h.elements.get(id).textContent;
  const localView = { source: 'mixed', batteryLocal: true, socLocal: true, opposite: true, validMs: 2000, referenceW: -30 };
  const after = { battery: 0, soc: 0, state: 'idle', localView: { source: 'mixed', socLocal: true, validMs: 12000 } };
  h.requests[0].resolve({ ...response('System'), battery: 10, soc: 0, localView, later: [after] });
  await flush();
  assert.match(text('foot'), /opposite/);
  assert.equal(text('soc'), '0% · local_monitor.local');
  h.timeout();
  assert.equal(text('title'), 'System');
  assert.equal(text('soc'), '0% · local_monitor.local');
  assert.equal(text('battery'), '0 W');
  assert.equal(text('batterySub'), 'local_monitor.remote · widgets.common.idle');
  assert.doesNotMatch(text('foot'), /opposite/);
  assert.equal(h.requests.length, 2);
  h.requests[1].reject(Error('unavailable'));
  await flush();
  assert.equal(text('battery'), '—');
  assert.equal([...h.timers.values()].filter(t => !t.interval).length, 0);
  h.listeners.pagehide();
});

test('selection change during a local deadline cannot show the previous household fallback', async () => {
  const h = harness('stream_flow');
  h.requests[0].resolve({ ...response('Old'), battery: 40, localView: {validMs:4000, source:'local', batteryLocal:true},
    later: [{battery: 80, localView:{validMs:9000, source:'remote'}}] });
  await flush();
  h.select(['new']);
  h.timeout();
  assert.equal(h.elements.get('battery').textContent,'—');
  assert.match(h.requests[1].url,/new/);
  h.listeners.pagehide();
});

test('live diagram labels all five sources and opposite directions on narrow dashboards', async () => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  try {
    const html = fs.readFileSync(path.join(__dirname, '..', 'widgets/stream_flow/public/index.html'), 'utf8');
    for (const lang of ['en', 'nl', 'de']) {
      const page = await browser.newPage({ viewport: { width: 280, height: 226 } });
      const messages = require('../locales/' + lang + '.json');
      await page.setContent(html);
      await page.evaluate(copy => {
        const translate = key => key.split('.').reduce((obj, part) => obj[part], copy);
        for (const label of document.querySelectorAll('[data-i18n]')) label.textContent = translate(label.dataset.i18n);
        window.onHomeyReady({ __: translate, getSettings: () => ({}), getDeviceIds: () => ['paired'], ready() {},
          api: async () => ({ ok: true, name: 'STREAM 5000 Home Battery', soc: 100, battery: -2600, solar: 0,
            grid: -19000, home: 8000, powerAgeSec: 9, localView: {source: 'mixed', batteryLocal: true,
              socLocal: true, gridLocal: false, solarLocal: true, opposite: true, referenceW: 10000, validMs: 12000} }) });
      }, messages);
      const labels = messages.local_monitor;
      assert.equal(await page.locator('#soc').innerText(), '100% · ' + labels.local);
      assert.equal(await page.locator('#batterySub').innerText(), labels.local + ' · ' + labels.output);
      assert.equal(await page.locator('#flowSolarSource').innerText(), labels.local);
      assert.equal(await page.locator('#flowGridSource').innerText(), labels.remote);
      assert.equal(await page.locator('#flowHomeSource').innerText(), labels.remote);
      assert.ok((await page.locator('#foot').innerText()).includes(labels.opposite));
      assert.ok(await page.locator('.card').evaluate(e => e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight));
      await page.close();
    }
  } finally { await browser.close(); }
});

test('live battery comparison keeps watts, near-idle signs and timing distinct', async () => {
  for (const [battery, referenceW, timing, magnitude, direction, hint, sign] of [
    [104, 101, 'paired', '104 W', 'input', 'battery', '+101 W'],
    [0.4, -0.4, 'paired', '0.4 W', 'nearIdle', 'battery', '-0.4 W'],
    [-0.01, 4, 'paired', '0.01 W', 'nearIdle', 'battery', '+4 W'],
    [-0.00001, 4, 'paired', '<0.001 W', 'nearIdle', 'battery', '+4 W'],
    [5.0001, -6, 'paired', '>5 W', 'input', 'opposite', '-6 W'],
    [5.01, -6.7, 'paired', '5.01 W', 'input', 'opposite', '-6.7 W'],
    [-5, 100, 'paired', '5 W', 'nearIdle', 'battery', '+100 W'],
    [0, 0, 'paired', '0 W', 'zero', 'battery', '0 W'],
    [-6, 100, 'paired', '6 W', 'output', 'opposite', '+100 W'],
    [1000, -900, 'wide', '1000 W', 'input', 'wide', '-900 W'],
    [1000, -900, 'displayOnly', '1000 W', 'input', 'displayOnly', '-900 W'],
    [1000, null, 'unaligned', '1000 W', 'input', 'unaligned'],
    [1000, null, undefined, '1000 W', 'input', 'noCloud'],
  ]) {
    const h = harness('stream_flow');
    h.requests[0].resolve({ ...response('System'), battery, localView: {
      source: 'mixed', batteryLocal: true, validMs: 10000, referenceW, timing, opposite: battery * referenceW < 0,
    } });
    await flush();
    const text = id => h.elements.get(id).textContent;
    assert.equal(text('battery'), magnitude);
    assert.equal(text('batterySub'), 'local_monitor.local · local_monitor.' + direction);
    assert.ok(text('foot').startsWith('local_monitor.' + hint));
    if (sign) assert.ok(text('foot').endsWith(' ' + sign));
    h.listeners.pagehide();
  }
});
