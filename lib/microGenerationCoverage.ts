import type { QuotaSampleContext } from './BaseEcoFlowDevice';
import { STREAM_LIVE_TTL_MS } from './StreamLiveReadings';

// A conservative limit for the tested 5 s full / partial / full sequence.
// This never extends the display deadline or authorises a partial total.
const MAX_ECHO_INTERVAL_MS = 10000;
// Pending measured segments only. Never carry a second input or a grid value
// forward. Discard all segments unless a new complete report confirms the route.
interface SingleChannel {
  input: 1 | 2;
  // The first direct sample after a component-only break is a new start.
  at?: number;
  watts: number;
  savedMs: number;
  savedWattMs: number;
  samples: number;
  ms: number;
  wattMs: number;
}

interface Complete {
  at: number;
  epoch: number;
  pv1: number;
  pv2: number;
  partial: boolean;
  echo: boolean;
  single?: SingleChannel;
}

export class MicroGenerationCoverage {
  private anchor?: Complete;
  private counts = {
    positiveReports: 0,
    subWattReports: 0,
    zeroReports: 0,
    partialReports: 0,
    // Count the packet shape even after the first interruption lost the anchor.
    directPositivePartials: 0,
    directZeroPartials: 0,
    componentOnlyPartials: 0,
    otherPartials: 0,
    partialNoAnchor: 0,
    partialExpired: 0,
    partialUnverified: 0,
    partialUnusable: 0,
    partialConflict: 0,
    partialEchoOnly: 0,
    inactiveZeroReports: 0,
    componentBreaks: 0,
    skippedLongSpans: 0,
    invalidReports: 0,
    interrupted: 0,
    confirmedEchoIntervals: 0,
    singleChannelReports: 0,
    singleChannelIntervals: 0,
    singleChannelMs: 0,
    intervals: 0,
    coveredMs: 0,
    energyAdvances: 0,
    wholeWhAdvances: 0,
    projectionAttempts: 0,
    projectionConfirmed: 0,
    roundedReadbacks: 0,
    roundedSkips: 0,
    projectionUnconfirmed: 0,
    projectionFailures: 0,
  };

  interrupt() {
    this.anchor = undefined;
    this.counts.interrupted++;
  }

  invalid() {
    this.counts.invalidReports++;
    this.interrupt();
  }

  // Count progress, never export household totals. A restored floor is not new generation.
  integrated(beforeWh: number, afterWh: number) {
    if (afterWh <= beforeWh) return;
    this.counts.energyAdvances++;
    if (Math.floor(afterWh) > Math.floor(beforeWh)) this.counts.wholeWhAdvances++;
  }

  projectionAttempt() {
    this.counts.projectionAttempts++;
  }

  skipRounded() {
    this.counts.roundedSkips++;
  }

  projectionReadback(matches: boolean, rounded = false) {
    if (matches && rounded) this.counts.roundedReadbacks++;
    this.counts[matches ? 'projectionConfirmed' : 'projectionUnconfirmed']++;
  }

  projectionFailure() {
    this.counts.projectionFailures++;
  }

  private matches(receipt: QuotaSampleContext, lastTs: number): boolean {
    const a = this.anchor;
    return !!a && lastTs === a.at && receipt.receivedAt > a.at
      && receipt.receivedAt - a.at <= MAX_ECHO_INTERVAL_MS
      && a.epoch === this.epoch(receipt);
  }

  // The driver has already checked the bound source, delivery flags and epoch.
  private epoch(receipt: QuotaSampleContext): number | undefined {
    if (receipt.source !== 'mqtt' || !receipt.sourceSn || receipt.mqttDelivery?.isCurrent?.() !== true) return undefined;
    return receipt.mqttDelivery.connectionEpoch;
  }

  private segment(s: SingleChannel, at: number, watts: number) {
    const dt = s.at === undefined ? 0 : at - s.at;
    // Short observed spans only. A long gap contributes no energy, even
    // when the same channel returns before the original total expires.
    if (dt > 0 && dt <= MAX_ECHO_INTERVAL_MS) {
      s.ms += dt;
      s.wattMs += dt * Math.min(s.watts, watts);
    } else if (dt > MAX_ECHO_INTERVAL_MS) this.counts.skippedLongSpans++;
    s.at = at;
    s.watts = watts;
    s.samples++;
  }

  // A voltage or current update alone supplies no power. Keep only measured
  // runs that already have two intermediate samples. Nothing crosses the cut,
  // and even the saved spans still require confirmation from a full receipt.
  private finishRun(s: SingleChannel) {
    if (s.samples >= 2) {
      s.savedMs += s.ms;
      s.savedWattMs += s.wattMs;
    }
    s.at = undefined;
    s.samples = 0;
    s.ms = 0;
    s.wattMs = 0;
  }

  partial(receipt: QuotaSampleContext, lastTs: number, pv1?: number, pv2?: number,
    direct = false, componentsOnly = false): boolean {
    this.counts.partialReports++;
    const one = (pv1 !== undefined) !== (pv2 !== undefined);
    if (componentsOnly) this.counts.componentOnlyPartials++;
    else if (one && direct) this.counts[(pv1 ?? pv2) === 0 ? 'directZeroPartials' : 'directPositivePartials']++;
    else this.counts.otherPartials++;

    const a = this.anchor;
    if (!a) this.counts.partialNoAnchor++;
    else if (lastTs !== a.at || this.epoch(receipt) !== a.epoch || receipt.receivedAt <= a.at) this.counts.partialUnverified++;
    else if (receipt.receivedAt - a.at > STREAM_LIVE_TTL_MS) this.counts.partialExpired++;
    else {
      // Never re-enable the unchanged echo path after a change or a cut.
      a.echo = (!a.partial || a.echo) && one && this.matches(receipt, lastTs)
        && (pv1 === undefined || a.pv1 === pv1) && (pv2 === undefined || a.pv2 === pv2);
      a.partial = true;
      const s = a.single;
      if (s && componentsOnly && pv1 === undefined && pv2 === undefined) {
        this.counts.componentBreaks++;
        this.finishRun(s);
        return true;
      }
      if (s && direct && one) {
        const reported = s.input === 1 ? pv1 : pv2;
        if (reported === undefined && (pv1 ?? pv2) === 0) {
          // The inactive input is still zero. This is not a sample of the
          // active input, and does not move its time or the full-report clock.
          this.counts.inactiveZeroReports++;
          return true;
        }
        if (reported !== undefined && reported > 0 && (s.at === undefined || receipt.receivedAt > s.at)) {
          this.counts.singleChannelReports++;
          this.segment(s, receipt.receivedAt, reported);
          return true;
        }
        this.counts.partialConflict++;
      } else if (a.echo && !s) {
        this.counts.partialEchoOnly++;
        return true;
      } else this.counts.partialUnusable++;
    }
    this.interrupt();
    return false;
  }

  complete(receipt: QuotaSampleContext, lastTs: number, pv1: number, pv2: number, interval: number,
    readOnly: boolean, direct = false) {
    const total = pv1 + pv2;
    this.counts[total === 0 ? 'zeroReports' : 'positiveReports']++;
    if (total > 0 && total < 1) this.counts.subWattReports++;
    const a = this.anchor;
    const epoch = this.epoch(receipt);
    let ms = readOnly ? 0 : interval;
    let watts = total;
    let input: 1 | 2 | undefined;
    if (direct && pv1 > 0 && pv2 === 0) input = 1;
    if (direct && pv2 > 0 && pv1 === 0) input = 2;
    const s = a?.single;
    if (a?.partial) {
      if (a.echo && ms > 0 && this.matches(receipt, lastTs) && a.pv1 === pv1 && a.pv2 === pv2) {
        this.counts.confirmedEchoIntervals++;
      } else if (s && s.input === input && ms > 0 && lastTs === a.at && a.epoch === epoch
        && receipt.receivedAt > (s.at ?? a.at) && receipt.receivedAt - a.at <= STREAM_LIVE_TTL_MS) {
        if (s.samples >= 2 && s.at !== undefined) {
          this.segment(s, receipt.receivedAt, total);
        }
        this.finishRun(s);
        ms = s.savedMs;
        if (ms) {
          watts = s.savedWattMs / ms;
          this.counts.singleChannelIntervals++;
          this.counts.singleChannelMs += ms;
        } else this.interrupt();
      } else {
        this.interrupt();
        ms = 0;
      }
    }
    const at = receipt.receivedAt;
    const single = input && {
      input, at, watts: total, samples: 0, ms: 0, wattMs: 0, savedMs: 0, savedWattMs: 0,
    };
    this.anchor = !readOnly && epoch !== undefined
      ? {
        at, pv1, pv2, epoch, partial: false, echo: false, single,
      } : undefined;
    if (ms > 0) {
      this.counts.intervals++;
      this.counts.coveredMs += ms;
    }
    return { ms, watts };
  }

  snapshot(readOnly: boolean, checkpointFailures: number) {
    const now = Date.now();
    return {
      ...this.counts,
      readOnly,
      checkpointFailures,
      awaitingConfirmation: !!this.anchor && now >= this.anchor.at && (
        (this.anchor.echo && now - this.anchor.at <= MAX_ECHO_INTERVAL_MS)
        || (!!(this.anchor.single?.samples || this.anchor.single?.savedMs) && now - this.anchor.at <= STREAM_LIVE_TTL_MS)
      ),
    };
  }
}

export function safeMicroCoverage(raw: any) {
  if (typeof raw?.readOnly !== 'boolean' || typeof raw.awaitingConfirmation !== 'boolean') return undefined;
  const view = new MicroGenerationCoverage().snapshot(raw.readOnly, 0);
  view.awaitingConfirmation = raw.awaitingConfirmation;
  for (const key of Object.keys(view) as (keyof typeof view)[]) {
    if (key === 'readOnly' || key === 'awaitingConfirmation') continue;
    const value = raw[key];
    if (!Number.isSafeInteger(value) || value < 0) return undefined;
    view[key] = value;
  }
  return view;
}
