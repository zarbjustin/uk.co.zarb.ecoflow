import type Homey from 'homey';
import { LinkedPollTiming, linkedDeadlineMs } from './linkedPollTiming';
import { PackChecks } from './packChecks';
import { appAuthCredentialsRevision } from './appAuthPairing';
import { getApp } from './appApi';
import { withLocalBattery } from './stream5000LocalRepair';
import { linkedComparison, selectedSolar } from './stream5000Comparison';
import {
  GroupCheck, LocalPollPlan, readControlState, groupReadDeadline, readLocalHealth, readLocalCounters, readLocalLimits, readLocalMonitor, readPowerSnapshot,
} from './stream5000LocalComparison';
import {
  freshMain, LocalMonitor, LocalPin, localPin, monitoringView,
} from './stream5000LocalMonitor';
import { STREAM_5000_UNIT_DRIVER_IDS } from './stream5000Models';
import type { Totals } from './stream5000Continuity';
import type { Report } from './stream5000Monitoring';
import { PollTimeout, type PollStage } from './streamReliability';

const storeKey = 'localMonitorBindingV1';
export const settingKey = 'local_monitoring_enabled';
type Battery = { getData(): { sn: string } };
type Owner = Pick<Homey.Device, 'homey' | 'getSetting' | 'getStoreValue' | 'setStoreValue'> & Battery
  & { getComparisonReadings(): Report; localComparisonTotals?(): Totals | undefined };

function cloud(device: Owner, failed?: () => void) {
  try {
    return getApp(device.homey)?.latestStream5000Report?.(device.getData().sn);
  } catch {
    failed?.();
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
  signal: AbortSignal, read: GroupReader<T>, host = '', timing?: LinkedPollTiming) {
  if (signal.aborted) throw Error('unavailable');
  const abort = new AbortController();
  const cancel = () => abort.abort();
  // A busy event loop can deliver a network promise before its overdue
  // timeout callback. Check the original group deadline between all legs.
  const limitMs = linkedDeadlineMs;
  let stage: PollStage = main === device ? 'main' : 'opening';
  const expired = groupReadDeadline(abort.signal, limitMs, timing);
  const finishStage = timing?.begin(stage);
  const checkDeadline = () => {
    if (expired()) cancel();
    if (abort.signal.aborted) throw Error('unavailable');
  };
  const timeout = homey.setTimeout(cancel, limitMs);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const inspectMember = () => withLocalBattery(homey, device, '',
      (address, sn, port) => readLocalMonitor(address, sn, abort.signal, undefined, port, true));
    const first = main === device ? null : await inspectMember();
    checkDeadline();
    if (first) finishStage?.('main');
    stage = 'main';
    const result = await withLocalBattery(homey, main, host,
      (address, sn, port) => read(address, sn, abort.signal, port, (key) => !first || first.groupKey === key));
    if (first && first.groupKey !== result.groupKey) throw Error('scope');
    checkDeadline();
    if (first) {
      finishStage?.('closing');
      stage = 'closing';
      if ((await inspectMember()).groupKey !== first.groupKey) throw Error('scope');
      checkDeadline();
    }
    finishStage?.();
    return result;
  } catch (error) {
    // Keep cancellation and identity failures distinct from the shared deadline.
    // A rejected read can settle after the deadline but before the timer.
    // Never mask an identity, binding or protocol error as a transient timeout.
    const reason = error instanceof Error ? error.message : '';
    const deadline = expired();
    const timeoutReached = !signal.aborted && (reason === 'timeout'
      || (reason === 'unavailable' && (abort.signal.aborted || deadline)));
    finishStage?.(undefined, timeoutReached, timeoutReached && deadline);
    if (timeoutReached) throw new PollTimeout(stage);
    throw error;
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
  private readonly packChecks = new PackChecks();
  private timing?: LinkedPollTiming;

  recoverySnapshot() {
    const fields = this.monitor?.recoverySnapshot();
    return fields && this.timing ? { ...fields, ...this.timing.recovery() } : undefined;
  }

  timingSnapshot() {
    return this.monitor?.healthSnapshot() && this.timing?.snapshot();
  }

  recordFallback(routeAt: number) {
    this.timing?.recordFallback(() => {
      if (!this.monitor || this.device.getSetting(settingKey) !== true) return undefined;
      let app: Report = {};
      let incomplete = false;
      try {
        app = this.device.getComparisonReadings();
      } catch {
        incomplete = true;
      }
      const remote = cloud(this.device, () => {
        incomplete = true;
      });
      const evidence = this.monitor.fallbackEvidence(app, remote?.fields, routeAt);
      if (!incomplete || !evidence) return evidence;
      // One valid source is still useful. A failed lookup cannot prove
      // the other field was missing from both sources.
      return {
        power: evidence.power === 'none' ? 'unknown' : evidence.power,
        soc: evidence.soc === 'none' ? 'unknown' : evidence.soc,
      };
    });
  }

  private healthFirmware?: { detail?: ReturnType<PackChecks['observe']>; current: () => boolean; packs?: number; version: string; main: string; at: number; revision: string };

  private readonly device: Owner;
  private readonly owner = Symbol('local-monitor');

  constructor(device: Owner, private readonly onPoll?: () => void, private readonly onRouteChange?: () => void) {
    this.device = device;
  }

  stop() {
    this.comparing?.abort();
    this.liveMain = undefined;
    this.timing = undefined;
    this.healthFirmware = undefined;
    this.packChecks.reset();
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
    if (this.blocked()) return null;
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

  private blocked() {
    const { device } = this;
    try {
      return device.homey.drivers.getDriver('stream_5000_solar').getDevices()
        .some((s: any) => s.blocksReporter?.(device.getData().sn));
    } catch {
      // An absent Solar driver does not invalidate a separately verified pin.
      return false;
    }
  }

  private solarRoute(saved: string) {
    const { device } = this;
    const anchor = device.getData().sn;
    const tiles = device.homey.drivers.getDriver('stream_5000_solar').getDevices();
    const reports = tiles.map((solar: any) => solar.verifiedReporter?.(anchor, saved, Date.now())).filter(Boolean);
    if (reports.length !== 1) return undefined;
    const main = reports[0] as string;
    // Require a single currently paired owner of this aggregate.
    const owners = device.homey.drivers.getDriver('stream_5000_system').getDevices()
      .filter((battery) => tiles
        .some((solar: any) => solar.verifiedReporter?.(battery.getData().sn, saved, Date.now()) === main));
    return owners.length === 1 && Object.is(owners[0], device) ? main : undefined;
  }

  // Watchdog only. A verified role swap can replace the monitoring connection,
  // never the persisted pin, preview permission, pairing or counter authority.
  followReporter() {
    const { device } = this;
    if (this.monitor?.reading || this.verifying || this.comparing || device.getSetting(settingKey) !== true) return;
    const pin: LocalPin | null = device.getStoreValue(storeKey);
    if (!pin || !/^[a-f0-9]{64}$/.test(pin.scope)) return;
    const anchor = device.getData().sn;
    const revision = appAuthCredentialsRevision(device.homey);
    const saved = units(device).map((u) => u.getData().sn)
      .find((id) => localPin(anchor, id, revision, '').target === pin.target);
    if (!saved) return;
    if (this.blocked()) {
      if (this.liveMain || this.timer) this.stop();
      return;
    }
    const main = this.solarRoute(saved);
    if (!main || main === this.liveMain || !this.scope(main, '')) return;
    const previous = this.liveMain;
    if (!previous && main === saved && this.timer) return;
    if (main !== saved && ![anchor, saved].includes(main) && anchor !== saved) return;
    mainUnit(device, main);
    if (anchor !== saved) mainUnit(device, saved);
    if (!this.stillBound(pin)) return;
    this.stop();
    this.start({ ...pin }, main, { individual: false }, saved);
  }

  private start(pin: LocalPin, main: string, plan: LocalPollPlan = { individual: false }, saved = main) {
    const { device } = this;
    const owners = pollOwners.get(device.homey) ?? new Map<string, symbol>();
    pollOwners.set(device.homey, owners);
    const route = (key: string) => {
      if (!this.stillBound(pin)) return null;
      const current = this.scope(main, key);
      if (!current || main === saved) return current;
      if (this.solarRoute(saved) !== main) return null;
      return localPin(device.getData().sn, saved, appAuthCredentialsRevision(device.homey), key);
    };
    let retry: NodeJS.Timeout | undefined;
    const cancelRetry = () => {
      if (retry !== undefined) device.homey.clearTimeout(retry);
      retry = undefined;
    };
    const timing = new LinkedPollTiming();
    const monitor = new LocalMonitor(pin,
      async (signal) => {
        const owner = owners.get(main);
        if (owner && owner !== this.owner) throw Error('busy');
        const target = mainUnit(device, main, true);
        owners.set(main, this.owner);
        // Check the former main as member on both sides if the anchor became main.
        const member = main !== saved && target === device ? mainUnit(device, saved) : device;
        const result = await readGroup(device.homey, member, target, signal,
          (address, sn, active, port, accepts) => readLocalMonitor(address, sn, active, undefined, port, false, plan,
            (key) => accepts(key) && route(key)?.scope === pin.scope), '', timing);
        if (mainUnit(device, main, true) !== target || (member !== device && mainUnit(device, saved) !== member)) {
          throw Error('scope');
        }
        return result;
      },
      route, Date.now, () => {
        cancelRetry();
        if (owners.get(main) === this.owner) owners.delete(main);
        if (this.timer) device.homey.clearInterval(this.timer);
        this.timer = undefined;
      });
    this.liveMain = main;
    this.healthFirmware = undefined;
    this.packChecks.reset();
    this.monitor = monitor;
    this.timing = timing;
    this.onRouteChange?.();
    const tick = (delayed = false) => {
      if (this.monitor !== monitor || this.timer === undefined) return;
      cancelRetry();
      // Settings can disappear during teardown. Withdraw the session even during a read.
      try {
        if (device.getSetting(settingKey) !== true) {
          this.stop();
          return;
        }
      } catch {
        this.stop();
        return;
      }
      if (this.comparing || monitor.reading) return;
      monitor.tick(() => device.localComparisonTotals?.()).catch(() => monitor.stop()).then((wait) => {
        if (this.monitor !== monitor || this.timer === undefined) return;
        if (typeof wait === 'number') {
          // Never chain timers. Re-enter all setting, scope and deadline
          // checks, even if Homey calls this early or after teardown.
          if (delayed || retry !== undefined) return;
          const handle = device.homey.setTimeout(() => {
            if (retry !== handle) return;
            retry = undefined;
            tick(true);
          }, wait);
          retry = handle;
          return;
        }
        this.onPoll?.();
      }).catch(() => {});
    };
    // Homey commits the new setting after onSettings resolves.
    this.timer = device.homey.setInterval(tick, 10000);
    if (device.getSetting(settingKey) === true) tick();
  }

  /** No opt-in, binding or setting is created by a one-off read. */
  private async explicitRead<T extends { groupKey: string }>(signal: AbortSignal,
    read: GroupReader<T>, host = '') {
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
      if (!target || (host && !enabled) || (enabled && (!this.liveMain || saved?.target !== target))) throw Error('scope');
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
        (address, sn, active, port, linked) => read(address, sn, active, port, (key) => linked(key) && !!routePin(key)), host);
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
    const { scope, result, serial } = await this.explicitRead(signal,
      (address, sn, active, port, accepts) => readLocalCounters(address, sn, active, undefined, port, accepts));
    const now = Date.now();
    const sample = generation(this.device);
    const solar = sample?.main === serial && sample.epoch ? {
      scope: sample.scope, epoch: sample.epoch, at: sample.receivedAt, wh: sample.tileKwh * 1000, coveredMs: sample.coveredMs,
    } : undefined;
    let grid;
    try {
      const meters = this.device.homey.drivers.getDriver('smartmeter_dual_ct_energy').getDevices()
        .map((meter: any) => meter.dailyGridEvidence?.(serial, now)).filter(Boolean);
      if (meters.length === 1) [grid] = meters;
    } catch { /* No independent meter of proven scope. */ }
    return {
      scope, firmware: result.version, counters: result.counters, grid, solar,
    };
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
      model, version, at, last, values, invalidKeys, limitProfile,
    } = result;
    return {
      snapshot: {
        model, version, at, last, values, invalidKeys, limitProfile,
      },
      current,
    };
  }

  /** Only reuse the last explicit health check on the same main and account. */
  cachedFirmware(main: string, now: number) {
    const saved = this.healthFirmware;
    if (saved && saved.main === main && now >= saved.at && now - saved.at < 300000
      && (!this.liveMain || this.liveMain === main)
      && saved.revision === appAuthCredentialsRevision(this.device.homey)) return saved.version;
    return undefined;
  }

  checkedHealth(main: string, now: number) {
    const saved = this.healthFirmware;
    if (!saved?.detail || !this.cachedFirmware(main, now)) return undefined;
    try {
      if (!saved.current()) return undefined;
    } catch {
      return undefined;
    }
    return { ...saved.detail, ageSec: Math.floor((now - saved.at) / 1000) };
  }

  cachedPacks(main: string, now: number) {
    return this.cachedFirmware(main, now) ? this.healthFirmware?.packs : undefined;
  }

  async healthSample(signal: AbortSignal, host: unknown) {
    if (typeof host !== 'string' || /\.(?:0|255)$/.test(host)) throw Error('invalid');
    this.healthFirmware = undefined;
    const started = Date.now();
    const {
      result, current, serial, scope,
    } = await this.explicitRead(signal,
      (address, sn, active, port, accepts) => readLocalHealth(address, sn, active, undefined, port, accepts), host)
      .catch((error) => {
        this.packChecks.reset();
        throw error;
      });
    if (!current() || signal.aborted) throw Error('scope');
    if (Date.now() < started || Date.now() - started >= 15000) {
      this.packChecks.reset();
      throw Error('timeout');
    }
    const version = result.summary.firmware;
    if (typeof version === 'string') {
      this.healthFirmware = {
        detail: this.packChecks.observe(scope, result.summary, Date.now()),
        current,
        packs: result.summary.packs?.length,
        version,
        main: serial,
        at: Date.now(),
        revision: appAuthCredentialsRevision(this.device.homey),
      };
    }
    return result.summary;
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

  solarPoint(main: string) {
    return main === this.liveMain && this.device.getSetting(settingKey) === true
      ? this.monitor?.solarPoint() : undefined;
  }

  healthSnapshot() {
    return this.device.getSetting(settingKey) === true ? this.monitor?.healthSnapshot() : undefined;
  }

  batteryReceipt(now: number) {
    return this.device.getSetting(settingKey) === true ? this.monitor?.batteryReceipt(now) : undefined;
  }

  batteryPoint() {
    return this.device.getSetting(settingKey) === true ? this.monitor?.batteryPoint() : undefined;
  }

  snapshot(withExpiry = false, resetAt = 0, routeAt = 0) {
    if (this.device.getSetting(settingKey) !== true) return null;
    if (!this.monitor) return monitoringView({}, {}, undefined, this.timer ? 'waiting' : 'scope', Date.now());
    let app: Report = {};
    try {
      app = this.device.getComparisonReadings();
    } catch { /* Keep valid local fields. */ }
    const solar = generation(this.device);
    const pv = solar && { systemPvW: { value: solar.watts, receivedAt: solar.receivedAt } };
    const afterRoute = (fields?: Report) => {
      if (!Number.isSafeInteger(routeAt) || routeAt < 0) return undefined;
      if (!fields || routeAt === 0) return fields;
      // A main change invalidates the old route for every fallback, even
      // when an individually fresh reading would appear only after expiry.
      return Object.fromEntries(Object.entries(fields).filter(([, point]) => point && point.receivedAt > routeAt));
    };
    const view = this.monitor.view(afterRoute(app) ?? {}, afterRoute(cloud(this.device)?.fields), afterRoute(pv), withExpiry, resetAt);
    return {
      ...view,
      widgetPreference: this.device.getSetting('local_widget_cloud_only') === true ? 'cloudOnly' : 'preferLocal',
    };
  }
}
