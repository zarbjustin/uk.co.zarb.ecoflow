import { RecoveryTiming } from './recoveryTiming';
import { comparePower, idleBandW, powerDirection } from './stream5000PairDiagnostics';
import { localLifetimeMs } from './stream5000Continuity';

// Field availability on completed polls. These are observed gaps, not network outage durations.
class FieldHealth {
  readonly duration = new RecoveryTiming();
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
        this.duration.record(now - this.lostAt);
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

export type PollFailure = 'discovery' | 'busy' | 'timeout' | 'read' | 'empty';

export type PollStage = 'opening' | 'main' | 'closing';

// Preserve the public error code. Only a bounded stage can enter support data.
export class PollTimeout extends Error {
  constructor(readonly stage: PollStage) {
    super('timeout');
  }
}

export class BatteryHealth {
  private readonly power = new FieldHealth();
  private readonly soc = new FieldHealth();
  private last = 0;
  private readonly counts = {
    bothMissing: 0,
    powerMissingOnly: 0,
    socMissingOnly: 0,
    healthy: 0,
    clockBreaks: 0,
    discoveryFailures: 0,
    busyFailures: 0,
    timeoutFailures: 0,
    timeoutOpening: 0,
    timeoutMain: 0,
    timeoutClosing: 0,
    timeoutUnattributed: 0,
    readFailures: 0,
    emptyReplies: 0,
    batteryFieldsAbsent: 0,
  };

  clockBreak() {
    this.last = 0;
    this.interruptFields();
  }

  private interruptFields() {
    this.counts.clockBreaks += 1;
    this.power.interrupt();
    this.soc.interrupt();
  }

  update(now: number, power: boolean, soc: boolean, failure?: PollFailure, stage?: PollStage) {
    if (!Number.isSafeInteger(now) || now <= this.last) {
      this.interruptFields();
      return;
    }
    this.last = now;
    // Categorise only completed attempts. Neither skipped ticks nor cached reads vote.
    switch (failure) {
      case 'discovery': this.counts.discoveryFailures += 1; break;
      case 'busy': this.counts.busyFailures += 1; break;
      case 'timeout':
        this.counts.timeoutFailures += 1;
        if (stage === 'opening') this.counts.timeoutOpening++;
        else if (stage === 'main') this.counts.timeoutMain++;
        else if (stage === 'closing') this.counts.timeoutClosing++;
        else this.counts.timeoutUnattributed++;
        break;
      case 'read': this.counts.readFailures += 1; break;
      case 'empty': this.counts.emptyReplies += 1; break;
      default: if (!power && !soc) this.counts.batteryFieldsAbsent += 1;
    }
    if (power) this.counts[soc ? 'healthy' : 'socMissingOnly'] += 1;
    else this.counts[soc ? 'powerMissingOnly' : 'bothMissing'] += 1;
    this.power.update(now, power);
    this.soc.update(now, soc);
  }

  recovery() {
    return { power: this.power.duration.snapshot(), soc: this.soc.duration.snapshot() };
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
  private latestCloud = 0;
  private waitingAt?: number;
  private lowRun = 0;
  private previous?: Pick<Pair, 'localW' | 'cloudW'> & { closeLarge: boolean };
  private differenceRun = 0;
  private opposingSign = 0;
  private lastSign = 0;
  private readonly counts = {
    paired: 0,
    same: 0,
    oneIdle: 0,
    lowOpposite: 0,
    opposite: 0,
    oppositeAfterStep: 0,
    oppositeWithoutStep: 0,
    oppositeUnanchored: 0,
    oppositePersistedNext: 0,
    oppositeReversedNext: 0,
    oppositeResolvedNext: 0,
    oppositeIndeterminateNext: 0,
    oppositeInterrupted: 0,
    lowLocalDischarge: 0,
    longestLowRun: 0,
    difference100: 0,
    difference500: 0,
    sameDirection500: 0,
    sameDirection500LocalLarger: 0,
    sameDirection500CloudLarger: 0,
    sameDirection500StableUnder1s: 0,
    repeatedCloseLocalLarger: 0,
    repeatedCloseCloudLarger: 0,
    pairedLocalLater: 0,
    pairedCloudLater: 0,
    pairedSimultaneous: 0,
    // One episode ends on convergence or is censored by loss of continuity.
    // Only the third consecutive independent difference qualifies as sustained.
    resolvedSingle: 0,
    resolvedDouble: 0,
    cutShort: 0,
    sustainedRuns: 0,
    pairedUnder1s: 0,
    paired1To2s: 0,
    paired2To5s: 0,
    difference500Under1s: 0,
    difference500At1To2s: 0,
    difference500At2To5s: 0,
    difference500LocalLater: 0,
    difference500CloudLater: 0,
    difference500Simultaneous: 0,
    difference500AfterStep: 0,
    stepLocalOnly: 0,
    stepCloudOnly: 0,
    stepBoth: 0,
    difference500WithoutStep: 0,
    difference500Unanchored: 0,
    difference500NextUnder100: 0,
    difference500Next100To499: 0,
    difference500Next500: 0,
    difference500Interrupted: 0,
    longestDifference500Run: 0,
  };

  interrupt() {
    this.waitingAt = undefined;
    if (this.differenceRun) {
      this.counts.difference500Interrupted++;
      if (this.differenceRun < 3) this.counts.cutShort++;
    }
    if (this.opposingSign) this.counts.oppositeInterrupted++;
    this.opposingSign = 0;
    this.previous = undefined;
    this.differenceRun = 0;
    this.lowRun = 0;
  }

  // Two 9.9 s polls can fit inside the 20 s freshness interval. A
  // replacement of an unmatched poll still breaks the comparison sequence.
  awaiting(localAt: number) {
    if (localAt <= this.local) return;
    if (this.waitingAt !== undefined && localAt > this.waitingAt) this.interrupt();
    this.waitingAt = Math.max(this.waitingAt ?? 0, localAt);
  }

  observe(pair: Pair) {
    if (this.waitingAt !== undefined && pair.localAt < this.waitingAt) return;
    this.awaiting(pair.localAt);
    // Call only with a fresh comparePower result. A newer cloud packet for the
    // same local reading cannot turn that reading into another observation.
    // A later refresh of the same poll can also fall inside the next
    // poll's window. Consume its cloud receipt without moving either
    // timestamp of the last independent pair used for the age check.
    if (pair.localAt === this.local) this.latestCloud = Math.max(this.latestCloud, pair.cloudAt);
    if (pair.localAt <= this.local || pair.cloudAt <= this.latestCloud) return;
    this.waitingAt = undefined;
    this.latestCloud = pair.cloudAt;
    const kind = powerDirection(pair.localW, pair.cloudW);
    const sign = Math.sign(pair.localW);
    if (pair.localAt - this.local >= localLifetimeMs || pair.cloudAt - this.cloud >= localLifetimeMs) this.interrupt();
    if (kind !== 'lowOpposite' || this.lastSign !== sign) this.lowRun = 0;
    this.local = pair.localAt;
    this.cloud = pair.cloudAt;
    this.lastSign = sign;
    // Receipt skew describes timing, not the measurement time of either sensor.
    const gap = Math.abs(pair.localAt - pair.cloudAt);
    if (gap < 1000) this.counts.pairedUnder1s += 1;
    else if (gap < 2000) this.counts.paired1To2s += 1;
    else this.counts.paired2To5s += 1;
    this.counts.paired += 1;
    if (!gap) this.counts.pairedSimultaneous++;
    else this.counts[pair.localAt > pair.cloudAt ? 'pairedLocalLater' : 'pairedCloudLater']++;
    this.counts[kind] += 1;
    if (kind === 'lowOpposite') {
      this.lowRun += 1;
      this.counts.longestLowRun = Math.max(this.counts.longestLowRun, this.lowRun);
      if (sign < 0) this.counts.lowLocalDischarge += 1;
    }
    // A later independent comparison can show convergence, never which
    // instrument was correct. Leave the latest difference open until then.
    const difference = Math.abs(pair.deltaW);
    if (this.differenceRun) {
      if (difference < 100) this.counts.difference500NextUnder100++;
      else if (difference < 500) this.counts.difference500Next100To499++;
      else this.counts.difference500Next500++;
    }
    // Observe direction separately from magnitude. Two opposite readings
    // can describe reversed signs. Idle and low-power pairs are inconclusive.
    const { previous } = this;
    const localStep = previous && Math.abs(pair.localW - previous.localW) >= 500;
    const cloudStep = previous && Math.abs(pair.cloudW - previous.cloudW) >= 500;
    const step = localStep || cloudStep;
    if (this.opposingSign) {
      if (kind === 'opposite') {
        if (this.opposingSign === sign) this.counts.oppositePersistedNext++;
        else this.counts.oppositeReversedNext++;
      } else if (kind === 'same' && Math.abs(pair.localW) > idleBandW) this.counts.oppositeResolvedNext++;
      else this.counts.oppositeIndeterminateNext++;
    }
    this.opposingSign = kind === 'opposite' ? sign : 0;
    if (this.opposingSign) {
      if (!previous) this.counts.oppositeUnanchored++;
      else if (step) this.counts.oppositeAfterStep++;
      else this.counts.oppositeWithoutStep++;
    }
    if (difference >= 100) this.counts.difference100 += 1;
    if (difference >= 500) {
      this.counts.difference500 += 1;
      // A step may coincide with skew. Neither source proves the measurement time.
      if (!previous) this.counts.difference500Unanchored += 1;
      else if (step) {
        this.counts.difference500AfterStep += 1;
        if (localStep && cloudStep) this.counts.stepBoth++;
        else this.counts[localStep ? 'stepLocalOnly' : 'stepCloudOnly']++;
      } else this.counts.difference500WithoutStep += 1;
      this.differenceRun += 1;
      if (this.differenceRun === 3) this.counts.sustainedRuns++;
      this.counts.longestDifference500Run = Math.max(this.counts.longestDifference500Run, this.differenceRun);
      if (gap < 1000) this.counts.difference500Under1s += 1;
      else if (gap < 2000) this.counts.difference500At1To2s += 1;
      else this.counts.difference500At2To5s += 1;
      if (!gap) this.counts.difference500Simultaneous += 1;
      else this.counts[pair.localAt > pair.cloudAt ? 'difference500LocalLater' : 'difference500CloudLater'] += 1;
      if (kind === 'same') {
        this.counts.sameDirection500 += 1;
        // Discharge is signed. Compare magnitudes, without selecting a winner.
        const larger = Math.abs(pair.localW) > Math.abs(pair.cloudW);
        this.counts[larger ? 'sameDirection500LocalLarger' : 'sameDirection500CloudLarger']++;
        if (previous && !step && gap < 1000) {
          this.counts.sameDirection500StableUnder1s++;
          // Two consecutive, time-aligned observations on the same side of zero.
          // A sustained difference does not establish which source is accurate.
          if (previous.closeLarge
            && Math.sign(previous.localW) === sign && Math.sign(previous.cloudW) === sign) {
            this.counts[larger ? 'repeatedCloseLocalLarger' : 'repeatedCloseCloudLarger']++;
          }
        }
      }
    } else {
      if (this.differenceRun === 1) this.counts.resolvedSingle++;
      if (this.differenceRun === 2) this.counts.resolvedDouble++;
      this.differenceRun = 0;
    }
    this.previous = { localW: pair.localW, cloudW: pair.cloudW, closeLarge: gap < 1000 && difference >= 500 };
  }

  snapshot() {
    return { ...this.counts };
  }
}

// Each large difference can contribute to exactly one next-result bucket.
// Episodes and individual pairs have different denominators. An interrupted
// episode cannot masquerade as a quick recovery.
export function comparisonSummary(h: ReturnType<PairStudy['snapshot']>) {
  const total = h.difference500;
  const pending = total - h.difference500NextUnder100 - h.difference500Next100To499
    - h.difference500Next500 - h.difference500Interrupted;
  const openShort = total - h.difference500Next500 - h.resolvedSingle - h.resolvedDouble - h.cutShort - h.sustainedRuns;
  if (![0, 1].includes(pending) || openShort < 0 || openShort > pending
    || h.sameDirection500 !== h.sameDirection500LocalLarger + h.sameDirection500CloudLarger
    || h.sameDirection500 > Math.min(h.same, total)
    || h.repeatedCloseLocalLarger + h.repeatedCloseCloudLarger
      > Math.min(h.sameDirection500StableUnder1s, h.difference500Next500)
    || h.sameDirection500StableUnder1s > Math.min(h.sameDirection500, h.difference500WithoutStep, h.difference500Under1s)
    || total > h.paired || total !== h.difference500AfterStep + h.difference500WithoutStep + h.difference500Unanchored
    || total !== h.difference500LocalLater + h.difference500CloudLater + h.difference500Simultaneous
    || h.paired !== h.pairedLocalLater + h.pairedCloudLater + h.pairedSimultaneous
    || h.difference500LocalLater > h.pairedLocalLater || h.difference500CloudLater > h.pairedCloudLater
    || h.difference500Simultaneous > h.pairedSimultaneous || h.cutShort > h.difference500Interrupted
    || h.sustainedRuns * 2 + h.resolvedDouble > h.difference500Next500) return undefined;
  return {
    pairs: h.paired,
    total,
    pending,
    middle: h.difference500Next100To499,
    broken: h.difference500Interrupted,
    withoutStep: h.difference500WithoutStep,
    unanchored: h.difference500Unanchored,
    localLater: h.pairedLocalLater,
    cloudLater: h.pairedCloudLater,
    together: h.pairedSimultaneous,
    localLarge: h.difference500LocalLater,
    cloudLarge: h.difference500CloudLater,
    togetherLarge: h.difference500Simultaneous,
    single: h.resolvedSingle,
    double: h.resolvedDouble,
    cut: h.cutShort,
    sustained: h.sustainedRuns,
    longestRun: h.longestDifference500Run,
  };
}

// Evidence of server-side Energy Flow diagram responses only. No raw reading,
// timestamp, name, account or widget identifier crosses this boundary.
export type WidgetSource = 'local' | 'fallback' | 'missing';
const blankWidget = () => ({
  requests: 0,
  powerLocal: 0,
  powerFallback: 0,
  powerMissing: 0,
  socLocal: 0,
  socFallback: 0,
  socMissing: 0,
});
export class WidgetStudy {
  private readonly counts = blankWidget();

  record(power: WidgetSource, soc: WidgetSource) {
    this.counts.requests++;
    if (power === 'local') this.counts.powerLocal++;
    else if (power === 'fallback') this.counts.powerFallback++;
    else this.counts.powerMissing++;
    if (soc === 'local') this.counts.socLocal++;
    else if (soc === 'fallback') this.counts.socFallback++;
    else this.counts.socMissing++;
  }

  snapshot() {
    return { ...this.counts };
  }
}

export function widgetSummary(input: any) {
  try {
    if (!input) return null;
    const row = blankWidget();
    for (const key of Object.keys(row) as (keyof typeof row)[]) {
      const n = input[key];
      if (!Number.isSafeInteger(n) || n < 0) return null;
      row[key] = n;
    }
    return row.requests === row.powerLocal + row.powerFallback + row.powerMissing
      && row.requests === row.socLocal + row.socFallback + row.socMissing ? row : null;
  } catch {
    return null;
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
    // Older callers have neither marker. A partial or malformed pair cannot
    // establish continuity. Expose ordinals only, never the underlying route.
    const { deliverySession, monitorSession } = raw;
    if (deliverySession === undefined && monitorSession === undefined) return template;
    if (![deliverySession, monitorSession].every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
    return { ...template, deliverySession, monitorSession };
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
