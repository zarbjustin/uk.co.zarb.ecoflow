import { counterNames, type CounterName } from './stream5000LocalComparison';
import type { BatteryInterval, ResultRow } from './stream5000CounterComparison';

// Local midnight is a calendar boundary. Fixed 24 hour offsets lose an hour at DST.
export function localDay(now: number, zone: string) {
  if (!zone || !Number.isSafeInteger(now) || now <= 0) throw Error('clock');
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const date = (ms: number) => {
    const p = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, value]));
    return `${p.year}-${p.month}-${p.day}`;
  };
  const day = date(now);
  const boundary = (lo: number, hi: number, after: boolean) => {
    while (hi - lo > 1) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (after ? date(mid) <= day : date(mid) < day) lo = mid;
      else hi = mid;
    }
    return hi;
  };
  return { day, start: boundary(now - 36 * 3600000, now, false), end: boundary(now, now + 36 * 3600000, true) };
}

type GridSource = 'direct' | 'relay';
export type GridEvidence = {
  epoch: object; direct: number; relay: number; at: number;
  meter?: { at: number; scope: object; imported: number; exported: number };
};

// Only count adjacent observations of the same published source on the existing
// 1 s projection timer. Clock corrections, transitions and stalls are not coverage.
export class GridCoverage {
  private scope?: object;
  private host?: string;
  private previous?: GridSource;
  private point?: GridEvidence;

  observe(host: string | null, scope: object, source: GridSource | undefined, at: number) {
    if (!host || !Number.isSafeInteger(at) || at <= 0) {
      this.point = undefined;
      return;
    }
    const prior = this.point;
    if (!prior || this.host !== host || this.scope !== scope || at < prior.at) {
      this.point = {
        epoch: {}, direct: 0, relay: 0, at,
      };
    } else {
      const dt = at - prior.at;
      if (dt <= 2000 && source && source === this.previous) prior[source] += dt;
      prior.at = at;
    }
    this.host = host;
    this.scope = scope;
    this.previous = source;
  }

  read(host: string, now: number, scope?: object) {
    if (!this.point || (scope && scope !== this.scope) || host !== this.host || now < this.point.at || now - this.point.at > 2000) return undefined;
    return { ...this.point };
  }
}

type Segment = BatteryInterval & { checkedAt: number };
type Bucket = {
  name: CounterName; coveredMs: number; nativeWh: number;
  comparedMs: number; comparedNativeWh: number; homeyWh: number; differenceWh: number;
};

// Volatile per-device aggregates of successful, voluntary comparison windows.
// An app restart starts empty. No raw samples, group IDs or baselines in the UI.
export class DailyEnergyReport {
  private key = '';
  private last = 0;
  private direct = 0;
  private relay = 0;
  private readonly totals = new Map<CounterName, Bucket>();
  private edges = new Map<CounterName, number>();

  record(first: Segment, last: Segment, rows: ResultRow[], zone: string) {
    const { day, start } = localDay(last.checkedAt, zone);
    const key = JSON.stringify([zone, day, last.scope, last.firmware]);
    if (key !== this.key) {
      this.totals.clear();
      this.edges.clear();
      this.key = key;
      this.last = 0;
      this.direct = 0;
      this.relay = 0;
    }
    if (first.scope !== last.scope || first.firmware !== last.firmware || first.checkedAt < start
      || first.at < start || first.checkedAt < this.last || last.checkedAt <= first.checkedAt) return undefined;

    const a = first.grid;
    const b = last.grid;
    if (a && b && a.epoch && a.at <= first.checkedAt && a.epoch === b.epoch && a.at >= Math.max(this.last, start) && b.at <= last.checkedAt) {
      const direct = b.direct - a.direct;
      const relay = b.relay - a.relay;
      if (direct >= 0 && relay >= 0 && direct + relay <= b.at - a.at) {
        this.direct += direct;
        this.relay += relay;
      }
    }
    this.last = last.checkedAt;
    for (const row of rows) {
      const {
        name, nativeWh, homeyWh, differenceWh,
      } = row;
      const from = first.counters[name]?.at;
      const to = last.counters[name]?.at;
      if (!from || !to || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from > first.checkedAt
        || from < Math.max(start, this.edges.get(name) ?? 0) || to <= from || to > last.checkedAt
        || nativeWh === undefined || !Number.isFinite(nativeWh) || nativeWh < 0) continue;
      const total = this.totals.get(name) ?? {
        name, coveredMs: 0, nativeWh: 0, comparedMs: 0, comparedNativeWh: 0, homeyWh: 0, differenceWh: 0,
      };
      this.edges.set(name, to);
      total.nativeWh += nativeWh;
      total.coveredMs += to - from;
      if (homeyWh !== undefined && differenceWh !== undefined && Number.isFinite(differenceWh)
        && Number.isFinite(homeyWh) && homeyWh >= 0) {
        total.comparedMs += to - from;
        total.comparedNativeWh += nativeWh;
        total.homeyWh += homeyWh;
        total.differenceWh += differenceWh;
      }
      this.totals.set(name, total);
    }
    const elapsedMs = last.checkedAt - start;
    return {
      day,
      elapsedMs,
      directMs: this.direct,
      relayMs: this.relay,
      unknownMs: elapsedMs - this.direct - this.relay,
      rows: counterNames.map((name) => {
        const total = this.totals.get(name);
        return {
          name,
          missingMs: elapsedMs - (total?.coveredMs ?? 0),
          observedMs: total?.coveredMs ?? 0,
          nativeWh: total?.nativeWh ?? null,
          comparedMs: total?.comparedMs ?? 0,
          comparedNativeWh: total?.comparedMs ? total.comparedNativeWh : null,
          homeyWh: total?.comparedMs ? total.homeyWh : null,
          differenceWh: total?.comparedMs ? total.differenceWh : null,
        };
      }),
    };
  }
}
