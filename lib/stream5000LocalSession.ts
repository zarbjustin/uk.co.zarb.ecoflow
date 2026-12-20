import type Homey from 'homey';
import { appAuthCredentialsRevision } from './appAuthPairing';
import { getApp } from './appApi';
import { withLocalBattery } from './stream5000LocalRepair';
import { selectedSolar } from './stream5000Comparison';
import { readLocalMonitor } from './stream5000LocalComparison';
import {
  freshMain, LocalMonitor, LocalPin, localPin, monitoringView,
} from './stream5000LocalMonitor';
import { STREAM_5000_UNIT_DRIVER_IDS } from './stream5000Models';
import type { Report } from './stream5000Monitoring';

const storeKey = 'localMonitorBindingV1';
export const settingKey = 'local_monitoring_enabled';
type Battery = { getData(): { sn: string } };
type Owner = Pick<Homey.Device, 'homey' | 'getSetting' | 'getStoreValue' | 'setStoreValue'> & Battery
  & { getComparisonReadings(): Report };

function cloud(device: Owner) {
  try {
    return getApp(device.homey)?.latestStream5000Report?.(device.getData().sn);
  } catch {
    return undefined;
  }
}

// Use only the existing, single, scope-verified Solar tile. Never infer membership from a name.
function generation(device: Owner) {
  const now = Date.now();
  const sample = selectedSolar(device.homey, device.getData().sn, now);
  if (!sample || now < sample.receivedAt || now - sample.receivedAt >= 30000
    || !Number.isSafeInteger(sample.receivedAt)) return undefined;
  return sample;
}

function units(device: Owner) {
  const devices: Battery[] = [device];
  for (const id of STREAM_5000_UNIT_DRIVER_IDS) {
    try {
      devices.push(...device.homey.drivers.getDriver(id).getDevices() as Battery[]);
    } catch { /* No matching unit monitor available. */ }
  }
  return devices;
}

function mainUnit(device: Owner, serial: string) {
  if (device.getData().sn === serial) return device;
  const matches = units(device).filter((d) => d.getData().sn === serial);
  if (matches.length !== 1) throw Error('scope');
  return matches[0];
}

// An aggregate paired to a member may follow only a separately paired, confirmed
// main. Check the member on both sides of the main reading, never add its echo.
export async function readLinked(homey: Owner['homey'], device: Battery, main: Battery, signal: AbortSignal) {
  if (signal.aborted) throw Error('unavailable');
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const timeout = homey.setTimeout(cancel, 8000);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const inspect = (unit: Battery, member: boolean) => withLocalBattery(homey, unit, '',
      (address, sn, port) => readLocalMonitor(address, sn, abort.signal, undefined, port, member));
    if (main === device) return await inspect(device, false);
    const first = await inspect(device, true);
    const result = await inspect(main, false);
    if (first.groupKey !== result.groupKey || (await inspect(device, true)).groupKey !== first.groupKey) throw Error('scope');
    return result;
  } finally {
    signal.removeEventListener('abort', cancel);
    homey.clearTimeout(timeout);
  }
}

/** Scoped to one paired aggregate. All network operations run outside the widget and Repair reads. */
export class LocalSession {
  private monitor?: LocalMonitor;
  private timer?: NodeJS.Timeout;
  private verifying?: AbortController;

  private readonly device: Owner;

  constructor(device: Owner) {
    this.device = device;
  }

  stop() {
    this.verifying?.abort();
    this.monitor?.stop();
    this.monitor = undefined;
    if (this.timer) this.device.homey.clearInterval(this.timer);
    this.timer = undefined;
  }

  private scope(serial: string, key: string) {
    const { device } = this;
    const resolved = freshMain(cloud(device), Date.now());
    const solar = generation(device);
    if ((resolved && resolved !== serial) || (solar && solar.main !== serial)) return null;
    return localPin(device.getData().sn, serial, appAuthCredentialsRevision(device.homey), key);
  }

  // Only a deliberate settings save can create or replace a persisted scope.
  async enable() {
    const { device } = this;
    this.stop();
    const request = new AbortController();
    this.verifying = request;
    try {
      const serial = freshMain(cloud(device), Date.now()) ?? generation(device)?.main ?? device.getData().sn;
      const target = this.scope(serial, '')?.target;
      if (!target) throw Error('scope');
      const main = mainUnit(device, serial);
      const sample = await readLinked(device.homey, device, main, request.signal);
      if (mainUnit(device, serial) !== main) throw Error('scope');
      const pin = this.scope(serial, sample.groupKey);
      if (request.signal.aborted || !pin || pin.target !== target) throw Error('scope');
      await device.setStoreValue(storeKey, pin);
      if (request.signal.aborted) throw Error('scope');
      this.start(pin, serial);
    } finally {
      if (this.verifying === request) this.verifying = undefined;
    }
  }

  resume() {
    const { device } = this;
    if (device.getSetting(settingKey) !== true) return;
    const pin: LocalPin | null = device.getStoreValue(storeKey);
    if (!pin || !/^[0-9a-f]{64}$/.test(pin.scope)) return;
    const serial = units(device).map((d) => d.getData().sn)
      .find((sn) => this.scope(sn, '')?.target === pin.target);
    if (serial) this.start(pin, serial);
  }

  private start(pin: LocalPin, main: string) {
    const { device } = this;
    const monitor = new LocalMonitor(pin,
      async (signal) => {
        const target = mainUnit(device, main);
        const result = await readLinked(device.homey, device, target, signal);
        if (mainUnit(device, main) !== target) throw Error('scope');
        return result;
      },
      (key) => this.scope(main, key));
    this.monitor = monitor;
    const tick = () => {
      if (device.getSetting(settingKey) === true) monitor.tick().catch(() => monitor.stop());
      else this.stop();
    };
    // Homey commits the new setting after onSettings resolves.
    this.timer = device.homey.setInterval(tick, 10000);
    if (device.getSetting(settingKey) === true) tick();
  }

  snapshot() {
    if (this.device.getSetting(settingKey) !== true) return null;
    if (!this.monitor) return monitoringView({}, {}, undefined, 'scope', Date.now());
    let app: Report = {};
    try {
      app = this.device.getComparisonReadings();
    } catch { /* Keep valid local fields. */ }
    const solar = generation(this.device);
    const pv = solar && { systemPvW: { value: solar.watts, receivedAt: solar.receivedAt } };
    return this.monitor.view(app, cloud(this.device)?.fields, pv);
  }
}
