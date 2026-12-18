'use strict';

import { createHash } from 'node:crypto';
import { BaseEcoFlowDevice, QuotaSampleContext } from '../../lib/BaseEcoFlowDevice';
import { perPvWatts, solarPowerWatts } from '../../lib/streamMapping';
import { integratePositivePower } from '../../lib/energyIntegration';
import { collectStreamUnits } from '../../lib/streamPairing';
import { EnergyCheckpoint } from '../../lib/EnergyCheckpoint';
import { STREAM_LIVE_TTL_MS } from '../../lib/StreamLiveReadings';

import { appAccountBinding, appAuthClientFromSettings } from '../../lib/appAuthPairing';
import { solarContributorKey, solarSystems, systemSolarWatts } from '../../lib/stream5000SolarSystems';
import { SolarGeneration } from '../../lib/stream5000Solar';
import { getSavedCreds } from '../../lib/pairing';
import { isSupportedStream5000Sn } from '../../lib/stream5000Models';

type Binding = { main: string; account: string };
const VERIFY_MS = 60000;

function validTotal(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function sourceSn(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : undefined;
}

/**
 * STREAM solar generation as a Homey `solarpanel` device. `measure_power` is the
 * total PV power (positive when generating); cumulative generated energy
 * (`meter_power`) is integrated locally since the REST API exposes no lifetime
 * solar counter.
 */
module.exports = class StreamSolarDevice extends BaseEcoFlowDevice {
  private generatedWh = 0;
  private lastTs = 0;
  private lastReceiptTs = 0;
  private attributionTimer: NodeJS.Timeout | null = null;
  private attributionPending = false;
  private energyCheckpoint?: EnergyCheckpoint;
  private energySourceSn: string | undefined;
  private energyKnown = false;
  private energyReadOnly = false;

  private linkedGeneration?: SolarGeneration;
  private verified?: { at: number; owners: string; credentials: string; members: string[]; scope: object };
  private verifying?: Promise<void>;
  private safetyTimer?: NodeJS.Timeout;
  private changingSource = false;
  private linkedSubscribed = false;
  private subscribing?: Promise<boolean>;

  private binding(): Binding | undefined {
    return this.getStoreValue('originalSolarBinding');
  }

  protected getRealtimeSn(): string {
    return this.binding()?.main || super.getRealtimeSn();
  }

  private credentialsKey(): string {
    return createHash('sha256').update(JSON.stringify([getSavedCreds(this.homey),
      this.homey.settings.get('appAuthEmail'), this.homey.settings.get('appAuthHost'), this.homey.settings.get('appAuthPassword'),
    ])).digest('hex');
  }

  protected handlesStatus(): boolean {
    return Boolean(this.binding());
  }

  protected onRealtimeOffline(): void {
    this.linkedGeneration?.invalidate();
    this.resetLiveReadingReceipts();
  }

  async reviewLinkedSource(onMembers?: (members: string[]) => void): Promise<Binding> {
    const client = appAuthClientFromSettings(this.homey);
    const error = () => Error(this.homey.__('solar5000.topology'));
    if (!client || !this.energyKnown || this.energyReadOnly || this.isShuttingDown()) throw error();
    const account = appAccountBinding(await client.getSession());
    const groups = await solarSystems(this, await client.getDeviceList(), this, this.getData().sn);
    if (groups.length !== 1 || !isSupportedStream5000Sn(groups[0].main) || client !== appAuthClientFromSettings(this.homey)) throw error();
    if (groups[0].occupied) throw Error(this.homey.__('original_solar.unavailable'));
    onMembers?.(groups[0].units.slice().sort());
    return { main: groups[0].main, account };
  }

  async confirmLinkedSource(expected: Binding): Promise<void> {
    if (this.changingSource || this.binding()) throw Error(this.homey.__('solar5000.selection'));
    this.changingSource = true;
    try {
      const credentials = this.credentialsKey();
      const owners = solarContributorKey(this, this);
      const source = await this.reviewLinkedSource();
      if (source.main !== expected.main || source.account !== expected.account) throw Error(this.homey.__('solar5000.selection'));
      await this.queueDeviceWork(async () => {
        await this.energyCheckpoint?.flush();
        if (this.isShuttingDown() || credentials !== this.credentialsKey() || owners !== solarContributorKey(this, this)
          || !this.energyKnown || this.energyReadOnly || this.binding()) throw Error(this.homey.__('solar5000.selection'));
        // One durable choice. The existing precise counter stays with the same Homey device.
        await this.setStoreValue('originalSolarBinding', source);
        this.startLinkedAccounting();
        this.resetLiveReadingReceipts();
        await this.setCapabilityValue('measure_power', null).catch(() => this.error('Solar power clear failed'));
      });
      if (!this.binding() || this.isShuttingDown()) throw Error(this.homey.__('solar5000.selection'));
      await this.poll();
      await this.connectRealtime();
    } finally {
      this.changingSource = false;
    }
  }

  private startLinkedAccounting(): void {
    this.linkedGeneration = new SolarGeneration(this.generatedWh);
    this.lastTs = 0;
    if (this.attributionTimer) this.homey.clearInterval(this.attributionTimer);
    this.attributionTimer = null;
    this.safetyTimer = this.homey.setInterval(() => {
      this.poll().then(async () => {
        if (!this.linkedSubscribed && !this.isShuttingDown() && this.linkedVerified()) await this.connectRealtime();
      }).catch(() => this.error('Solar source verification failed'));
    }, VERIFY_MS);
  }

  protected async connectRealtime(): Promise<boolean> {
    if (!this.binding()) return super.connectRealtime();
    if (this.subscribing) return this.subscribing;
    if (!this.linkedVerified()) return false;
    this.subscribing = super.connectRealtime().then((attached) => {
      this.linkedSubscribed = attached;
      return attached;
    }).finally(() => {
      this.subscribing = undefined;
    });
    return this.subscribing;
  }

  getSolarComparison(address: string, now: number) {
    const binding = this.binding();
    const { verified } = this;
    if (!binding || !verified?.members.includes(address) || !this.linkedVerified()
      || this.isShuttingDown() || !this.getAvailable() || this.energyReadOnly || !this.linkedSubscribed) return null;
    const sample = this.linkedGeneration?.comparison(binding.main, now);
    const tileKwh = this.getCapabilityValue('meter_power');
    if (!sample || this.getCapabilityValue('measure_power') !== sample.watts
      || (tileKwh !== sample.wh / 1000 && tileKwh !== Math.round(sample.wh) / 1000)) return null;
    return {
      ...sample, tileKwh, main: binding.main, scope: verified.scope,
    };
  }

  private linkedVerified(): boolean {
    const v = this.verified;
    if (!v || Date.now() < v.at || Date.now() - v.at >= 2 * VERIFY_MS || v.credentials !== this.credentialsKey()) return false;
    try {
      return v.owners === solarContributorKey(this, this);
    } catch {
      return false;
    }
  }

  private async invalidateLinked(): Promise<void> {
    this.linkedGeneration?.invalidate();
    this.resetLiveReadingReceipts();
    if (this.getCapabilityValue('measure_power') !== null) await this.setCapabilityValue('measure_power', null);
    await this.setOnlineState(false, this.homey.__('solar5000.systemWaiting'));
  }

  protected async poll(): Promise<void> {
    const binding = this.binding();
    if (!binding) {
      await super.poll();
      return;
    }
    if (this.isShuttingDown()) return;
    if (this.verifying) {
      await this.verifying;
      return;
    }
    const at = Date.now();
    const stillVerified = this.linkedVerified();
    if (stillVerified && at - this.verified!.at < VERIFY_MS) return;
    const lifecycle = this.lifecycleGeneration;
    this.verifying = (async () => {
      try {
        if (this.verified && !stillVerified) {
          this.verified = undefined;
          await this.queueDeviceWork(() => this.invalidateLinked());
        }
        const owners = solarContributorKey(this, this);
        const credentials = this.credentialsKey();
        let members: string[] = [];
        const found = await this.reviewLinkedSource((units) => {
          members = units;
        });
        if (this.isShuttingDown() || lifecycle !== this.lifecycleGeneration) return;
        const checkCurrent = () => {
          const age = Date.now() - at;
          if (age < 0 || age >= VERIFY_MS || owners !== solarContributorKey(this, this)
            || credentials !== this.credentialsKey()) throw Error();
        };
        if (binding.main !== found.main || binding.account !== found.account) throw Error();
        checkCurrent();
        const old = this.verified;
        const scope = old && old.owners === owners && old.credentials === credentials
          && old.members.join(',') === members.join(',') ? old.scope : {};
        if (old && scope !== old.scope) {
          // A change of members can change the PV total even when the main is unchanged.
          // Block queued readings from borrowing the next verification while we clear it.
          this.verified = undefined;
          await this.queueDeviceWork(() => this.invalidateLinked());
          if (this.isShuttingDown() || lifecycle !== this.lifecycleGeneration) return;
          checkCurrent();
        }
        this.verified = {
          at, owners, credentials, members, scope,
        };
      } catch {
        this.verified = undefined;
        if (!this.isShuttingDown()) await this.queueDeviceWork(() => this.invalidateLinked());
      }
    })().finally(() => {
      this.verifying = undefined;
    });
    await this.verifying;
  }

  private async applyLinkedQuota(binding: Binding, quota: Record<string, any>, context?: QuotaSampleContext): Promise<void> {
    const generation = this.linkedGeneration;
    if (!generation || !this.linkedVerified()) {
      await this.invalidateLinked();
      return;
    }
    const delivery = context?.mqttDelivery;
    if (this.mqttOffline || context?.source !== 'mqtt' || context.sourceSn !== binding.main || !delivery?.isCurrent?.()
      || delivery.retained !== false || delivery.duplicate !== false || !Number.isSafeInteger(delivery.connectionEpoch)
      || delivery.connectionEpoch! < 1) return;
    const watts = systemSolarWatts(binding.main, quota);
    if (context.accountingDiscontinuity) generation.invalidate();
    if (watts === undefined) return;
    const { receivedMonoMs } = context;
    if (receivedMonoMs === undefined || !Number.isFinite(receivedMonoMs) || receivedMonoMs < 0) {
      await this.invalidateLinked();
      return;
    }
    if (!generation.observe(binding.main, watts, { ...delivery, receivedMonoMs }, Date.now())) return;
    if (watts === null) {
      await this.invalidateLinked();
      return;
    }
    if (generation.wh !== this.generatedWh) {
      this.generatedWh = generation.wh;
      this.energyCheckpoint?.mark();
    }
    await this.applyLiveReading('measure_power', watts, delivery.receivedAt);
    await this.projectEnergy();
  }

  protected getReadSn(): string {
    return sourceSn(this.getStoreValue('mainSn')) || this.getData().sn;
  }

  protected requiredLiveReadings(): readonly string[] {
    return ['measure_power'];
  }

  protected async onReady(): Promise<void> {
    await this.queueDeviceWork(async () => {
      await this.startLiveReadings(['measure_power']);
      if (this.isShuttingDown()) return;
      await this.energyCheckpoint?.close();
      this.lastTs = 0;
      this.lastReceiptTs = 0;
      this.energyKnown = false;
      this.generatedWh = 0;
      this.energySourceSn = sourceSn(this.getData().sn);
      const mainSn = this.getStoreValue('mainSn');
      const state = this.getStoreValue('solarEnergyState');
      const legacy = this.getStoreValue('generatedWh');
      const projection = this.getCapabilityValue('meter_power');
      const projectedWh = validTotal(projection) ? projection * 1000 : undefined;
      // Legacy totals and their projection belong to the immutable paired source,
      // not a newly selected reporter. Unknown formats must survive untouched.
      this.energyReadOnly = !this.energySourceSn
        || sourceSn(this.getReadSn()) !== this.energySourceSn
        || (mainSn != null && !sourceSn(mainSn))
        || (validTotal(projection) && !validTotal(projectedWh))
        || (state != null && (state.version !== 1 || sourceSn(state.sourceSn) !== this.energySourceSn))
        || (state != null && !validTotal(state.generatedWh) && !validTotal(projectedWh))
        || (legacy != null && typeof legacy === 'object');
      if (!this.energyReadOnly) {
        // Once present, the coherent source-bound record supersedes its
        // compatibility mirror, including after a partially failed write.
        const totals = (state == null ? [legacy] : [state.generatedWh]).filter(validTotal);
        const stored = totals.length ? Math.max(...totals) : undefined;
        // A native one-Wh rounded display is not evidence that a precise
        // checkpoint is behind. Recover genuinely newer projections only.
        if (validTotal(projectedWh) && (stored === undefined || projection !== Math.round(stored) / 1000)) {
          totals.push(projectedWh);
        }
        if (totals.length) {
          this.generatedWh = Math.max(...totals);
          this.energyKnown = true;
        } else if (legacy != null || state != null || projection != null) {
          this.energyReadOnly = true;
        }
      }
      if (this.energyReadOnly) this.error('Solar source/checkpoint requires reconciliation; preserving existing counters.');
      const boundSource = this.energySourceSn;
      this.energyCheckpoint = new EnergyCheckpoint(this.homey, async () => {
        if (this.energyReadOnly || !this.energyKnown) return;
        const currentState = this.getStoreValue('solarEnergyState');
        const currentLegacy = this.getStoreValue('generatedWh');
        if ((currentState != null && (currentState.version !== 1 || sourceSn(currentState.sourceSn) !== boundSource))
          || (currentLegacy != null && typeof currentLegacy === 'object')) {
          throw new Error('Solar checkpoint ownership changed; preserving unsupported state.');
        }
        const { generatedWh } = this;
        await this.setStoreValue('solarEnergyState', { version: 1, sourceSn: boundSource, generatedWh });
        await this.setStoreValue('generatedWh', generatedWh);
      });
      for (let i = 1; i <= 4; i += 1) {
        const cap = `measure_power.pv${i}`;
        if (this.hasCapability(cap)) {
          await this.removeCapability(cap).catch((e) => this.error(`remove ${cap}`, e));
        }
      }
      if (this.energyKnown) {
        this.energyCheckpoint.mark();
        await this.projectEnergy();
      }
      if (this.binding()) {
        if (this.energyKnown && !this.energyReadOnly) this.startLinkedAccounting();
        return;
      }
      // Startup and timer work share Base's drain, including already-started SDK writes.
      await this.refreshAttributionSettings().catch((e) => this.error('refresh PV attribution', e));
      if (this.isShuttingDown()) return;
      this.attributionTimer = this.homey.setInterval(() => {
        if (this.attributionPending) return;
        this.attributionPending = true;
        this.queueDeviceWork(() => this.refreshAttributionSettings())
          .catch((e) => this.error('refresh PV attribution', e))
          .finally(() => {
            this.attributionPending = false;
          });
      }, 30 * 60 * 1000);
    });
  }

  async applyQuota(quota: Record<string, any>, context?: QuotaSampleContext): Promise<void> {
    const binding = this.binding();
    if (binding) {
      await this.applyLinkedQuota(binding, quota, context);
      return;
    }
    if (context?.accountingDiscontinuity) this.lastTs = 0;
    if (!this.energySourceSn
      || sourceSn(this.getReadSn()) !== this.energySourceSn
      || (context?.sourceSn !== undefined && sourceSn(context.sourceSn) !== this.energySourceSn)) {
      this.lastTs = 0;
      return;
    }
    const raw = solarPowerWatts(quota);
    if (raw !== undefined) {
      const wallNow = Date.now();
      const now = context?.receivedAt ?? wallNow;
      if (!Number.isFinite(now) || now <= 0 || now > wallNow) {
        this.lastTs = 0;
        return;
      }
      if (this.lastReceiptTs > wallNow) {
        this.lastReceiptTs = 0;
        this.lastTs = 0;
      }
      if (now <= this.lastReceiptTs) return;
      this.lastReceiptTs = now;
      const dtMs = this.lastTs > 0 && now - this.lastTs <= STREAM_LIVE_TTL_MS ? now - this.lastTs : 0;
      this.lastTs = now;
      const power = Math.max(0, raw); // solar must be non-negative when generating
      if (this.energyReadOnly) {
        this.lastTs = 0;
        await this.applyLiveReading('measure_power', power, now);
        return;
      }
      const wasKnown = this.energyKnown;
      this.energyKnown = true;
      const next = integratePositivePower(this.generatedWh, power, dtMs);
      if (validTotal(next) && next !== this.generatedWh) {
        this.generatedWh = next;
        this.energyCheckpoint?.mark();
      }
      if (!wasKnown) this.energyCheckpoint?.mark();
      await this.applyLiveReading('measure_power', power, now);
      await this.projectEnergy();
    }
  }

  private async projectEnergy(): Promise<void> {
    const projection = this.getCapabilityValue('meter_power');
    const total = this.generatedWh / 1000;
    const next = validTotal(projection) ? Math.max(projection, total) : total;
    if (projection !== next) {
      await this.setCapabilityValue('meter_power', next).catch((e) => this.error('meter_power', e));
    }
  }

  protected async onTeardown(): Promise<void> {
    this.verified = undefined;
    this.linkedSubscribed = false;
    this.linkedGeneration?.invalidate();
    if (this.safetyTimer) this.homey.clearInterval(this.safetyTimer);
    this.safetyTimer = undefined;
    this.stopLiveReadings();
    if (this.attributionTimer) this.homey.clearInterval(this.attributionTimer);
    this.attributionTimer = null;
    this.lastTs = 0;
    this.lastReceiptTs = 0;
    await this.energyCheckpoint?.close();
  }

  private async refreshAttributionSettings(): Promise<void> {
    if (this.binding()) return;
    const generation = this.lifecycleGeneration;
    const mainSn = this.getReadSn();
    const units = (await collectStreamUnits(this.client)).filter((u) => u.mainSn === mainSn);
    if (this.isShuttingDown() || generation !== this.lifecycleGeneration || mainSn !== this.getReadSn()) return;
    const lines = units.map((u, idx) => {
      const name = u.device.deviceName || `STREAM Unit ${idx + 1}`;
      const pv: string[] = [];
      for (let i = 1; i <= 4; i += 1) {
        const watts = perPvWatts(u.quota, i);
        if (watts !== undefined) pv.push(`PV${i} ${Math.round(watts)} W`);
      }
      return `${name}: ${pv.length ? pv.join(', ') : 'no PV input reported'}`;
    });
    await this.setSettings({
      aggregation_source: `Whole STREAM system (${units.length || 1} unit${units.length === 1 ? '' : 's'})`,
      pv_attribution: lines.length ? lines.join('\n') : 'No STREAM units found for this system yet.',
    }).catch((e) => this.error('set PV attribution settings', e));
  }
};
