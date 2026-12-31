import { randomInt } from 'crypto';
import { DUAL_CT_LIVE_INTERVAL_MS } from './dualCtLiveDelivery';

// Independent of what Homey displays. One in-memory series per single-phase
// feed, spanning socket retries. No dates, power readings or device identity.
const empty = () => ({
  series: 0,
  anchors: 0,
  intervals: 0,
  spanMs: 0,
  coveredMs: 0,
  uncoveredMs: 0,
  longestGapMs: 0,
  deliveryGaps: 0,
  socketChanges: 0,
  sequenceResets: 0,
  clockBreaks: 0,
  backpressure: 0,
  tailMs: 0,
});
type Coverage = ReturnType<typeof empty>;
const keys = Object.keys(empty()) as (keyof Coverage)[];
export function checkedIntervalCoverage(input: unknown) {
  if (!input || typeof input !== 'object') return undefined;
  const row = empty();
  for (const key of keys) {
    const n = (input as Coverage)[key];
    if (!Number.isSafeInteger(n) || n < 0) return undefined;
    row[key] = n;
  }
  if (!row.series || row.series >= 2 ** 32 || !row.anchors
    || row.spanMs !== row.coveredMs + row.uncoveredMs
    || row.longestGapMs > row.uncoveredMs || (row.longestGapMs === 0) !== (row.uncoveredMs === 0)
    || row.uncoveredMs > (row.anchors - 1) * row.longestGapMs
    || row.coveredMs < row.intervals || row.coveredMs > row.intervals * (DUAL_CT_LIVE_INTERVAL_MS - 1)) return undefined;
  return row;
}

export class DualCtIntervalCoverage {
  private data = empty();
  private last?: number;

  record(status: string, at: number, ms: number): void {
    const row = this.data;
    // A rejection can arrive during an earlier async checkpoint write. Only
    // ordered session evidence advances the interval timeline.
    switch (status) {
      case 'delivery_gap': row.deliveryGaps++; return;
      case 'connection_changed': row.socketChanges++; return;
      case 'sequence_reset': row.sequenceResets++; return;
      case 'clock_reset':
      case 'clock_discontinuity': row.clockBreaks++; return;
      case 'backpressure': row.backpressure++; return;
      case 'anchor':
      case 'gap':
      case 'eligible_interval': break;
      default: return;
    }
    const elapsed = this.last === undefined ? 0 : at - this.last;
    const committed = status === 'eligible_interval';
    if (!Number.isSafeInteger(at) || at <= 0 || elapsed < 0
      || (committed && (ms !== elapsed || ms <= 0 || ms >= DUAL_CT_LIVE_INTERVAL_MS))
      || (status === 'gap' && ms !== elapsed)) {
      // Never stitch a new clock or an unobserved baseline onto old totals.
      this.last = undefined;
      this.data = empty();
      return;
    }
    if (!row.series) row.series = randomInt(1, 2 ** 32);
    row.spanMs += elapsed;
    if (committed) {
      row.intervals++;
      row.coveredMs += elapsed;
    } else {
      row.anchors++;
      row.uncoveredMs += elapsed;
      row.longestGapMs = Math.max(elapsed, row.longestGapMs);
    }
    this.last = at;
  }

  snapshot(now = Date.now()) {
    if (this.last === undefined || !Number.isSafeInteger(now) || now < this.last) return undefined;
    return checkedIntervalCoverage({ ...this.data, tailMs: now - this.last });
  }
}
