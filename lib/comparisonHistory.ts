import { counterNames } from './stream5000LocalComparison';
import type { ResultRow } from './stream5000CounterComparison';

// Device-local, completed checks only. No absolute totals, identity, live
// endpoint or resumable baseline. Never used to initialise or repair Energy.
const storeKey = 'energyComparisonHistoryV1';
const limit = 8;
const states = ['compared', 'gap', 'scope', 'expired', 'unavailable'] as const;
export type CheckRecord = {
  start: number; end: number; state: typeof states[number]; rows?: ResultRow[];
};
const writes = new WeakMap<object, Promise<boolean>>();
const timestamp = (v: number) => Number.isSafeInteger(v) && v > 0 && v < 8640000000000000;

function checked(value: CheckRecord): CheckRecord | undefined {
  if (!value || !timestamp(value.start) || !timestamp(value.end) || !states.includes(value.state)) return undefined;
  const { start, end, state } = value;
  if (state !== 'compared') return { start, end, state };
  if (end - start < 60000 || end - start > 1860000 || !Array.isArray(value.rows)
    || value.rows.length !== counterNames.length) return undefined;
  const rows: ResultRow[] = [];
  for (const name of counterNames) {
    const r = value.rows.find((item) => item?.name === name);
    if (!r || !['missing', 'decreased', 'jump', 'unmatched', 'stationary', 'measured', 'native'].includes(r.status)) return undefined;
    const row: ResultRow = { name, status: r.status };
    if (r.status === 'native' && r.excluded && ['reference', 'coverage', 'relay', 'scope', 'decreased', 'jump', 'unmatched'].includes(r.excluded)) {
      row.excluded = r.excluded;
    }
    if (['stationary', 'measured', 'native'].includes(r.status)) {
      const {
        elapsedSec, resolutionWh, nativeWh, homeyWh, skewSec,
      } = r;
      if (elapsedSec === undefined || !Number.isFinite(elapsedSec) || Math.abs(elapsedSec - (end - start) / 1000) > 10
        || resolutionWh === undefined || !Number.isFinite(resolutionWh) || resolutionWh <= 0 || resolutionWh > 8000
        || nativeWh === undefined || !Number.isFinite(nativeWh) || nativeWh < 0 || nativeWh > 1000000) return undefined;
      Object.assign(row, { elapsedSec, resolutionWh, nativeWh });
      if (r.status !== 'native') {
        if (name === 'consumed' || homeyWh === undefined || !Number.isFinite(homeyWh) || homeyWh < 0 || homeyWh > 1000000
          || skewSec === undefined || !Number.isFinite(skewSec) || skewSec < 0 || skewSec > 10
          || (r.status === 'stationary') !== (nativeWh === 0 || homeyWh === 0)) return undefined;
        Object.assign(row, { homeyWh, skewSec, differenceWh: nativeWh - homeyWh });
      }
    }
    rows.push(row);
  }
  return {
    start, end, state, rows,
  };
}

function history(device: any) {
  const stored = device.getStoreValue(storeKey);
  if (stored == null) return [];
  if (stored.version !== 1 || !Array.isArray(stored.entries) || stored.entries.length > limit) throw Error('history');
  return stored.entries.map((entry: CheckRecord) => {
    const safe = checked(entry);
    if (!safe) throw Error('history');
    return safe;
  }) as CheckRecord[];
}

export function recentChecks(device: any) {
  if (typeof device.getStoreValue !== 'function') return undefined;
  try {
    return history(device);
  } catch {
    return null;
  }
}

export function saveCheck(device: any, record: CheckRecord) {
  const write = async () => {
    try {
      const safe = checked(record);
      if (!safe) return false;
      const entries = [safe, ...history(device)].slice(0, limit);
      await device.setStoreValue(storeKey, { version: 1, entries });
      return true;
    } catch {
      return false;
    }
  };
  const pending = (writes.get(device) ?? Promise.resolve(true)).then(write, write);
  writes.set(device, pending);
  return pending;
}
