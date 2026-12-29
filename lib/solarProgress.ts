// Volatile, observational timestamps only. This class never owns a baseline or
// a timer. A partial frame, a repeated poll and a write promise are not proof.
export class SolarProgress {
  private receipt = 0;
  private credited = 0;
  private duration = 0;
  private confirmed = 0;
  private failed = false;
  private rounded = false;
  private watts?: number;

  accepted(at: number, watts: number, duration = 0) {
    if (!Number.isSafeInteger(at) || at <= 0 || !Number.isFinite(watts) || watts < 0) return;
    this.receipt = at;
    this.watts = watts;
    if (Number.isFinite(duration) && duration > 0) {
      this.credited = at;
      this.duration = Math.round(duration);
    }
  }

  readback(target: number, actual: unknown, now = Date.now()) {
    this.rounded = actual !== target && actual === Math.round(target * 1000) / 1000;
    this.failed = actual !== target && !this.rounded;
    if (!this.failed && !this.rounded) this.confirmed = now;
  }

  // Keep a separate write/readback failure even if live watts later expire.
  snapshot(now: number, ttl: number, reason?: string) {
    const age = (at: number) => (at > 0 && now >= at ? Math.floor((now - at) / 1000) : null);
    const live = this.receipt && now >= this.receipt && now - this.receipt < ttl;
    let status = 'waiting';
    if (this.receipt && !live) status = 'expired';
    if (live) {
      if (this.watts === 0) status = 'zero';
      else if (this.credited !== this.receipt) status = 'anchor';
      else status = this.rounded ? 'precision' : 'generating';
    }
    return {
      status: reason || status,
      receiptSec: age(this.receipt),
      creditSec: age(this.credited),
      durationMs: this.duration || null,
      confirmedSec: age(this.confirmed),
      failed: this.failed,
    };
  }
}

// A failed diagnostic read must never change publication or prompt a retry.
export function observeProjection(progress: SolarProgress, device: any, target: number) {
  try {
    progress.readback(target, device.getCapabilityValue('meter_power'));
  } catch {
    progress.readback(target, null);
  }
}
