import { SYSTEM_POWER_SANITY_MAX_W } from './streamAc5000Mapping';

export type Totals = {
  chargedWh: number; dischargedWh: number; lastAt: number;
  generation: number; failures: number; gaps: number; skipped: number; coveredMs: number;
};

type Power = { value: number; receivedAt: number };
type Gap = 'missing' | 'invalid' | 'skew' | 'repeated' | 'rollback' | 'session' | 'coverage' | 'jump' | 'interrupted';
type Edge = { at: number; totals?: Totals; reason?: Gap };
const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validWh = (n: number) => Number.isFinite(n) && n >= 0;
export const localLifetimeMs = 20000;

function comparable(a: Edge, b: Edge): Gap | { dt: number; input: number; output: number } {
  const first = a.totals;
  const last = b.totals;
  if (!first || !last) return b.reason ?? a.reason ?? 'missing';
  if (first.generation !== last.generation) return 'session';
  const overlap = Math.min(b.at, last.lastAt) - Math.max(a.at, first.lastAt);
  const dt = last.lastAt - first.lastAt;
  const input = last.chargedWh - first.chargedWh;
  const output = last.dischargedWh - first.dischargedWh;
  // Close endpoints alone can still describe two almost disjoint windows.
  if (dt <= 0 || dt >= localLifetimeMs || 2 * overlap <= Math.max(dt, b.at - a.at)
    || last.coveredMs - first.coveredMs !== dt) return 'coverage';
  if (input < 0 || output < 0 || input + output > (SYSTEM_POWER_SANITY_MAX_W * dt) / 3600000 + 1e-6) return 'jump';
  if (first.failures !== last.failures || first.gaps !== last.gaps || first.skipped !== last.skipped) return 'interrupted';
  return { dt, input, output };
}

/** One verified binding, one session. No persistence, Energy writes or gap filling. */
export class ContinuityStudy {
  private previous?: Edge;
  private watermark?: Totals;
  private readonly unmatchedByReason: Partial<Record<Gap, number>> = {};
  // Reconciliation is intentionally stricter than the coverage study. Report
  // residuals only when both endpoints share the identical observed clock.
  private readonly aligned = {
    alignedMs: 0,
    alignedIntervals: 0,
    offsetIntervals: 0,
    localChargeWh: 0,
    localDischargeWh: 0,
    ledgerChargeWh: 0,
    ledgerDischargeWh: 0,
  };

  private missingSamples = 0;
  private latestPoll = 0;
  private latestReceipt = 0;
  private readonly counts = {
    pairedMs: 0,
    homeyMs: 0,
    unmatchedMs: 0,
    breaks: 0,
    localInWh: 0,
    localOutWh: 0,
    homeyInWh: 0,
    homeyOutWh: 0,
    unmatchedInWh: 0,
    unmatchedOutWh: 0,
  };

  interrupt() {
    if (this.previous) this.counts.breaks += 1;
    this.previous = undefined;
  }

  private endpoint(t: Totals | undefined, at: number, now: number): Edge {
    if (!t) return { at, reason: 'missing' };
    if (!validWh(t.chargedWh) || !validWh(t.dischargedWh)
      || ![t.lastAt, t.generation, t.failures, t.gaps, t.skipped, t.coveredMs].every(valid)
      || !t.lastAt || t.lastAt > now) return { at, reason: 'invalid' };
    if (Math.abs(t.lastAt - at) >= 5000) return { at, reason: 'skew' };
    const next = { ...t };
    // A rollback and rebound must not appear as a second charge or discharge.
    const last = this.watermark;
    if (last && next.lastAt === last.lastAt) return { at, reason: 'repeated' };
    if (last && (next.generation < last.generation || next.lastAt < last.lastAt || next.coveredMs < last.coveredMs
      || next.chargedWh < last.chargedWh || next.dischargedWh < last.dischargedWh
      || next.skipped < last.skipped || next.gaps < last.gaps || next.failures < last.failures)) return { at, reason: 'rollback' };
    this.watermark = next;
    return { at, totals: next };
  }

  sample(now: number, local?: Power, totals?: Totals) {
    const { previous, counts } = this;
    this.previous = undefined;
    const forward = valid(now) && now > this.latestPoll;
    if (forward) this.latestPoll = now;
    if (!forward || !local || !valid(local.receivedAt) || local.receivedAt <= this.latestReceipt
      || local.receivedAt > now || now - local.receivedAt >= localLifetimeMs
      || !Number.isFinite(local.value) || Math.abs(local.value) > SYSTEM_POWER_SANITY_MAX_W) {
      this.missingSamples += 1;
      if (previous) counts.breaks += 1;
      return;
    }
    this.latestReceipt = local.receivedAt;
    const edge = this.endpoint(totals, local.receivedAt, now);
    this.previous = edge;
    if (!previous) return;
    const dt = edge.at - previous.at;
    if (dt >= localLifetimeMs) {
      counts.breaks += 1;
      return;
    }
    // Match the existing integral's right endpoint rule. Never subtract one direction from the other.
    const wh = (Math.abs(local.value) * dt) / 3600000;
    const pair = comparable(previous, edge);
    if (typeof pair !== 'string') {
      if (previous.totals?.lastAt === previous.at && edge.totals?.lastAt === edge.at) {
        this.aligned.alignedMs += dt;
        this.aligned.alignedIntervals += 1;
        this.aligned[local.value >= 0 ? 'localChargeWh' : 'localDischargeWh'] += wh;
        this.aligned.ledgerChargeWh += pair.input;
        this.aligned.ledgerDischargeWh += pair.output;
      } else {
        this.aligned.offsetIntervals += 1;
      }
      counts.pairedMs += dt;
      counts.homeyMs += pair.dt;
      counts[local.value >= 0 ? 'localInWh' : 'localOutWh'] += wh;
      counts.homeyInWh += pair.input;
      counts.homeyOutWh += pair.output;
    } else {
      this.unmatchedByReason[pair] = (this.unmatchedByReason[pair] ?? 0) + dt;
      counts.unmatchedMs += dt;
      counts[local.value >= 0 ? 'unmatchedInWh' : 'unmatchedOutWh'] += wh;
    }
  }

  // Missing local polls have no defensible duration. Report them separately
  // from local intervals whose corresponding Homey counter window was rejected.
  coverage() {
    return { missingSamples: this.missingSamples, unmatchedByReason: { ...this.unmatchedByReason } };
  }

  reconciliation() {
    const a = this.aligned;
    return {
      alignedMs: a.alignedMs,
      alignedIntervals: a.alignedIntervals,
      offsetIntervals: a.offsetIntervals,
      chargeResidualWh: a.alignedIntervals ? a.localChargeWh - a.ledgerChargeWh : null,
      dischargeResidualWh: a.alignedIntervals ? a.localDischargeWh - a.ledgerDischargeWh : null,
    };
  }

  summary() {
    return { ...this.counts };
  }
}
