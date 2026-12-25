import type Homey from 'homey';
import { appAuthCredentialsRevision } from './appAuthPairing';
import { getApp } from './appApi';
import { withLocalBattery } from './stream5000LocalRepair';
import { linkedComparison, selectedSolar } from './stream5000Comparison';
import {
  GroupCheck, LocalPollPlan, readControlState, readLocalCounters, readLocalLimits, readLocalMonitor, readPowerSnapshot,
} from './stream5000LocalComparison';
import {
  freshMain, LocalMonitor, LocalPin, localPin, monitoringView,
} from './stream5000LocalMonitor';
import { STREAM_5000_UNIT_DRIVER_IDS } from './stream5000Models';
import type { Totals } from './stream5000Continuity';
import type { Report } from './stream5000Monitoring';

const storeKey = 'localMonitorBindingV1';
export const settingKey = 'local_monitoring_enabled';
type Battery = { getData(): { sn: string } };
type Owner = Pick<Homey.Device, 'homey' | 'getSetting' | 'getStoreValue' | 'setStoreValue'> & Battery
  & { getComparisonReadings(): Report; localComparisonTotals?(): Totals | undefined };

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

function mainUnit(device: Owner, serial: string, polling = false) {
  if (device.getData().sn === serial) return device;
  const matches = units(device).filter((d) => d.getData().sn === serial);
  // A temporarily absent driver can return. An ambiguous match cannot be trusted.
  if (polling && !matches.length) throw Error('discovery');
  if (matches.length !== 1) throw Error('scope');
  return matches[0];
}

type GroupReader<T> = (address: unknown, sn: string, signal: AbortSignal,
  port: number | undefined, accepts: GroupCheck) => Promise<T>;

// An aggregate paired to a member may follow only a separately paired, confirmed
// main. Check the member on both sides of the main reading, never add its echo.
async function readGroup<T extends { groupKey: string }>(homey: Owner['homey'], device: Battery, main: Battery,
  signal: AbortSignal, read: GroupReader<T>) {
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
      (address, sn, port) => read(address, sn, abort.signal, port, (key) => !first || first.groupKey === key));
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

export function readLinked(homey: Owner['homey'], device: Battery, main: Battery, signal: AbortSignal,
  plan: LocalPollPlan = { individual: false }) {
  return readGroup(homey, device, main, signal,
    (address, sn, active, port, accepts) => readLocalMonitor(address, sn, active, undefined, port, false, plan, accepts));
}

// Older aggregates can have different anchors for the same main. A per-socket
// lock does not prevent two timers polling it one after the other.
const pollOwners = new WeakMap<Owner['homey'], Map<string, symbol>>();

/** Scoped to one paired aggregate. Widget and live panel reads use the cache. */
export class LocalSession {
  private monitor?: LocalMonitor;
  private timer?: NodeJS.Timeout;
  private verifying?: AbortController;
  private comparing?: AbortController;
  private liveMain?: string;

  private readonly device: Owner;
  private readonly owner = Symbol('local-monitor');

  constructor(device: Owner, private readonly onPoll?: () => void) {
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

  private stillBound(pin: LocalPin) {
    const saved: LocalPin | null = this.device.getStoreValue(storeKey);
    return saved?.target === pin.target && saved.scope === pin.scope;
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
      if (pollOwners.get(device.homey)?.has(serial)) throw Error('busy');
      const main = mainUnit(device, serial);
      const plan = { individual: false };
      const sample = await readLinked(device.homey, device, main, request.signal, plan);
      if (mainUnit(device, serial) !== main) throw Error('scope');
      const pin = this.scope(serial, sample.groupKey);
      if (request.signal.aborted || !pin || pin.target !== target) throw Error('scope');
      await device.setStoreValue(storeKey, pin);
      if (request.signal.aborted) throw Error('scope');
      this.start({ ...pin }, serial, plan);
    } finally {
      if (this.verifying === request) this.verifying = undefined;
    }
  }

  resume() {
    const { device } = this;
    if (device.getSetting(settingKey) !== true) return;
    const stored: LocalPin | null = device.getStoreValue(storeKey);
    if (!stored || !/^[0-9a-f]{64}$/.test(stored.scope) || !/^[0-9a-f]{64}$/.test(stored.target)
      || this.timer || this.monitor) return;
    const pin = { ...stored };
    // Drivers initialise independently. Wait for the exact saved target to
    // appear in the local registry. No network access or new binding while waiting.
    const revision = appAuthCredentialsRevision(device.homey);
    const anchor = device.getData().sn;
    const resolve = () => {
      if (device.getSetting(settingKey) !== true || revision !== appAuthCredentialsRevision(device.homey)
        || anchor !== device.getData().sn || !this.stillBound(pin)) {
        this.stop();
        return;
      }
      const serial = units(device).map((d) => d.getData().sn)
        .find((sn) => localPin(anchor, sn, revision, '').target === pin.target);
      if (!serial) return;
      if (this.timer) device.homey.clearInterval(this.timer);
      this.timer = undefined;
      if (this.scope(serial, '')?.target === pin.target) this.start(pin, serial);
    };
    const retry = device.homey.setInterval(() => {
      if (this.timer !== retry) return;
      try {
        resolve();
      } catch {
        this.stop();
      }
    }, 10000);
    this.timer = retry;
    resolve();
  }

  private start(pin: LocalPin, main: string, plan: LocalPollPlan = { individual: false }) {
    const { device } = this;
    const owners = pollOwners.get(device.homey) ?? new Map<string, symbol>();
    pollOwners.set(device.homey, owners);
    const monitor = new LocalMonitor(pin,
      async (signal) => {
        const owner = owners.get(main);
        if (owner && owner !== this.owner) throw Error('busy');
        const target = mainUnit(device, main, true);
        owners.set(main, this.owner);
        const result = await readLinked(device.homey, device, target, signal, plan);
        if (mainUnit(device, main, true) !== target) throw Error('scope');
        return result;
      },
      (key) => (this.stillBound(pin) ? this.scope(main, key) : null), Date.now, () => {
        if (owners.get(main) === this.owner) owners.delete(main);
        if (this.timer) device.homey.clearInterval(this.timer);
        this.timer = undefined;
      });
    this.liveMain = main;
    this.monitor = monitor;
    const tick = () => {
      if (this.monitor !== monitor || this.comparing) return; // Do not create a busy failure against our own explicit read.
      if (device.getSetting(settingKey) !== true) {
        this.stop();
        return;
      }
      if (monitor.reading) return;
      monitor.tick(() => device.localComparisonTotals?.()).catch(() => monitor.stop()).then(() => {
        if (this.monitor === monitor) this.onPoll?.();
      }).catch(() => {});
    };
    // Homey commits the new setting after onSettings resolves.
    this.timer = device.homey.setInterval(tick, 10000);
    if (device.getSetting(settingKey) === true) tick();
  }

  /** No opt-in, binding or setting is created by a one-off read. */
  private async explicitRead<T extends { groupKey: string }>(signal: AbortSignal,
    read: GroupReader<T>) {
    // A linked poll can be on the main while its member socket is free.
    // Keep the whole sequence exclusive, including both membership checks.
    if (this.comparing || this.verifying || this.monitor?.reading) throw Error('busy');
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
      const stored: LocalPin | null = enabled ? device.getStoreValue(storeKey) : null;
      const saved = stored && { ...stored };
      if (!target || (enabled && (!this.liveMain || saved?.target !== target))) throw Error('scope');
      // Recheck the paired main and local binding after the opening wire
      // replies. Neither the saved tile identity nor a previous election is enough.
      const routePin = (key: string) => {
        const pin = this.scope(serial, key);
        if (request.signal.aborted || !pin || pin.target !== target || mainUnit(device, serial) !== main
          || enabled !== (device.getSetting(settingKey) === true)
          || (enabled && (this.liveMain !== serial || saved?.scope !== pin.scope || !this.stillBound(pin)))) return null;
        return pin;
      };
      const result = await readGroup(device.homey, device, main, request.signal,
        (address, sn, active, port, linked) => read(address, sn, active, port, (key) => linked(key) && !!routePin(key)));
      const pin = routePin(result.groupKey);
      if (!pin) throw Error('scope');
      const current = () => routePin(result.groupKey)?.scope === pin.scope;
      return {
        scope: pin.scope, result, current, serial,
      };
    } finally {
      signal.removeEventListener('abort', cancel);
      if (this.comparing === request) this.comparing = undefined;
    }
  }

  async counterSample(signal: AbortSignal) {
    const { scope, result } = await this.explicitRead(signal,
      (address, sn, active, port, accepts) => readLocalCounters(address, sn, active, undefined, port, accepts));
    return { scope, firmware: result.version, counters: result.counters };
  }

  async controlStateSample(signal: AbortSignal) {
    const { result, current } = await this.explicitRead(signal,
      (address, sn, active, port, accepts) => readControlState(address, sn, active, undefined, port, accepts));
    if (!current() || signal.aborted) throw Error('scope');
    const {
      version, point, target, at,
    } = result;
    return {
      version, point, target, at,
    };
  }

  async comparisonSample(signal: AbortSignal) {
    // Cache reads only. Keep the original receipts and never poll for a match.
    const before = { app: this.device.getComparisonReadings(), cloud: cloud(this.device), at: Date.now() };
    const { result, serial, current } = await this.explicitRead(signal,
      (address, sn, active, port, accepts) => readPowerSnapshot(address, sn, active, undefined, port, accepts));
    if (signal.aborted || !current()) throw Error('scope');
    const app = this.device.getComparisonReadings();
    return linkedComparison(result, serial, app, cloud(this.device), generation(this.device) ?? null, Date.now(), before);
  }

  async previewSample(signal: AbortSignal) {
    const { result, current } = await this.explicitRead(signal,
      (address, sn, active, port, accepts) => readPowerSnapshot(address, sn, active, undefined, port, accepts));
    const {
      model, version, at, last, values, invalidKeys,
    } = result;
    return {
      snapshot: {
        model, version, at, last, values, invalidKeys,
      },
      current,
    };
  }

  async limitsSample(signal: AbortSignal) {
    const { result } = await this.explicitRead(signal,
      (address, sn, active, port, accepts) => readLocalLimits(address, sn, active, undefined, port, accepts));
    // No account, group, binding, address or device identity crosses the Repair boundary.
    return { firmware: result.version, rows: result.rows };
  }

  current(key?: 'systemBatteryW' | 'systemSoc') {
    return this.device.getSetting(settingKey) === true && this.monitor?.current(key) === true;
  }

  batteryReceipt(now: number) {
    return this.device.getSetting(settingKey) === true ? this.monitor?.batteryReceipt(now) : undefined;
  }

  batteryPoint() {
    return this.device.getSetting(settingKey) === true ? this.monitor?.batteryPoint() : undefined;
  }

  snapshot(withExpiry = false, resetAt = 0) {
    if (this.device.getSetting(settingKey) !== true) return null;
    if (!this.monitor) return monitoringView({}, {}, undefined, this.timer ? 'waiting' : 'scope', Date.now());
    let app: Report = {};
    try {
      app = this.device.getComparisonReadings();
    } catch { /* Keep valid local fields. */ }
    const solar = generation(this.device);
    const pv = solar && { systemPvW: { value: solar.watts, receivedAt: solar.receivedAt } };
    const view = this.monitor.view(app, cloud(this.device)?.fields, pv, withExpiry, resetAt);
    return {
      ...view,
      widgetPreference: this.device.getSetting('local_widget_cloud_only') === true ? 'cloudOnly' : 'preferLocal',
    };
  }
}
