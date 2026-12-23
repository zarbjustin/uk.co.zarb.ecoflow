import type { readPowerSnapshot } from './stream5000LocalComparison';
import { boundedWatts, LocalReading } from './stream5000LocalComparison';
import type { Report, ReportField, CloudReport } from './stream5000Monitoring';
import type { SolarGeneration } from './stream5000Solar';
import { SYSTEM_POWER_SANITY_MAX_W } from './streamAc5000Mapping';

type Solar = NonNullable<ReturnType<SolarGeneration['comparison']>> & {
  main: string; scope: object; tileKwh: number;
};
const ALIGN_MS = 30000;
// A cached value can give context long after a numerical comparison is misleading.
const DELTA_WINDOW_MS = 5000;
const WINDOW_MS = 30 * 60000;
const END_GRACE_MS = 60000;

export function selectedSolar(homey: any, address: string, now: number): Solar | null {
  // The two drivers can represent the same system after an in-place adoption.
  // Let the verified driver establish membership. Never sum device or relay records.
  const samples: Solar[] = [];
  try {
    for (const driver of ['stream_5000_solar', 'stream_solar']) {
      for (const device of homey.drivers.getDriver(driver).getDevices()) {
        const sample = device.getSolarComparison?.(address, now);
        if (sample) samples.push(sample);
      }
    }
  } catch {
    return null;
  }
  return samples.length === 1 ? samples[0] : null;
}

type Receipts = Partial<Record<ReportField, number | null>>;
type Difference = {
  skewMs?: number;
  value: number | null; ageSec: number; delta: number | null; oppositeSign: boolean;
};

function compare(report: Report | undefined, local: LocalReading, now: number, receipts?: Receipts) {
  const result: Partial<Record<ReportField, Difference>> = {};
  for (const field of ['systemGridW', 'systemBatteryW', 'systemSoc', 'systemPvW', 'systemLoadW'] as const) {
    const obs = report?.[field];
    if (!obs || !Number.isSafeInteger(obs.receivedAt) || obs.receivedAt <= 0 || obs.receivedAt > now) continue;
    const age = now - obs.receivedAt;
    const reference = field === 'systemLoadW' ? null : local[field];
    const signed = field === 'systemBatteryW' || field === 'systemGridW';
    const value = boundedWatts(obs.value, signed);
    const row: Difference = {
      ageSec: Math.floor(age / 1000), value: null, delta: null, oppositeSign: false,
    };
    if (value !== null && (field !== 'systemSoc' || value <= 100) && age <= ALIGN_MS
      && Math.abs(obs.receivedAt - local.receivedAt) <= ALIGN_MS) {
      row.value = value;
      const at = receipts ? receipts[field] : local.receivedAt;
      if (reference != null && typeof at === 'number' && Number.isSafeInteger(at) && at > 0 && at <= now) {
        row.skewMs = Math.abs(obs.receivedAt - at);
        if (row.skewMs < DELTA_WINDOW_MS) {
          row.delta = value - reference;
          row.oppositeSign = signed && reference * value < 0;
        }
      }
    }
    result[field] = row;
  }
  return result;
}

// Only numeric projections cross the Repair bridge. No capability, counter, trigger
// or availability writes. Local signed values are shown as received, not corrected.
export function compareReadings(
  local: LocalReading, address: string, app: Report, cloud: CloudReport | undefined, solar: Solar | null, now: number,
  receipts?: Receipts,
) {
  const valid = Number.isSafeInteger(local.receivedAt) && local.receivedAt > 0
    && local.receivedAt <= now && now - local.receivedAt <= ALIGN_MS;
  const matched = valid && cloud?.main === (solar?.main ?? address);
  const soc = boundedWatts(local.systemSoc, false);
  const reading = {
    receivedAt: local.receivedAt,
    systemSoc: valid && soc !== null && soc <= 100 ? soc : null,
    systemGridW: valid ? boundedWatts(local.systemGridW) : null,
    systemBatteryW: valid ? boundedWatts(local.systemBatteryW) : null,
    systemPvW: valid ? boundedWatts(local.systemPvW, false) : null,
  };
  return {
    ...reading,
    app: compare(valid ? app : undefined, reading, now, receipts),
    cloud: compare(matched ? cloud?.fields : undefined, reading, now, receipts),
    solar: compare(valid && solar ? { systemPvW: { value: solar.watts, receivedAt: solar.receivedAt } } : undefined, reading, now, receipts),
  };
}

// The linked comparison shares the preview reader, never the preview action.
export function linkedComparison(
  sample: Awaited<ReturnType<typeof readPowerSnapshot>>, main: string,
  app: Report, cloud: CloudReport | undefined, solar: Solar | null, now: number,
) {
  const {
    at, last, values: v, receipts, loadStatus,
  } = sample;
  if (![at, last, now].every(Number.isSafeInteger) || at <= 0 || last < at || last - at > 5000
    || now < last || now - at >= 8000 || (solar && solar.main !== main)) throw Error('unavailable');
  const times: Receipts = {};
  const read = (key: string, field?: ReportField) => {
    const stamp = receipts[key];
    if (typeof stamp !== 'number' || !Number.isSafeInteger(stamp) || stamp < at || stamp > last) return null;
    if (field) times[field] = stamp;
    return typeof v[key] === 'number' ? v[key] as number : null;
  };
  const local = {
    receivedAt: last,
    systemSoc: read('soc', 'systemSoc'),
    systemBatteryW: read('battery', 'systemBatteryW'),
    systemGridW: read('grid', 'systemGridW'),
    systemPvW: read('pv', 'systemPvW'),
  };
  const level = (key: string) => {
    const value = read(key);
    return value !== null && Number.isInteger(value) && value >= 0 && value <= 100 ? value : null;
  };
  const floor = level('floor');
  const ceiling = level('ceiling');
  const limits = ['chargeLimit', 'dischargeLimit', 'portInput', 'portOutput',
    'meterInput', 'meterOutput', 'inverterInput', 'inverterOutput'];
  return {
    ...compareReadings(local, main, app, cloud, solar, now, times),
    diagnostic: {
      loadStatus,
      allLimitsZero: limits.every((key) => read(key) === 0),
      reserve: level('reserve'),
      floor: floor !== null && ceiling !== null && floor <= ceiling ? floor : null,
    },
  };
}

type Endpoint = {
  at: number; total: number; tile: Solar; precisionWh: number; skewMs: number;
};

function endpoint(local: LocalReading, tile: Solar | null): Endpoint | null {
  const { totalReceivedAt: at, solarKwh: total } = local;
  if (!tile || !tile.main || !tile.scope || !Number.isFinite(tile.wh) || tile.wh < 0
    || !Number.isSafeInteger(tile.samples) || tile.samples < 1 || tile.coveredMs < 0
    || !Number.isSafeInteger(local.receivedAt) || local.receivedAt <= 0
    || typeof total !== 'number' || !Number.isFinite(total) || total < 0 || total >= 100000000
    || !Number.isSafeInteger(at) || !at || at < local.receivedAt || at - local.receivedAt > 4000
    || !Number.isFinite(tile.tileKwh) || tile.tileKwh < 0 || !Number.isFinite(tile.coveredMs)
    || !Number.isSafeInteger(tile.receivedAt) || Math.abs(at - tile.receivedAt) > ALIGN_MS
    || boundedWatts(tile.watts, false) === null || boundedWatts(local.systemPvW, false) === null) return null;
  // Adjacent IEEE-754 binary32 spacing at this lifetime total, expressed in Wh.
  const precisionWh = 1000 * (2 ** Math.max(-149, Math.floor(Math.log2(total)) - 23));
  return {
    at, total, tile, precisionWh, skewMs: at - tile.receivedAt,
  };
}

/** One voluntary pair of snapshots within one open Repair session. No timers or persisted baselines. */
export class DaylightComparison {
  private first?: Endpoint;

  snapshot(local: LocalReading, tile: Solar | null, start: boolean) {
    const point = endpoint(local, tile);
    if (start) {
      this.first = point ?? undefined;
      return point ? { status: 'started', dueAt: point.at + WINDOW_MS } : { status: 'unknown' };
    }
    const { first } = this;
    this.first = undefined;
    if (!first || !point || first.tile.scope !== point.tile.scope || first.tile.main !== point.tile.main) {
      return { status: 'unknown' };
    }
    const elapsed = point.at - first.at;
    if (elapsed >= 0 && elapsed < WINDOW_MS) {
      this.first = first;
      return { status: 'early', dueAt: first.at + WINDOW_MS };
    }
    if (elapsed < WINDOW_MS || elapsed > WINDOW_MS + END_GRACE_MS) return { status: 'expired' };
    const localWh = (point.total - first.total) * 1000;
    const homeyWh = (point.tile.tileKwh - first.tile.tileKwh) * 1000;
    if (localWh < 0 || homeyWh < 0 || point.tile.wh < first.tile.wh) return { status: 'rollback' };
    const measured = point.tile.receivedAt - first.tile.receivedAt;
    const covered = point.tile.coveredMs - first.tile.coveredMs;
    const samples = point.tile.samples - first.tile.samples;
    const precisionWh = Math.max(first.precisionWh, point.precisionWh);
    const maxWh = (SYSTEM_POWER_SANITY_MAX_W * Math.max(measured, elapsed)) / 3600000 + precisionWh + 1;
    if (localWh > maxWh || homeyWh > maxWh || measured <= 0 || samples <= 0
      || covered < 0 || covered > measured + 2000) return { status: 'unknown' };
    const coverage = Math.max(0, Math.min(1, (covered - Math.max(0, first.skewMs) + Math.min(0, point.skewMs)) / elapsed));
    let status = 'measured';
    if (covered < measured - 2000 || coverage < 0.98) status = 'partial';
    else if ((localWh === 0 && homeyWh > precisionWh + 1)
      || (homeyWh === 0 && localWh > precisionWh + 1)) status = 'unchanged';
    else if (localWh === 0 && homeyWh === 0) status = 'no_change';
    return {
      status,
      localWh,
      homeyWh,
      precisionWh,
      samples,
      coverage,
      elapsedSec: elapsed / 1000,
      startAt: first.at,
      endAt: point.at,
      startSkewMs: first.skewMs,
      endSkewMs: point.skewMs,
    };
  }
}
