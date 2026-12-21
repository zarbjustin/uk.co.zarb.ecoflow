import { createHash } from 'crypto';
import { boundedWatts } from './stream5000LocalComparison';
import type { Report, ReportField, CloudReport } from './stream5000Monitoring';
import { chargingState } from './streamAc5000Mapping';

const receiptLimit = {
  local: 20000, app: 30000, cloud: 30000, solar: 30000,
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

/** Only the opt-in display consumes this projection. No command, trigger or accounting path. */
export function monitoringView(local: Report, app: Report, cloud: Report | undefined, status: Status, now: number, solar?: Report) {
  const readings: Partial<Record<ReportField, Observation>> = {};
  let reference: Observation | undefined;
  for (const key of fields) {
    // Do not reconstruct the household load from two unrelated measurement points.
    const direct = key === 'systemLoadW' ? undefined : observation(local, key, 'local', now);
    const generation = key === 'systemPvW' ? observation(solar, key, 'solar', now) : undefined;
    const other = generation ?? observation(app, key, 'app', now) ?? observation(cloud, key, 'cloud', now);
    if (key === 'systemBatteryW') reference = other;
    const picked = direct ?? other;
    if (picked) readings[key] = picked;
  }
  const battery = readings.systemBatteryW;
  const isLocal = battery?.source === 'local';
  const aligned = isLocal && reference
    && Math.abs((receiptLimit.local - battery.validMs) - (receiptLimit[reference.source] - reference.validMs)) <= 10000;
  const differenceW = aligned && reference ? battery.value - reference.value : null;
  const opposite = differenceW !== null && battery && reference ? battery.value * reference.value < 0 : false;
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
    opposite,
    status: status === 'ready' && !count ? 'unavailable' : status,
    // Reporting sign is valid. Whether any individual cell is charging is not established.
    reportedState: reference ? chargingState(reference.value) : null,
    validMs: expiries.length ? Math.min(...expiries) : 0,
  };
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
  private stopped = false;

  private readonly pin: LocalPin;
  private readonly read: Reader;
  private readonly scope: (key: string) => LocalPin | null;
  private readonly clock: () => number;
  private lastSeen = 0;
  private lastContact?: number;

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
      this.lastSeen = 0;
      this.lastContact = undefined;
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

  async tick() {
    if (!this.valid() || this.pending || this.clock() < this.next) return;
    const request = new AbortController();
    this.pending = request;
    const started = this.clock();
    try {
      const result = await this.read(request.signal);
      if (request.signal.aborted || !this.valid(result.groupKey)) return;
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
      if (!Object.keys(received).length) throw Error('unavailable');
      this.sample = received;
      this.lastContact = finished;
      this.status = 'ready';
      this.failures = 0;
    } catch (err) {
      if (this.stopped) return;
      this.sample = {};
      const reason = err instanceof Error ? err.message : '';
      if (reason === 'identity' || reason === 'scope') {
        this.status = reason;
        this.stop();
      } else {
        this.status = reason === 'busy' || reason === 'discovery' ? reason : 'unavailable';
        this.failures = Math.min(3, this.failures + 1);
      }
    } finally {
      this.pending = undefined;
      // A clock correction during an in-flight request must not re-arm the
      // old deadline. Allow small scheduler jitter on normal 10 s ticks only.
      if (!this.stopped && !request.signal.aborted) {
        this.next = started + (this.failures ? Math.min(60000, 10000 * (2 ** this.failures)) : 9900);
      }
    }
  }

  // Health only. No fallback or value from the diagram is a Flow input.
  current(key?: 'systemBatteryW' | 'systemSoc') {
    if (!this.valid() || this.status !== 'ready') return false;
    const now = this.clock();
    return (key ? [key] : fields).some((field) => field !== 'systemLoadW'
      && !!observation(this.sample, field, 'local', now));
  }

  view(app: Report, cloud?: Report, solar?: Report) {
    if (!this.valid()) return monitoringView({}, {}, undefined, this.status, this.clock());
    const now = this.clock();
    const contactAge = this.lastContact === undefined ? null : Math.floor((now - this.lastContact) / 1000);
    return { ...monitoringView(this.sample, app, cloud, this.status, now, solar), contactAge };
  }
}
