import type { AppFrameDelivery } from './EcoFlowAppMqtt';
import type { DualCtCounterRecord } from './dualCtCounters';
import { dualCtPeriodEvidence } from './dualCtContinuity';
import { dualCtFreshAge } from './dualCtContract';
import { isDualCtVersion } from './dualCtFirmware';
import { DUAL_CT_LIVE_INTERVAL_MS } from './dualCtLiveDelivery';
import type { DualCtEncodingBasis } from './dualCtEncoding';

/** Only the committed, direct CT1 estimate. The opaque scope changes at every new power anchor. */
export interface CounterReference {
  scope: object;
  firmware: string;
  wiring: 'single_phase' | 'three_phase_community';
  encoding: DualCtEncodingBasis;
  receivedAt: number;
  importedWh: number;
  exportedWh: number;
}

export interface CounterEvidence {
  delivery?: Readonly<AppFrameDelivery>;
  sequence: number | null;
  reference: () => CounterReference | null;
  timeZone?: () => string;
}

type Endpoint = {
  at: number; mono: number; sequence: number; epoch: number; reference: CounterReference;
  imported: number; exported: number;
};

// The Wh interpretation is a hypothesis. Float spacing describes wire precision only.
const spacing = (value: number) => 2 ** Math.max(-149, Math.floor(Math.log2(value)) - 23);
function direction(first: number, last: number, estimatedWh: number) {
  const nativeWh = last - first;
  const resolutionWh = Math.max(spacing(first), spacing(last));
  return {
    nativeWh, estimatedWh, differenceWh: nativeWh - estimatedWh, resolutionWh,
  };
}

function compare(a: Endpoint, b: Endpoint, zone?: string) {
  const elapsedMs = b.at - a.at;
  const startSkewMs = a.at - a.reference.receivedAt;
  const endSkewMs = b.at - b.reference.receivedAt;
  const estimateMs = b.reference.receivedAt - a.reference.receivedAt;
  const imported = direction(a.imported, b.imported, b.reference.importedWh - a.reference.importedWh);
  const exported = direction(a.exported, b.exported, b.reference.exportedWh - a.reference.exportedWh);
  const interval = {
    startAt: a.at,
    endAt: b.at,
    elapsedMs,
    estimateMs,
    startSkewMs,
    endSkewMs,
    boundary: dualCtPeriodEvidence(a.at, b.at, zone).boundary,
    import: imported,
    export: exported,
  };
  const raw = imported.nativeWh + exported.nativeWh;
  const estimate = imported.estimatedWh + exported.estimatedWh;
  const margin = imported.resolutionWh + exported.resolutionWh;
  if (raw > (100000 * elapsedMs) / 3600000 + margin || estimate > (100000 * estimateMs) / 3600000 + 1e-6) {
    return { status: 'implausible' };
  }
  let status = 'compared';
  if (raw === 0 && estimate === 0) status = 'flat';
  else if (raw === 0 || estimate === 0) status = 'one_sided';
  else if ((imported.nativeWh - exported.nativeWh) * (imported.estimatedWh - exported.estimatedWh) < 0) status = 'opposite';
  return { status, interval };
}

type Summary = {
  status: string; interval?: ReturnType<typeof compare>['interval'];
};

/** One bounded, local-only comparison per meter in the existing opt-in capture. */
export class DualCtCounterComparison {
  private first?: Endpoint;
  private previous?: Endpoint;
  private result: Summary = { status: 'waiting' };
  private gaps = 0;
  private decreases = 0;
  private compared = 0;

  private breakInterval(status: string, next?: Endpoint): void {
    if (this.previous) this.gaps += 1;
    this.first = next;
    this.previous = next;
    this.result = { status };
  }

  observe(record: DualCtCounterRecord, encoding: DualCtEncodingBasis, now: number, evidence?: CounterEvidence): void {
    const delivery = evidence?.delivery;
    const sequence = evidence?.sequence;
    if (!delivery || delivery.retained !== false || delivery.duplicate !== false || !delivery.isCurrent?.()
      || !Number.isSafeInteger(sequence) || sequence == null || sequence < 0
      || !Number.isSafeInteger(delivery.connectionEpoch) || !delivery.connectionEpoch || delivery.connectionEpoch < 1
      || !Number.isFinite(delivery.receivedMonoMs) || delivery.receivedMonoMs < 0
      || !Number.isSafeInteger(delivery.receivedAt) || delivery.receivedAt <= 0
      || !Number.isFinite(now) || now < delivery.receivedAt || now - delivery.receivedAt >= DUAL_CT_LIVE_INTERVAL_MS) {
      this.breakInterval('delivery'); return;
    }
    const at = delivery.receivedAt;
    const fields = new Map(record.candidates.map((c) => [c.field, c.value]));
    const imported = fields.get(4);
    const exported = fields.get(6);
    if (record.parent !== 773 || record.status !== 'observed'
      || record.checks.some((c) => c.status === 'invalid' || c.status === 'mismatch')) {
      this.breakInterval('invalid'); return;
    }
    if (imported === undefined || exported === undefined || !fields.has(7)
      || !record.checks.some((c) => c.expression === '4-6=7' && c.status === 'consistent')) {
      this.breakInterval('partial'); return;
    }
    if (![imported, exported].every((v) => Number.isFinite(v) && v >= 0 && v <= 1e12)) {
      this.breakInterval('invalid'); return;
    }
    const reference = evidence.reference();
    if (!reference || !reference.scope || !isDualCtVersion(reference.firmware) || reference.encoding !== encoding
      || !['single_phase', 'three_phase_community'].includes(reference.wiring)
      || !Number.isSafeInteger(reference.receivedAt) || reference.receivedAt <= 0
      || at < reference.receivedAt || at - reference.receivedAt >= DUAL_CT_LIVE_INTERVAL_MS
      || ![reference.importedWh, reference.exportedWh].every((v) => Number.isFinite(v) && v >= 0)) {
      this.breakInterval('no_reference'); return;
    }
    const next = {
      at, mono: delivery.receivedMonoMs, epoch: delivery.connectionEpoch, sequence, reference, imported, exported,
    };
    const old = this.previous;
    if (!old) {
      this.breakInterval('baseline', next); return;
    }
    if (old.epoch !== next.epoch || old.reference.scope !== reference.scope || old.reference.firmware !== reference.firmware
      || old.reference.wiring !== reference.wiring || old.reference.encoding !== reference.encoding) {
      this.breakInterval('source_changed', next); return;
    }
    if (at <= old.at || next.mono <= old.mono || sequence <= old.sequence || reference.receivedAt <= old.reference.receivedAt) {
      this.breakInterval('delivery'); return;
    }
    if (!dualCtFreshAge(at - old.at) || Math.abs((next.mono - old.mono) - (at - old.at)) > 1000) {
      this.breakInterval('gap', next); return;
    }
    if (imported < old.imported || exported < old.exported || reference.importedWh < old.reference.importedWh
      || reference.exportedWh < old.reference.exportedWh) {
      this.decreases += 1;
      this.breakInterval('decrease'); return;
    }
    // Keep a continuous segment, checking every hop so a temporary reset cannot hide in a longer span.
    // The current packet can reach research before its CT1 checkpoint has committed.
    const first = this.first!;
    if (!compare(old, next).interval || Math.abs((next.mono - first.mono) - (at - first.at)) > 1000) {
      this.breakInterval('implausible'); return;
    }
    this.previous = next;
    if (reference.receivedAt <= first.at) {
      this.result = { status: 'unaligned' }; return;
    }
    const result = compare(first, next, evidence.timeZone?.());
    if (!result.interval) {
      this.breakInterval(result.status); return;
    }
    this.compared += 1;
    this.result = result;
  }

  snapshot(deviceIndex: number) {
    const { interval } = this.result;
    return {
      deviceIndex,
      status: this.result.status,
      ...(interval ? { interval: { ...interval, import: { ...interval.import }, export: { ...interval.export } } } : {}),
      firmware: this.previous?.reference.firmware ?? null,
      wiring: this.previous?.reference.wiring ?? null,
      comparisons: this.compared,
      gaps: this.gaps,
      decreases: this.decreases,
      verified: false,
      contributesToEnergy: false,
    };
  }
}
