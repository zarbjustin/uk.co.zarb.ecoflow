'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const baseline = require('./fixtures/store-2.0-upgrade.json');
const app = require('../app.json');

// Both historical manifests have the same identifiers and signatures.
// The fixture records public declarations only. Older app code never runs here.
test('2.0.1 and 2.0.6 preserve device settings, capability IDs and Energy ownership', () => {
  assert.deepEqual(Object.keys(baseline.commits), ['2.0.1', '2.0.6']);
  assert.equal(Object.keys(baseline.drivers).length, 12);
  assert.equal(app.id, baseline.id);
  assert.deepEqual(app.permissions, baseline.permissions);
  for (const [id, old] of Object.entries(baseline.drivers)) {
    const matches = app.drivers.filter(d => d.id === id);
    assert.equal(matches.length, 1, id);
    const [driver] = matches;
    assert.equal(driver.class, old.class);
    assert.deepEqual(driver.energy ?? null, old.energy, id);
    for (const cap of old.capabilities) assert.ok(driver.capabilities.includes(cap), id + '/' + cap);
    const settings = (driver.settings || []).flatMap(s => s.children || [s]);
    for (const [name, type] of old.settings) {
      assert.equal(settings.find(s => s.id === name)?.type, type, id + '/' + name);
    }
  }
});

test('2.0.1 and 2.0.6 saved Standard and Advanced Flow references retain their argument and token contracts', () => {
  let count = 0;
  for (const [kind, cards] of Object.entries(baseline.flow)) {
    for (const [id, [args, tokens]] of Object.entries(cards)) {
      const matches = app.flow[kind].filter(c => c.id === id);
      assert.equal(matches.length, 1, kind + '/' + id);
      const [card] = matches;
      assert.deepEqual((card.args || []).map(a => [a.name, a.type, a.filter ?? '', (a.values || []).map(v => v.id)]), args, id);
      assert.deepEqual((card.tokens || []).map(t => [t.name, t.type]), tokens, id);
      ++count;
    }
  }
  assert.equal(count, 52);
  const old = app.flow.actions.find(c => c.id === 'set_operating_mode');
  assert.equal(old.deprecated, true);
  for (const kind of ['standard', 'advanced']) {
    for (const value of ['self_powered', 'ai', 'scheduled', 'tou']) {
      const action = { id: old.id, args: { device: 'original', mode: value } };
      const saved = kind === 'standard' ? { actions: [action] } : { cards: { node: { type: 'action', ...action } } };
      const restored = JSON.parse(JSON.stringify(saved));
      const ref = restored.actions?.[0] ?? restored.cards.node;
      const card = app.flow.actions.find(c => c.id === ref.id);
      assert.ok(card.args.find(arg => arg.name === 'mode').values.some(v => v.id === ref.args.mode));
      assert.equal(card.args.find(arg => arg.name === 'device').filter, 'driver_id=stream');
    }
  }
});

test('2.0.1 upgrade retains capability semantics, settings defaults, Insight and tag options, and API contracts', () => {
  // Public declarations from baseline.commits['2.0.1']. Ignore artwork and translated copy.
  const fields = require('./fixtures/store-2.0.1-fields.json');
  function contract(value) {
    const result = { ...value };
    for (const key of ['title','label','hint','icon','insightsTitleTrue','insightsTitleFalse']) delete result[key];
    if (result.values) result.values = result.values.map(v => v.id);
    return result;
  }
  for (const [key, descriptor] of Object.entries(fields.api)) assert.deepEqual(app.api[key], descriptor, key);
  for (const [key, descriptor] of Object.entries(fields.capabilities)) {
    assert.deepEqual(contract(app.capabilities[key]), descriptor, key);
  }
  let settingsCount = 0;
  let optionCount = 0;
  for (const [id, prior] of Object.entries(fields.drivers)) {
    const target = app.drivers.find(d => d.id === id);
    const current = (target.settings || []).flatMap(s => s.children || [s]);
    for (const setting of prior.settings) {
      assert.deepEqual(current.filter(s => s.id === setting.id).map(contract), [setting], id + '/' + setting.id);
      settingsCount++;
    }
    for (const cap of new Set([...baseline.drivers[id].capabilities,...Object.keys(prior.options)])) {
      assert.deepEqual(contract(target.capabilitiesOptions?.[cap]), prior.options[cap] || {}, id + '/' + cap);
    }
    optionCount += Object.keys(prior.options).length;
  }
  assert.deepEqual([Object.keys(fields.api).length,Object.keys(fields.capabilities).length,settingsCount,optionCount],
    [13,66,56,145]);
});
