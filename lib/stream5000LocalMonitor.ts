import { createHash } from 'crypto';
import { boundedWatts } from './stream5000LocalComparison';
import type { Report, ReportField, CloudReport } from './stream5000Monitoring';
import { ContinuityStudy, localLifetimeMs, type Totals } from './stream5000Continuity';
import {
  BatteryHealth, type PollFailure, type PollStage, PollTimeout,
} from './streamReliability';
import { pairWindowMs, powerDirection } from './stream5000PairDiagnostics';
import { chargingState } from './streamAc5000Mapping';

const receiptLimit = {
  local: localLifetimeMs, app: 30000, cloud: 30000, solar: 30000,
};
type Source = keyof typeof receiptLimit;
type Observation = { value: number; ageSec: number; source: Source; validMs: number };
type Status = 'waiting' | 'ready' | 'unavailable' | 'discovery' | 'busy' | 'scope' | 'identity';
const fields: ReportField[] = ['systemSoc', 'systemBatteryW', 'systemGridW', 'systemPvW', 'systemLoadW'];

function observation(report: Report | undefined, key: ReportField, source: Source, now: number): Observation | undefined {
  const sample = report?.[key];
  if (!sample || !Number.isSafeInteger(sample.receivedAt) || sample.receivedAt <= 0) return undefined;
  const age = now - sample.receivedAt;
  if (!Number.isFinite(age) || age < 0 || age >= receiptLimit[source]) return undefined;
  const value = boundedWatts(sample.value, key === 'systemBatteryW' || key === 'systemGridW');
  if (value === null || (key === 'systemSoc' && value > 100)) return undefined;
  return {
    value, source, ageSec: Math.floor(age / 1000), validMs: receiptLimit[source] - age,
  };
}

export function freshMain(cloud: CloudReport | undefined, now: number): string | undefined {
  return cloud && fields.some((key) => observation(cloud.fields, key, 'cloud', now)) ? cloud.main : undefined;
}

type Options = Map<ReportField, Observation[]>;
function select(options: Options, status: Status, elapsed: number, reset: boolean) {
  const readings: Partial<Record<ReportField, Observation>> = {};
  let reference: Observation | undefined;
  for (const [key, available] of options) {
    const picked = available.find((r) => r.validMs > elapsed);
    if (key === 'systemBatteryW') reference = available.find((r) => r.source !== 'local' && r.validMs > elapsed);
    if (picked) readings[key] = picked;
  }
  const battery = readings.systemBatteryW;
  const isLocal = battery?.source === 'local';
  // Expiries share one clock origin, even on delayed fallback frames.
  const gap = isLocal && reference
    ? Math.abs((receiptLimit.local - battery.validMs) - (receiptLimit[reference.source] - reference.validMs)) : null;
  let timing: 'paired' | 'wide' | 'displayOnly' | 'reconnecting' | 'unaligned' | undefined;
  if (gap !== null) {
    if (reset) timing = 'reconnecting';
    else if (gap > 10000) timing = 'unaligned';
    else if (gap >= pairWindowMs) timing = 'wide';
    else timing = reference?.source === 'app' ? 'paired' : 'displayOnly';
  }
  const aligned = timing === 'paired' || timing === 'wide' || timing === 'displayOnly';
  const differenceW = aligned && battery && reference ? battery.value - reference.value : null;
  const direction = differenceW !== null && battery && reference ? powerDirection(battery.value, reference.value) : undefined;
  const opposite = direction === 'opposite' || direction === 'lowOpposite';
  const selected = Object.values(readings);
  const count = selected.filter((r) => r.source === 'local').length;
  let source = 'waiting';
  if (count > 0) source = count === selected.length ? 'local' : 'mixed';
  else if (selected.length) source = 'remote';
  const expiries = selected.map((r) => r.validMs);
  if (reference) expiries.push(reference.validMs);
  return {
    readings,
    source,
    reference,
    differenceW,
    timing,
    opposite,
    status: status === 'ready' && !count ? 'unavailable' : status,
    // Reporting sign is valid. Whether any individual cell is charging is not established.
    reportedState: reference ? chargingState(reference.value) : null,
    validMs: expiries.length ? Math.min(...expiries) : 0,
  };
}

/** Only the display consumes this projection. All deadlines are relative to the
 * original snapshot. Compute transitions from already valid candidates so a
 * delayed bridge can neither revive future samples nor extend a receipt. */
export function monitoringView(local: Report, app: Report, cloud: Report | undefined,
  status: Status, now: number, solar?: Report, withExpiry = false, resetAt = 0) {
  const options: Options = new Map();
  for (const key of fields) {
    const available: Observation[] = [];
    // Never reconstruct household consumption from unrelated measurement points.
    const direct = key === 'systemLoadW' ? undefined : observation(local, key, 'local', now);
    if (direct) available.push(direct);
    // A single-frame view only needs the first eligible value, plus one independent
    // battery reference. Delayed widget frames still need every fallback.
    if (withExpiry || !direct || key === 'systemBatteryW') {
      const pv = key === 'systemPvW' ? observation(solar, key, 'solar', now) : undefined;
      if (pv) available.push(pv);
      const remote = withExpiry || !pv ? observation(app, key, 'app', now) : undefined;
      if (remote) available.push(remote);
      if (withExpiry || (!pv && !remote)) {
        const fallback = observation(cloud, key, 'cloud', now);
        if (fallback) available.push(fallback);
      }
    }
    options.set(key, available);
  }
  // A cached local reading may be displayed after MQTT reconnect. As in
  // Advanced Flow, a comparison requires a new sample in the new session.
  const reset = (local.systemBatteryW?.receivedAt ?? 0) <= resetAt;
  const first = select(options, status, 0, reset);
  const later: (typeof first)[] = [];
  if (withExpiry) {
    // Each step retires at least one of the 15 candidate observations.
    let deadline = first.validMs;
    while (deadline) {
      const next = select(options, status, deadline, reset);
      if (next.validMs <= deadline) break;
      later.push(next);
      deadline = next.validMs;
    }
  }
  return { ...first, later };
}

export type LocalPin = { target: string; scope: string };
export function localPin(anchor: string, main: string, revision: string, groupKey: string): LocalPin {
  const hash = (values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
  const target = hash([anchor, main, revision]);
  return { target, scope: hash([target, groupKey]) };
}

type Reader = (signal: AbortSignal) => Promise<{ fields: Report; groupKey: string }>;

/** One poll in flight, no backlog. A missing reply clears the whole local sample. */
export class LocalMonitor {
  private sample: Report = {};
  private status: Status = 'waiting';
  private pending?: AbortController;
  private next = 0;
  private failures = 0;
  private lastHealthy?: number;
  private mainTimeouts = 0;
  private slowSuccess = false;
  private stopped = false;

  private readonly pin: LocalPin;
  private readonly read: Reader;
  private readonly scope: (key: string) => LocalPin | null;
  private readonly clock: () => number;
  private lastSeen = 0;
  private lastContact?: number;
  private readonly batteryHealth = new BatteryHealth();
  private readonly study = new ContinuityStudy();
  private attempts = 0;
  private recoveries = 0;
  private interrupted = false;

  private readonly onStop?: () => void;

  constructor(pin: LocalPin, read: Reader, scope: (key: string) => LocalPin | null, clock = Date.now, onStop?: () => void) {
    this.pin = pin;
    this.read = read;
    this.scope = scope;
    this.clock = clock;
    this.onStop = onStop;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.sample = {};
    this.pending?.abort();
    this.onStop?.();
  }

  private valid(group?: string) {
    if (this.stopped) return false;
    const now = this.clock();
    if (!Number.isSafeInteger(now) || now < this.lastSeen) {
      this.sample = {};
      this.status = 'unavailable';
      this.next = 0;
      this.pending?.abort();
      this.study.interrupt();
      this.batteryHealth.clockBreak();
      this.lastHealthy = undefined;
      this.mainTimeouts = 0;
      this.slowSuccess = false;
      this.lastSeen = 0;
      this.lastContact = undefined;
      this.interrupted = false;
      this.failures = 0;
      return false;
    }
    this.lastSeen = now;
    let current;
    try {
      current = this.scope(group ?? '');
    } catch { /* Fail closed on a lost pairing. */ }
    if (current?.target === this.pin.target && (group === undefined || current?.scope === this.pin.scope)) return true;
    this.status = 'scope';
    this.stop();
    return false;
  }

  get reading(): boolean {
    return this.pending !== undefined;
  }

  async tick(energy?: () => Totals | undefined): Promise<number | undefined> {
    if (!this.valid() || this.pending) return undefined;
    const wait = this.next - this.clock();
    // Never round a failure deadline down. The periodic caller may arrange
    // one short wake-up if the tick just missed the boundary. Allow
    // up to one second of jitter for a recent or repeatedly timing-out main.
    if (wait > 0) {
      const recent = this.mainTimeouts && this.lastHealthy !== undefined && this.next - this.lastHealthy < 45000;
      const prolonged = this.mainTimeouts === 3 && this.lastHealthy !== undefined;
      return this.failures && wait <= (recent || prolonged ? 1000 : 100) ? wait : undefined;
    }
    const request = new AbortController();
    this.pending = request;
    this.attempts += 1;
    const started = this.clock();
    let failure: PollFailure | undefined;
    let timeoutStage: PollStage | undefined;
    try {
      const result = await this.read(request.signal);
      if (request.signal.aborted || !this.valid(result.groupKey)) return undefined;
      const finished = this.clock();
      if (finished < started || finished - started >= receiptLimit.local) throw Error('timeout');
      // A future-dated field must not become fresh when the clock catches up.
      // Keep independently valid fields, including zero, from this poll alone.
      const received: Report = {};
      for (const key of fields) {
        const field = result.fields[key];
        if (key !== 'systemLoadW' && field && field.receivedAt >= started
          && observation(result.fields, key, 'local', finished)) received[key] = { ...field };
      }
      if (!Object.keys(received).length) {
        failure = 'empty';
        throw Error('unavailable');
      }
      if (!observation(this.sample, 'systemPvW', 'local', finished) || !received.systemPvW) this.pvEpoch = {};
      this.sample = received;
      // A suspended poller can outlive every field without receiving an error.
      if (this.interrupted || (this.lastContact !== undefined && finished - this.lastContact >= receiptLimit.local)) {
        this.recoveries += 1;
      }
      this.interrupted = false;
      this.lastContact = finished;
      this.status = 'ready';
      this.failures = 0;
    } catch (err) {
      if (request.signal.aborted || !this.valid()) return undefined;
      if (this.lastContact !== undefined) this.interrupted = true;
      this.sample = {};
      const reason = err instanceof Error ? err.message : '';
      if (err instanceof PollTimeout) timeoutStage = err.stage;
      if (reason === 'identity' || reason === 'scope') {
        this.status = reason;
        this.stop();
      } else {
        failure ??= reason === 'busy' || reason === 'discovery' || reason === 'timeout' ? reason : 'read';
        this.status = reason === 'busy' || reason === 'discovery' ? reason : 'unavailable';
        this.failures = Math.min(3, this.failures + 1);
      }
    } finally {
      this.pending = undefined;
      // Sample once per completed attempt, never per widget, Flow or Repair refresh.
      if (!this.stopped && !request.signal.aborted) {
        let totals: Totals | undefined;
        try {
          totals = energy?.();
        } catch { /* Keep the interval unpaired. */ }
        const at = this.clock();
        const report = this.sample;
        const power = !!observation(report, 'systemBatteryW', 'local', at);
        const soc = !!observation(report, 'systemSoc', 'local', at);
        // The closing membership check can take several seconds. It must
        // never refresh the receipts that qualify the bounded second retry.
        if (!failure) {
          // When a good cycle already spent at least three quarters of the
          // linked budget, leave the normal second backoff in place.
          this.slowSuccess = at - started >= 6000;
          this.lastHealthy = power && soc
            ? Math.min(report.systemBatteryW!.receivedAt, report.systemSoc!.receivedAt) : undefined;
        }
        this.mainTimeouts = timeoutStage === 'main' ? Math.min(3, this.mainTimeouts + 1) : 0;
        this.batteryHealth.update(at, power, soc, failure, timeoutStage);
        this.study.sample(at, report?.systemBatteryW, totals);
      }
      // A clock correction during an in-flight request must not re-arm the
      // old deadline. Allow small scheduler jitter on normal 10 s ticks only.
      if (!this.stopped && !request.signal.aborted) {
        // A recently complete poll followed by two main timeouts gets one
        // 20 s retry instead of 40 s. Never shorten discovery, startup, other
        // errors or sustained backoff. The same scheduler owns every retry.
        const quick = !this.slowSuccess && this.failures === 2 && this.mainTimeouts === 2 && this.lastHealthy !== undefined
          && started >= this.lastHealthy && started - this.lastHealthy < 45000;
        const backoff = quick ? 20000 : Math.min(60000, 10000 * (2 ** this.failures));
        this.next = started + (this.failures ? backoff : 9900);
      }
    }
    return undefined;
  }

  // No I/O or session transitions on support reads.
  recoverySnapshot() {
    return this.stopped ? undefined : this.batteryHealth.recovery();
  }

  healthSnapshot() {
    return this.stopped ? undefined : this.batteryHealth.snapshot();
  }

  // Preserve expiry evidence without calling valid(), which can stop a session.
  batteryReceipt(now: number) {
    if (this.stopped || this.status !== 'ready' || now < this.lastSeen) return undefined;
    const current = this.scope('');
    if (current?.target !== this.pin.target) return undefined;
    const power = this.sample.systemBatteryW;
    return power && { at: power.receivedAt, value: power.value };
  }

  // Never use the diagram here. Its fallback could be the very Solar tile under test.
  solarPoint() {
    if (!this.current('systemPvW')) return undefined;
    const power = this.sample.systemPvW;
    return power && { at: power.receivedAt, watts: power.value, epoch: this.pvEpoch };
  }

  private pvEpoch = {};

  // Availability at failure only. No value is promoted to local, Energy or Flow input.
  fallbackSources(app: Report, remote: Report | undefined, routeAt: number) {
    const evidence = this.fallbackEvidence(app, remote, routeAt);
    return evidence && { power: evidence.power, soc: evidence.soc };
  }

  fallbackEvidence(app: Report, remote: Report | undefined, routeAt: number) {
    if (!this.valid() || !Number.isSafeInteger(routeAt) || routeAt < 0) return undefined;
    const now = this.clock();
    const pick = (key: 'systemBatteryW' | 'systemSoc') => {
      for (const source of ['app', 'cloud'] as const) {
        const point = (source === 'app' ? app : remote)?.[key];
        if (point && point.receivedAt > routeAt && observation({ [key]: point }, key, source, now)) return source;
      }
      return 'none';
    };
    const power = pick('systemBatteryW');
    const soc = pick('systemSoc');
    if (power !== 'none') return { power, soc };
    // Explain the newest candidate without retaining any watts, addresses
    // or timestamps. A pre-relink reading cannot be rescued by its age.
    const points = [app.systemBatteryW, remote?.systemBatteryW].filter((p) => !!p);
    const valid = points.filter((p) => Number.isSafeInteger(p!.receivedAt) && p!.receivedAt > 0 && p!.receivedAt <= now);
    const newest = Math.max(...valid.map((p) => p!.receivedAt));
    let reason = 'invalid';
    if (!points.length) reason = 'missing';
    else if (!valid.length) reason = 'clock';
    else if (newest <= routeAt) reason = 'beforeRoute';
    else if (now - newest >= receiptLimit.app) reason = 'expired';
    return { power, soc, reason };
  }

  // Direct receipt only. Return a copy so consumers cannot alter monitoring.
  batteryPoint() {
    if (!this.current('systemBatteryW')) return undefined;
    const power = this.sample.systemBatteryW;
    return power && { at: power.receivedAt, value: power.value };
  }

  // Health only. No fallback or value from the diagram is a Flow input.
  current(key?: 'systemBatteryW' | 'systemSoc' | 'systemPvW') {
    if (!this.valid() || this.status !== 'ready') return false;
    const now = this.clock();
    return (key ? [key] : fields).some((field) => field !== 'systemLoadW'
      && !!observation(this.sample, field, 'local', now));
  }

  view(app: Report, cloud?: Report, solar?: Report, withExpiry = false, resetAt = 0) {
    if (!this.valid()) return monitoringView({}, {}, undefined, this.status, this.clock());
    const now = this.clock();
    const contactAge = this.lastContact === undefined ? null : Math.floor((now - this.lastContact) / 1000);
    const retryInSec = this.failures && !this.pending ? Math.max(0, Math.ceil((this.next - now) / 1000)) : null;
    return {
      ...monitoringView(this.sample, app, cloud, this.status, now, solar, withExpiry, resetAt),
      contactAge,
      health: {
        attempts: this.attempts, recoveries: this.recoveries, retryInSec, checking: this.reading,
      },
      continuity: { ...this.study.summary(), ...this.study.coverage(), ...this.study.reconciliation() },
    };
  }
}
