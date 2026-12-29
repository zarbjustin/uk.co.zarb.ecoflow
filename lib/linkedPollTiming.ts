import type { PollStage } from './streamReliability';

export const linkedDeadlineMs = 8000;
const blank = () => ({
  attempts: 0, lastMs: 0, peakMs: 0, leftMs: 0,
});
type Fallback = 'app' | 'cloud' | 'none' | 'unknown';

// One study per bound monitor. Keep only timings, never addresses, targets or power.
// The production deadline is enforced separately, even if the event loop stalls.
export class LinkedPollTiming {
  private readonly stages = { opening: blank(), main: blank(), closing: blank() };
  private failure?: { stage: PollStage; fallback: Fallback; leftMs: number; spentMs: number };
  private pending = false;

  begin(first: PollStage) {
    const wall = Date.now();
    const mono = performance.now();
    let start = 0;
    let step = first;
    let ended = false;
    const complete = (next?: PollStage, timeout = false) => {
      if (ended) return;
      const elapsed = Math.max(start, Date.now() - wall, Math.round(performance.now() - mono));
      const row = this.stages[step];
      row.attempts++;
      row.lastMs = Math.min(elapsed - start, 60000);
      row.peakMs = Math.max(row.peakMs, row.lastMs);
      row.leftMs = Math.max(0, linkedDeadlineMs - start);
      if (timeout) {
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
      const source = read();
      if (source === 'app' || source === 'cloud' || source === 'none') this.failure.fallback = source;
    } catch { /* Failure remains unverified. */ }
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
