import type { QuotaSampleContext } from './BaseEcoFlowDevice';
import { STREAM_LIVE_TTL_MS } from './StreamLiveReadings';

// A conservative limit for the tested 5 s full / partial / full sequence.
// This never extends the display deadline or authorises a partial total.
const MAX_ECHO_INTERVAL_MS = 10000;
// Pending measured segments only. Never carry a second input or a grid value
// forward. Discard all segments unless a new complete report confirms the route.
interface SingleChannel {
  input: 1 | 2;
  at: number;
  watts: number;
  samples: number;
  ms: number;
  wattMs: number;
}

interface Complete {
  at: number;
  epoch: number;
  pv1: number;
  pv2: number;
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
    const dt = at - s.at;
    // Short observed spans only. A long gap contributes no energy, even
    // when the same channel returns before the original total expires.
    if (dt > 0 && dt <= MAX_ECHO_INTERVAL_MS) {
      s.ms += dt;
      s.wattMs += dt * Math.min(s.watts, watts);
    }
    s.at = at;
    s.watts = watts;
    s.samples++;
  }

  partial(receipt: QuotaSampleContext, lastTs: number, pv1?: number, pv2?: number, direct = false): boolean {
    this.counts.partialReports++;
    const a = this.anchor;
    if (a && ((pv1 !== undefined) !== (pv2 !== undefined))) {
      // Once a channel changed it cannot return to the unchanged-echo path.
      const echo = !a.single?.samples || a.echo;
      a.echo = echo && this.matches(receipt, lastTs)
        && (pv1 === undefined || a.pv1 === pv1) && (pv2 === undefined || a.pv2 === pv2);
      const s = a.single;
      const reported = s?.input === 1 ? pv1 : pv2;
      if (s && direct && reported !== undefined && reported > 0 && lastTs === a.at
        && this.epoch(receipt) === a.epoch && receipt.receivedAt > s.at
        && receipt.receivedAt - a.at <= STREAM_LIVE_TTL_MS) {
        this.counts.singleChannelReports++;
        this.segment(s, receipt.receivedAt, reported);
        return true;
      }
      a.single = undefined;
      if (a.echo) return true;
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
    if (a?.echo || s?.samples) {
      if (a?.echo && ms > 0 && this.matches(receipt, lastTs) && a.pv1 === pv1 && a.pv2 === pv2) {
        this.counts.confirmedEchoIntervals++;
      } else if (a && s && s.samples >= 2 && s.input === input && ms > 0
        && lastTs === a.at && a.epoch === epoch && receipt.receivedAt > s.at) {
        this.segment(s, receipt.receivedAt, total);
        ms = s.ms;
        if (ms) {
          watts = s.wattMs / ms;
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
      input, at, watts: total, samples: 0, ms: 0, wattMs: 0,
    };
    this.anchor = !readOnly && epoch !== undefined
      ? {
        at, pv1, pv2, epoch, echo: false, single,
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
        || (!!this.anchor.single?.samples && now - this.anchor.at <= STREAM_LIVE_TTL_MS)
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
