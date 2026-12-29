import type { CheckRecord } from './comparisonHistory';
import type { DailyEnergyReport, GridEvidence } from './streamDailyEnergy';
import { counterNames, type CounterName, type NativeCounters } from './stream5000LocalComparison';
import { SYSTEM_POWER_SANITY_MAX_W } from './streamAc5000Mapping';

export type BatteryInterval = {
  scope: string; firmware: string; counters: NativeCounters;
  generation: number; samples: number; skipped: number; projectionFailures: number; gaps: number; coveredMs: number;
  at: number; chargedWh: number; dischargedWh: number;
  chargedTile: number; dischargedTile: number;
  grid?: GridEvidence;
  solar?: { scope: object; epoch: object; at: number; wh: number; coveredMs: number };
};
type Sample = BatteryInterval & { checkedAt: number };
export type ResultRow = {
  name: CounterName;
  status: 'missing' | 'decreased' | 'jump' | 'unmatched' | 'stationary' | 'measured' | 'native';
  excluded?: 'reference' | 'coverage' | 'relay' | 'scope' | 'decreased' | 'jump' | 'unmatched';
  elapsedSec?: number; nativeWh?: number; resolutionWh?: number;
  homeyWh?: number; integratedWh?: number; differenceWh?: number; skewSec?: number;
};

const minimumMs = 60000;
const maximumMs = 31 * minimumMs;
const skewMs = 10000;
const valid = (n: number) => Number.isFinite(n) && n >= 0;
const counter = (n: number) => Number.isSafeInteger(n) && n >= 0;
const wattsBound = (duration: number) => (SYSTEM_POWER_SANITY_MAX_W * duration) / 3600000;

// Report both what the tile actually shows and the power integral that produced it.
// A rounded projection may be one Wh apart over the two endpoints.
export function matchesEnergyTile(kWh: number, wh: number) {
  return valid(wh) && valid(kWh) && (kWh === wh / 1000 || kWh === Math.round(wh) / 1000);
}

function endpoint(s: BatteryInterval, now: number): Sample {
  if (!s.scope || !s.firmware || !counter(now) || !counter(s.at) || !s.at || s.at > now || now - s.at > skewMs
    || ![s.generation, s.samples, s.skipped, s.projectionFailures, s.gaps, s.coveredMs].every(counter) || !s.samples
    || !matchesEnergyTile(s.chargedTile, s.chargedWh) || !matchesEnergyTile(s.dischargedTile, s.dischargedWh)
    || (!s.counters.charged && !s.counters.discharged)) throw Error('unavailable');
  for (const key of counterNames) {
    const item = s.counters[key];
    if (item && (!valid(item.kWh) || item.kWh >= 100000000 || !counter(item.at) || !item.at
      || item.at > now || now - item.at > skewMs)) throw Error('unavailable');
  }
  return { ...s, checkedAt: now };
}

function change(name: CounterName, first: Sample, last: Sample): ResultRow {
  const before = first.counters[name];
  const after = last.counters[name];
  if (!before || !after) return { name, status: 'missing' };
  const ms = after.at - before.at;
  // The interval is gated on completed checks. Individual registers can precede
  // completion by a few seconds. Use their real elapsed time, including at the limits.
  if (ms <= 0 || Math.abs(ms - (last.checkedAt - first.checkedAt)) > skewMs) return { name, status: 'unmatched' };
  const nativeWh = (after.kWh - before.kWh) * 1000;
  if (nativeWh < 0) return { name, status: 'decreased' };
  // The hardware register is IEEE-754 binary32. This is storage spacing, not meter accuracy.
  const resolutionWh = 1000 * 2 ** Math.max(-149, Math.floor(Math.log2(after.kWh)) - 23);
  if (nativeWh > wattsBound(ms) + resolutionWh) return { name, status: 'jump' };
  const measurement = {
    name, nativeWh, resolutionWh, elapsedSec: ms / 1000,
  };
  if (name !== 'charged' && name !== 'discharged') {
    const native = (excluded: ResultRow['excluded']): ResultRow => ({
      ...measurement, status: 'native', excluded,
    });
    // Consumption has no independent Homey counter of proven scope.
    if (name === 'consumed') return native('reference');
    const a = first.grid;
    const b = last.grid;
    const { solar } = first;
    const next = last.solar;
    let from; let to; let delta;
    if (name === 'generated') {
      if (!solar || !next) return native('reference');
      if (!solar.scope || !solar.epoch || solar.scope !== next.scope || solar.epoch !== next.epoch) return native('scope');
      if (![solar.coveredMs, next.coveredMs, solar.wh, next.wh].every(valid)
        || next.coveredMs <= solar.coveredMs || Math.abs(next.coveredMs - solar.coveredMs - (next.at - solar.at)) > 1000) return native('coverage');
      from = solar.at; to = next.at; delta = next.wh - solar.wh;
    } else {
      if (!a?.meter || !b?.meter) return native('reference');
      if (!a.epoch || a.epoch !== b.epoch || !a.meter.scope || a.meter.scope !== b.meter.scope) return native('scope');
      if (b.relay > a.relay) return native('relay');
      if (![a.at, b.at, a.direct, b.direct, a.relay, b.relay].every(counter)
        || ![a.meter[name], b.meter[name]].every(valid) || !a.at
        || b.relay !== a.relay || b.direct - a.direct !== b.at - a.at || b.at <= a.at || Math.abs(a.at - a.meter.at) > skewMs
        || Math.abs(b.at - b.meter.at) > skewMs) return native('coverage');
      from = a.meter.at; to = b.meter.at; delta = b.meter[name] - a.meter[name];
    }
    const skew = Math.max(Math.abs(from - before.at), Math.abs(to - after.at));
    if (![from, to].every(Number.isSafeInteger) || from <= 0 || to <= from || skew > skewMs
      || from > first.checkedAt || to > last.checkedAt) return native('unmatched');
    if (delta < 0) return native('decreased');
    if (!Number.isFinite(delta) || delta > wattsBound(to - from) + 1) return native('jump');
    return {
      ...measurement,
      homeyWh: delta,
      differenceWh: nativeWh - delta,
      skewSec: skew / 1000,
      status: nativeWh === 0 || delta === 0 ? 'stationary' : 'measured',
    };
  }
  const total = name === 'charged' ? 'chargedWh' : 'dischargedWh';
  const tile = name === 'charged' ? 'chargedTile' : 'dischargedTile';
  const homeyWh = (last[tile] - first[tile]) * 1000;
  const integratedWh = last[total] - first[total];
  const skew = Math.max(Math.abs(before.at - first.at), Math.abs(after.at - last.at));
  if (homeyWh < 0 || integratedWh < 0) return { name, status: 'decreased' };
  if (integratedWh > wattsBound(last.at - first.at) + 0.001) return { name, status: 'jump' };
  if (skew > skewMs) return { name, status: 'unmatched' };
  return {
    ...measurement,
    homeyWh,
    integratedWh,
    differenceWh: nativeWh - homeyWh,
    skewSec: skew / 1000,
    status: nativeWh === 0 || homeyWh === 0 ? 'stationary' : 'measured',
  };
}

/** Only final results may leave the session. No timer, resumable baseline, offset or backfill. */
export class CounterComparison {
  private first?: Sample;

  private readonly daily?: DailyEnergyReport;
  private readonly timezone?: () => string;

  private readonly save?: (record: CheckRecord) => Promise<boolean>;

  constructor(daily?: DailyEnergyReport, timezone?: () => string, save?: (record: CheckRecord) => Promise<boolean>) {
    this.save = save;
    this.daily = daily;
    this.timezone = timezone;
  }

  private pending?: AbortController;

  cancel() {
    this.first = undefined;
    this.pending?.abort();
  }

  async run(phase: unknown, read: (signal: AbortSignal) => Promise<BatteryInterval>, now = Date.now) {
    const start = this.first?.checkedAt;
    let end = 0;
    const result = await this.check(phase, read, () => {
      end = now();
      return end;
    });
    if (!start || !this.save || phase !== 'finish') return result;
    const state = result.status;
    if (state !== 'compared' && state !== 'gap' && state !== 'expired' && state !== 'scope' && state !== 'unavailable') return result;
    try {
      const saved = await this.save({
        start, end: state === 'unavailable' ? now() : end, state, rows: 'rows' in result ? result.rows : undefined,
      });
      return { ...result, saved };
    } catch {
      return { ...result, saved: false };
    }
  }

  private async check(phase: unknown, read: (signal: AbortSignal) => Promise<BatteryInterval>, now = Date.now) {
    if (this.pending) return { status: 'busy' };
    const start = this.first;
    if (phase !== 'start' && phase !== 'finish') return { status: 'invalid' };
    if ((phase === 'start' && start) || (phase === 'finish' && !start)) return { status: 'invalid' };
    if (start) {
      const time = now() - start.checkedAt;
      if (time >= 0 && time < minimumMs) return { status: 'early' };
      if (!Number.isSafeInteger(time) || time < 0 || time > maximumMs) {
        this.cancel();
        return { status: 'expired' };
      }
    }
    const request = new AbortController();
    this.pending = request;
    try {
      const last = endpoint(await read(request.signal), now());
      if (request.signal.aborted) return { status: 'cancelled' };
      if (!start) {
        this.first = last;
        return { status: 'started', earliest: last.checkedAt + minimumMs, latest: last.checkedAt + maximumMs };
      }
      this.first = undefined;
      const elapsed = last.checkedAt - start.checkedAt;
      if (elapsed < minimumMs || elapsed > maximumMs) return { status: 'expired' };
      if (start.scope !== last.scope || start.firmware !== last.firmware) return { status: 'scope' };
      const duration = last.at - start.at;
      if (start.generation !== last.generation || start.skipped !== last.skipped || start.gaps !== last.gaps
        || last.projectionFailures !== start.projectionFailures
        || last.samples <= start.samples || duration <= 0 || last.coveredMs - start.coveredMs !== duration) {
        return { status: 'gap' };
      }
      const rows = counterNames.map((name) => change(name, start, last));
      let daily;
      try {
        if (this.daily && this.timezone) daily = this.daily.record(start, last, rows, this.timezone());
      } catch { /* A missing clock zone must not invalidate the interval check. */ }
      return {
        status: 'compared', rows, ...(this.daily ? { daily: daily ?? null } : {}), samples: last.samples - start.samples, homeySec: duration / 1000,
      };
    } catch (e) {
      if (request.signal.aborted) return { status: 'cancelled' };
      const code = e instanceof Error ? e.message : '';
      if (code === 'busy') return { status: 'busy' };
      this.first = undefined;
      if (code === 'identity' || code === 'scope') return { status: 'scope' };
      return { status: 'unavailable' };
    } finally {
      this.pending = undefined;
    }
  }
}
