import Homey from 'homey';
import { randomUUID } from 'crypto';
import { PeakAdvice } from '../../lib/windowAdvice';
import { GridCoverage, type GridEvidence } from '../../lib/streamDailyEnergy';
import { PropertyAdvice, circuitView, sameReceiptPhases } from '../../lib/propertyAdvice';
import { EnergyWatch, View } from '../../lib/energyFlows';
import energyManifest from './driver.compose.json';
import type { Stream5000PhysicalUnitDevice } from '../../lib/Stream5000UnitDevice';
import { dualCtContextFailureSnapshot, dualCtEnergyRecoverySnapshot, DualCtSinglePhaseFeed } from '../../lib/dualCtRecoveryDiagnostics';
import { DualCtMessageEvidence } from '../../lib/dualCtMessageEvidence';
import { DualCtEnergyDetails } from '../../lib/dualCtEnergyDetails';
import { DUAL_CT_DISPLAY_SETTINGS } from '../../lib/dualCtDisplaySettings';
import { DualCtCommunityFeedback } from '../../lib/dualCtCommunityFeedback';
import { appAuthClientFromSettings, clearSavedAppAuthCreds } from '../../lib/appAuthPairing';
import { hasOtherAppAuthDevices } from '../../lib/appAuthConsumers';
import { DualCtHomeyEnergyContext, dualCtCredentialsRevision, ownComparisonMeter } from '../../lib/dualCtHomeyEnergyContext';
import { DualCtGridEnergySession } from '../../lib/dualCtGridEnergySession';
import { DualCtGridEnergyDeviceAdapter } from '../../lib/dualCtGridEnergyDeviceAdapter';
import { DualCtEnergyAuthority } from '../../lib/dualCtEnergyAdoption';
import { dualCtEnergyHomeyStorage, readDualCtEnergyCheckpoint, dualCtHomeyEnergyKwh } from '../../lib/dualCtEnergyCheckpoint';
import {
  DUAL_CT_ENERGY_RUNTIME_ENABLED, dualCtGridBinding, dualCtRelayCheckpointProfile, resolveDualCtGridEnergyContract,
} from '../../lib/dualCtGridEnergySource';
import { AppFrameDelivery } from '../../lib/EcoFlowAppMqtt';
import {
  DualCtLinkedEs21, LINK_RENEWAL_MS, LINKED_GRID_CAPABILITY, type LinkedPowerStatus, resolveLinkedEs21,
} from '../../lib/dualCtLinkedEs21';
import { clientFromSettings, hasSavedCreds } from '../../lib/pairing';
import { DualCtLiveDelivery } from '../../lib/dualCtLiveDelivery';
import { DualCtCt2FlowInput } from '../../lib/dualCtCt2FlowInput';
import {
  QualifiedGridNotifications, SustainedGridObservation, gridNotificationObservationMatches,
} from '../../lib/sustainedGridNotifications';

// Shared by every instance in this app process; never one authority per device.
const authority = new DualCtEnergyAuthority();
type FlowChannel = 'ct1' | 'ct2';

module.exports = class DualCtEnergyDevice extends Homey.Device {
  private startupFailure: { startupStage: string; context: unknown; admission: string | null } = { startupStage: 'idle', context: null, admission: null };
  private singlePhaseFeed = new DualCtSinglePhaseFeed();
  private messageEvidence = new DualCtMessageEvidence();
  private readonly communityFeedback = new DualCtCommunityFeedback();
  private readonly details = new DualCtEnergyDetails(this, () => Date.now(),
    () => this.adapter?.currentLinkedPhaseOne(this.getData().sn) ?? null,
    (now) => this.adapter?.publishedSinglePhaseWatts(this.getData().sn, now));

  private readonly linkedGrid = new DualCtLinkedEs21();
  private readonly dailyGrid = new GridCoverage();

  private observeSource(now: number) {
    const { adapter } = this;
    if (!adapter) return;
    const host = this.linkedGrid.host(now);
    let source: 'direct' | 'relay' | undefined;
    if (host && this.getStoreValue('dualCtEnergyMode') !== 'three_phase_community' && this.getAvailable()
      && this.meterSourceCurrent?.() && !this.gridNotificationAnchorPending) {
      if (adapter.hasFreshDirectProjection(now)) source = 'direct';
      else if (['displaying_linked_watts', 'phase_relay_available'].includes(this.linkedPowerStatus())) source = 'relay';
    }
    this.dailyGrid.observe(host, adapter, source, now);
  }

  dailyGridEvidence(host: string, now: number): GridEvidence | undefined {
    if (this.linkedGrid.host(now) !== host || !this.meterSourceCurrent?.() || this.gridNotificationAnchorPending
      || this.getStoreValue('dualCtEnergyMode') === 'three_phase_community' || !this.getAvailable()) return undefined;
    if (!this.adapter) return undefined;
    if (!ownComparisonMeter(this.homey, this.getData().sn)) return undefined;
    const evidence = this.dailyGrid.read(host, now, this.adapter);
    const point = this.adapter?.counterReference(now);
    if (evidence && point && point.wiring === 'single_phase' && this.ct1BelowDelivery?.isCurrent?.()) {
      evidence.meter = {
        at: point.receivedAt,
        scope: point.scope,
        imported: point.importedWh,
        exported: point.exportedWh,
      };
    }
    return evidence;
  }

  private detachGridListener?: () => void;
  private linkedProtection = { ready: false, pending: false, retryAt: 0 };
  private linkedReadStatus: LinkedPowerStatus = 'link_unverified';
  private generation = 0;
  private context: DualCtHomeyEnergyContext | null = null;
  private adapter: DualCtGridEnergyDeviceAdapter | null = null;
  private handler: ((payload: Buffer, topic: string) => void) | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = 30000;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private identityRefresh: Promise<void> | null = null;
  private lastRefresh = 0;
  private credentialRevision = '';
  private gridNotificationAnchorRevision = 0;
  private gridNotificationAnchorPending = false;
  private gridNotificationCard: any = null;
  private readonly reloadGridNotifications = () => this.gridNotifications.reload();
  private readonly gridNotifications = new QualifiedGridNotifications({
    loadRules: () => this.gridNotificationCard?.getArgumentValues(this) ?? Promise.resolve([]),
    readCurrent: () => {
      const now = Date.now();
      return { observation: this.currentGridNotificationObservation(now), now };
    },
    trigger: (tokens, state) => this.gridNotificationCard?.trigger(this, tokens, state) ?? Promise.resolve(),
    onError: () => (this as any).error?.('Grid notification arguments or delivery unavailable'),
  });

  readonly energyWatch = new EnergyWatch(this, (now) => this.meterView(now));

  private readonly previewBudget = new PeakAdvice();

  assessPeak(args: Record<string, unknown>) {
    const now = Date.now();
    return this.previewBudget.assess(args, this.meterView(now).direct, now);
  }

  private readonly advice = new PropertyAdvice();

  compareProperty(args: Record<string, unknown>, kind: 'grid' | 'ev') {
    const now = Date.now();
    return this.advice.compare(args, this.meterView(now).direct, now, kind);
  }

  private circuit?: { role: string; configuration: string; epoch: unknown };

  inspectCircuit(role: unknown) {
    const now = Date.now();
    const configuration = this.ct2FlowConfiguration();
    const input = this.meterView(now).ct2;
    if (!configuration || !input || typeof role !== 'string') throw Error('CT2');
    const result = circuitView(role, input, now);
    this.circuit = { role, configuration, epoch: input.epoch };
    return result;
  }

  settingsCircuits(now: number) {
    const { direct, ct2 } = this.meterView(now);
    const three = this.getStoreValue('dualCtEnergyMode') === 'three_phase_community';
    const fields = three && direct && this.details.phaseObservations(now);
    const circuit = ct2 && this.circuit?.configuration === this.ct2FlowConfiguration()
      && this.circuit?.epoch === ct2.epoch ? { role: this.circuit.role, watts: ct2.value } : undefined;
    return {
      circuit,
      phases: fields && direct ? sameReceiptPhases(fields, direct, now) : undefined,
      comparison: this.advice.view(direct, now),
    };
  }

  settingsGrid(now: number) {
    if (this.getStoreValue('dualCtEnergyMode') === 'three_phase_community') return undefined;
    const coverage = this.singlePhaseFeed.powerCoverage();
    return {
      main: this.getAvailable() && this.meterSourceCurrent?.() && !this.gridNotificationAnchorPending
        ? this.linkedGrid.host(now) : undefined,
      interruptions: coverage.interruptions,
      recoveries: coverage.recoveries,
      gapSec: this.singlePhaseFeed.lastPowerGap(now)?.ageSec,
      history: this.singlePhaseFeed.gapDetails(now),
    };
  }

  settingsMeterSource(now: number) {
    return this.getAvailable() ? this.adapter?.publishedSource(now) : null;
  }

  private meterView(now: number): View {
    if (!this.getAvailable() || !this.meterSourceCurrent?.() || this.gridNotificationAnchorPending
      || this.getStoreValue('dualCtEnergyConsent') !== 1 || this.credentialRevision !== dualCtCredentialsRevision(this.homey)) return {};
    const read = (channel: FlowChannel) => {
      const x = this.currentBelowObservation(channel, now);
      return x && now >= x.receivedAt && now < x.validUntil ? {
        value: x.powerW, at: x.receivedAt, until: x.validUntil, epoch: x.generation,
      } : undefined;
    };
    const direct = read('ct1');
    const status = direct ? 'direct' : this.linkedPowerStatus();
    let source = direct ? 'direct' : undefined;
    if (['displaying_linked_watts', 'phase_relay_available'].includes(status)) source = 'linked';
    return { direct, source, ct2: read('ct2') };
  }

  private readonly ct2FlowInput = new DualCtCt2FlowInput();
  private ct1BelowDelivery?: Readonly<AppFrameDelivery>;
  private meterSourceCurrent: (() => boolean) | null = null;
  private belowNotificationCard: any = null;
  private readonly belowNotifications = { ct1: this.makeBelowNotifications('ct1'), ct2: this.makeBelowNotifications('ct2') };
  private readonly reloadBelowNotifications = () => Object.values(this.belowNotifications).forEach((observer) => observer.reload());

  private makeBelowNotifications(channel: FlowChannel): QualifiedGridNotifications {
    return new QualifiedGridNotifications({
      loadRules: async () => {
        const rules = await (this.belowNotificationCard?.getArgumentValues(this) ?? []);
        if (!Array.isArray(rules) || rules.length > 256) throw Error('Invalid Dual CT notification rules');
        return rules.filter((rule) => rule?.channel === channel);
      },
      readCurrent: () => {
        const now = Date.now();
        return { observation: this.currentBelowObservation(channel, now), now };
      },
      trigger: (tokens, state) => this.belowNotificationCard?.trigger(this, { ...tokens, channel: channel.toUpperCase() }, { ...state, channel }) ?? Promise.resolve(),
      onError: () => (this as any).error?.('Dual CT below notification unavailable'),
    }, true);
  }

  private ct2FlowConfiguration(): string | null {
    const phases = this.getSetting('display_ct2');
    const sign = this.getSetting('ct2_flow_import_sign');
    return (phases === 'single_phase' || phases === 'three_phase') && (sign === 'positive' || sign === 'negative')
      ? `${phases}:${sign}` : null;
  }

  private currentBelowObservation(channel: FlowChannel, now: number): SustainedGridObservation | null {
    if (channel === 'ct1') {
      const observation = this.currentGridNotificationObservation(now);
      const delivery = this.ct1BelowDelivery;
      return observation && delivery?.receivedAt === observation.receivedAt && delivery.isCurrent?.() ? observation : null;
    }
    try {
      const configuration = this.ct2FlowConfiguration();
      return configuration && this.meterSourceCurrent?.() ? this.ct2FlowInput.current(configuration, now) : null;
    } catch {
      return null;
    }
  }

  belowNotificationEventCurrent(channel: unknown, observation: SustainedGridObservation | null): boolean {
    if (channel !== 'ct1' && channel !== 'ct2') return false;
    const now = Date.now();
    return gridNotificationObservationMatches(observation, this.currentBelowObservation(channel, now), now);
  }

  private readonly accountChanged = (key: string) => {
    if (['accessKey', 'secretKey', 'host'].includes(key)) {
      this.linkedGrid.reset();
      this.singlePhaseFeed = new DualCtSinglePhaseFeed();
    }
    if (['appAuthEmail', 'appAuthPassword', 'appAuthHost'].includes(key)) {
      this.singlePhaseFeed = new DualCtSinglePhaseFeed();
      this.messageEvidence = new DualCtMessageEvidence();
      this.stop().catch(() => {});
    }
  };

  /** Internal seams for synthetic lifecycle tests. No runtime setting can qualify a source or enable accounting. */
  protected energyDependencies() {
    return {
      enabled: () => DUAL_CT_ENERGY_RUNTIME_ENABLED,
      resolve: resolveDualCtGridEnergyContract,
      context: () => new DualCtHomeyEnergyContext({
        homey: this.homey,
        sn: this.getData().sn,
        ownDevice: { sn: this.getData().sn, driverId: 'homey:app:uk.co.zarb.ecoflow:smartmeter_dual_ct_energy' },
        client: () => appAuthClientFromSettings(this.homey),
        communityThreePhase: this.getStoreValue('dualCtEnergyMode') === 'three_phase_community',
      }),
    };
  }

  protected async resolveLinkedHost(meter: string, context: DualCtHomeyEnergyContext) {
    if (!hasSavedCreds(this.homey) || !this.homey.drivers.getDriver('stream_5000_unit').getDevices()
      .some((device) => /^ES21/.test(device.getData().sn))) return null;
    return resolveLinkedEs21(clientFromSettings(this), meter, context.linkedDeviceInventory());
  }

  private linkedOptionsConfirmed(): boolean {
    try {
      const options = this.getCapabilityOptions(LINKED_GRID_CAPABILITY);
      return options?.preventTag === true && options?.preventInsights === true;
    } catch {
      return false;
    }
  }

  /** Reconcile an already-paired tile even when its link is silent or direct CT1 is healthy.
   * Reapply once on startup: manifest defaults alone do not prove existing per-device options were updated. */
  private async protectLinkedTile(): Promise<void> {
    const state = this.linkedProtection;
    if (state.ready || state.pending || Date.now() < state.retryAt || !this.hasCapability(LINKED_GRID_CAPABILITY)) return;
    state.pending = true;
    try {
      const existing = this.getCapabilityOptions(LINKED_GRID_CAPABILITY);
      await this.setCapabilityOptions(LINKED_GRID_CAPABILITY, {
        ...existing, ...energyManifest.capabilitiesOptions[LINKED_GRID_CAPABILITY],
      });
      state.ready = this.linkedOptionsConfirmed();
    } catch {
      state.ready = false;
    } finally {
      state.pending = false;
      state.retryAt = state.ready ? 0 : Date.now() + 60000;
    }
  }

  private watchLinkedGrid(host: string, generation: number) {
    const unit = this.linkedUnit(host);
    const { adapter } = this;
    if (!unit?.onLinkedGridChange || !adapter) return;
    let pending = false;
    let changed = false;
    let detached = false;
    const refresh = () => {
      if (detached) return;
      // Keep one wake-up, never a cached reading, while a projection is in flight.
      if (pending) {
        changed = true;
        return;
      }
      const now = Date.now();
      if (generation !== this.generation || adapter !== this.adapter
        || adapter.hasFreshDirectProjection(now) || this.linkedGrid.host(now) !== host
        || this.linkedUnit(host) !== unit) return;
      // Wake for recovery, a change of authority or a replacement in the
      // last tick before expiry. Routine updates still use the expiry tick.
      if (!adapter.needsLinkedRefresh(now)) return;
      pending = true;
      adapter.refresh().then(() => {
        if (!detached && generation === this.generation && adapter === this.adapter) this.details.render().catch(() => {});
      }).catch(() => {}).finally(() => {
        pending = false;
        if (changed) {
          changed = false;
          refresh();
        }
      });
    };
    // A slow capability update can complete after another proof renewal.
    this.detachGridListener?.();
    const unsubscribe = unit.onLinkedGridChange(refresh);
    this.detachGridListener = () => {
      if (detached) return;
      detached = true;
      changed = false;
      unsubscribe();
    };
    refresh();
  }

  private refreshLinkedHost(meter: string, context: DualCtHomeyEnergyContext, generation: number) {
    this.linkedGrid.refresh(() => this.resolveLinkedHost(meter, context)).then(async () => {
      if (generation !== this.generation) return;
      this.detachGridListener?.();
      this.detachGridListener = undefined;
      // A negative or changed lookup must retire the old projection immediately.
      // The adapter rechecks the source before every write, including delayed ones.
      if (this.adapter?.diagnostics().status === 'linked_grid_display') {
        this.adapter.refresh().catch(() => {});
        this.details.render().catch(() => {});
      }
      const host = this.linkedGrid.host(Date.now());
      if (!host) return;
      if (!this.hasCapability(LINKED_GRID_CAPABILITY)) await this.addCapability(LINKED_GRID_CAPABILITY);
      if (generation === this.generation) await this.protectLinkedTile();
      if (generation === this.generation && this.linkedGrid.host(Date.now()) === host) this.watchLinkedGrid(host, generation);
    }).catch(() => {});
  }

  private readonly withholdLinked = (reason: LinkedPowerStatus): null => {
    this.linkedReadStatus = reason;
    return null;
  };

  private linkedUnit(host: string): Stream5000PhysicalUnitDevice | null {
    try {
      const units = this.homey.drivers.getDriver('stream_5000_unit').getDevices().filter((d) => d.getData().sn === host);
      return units.length === 1 ? units[0] as Stream5000PhysicalUnitDevice : null;
    } catch {
      return null;
    }
  }

  private readLinkedGrid(now: number) {
    try {
      if (!this.meterSourceCurrent?.()) return this.withholdLinked('meter_scope_unverified');
      if (!this.linkedGrid.host(now)) return this.withholdLinked('link_unverified');
      if (!this.hasCapability(LINKED_GRID_CAPABILITY)) return this.withholdLinked('tile_unavailable');
      if (!this.linkedProtection.ready || !this.linkedOptionsConfirmed()) {
        this.linkedProtection.ready = false;
        return this.withholdLinked('tag_protection_unconfirmed');
      }
      const sample = this.linkedGrid.sample(now, (host) => {
        const unit = this.linkedUnit(host);
        if (!unit) return this.withholdLinked('unit_monitor_not_unique');
        this.linkedReadStatus = 'waiting_for_meter_field';
        return unit.getLinkedGridObservation(host, now, this.withholdLinked);
      }, this.withholdLinked);
      if (sample?.phaseOne && sample.phaseOne.meter !== this.getData().sn) return this.withholdLinked('sample_invalid');
      if (sample) this.linkedReadStatus = 'eligible_awaiting_display';
      return sample;
    } catch {
      return this.withholdLinked('unit_read_failed');
    }
  }

  private linkedPowerStatus(): LinkedPowerStatus {
    const projection = this.adapter?.diagnostics();
    if (!projection?.active) return 'source_inactive';
    if (projection.status === 'recent') {
      return this.adapter?.hasFreshDirectProjection() ? 'direct_ct1_active' : 'direct_ct1_unavailable';
    }
    if (projection.status === 'linked_display_write_failed') return 'display_write_failed';
    if (projection.status === 'linked_grid_display') {
      const now = Date.now();
      const sample = this.readLinkedGrid(now);
      if (!sample) return this.linkedReadStatus;
      if (!this.adapter?.hasPublishedLinkedSample(sample, now)) return 'eligible_awaiting_display';
      return sample.phaseOne ? 'phase_relay_available' : 'displaying_linked_watts';
    }
    return this.linkedReadStatus;
  }

  verifiedGridWatts(): number {
    const now = Date.now();
    const point = this.meterView(now).direct;
    if (!point || !Number.isFinite(point.value) || Math.abs(point.value) > 100000
      || this.getCapabilityValue('measure_power') !== point.value) throw Error('A current direct CT1 reading is required.');
    return point.value;
  }

  gridPowerAbove(direction: string, watts: number): boolean {
    if (!['import', 'export'].includes(direction) || typeof watts !== 'number' || !Number.isFinite(watts)
      || watts < 0 || watts > 100000) throw new Error('Invalid grid power comparison');
    if (!this.handler || !this.adapter || this.getStoreValue('dualCtEnergyConsent') !== 1
      || this.credentialRevision !== dualCtCredentialsRevision(this.homey)) throw new Error('Fresh qualified CT1 power is unavailable');
    const power = this.adapter.currentPower();
    if (this.getCapabilityValue('measure_power') !== power) throw new Error('Current CT1 display is unavailable');
    return (direction === 'export' ? -power : power) > watts;
  }

  private currentGridNotificationObservation(now: number) {
    try {
      if (this.gridNotificationAnchorPending || !this.handler || !this.adapter || this.getStoreValue('dualCtEnergyConsent') !== 1
        || this.credentialRevision !== dualCtCredentialsRevision(this.homey)) return null;
      const observation = this.adapter.currentPowerObservation(now);
      return observation && this.getCapabilityValue('measure_power') === observation.powerW ? observation : null;
    } catch {
      return null;
    }
  }

  gridNotificationEventCurrent(observation: SustainedGridObservation | null): boolean {
    const now = Date.now();
    return gridNotificationObservationMatches(observation, this.currentGridNotificationObservation(now), now);
  }

  private tickGridNotifications(observation: SustainedGridObservation | null, now: number): void {
    try {
      this.gridNotifications.tick(observation, now);
    } catch {
      // Monitoring failure must not block core expiry, restart or shutdown.
    }
    this.tickBelowNotifications('ct1', observation ? this.currentBelowObservation('ct1', now) : null, now);
  }

  private tickBelowNotifications(channel: FlowChannel, observation: SustainedGridObservation | null, now: number): void {
    try {
      this.belowNotifications[channel].tick(observation, now);
      this.energyWatch.tick();
    } catch {
      // Notification errors are isolated from meter readings and accounting.
    }
  }

  async onInit(): Promise<void> {
    this.messageEvidence = new DualCtMessageEvidence();
    this.singlePhaseFeed = new DualCtSinglePhaseFeed();
    this.homey.settings.on('set', this.accountChanged);
    this.homey.settings.on('unset', this.accountChanged);
    if (!this.gridNotificationCard) {
      this.gridNotificationCard = this.homey.flow?.getDeviceTriggerCard('smartmeter_grid_power_sustained') ?? null;
      this.gridNotificationCard?.on('update', this.reloadGridNotifications);
    }
    this.gridNotifications.start();
    if (!this.belowNotificationCard) {
      this.belowNotificationCard = this.homey.flow?.getDeviceTriggerCard('smartmeter_dual_ct_power_below_sustained') ?? null;
      this.belowNotificationCard?.on('update', this.reloadBelowNotifications);
    }
    Object.values(this.belowNotifications).forEach((observer) => observer.start());
    this.energyWatch.start('meter');
    await this.connect();
    // Optional capability/UI setup must never delay the core Energy subscription.
    if (this.getStoreValue('dualCtEnergyConsent') === 1) await this.configureDetails().catch(() => {});
  }

  private async connect(): Promise<void> {
    const clearing = this.stop();
    const { generation } = this;
    this.protectLinkedTile().catch(() => {});
    await clearing;
    if (generation !== this.generation) return;
    const dependencies = this.energyDependencies();
    if (!dependencies.enabled() || this.getStoreValue('dualCtEnergyConsent') !== 1) return;
    this.credentialRevision = dualCtCredentialsRevision(this.homey);
    const context = dependencies.context(); this.context = context;
    let startupStage = 'source';
    try {
      await context.refresh();
      if (generation !== this.generation) return;
      const snapshot = context.snapshot();
      if (!snapshot) throw new Error('source');
      const { source } = snapshot;
      const resolve = (identity: typeof source.identity) => (context.isCommunityTrial?.() === true ? context.resolveContract(identity) : dependencies.resolve(identity));
      startupStage = 'contract';
      const community = this.getStoreValue('dualCtEnergyMode') === 'three_phase_community';
      if (community !== (context.isCommunityTrial?.() === true)) throw new Error('mode');
      const direct = resolve(source.identity);
      const relayOnly = !direct && !community;
      const contract = direct || (relayOnly ? dualCtRelayCheckpointProfile(source.identity) : null);
      if (!contract || community !== (contract.communityTrial === true)) throw new Error('contract');
      const scope = {
        account: source.account, device: source.device, grid: source.grid, session: randomUUID(),
      };
      startupStage = 'binding';
      const binding = dualCtGridBinding(scope, contract);
      if (!binding || binding !== this.getStoreValue('dualCtEnergySourceBinding')
        || source.account !== this.getStoreValue('dualCtEnergyAccountBinding') || source.grid !== this.getStoreValue('dualCtEnergyGrid')) throw new Error('binding');
      startupStage = 'admission';
      const storage = dualCtEnergyHomeyStorage(this);
      const { read } = storage;
      storage.read = async () => {
        const saved = await read();
        const checkpoint = readDualCtEnergyCheckpoint(saved, binding, contract!.timing);
        for (const [capability, wh] of [['meter_power.imported', checkpoint?.importedWh], ['meter_power.exported', checkpoint?.exportedWh]] as const) {
          const previous = this.getCapabilityValue(capability);
          if (previous !== null && previous !== undefined && (typeof previous !== 'number' || !Number.isFinite(previous) || previous < 0)) throw new Error('counter_invalid');
          if (typeof previous === 'number' && previous > 0 && (wh === undefined || previous > dualCtHomeyEnergyKwh(wh) + 1e-9)) throw new Error('counter_rollback');
        }
        return saved;
      };
      const session = new DualCtGridEnergySession({
        scope,
        identity: source.identity,
        readIdentity: () => context.snapshot()?.source.identity || { productType: -1, firmware: '' },
        storage,
        authority,
        resolveContract: resolve,
        relayOnly,
        observeEvidence: (status, ms, receivedAt) => {
          if (generation !== this.generation) return;
          if (community) this.communityFeedback.record(status, ms);
          else this.singlePhaseFeed.outcome(status, receivedAt, ms);
        },
        review: () => ({
          explicitConsent: generation === this.generation && this.getStoreValue('dualCtEnergyConsent') === 1
          && this.credentialRevision === dualCtCredentialsRevision(this.homey),
          target: 'new_energy_device',
          accounting: 'power',
          binding,
          grid: scope.grid,
          inventoryComplete: context.snapshot()?.inventory.complete === true,
          contributors: context.snapshot()?.inventory.contributors || [],
          externalOverlapReviewed: true,
          contractQualified: true,
        }),
      });
      const adapter = new DualCtGridEnergyDeviceAdapter(session, this, dependencies.enabled, (observation) => {
        if (generation !== this.generation || this.adapter !== adapter) return;
        const now = Date.now();
        this.tickGridNotifications(observation && gridNotificationObservationMatches(
          observation, this.currentGridNotificationObservation(now), now,
        ) ? observation : null, now);
      }, community ? undefined : (now) => {
        const sample = this.readLinkedGrid(now);
        if (relayOnly && sample && sample.phaseOne?.meter !== source.device) {
          return this.withholdLinked('waiting_for_meter_field');
        }
        return sample;
      }, relayOnly ? this.homey.__('dual_ct_energy.firmwarePending') : undefined);
      this.adapter = adapter;
      await adapter.start();
      if (generation !== this.generation) {
        await adapter.close(); return;
      }
      if (!adapter.diagnostics().active) throw new Error('blocked');
      if (relayOnly) await this.setWarning(this.homey.__('dual_ct_energy.firmwarePending'));
      else await this.unsetWarning?.();
      if (generation !== this.generation) return;
      this.details.start(scope);
      this.meterSourceCurrent = () => {
        if (generation !== this.generation || (!relayOnly && !this.handler) || !dependencies.enabled() || !adapter.diagnostics().active
          || this.getStoreValue('dualCtEnergyConsent') !== 1
          || this.getStoreValue('dualCtEnergySourceBinding') !== binding
          || this.credentialRevision !== dualCtCredentialsRevision(this.homey)) return false;
        const current = context.snapshot();
        return current?.inventory.complete === true && current.source.account === source.account
          && current.source.device === source.device && current.source.grid === source.grid
          && current.source.identity.productType === source.identity.productType
          && current.source.identity.firmware === source.identity.firmware;
      };
      const deliveryGuard = new DualCtLiveDelivery();
      const handler = (payload: Buffer, topic: string, delivery?: Readonly<AppFrameDelivery>) => {
        if (generation === this.generation && this.handler === handler) {
          const now = Date.now();
          if (!community) this.singlePhaseFeed.packet(now);
          try {
            const configuration = this.ct2FlowConfiguration();
            if (configuration && this.meterSourceCurrent?.()) {
              this.ct2FlowInput.observe(source.device, contract.encoding, configuration, payload, topic, delivery, now);
              this.tickBelowNotifications('ct2', this.ct2FlowInput.current(configuration, now), now);
            } else if (configuration) {
              this.ct2FlowInput.reset();
              this.circuit = undefined;
              this.tickBelowNotifications('ct2', null, now);
            }
          } catch {
            this.ct2FlowInput.reset();
            this.circuit = undefined;
            this.tickBelowNotifications('ct2', null, now);
          }
          const result = deliveryGuard.inspect(payload, topic, `/app/device/property/${source.device}`, delivery, Date.now());
          // A repeated delivery sequence cannot renew the optional phase cache
          // or overwrite it with watts rejected by the primary meter.
          if (result.status !== 'sequence_duplicate') this.details.observe(payload, topic, delivery, Date.now());
          let topicKind = 'other';
          if (topic === `/app/device/property/${source.device}`) topicKind = 'property';
          else if (topic.endsWith(`/${source.device}/thing/property/get_reply`)) topicKind = 'get_reply';
          this.messageEvidence.record(payload, topicKind,
            result.accepted ? 'delivery_eligible' : result.status);
          if (!result.accepted) {
            if (community) {
              this.communityFeedback.record('delivery_rejected'); this.communityFeedback.record(result.status);
            } else this.singlePhaseFeed.outcome(result.status, now);
          }
          if (result.restartAnchor) {
            this.ct1BelowDelivery = undefined;
            const anchorRevision = ++this.gridNotificationAnchorRevision;
            this.gridNotificationAnchorPending = true;
            this.tickGridNotifications(null, Date.now());
            const barrier = session.resetAnchor();
            // A slow checkpoint must not leave the old connection visible.
            // Refresh again when the ordered barrier has drained.
            adapter.refresh().catch(() => this.recover(generation, dependencies.enabled).catch(() => {}));
            barrier.then(() => {
              if (generation !== this.generation || this.adapter !== adapter) return undefined;
              if (anchorRevision === this.gridNotificationAnchorRevision) this.gridNotificationAnchorPending = false;
              return adapter.refresh();
            }).catch(() => this.recover(generation, dependencies.enabled).catch(() => {})); return;
          }
          if (!result.accepted || !delivery) return;
          this.ct1BelowDelivery = delivery;
          adapter.observe(payload, topic, delivery.receivedAt).then(() => {
            if (generation === this.generation && this.adapter === adapter) this.details.render().catch(() => {});
          }).catch(() => this.recover(generation, dependencies.enabled).catch(() => {}));
        }
      };
      if (!relayOnly) {
        this.handler = handler;
        const app = this.homey.app as any;
        startupStage = 'subscription';
        const subscribed = await app.subscribeAppRealtime(source.device, handler, () => generation === this.generation && dependencies.enabled());
        if (generation !== this.generation) {
          app.unsubscribeAppRealtime(source.device, handler); return;
        }
        if (!subscribed) throw new Error('subscription');
      }
      this.retryDelay = 30000;
      let nextLinkCheck = 0;
      const checkLinkedHost = () => {
        const now = Date.now();
        if (community || generation !== this.generation || now < nextLinkCheck) return;
        const { status } = adapter.diagnostics();
        if (status === 'recent' && nextLinkCheck > 0) {
          // A failed check invalidates the display proof but can still merit a bounded retry.
          const host = this.linkedGrid.renewalTarget(now);
          if (!host || !this.linkedProtection.ready || !this.linkedOptionsConfirmed() || !this.linkedUnit(host)) return;
        } else if (!['recent', 'waiting_for_fresh_power', 'linked_grid_display', 'linked_display_write_failed'].includes(status)) return;
        if (!this.meterSourceCurrent?.()) return;
        nextLinkCheck = now + LINK_RENEWAL_MS;
        this.refreshLinkedHost(source.device, context, generation);
      };
      checkLinkedHost();
      this.lastRefresh = Date.now();
      this.startupFailure = { startupStage: 'ready', context: null, admission: null };
      this.ticker = this.homey.setInterval(() => {
        if (generation !== this.generation || this.adapter !== adapter) return;
        const now = Date.now();
        try {
          this.observeSource(now);
        } catch { /* Daily observations cannot interrupt accounting. */ }
        if (!this.linkedProtection.ready) this.protectLinkedTile().catch(() => {});
        this.tickGridNotifications(this.currentGridNotificationObservation(now), now);
        this.tickBelowNotifications('ct2', this.currentBelowObservation('ct2', now), now);
        this.details.render().catch(() => {});
        adapter.refresh(true).then(() => {
          if (generation !== this.generation || this.adapter !== adapter) return;
          const { status, active } = adapter.diagnostics();
          if (status === 'linked_grid_display') this.details.render().catch(() => {});
          // Keep the latest affected tick after recovery. Observe only the actual
          // display decision, never infer relay authority from battery freshness.
          if (!community && active) {
            const observed = this.tileEvidence();
            this.singlePhaseFeed.observeTile(Date.now(), observed.availability, observed.numericPower, observed.publication,
              status === 'waiting_for_fresh_power' ? this.linkedReadStatus : undefined);
            if (status === 'waiting_for_fresh_power') this.singlePhaseFeed.recordPowerGap(this.linkedReadStatus, Date.now());
            else if (status === 'linked_display_write_failed') this.singlePhaseFeed.recordPowerGap('display_write_failed', Date.now());
            else if (status === 'linked_grid_display' && adapter.hasPublishedNetOnly(Date.now())) {
              this.singlePhaseFeed.recordPowerGap('net_only', Date.now());
            }
          }
          if (!this.identityRefresh) checkLinkedHost();
          if (generation === this.generation && !adapter.diagnostics().active) this.recover(generation, dependencies.enabled).catch(() => {});
        }).catch(() => this.recover(generation, dependencies.enabled).catch(() => {}));
        // Local expiry never waits for a network inventory/identity refresh.
        if (Date.now() - this.lastRefresh >= 60000 && !this.identityRefresh) {
          this.lastRefresh = Date.now();
          const refresh = context.refresh().then(() => {
            if (generation !== this.generation) return undefined;
            return adapter.refresh();
          }).then(checkLinkedHost).catch(() => {
            if (generation === this.generation) {
              this.startupFailure = { startupStage: 'source', context: context.diagnostics?.() || null, admission: adapter.diagnostics().status };
              this.communityFeedback.record('identity_refresh_failed');
            }
            return this.recover(generation, dependencies.enabled);
          })
            .finally(() => {
              if (this.identityRefresh === refresh) this.identityRefresh = null;
            });
          this.identityRefresh = refresh;
        }
      }, 1000);
    } catch {
      if (generation === this.generation) {
        this.startupFailure = { startupStage, context: context.diagnostics?.() || null, admission: this.adapter?.diagnostics().status || null };
        this.communityFeedback.record(`startup_${startupStage}_failed`);
      }
      await this.recover(generation, dependencies.enabled);
    }
  }

  private async recover(generation: number, enabled: () => boolean): Promise<void> {
    if (generation !== this.generation) return;
    if (this.getStoreValue('dualCtEnergyMode') === 'three_phase_community') this.communityFeedback.record('recovery');
    else this.singlePhaseFeed.reconnecting(Date.now());
    const clearing = this.stop(); const stoppedGeneration = this.generation;
    await clearing;
    if (stoppedGeneration !== this.generation || !enabled() || this.getStoreValue('dualCtEnergyConsent') !== 1) return;
    if (dualCtContextFailureSnapshot(this.startupFailure.context)?.reason === 'energy_role_review_required') {
      await this.setUnavailable(this.homey.__('dual_ct_energy.reviewRoleRequired')).catch(() => {});
      if (stoppedGeneration !== this.generation) return;
    }
    this.retry = this.homey.setTimeout(() => {
      this.retry = null; this.connect().catch(() => {});
    }, this.retryDelay);
    this.retryDelay = Math.min(300000, this.retryDelay * 2);
  }

  private async stop(): Promise<void> {
    const generation = ++this.generation;
    this.linkedProtection = { ready: false, pending: false, retryAt: 0 };
    this.linkedReadStatus = 'link_unverified';
    this.detachGridListener?.();
    this.detachGridListener = undefined;
    this.linkedGrid.reset();
    ++this.gridNotificationAnchorRevision;
    this.gridNotificationAnchorPending = false;
    this.tickGridNotifications(null, Date.now());
    this.ct1BelowDelivery = undefined;
    this.meterSourceCurrent = null;
    this.ct2FlowInput.reset();
    this.advice.reset();
    this.circuit = undefined;
    this.tickBelowNotifications('ct2', null, Date.now());
    if (this.retry) this.homey.clearTimeout(this.retry);
    this.retry = null;
    if (this.ticker) this.homey.clearInterval(this.ticker);
    this.ticker = null;
    if (this.handler) (this.homey.app as any).unsubscribeAppRealtime(this.getData().sn, this.handler);
    this.handler = null; this.context?.close(); this.context = null;
    const { adapter } = this; this.adapter = null;
    this.details.stop().catch(() => {});
    await adapter?.close();
    if (generation !== this.generation) return;
    // The adapter owns bounded availability/power invalidation when present.
    // Optional rendering and SDK shutdown writes do not own counter authority.
    if (this.hasCapability(LINKED_GRID_CAPABILITY)) await this.setCapabilityValue(LINKED_GRID_CAPABILITY, null).catch(() => {});
    if (adapter) return;
    await this.setUnavailable(this.homey.__(this.getStoreValue('dualCtEnergyConsent') === 1
      ? 'dual_ct_energy.recovering' : 'dual_ct_energy.unavailable')).catch(() => {});
    if (generation !== this.generation) return;
    await this.setCapabilityValue('measure_power', null).catch(() => {});
    // Retain cumulative totals/checkpoints, paired identity, Insights and other devices.
  }

  private async configureDetails(settings = { display_ct1: this.getSetting('display_ct1'), display_ct2: this.getSetting('display_ct2') }) {
    let mode = 'pairedDisabled';
    if (this.getStoreValue('dualCtEnergyConsent') === 1) {
      mode = this.getStoreValue('dualCtEnergyMode') === 'three_phase_community' ? 'pairedThreePhase' : 'pairedSinglePhase';
    }
    // Presentation only: never use the label as accounting authority. Failure must not block details.
    await this.setSettings({ paired_mode_summary: this.homey.__(`dual_ct_energy.${mode}`) }).catch(() => {});
    return this.details.configure(settings, this.getStoreValue('dualCtEnergyMode') === 'three_phase_community');
  }

  async onSettings({ newSettings, changedKeys }: { newSettings: any; changedKeys: string[] }): Promise<void> {
    if (changedKeys.includes('display_ct2') || changedKeys.includes('ct2_flow_import_sign')) {
      this.ct2FlowInput.reset();
      this.circuit = undefined;
      this.tickBelowNotifications('ct2', null, Date.now());
    }
    if (changedKeys.some((key) => DUAL_CT_DISPLAY_SETTINGS.includes(key))) await this.configureDetails(newSettings);
  }

  private linkedRelayDiagnostics() {
    const host = this.linkedGrid.host(Date.now());
    if (!host) return null;
    try {
      const units = this.homey.drivers.getDriver('stream_5000_unit').getDevices().filter((d) => d.getData().sn === host);
      return {
        transport: (this.homey.app as any).getAppRealtimeDiagnostics?.(host),
        monitor: units.length === 1 ? (units[0] as Stream5000PhysicalUnitDevice).getLinkedRelayDiagnostics?.(this.getData().sn) : null,
      };
    } catch {
      return null;
    }
  }

  getCounterReference(now: number, epoch: number) {
    if (!this.meterSourceCurrent?.() || this.gridNotificationAnchorPending
      || this.ct1BelowDelivery?.connectionEpoch !== epoch || !this.ct1BelowDelivery?.isCurrent?.()) return null;
    return this.adapter?.counterReference(now) ?? null;
  }

  private tileEvidence() {
    try {
      const power = this.getCapabilityValue('measure_power');
      return {
        availability: this.getAvailable(),
        numericPower: Number.isFinite(power),
        publication: this.adapter?.powerPublication(Date.now(), power),
      };
    } catch {
      return {}; // Keep transport evidence during capability initialization.
    }
  }

  getDualCtEnergyDiagnostics() {
    const singlePhase = this.getStoreValue('dualCtEnergyMode') !== 'three_phase_community';
    return dualCtEnergyRecoverySnapshot({
      ...this.startupFailure,
      ...(singlePhase ? {
        ...this.tileEvidence(),
        feed: this.singlePhaseFeed.snapshot(),
        powerCoverage: this.singlePhaseFeed.powerCoverage(),
        intervalCoverage: this.singlePhaseFeed.intervals.snapshot(),
        recoveryTiming: this.singlePhaseFeed.recoveryTiming(),
        reconnect: this.singlePhaseFeed.reconnectSnapshot(),
        lastPowerGap: this.singlePhaseFeed.lastPowerGap(),
        linkedPowerStatus: this.linkedPowerStatus(),
        linkedRelay: this.linkedRelayDiagnostics(),
        transport: (this.homey.app as any).getAppRealtimeDiagnostics?.(this.getData().sn),
        messageEvidence: this.messageEvidence.snapshot(),
      } : {}),
      mode: singlePhase ? 'single_phase' : 'three_phase_community',
      retryScheduled: this.retry !== null,
      active: this.adapter?.diagnostics().active === true,
    });
  }

  getDualCtCommunityFeedback() {
    if (this.getStoreValue('dualCtEnergyMode') !== 'three_phase_community') return null;
    return {
      ...this.communityFeedback.snapshot(),
      messageEvidence: this.messageEvidence.snapshot(),
      retryScheduled: this.retry !== null,
      transport: (this.homey.app as any).getAppRealtimeDiagnostics?.(this.getData().sn) || null,
    };
  }

  async resumeAppAccountAfterRepair(): Promise<void> {
    await this.connect();
  }

  async onUninit(): Promise<void> {
    this.energyWatch.stop();
    this.gridNotifications.stop();
    this.gridNotificationCard?.removeListener('update', this.reloadGridNotifications);
    this.gridNotificationCard = null;
    Object.values(this.belowNotifications).forEach((observer) => observer.stop());
    this.belowNotificationCard?.removeListener('update', this.reloadBelowNotifications);
    this.belowNotificationCard = null;
    this.homey.settings.removeListener('set', this.accountChanged);
    this.homey.settings.removeListener('unset', this.accountChanged);
    await this.stop();
  }

  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- finish checkpoint IO before clearing shared credentials.
  async onDeleted(): Promise<void> {
    await this.onUninit();
    if (!hasOtherAppAuthDevices(this.homey, this)) clearSavedAppAuthCreds(this.homey);
  }
};
