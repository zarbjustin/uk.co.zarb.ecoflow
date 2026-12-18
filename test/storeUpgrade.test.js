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
