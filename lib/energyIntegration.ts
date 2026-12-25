'use strict';

/**
 * Monotonic energy helpers. Native counters remain authoritative once observed;
 * otherwise accepted power receipts provide local estimates, never downtime fill.
 */

/** Maximum sample gap to integrate over; longer gaps (downtime, clock jumps) are ignored. */
export const MAX_GAP_MS = 60 * 60 * 1000; // 1 hour

/**
 * Decide how to account battery energy for a quota sample, avoiding the
 * cross-mode double-count (device `accu*Energy` counters vs REST power
 * integration). Once counters have EVER been seen (`countersAvailable`) they are
 * authoritative and power is never integrated again.
 *  - 'counter'   → this sample carries counters; advance from them.
 *  - 'skip'      → counters are the source but this sample has none; do nothing.
 *  - 'integrate' → counters never seen; integrate power as the fallback.
 */
export function batteryEnergyMode(hasCounters: boolean, countersAvailable: boolean): 'counter' | 'skip' | 'integrate' {
  if (hasCounters) return 'counter';
  if (countersAvailable) return 'skip';
  return 'integrate';
}

/**
 * Retry only a known cumulative floor on an existing maintenance tick. Homey
 * can round to whole Wh. Never replace a newer tile, treat a malformed value
 * as a gap or turn default zero into evidence of a measured zero.
 */
export function needsCounterRecovery(tileKWh: unknown, totalWh: number, knownZero: boolean): boolean {
  if (!Number.isFinite(totalWh) || totalWh < 0 || (totalWh === 0 && !knownZero)) return false;
  if (tileKWh == null) return true;
  return typeof tileKWh === 'number' && tileKWh >= 0 && tileKWh < totalWh / 1000
    && tileKWh !== Math.round(totalWh) / 1000;
}

/** A restored tile can arrive after the first checkpoint read. Never turn
 * Homey's whole-Wh rounding or a floating point round-trip into new energy. */
export function higherCounterWh(tileKWh: unknown, totalWh: number): number | undefined {
  if (typeof tileKWh !== 'number' || !Number.isFinite(tileKWh * 1000)
    || !Number.isFinite(totalWh) || totalWh < 0 || tileKWh <= totalWh / 1000
    || tileKWh === Math.round(totalWh) / 1000) return undefined;
  const wh = tileKWh * 1000;
  return wh > totalWh ? wh : undefined;
}

function validInterval(powerW: number, dtMs: number): boolean {
  return Number.isFinite(powerW) && Number.isFinite(dtMs) && dtMs > 0 && dtMs <= MAX_GAP_MS;
}

export interface SignedTotals {
  /** Energy accumulated while power was positive (import / charge), in Wh. */
  posWh: number;
  /** Energy accumulated while power was negative (export / discharge), in Wh. */
  negWh: number;
}

export interface TimedSignedTotals extends SignedTotals {
  /** Timestamp of the most recent valid power sample. Runtime-only; never persisted. */
  lastSampleAt: number;
}

/** Numeric/enum-only accounting evidence; no device identity or credentials. */
export interface EnergyAccountingDiagnostic {
  source: 'waiting' | 'device_counters' | 'integrated_power';
  samples: number;
  skippedSamples: number;
  ignoredGaps: number;
  counterResets: number;
  counterDecreasePolicy?: 'hold_high_watermark';
  chargedCounterAmbiguous?: boolean;
  dischargedCounterAmbiguous?: boolean;
  chargedCounterHistoryIncomplete?: boolean;
  dischargedCounterHistoryIncomplete?: boolean;
  chargedCounterSeen: boolean;
  dischargedCounterSeen: boolean;
  lastSampleAgeSec: number | null;
  chargedKWh: number | null;
  dischargedKWh: number | null;
  checkpoint?: { pending: boolean; writing: boolean; failures: number };
}

/**
 * Integrate a signed power sample into two monotonic buckets:
 *  - positive power → `posWh` (e.g. grid import, battery charge)
 *  - negative power → `negWh` (e.g. grid export, battery discharge)
 */
export function integrateSignedPower(prev: SignedTotals, powerW: number, dtMs: number): SignedTotals {
  if (!validInterval(powerW, dtMs)) return { posWh: prev.posWh, negWh: prev.negWh };
  const wh = (Math.abs(powerW) * dtMs) / 3_600_000;
  if (!Number.isFinite((powerW >= 0 ? prev.posWh : prev.negWh) + wh)) {
    return { posWh: prev.posWh, negWh: prev.negWh };
  }
  return powerW >= 0
    ? { posWh: prev.posWh + wh, negWh: prev.negWh }
    : { posWh: prev.posWh, negWh: prev.negWh + wh };
}

/**
 * Integrate a timestamped signed-power sample and always re-anchor after a long
 * gap or backwards clock adjustment. The first sample establishes the anchor
 * without inventing energy for time before the app observed the device.
 */
export function integrateTimedSignedPower(
  prev: TimedSignedTotals,
  powerW: number,
  sampleAt: number,
): TimedSignedTotals {
  if (!Number.isFinite(powerW) || !Number.isFinite(sampleAt) || sampleAt <= 0) return { ...prev };
  if (prev.lastSampleAt <= 0 || sampleAt < prev.lastSampleAt) {
    return { ...prev, lastSampleAt: sampleAt };
  }
  if (sampleAt === prev.lastSampleAt) return { ...prev };
  const next = integrateSignedPower(prev, powerW, sampleAt - prev.lastSampleAt);
  return { ...next, lastSampleAt: sampleAt };
}

/**
 * Integrate a one-directional (always non-negative) power sample, e.g. solar
 * generation. Negative/zero power and invalid intervals add nothing.
 */
export function integratePositivePower(prevWh: number, powerW: number, dtMs: number): number {
  if (!validInterval(powerW, dtMs) || powerW <= 0) return prevWh;
  const total = prevWh + (powerW * dtMs) / 3_600_000;
  return Number.isFinite(total) ? total : prevWh;
}

/**
 * Track a same-source cumulative counter without inventing reset authority.
 * A lower raw value could be delayed data OR a genuine reset: neither receipt
 * order nor a reported zero distinguishes them. Hold the high watermark and
 * publish no energy from the ambiguous range. A genuine reset can therefore
 * undercount until it exceeds that watermark; never substitute integrated power.
 *
 * @param prevTotalWh  the monotonic total so far (Wh)
 * @param lastRawWh    the previous raw counter value, or undefined on first call
 * @param rawWh        the current raw counter value (Wh)
 */
export function followResettableCounter(
  prevTotalWh: number,
  lastRawWh: number | undefined,
  rawWh: number,
): { totalWh: number; lastRawWh: number } {
  if (!Number.isFinite(rawWh) || rawWh < 0) {
    return { totalWh: prevTotalWh, lastRawWh: lastRawWh ?? 0 };
  }
  if (lastRawWh === undefined) {
    return { totalWh: prevTotalWh, lastRawWh: rawWh };
  }
  if (rawWh < lastRawWh) return { totalWh: prevTotalWh, lastRawWh };
  const totalWh = prevTotalWh + (rawWh - lastRawWh);
  if (!Number.isFinite(totalWh)) return { totalWh: prevTotalWh, lastRawWh };
  return { totalWh, lastRawWh: rawWh };
}
