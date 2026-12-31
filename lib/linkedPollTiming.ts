import {
  RecoveryTiming, safeWire, wirePhases, type WirePhase,
} from './recoveryTiming';
import type { PollStage } from './streamReliability';

export const linkedDeadlineMs = 8000;
const blank = () => ({
  attempts: 0, lastMs: 0, peakMs: 0, leftMs: 0,
});
type Fallback = 'app' | 'cloud' | 'none' | 'unknown';

const sources = () => ({
  app: 0, cloud: 0, none: 0, unknown: 0,
});
function known(key: unknown): Fallback {
  return key === 'app' || key === 'cloud' || key === 'none' ? key : 'unknown';
}

// One study per bound monitor. Keep only timings, never addresses, targets or power.
// The production deadline is enforced separately, even if the event loop stalls.
export class LinkedPollTiming {
  private readonly stages = { opening: blank(), main: blank(), closing: blank() };
  private failure?: { stage: PollStage; fallback: Fallback; leftMs: number; spentMs: number };
  private pending = false;
  private readonly durations = { opening: new RecoveryTiming(), main: new RecoveryTiming(), closing: new RecoveryTiming() };
  private readonly timeouts = {
    opening: 0, main: 0, closing: 0, sharedDeadline: 0, budgetUsedBeforeMain: 0, mainUnderHalfBudget: 0, closingUnderSecond: 0,
  };

  private readonly missingPower = {
    missing: 0, beforeRoute: 0, expired: 0, clock: 0, invalid: 0, unknown: 0,
  };

  private readonly power = sources();
  private readonly soc = sources();

  private readonly wire = Object.fromEntries(wirePhases.map((key) => [key, {
    count: 0, slow: 0, exceptions: 0, failed: 0, timedOut: 0, elapsedMs: 0,
  }]));

  recordRequest(key: WirePhase, elapsed: number, outcome: 'ok' | 'failed' | 'timeout' | 'exception') {
    const row = this.wire[key];
    if (!Number.isSafeInteger(elapsed) || elapsed < 0) return;
    row.count++;
    row.elapsedMs += elapsed;
    if (elapsed >= 1000) row.slow++;
    if (outcome === 'exception') row.exceptions++;
    if (outcome === 'timeout') row.timedOut++;
    if (outcome === 'timeout' || outcome === 'failed') row.failed++;
  }

  begin(first: PollStage) {
    // A missed post-poll callback must never attribute an older timeout
    // to a later successful read. The unknown vote is already recorded.
    this.pending = false;
    const wall = Date.now();
    const mono = performance.now();
    let start = 0;
    let step = first;
    let ended = false;
    const complete = (next?: PollStage, timeout = false, deadline = false) => {
      if (ended) return;
      const elapsed = Math.max(start, Date.now() - wall, Math.round(performance.now() - mono));
      const row = this.stages[step];
      row.attempts++;
      this.durations[step].record(elapsed - start);
      row.lastMs = Math.min(elapsed - start, 60000);
      row.peakMs = Math.max(row.peakMs, row.lastMs);
      row.leftMs = Math.max(0, linkedDeadlineMs - start);
      if (timeout) {
        this.timeouts[step]++;
        if (deadline) this.timeouts.sharedDeadline++;
        if (step === 'main' && start > 0) this.timeouts.budgetUsedBeforeMain++;
        if (step === 'main' && row.leftMs < linkedDeadlineMs / 2) this.timeouts.mainUnderHalfBudget++;
        if (step === 'closing' && row.leftMs < 1000) this.timeouts.closingUnderSecond++;
        this.power.unknown++;
        this.soc.unknown++;
        this.failure = {
          stage: step, fallback: 'unknown', leftMs: row.leftMs, spentMs: row.lastMs,
        };
        this.pending = true;
      }
      if (!next) ended = true;
      else {
        start = elapsed;
        step = next;
      }
    };
    return complete;
  }

  // Called after LocalMonitor applied the failure. Use the same display selection
  // and route guards as the widget, once. Never retry or poll on behalf of a view.
  recordFallback(read: () => unknown) {
    if (!this.pending || !this.failure) return;
    this.pending = false;
    try {
      const value = read();
      const row = value && typeof value === 'object' ? value as { power?: unknown; soc?: unknown; reason?: unknown } : undefined;
      const power = known(row ? row.power : value);
      const soc = known(row?.soc);
      if (power === 'none') {
        const reason = row?.reason;
        if (reason === 'missing' || reason === 'beforeRoute' || reason === 'expired' || reason === 'clock' || reason === 'invalid') {
          this.missingPower[reason]++;
        } else this.missingPower.unknown++;
      }
      this.failure.fallback = power;
      this.power.unknown--;
      this.power[power]++;
      this.soc.unknown--;
      this.soc[soc]++;
    } catch { /* Failure remains unverified. */ }
  }

  recovery() {
    return {
      wire: safeWire(this.wire),
      opening: this.durations.opening.snapshot(),
      main: this.durations.main.snapshot(),
      closing: this.durations.closing.snapshot(),
      timeouts: { ...this.timeouts },
      powerFallback: { ...this.power },
      missingPower: { ...this.missingPower },
      socFallback: { ...this.soc },
    };
  }

  snapshot() {
    const { opening, main, closing } = this.stages;
    return {
      opening: { ...opening },
      main: { ...main },
      closing: { ...closing },
      failure: this.failure && { ...this.failure },
    };
  }
}
