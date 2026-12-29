import Homey from 'homey';
import { performance } from 'node:perf_hooks';
import { observeProjection } from '../../lib/solarProgress';
import { LinkedSolarTracking } from '../../lib/linkedSolarTracking';
import { EnergyWatch, View } from '../../lib/energyFlows';
import { solarSupply } from '../../lib/energyAdvice';
import { STREAM_5000_POWER_FRESH_MS } from '../../lib/stream5000Readings';
import { solarContributorKey, solarSystems, systemSolarWatts } from '../../lib/stream5000SolarSystems';
import { isSupportedStream5000Sn } from '../../lib/stream5000Models';
import { EnergyCheckpoint } from '../../lib/EnergyCheckpoint';
import { getApp } from '../../lib/appApi';
import { appAccountBinding, appAuthClientFromSettings, clearSavedAppAuthCreds } from '../../lib/appAuthPairing';
import { clientFromSettings, getSavedCreds } from '../../lib/pairing';
import type { EcoFlowAppAuthClient } from '../../lib/EcoFlowAppAuthClient';
import { hasOtherAppAuthDevices } from '../../lib/appAuthConsumers';
import {
  listenSolar, SolarGeneration, solarStoredWh, isSolarUnit, resolveSolarRelay,
} from '../../lib/stream5000Solar';

const RELAY_RECHECK_MS = 60000;
const RELAY_MAX_AGE_MS = 2 * RELAY_RECHECK_MS;

module.exports = class Stream5000SolarDevice extends Homey.Device {
  private readonly linkedTracking = new LinkedSolarTracking();
  private generation?: SolarGeneration;
  private checkpoint?: EnergyCheckpoint;
  private energyKnown = false;
  private timer?: NodeJS.Timeout;
  private unlisten?: () => void;
  private attaching?: Promise<void>;
  private projecting?: Promise<void>;
  private dirty = false;
  private stopped = true;
  private revision = 0;
  private retryAfter = 0;
  private adopting = false;
  private systemOff?: () => void;
  private lastSystemPvAt?: number;
  private systemCheck?: { originals?: number; at: number; contributors: string; members: string[]; main: string; scope: object };
  private lastMembers: string[] = [];
  private pendingReporter?: { main: string; at: number; membership: string; owners: string };
  private reason?: 'confirming' | 'changed';
  private relay?: string;
  private relayCheckedAt = 0;
  // Each tile owns just its handlers; MQTT shares the broker subscriptions.
  private readonly topicOwner = () => {};

  private waitingMessage(): string {
    if (this.reason) return this.homey.__(`solar5000.${this.reason}`);
    return this.homey.__(this.getStoreValue('solarSystemMain') ? 'solar5000.systemWaiting' : 'solar5000.waiting');
  }

  readonly energyWatch = new EnergyWatch(this, (now, surplus) => this.solarView(now, surplus));

  private solarView(now: number, surplus: boolean): View {
    if (!this.systemCheck) return {};
    const sample = this.getSolarComparison(this.getData().sn, now);
    if (!sample) return {};
    const solar = {
      value: sample.watts,
      at: sample.receivedAt,
      until: sample.receivedAt + STREAM_5000_POWER_FRESH_MS,
      epoch: sample.scope,
      companion: this.generation?.automationSession(),
    };
    return {
      solar,
      counter: { ...solar, value: sample.tileKwh },
      surplus: surplus ? solarSupply(this.homey, 'stream_5000_system', sample.main, solar, now) : undefined,
    };
  }

  async onInit(): Promise<void> {
    this.energyWatch.start('solar');
    const { sn } = this.getData();
    const stored = this.getStoreValue('solarGeneration');
    const displayed = this.getCapabilityValue('meter_power');
    const wh = solarStoredWh(stored, displayed, sn);
    this.energyKnown = wh !== null && (stored != null || displayed != null);
    this.stopped = false;
    await this.setUnavailable(this.waitingMessage()).catch(() => this.error('Solar availability update failed'));
    await this.setCapabilityValue('measure_power', null).catch(() => this.error('Solar power clear failed'));
    if (this.stopped) return;
    if (!(this.getStoreValue('solarSystemMain') ? isSupportedStream5000Sn(sn) : isSolarUnit(sn)) || wh === null) {
      await this.setUnavailable(this.homey.__('solar5000.history'));
      return;
    }
    const generation = new SolarGeneration(wh);
    this.generation = generation;
    this.checkpoint = new EnergyCheckpoint(this.homey, () => this.setStoreValue('solarGeneration', {
      version: 1, sn, wh: generation.wh,
    }));
    if (this.energyKnown && stored?.wh !== wh) this.checkpoint.mark();
    this.homey.settings.on('set', this.accountChanged);
    this.homey.settings.on('unset', this.accountChanged);
    this.timer = this.homey.setInterval(() => {
      this.expireSystem();
      this.expireRelay();
      this.refresh();
      this.attach()?.catch(() => this.error('Solar connection retry failed'));
    }, 5000);
    this.refresh();
    await this.attach();
  }

  private readonly accountChanged = (key: string) => {
    if (!['appAuthEmail', 'appAuthPassword', 'appAuthHost', 'accessKey', 'secretKey', 'host'].includes(key)) return;
    this.detach();
    this.retryAfter = 0;
    this.refresh();
  };

  private attach(): Promise<void> | undefined {
    if (this.stopped || !this.generation || this.attaching) return this.attaching;
    const untilRetry = this.retryAfter - Date.now();
    if (untilRetry > 0 && untilRetry <= RELAY_RECHECK_MS) return undefined;
    this.retryAfter = Date.now() + RELAY_RECHECK_MS;
    const { revision } = this;
    const active = () => !this.stopped && revision === this.revision;
    const { sn } = this.getData();
    this.attaching = (async () => {
      const client = appAuthClientFromSettings(this.homey);
      if (!active()) return;
      if (!client || appAccountBinding(await client.getSession()) !== this.getStoreValue('solarAccountBinding')) {
        if (active()) this.detach();
        return;
      }
      if (!active()) return;
      if (this.getStoreValue('solarSystemMain')) {
        await this.attachSystem(client, active);
        return;
      }
      const app = getApp(this.homey);
      if (!this.unlisten) {
        if (!await app.subscribeAppRealtime(sn, this.topicOwner, active)) return;
        if (!active()) {
          app.unsubscribeAppRealtime(sn, this.topicOwner);
          return;
        }
        this.unlisten = listenSolar(this.homey.app, sn, (reporter, watts, receipt) => {
          if (!active() || !this.generation) return;
          this.expireRelay();
          if (reporter !== sn && reporter !== this.relay) return;
          if (!this.checkMeterBeforeSample()) return;
          const before = this.generation.wh;
          if (!this.generation.observe(reporter, watts, receipt, Date.now())) return;
          if (this.generation.wh !== before) this.checkpoint?.mark();
          this.refresh();
        });
      }
      await this.refreshRelay(client, sn, active);
    })().catch(() => {
      if (active()) {
        this.pendingReporter = undefined; this.releaseSystem(); this.releaseRelay();
      }
      this.error('Solar source connection unavailable');
    }).finally(() => {
      this.attaching = undefined;
    });
    return this.attaching;
  }

  // An explicit in-place change preserves Homey's immutable device identity, Insights
  // and the existing Wh checkpoint. Never pool counters from other paired tiles.
  private async proposedCoverage() {
    const { revision } = this;
    if (this.stopped || !this.generation || this.getStoreValue('solarSystemMain')) throw Error('selection');
    const client = appAuthClientFromSettings(this.homey);
    if (!client || appAccountBinding(await client.getSession()) !== this.getStoreValue('solarAccountBinding')) throw Error('account');
    const key = solarContributorKey(this, this);
    const groups = await solarSystems(this, await client.getDeviceList(), this);
    const group = groups.find((g) => g.units.includes(this.getData().sn));
    if (!group?.membership || group.occupied || this.stopped || revision !== this.revision
      || key !== solarContributorKey(this, this) || this.getStoreValue('solarSystemMain')) throw Error('selection');
    return {
      main: group.main, membership: group.membership, count: group.units.length, originals: group.originals || 0, revision, key, at: Date.now(),
    };
  }

  async reviewSystemSolar() {
    if (this.adopting) throw Error('selection');
    return this.proposedCoverage();
  }

  async adoptSystemSolar(expected: { main: string; membership: string; revision: number; key: string; at: number }): Promise<void> {
    if (this.stopped || this.adopting || !this.generation) throw Error(this.homey.__('solar5000.selection'));
    if (this.getStoreValue('solarSystemMain')) {
      if (this.reason) throw Error(this.waitingMessage());
      return;
    }
    if (!expected) throw Error(this.homey.__('solar5000.selection'));
    this.adopting = true;
    const { revision } = this;
    try {
      const group = await this.proposedCoverage();
      const { key } = group;
      const age = Date.now() - expected.at;
      if (!Number.isSafeInteger(age) || age < 0 || age >= 60000 || expected.main !== group.main
        || expected.membership !== group.membership || expected.revision !== group.revision || expected.key !== key) throw Error(this.homey.__('solar5000.selection'));
      await this.setStoreValue('solarMembershipV1', group.membership);
      if (this.stopped || revision !== this.revision || key !== solarContributorKey(this, this)) throw Error();
      await this.setStoreValue('solarSystemMain', group.main);
      this.detach();
      await this.attaching;
      this.retryAfter = 0;
      this.refresh();
      await this.attach();
    } finally {
      this.adopting = false;
    }
  }

  private async attachSystem(client: EcoFlowAppAuthClient, active: () => boolean): Promise<void> {
    const at = Date.now();
    const key = solarContributorKey(this, this);
    const saved = this.getStoreValue('solarSystemMain');
    const groups = await solarSystems(this, await client.getDeviceList(), this);
    if (!active()) return;
    const matches = groups.filter((g) => g.units.includes(this.getData().sn));
    const group = matches[0];
    const current = () => active() && solarContributorKey(this, this) === key
      && saved === this.getStoreValue('solarSystemMain') && Date.now() >= at && Date.now() - at < RELAY_RECHECK_MS;
    const prior = this.getStoreValue('solarMembershipV1');
    if (matches.length !== 1 || group.occupied || !group.membership || !current()
      || (prior == null ? saved !== group.main : prior !== group.membership)) {
      this.pendingReporter = undefined;
      this.reason = 'changed';
      this.releaseSystem();
      await this.setUnavailable(this.waitingMessage());
      return;
    }
    const { main, membership } = group;
    const members = group.units.slice().sort();
    // Bootstrap an old tile only while its saved reporter still matches.
    if (prior == null) {
      await this.setStoreValue('solarMembershipV1', membership);
      if (!current() || this.getStoreValue('solarMembershipV1') !== membership) return;
    }
    this.lastMembers = members;
    const previous = this.systemCheck?.main ?? saved;
    if (main !== previous) {
      this.releaseSystem();
      const pending = this.pendingReporter;
      if (!members.includes(previous) || !members.includes(main)) {
        this.reason = 'changed';
        this.pendingReporter = undefined;
        await this.setUnavailable(this.waitingMessage());
        return;
      }
      if (!pending || pending.main !== main || pending.owners !== key || pending.membership !== membership
        || at - pending.at < RELAY_RECHECK_MS || at - pending.at >= RELAY_MAX_AGE_MS) {
        this.pendingReporter = {
          main, at, membership, owners: key,
        };
        this.reason = 'confirming';
        await this.setUnavailable(this.waitingMessage());
        return;
      }
    }
    this.pendingReporter = undefined;
    this.reason = undefined;
    const old = this.systemCheck;
    const scope = old && old.main === main && old.contributors === key && old.members.join(',') === members.join(',')
      ? old.scope : {};
    if (old && scope !== old.scope) {
      // Keep the same subscription and lifetime Wh, never interpolate between different systems.
      this.lastSystemPvAt = undefined;
      this.generation?.invalidate();
      this.refresh();
    }
    this.systemCheck = {
      at, contributors: key, members, main, scope, originals: group.originals,
    };
    if (this.systemOff) return;
    const app = getApp(this.homey);
    let detach: () => void;
    type Reading = { watts: number | null; receipt: import('../../lib/EcoFlowAppMqtt').AppFrameDelivery };
    let registering = true;
    let pending: Reading | undefined;
    const apply = ({ watts, receipt }: Reading) => {
      if (!active() || !this.generation || this.systemOff !== detach || !receipt.isCurrent?.()) return;
      this.expireSystem();
      if (!this.systemCheck || !this.checkMeterBeforeSample()) return;
      const before = this.generation.wh;
      if (this.generation.observe(main, watts, receipt, Date.now())) {
        this.lastSystemPvAt = watts === null ? undefined : receipt.receivedAt;
        if (this.generation.wh !== before) this.checkpoint?.mark();
        this.refresh();
      }
    };
    const handler: import('../../lib/EcoFlowMqtt').QuotaHandler = (quota, delivery) => {
      if (!active() || (!registering && this.systemOff !== detach) || !delivery?.isCurrent?.()
        || delivery.retained !== false || delivery.duplicate !== false || !Number.isSafeInteger(delivery.connectionEpoch)
        || delivery.connectionEpoch! < 1 || !Number.isSafeInteger(delivery.receivedAt)
        || delivery.receivedAt <= 0 || delivery.receivedAt > Date.now()) return;
      const watts = systemSolarWatts(main, quota);
      if (watts === undefined) return;
      const reading = { watts, receipt: { ...delivery, receivedMonoMs: performance.now() } };
      if (!registering) apply(reading);
      // The shared listener can deliver before subscribeRealtime resolves.
      // Retain only the newest parsed reading, with both original clocks.
      else if (!pending || delivery.receivedAt >= pending.receipt.receivedAt) pending = reading;
    };
    const offline = (online: boolean) => {
      if (online || !active()) return;
      pending = undefined;
      if (this.systemOff === detach) {
        this.lastSystemPvAt = undefined;
        this.generation?.invalidate(); this.refresh();
      }
    };
    detach = () => app.unsubscribeRealtime(main, handler, offline);
    try {
      if (await app.subscribeRealtime(main, handler, offline, active) && active() && this.systemCheck
        && current() && this.getStoreValue('solarMembershipV1') === membership) this.systemOff = detach;
    } finally {
      registering = false;
      if (this.systemOff !== detach) {
        pending = undefined;
        detach();
      }
    }
    if (pending) {
      const latest = pending;
      pending = undefined;
      apply(latest);
    }
  }

  // Passive comparison only. Never call expireSystem or refresh from a diagnostic read.
  getSolarComparison(address: string, now: number) {
    const check = this.systemCheck;
    if (!check || !this.systemOff || this.stopped || !this.getAvailable() || !check.members.includes(address)
      || now < check.at || now - check.at >= RELAY_MAX_AGE_MS
      || check.contributors !== solarContributorKey(this, this)) return null;
    const sample = this.generation?.comparison(check.main, now);
    const tileKwh = this.getCapabilityValue('meter_power');
    if (!sample || this.getCapabilityValue('measure_power') !== sample.watts
      || (tileKwh !== sample.wh / 1000 && tileKwh !== Math.round(sample.wh) / 1000)) return null;
    return {
      ...sample, tileKwh, epoch: this.generation?.automationSession(), main: check.main, scope: check.scope,
    };
  }

  // Runtime proof only. The paired identity and the saved reporter stay immutable.
  blocksReporter(anchor: string) {
    return Boolean(this.reason && !this.stopped && (this.lastMembers.includes(anchor)
      || this.getData().sn === anchor || this.getStoreValue('solarSystemMain') === anchor));
  }

  verifiedReporter(anchor: string, saved: string, now: number) {
    const check = this.systemCheck;
    if (!check || this.stopped || !this.systemOff || now < check.at || now - check.at >= RELAY_MAX_AGE_MS
      || ![anchor, saved, check.main].every((id) => check.members.includes(id))
      || check.contributors !== solarContributorKey(this, this)) return undefined;
    return check.main;
  }

  settingsSolar(now: number) {
    const saved = this.getStoreValue('solarSystemMain');
    const main = saved && this.verifiedReporter(this.getData().sn, saved, now);
    let reason: string | undefined;
    if (this.stopped) reason = 'offline';
    else if (this.reason || (saved && !main)) reason = this.reason === 'changed' ? 'conflict' : 'unverified';
    else if (this.linkedTracking.warning) reason = 'mismatch';
    else if (!this.getAvailable()) reason = 'offline';
    return {
      main,
      kind: saved ? 'linked' : 'unit',
      members: main ? this.systemCheck?.members : undefined,
      originals: main ? this.systemCheck?.originals : undefined,
      progress: this.generation?.progress.snapshot(now, STREAM_5000_POWER_FRESH_MS, reason) ?? { status: 'waiting' },
    };
  }

  solarRouteStatus() {
    if (!this.getStoreValue('solarSystemMain')) return 'unit';
    if (this.reason) return this.reason;
    if (!this.systemCheck || !this.systemOff) return 'systemWaiting';
    const report = this.getSolarComparison(this.getData().sn, Date.now());
    if (!report) return 'waitingPv';
    if (this.linkedTracking.warning) return 'disagreement';
    if (report.watts === 0) return 'zero';
    return this.systemCheck.main === this.getStoreValue('solarSystemMain') ? 'generating' : 'switched';
  }

  currentSolarReporter() {
    return this.systemCheck?.main;
  }

  // Read-only support evidence. A grant or an unrelated quota is not a PV sample.
  getSystemSolarDiagnostics() {
    const now = Date.now();
    const age = (at?: number) => (at !== undefined && now >= at ? Math.floor((now - at) / 1000) : null);
    return {
      listenerRegistered: !!this.systemOff,
      sourceCheckAgeSec: age(this.systemCheck?.at),
      lastPvAgeSec: age(this.lastSystemPvAt),
    };
  }

  private expireSystem(): void {
    const check = this.systemCheck;
    if (!check) return;
    try {
      const age = Date.now() - check.at;
      if (age >= 0 && age < RELAY_MAX_AGE_MS && check.contributors === solarContributorKey(this, this)) return;
    } catch { /* An unavailable driver cannot establish exclusive ownership. */ }
    this.releaseSystem();
  }

  private releaseSystem(): void {
    if (!this.systemCheck && !this.systemOff) return;
    this.linkedTracking.reset(this);
    this.systemCheck = undefined;
    this.lastSystemPvAt = undefined;
    this.systemOff?.();
    this.systemOff = undefined;
    this.generation?.invalidate();
    this.refresh();
  }

  private async refreshRelay(client: EcoFlowAppAuthClient, sn: string, active: () => boolean): Promise<void> {
    const started = Date.now();
    const inventory = await client.getDeviceList();
    if (!active()) return;
    const creds = getSavedCreds(this.homey);
    const main = await resolveSolarRelay(sn, inventory, creds.accessKey || creds.secretKey
      ? () => clientFromSettings(this).getMainSn(sn, { fresh: true, signal: AbortSignal.timeout(10000) })
      : undefined);
    if (!active()) return;
    const elapsed = Date.now() - started;
    if (elapsed < 0 || elapsed >= RELAY_RECHECK_MS) {
      this.releaseRelay();
      return;
    }
    if (this.relay !== main) {
      const app = getApp(this.homey);
      this.releaseRelay();
      if (main && await app.subscribeAppRealtime(main, this.topicOwner, active)) {
        if (!active()) {
          app.unsubscribeAppRealtime(main, this.topicOwner);
          return;
        }
        this.relay = main;
      }
    }
    this.relayCheckedAt = started;
  }

  private checkMeterBeforeSample(): boolean {
    try {
      if (this.generation?.retainFloor(this.getCapabilityValue('meter_power'))) this.checkpoint?.mark();
      return true;
    } catch {
      // A failed SDK read must not escape a synchronous subscription callback.
      this.generation?.invalidate();
      this.refresh();
      return false;
    }
  }

  /** Account every accepted receipt synchronously. Coalesce only SDK projections. */
  private refresh(): void {
    if (this.stopped || !this.generation) return;
    this.dirty = true;
    if (this.projecting) return;
    this.projecting = (async () => {
      while (this.dirty && !this.stopped) {
        this.dirty = false;
        const old = this.getCapabilityValue('meter_power');
        if (this.generation!.retainFloor(old)) this.checkpoint?.mark();
        const watts = this.generation!.power(Date.now());
        const kWh = this.generation!.wh / 1000;
        // A missing checkpoint and missing tile alone do not establish a zero.
        if (!this.energyKnown && (watts !== null || old === 0 || kWh > 0)) {
          this.energyKnown = true;
          this.checkpoint?.mark();
        }
        if (this.energyKnown && (old == null || (typeof old === 'number' && old >= 0
          && old < kWh && old !== Math.round(this.generation!.wh) / 1000))) {
          const { progress } = this.generation!;
          try {
            await this.setCapabilityValue('meter_power', kWh);
            observeProjection(progress, this, kWh);
          } catch (error) {
            progress.readback(kWh, null);
            throw error;
          }
        }
        if (this.getCapabilityValue('measure_power') !== watts) await this.setCapabilityValue('measure_power', watts);
        if (watts === null && this.getAvailable()) await this.setUnavailable(this.waitingMessage());
        if (watts !== null && this.generation!.power(Date.now()) === watts && !this.getAvailable()) await this.setAvailable();
        const check = this.systemCheck;
        const point = check && this.generation?.comparison(check.main, Date.now());
        if (check && point && this.systemOff && this.getAvailable() && this.getCapabilityValue('measure_power') === point.watts) {
          this.linkedTracking.observe(this, check.main, {
            watts: point.watts, at: point.receivedAt, epoch: this.generation!.automationSession(),
          }, Date.now());
        } else this.linkedTracking.reset(this);
        this.energyWatch.tick(true);
      }
    })().catch(async () => {
      this.error('Solar reading projection failed');
      await this.setUnavailable(this.waitingMessage()).catch(() => {});
    }).finally(() => {
      this.projecting = undefined;
    });
  }

  private expireRelay(): void {
    const age = Date.now() - this.relayCheckedAt;
    if (this.relay && (age < 0 || age >= RELAY_MAX_AGE_MS)) this.releaseRelay();
  }

  private releaseRelay(): void {
    if (!this.relay) return;
    const previous = this.relay;
    this.relay = undefined;
    this.generation?.invalidate(previous);
    getApp(this.homey).unsubscribeAppRealtime(previous, this.topicOwner);
    this.refresh();
  }

  private detach(): void {
    this.releaseSystem();
    this.releaseRelay();
    this.pendingReporter = undefined;
    this.revision++;
    if (this.unlisten) {
      this.unlisten();
      this.unlisten = undefined;
      getApp(this.homey).unsubscribeAppRealtime(this.getData().sn, this.topicOwner);
    }
    this.generation?.invalidate();
  }

  async onUninit(): Promise<void> {
    this.energyWatch.stop();
    this.stopped = true;
    if (this.timer) this.homey.clearInterval(this.timer);
    this.homey.settings.removeListener('set', this.accountChanged);
    this.homey.settings.removeListener('unset', this.accountChanged);
    this.detach();
    await Promise.all([this.attaching, this.projecting]);
    await this.checkpoint?.close();
  }

  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- finish the final checkpoint before clearing shared credentials.
  async onDeleted(): Promise<void> {
    await this.onUninit();
    if (!hasOtherAppAuthDevices(this.homey, this)) clearSavedAppAuthCreds(this.homey);
  }
};
