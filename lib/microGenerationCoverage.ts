import type { QuotaSampleContext } from './BaseEcoFlowDevice';

// A conservative limit for the tested 5 s full / partial / full sequence.
// This never extends the display deadline or authorises a partial total.
const MAX_ECHO_INTERVAL_MS = 10000;
interface Complete {
  at: number;
  epoch: number;
  pv1: number;
  pv2: number;
  echo: boolean;
}

export class MicroGenerationCoverage {
  private anchor?: Complete;
  private counts = {
    positiveReports: 0,
    zeroReports: 0,
    partialReports: 0,
    invalidReports: 0,
    interrupted: 0,
    confirmedEchoIntervals: 0,
    intervals: 0,
    coveredMs: 0,
    energyAdvances: 0,
    wholeWhAdvances: 0,
    projectionAttempts: 0,
    projectionConfirmed: 0,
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

  projectionReadback(matches: boolean) {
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

  partial(receipt: QuotaSampleContext, lastTs: number, pv1?: number, pv2?: number): boolean {
    this.counts.partialReports++;
    const a = this.anchor;
    if (a && this.matches(receipt, lastTs) && ((pv1 !== undefined) !== (pv2 !== undefined))
      && (pv1 === undefined || a.pv1 === pv1) && (pv2 === undefined || a.pv2 === pv2)) {
      a.echo = true;
      return true;
    }
    this.interrupt();
    return false;
  }

  complete(receipt: QuotaSampleContext, lastTs: number, pv1: number, pv2: number, interval: number, readOnly: boolean) {
    this.counts[pv1 + pv2 === 0 ? 'zeroReports' : 'positiveReports']++;
    const a = this.anchor;
    const epoch = this.epoch(receipt);
    let ms = readOnly ? 0 : interval;
    if (a?.echo) {
      if (ms > 0 && this.matches(receipt, lastTs) && a.pv1 === pv1 && a.pv2 === pv2) {
        this.counts.confirmedEchoIntervals++;
      } else {
        this.interrupt();
        ms = 0;
      }
    }
    this.anchor = !readOnly && epoch !== undefined
      ? {
        at: receipt.receivedAt, pv1, pv2, epoch, echo: false,
      } : undefined;
    if (ms > 0) {
      this.counts.intervals++;
      this.counts.coveredMs += ms;
    }
    return ms;
  }

  snapshot(readOnly: boolean, checkpointFailures: number) {
    const now = Date.now();
    return {
      ...this.counts,
      readOnly,
      checkpointFailures,
      awaitingConfirmation: this.anchor?.echo === true && now >= this.anchor.at && now - this.anchor.at <= MAX_ECHO_INTERVAL_MS,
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
