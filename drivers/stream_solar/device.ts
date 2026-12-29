'use strict';

import { createHash } from 'node:crypto';
import { EnergyWatch, View } from '../../lib/energyFlows';
import { solarSupply } from '../../lib/energyAdvice';
import { AlertDispatch } from '../../lib/streamSystemAlerts';
import { BaseEcoFlowDevice, QuotaSampleContext } from '../../lib/BaseEcoFlowDevice';
import { perPvWatts, solarPowerWatts } from '../../lib/streamMapping';
import { integratePositivePower } from '../../lib/energyIntegration';
import { collectStreamUnits } from '../../lib/streamPairing';
import {
  inspectOriginalRoute, ORIGINAL_VERIFY_MS, originalRouteCurrent, OriginalRoute, sameOriginalSelection,
} from '../../lib/originalSolarRoute';
import { EnergyCheckpoint } from '../../lib/EnergyCheckpoint';
import { STREAM_LIVE_TTL_MS } from '../../lib/StreamLiveReadings';

import { appAccountBinding, appAuthClientFromSettings } from '../../lib/appAuthPairing';
import { SolarProgress, observeProjection } from '../../lib/solarProgress';
import { STREAM_5000_POWER_FRESH_MS } from '../../lib/stream5000Readings';
import { LinkedSolarTracking } from '../../lib/linkedSolarTracking';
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
  private originalProgress = new SolarProgress();

  settingsSolar(now: number) {
    const binding = this.binding();
    const verified = binding && this.linkedVerified() && this.linkedSubscribed;
    const main = binding ? verified && binding.main : this.getOriginalSolarReporter();
    const members = binding ? this.verified?.members : this.original?.members;
    const progress = binding ? this.linkedGeneration?.progress : this.originalProgress;
    let reason: string | undefined;
    if (this.energyReadOnly) reason = 'blocked';
    else if (!main || this.changingSource) reason = 'unverified';
    else if (binding ? this.linkedTracking.warning : this.trackingReference(this.lastAppliedPv)) reason = 'mismatch';
    else if (!this.getAvailable()) reason = 'offline';
    return {
      main,
      kind: binding ? 'linked' : 'original',
      originals: verified ? this.verified?.originals : undefined,
      members: main ? members : undefined,
      progress: progress?.snapshot(now, binding ? STREAM_5000_POWER_FRESH_MS : STREAM_LIVE_TTL_MS, reason) ?? { status: 'waiting' },
    };
  }

  private generatedWh = 0;
  private lastTs = 0;
  private lastAppliedPv = 0;
  private routeId = {};
  private lastReceiptTs = 0;
  private attributionTimer: NodeJS.Timeout | null = null;
  private attributionTask?: Promise<void>;
  private readonly solarAlerts = new AlertDispatch();
  private mismatch?: { start: number; reference: number; tile: number; warned: boolean };
  private inputLabels = new Map<string, string>();
  private energyCheckpoint?: EnergyCheckpoint;
  private energySourceSn: string | undefined;
  private energyKnown = false;
  private energyReadOnly = false;

  private readonly linkedTracking = new LinkedSolarTracking();
  private linkedGeneration?: SolarGeneration;
  private verified?: { originals: number; membership: string; at: number; owners: string; credentials: string; members: string[]; scope: object };
  private verifying?: Promise<void>;
  private safetyTimer?: NodeJS.Timeout;
  private changingSource = false;
  private linkedSubscribed = false;
  private subscribing?: Promise<boolean>;

  // Route changes must never change the owner of the accumulated Wh record.
  private original?: OriginalRoute;
  private originalPoll?: Promise<void>;
  private originalReadRequested = false;
  private originalAttempt?: number;
  private originalEpoch?: number;
  private originalSubscribed = false;
  private originalStarted = false;

  private originalCurrent(): boolean {
    return originalRouteCurrent(this, this.original)
      && (this.energyReadOnly || this.getStoreValue('solarOriginalScope') === this.original?.scope);
  }

  getOriginalSolarReporter(): string | undefined {
    return this.originalCurrent() ? this.original?.main : undefined;
  }

  async reviewOriginalSource(): Promise<OriginalRoute> {
    if (this.binding() || this.isShuttingDown() || this.energyReadOnly || !this.originalAnchorValid()) {
      throw Error(this.homey.__('original_solar.unavailable'));
    }
    const stamp = this.getStoreValue('solarOriginalScope');
    if (stamp != null && (typeof stamp !== 'string' || !/^[a-f0-9]{64}$/.test(stamp))) throw Error('Unknown Solar scope');
    return inspectOriginalRoute(this);
  }

  async confirmOriginalSource(expected: OriginalRoute): Promise<void> {
    if (this.changingSource || !originalRouteCurrent(this, expected)) throw Error('Solar selection expired');
    this.changingSource = true;
    try {
      await this.originalPoll;
      const generation = this.lifecycleGeneration;
      const route = await this.reviewOriginalSource();
      if (!sameOriginalSelection(expected, route)) throw Error('Solar group changed');
      await this.queueDeviceWork(async () => {
        await this.energyCheckpoint?.flush();
        if (generation !== this.lifecycleGeneration || !originalRouteCurrent(this, expected)
          || this.isShuttingDown() || this.binding()) throw Error('Solar review expired');
        await this.selectOriginal(route, true);
      });
      if (generation !== this.lifecycleGeneration || this.original !== route || !this.originalCurrent()) {
        throw Error('Solar selection interrupted');
      }
    } finally {
      this.changingSource = false;
    }
    await this.poll();
  }

  private originalAnchorValid(): boolean {
    const stored = this.getStoreValue('mainSn');
    return Boolean(this.energySourceSn) && (stored == null || sourceSn(stored) === this.energySourceSn);
  }

  private async withdrawOriginal(reason?: string): Promise<void> {
    this.mismatch = undefined;
    this.solarAlerts.reset();
    this.original = undefined;
    this.routeId = {};
    this.originalEpoch = undefined;
    this.originalSubscribed = false;
    this.unsubscribeSupportedRealtime();
    this.lastTs = 0;
    this.lastReceiptTs = 0;
    this.resetLiveReadingReceipts();
    if (this.getCapabilityValue('measure_power') !== null) await this.setCapabilityValue('measure_power', null);
    if (reason) {
      const message = this.homey.__(reason);
      await this.setOnlineState(false, message);
      if (this.getSetting('aggregation_source') !== message || this.getSetting('pv_attribution') !== message) {
        await this.setSettings({ aggregation_source: message, pv_attribution: message });
      }
    }
  }

  private async selectOriginal(route: OriginalRoute, confirmed = false): Promise<void> {
    const stamp = this.getStoreValue('solarOriginalScope');
    const valid = () => !this.isShuttingDown() && !this.binding() && this.originalAnchorValid()
      && originalRouteCurrent(this, route, ORIGINAL_VERIFY_MS);
    if (!valid()) throw Error('Solar route changed');
    const same = stamp == null ? route.main === this.energySourceSn : stamp === route.scope;
    if ((!same && !confirmed) || (this.energyReadOnly && route.main !== this.energySourceSn)) {
      await this.withdrawOriginal('original_solar.needsReview');
      return;
    }
    const continuous = this.original && this.originalCurrent() && sameOriginalSelection(this.original, route);
    if (!continuous) await this.withdrawOriginal();
    if (!valid()) throw Error('Solar route expired');
    if (!this.energyReadOnly && stamp !== route.scope) await this.setStoreValue('solarOriginalScope', route.scope);
    if (!valid()) throw Error('Solar route expired');
    if (!continuous) this.originalProgress = new SolarProgress();
    this.original = route;
    if (!continuous) await this.showInputs(route.members);
  }

  private async runOriginalPoll(read: boolean): Promise<void> {
    if (this.isShuttingDown() || this.changingSource || this.binding()) return;
    // A verification tick can coincide with a slow user-configured REST poll.
    // Join the check without losing the scheduled read or adding another one.
    this.originalReadRequested ||= read;
    if (!this.originalPoll) {
      const task = this.pollOriginal().finally(() => {
        if (this.originalPoll === task) {
          this.originalPoll = undefined;
          this.originalReadRequested = false;
        }
      });
      this.originalPoll = task;
    }
    await this.originalPoll;
  }

  private async pollOriginal(): Promise<void> {
    const lifecycle = this.lifecycleGeneration;
    const active = () => !this.isShuttingDown() && !this.binding() && lifecycle === this.lifecycleGeneration;
    const now = Date.now();
    const elapsed = now - (this.originalAttempt ?? -Infinity);
    if ((this.original && !this.originalCurrent()) || elapsed < 0 || elapsed >= ORIGINAL_VERIFY_MS) {
      this.originalAttempt = now;
      try {
        const route = await inspectOriginalRoute(this);
        if (!active()) return;
        await this.queueDeviceWork(() => this.selectOriginal(route));
      } catch {
        if (active()) await this.queueDeviceWork(() => this.withdrawOriginal('original_solar.unavailable'));
        return;
      }
    }
    if (!active() || !this.originalCurrent() || this.changingSource) return;
    if (this.originalStarted && !this.originalSubscribed) await this.connectRealtime();
    if (this.originalReadRequested && active() && this.originalCurrent()) await super.poll();
  }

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
    this.linkedTracking.reset(this);
    this.linkedGeneration?.invalidate();
    this.resetLiveReadingReceipts();
  }

  async reviewLinkedSource() {
    const client = appAuthClientFromSettings(this.homey);
    const error = () => Error(this.homey.__('solar5000.topology'));
    if (!client || !this.energyKnown || this.energyReadOnly || this.isShuttingDown()) throw error();
    const account = appAccountBinding(await client.getSession());
    const groups = await solarSystems(this, await client.getDeviceList(), this, this.getData().sn);
    if (groups.length !== 1 || !isSupportedStream5000Sn(groups[0].main) || client !== appAuthClientFromSettings(this.homey)) throw error();
    if (groups[0].occupied) throw Error(this.homey.__('original_solar.unavailable'));
    const {
      membership, originals = 0, main, units,
    } = groups[0];
    if (!membership || !units.length) throw error();
    return {
      main, account, membership, originals, members: units.slice().sort(), at: Date.now(),
    };
  }

  async confirmLinkedSource(expected: Binding & { membership: string; at: number }): Promise<void> {
    if (this.changingSource || this.binding()) throw Error(this.homey.__('solar5000.selection'));
    this.changingSource = true;
    try {
      const credentials = this.credentialsKey();
      const owners = solarContributorKey(this, this);
      const source = await this.reviewLinkedSource();
      if (source.membership !== expected.membership) throw Error(this.homey.__('solar5000.selection'));
      if (source.main !== expected.main || source.account !== expected.account) throw Error(this.homey.__('solar5000.selection'));
      await this.queueDeviceWork(async () => {
        await this.energyCheckpoint?.flush();
        if (this.isShuttingDown() || credentials !== this.credentialsKey() || owners !== solarContributorKey(this, this)
          || !this.energyKnown || this.energyReadOnly || this.binding()) throw Error(this.homey.__('solar5000.selection'));
        // One durable choice. The existing precise counter stays with the same Homey device.
        const age = Date.now() - expected.at;
        if (!Number.isSafeInteger(age) || age < 0 || age >= 60000) throw Error(this.homey.__('solar5000.selection'));
        await this.setStoreValue('originalSolarBinding', { main: source.main, account: source.account });
        this.startLinkedAccounting();
        this.mismatch = undefined;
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
    this.mismatch = undefined;
    this.solarAlerts.reset();
    this.original = undefined;
    this.inputLabels.clear();
    this.originalEpoch = undefined;
    if (this.safetyTimer) this.homey.clearInterval(this.safetyTimer);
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
    if (!this.binding()) {
      this.originalStarted = true;
      if (!this.originalCurrent()) return false;
      this.originalSubscribed = await super.connectRealtime();
      return this.originalSubscribed;
    }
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
      ...sample, tileKwh, epoch: this.linkedGeneration?.automationSession(), main: binding.main, scope: verified.scope,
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
    this.linkedTracking.reset(this);
    this.linkedGeneration?.invalidate();
    this.resetLiveReadingReceipts();
    if (this.getCapabilityValue('measure_power') !== null) await this.setCapabilityValue('measure_power', null);
    await this.setOnlineState(false, this.homey.__('solar5000.systemWaiting'));
  }

  protected async poll(): Promise<void> {
    const binding = this.binding();
    if (!binding) {
      await this.runOriginalPoll(true);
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
        const found = await this.reviewLinkedSource();
        const { members, originals, membership } = found;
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
          && old.membership === membership ? old.scope : {};
        if (old && scope !== old.scope) {
          // A change of members can change the PV total even when the main is unchanged.
          // Block queued readings from borrowing the next verification while we clear it.
          this.verified = undefined;
          await this.queueDeviceWork(() => this.invalidateLinked());
          if (this.isShuttingDown() || lifecycle !== this.lifecycleGeneration) return;
          checkCurrent();
        }
        this.verified = {
          at, owners, credentials, members, scope, originals, membership,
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
    const applied = await this.applyLiveReading('measure_power', watts, delivery.receivedAt);
    if (applied && this.linkedVerified() && !this.isShuttingDown() && this.getCapabilityValue('measure_power') === watts) {
      this.linkedTracking.observe(this, binding.main, {
        watts, at: delivery.receivedAt, epoch: generation.automationSession(),
      }, Date.now());
    } else this.linkedTracking.reset(this);
    await this.projectEnergy();
    this.energyWatch.tick(true);
  }

  protected getReadSn(): string {
    return this.original?.main || sourceSn(this.getStoreValue('mainSn')) || this.getData().sn;
  }

  protected requiredLiveReadings(): readonly string[] {
    return ['measure_power'];
  }

  readonly energyWatch = new EnergyWatch(this, (now, surplus) => this.solarView(now, surplus));

  private solarView(now: number, surplus: boolean): View {
    if (this.isShuttingDown() || !this.getAvailable() || this.energyReadOnly || this.changingSource || this.mqttOffline) return {};
    const binding = this.binding();
    if (!binding) {
      if (!this.original || !this.originalCurrent() || !this.lastTs || now < this.lastTs
        || now - this.lastTs >= STREAM_LIVE_TTL_MS || this.getLiveReadingFreshness().measure_power?.stale !== false
        || this.lastAppliedPv !== this.lastTs) return {};
      const value = this.getCapabilityValue('measure_power');
      if (!Number.isFinite(value) || value < 0 || value > 100000) return {};
      const solar = {
        at: this.lastTs, until: this.lastTs + STREAM_LIVE_TTL_MS, value, epoch: this.routeId,
      };
      const kwh = this.getCapabilityValue('meter_power');
      return {
        solar,
        counter: validTotal(kwh) && Math.abs(kwh * 1000 - this.generatedWh) <= 0.501 ? { ...solar, value: kwh } : undefined,
        surplus: surplus ? solarSupply(this.homey, 'stream', this.original.main, solar, now) : undefined,
      };
    }
    const sample = this.getSolarComparison(binding.main, now);
    if (!sample) return {};
    const solar = {
      value: sample.watts,
      at: sample.receivedAt,
      until: sample.receivedAt + STREAM_5000_POWER_FRESH_MS,
      epoch: sample.scope,
      companion: this.linkedGeneration?.automationSession(),
    };
    return {
      solar,
      counter: { ...solar, value: sample.tileKwh },
      surplus: surplus ? solarSupply(this.homey, 'stream_5000_system', sample.main, solar, now) : undefined,
    };
  }

  protected async onReady(): Promise<void> {
    this.energyWatch.start('solar');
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
      // A long custom REST interval must not let the verified reporting route expire.
      this.safetyTimer = this.homey.setInterval(() => {
        if (!this.binding() && !this.isShuttingDown() && (this.getSetting('poll_interval') as number) > 60) {
          this.runOriginalPoll(false).catch(() => this.error('Solar verification failed'));
        }
      }, ORIGINAL_VERIFY_MS);
      // Optional labels never hold up the verified system poll or live queue.
      // Only the final guarded settings write joins the device queue.
      const refresh = () => {
        if (this.attributionTask || this.isShuttingDown() || this.binding()) return;
        this.attributionTask = this.refreshAttributionSettings()
          .catch(() => this.error('PV input details unavailable'))
          .finally(() => {
            this.attributionTask = undefined;
          });
      };
      refresh();
      this.attributionTimer = this.homey.setInterval(refresh, 30 * 60 * 1000);
    });
  }

  async applyQuota(quota: Record<string, any>, context?: QuotaSampleContext): Promise<void> {
    const binding = this.binding();
    if (binding) {
      await this.applyLinkedQuota(binding, quota, context);
      return;
    }
    if (context?.accountingDiscontinuity) {
      this.lastTs = 0;
      this.mismatch = undefined;
    }
    if (!this.originalAnchorValid() || !this.originalCurrent()) {
      this.lastTs = 0;
      if (this.original) await this.withdrawOriginal('original_solar.unavailable');
      return;
    }
    if (context?.sourceSn !== undefined && sourceSn(context.sourceSn) !== sourceSn(this.getReadSn())) {
      this.lastTs = 0;
      return;
    }
    const delivery = context?.mqttDelivery;
    if (delivery && (delivery.retained || delivery.duplicate || delivery.isCurrent?.() === false)) return;
    if (delivery?.connectionEpoch !== undefined) {
      if (this.originalEpoch !== undefined && this.originalEpoch !== delivery.connectionEpoch) {
        this.lastTs = 0;
        this.mismatch = undefined;
      }
      if (this.originalEpoch !== delivery.connectionEpoch) this.routeId = {};
      this.originalEpoch = delivery.connectionEpoch;
    }
    const raw = solarPowerWatts(quota);
    if (raw !== undefined || Object.prototype.hasOwnProperty.call(quota, 'powGetPvSum')) {
      const wallNow = Date.now();
      const now = context?.receivedAt ?? wallNow;
      if (!Number.isFinite(now) || now <= 0 || now > wallNow
        || (this.original && wallNow - now > STREAM_LIVE_TTL_MS)) {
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
      if (raw === undefined || raw < 0 || raw > 100000) {
        this.lastTs = 0;
        this.mismatch = undefined;
        this.resetLiveReadingReceipts();
        await this.setCapabilityValue('measure_power', null);
        return;
      }
      const power = raw;
      this.originalProgress.accepted(now, power, !this.energyReadOnly && power > 0 ? dtMs : 0);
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
      const applied = await this.applyLiveReading('measure_power', power, now);
      await this.projectEnergy();
      this.lastAppliedPv = applied ? now : 0;
      this.energyWatch.tick(true);
      if (applied && power === 0) this.checkTracking(now);
      else this.mismatch = undefined;
    }
  }

  private trackingReference(tile: number) {
    if (this.binding() || this.changingSource || this.isShuttingDown() || this.energyReadOnly
      || !this.original || !this.originalCurrent() || this.getCapabilityValue('measure_power') !== 0
      || Date.now() < tile || Date.now() - tile > 30000) return null;
    try {
      const { main } = this.original;
      const matches = this.homey.drivers.getDriver('stream').getDevices()
        .map((battery: any) => battery.solarTrackingReference?.(main)).filter(Boolean);
      if (matches.length !== 1) return null;
      const { at, watts } = matches[0];
      if (!Number.isSafeInteger(at) || at > Date.now() || Math.abs(at - tile) > 30000
        || !Number.isFinite(watts) || watts < 50 || watts > 100000) return null;
      return { at, watts };
    } catch {
      return null;
    }
  }

  // Require repeated, aligned evidence for two minutes. A missing source,
  // a real night-time zero or a gap cannot be interpreted as lost generation.
  private checkTracking(tile: number) {
    const ref = this.trackingReference(tile);
    const last = this.mismatch;
    if (!ref) {
      this.mismatch = undefined;
      return;
    }
    if (!last || tile < last.tile || ref.at < last.reference || tile - last.tile > 75000 || ref.at - last.reference > 75000) {
      this.mismatch = {
        start: tile, reference: ref.at, tile, warned: false,
      };
      return;
    }
    if (ref.at === last.reference || tile === last.tile) return;
    last.reference = ref.at;
    last.tile = tile;
    if (last.warned || tile - last.start < 120000) return;
    last.warned = true;
    this.solarAlerts.send(this, 'solar', 'solar', { watts: ref.watts },
      () => this.mismatch === last && !!this.trackingReference(last.tile));
  }

  systemAlertCurrent(kind: 'solar', args: any, state: any) {
    return kind === 'solar' && this.solarAlerts.current('solar', args, state);
  }

  private async projectEnergy(): Promise<void> {
    const projection = this.getCapabilityValue('meter_power');
    const total = this.generatedWh / 1000;
    const next = validTotal(projection) ? Math.max(projection, total) : total;
    if (projection !== next) {
      const progress = this.binding() ? this.linkedGeneration?.progress : this.originalProgress;
      try {
        await this.setCapabilityValue('meter_power', next);
        if (progress) observeProjection(progress, this, next);
      } catch (e) {
        progress?.readback(next, null);
        this.error('meter_power', e);
      }
    }
  }

  protected async onTeardown(): Promise<void> {
    this.energyWatch.stop();
    this.mismatch = undefined;
    this.solarAlerts.reset();
    this.original = undefined;
    this.originalPoll = undefined;
    this.originalStarted = false;
    this.originalReadRequested = false;
    this.originalEpoch = undefined;
    this.originalSubscribed = false;
    this.originalAttempt = undefined;
    this.verified = undefined;
    this.linkedSubscribed = false;
    this.linkedTracking.reset(this);
    this.linkedGeneration?.invalidate();
    if (this.safetyTimer) this.homey.clearInterval(this.safetyTimer);
    this.safetyTimer = undefined;
    this.inputLabels.clear();
    this.stopLiveReadings();
    if (this.attributionTimer) this.homey.clearInterval(this.attributionTimer);
    await this.attributionTask;
    this.attributionTimer = null;
    this.lastTs = 0;
    this.lastReceiptTs = 0;
    await this.energyCheckpoint?.close();
  }

  private groupLabel(count: number): string {
    return this.homey.__('original_solar.group', { count: String(count) });
  }

  private async refreshAttributionSettings(): Promise<void> {
    if (this.binding()) return;
    const generation = this.lifecycleGeneration;
    if (this.originalStarted && !this.originalCurrent()) return;
    const mainSn = this.getReadSn();
    const current = this.original;
    const units = await collectStreamUnits(this.client);
    if (this.isShuttingDown() || generation !== this.lifecycleGeneration) return;
    await this.queueDeviceWork(async () => {
      if (this.isShuttingDown() || generation !== this.lifecycleGeneration || this.binding()
        || mainSn !== this.getReadSn() || (current && current !== this.original)
        || (this.originalStarted && !this.originalCurrent())) return;
      this.inputLabels.clear();
      units.forEach((u, idx) => {
        const name = u.device.deviceName || `STREAM Unit ${idx + 1}`;
        const pv: string[] = [];
        for (let i = 1; i <= 4; i += 1) {
          const watts = perPvWatts(u.quota, i);
          if (watts !== undefined) pv.push(`PV${i} ${Math.round(watts)} W`);
        }
        this.inputLabels.set(u.device.sn, `${name}: ${pv.join(', ') || this.homey.__('original_solar.noInput')}`);
      });
      await this.showInputs(this.original?.members || units.filter((u) => u.mainSn === mainSn).map((u) => u.device.sn));
    });
  }

  private async showInputs(members: string[]): Promise<void> {
    const lines = members.map((sn) => this.inputLabels.get(sn)).filter(Boolean);
    const count = members.length;
    await this.setSettings({
      aggregation_source: count ? this.groupLabel(count) : this.homey.__('original_solar.waitingInputs'),
      pv_attribution: lines.length ? lines.join('\n') : this.homey.__('original_solar.waitingInputs'),
    }).catch((e) => this.error('set PV attribution settings', e));
  }
};
