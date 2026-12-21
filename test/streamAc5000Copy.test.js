'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const compose = require('../drivers/stream_ac5000/driver.compose.json');
const familyCompose = require('../drivers/stream_5000_unit/driver.compose.json');
const systemCompose = require('../drivers/stream_5000_system/driver.compose.json');
const generatedApp = require('../app.json');

test('the public STREAM AC 5000 driver name has no experimental qualifier', () => {
  assert.deepStrictEqual(compose.name, {
    en: 'STREAM AC 5000',
    de: 'STREAM AC 5000',
    nl: 'STREAM AC 5000',
  });

  const connectionGroup = compose.settings.find((setting) => setting.type === 'group'
    && setting.children?.some((child) => child.id === 'experimental_notice'));
  assert.deepStrictEqual(connectionGroup.label, {
    en: 'EcoFlow app connection',
    de: 'EcoFlow-App-Verbindung',
    nl: 'EcoFlow-appverbinding',
  });
  assert.match(connectionGroup.children.find((child) => child.id === 'experimental_notice').value, /^Monitoring only/);
  assert.strictEqual(compose.deprecated, true);
});

test('the replacement driver represents the STREAM 5000 unit family', () => {
  assert.deepStrictEqual(familyCompose.name, {
    en: 'STREAM 5000 Unit Monitor',
    de: 'STREAM 5000 Gerätemonitor',
    nl: 'STREAM 5000 Apparaatmonitor',
  });
  assert.strictEqual(familyCompose.deprecated, undefined);
  assert.strictEqual(familyCompose.class, 'battery');
  assert.deepStrictEqual(familyCompose.energy, { batteries: ['INTERNAL'] });
  assert.ok(familyCompose.capabilities.includes('stream_unit_power_battery_flow'));
  assert.ok(!familyCompose.capabilities.includes('measure_power'));
  assert.ok(!familyCompose.capabilities.includes('meter_power.charged'));
  assert.ok(!familyCompose.capabilities.includes('meter_power.discharged'));

  const familyDriver = generatedApp.drivers.find((candidate) => candidate.id === 'stream_5000_unit');
  assert.ok(familyDriver, 'generated app.json has no stream_5000_unit driver');
  assert.deepStrictEqual(familyDriver.name, familyCompose.name);
  assert.strictEqual(familyDriver.deprecated, undefined);
});

test('the STREAM 5000 installation aggregate is the sole Homey Energy battery', () => {
  const expectedEnergy = {
    homeBattery: true,
    meterPowerImportedCapability: 'meter_power.charged',
    meterPowerExportedCapability: 'meter_power.discharged',
  };
  assert.deepStrictEqual(systemCompose.name, {
    en: 'STREAM 5000 Home Battery',
    de: 'STREAM 5000 Hausbatterie',
    nl: 'STREAM 5000 Thuisbatterij',
  });
  assert.deepStrictEqual(systemCompose.energy, expectedEnergy);
  assert.ok(systemCompose.capabilities.includes('measure_power'));
  assert.ok(systemCompose.capabilities.includes('meter_power.charged'));
  assert.ok(systemCompose.capabilities.includes('meter_power.discharged'));

  const systemDriver = generatedApp.drivers.find((candidate) => candidate.id === 'stream_5000_system');
  assert.ok(systemDriver, 'generated app.json has no stream_5000_system driver');
  assert.deepStrictEqual(systemDriver.energy, expectedEnergy);
});

test('the STREAM 5000 family driver uses the AC 5000 product artwork as its icon', () => {
  const familyIcon = fs.readFileSync(
    path.join(root, 'drivers', 'stream_5000_unit', 'assets', 'icon.svg'),
    'utf8',
  );
  const ac5000Icon = fs.readFileSync(
    path.join(root, 'drivers', 'stream_ac5000', 'assets', 'icon.svg'),
    'utf8',
  );
  const systemIcon = fs.readFileSync(
    path.join(root, 'drivers', 'stream_5000_system', 'assets', 'icon.svg'),
    'utf8',
  );

  assert.strictEqual(familyIcon, ac5000Icon);
  assert.strictEqual(systemIcon, ac5000Icon);
  assert.match(familyIcon, /viewBox=\"0 0 1000 1000\"/);
  assert.match(familyIcon, /<path fill=\"#15171A\"/);
  assert.ok(!/<image\b|<script\b|<foreignObject\b/.test(familyIcon), 'driver icon must be self-contained vector geometry');
});

test('both 5000 roles share store artwork, with clean names and unchanged pairing safeguards', () => {
  for (const driver of [familyCompose, systemCompose]) {
    assert.ok(!/beta|bèta/i.test(JSON.stringify(driver.name)));
    assert.deepStrictEqual(driver.images, compose.images);
    assert.strictEqual(driver.pair[0].id, driver === familyCompose ? 'connection_info' : 'energy_access');
    for (const [size, pixels] of [['small', 75], ['large', 500], ['xlarge', 1000]]) {
      const png = fs.readFileSync(path.join(root, driver.images[size]));
      assert.strictEqual(png.readUInt32BE(16), pixels);
      assert.strictEqual(png.readUInt32BE(20), pixels);
      assert.strictEqual(png[25], 2, 'store photos should use opaque RGB on a white backdrop');
    }
  }
});

test('the generated app manifest has clean public copy and monitoring-only disclosure', () => {
  const driver = generatedApp.drivers.find((candidate) => candidate.id === 'stream_ac5000');
  assert.ok(driver, 'generated app.json has no stream_ac5000 driver');
  assert.deepStrictEqual(driver.name, {
    en: 'STREAM AC 5000',
    de: 'STREAM AC 5000',
    nl: 'STREAM AC 5000',
  });
  assert.strictEqual(driver.deprecated, true);

  const connectionGroup = driver.settings.find((setting) => setting.type === 'group'
    && setting.children?.some((child) => child.id === 'experimental_notice'));
  const publicCopy = JSON.stringify({
    name: driver.name,
    label: connectionGroup.label,
    children: connectionGroup.children.map((child) => ({
      label: child.label, value: child.value, hint: child.hint,
    })),
  });
  assert.ok(!/experimental|experimentell|experimenteel/i.test(publicCopy));
  assert.match(publicCopy, /Monitoring only/);
  assert.doesNotMatch(publicCopy, /no supported public API/);
  for (const id of ['stream_5000_system', 'stream_5000_unit', 'stream_ac5000']) {
    const settings = require('../app.json').drivers.find(d => d.id === id).settings.flatMap(x => x.children || [x]);
    const hint = settings.find(x => x.id === 'experimental_notice').hint;
    for (const locale of ['en','nl','de']) {
      assert.match(hint[locale], /Modbus/);
      assert.match(hint[locale], /API/);
    }
    assert.doesNotMatch(hint.en,/not available through|no supported public API/);
  }
});

test('physical STREAM 5000 devices expose telemetry but no Homey Energy capabilities', () => {
  assert.strictEqual(compose.class, 'battery');
  assert.deepStrictEqual(compose.energy, { batteries: ['INTERNAL'] });
  assert.ok(compose.capabilities.includes('measure_battery'));
  assert.ok(compose.capabilities.includes('stream_unit_power_battery_flow'));
  assert.ok(!compose.capabilities.includes('measure_power'));
  assert.ok(!compose.capabilities.includes('meter_power.charged'));
  assert.ok(!compose.capabilities.includes('meter_power.discharged'));

  const driver = generatedApp.drivers.find((candidate) => candidate.id === 'stream_ac5000');
  assert.deepStrictEqual(driver.energy, { batteries: ['INTERNAL'] });
  assert.deepStrictEqual(familyCompose.energy, { batteries: ['INTERNAL'] });
});

test('STREAM AC 5000 offers an automatically-resetting diagnostic capture setting', () => {
  const setting = compose.settings
    .flatMap((group) => group.children || [])
    .find((candidate) => candidate.id === 'diagnostic_capture_next');
  assert.ok(setting);
  assert.strictEqual(setting.type, 'checkbox');
  assert.strictEqual(setting.value, false);
  assert.match(setting.hint.en, /switches off automatically/);
});

test('pairing clearly explains the monitoring-only app connection', () => {
  const html = fs.readFileSync(
    path.join(root, 'drivers', 'stream_ac5000', 'pair', 'app_credentials.html'),
    'utf8',
  );
  assert.ok(!/experimental|experimentell|experimenteel/i.test(html));
  assert.doesNotMatch(html, /no supported public API/i);
  assert.match(html, /pairing sends no battery command/i);
  assert.match(html, /separate permission and developer api keys/i);
  assert.match(html, /View only/);

  const familyHtml = fs.readFileSync(
    path.join(root, 'drivers', 'stream_5000_unit', 'pair', 'app_credentials.html'),
    'utf8',
  );
  assert.match(familyHtml, /STREAM 5000 Unit Monitor/);
  assert.match(familyHtml, /EcoFlow app/);
  assert.doesNotMatch(familyHtml, /not available through EcoFlow.s/);

  const systemHtml = fs.readFileSync(
    path.join(root, 'drivers', 'stream_5000_system', 'pair', 'app_credentials.html'),
    'utf8',
  );
  assert.match(systemHtml, /STREAM 5000 Home Battery/);
  assert.match(systemHtml, /EcoFlow app/);

  for (const driverId of ['stream_5000_unit', 'stream_5000_system']) {
    const driverCompose = require(`../drivers/${driverId}/driver.compose.json`);
    const expectedView = driverId === 'stream_5000_unit' ? 'connection_info' : 'energy_access';
    assert.strictEqual(driverCompose.pair[0].id, expectedView);
    const pairHtml = fs.readFileSync(
      path.join(root, 'drivers', driverId, 'pair', `${expectedView}.html`),
      'utf8',
    );
    assert.doesNotMatch(pairHtml, /check_stream_5000_beta_access|STREAM 5000 Beta/);
    assert.match(pairHtml, /Manage battery settings in EcoFlow/i);
    if (driverId === 'stream_5000_system') assert.match(pairHtml, /check_stream_5000_aggregate_access/);
    else assert.doesNotMatch(pairHtml, /Homey\.emit/);
  }
});

test('wrong-device and monitoring-only copy is localized without driver terminology', () => {
  for (const locale of ['en', 'de', 'nl']) {
    const messages = require(`../locales/${locale}.json`);
    assert.match(messages.errors.es22_wrong_driver, /STREAM[- ]5000/);
    assert.ok(!/driver|Treiber|stuurprogramma/i.test(messages.errors.es22_wrong_driver));
    assert.ok(messages.errors.developer_api_unsupported_device);
    assert.ok(messages.device.stream_ac5000.monitoring_only);
    assert.ok(messages.device.stream_5000_unit.monitoring_only);
    assert.ok(messages.device.stream_5000_system.monitoring_only.includes('Homey'), 'aggregate status explains its Homey Energy role');
    assert.ok(!messages.device.stream_5000_unit.monitoring_only.includes('Homey'), 'unit status must not advertise an Energy contribution');
  }
});

test('aggregate and physical drivers use the shared STREAM 5000 lifecycle with distinct roles', () => {
  const source = fs.readFileSync(
    path.join(root, 'lib', 'Stream5000UnitDevice.ts'),
    'utf8',
  );
  assert.match(source, /device\.stream_5000_unit\.monitoring_only/);
  assert.match(source, /experimental_notice:\s*localizedStatus/);
  assert.match(source, /class Stream5000PhysicalUnitDevice/);
  assert.match(source, /if \(this\.isEnergyAggregate\(\)\)/);
  assert.match(source, /\['measure_power', \.\.\.ENERGY_CAPABILITIES\]/);
  for (const driverId of ['stream_ac5000', 'stream_5000_unit']) {
    const wrapper = fs.readFileSync(path.join(root, 'drivers', driverId, 'device.ts'), 'utf8');
    assert.match(wrapper, /Stream5000PhysicalUnitDevice/);
  }
  const aggregateWrapper = fs.readFileSync(
    path.join(root, 'drivers', 'stream_5000_system', 'device.ts'),
    'utf8',
  );
  assert.match(aggregateWrapper, /Stream5000UnitDevice/);
});

test('shared server pairing derives role from the driver and gates only the aggregate', () => {
  const source = fs.readFileSync(path.join(root, 'lib', 'stream5000Pairing.ts'), 'utf8');
  assert.match(source, /stream5000PairingRole\(driver\.id\)/);
  assert.match(source, /check_stream_5000_aggregate_access/);
  assert.match(source, /requireStream5000PairingAccess\(role, driver\?\.homey\)/);
  assert.ok(source.indexOf('requireAccess();')
    < source.indexOf('const client = appAuth.getClient()'));
});

test('both monitoring roles remain available on Homey Pro with distinct pairing steps', () => {
  for (const driverId of ['stream_5000_system', 'stream_5000_unit']) {
    const driver = generatedApp.drivers.find((candidate) => candidate.id === driverId);
    assert.ok(driver, `missing generated beta choice ${driverId}`);
    assert.deepStrictEqual(driver.platforms, ['local']);
    assert.notStrictEqual(driver.deprecated, true);
    assert.strictEqual(driver.pair[0].id, driverId === 'stream_5000_unit' ? 'connection_info' : 'energy_access');
  }
});

test('settings explain separate Energy consent without promising picker repair or a new store build', () => {
  const copy = require('../locales/en.json').settings.setup;
  assert.match(copy.aggregatePairingHelp, /permits adding a new installation-level Home Battery only/);
  assert.match(copy.pairingSupportHelp, /does not install or update the app or add device types/);
  assert.match(copy.stream5000PairingHelp, /STREAM 5000 Home Battery/);
  assert.match(copy.energyBatteryHelp, /without contributing a second battery/);
  assert.match(copy.pairingSupportHelp, /Do not delete existing devices/);
  assert.match(copy.pairingSupportHelp, /Homey mobile-app version/);
});
