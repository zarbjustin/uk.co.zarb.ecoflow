import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const presentation = new Set(['title', 'titleFormatted', 'hint', 'placeholder']);
function contract(value) {
  if (Array.isArray(value)) return value.map(contract);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !presentation.has(key)).map(([key, item]) => [key, contract(item)]));
  return value;
}
export function loadReleaseInputs(root) {
  const json = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
  const app = json('app.json');
  return {
    homeyReader: fs.readFileSync(path.join(root, 'lib/coordinationWorkspace.ts'), 'utf8'),
    app, compose: json('.homeycompose/app.json'), pkg: json('package.json'), lock: json('package-lock.json'),
    legacy: json('test/fixtures/legacy-flow-v1.10.54-contract.json'), live: json('test/fixtures/live-v1.10.3-contract.json'),
    definitions: app.capabilities,
    pairingAccess: fs.readFileSync(path.join(root, 'lib/stream5000PairingAccess.ts'), 'utf8'),
    gridProfiles: json('settings/dual-ct-grid-profiles.json'),
    threePhaseGridProfiles: json('settings/dual-ct-three-phase-grid-profiles.json'),
    communityGridProfiles: json('settings/dual-ct-community-profiles.json'),
    gridGate: fs.readFileSync(path.join(root, 'lib/dualCtGridEnergySource.ts'), 'utf8'),
    timeObserver: fs.readFileSync(path.join(root, 'lib/stream5000TimeObserver.ts'), 'utf8'),
    timeObserverRuntime: fs.readFileSync(path.join(root, 'lib/Stream5000UnitDevice.ts'), 'utf8'),
    runtime: ['app.ts', 'api.ts', ...app.drivers.filter(driver => driver.id !== 'smartmeter_dual_ct_energy').map(driver => `drivers/${driver.id}/device.ts`)]
      .filter(name => fs.existsSync(path.join(root, name))).map(name => fs.readFileSync(path.join(root, name), 'utf8')).join('\n'),
  };
}
export function assertReleaseBoundaries({ homeyReader, app, compose, pkg, lock, legacy, live, definitions, pairingAccess, gridGate, gridProfiles, threePhaseGridProfiles, communityGridProfiles, runtime,
  timeObserver, timeObserverRuntime }) {
  assert.deepEqual(threePhaseGridProfiles, { schemaVersion: 1, profiles: [] }, 'Hardware-qualified three-phase registry must remain empty during the community trial');
  assert.deepEqual(communityGridProfiles, { schemaVersion: 1, qualification: 'community_trial_not_hardware_validated', profiles: [{
    id: 'dual_ct_421_10041_ct1_three_phase_trial_v1', productType: 421, firmware: '1.0.0.41',
    channel: 'ct1', bank: 'A', unit: 'W', importSign: 'positive', timing: 'verified_live_receipt_estimate',
    encoding: 'omitted_zero_candidate', liveFreshnessValidated: true, freshnessMs: 5000,
    wiring: 'three_phase', nettingPolicy: 'signed_phase_sum', communityTrial: true,
  }] }, 'Community scope must remain explicit and pinned');
  assert.equal(app.id, 'uk.co.zarb.ecoflow');
  for (const version of [compose.version, pkg.version, lock.version, lock.packages[''].version]) assert.equal(version, app.version, 'version mismatch');
  assert.deepEqual([...app.permissions].sort(), ['homey:manager:geolocation']);
  assert.doesNotMatch(homeyReader, /getOwnerApiToken|getLocalUrl/, 'Cross-app owner-token reader must not return');
  assert.deepEqual([...compose.permissions].sort(), [...app.permissions].sort());
  assert.deepEqual(app.drivers.map(driver => driver.id).sort(), ['smartmeter', 'smartmeter_dual_ct_energy', 'smartmeter_dual_ct_preview', 'stream',
    'stream_5000_solar', 'stream_5000_system', 'stream_5000_unit', 'stream_ac5000', 'stream_micro', 'stream_socket', 'stream_solar', 'stream_unit']);
  const solar = app.drivers.find(driver => driver.id === 'stream_5000_solar');
  assert.equal(solar.class, 'solarpanel');
  assert.deepEqual(solar.energy, { meterPowerExportedCapability: 'meter_power' });
  assert.deepEqual(solar.capabilities, ['measure_power', 'meter_power']);
  for (const id of ['smartmeter', 'smartmeter_dual_ct_energy']) {
    const role = app.drivers.find(driver => driver.id === id).settings.find(setting => setting.id === 'property_meter_role');
    assert.equal(role.value, 'unreviewed', 'Missing SDK Energy flags must never default to an excluded role');
    assert.deepEqual(role.values.map(value => value.id).sort(), ['included', 'not_included', 'unreviewed']);
  }
  for (const old of live.drivers) {
    const current = app.drivers.find(driver => driver.id === old.id);
    assert.equal(current.class, old.class); assert.deepEqual(current.energy || null, old.energy);
    for (const capability of old.capabilities) assert(current.capabilities.includes(capability));
  }
  const unitTriggers = ['stream_unit_battery_level_crossed', 'stream_unit_charging_started', 'stream_unit_discharging_started'];
  const systemAlerts = ['stream_5000_soc_crossed', 'stream_5000_activity_changed', 'stream_5000_freshness_changed', 'stream_5000_local_changed'];
  const systemConditions = ['stream_5000_system_source', 'stream_5000_system_activity', 'stream_5000_system_soc'];
  const adviceFilters = {
    'meter_reading_health': 'driver_id=smartmeter_dual_ct_energy',
    'meter_source_changed': 'driver_id=smartmeter_dual_ct_energy',
    'meter_ct2_high': 'driver_id=smartmeter_dual_ct_energy',
    'solar_generation_held': 'driver_id=stream_solar|stream_5000_solar',
    'solar_observed_today': 'driver_id=stream_solar|stream_5000_solar',
    'solar_reporting_health': 'driver_id=stream_solar|stream_5000_solar',
    'solar_surplus_held': 'driver_id=stream_solar|stream_5000_solar',
    'battery_energy_crossed': 'driver_id=stream|stream_5000_system',
    'battery_limit_reached': 'driver_id=stream|stream_5000_system',
    'battery_temperature_high': 'driver_id=stream_5000_system',
    'battery_reported_mode_changed': 'driver_id=stream_5000_system',
    'tariff_window_entered': 'driver_id=stream',
    'meter_direct_current': 'driver_id=smartmeter_dual_ct_energy',
    'meter_circuit_power': 'driver_id=smartmeter_dual_ct_energy',
    'solar_generation_current': 'driver_id=stream_solar|stream_5000_solar',
    'solar_observed_above': 'driver_id=stream_solar|stream_5000_solar',
    'solar_surplus_above': 'driver_id=stream_solar|stream_5000_solar',
    'battery_energy_available': 'driver_id=stream|stream_5000_system',
    'battery_covers_demand': 'driver_id=stream|stream_5000_system',
    'tariff_margin_positive': null
  };
  for (const [id, filter] of Object.entries(adviceFilters)) {
    const card = [...app.flow.triggers, ...app.flow.conditions].find(c => c.id === id);
    assert(card && (card.args.find(a => a.type === 'device')?.filter ?? null) === filter, id);
  }
  const flowChecks = {
    triggers: [
      ['stream_5000_window_activity', 'stream_5000_system', 'change'],
      ['stream_unit_became_idle', 'stream_unit', '', 'power'],
      ['battery_temperature_low', 'stream_5000_system', 'level', 'reading'],
      ['meter_headroom_above_held', 'smartmeter_dual_ct_energy', 'limit level seconds', 'reading'],
      ['solar_surplus_low_held', 'stream_solar|stream_5000_solar', 'level seconds', 'reading'],
    ],
    conditions: [
      ['smartmeter_grid_power_at_most', 'smartmeter|smartmeter_dual_ct_energy', 'direction watts'],
      ['meter_ct2_current', 'smartmeter_dual_ct_energy', ''],
      ['meter_headroom_at_least', 'smartmeter_dual_ct_energy', 'limit level'],
      ['solar_generation_power', 'stream_solar|stream_5000_solar', 'direction level'],
      ['solar_surplus_at_most', 'stream_solar|stream_5000_solar', 'level'],
      ['battery_plan_shortfall', 'stream|stream_5000_system', ''],
      ['battery_at_limit', 'stream|stream_5000_system', 'limit'],
      ['battery_temperature', 'stream_5000_system', 'direction level'],
      ['stream_unit_level', 'stream_unit', 'direction level'],
      ['stream_unit_activity', 'stream_unit', 'activity'],
    ],
    actions: [
      ['battery_plan_interval', 'stream|stream_5000_system', 'watts efficiency from end kind forecast buy sell unit lifetime',
        'demand_kwh usable_kwh delivered_kwh shortfall_kwh import_cost export_rate currency forecast_minutes',
        'number number number number number number string number'],
      ['meter_peak_preview', 'smartmeter_dual_ct_energy', 'request limit controller priority observed seconds', 'eligible explanation', 'boolean string'],
      ['unit_compare_pv', 'stream_unit|stream_5000_unit', 'first second exposure', 'first_w second_w held_seconds weaker_input advisory', 'number number number number boolean'],
      ['meter_inspect_ct2', 'smartmeter_dual_ct_energy', 'role', 'circuit_w demand_w supply_w unexpected', 'number number number boolean'],
      ['meter_read_headroom', 'smartmeter_dual_ct_energy', 'limit', 'direct_w import_w export_w headroom_w'],
      ['solar_read_surplus', 'stream_solar|stream_5000_solar', '', 'generation_w surplus_w'],
      ['battery_read_runtime', 'stream|stream_5000_system', 'watts efficiency', 'usable_kwh minutes'],
    ],
  };
  const additions = {
    triggers: ['meter_headroom_held', 'stream_5000_power_disagreement', 'stream_5000_power_previewed', 'meter_reading_health', 'meter_source_changed', 'meter_ct2_high', 'solar_generation_held', 'solar_observed_today', 'solar_reporting_health', 'solar_surplus_held', 'battery_energy_crossed', 'battery_limit_reached', 'battery_temperature_high', 'battery_reported_mode_changed', 'tariff_window_entered', 'coordination_assessment_changed', 'coordination_readings_changed', 'smartmeter_grid_power_sustained', 'smartmeter_dual_ct_power_below_sustained', ...unitTriggers, ...systemAlerts, 'stream_solar_tracking_lost'],
    conditions: ['stream_5000_power_difference', 'stream_5000_preview_at_least', 'meter_direct_current', 'meter_circuit_power', 'solar_generation_current', 'solar_observed_above', 'solar_surplus_above', 'battery_energy_available', 'battery_covers_demand', 'tariff_margin_positive', 'coordination_circuit_power_sustained', 'coordination_external_priority', 'coordination_grid_export_sustained', 'coordination_readings_current',
      'stream_5000_reading_current', 'stream_5000_feed_in_limit_enabled', 'stream_5000_reserve_at_least', ...systemConditions],
    actions: ['meter_compare_reference', 'meter_ev_headroom', 'stream_hourly_yield', 'stream_5000_compare_power', 'stream_5000_preview_power', 'stream_5000_request_backup_reserve', 'set_stream_operating_mode'],
  };
  for (const [kind, cards] of Object.entries(flowChecks)) {
    for (const [id, drivers, inputs, tags, types] of cards) {
      const card = app.flow[kind].find(c => c.id === id);
      assert.equal(card.args[0].filter, 'driver_id=' + drivers, id);
      assert.deepEqual(card.args.map(a => a.name), ['device', ...inputs.split(' ').filter(Boolean)], id);
      assert.deepEqual((card.tokens || []).map(t => t.name), tags ? tags.split(' ') : [], id);
      if (types) assert.deepEqual(card.tokens.map(t => t.type), types.split(' '), id);
      else assert((card.tokens || []).every(t => t.type === 'number'), id);
      if (kind === 'actions') assert.equal(card.advanced, true, id);
      additions[kind].push(id);
    }
  }
  for (const [id, driver, keys, tags] of [
    ['meter_compare_reference','smartmeter_dual_ct_energy','device source scope sign watts observed expires','direct_w reference_w difference_w'],
    ['meter_ev_headroom','smartmeter_dual_ct_energy','device source scope watts observed expires limit','headroom_w ev_peak'],
    ['stream_hourly_yield','stream','device','expected_wh measured_wh difference_wh hour_start'],
    ['meter_headroom_held','smartmeter_dual_ct_energy','device limit level seconds','reading'],
  ]) {
    const trigger = id === 'meter_headroom_held';
    const card = app.flow[trigger ? 'triggers' : 'actions'].find(c => c.id === id);
    assert.equal(card.args[0].filter, 'driver_id=' + driver);
    assert.deepEqual(card.args.map(a => a.name), keys.split(' '));
    assert.deepEqual(card.tokens.map(t => t.name), tags.split(' '));
    if (!trigger) assert.equal(card.advanced, true);
  }
  const previews = app.drivers.filter(d => d.settings?.some(s => s.id === 'local_power_preview'));
  assert.deepEqual(previews.map(d => d.id), ['stream_5000_system']);
  assert.equal(previews[0].settings.find(s => s.id === 'local_power_preview').value, false);
  for (const [kind, id] of Object.entries({
    actions: 'stream_5000_preview_power', conditions: 'stream_5000_preview_at_least', triggers: 'stream_5000_power_previewed',
  })) {
    const card = app.flow[kind].find(c => c.id === id);
    assert.equal(card.args[0].filter, 'driver_id=stream_5000_system');
    assert.match(card.title.en, /preview/i);
    if (kind !== 'triggers') {
      assert.deepEqual(card.args[1].values.map(v => v.id), ['charge', 'discharge', 'solar']);
      assert.deepEqual(card.args.slice(2).map(a => [a.name, a.type, a.min, a.max, a.step]),
        [['watts', 'number', 1, 500, 1], ...(kind === 'actions'
          ? [['minutes', 'number', 1, 30, 1], ['stopAt', 'number', 0, 100, 1]] : [])]);
    }
  }
  const simulations = {
    simulate_plan: ['actions', 'scenario', ['clear','scheduled','lost','reserve','limited','other','target','expired','conflict','offline','noSurplus']],
    simulate_return: ['actions', 'scenario', ['confirmed','lost','cancelled','stopped']],
    simulation_event: ['triggers', 'event', ['ready','interrupted','restored','unknown','target','expired','conflict','cancelled','stopped']],
    simulation_check: ['conditions', 'check', ['ready','native','capacity','reserve','healthy','exclusive','surplus','chargeOK','dischargeOK']],
  };
  for (const [suffix, [kind, name, choices]] of Object.entries(simulations)) {
    const id = 'stream_5000_' + suffix;
    additions[kind].push(id);
    const card = app.flow[kind].find(c => c.id === id);
    assert.match(card.title.en, /simulat/i);
    if (kind === 'triggers') assert.deepEqual(card.tokens.map(t=>[t.name,t.type]), [['example','string']]);
    else assert.equal(card.tokens, undefined);
    assert.match(card.hint.en, /No battery command/);
    const baseArgs = app.flow.actions.find(c => c.id === 'stream_5000_preview_power').args;
    assert.deepEqual(contract(card.args), [
      ...contract(baseArgs.slice(0, suffix==='simulate_plan' ? 4 : 1)),
      {type:'dropdown', name, values:choices.map(id=>({id}))},
    ], id);
  }
  for (const [kind, oldCards] of Object.entries(legacy.flow)) {
    assert.deepEqual(app.flow[kind].map(card => card.id).sort(), [...oldCards.map(card => card.id), ...additions[kind]].sort(), 'unexpected Flow identities');
    for (const old of oldCards) {
      const expected = structuredClone(old.args || []);
      if (old.id === 'smartmeter_grid_power_above') expected[0].filter = 'driver_id=smartmeter|smartmeter_dual_ct_energy';
      assert.deepEqual(contract(app.flow[kind].find(card => card.id === old.id).args || []), contract(expected), `legacy arguments: ${old.id}`);
    }
  }
  const originalMode = app.flow.actions.find(card => card.id === 'set_operating_mode');
  const currentMode = app.flow.actions.find(card => card.id === 'set_stream_operating_mode');
  assert.equal(originalMode.deprecated, true, 'Keep the four-mode action for saved Flows only');
  assert.equal(currentMode.deprecated, undefined);
  assert.equal(currentMode.advanced, undefined);
  assert.equal(currentMode.tokens, undefined);
  assert.deepEqual(contract(currentMode.args), [
    { type: 'device', name: 'device', filter: 'driver_id=stream' },
    { type: 'dropdown', name: 'mode', values: [{ id: 'self_powered' }, { id: 'ai' }] },
  ], 'New original STREAM actions must offer only writable modes');
  assert.deepEqual(contract(app.flow.actions.find(card => card.id === 'stream_5000_request_backup_reserve').args), [
    { type: 'device', name: 'device', filter: 'driver_id=stream_5000_unit|stream_ac5000|stream_5000_system' },
    { type: 'number', name: 'percent', min: 0, max: 100, step: 1 },
  ], 'Only the explicitly opted-in, request-only reserve action is admitted');
  for (const id of ['stream_5000_unit', 'stream_ac5000', 'stream_5000_system']) {
    assert.equal(app.drivers.find(driver => driver.id === id).settings.find(setting => setting.id === 'reserve_request_enabled').value, false);
  }
  assert.deepEqual(contract(app.flow.conditions.find(card => card.id === 'stream_5000_reading_current').args), [
    { type: 'device', name: 'device', filter: 'driver_id=stream_5000_system|stream_5000_unit|stream_ac5000' },
    { type: 'dropdown', name: 'field', values: [{ id: 'soc' }, { id: 'state' }, { id: 'power' }] },
    { type: 'dropdown', name: 'role', values: [{ id: 'unit' }, { id: 'system' }] },
  ], 'Only the reviewed, read-only device-scoped monitoring guard is admitted');
  const aggregate = { type: 'device', name: 'device', filter: 'driver_id=stream_5000_system' };
  assert.deepEqual(contract(app.flow.conditions.find(card => card.id === 'stream_5000_feed_in_limit_enabled').args), [aggregate]);
  assert.deepEqual(contract(app.flow.conditions.find(card => card.id === 'stream_5000_reserve_at_least').args), [
    aggregate, { type: 'number', name: 'percent', min: 0, max: 100, step: 1 },
  ]);
  const summaryTags = ['local_watts', 'cloud_watts', 'difference_watts', 'receipt_gap_ms'];
  for (const [kind, id] of [['triggers','stream_5000_power_disagreement'], ['actions','stream_5000_compare_power']]) {
    const card = app.flow[kind].find(c => c.id === id);
    assert.deepEqual(contract(card.args), [aggregate], id);
    assert.deepEqual(card.tokens.map(t => [t.name,t.type]), summaryTags.map(n => [n,'number']), id);
    assert.equal(card.advanced, kind === 'actions' ? true : undefined, id);
  }
  const difference = app.flow.conditions.find(c => c.id === 'stream_5000_power_difference');
  assert.deepEqual(contract(difference.args), [aggregate, {type:'number', name:'watts', min:0, max:100000, step:1}]);
  const dropdown = (name, ...ids) => ({ name, type: 'dropdown', values: ids.map(id => ({ id })) });
  const crossing = dropdown('direction', 'above', 'below');
  const level = { name: 'level', type: 'number', min: 0, max: 100, step: 1 };
  const activity = ['charging', 'discharging'];
  const scoped = {
    stream_5000_soc_crossed: [aggregate, crossing, { ...level, min: 1, max: 99 }],
    stream_5000_activity_changed: [aggregate, dropdown('change', 'starts', 'stops'), dropdown('activity', ...activity)],
    stream_5000_freshness_changed: [aggregate, dropdown('field', 'power', 'soc', 'state'), dropdown('change', 'stale', 'recovered')],
    stream_5000_local_changed: [aggregate, dropdown('change', 'lost', 'recovered')],
    stream_solar_tracking_lost: [{ ...aggregate, filter: 'driver_id=stream_solar' }],
    stream_5000_system_soc: [aggregate, crossing, level],
    stream_5000_system_activity: [aggregate, dropdown('activity', ...activity, 'idle')],
    stream_5000_system_source: [aggregate, dropdown('source', 'local', 'app'), dropdown('field', 'power', 'soc')],
  };
  for (const [id, args] of Object.entries(scoped)) {
    const kind = systemConditions.includes(id) ? 'conditions' : 'triggers';
    assert.deepEqual(contract(app.flow[kind].find(card => card.id === id).args), args, id);
  }
  for (const id of unitTriggers) {
    const unit = app.flow.triggers.find(card => card.id === id);
    const system = app.flow.triggers.find(card => card.id === id.slice('stream_unit_'.length));
    const args = contract(system.args);
    args[0] = { type: 'device', name: 'device', filter: 'driver_id=stream_unit' };
    assert.deepEqual(contract(unit.args), args);
    assert.deepEqual(contract(unit.tokens), contract(system.tokens));
  }
  const sustained = app.flow.triggers.find(card => card.id === 'smartmeter_grid_power_sustained');
  assert.deepEqual(contract(sustained.args), [
    { type: 'device', name: 'device', filter: 'driver_id=smartmeter_dual_ct_energy' },
    { type: 'dropdown', name: 'direction', values: [{ id: 'import' }, { id: 'export' }] },
    { type: 'number', name: 'watts', min: 0, max: 100000 },
    { type: 'number', name: 'seconds', min: 1, max: 1800 },
    { type: 'number', name: 'hysteresis', min: 0, max: 100000 },
    { type: 'number', name: 'cooldown', min: 0, max: 86400 },
  ], 'Sustained notifications remain bounded and qualified CT1-only, not battery control');
  assert.deepEqual(contract(sustained.tokens), [
    { name: 'direction', type: 'string' }, { name: 'power', type: 'number' },
    { name: 'grid_power', type: 'number' },
  ]);
  const below = app.flow.triggers.find(card => card.id === 'smartmeter_dual_ct_power_below_sustained');
  const [meter, direction, watts, ...timing] = contract(sustained.args);
  assert.deepEqual(contract(below.args), [meter,
    { type: 'dropdown', name: 'channel', values: [{ id: 'ct1' }, { id: 'ct2' }] },
    direction, { ...watts, min: 1 }, ...timing]);
  assert.deepEqual(contract(below.tokens), [{ name: 'channel', type: 'string' }, ...contract(sustained.tokens)]);
  const ct2Direction = app.drivers.find(driver => driver.id === 'smartmeter_dual_ct_energy').settings.find(setting => setting.id === 'ct2_flow_import_sign');
  assert.equal(ct2Direction.value, 'off');
  assert.deepEqual(ct2Direction.values.map(value => value.id), ['off', 'positive', 'negative']);
  const preview = app.drivers.find(driver => driver.id === 'smartmeter_dual_ct_preview');
  assert.equal(preview.class, 'other'); assert.equal(preview.energy, undefined);
  for (const id of preview.capabilities) {
    assert(id.startsWith('dual_ct_preview_')); const definition = definitions[id.split('.')[0]];
    assert.equal(definition.getable, true); assert.equal(definition.setable, false); assert.equal(definition.insights, false);
    assert.equal(preview.capabilitiesOptions[id].preventTag, true); assert.equal(preview.capabilitiesOptions[id].preventInsights, true);
  }
  assert.equal(preview.settings.find(setting => setting.id === 'preview_enabled').value, false);
  const grid = app.drivers.find(driver => driver.id === 'smartmeter_dual_ct_energy');
  assert.equal(grid.class, 'sensor');
  assert.equal(grid.deprecated, undefined, 'normal candidate pairing must remain separate from the legacy monitor');
  const detailCapabilities = [...['a', 'b'].flatMap(bank => [1, 2, 3].flatMap(phase =>
    ['power', 'voltage', 'current'].map(quantity => `dual_ct_preview_${quantity}.${bank}_p${phase}`))), 'dual_ct_preview_net.b'];
  // Exact allowed addition, never widen the Energy contract or remove existing capability identities.
  assert.deepEqual(grid.capabilities, ['measure_power', 'meter_power.imported', 'meter_power.exported', ...detailCapabilities]);
  for (const id of detailCapabilities) {
    assert.equal(grid.capabilitiesOptions[id].preventInsights, true);
    assert.equal(grid.capabilitiesOptions[id].preventTag, true);
  }
  assert.deepEqual(grid.energy, { cumulative: true, cumulativeImportedCapability: 'meter_power.imported', cumulativeExportedCapability: 'meter_power.exported' });
  assert.equal(grid.pair[0].id, 'energy_setup');

  assert.equal(app.drivers.find(driver => driver.id === 'stream_5000_unit').pair[0].id, 'connection_info');
  assert.equal(app.drivers.find(driver => driver.id === 'stream_5000_system').pair[0].id, 'energy_access');
  const readingStatus = 'stream_5000_reading_status';
  assert.equal(definitions[readingStatus].type, 'enum');
  assert.equal(definitions[readingStatus].getable, true);
  assert.equal(definitions[readingStatus].setable, false);
  assert.equal(definitions[readingStatus].insights, false);
  for (const id of ['stream_5000_unit', 'stream_ac5000']) {
    const unit = app.drivers.find(driver => driver.id === id);
    assert(unit.capabilities.includes(readingStatus));
    assert.equal(unit.capabilitiesOptions[readingStatus].preventTag, true);
    assert.equal(unit.capabilitiesOptions[readingStatus].preventInsights, true);
  }
  assert(!app.drivers.find(driver => driver.id === 'stream_5000_system').capabilities.includes(readingStatus));
  assert.match(pairingAccess, /settings\?\.get\(STREAM_5000_AGGREGATE_PAIRING_SETTING\) === true/);
  assert.doesNotMatch(pairingAccess, /\.get\(['"]stream5000BetaEnabled['"]\)/);
  assert.match(gridGate, /^export const DUAL_CT_ENERGY_RUNTIME_ENABLED = true;/m);
  assert.equal(gridProfiles.schemaVersion, 1);
  assert.equal(gridProfiles.qualification, 'controlled_candidate');
  assert.deepEqual(Object.keys(gridProfiles).sort(), ['profiles', 'qualification', 'reference', 'schemaVersion']);
  assert.equal(gridProfiles.reference, 'docs/CT1_ENERGY_CANDIDATE_VALIDATION.md');
  assert.deepEqual(gridProfiles.profiles, [{ id: 'dual_ct_421_10041_ct1_receipt_v1', productType: 421, firmware: '1.0.0.41',
    compatibleFirmware: ['1.0.0.52'],
    channel: 'ct1', bank: 'A', unit: 'W', importSign: 'positive', timing: 'verified_live_receipt_estimate',
    encoding: 'omitted_zero_candidate', liveFreshnessValidated: true, singlePhaseOnly: true, freshnessMs: 5000 }]);
  assert.match(timeObserver, /^export const STREAM_5000_TIME_OBSERVER_RUNTIME_ENABLED = false;/m);
  assert.match(timeObserverRuntime, /new Stream5000TimeObserver\(sn\)/);
  assert.doesNotMatch(timeObserverRuntime, /timeObserver\??\.start\s*\(/, 'timer research must not autostart');
  assert.match(gridGate, /registry\.profiles\.find/);
  assert.match(gridGate, /dualCtGridContractValid\(contract, identity\)/);
  assert.doesNotMatch(runtime, /(?:from\s*|require\s*\()['"][^'"]*(?:dualCtEnergyAdoptionWorkflow|dualCtGridEnergyDeviceAdapter|dualCtGridEnergySession|dualCtGridEnergySource|dualCtEnergyAdoption)/);
  for (const route of Object.values(app.api)) assert.notEqual(route.public, true, 'unexpected public app route');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assertReleaseBoundaries(loadReleaseInputs(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')));
  console.log('Release boundaries passed: identities preserved; pinned CT1 candidate admission, separate explicit adoption, no public API. Existing reserve bridge is preserved.');
  console.log('Native/hardware acceptance, exact CI and publication remain separate gates.');
}
