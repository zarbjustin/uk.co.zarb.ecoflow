import type Homey from 'homey';
import { appAuthCredentialsRevision } from './appAuthPairing';
import { getApp } from './appApi';
import { withLocalBattery } from './stream5000LocalRepair';
import { selectedSolar } from './stream5000Comparison';
import { readLocalCounters, readLocalMonitor } from './stream5000LocalComparison';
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
async function readGroup<T extends { groupKey: string }>(homey: Owner['homey'], device: Battery, main: Battery,
  signal: AbortSignal, read: (address: unknown, sn: string, signal: AbortSignal, port?: number) => Promise<T>) {
  if (signal.aborted) throw Error('unavailable');
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const timeout = homey.setTimeout(cancel, 8000);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const inspectMember = () => withLocalBattery(homey, device, '',
      (address, sn, port) => readLocalMonitor(address, sn, abort.signal, undefined, port, true));
    const first = main === device ? null : await inspectMember();
    const result = await withLocalBattery(homey, main, '',
      (address, sn, port) => read(address, sn, abort.signal, port));
    if (first && (first.groupKey !== result.groupKey || (await inspectMember()).groupKey !== first.groupKey)) {
      throw Error('scope');
    }
    if (abort.signal.aborted) throw Error('unavailable');
    return result;
  } finally {
    signal.removeEventListener('abort', cancel);
    homey.clearTimeout(timeout);
  }
}

export function readLinked(homey: Owner['homey'], device: Battery, main: Battery, signal: AbortSignal) {
  return readGroup(homey, device, main, signal,
    (address, sn, active, port) => readLocalMonitor(address, sn, active, undefined, port, false));
}

/** Scoped to one paired aggregate. Widget and live panel reads use the cache. */
export class LocalSession {
  private monitor?: LocalMonitor;
  private timer?: NodeJS.Timeout;
  private verifying?: AbortController;
  private comparing?: AbortController;
  private liveMain?: string;

  private readonly device: Owner;

  constructor(device: Owner) {
    this.device = device;
  }

  stop() {
    this.comparing?.abort();
    this.liveMain = undefined;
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
    this.liveMain = main;
    this.monitor = monitor;
    const tick = () => {
      if (this.comparing) return; // Do not create a busy failure against our own explicit read.
      if (device.getSetting(settingKey) === true) monitor.tick().catch(() => monitor.stop());
      else this.stop();
    };
    // Homey commits the new setting after onSettings resolves.
    this.timer = device.homey.setInterval(tick, 10000);
    if (device.getSetting(settingKey) === true) tick();
  }

  /** No opt-in, binding or setting is created by a one-off read. */
  async counterSample(signal: AbortSignal) {
    if (this.comparing || this.verifying) throw Error('busy');
    if (signal.aborted) throw Error('unavailable');
    const request = new AbortController();
    const cancel = () => request.abort();
    this.comparing = request;
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const { device } = this;
      const serial = this.liveMain ?? freshMain(cloud(device), Date.now()) ?? generation(device)?.main ?? device.getData().sn;
      const main = mainUnit(device, serial);
      const target = this.scope(serial, '')?.target;
      const enabled = device.getSetting(settingKey) === true;
      const saved: LocalPin | null = enabled ? device.getStoreValue(storeKey) : null;
      if (!target || (enabled && (!this.liveMain || saved?.target !== target))) throw Error('scope');
      const result = await readGroup(device.homey, device, main, request.signal,
        (address, sn, active, port) => readLocalCounters(address, sn, active, undefined, port));
      const pin = this.scope(serial, result.groupKey);
      if (request.signal.aborted || !pin || pin.target !== target || mainUnit(device, serial) !== main
        || enabled !== (device.getSetting(settingKey) === true) || (enabled && saved?.scope !== pin.scope)) throw Error('scope');
      return { scope: pin.scope, firmware: result.version, counters: result.counters };
    } finally {
      signal.removeEventListener('abort', cancel);
      if (this.comparing === request) this.comparing = undefined;
    }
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
