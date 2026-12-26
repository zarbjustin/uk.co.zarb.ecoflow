'use strict';

import { BaseEcoFlowDevice, QuotaSampleContext } from '../../lib/BaseEcoFlowDevice';
import { perPvWatts } from '../../lib/streamMapping';
import { higherCounterWh, integratePositivePower, needsCounterRecovery } from '../../lib/energyIntegration';
import { toFiniteNumber } from '../../lib/quota';
import { EnergyReceipt } from '../../lib/energyReceipt';
import { EnergyCheckpoint } from '../../lib/EnergyCheckpoint';
import { STREAM_LIVE_MAX_MAGNITUDE, STREAM_LIVE_TTL_MS } from '../../lib/StreamLiveReadings';

function validTotal(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Undefined means absent (normal for a sparse frame). Null invalidates a
// reported channel. A single current or voltage is not a new power reading.
function pvReading(quota: Record<string, any>, input: 1 | 2): number | null | undefined {
  const watts = perPvWatts(quota, input);
  if (watts !== undefined) return validTotal(watts) && watts <= STREAM_LIVE_MAX_MAGNITUDE ? watts : null;
  const suffix = input === 1 ? '' : '2';
  const has = (key: string) => Object.prototype.hasOwnProperty.call(quota, key);
  if (has(`powGetPv${suffix}`) || (has(`plugInInfoPv${suffix}Amp`) && has(`plugInInfoPv${suffix}Vol`))) return null;
  return undefined;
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
  private receipts = new EnergyReceipt();
  private lastPvResult?: 'zero' | 'positive' | 'invalid';
  private energySourceSn: string | undefined;
  private energyKnown = false;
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
      return this.lastPvResult === 'zero' ? 'reported_zero' : 'generating';
    }
    if (['measure_power.pv1', 'measure_power.pv2', 'measure_power.grid'].some((key) => fields[key]?.stale === false)) {
      return 'partial';
    }
    if (!this.lastPvResult) return 'waiting';
    return this.lastPvResult === 'zero' ? 'expired_after_zero' : 'expired_after_generation';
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
      this.lastPvResult = undefined;
      this.energyKnown = false;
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
        const current = this.getStoreValue('microEnergyState');
        const mirror = this.getStoreValue('generatedWh');
        if ((current != null && (current.version !== 1 || sourceSn(current.sourceSn) !== boundSource))
          || (mirror != null && typeof mirror === 'object')) throw new Error('Microinverter checkpoint ownership changed; preserving unsupported state.');
        const { generatedWh } = this;
        await this.setStoreValue('microEnergyState', { version: 1, sourceSn: boundSource, generatedWh });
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
    if (context?.accountingDiscontinuity) this.lastTs = 0;
    if (sourceSn(this.getReadSn()) !== this.energySourceSn
      || (context?.sourceSn !== undefined && sourceSn(context.sourceSn) !== this.energySourceSn)) {
      this.lastTs = 0;
      return;
    }
    const wallNow = Date.now();
    const receipt = this.receipts.admit(context ?? { source: 'rest', receivedAt: wallNow }, wallNow);
    if (!receipt) return;
    if (receipt.accountingDiscontinuity) this.lastTs = 0;
    const at = receipt.receivedAt;
    if (!Number.isSafeInteger(at) || at <= 0 || at > wallNow || wallNow - at > STREAM_LIVE_TTL_MS) {
      this.lastTs = 0;
      return;
    }
    const pv1 = pvReading(quota, 1);
    const pv2 = pvReading(quota, 2);
    const total = typeof pv1 === 'number' && typeof pv2 === 'number' ? pv1 + pv2 : undefined;
    const invalid = pv1 === null || pv2 === null || (total !== undefined && total > STREAM_LIVE_MAX_MAGNITUDE);
    // Anchor and account receipt time before any SDK await; live tile latency is not energy time.
    if (pv1 !== undefined || pv2 !== undefined) {
      if (this.lastReceiptTs > wallNow) {
        this.lastReceiptTs = 0;
        this.lastTs = 0;
      }
      if (at <= this.lastReceiptTs) return;
      this.lastReceiptTs = at;
      if (invalid || total === undefined) this.lastTs = 0;
      else if (!this.energyReadOnly) {
        this.retainFloor(this.getCapabilityValue('meter_power'));
        const dtMs = this.lastTs > 0 && at - this.lastTs <= STREAM_LIVE_TTL_MS ? at - this.lastTs : 0;
        this.lastTs = at;
        const wasKnown = this.energyKnown;
        this.energyKnown = true;
        const next = integratePositivePower(this.generatedWh, total, dtMs);
        if (validTotal(next) && next !== this.generatedWh) {
          this.generatedWh = next;
          this.energyCheckpoint?.mark();
        }
        if (!wasKnown) this.energyCheckpoint?.mark();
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
        }
      } else {
        // A sparse update is not a new total. Keep the last complete receipt's
        // original deadline; never refresh it or use it for missing energy intervals.
        await super.expireLiveReadings();
      }
      if (!this.energyReadOnly && this.energyKnown) await this.projectEnergy();
    }
  }

  protected async expireLiveReadings(): Promise<void> {
    await super.expireLiveReadings();
    // A sleeping inverter may not send another PV report until morning.
    if (this.isShuttingDown() || this.energyReadOnly
      || sourceSn(this.getData().sn) !== this.energySourceSn) return;
    const state = this.getStoreValue('microEnergyState');
    const mirror = this.getStoreValue('generatedWh');
    if ((state != null && (state.version !== 1 || sourceSn(state.sourceSn) !== this.energySourceSn))
      || (mirror != null && typeof mirror === 'object')) return;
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
    const higher = higherCounterWh(tile, this.generatedWh);
    if (higher === undefined) return;
    this.energyKnown = true;
    this.generatedWh = higher;
    this.lastTs = 0;
    this.energyCheckpoint?.mark();
  }

  private async projectEnergy(): Promise<void> {
    const projection = this.getCapabilityValue('meter_power');
    this.retainFloor(projection);
    const total = this.generatedWh / 1000;
    const next = validTotal(projection) ? Math.max(projection, total) : total;
    if (projection !== next) await this.setCapabilityValue('meter_power', next).catch((e) => this.error('meter_power', e));
  }

  private async ensureCapabilities(caps: string[]): Promise<void> {
    for (const cap of caps) {
      if (!this.hasCapability(cap)) {
        await this.addCapability(cap).catch((e) => this.error(`add ${cap}`, e));
      }
    }
  }

};
