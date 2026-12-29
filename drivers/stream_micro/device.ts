'use strict';

import { BaseEcoFlowDevice, QuotaSampleContext } from '../../lib/BaseEcoFlowDevice';
import { perPvWatts } from '../../lib/streamMapping';
import { higherCounterWh, integratePositivePower, needsCounterRecovery } from '../../lib/energyIntegration';
import { toFiniteNumber } from '../../lib/quota';
import { SolarProgress } from '../../lib/solarProgress';
import { MicroGenerationCoverage } from '../../lib/microGenerationCoverage';
import { EnergyReceipt } from '../../lib/energyReceipt';
import { EnergyCheckpoint } from '../../lib/EnergyCheckpoint';
import { STREAM_LIVE_MAX_MAGNITUDE, STREAM_LIVE_TTL_MS } from '../../lib/StreamLiveReadings';

function validTotal(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Undefined means absent (normal for a sparse frame). Null invalidates a
// reported channel. A single current or voltage is not a new power reading.
function pvReading(quota: Record<string, any>, input: 1 | 2): number | null | undefined {
  const suffix = input === 1 ? '' : '2';
  const key = `powGetPv${suffix}`;
  const has = (field: string) => Object.prototype.hasOwnProperty.call(quota, field);
  const direct = toFiniteNumber(quota[key]);
  if (has(key) && !validTotal(direct)) return null;
  // A corrupt primary reading is not permission to synthesise a total.
  // In the fallback path validate each factor before multiplying.
  const amp = `plugInInfoPv${suffix}Amp`;
  const vol = `plugInInfoPv${suffix}Vol`;
  if (!direct && has(amp) && has(vol)
    && (!validTotal(toFiniteNumber(quota[amp])) || !validTotal(toFiniteNumber(quota[vol])))) return null;
  const watts = perPvWatts(quota, input);
  if (watts === undefined) return undefined;
  return validTotal(watts) && watts <= STREAM_LIVE_MAX_MAGNITUDE ? watts : null;
}

function sourceSn(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : undefined;
}

/**
 * STREAM Microinverter as a Homey solarpanel device. `measure_power` is the PV
 * generation (PV1+PV2); cumulative generated energy is integrated locally.
 */
module.exports = class StreamMicroDevice extends BaseEcoFlowDevice {
  private generatedWh = 0;
  private lastTs = 0;
  private lastReceiptTs = 0;
  private energyCheckpoint?: EnergyCheckpoint;
  private coverage = new MicroGenerationCoverage();
  private receipts = new EnergyReceipt();
  private partialSinceTotal = false;
  private lastPvResult?: 'zero' | 'positive' | 'invalid';
  private energySourceSn: string | undefined;
  private energyKnown = false;
  // Only suppress repeats within a bin actually read back at whole-Wh precision.
  private roundedTile?: number;
  private energyReadOnly = false;

  private static readonly LIVE_POWER_CAPS = [
    'measure_power',
    'stream_micro_power_solar',
    'measure_power.pv1',
    'stream_micro_power_pv1',
    'measure_power.pv2',
    'stream_micro_power_pv2',
    'measure_power.grid',
    'stream_micro_power_grid_feed',
  ];

  protected acceptsRealtimeQuota(delivery: QuotaSampleContext['mqttDelivery']): boolean {
    return this.receipts.accepts(delivery, Date.now());
  }

  protected getReadSn(): string {
    return this.getData().sn;
  }

  protected requiredLiveReadings(): readonly string[] {
    return ['measure_power'];
  }

  // The microinverter does not report why it stopped. Distinguish a real
  // zero from missing data without guessing daylight from the Homey clock.
  generationStatus() {
    const fields = this.getLiveReadingFreshness();
    const total = fields.measure_power;
    if (total?.applicationStatus === 'write_failed') return 'write_failed';
    if (this.lastPvResult === 'invalid') return 'invalid';
    if (total?.stale === false && this.lastPvResult) {
      if (this.partialSinceTotal) return 'partial';
      return this.lastPvResult === 'zero' ? 'reported_zero' : 'generating';
    }
    if (['measure_power.pv1', 'measure_power.pv2', 'measure_power.grid'].some((key) => fields[key]?.stale === false)) {
      return 'partial';
    }
    if (!this.lastPvResult) return 'waiting';
    return this.lastPvResult === 'zero' ? 'expired_after_zero' : 'expired_after_generation';
  }

  private readonly progress = new SolarProgress();

  settingsSolar(now: number) {
    const state = this.generationStatus();
    let reason: string | undefined;
    if (!this.ownsCounter()) reason = 'blocked';
    else if (state === 'partial' || state === 'invalid' || state === 'write_failed') reason = state;
    else if (state.startsWith('expired')) reason = 'expired';
    else if (!this.getAvailable()) reason = 'offline';
    const fields = this.getLiveReadingFreshness();
    const inputs = [1, 2].filter((n) => {
      const cap = `measure_power.pv${n}`;
      const watts = this.getCapabilityValue(cap);
      return fields[cap]?.stale === false && Number.isFinite(watts) && watts > 0;
    });
    return { kind: 'micro', inputs, progress: this.progress.snapshot(now, STREAM_LIVE_TTL_MS, reason) };
  }

  getMicroCoverage() {
    return this.coverage.snapshot(!this.ownsCounter(), this.energyCheckpoint?.diagnostics().failures ?? 0);
  }

  // The same ownership boundary applies to live receipts, recovery and persistence.
  // A later store replacement must not let this unit overwrite another source.
  private ownsCounter(): boolean {
    try {
      if (this.energyReadOnly || !this.energySourceSn || sourceSn(this.getData().sn) !== this.energySourceSn) return false;
      const state = this.getStoreValue('microEnergyState');
      const mirror = this.getStoreValue('generatedWh');
      return (state == null || (state.version === 1 && sourceSn(state.sourceSn) === this.energySourceSn))
        && (mirror == null || typeof mirror !== 'object');
    } catch {
      return false; // Keep current power independent of an unreadable checkpoint.
    }
  }

  private breakInterval() {
    this.lastTs = 0;
    this.coverage.interrupt();
  }

  protected missingLiveMessage(): string {
    const status = this.generationStatus();
    let key = 'micro_missing';
    if (status === 'expired_after_zero') key = 'micro_after_zero';
    if (status === 'partial') key = 'micro_partial';
    return this.homey.__?.(`stream_live.${key}`) || super.missingLiveMessage();
  }

  protected async onReady(): Promise<void> {
    await this.queueDeviceWork(async () => {
      await this.energyCheckpoint?.close();
      this.lastTs = 0;
      this.lastReceiptTs = 0;
      this.generatedWh = 0;
      this.receipts = new EnergyReceipt();
      this.coverage = new MicroGenerationCoverage();
      this.lastPvResult = undefined;
      this.partialSinceTotal = false;
      this.energyKnown = false;
      this.roundedTile = undefined;
      this.energySourceSn = sourceSn(this.getData().sn);
      const state = this.getStoreValue('microEnergyState');
      const legacy = this.getStoreValue('generatedWh');
      const projection = this.getCapabilityValue('meter_power');
      const projectedWh = validTotal(projection) ? projection * 1000 : undefined;
      this.energyReadOnly = !this.energySourceSn
        || (validTotal(projection) && !validTotal(projectedWh))
        || (state != null && (state.version !== 1 || sourceSn(state.sourceSn) !== this.energySourceSn))
        || (state != null && !validTotal(state.generatedWh) && !validTotal(projectedWh))
        || (legacy != null && typeof legacy === 'object');
      if (!this.energyReadOnly) {
        // A coherent source-bound record wins over a partially written legacy mirror.
        const totals = (state == null ? [legacy] : [state.generatedWh]).filter(validTotal);
        const stored = totals.length ? Math.max(...totals) : undefined;
        if (validTotal(projectedWh) && (stored === undefined || projection !== Math.round(stored) / 1000)) totals.push(projectedWh);
        if (totals.length) {
          this.generatedWh = Math.max(...totals);
          this.energyKnown = true;
        } else if (legacy != null || state != null || projection != null) this.energyReadOnly = true;
      }
      if (this.energyReadOnly) this.error('Microinverter source/checkpoint requires reconciliation; preserving existing counters.');
      const boundSource = this.energySourceSn;
      this.energyCheckpoint = new EnergyCheckpoint(this.homey, async () => {
        if (this.energyReadOnly || !this.energyKnown) return;
        const guard = () => {
          if (this.energySourceSn !== boundSource || !this.ownsCounter()) {
            throw new Error('Microinverter checkpoint ownership changed; preserving unsupported state.');
          }
        };
        guard();
        const { generatedWh } = this;
        await this.setStoreValue('microEnergyState', { version: 1, sourceSn: boundSource, generatedWh });
        guard();
        await this.setStoreValue('generatedWh', generatedWh);
      });
      await this.ensureCapabilities(StreamMicroDevice.LIVE_POWER_CAPS);
      await this.startLiveReadings(StreamMicroDevice.LIVE_POWER_CAPS);
      if (this.energyKnown) {
        this.energyCheckpoint.mark();
        if (projection !== Math.round(this.generatedWh) / 1000) await this.projectEnergy();
      }
    });
  }

  async applyQuota(quota: Record<string, any>, context?: QuotaSampleContext): Promise<void> {
    if (sourceSn(this.getReadSn()) !== this.energySourceSn
      || (context?.sourceSn !== undefined && sourceSn(context.sourceSn) !== this.energySourceSn)) {
      this.breakInterval();
      return;
    }
    const wallNow = Date.now();
    const receipt = this.receipts.admit(context ?? { source: 'rest', receivedAt: wallNow }, wallNow);
    if (!receipt) {
      if (context?.accountingDiscontinuity) this.breakInterval();
      return;
    }
    if (receipt.accountingDiscontinuity) this.breakInterval();
    const at = receipt.receivedAt;
    if (!Number.isSafeInteger(at) || at <= 0 || at > wallNow || wallNow - at > STREAM_LIVE_TTL_MS) {
      this.breakInterval();
      return;
    }
    const pv1 = pvReading(quota, 1);
    const pv2 = pvReading(quota, 2);
    // Calculated watts (e.g. A x V) are unsuitable for single-channel evidence.
    const direct = (pv1 === undefined || (pv1 !== null && toFiniteNumber(quota.powGetPv) === pv1))
      && (pv2 === undefined || (pv2 !== null && toFiniteNumber(quota.powGetPv2) === pv2));
    const total = typeof pv1 === 'number' && typeof pv2 === 'number' ? pv1 + pv2 : undefined;
    const incompleteInput = (pv1 === undefined && (quota.plugInInfoPvAmp !== undefined || quota.plugInInfoPvVol !== undefined))
      || (pv2 === undefined && (quota.plugInInfoPv2Amp !== undefined || quota.plugInInfoPv2Vol !== undefined));
    const invalid = pv1 === null || pv2 === null || (total !== undefined && total > STREAM_LIVE_MAX_MAGNITUDE);
    // Anchor and account receipt time before any SDK await; live tile latency is not energy time.
    if (pv1 !== undefined || pv2 !== undefined || incompleteInput) {
      if (this.lastReceiptTs > wallNow) {
        this.lastReceiptTs = 0;
        this.breakInterval();
      }
      if (at <= this.lastReceiptTs) return;
      this.lastReceiptTs = at;
      if (invalid) {
        this.coverage.invalid();
        this.lastTs = 0;
      } else if (typeof pv1 !== 'number' || typeof pv2 !== 'number') {
        // Only a subsequent complete receipt may commit measured spans.
        if (!this.ownsCounter() && this.lastTs) this.breakInterval();
        // A valid standalone component is a gap in measurement. Malformed,
        // calculated or mixed partial frames must still invalidate the proof.
        const componentsOnly = incompleteInput && pv1 === undefined && pv2 === undefined
          && [quota.plugInInfoPvAmp, quota.plugInInfoPvVol, quota.plugInInfoPv2Amp, quota.plugInInfoPv2Vol]
            .every((v) => v === undefined || validTotal(toFiniteNumber(v)));
        const keep = this.coverage.partial(receipt, this.lastTs,
          incompleteInput ? undefined : pv1 ?? undefined, incompleteInput ? undefined : pv2 ?? undefined,
          direct, componentsOnly);
        if (!keep) this.lastTs = 0;
      } else {
        this.accountComplete(receipt, pv1, pv2, direct);
      }
    }
    for (const [value, caps] of [
      [pv1, ['stream_micro_power_pv1', 'measure_power.pv1']],
      [pv2, ['stream_micro_power_pv2', 'measure_power.pv2']],
    ] as const) {
      if (value !== undefined) for (const cap of caps) await this.applyLiveReading(cap, value, at);
    }

    const grid = toFiniteNumber(quota.gridConnectionPower);
    if (grid !== undefined) {
      await this.applyLiveReading('stream_micro_power_grid_feed', grid, at);
      await this.applyLiveReading('measure_power.grid', grid, at);
    }

    if (pv1 !== undefined || pv2 !== undefined) {
      if (invalid) {
        this.lastPvResult = 'invalid';
        await this.applyLiveReading('stream_micro_power_solar', null, at);
        await this.applyLiveReading('measure_power', null, at);
      } else if (total !== undefined) {
        await this.applyLiveReading('stream_micro_power_solar', total, at);
        if (await this.applyLiveReading('measure_power', total, at)) {
          this.lastPvResult = total === 0 ? 'zero' : 'positive';
          this.partialSinceTotal = false;
        }
      } else {
        this.partialSinceTotal = true;
        // A sparse update is not a new total. Keep the last complete receipt's
        // original deadline; never refresh it or use it for missing energy intervals.
        await super.expireLiveReadings();
      }
      if (!this.energyReadOnly && this.energyKnown) await this.projectEnergy();
    }
  }

  private accountComplete(receipt: QuotaSampleContext, pv1: number, pv2: number, direct: boolean) {
    const writable = this.ownsCounter();
    if (writable) this.retainFloor(this.getCapabilityValue('meter_power'));
    const elapsed = receipt.receivedAt - this.lastTs;
    const dt = this.lastTs > 0 && elapsed > 0 && elapsed <= STREAM_LIVE_TTL_MS ? elapsed : 0;
    const { ms, watts } = this.coverage.complete(receipt, this.lastTs, pv1, pv2, dt, !writable, direct);
    if (!writable) {
      this.lastTs = 0;
      return;
    }
    this.lastTs = receipt.receivedAt;
    this.progress.accepted(receipt.receivedAt, pv1 + pv2, watts > 0 ? ms : 0);
    const next = integratePositivePower(this.generatedWh, watts, ms);
    if (validTotal(next) && (!this.energyKnown || next !== this.generatedWh)) {
      this.energyKnown = true;
      this.coverage.integrated(this.generatedWh, next);
      this.generatedWh = next;
      this.energyCheckpoint?.mark();
    }
  }

  protected async expireLiveReadings(): Promise<void> {
    await super.expireLiveReadings();
    // A sleeping inverter may not send another PV report until morning.
    if (this.isShuttingDown()) return;
    if (!this.ownsCounter()) {
      if (this.lastTs) this.breakInterval();
      return;
    }
    const tile = this.getCapabilityValue('meter_power');
    this.retainFloor(tile);
    if (this.energyKnown && needsCounterRecovery(tile, this.generatedWh, true)) await this.projectEnergy();
  }

  protected async onTeardown(): Promise<void> {
    this.stopLiveReadings();
    this.lastTs = 0;
    this.lastReceiptTs = 0;
    await this.energyCheckpoint?.close();
  }

  private retainFloor(tile: unknown): void {
    // An explicit zero can reappear after startup while the inverter sleeps.
    if (!this.energyKnown && tile === 0) {
      this.energyKnown = true;
      this.energyCheckpoint?.mark();
    }
    const higher = higherCounterWh(tile, this.generatedWh);
    if (higher === undefined) return;
    this.energyKnown = true;
    this.generatedWh = higher;
    this.breakInterval();
    this.energyCheckpoint?.mark();
  }

  private async projectEnergy(): Promise<void> {
    if (!this.ownsCounter()) {
      if (this.lastTs) this.breakInterval();
      return;
    }
    const projection = this.getCapabilityValue('meter_power');
    this.retainFloor(projection);
    const total = this.generatedWh / 1000;
    const next = validTotal(projection) ? Math.max(projection, total) : total;
    const rounded = Math.round(this.generatedWh) / 1000;
    if (projection !== this.roundedTile || rounded !== this.roundedTile) this.roundedTile = undefined;
    if (projection === next) return;
    if (this.roundedTile !== undefined) {
      this.coverage.skipRounded();
      return;
    }
    this.coverage.projectionAttempt();
    try {
      await this.setCapabilityValue('meter_power', next);
    } catch (e) {
      this.progress.readback(next, null);
      this.coverage.projectionFailure();
      this.error('meter_power', e);
      return;
    }
    // An SDK acknowledgement alone cannot confirm the capability changed.
    // Never re-integrate or force another write here. The existing maintenance
    // tick rechecks any shortfall against the latest same-source floor.
    let observed: unknown;
    try {
      observed = this.getCapabilityValue('meter_power');
    } catch { /* Missing readback is separate from a rejected write. */ }
    const quantised = observed !== next && observed === rounded;
    this.roundedTile = quantised ? rounded : undefined;
    this.progress.readback(next, observed);
    this.coverage.projectionReadback(observed === next || quantised, quantised);
  }

  private async ensureCapabilities(caps: string[]): Promise<void> {
    for (const cap of caps) {
      if (!this.hasCapability(cap)) {
        await this.addCapability(cap).catch((e) => this.error(`add ${cap}`, e));
      }
    }
  }

};
