import { comparePower, powerDirection } from './stream5000PairDiagnostics';
import { localLifetimeMs } from './stream5000Continuity';

// Field availability on completed polls. These are observed gaps, not network outage durations.
class FieldHealth {
  private seen = false;
  private lostAt = 0;
  losses = 0;
  returns = 0;
  maxMs = 0;

  interrupt() {
    this.seen = false;
    this.lostAt = 0;
  }

  update(now: number, present: boolean) {
    if (present) {
      if (this.lostAt) {
        this.returns += 1;
        this.maxMs = Math.max(this.maxMs, now - this.lostAt);
      }
      this.lostAt = 0;
      this.seen = true;
    } else if (this.seen && !this.lostAt) {
      this.losses += 1;
      this.lostAt = now;
    }
  }
}

export class BatteryHealth {
  private readonly power = new FieldHealth();
  private readonly soc = new FieldHealth();
  private last = 0;
  private readonly counts = {
    bothMissing: 0, powerMissingOnly: 0, socMissingOnly: 0, healthy: 0, clockBreaks: 0,
  };

  update(now: number, power: boolean, soc: boolean) {
    if (!Number.isSafeInteger(now) || now <= this.last) {
      this.counts.clockBreaks += 1;
      this.power.interrupt();
      this.soc.interrupt();
      return;
    }
    this.last = now;
    if (power) this.counts[soc ? 'healthy' : 'socMissingOnly'] += 1;
    else this.counts[soc ? 'powerMissingOnly' : 'bothMissing'] += 1;
    this.power.update(now, power);
    this.soc.update(now, soc);
  }

  snapshot() {
    return {
      ...this.counts,
      powerLosses: this.power.losses,
      powerReturns: this.power.returns,
      powerMaxMs: this.power.maxMs,
      socLosses: this.soc.losses,
      socReturns: this.soc.returns,
      socMaxMs: this.soc.maxMs,
    };
  }
}

// Diagnostic counts belong to one linked system and one delivery session. Never vote in Flows.
type Pair = NonNullable<ReturnType<typeof comparePower>>;
export class PairStudy {
  private local = 0;
  private cloud = 0;
  private lowRun = 0;
  private lastSign = 0;
  private readonly counts = {
    paired: 0,
    same: 0,
    oneIdle: 0,
    lowOpposite: 0,
    opposite: 0,
    lowLocalDischarge: 0,
    longestLowRun: 0,
    difference100: 0,
    difference500: 0,
    sameDirection500: 0,
  };

  interrupt() {
    this.lowRun = 0;
  }

  observe(pair: Pair) {
    // Call only with a fresh comparePower result. A newer cloud packet for the
    // same local reading cannot turn that reading into another observation.
    if (pair.localAt <= this.local || pair.cloudAt <= this.cloud) return;
    const kind = powerDirection(pair.localW, pair.cloudW);
    const sign = Math.sign(pair.localW);
    if (kind !== 'lowOpposite' || this.lastSign !== sign || pair.localAt - this.local >= localLifetimeMs
      || pair.cloudAt - this.cloud >= localLifetimeMs) this.interrupt();
    this.local = pair.localAt;
    this.cloud = pair.cloudAt;
    this.lastSign = sign;
    this.counts.paired += 1;
    this.counts[kind] += 1;
    if (kind === 'lowOpposite') {
      this.lowRun += 1;
      this.counts.longestLowRun = Math.max(this.counts.longestLowRun, this.lowRun);
      if (sign < 0) this.counts.lowLocalDischarge += 1;
    }
    if (Math.abs(pair.deltaW) >= 100) this.counts.difference100 += 1;
    if (Math.abs(pair.deltaW) >= 500) {
      this.counts.difference500 += 1;
      if (kind === 'same') this.counts.sameDirection500 += 1;
    }
  }

  snapshot() {
    return { ...this.counts };
  }
}

// Copy only known, bounded numeric fields. Never spread driver data into support output.
export function reliabilitySummary(device: any) {
  try {
    const raw = device.getBatteryReliability?.();
    if (!raw) return null;
    const template = { ...new PairStudy().snapshot(), ...new BatteryHealth().snapshot() };
    for (const key of Object.keys(template) as (keyof typeof template)[]) {
      const value = raw[key];
      if (!Number.isSafeInteger(value) || value < 0) return null;
      template[key] = value;
    }
    return template;
  } catch {
    return null;
  }
}

export function meterCondition(available: unknown, numericPower: unknown, origin: unknown) {
  if (typeof available !== 'boolean') return 'unknown';
  if (!available) return 'unavailable';
  if (typeof numericPower !== 'boolean') return 'unknown';
  if (!numericPower) return 'no_watts';
  if (origin === 'direct_ct1_active') return 'direct';
  if (origin === 'phase_relay_available' || origin === 'displaying_linked_watts') return 'relay';
  return 'unverified';
}
