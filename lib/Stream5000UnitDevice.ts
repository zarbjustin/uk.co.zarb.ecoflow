'use strict';

import Homey from 'homey';
import { currentAdvice } from './windowAdvice';
import { ScheduleActivity } from './scheduleActivity';
import { recordChannel, resetChannels } from './unitChannels';
import {
  comparePower, comparisonTags, DirectionAlert, pairIssue, receiptDiagnostics, powerDirection,
} from './stream5000PairDiagnostics';
import { recentChecks } from './comparisonHistory';
import { PairStudy, WidgetStudy, type WidgetSource } from './streamReliability';
import { PowerPreview } from './stream5000Preview';
import { BatterySimulation } from './stream5000Simulation';
import { Plan, PlanRequest, previewSetting } from './stream5000PowerPlan';
import { CONFIGURATION_MAX_AGE_MS, Stream5000ConfigurationTracker } from './stream5000Configuration';
import { EnergyWatch, View } from './energyFlows';
import { Sample, spareSolar, withCapacity } from './energyAdvice';
import { matchesEnergyTile, type BatteryInterval } from './stream5000CounterComparison';
import {
  AlertDispatch, Field, Reading, Notify, SystemAlerts, validPercent,
} from './streamSystemAlerts';
import { LocalSession, settingKey } from './stream5000LocalSession';
import { streamPairingHint } from './stream5000PairingAccess';
import { StreamReporterObservations, StreamOwnUnitObservations } from './streamReporterEvidence';
import type { WithholdLinkedPower } from './dualCtLinkedEs21';
import { DUAL_CT_LIVE_INTERVAL_MS } from './dualCtLiveDelivery';
import { es21MeterReading, type Es21MeterReading, type Es22Telemetry } from './streamAc5000Protocol';
import { EcoFlowAppApi, getApp } from './appApi';
import { type AppFrameDelivery, AppFrameHandler } from './EcoFlowAppMqtt';
import { clearSavedAppAuthCreds, hasSavedAppAuthCreds } from './appAuthPairing';
import {
  Stream5000CapabilityValues,
  Stream5000FrameDiagnostic,
  stream5000TelemetryAdapter,
  Stream5000TelemetryAdapter,
  Stream5000TopologyTracker,
} from './stream5000Adapters';
import { StreamTopologyEvidence } from './streamTopology';
import { taskTimeline } from './streamTaskTimeline';
import { OverviewSession, systemOverview } from './stream5000Overview';
import { freshMain } from './stream5000LocalMonitor';
import { selectedSolar } from './stream5000Comparison';
import { STREAM_5000_UNIT_DRIVER_IDS, stream5000ModelFromSn } from './stream5000Models';
import { hasOtherAppAuthDevices } from './appAuthConsumers';
import { stream5000PhysicalCapabilityValues } from './stream5000Roles';
import {
  EnergyAccountingDiagnostic, higherCounterWh, integrateTimedSignedPower, MAX_GAP_MS, needsCounterRecovery,
} from './energyIntegration';
import { EnergyCheckpoint } from './EnergyCheckpoint';
import { Stream5000CapabilityCandidates } from './stream5000Capabilities';
import { Stream5000TimeObserver } from './stream5000TimeObserver';
import type { Stream5000OfficialSocSample } from './stream5000OfficialSoc';
import { Stream5000BatteryPresentation, STREAM_5000_PRESENTATION_CAPABILITY } from './stream5000BatteryPresentation';
import { migrateReadingTitle, STREAM_5000_UNIT_TITLES, STREAM_5000_CONFIGURATION_TITLES } from './streamReadingScopes';
import {
  STREAM_5000_CONFIGURATION_CAPABILITIES, STREAM_5000_LIVE_CAPABILITIES,
  Stream5000ReadingAges, stream5000ConfigurationValues, stream5000ReadingLimitMs,
} from './stream5000Readings';

/**
 * Shared monitoring lifecycle for verified STREAM 5000-family units.
 *
 * Read-only by design: this device subscribes to the app-auth MQTT feed and
 * never publishes. Installation SOC alone can use a read-only public API fallback
 * when app telemetry has no usable percentage and Developer credentials exist.
 * This is latest cloud-report evidence, not a device measurement timestamp.
 *
 * Availability is therefore derived from the age of the last usable parsed
 * MQTT telemetry. Unknown frames alone cannot keep stale readings online, and
 * the unavailable state is applied at most once per transition.
 */

/** How often the data-age watchdog runs. */
const WATCHDOG_INTERVAL_MS = 60 * 1000;
/** Local physical-tile expiry only; never poll EcoFlow or accelerate reconnects. */
const READING_EXPIRY_INTERVAL_MS = 5 * 1000;
/** Default age after which the device is reported unavailable. */
const DEFAULT_UNAVAILABLE_AFTER_MIN = 20;
/** Grace period after (re)start before a silent device is called unavailable. */
const STARTUP_GRACE_MS = 5 * 60 * 1000;
/** Retry cadence while the app-auth session cannot be established. */
const RESUBSCRIBE_INTERVAL_MS = 5 * 60 * 1000;
const DIAGNOSTIC_SUMMARY_EVERY_FRAMES = 100;
const MONITORING_ONLY_FALLBACK = 'Monitoring only · controls intentionally disabled';

const NOT_CONNECTED_MESSAGE = 'EcoFlow connection unavailable. Retrying automatically; your paired device and energy totals are retained.';
const APPLICATION_FAILED_MESSAGE = 'Fresh EcoFlow readings could not be applied in Homey. Check the integration report.';
const ENERGY_CAPABILITIES = ['meter_power.charged', 'meter_power.discharged'] as const;

type ReadingWork = 'telemetry' | 'accessories';
type DeviceWork = ReadingWork | 'configuration' | 'expiry' | 'reset';
type WorkTask = () => Promise<void>;
type PendingReading = { value: number | string | null; receivedAt: number; observed: boolean; usable: boolean };
type ReadingBatch = {
  generation: number;
  readings: Record<string, PendingReading>;
  powerInterrupted: boolean;
};

function newRelayTrace() {
  return {
    eligiblePropertyCallbacks: 0, gridFrames: 0, rejectedMeterFrames: 0, labelledFrames: 0,
  };
}

export class Stream5000UnitDevice extends Homey.Device {
  private telemetryAdapter!: Stream5000TelemetryAdapter;
  private mapTelemetry!: ReturnType<Stream5000TelemetryAdapter['createMapper']>;
  private reporterObservations = new StreamReporterObservations();
  private ownUnitObservations = new StreamOwnUnitObservations();
  private frameHandler?: AppFrameHandler;
  private subscribedSn?: string;
  private realtimeApp?: EcoFlowAppApi;
  private linkedGrid: { reading: Es21MeterReading; delivery: Readonly<AppFrameDelivery>; host: string } | null = null;
  private readonly gridListeners = new Set<() => void>();

  /** Wake an already paired meter. No reading or authority crosses this boundary. */
  onLinkedGridChange(listener: () => void): () => void {
    this.gridListeners.add(listener);
    return () => this.gridListeners.delete(listener);
  }

  private relayTrace = newRelayTrace();

  getLinkedRelayDiagnostics(meter: string) {
    const cached = this.linkedGrid;
    let cache = 'empty';
    if (cached) {
      cache = 'net_only';
      if (cached.reading.phaseOne) cache = cached.reading.phaseOne.meter === meter ? 'same_meter' : 'other_meter';
    }
    return {
      ...this.relayTrace,
      cache,
      cacheAgeSec: cached ? (performance.now() - cached.delivery.receivedMonoMs) / 1000 : null,
    };
  }

  getLinkedGridObservation(host: string, now: number, withhold: WithholdLinkedPower = () => null) {
    const sample = this.linkedGrid;
    if (!sample) return withhold('waiting_for_meter_field');
    const monoAge = performance.now() - sample.delivery.receivedMonoMs;
    if (sample.host !== host || this.subscribedSn !== host || this.isStopped()
      || !sample.delivery.isCurrent?.()) return withhold('unit_connection_changed');
    if (monoAge < 0 || now < sample.delivery.receivedAt) return withhold('sample_invalid');
    if (monoAge >= DUAL_CT_LIVE_INTERVAL_MS || now >= sample.delivery.receivedAt + DUAL_CT_LIVE_INTERVAL_MS) return withhold('sample_expired');
    return {
      host, ...sample.reading, receivedAt: sample.delivery.receivedAt, until: sample.delivery.receivedAt + DUAL_CT_LIVE_INTERVAL_MS,
    };
  }

  private lastFrameAt = 0;
  private lastTelemetryAt = 0;
  private startedAt = 0;
  private watchdog: NodeJS.Timeout | null = null;
  private readingExpiryTimer: NodeJS.Timeout | null = null;
  private readingExpiryPending = false;
  private availabilityPending = false;
  private resubscribeTimer: NodeJS.Timeout | null = null;
  private applyChain: Promise<void> = Promise.resolve();
  private workRunning = false;
  private readonly pendingWork = new Map<DeviceWork, WorkTask>();
  private readonly pendingReadings = new Map<ReadingWork, ReadingBatch>();
  private readonly applyingReadings = new Set<string>();
  private lastValues: Stream5000CapabilityValues = {};
  private lastResubscribeAt = 0;
  private framesReceived = 0;
  private parsedFrames = 0;
  private unparsedFrames = 0;
  private bytesReceived = 0;
  private diagnosticCaptureNext = false;
  private subscriptionState: 'starting' | 'active' | 'waiting' | 'stopped' = 'starting';
  private subscriptionAttempts = 0;
  private subscriptionInFlight: Promise<void> | null = null;
  private resubscribeCount = 0;
  private sampleGate!: ReturnType<Stream5000TelemetryAdapter['createSampleGate']>;
  private readonly commandKeys = new Set<string>();
  private readonly commandStats = new Map<string, { frames: number; parsed: number; unparsed: number }>();
  private chargedWh = 0;
  private dischargedWh = 0;
  private energyKnown = { chargedWh: false, dischargedWh: false };
  private energyReadOnly = false;
  private lastEnergySampleAt = 0;
  private energyCheckpoint?: EnergyCheckpoint;
  private energySamples = 0;
  private skippedEnergySamples = 0;
  private energyProjectionFailures = 0;
  private ignoredEnergyGaps = 0;
  // Session evidence for voluntary Repair comparisons only, never persisted.
  private coveredEnergyMs = 0;
  private topologyTracker?: Stream5000TopologyTracker;
  private configurationTracker?: Stream5000ConfigurationTracker;
  private timeObserver?: Stream5000TimeObserver;
  private readonly readingAges = new Stream5000ReadingAges();
  private readonly configurationWriteFailures = new Set<string>();
  private batteryPresentation = new Stream5000BatteryPresentation();
  private linkedPowerWarning = false;
  private lastOfflineMessage = '';
  private officialSocAbort?: AbortController;
  private officialSocLastAttempt = 0;
  private officialSocEvidence: Stream5000OfficialSocSample | null = null;
  private deliveryEpoch?: number;
  private deliveryGeneration = 0;
  private readonly readingGenerations = new Map<string, number>();

  /** Aggregate devices contribute to Homey Energy; physical monitors override this. */
  protected isEnergyAggregate(): boolean {
    return true;
  }

  protected monitoringOnlyMessageKey(): string {
    return this.getSetting('reserve_request_enabled') === true
      ? 'reserve_request.notice' : 'device.stream_5000_system.monitoring_only';
  }

  /** Translate protocol capabilities into the public capabilities for this device role. */
  protected capabilityValuesForRole(values: Stream5000CapabilityValues): Stream5000CapabilityValues {
    return values;
  }

  widgetWindow(now: number) {
    const view = currentAdvice(this, now);
    return view && { kwh: view.shortfall_kwh, remainingMs: view.remainingMs, solar: view.forecast_minutes > 0 };
  }

  readonly energyWatch = new EnergyWatch(this, (now) => this.energyInputs(now));

  energyReporter(now: number) {
    if (this.isStopped() || !this.isEnergyAggregate() || !this.getAvailable() || this.subscriptionState !== 'active'
      || this.subscribedSn !== this.getData().sn) return undefined;
    const anchored = this.getData().sn;
    const cloud = freshMain(getApp(this.homey)?.latestStream5000Report?.(anchored), now);
    const solar = selectedSolar(this.homey, anchored, now);
    if (solar && cloud && solar.main !== cloud) return undefined;
    return solar?.main ?? cloud;
  }

  localSolarReference(main: string) {
    if (!this.isEnergyAggregate() || this.isStopped() || !this.getAvailable()) return undefined;
    return this.localSession?.solarPoint(main);
  }

  private readingPending(cap: string) {
    return this.applyingReadings.has(cap)
      || [...this.pendingReadings.values()].some((b) => Object.prototype.hasOwnProperty.call(b.readings, cap));
  }

  private input(cap: string, now: number): Sample | undefined {
    const at = this.readingAges.appliedReceiptAt(cap);
    const value = this.getCapabilityValue(cap);
    if (at === null || at > now || this.readingAges.receivedReceiptAt(cap) !== at
      || this.readingGenerations.get(cap) !== this.deliveryGeneration || this.readingPending(cap)
      || !Number.isFinite(value) || value !== this.lastValues[cap]) return undefined;
    const until = at + stream5000ReadingLimitMs(cap, this.unavailableAfterMs());
    if (now >= until) return undefined;
    const diag = this.readingAges.snapshot(now, this.unavailableAfterMs())[cap] as { stale: boolean; applicationStatus: string } | undefined;
    if (!diag || diag.stale !== false || diag.applicationStatus !== 'applied') return undefined;
    return {
      at, until, value, epoch: this.deliveryGeneration,
    };
  }

  surplusReading(main: string, pv: Sample, now: number) {
    if (!main || main !== this.energyReporter(now)) return undefined;
    const load = this.input('measure_power.load', now);
    const grid = this.input('measure_power.grid', now);
    const power = this.input('measure_power', now);
    return load && grid && power && spareSolar(pv, load, grid, power, now);
  }

  private energyInputs(now: number): View {
    if (this.isStopped() || !this.isEnergyAggregate() || !this.getAvailable() || this.subscriptionState !== 'active') return {};
    const v: View = {
      power: this.input('measure_power', now),
      temperature: this.input('measure_temperature', now),
      charge: this.officialSocEvidence ? undefined : this.input('measure_battery', now),
    };
    // A member's configuration can never describe an installation by itself.
    const main = this.energyReporter(now);
    const epoch = getApp(this.homey)?.stream5000OverviewEpoch?.();
    if (!main || epoch === undefined) return v;
    const settings = this.mainSettings(main, epoch, now, true);
    if (!settings) return v;
    const { values } = settings;
    const number = (name: string, convert: (value: any) => number = (x) => x) => {
      const row = values[name];
      if (!row || row.stale !== false || row.ageSec === null || !Number.isFinite(row.ageSec)) return undefined;
      const value = convert(row.value);
      if (!Number.isFinite(value)) return undefined;
      if (!row.at || row.at > now) return undefined;
      return {
        at: row.at, until: row.at + CONFIGURATION_MAX_AGE_MS, value, epoch: this.deliveryGeneration,
      };
    };
    v.floor = number('minDischargeSocPct');
    v.ceiling = number('maxChargeSocPct');
    if (values.backupReserveEnabled?.stale === false) {
      if (values.backupReserveEnabled.value === true) {
        const enabled = number('backupReserveEnabled', () => 1);
        const level = number('backupReservePct');
        if (enabled && level) v.reserve = { ...level, until: Math.min(level.until, enabled.until) };
      }
      if (values.backupReserveEnabled.value === false) {
        const disabled = number('backupReserveEnabled', () => 0);
        return {
          ...withCapacity({ ...v, reserve: disabled }, this.getSetting('installed_capacity_kwh'), now),
          reserve: undefined,
          mode: this.modeSample(settings, now),
        };
      }
    }
    v.mode = this.modeSample(settings, now);
    return withCapacity(v, this.getSetting('installed_capacity_kwh'), now);
  }

  private modeSample(settings: ReturnType<Stream5000ConfigurationTracker['snapshot']>, now: number) {
    const row = settings.values.mode;
    const value = ['self_powered', 'intelligent_plus', 'custom'].indexOf(row?.value);
    if (value < 0 || row.stale !== false || row.ageSec === null) return undefined;
    if (!row.at || row.at > now) return undefined;
    return {
      value, at: row.at, until: row.at + CONFIGURATION_MAX_AGE_MS, epoch: this.deliveryGeneration,
    };
  }

  private localSession?: LocalSession;
  private alerts = new SystemAlerts();
  private readonly dispatch = new AlertDispatch();

  private readonly notify: Notify = (kind, slot, tags, matches) => {
    this.dispatch.send(this, kind, slot, tags, matches);
  };

  private alertReading(field: Field): Reading | undefined {
    if (!this.isEnergyAggregate() || !this.getAvailable() || this.isStopped()) return undefined;
    try {
      this.monitoringReadingCurrent(field, 'system');
      const cap = { power: 'measure_power', state: 'battery_charging_state', soc: 'measure_battery' }[field];
      const at = this.readingAges.appliedReceiptAt(cap);
      if (at !== null) return { value: this.getCapabilityValue(cap), at, ttl: stream5000ReadingLimitMs(cap, this.unavailableAfterMs()) };
    } catch { /* Pending, expired and unverified readings cannot qualify. */ }
    return undefined;
  }

  private observeAlerts() {
    if (!this.isEnergyAggregate() || this.isStopped() || !this.homey.flow) return;
    const now = Date.now();
    for (const field of ['soc', 'power', 'state'] as const) {
      this.alerts.update(field, this.alertReading(field), now, this.notify);
    }
  }

  private pairStudy = new PairStudy();
  private widgetStudy = new WidgetStudy();
  private monitorGeneration = 0;
  private directionAlert = new DirectionAlert();
  private comparisonResetAt = 0;
  private comparisonRouteAt = 0;

  private cloudPowerPoint(now: number) {
    const cloud = this.input('measure_power', now);
    return cloud && cloud.at > this.comparisonRouteAt ? cloud : undefined;
  }

  private localPowerPoint() {
    if (!this.isEnergyAggregate() || this.isStopped() || !this.getAvailable()
      || this.subscriptionState !== 'active' || this.subscribedSn !== this.getData().sn) return undefined;
    const local = this.localSession?.batteryPoint();
    return local && local.at > this.comparisonResetAt ? local : undefined;
  }

  private powerPair(local = this.localPowerPoint()) {
    if (!local) return undefined;
    const now = Date.now();
    return comparePower(local, this.cloudPowerPoint(now), now);
  }

  compareBatteryPower() {
    const local = this.localPowerPoint();
    const now = Date.now();
    const cloud = this.cloudPowerPoint(now);
    const pair = comparePower(local, cloud, now);
    if (!pair) {
      const reason = pairIssue(local, cloud, now) ?? 'pairMissing';
      throw Error(this.homey.__(`local_monitor.${reason}`));
    }
    return comparisonTags(pair);
  }

  batteryDifferenceAbove(watts: number) {
    if (!Number.isInteger(watts) || watts < 0 || watts > 100000) throw Error(this.homey.__('local_monitor.thresholdInvalid'));
    return Math.abs(this.compareBatteryPower().difference_watts) > watts;
  }

  private observePowerPair() {
    if (this.isStopped() || !this.homey.flow) return;
    const local = this.localPowerPoint();
    const now = Date.now();
    const cloud = this.cloudPowerPoint(now);
    const pair = comparePower(local, cloud, now);
    if (pair) this.pairStudy.observe(pair);
    else if (local) this.pairStudy.awaiting(local.at);
    // Staggered fresh receipts are normal. A lost or stale source breaks
    // continuity even if the next pair arrives within one poll period.
    if (!pair && receiptDiagnostics(local, cloud, now).result !== 'timing') {
      // A poll may finish during a Homey write. Wait for the settlement
      // callback rather than voting on the old power or declaring a loss.
      if (local && this.readingPending('measure_power')) return;
      this.pairStudy.interrupt();
      this.directionAlert.observe(undefined);
      return;
    }
    const alert = this.directionAlert;
    if (!alert.update(local?.at, pair) || !pair) return;
    this.notify('disagreement', 'direction', comparisonTags(pair), () => {
      const current = this.powerPair();
      return this.directionAlert === alert && !!current?.opposite
        && current.localAt === pair.localAt && current.cloudAt === pair.cloudAt
        && current.localW === pair.localW && current.cloudW === pair.cloudW;
    });
  }

  private observeLocalHealth() {
    if (!this.isEnergyAggregate() || this.isStopped() || !this.homey.flow) return;
    const active = this.getSetting(settingKey) === true && this.localSession;
    if (active && !active.current()) this.preview.clear();
    this.alerts.local(active ? active.current() : null, Date.now(), this.notify);
  }

  systemAlertCurrent(kind: Parameters<AlertDispatch['current']>[0], args: any, state: any) {
    if (!this.isEnergyAggregate() || this.isStopped() || !this.dispatch.current(kind, args, state)) return false;
    if (kind === 'disagreement') return true; // dispatch.current rechecked both original receipts.
    if (kind === 'local') {
      return this.getSetting(settingKey) === true && !!this.localSession
      && this.localSession.current() === (args.change === 'recovered');
    }
    if (kind === 'freshness') return !!this.alertReading(args.field) === (args.change === 'recovered');
    if (kind === 'activity') {
      const current = this.alertReading('state')?.value;
      return current !== undefined && (current === args.activity) === (args.change === 'starts');
    }
    if (kind !== 'soc') return false;
    const value = this.alertReading('soc')?.value;
    return typeof value === 'number' && (args.direction === 'above' ? value > args.level : value < args.level);
  }

  systemStatusCondition(kind: string, args: any) {
    const fail = () => {
      throw Error(this.homey.__('device.stream_5000_reading_unavailable'));
    };
    if (!this.isEnergyAggregate() || this.isStopped()) return fail();
    if (kind === 'source' && ['soc', 'power'].includes(args.field)) {
      if (args.source === 'local' && this.localSession && this.getSetting(settingKey) === true) {
        return this.localSession.current(args.field === 'soc' ? 'systemSoc' : 'systemBatteryW');
      }
      if (args.source === 'app') return !!this.alertReading(args.field);
      return fail();
    }
    if (kind === 'activity' && ['charging', 'idle', 'discharging'].includes(args.activity)) {
      const reading = this.alertReading('state');
      return reading ? reading.value === args.activity : fail();
    }
    if (kind === 'soc' && validPercent(args.level) && ['above', 'below'].includes(args.direction)) {
      const value = this.alertReading('soc')?.value;
      if (typeof value === 'number') return args.direction === 'above' ? value > args.level : value < args.level;
    }
    return fail();
  }

  private readonly overview = new OverviewSession();

  // Optional comparison only. Never promote a displayed or fallback value to an Energy input.
  localComparisonTotals() {
    if (!this.isEnergyAggregate() || this.energyReadOnly || this.isStopped() || !this.getAvailable()
      || this.subscriptionState !== 'active' || this.subscribedSn !== this.getData().sn
      || this.getSetting(settingKey) !== true || this.lastEnergySampleAt !== this.input('measure_power', Date.now())?.at
      || !matchesEnergyTile(this.getCapabilityValue('meter_power.charged'), this.chargedWh)
      || !matchesEnergyTile(this.getCapabilityValue('meter_power.discharged'), this.dischargedWh)) return undefined;
    return {
      generation: this.deliveryGeneration,
      lastAt: this.lastEnergySampleAt,
      chargedWh: this.chargedWh,
      dischargedWh: this.dischargedWh,
      failures: this.energyProjectionFailures,
      gaps: this.ignoredEnergyGaps,
      skipped: this.skippedEnergySamples,
      coveredMs: this.coveredEnergyMs,
    };
  }

  async readCounterComparison(signal: AbortSignal): Promise<BatteryInterval> {
    const { localSession, deliveryGeneration } = this;
    if (!localSession || this.energyReadOnly || !this.isEnergyAggregate() || !this.getAvailable()
      || !this.monitoringReadingCurrent('power', 'system')) throw Error('unavailable');
    const sample = await localSession.counterSample(signal);
    if (signal.aborted || this.localSession !== localSession || this.deliveryGeneration !== deliveryGeneration
      || !this.getAvailable() || this.energyReadOnly || !this.monitoringReadingCurrent('power', 'system')
      || this.lastEnergySampleAt !== this.readingAges.appliedReceiptAt('measure_power')) throw Error('unavailable');
    return {
      ...sample,
      at: this.lastEnergySampleAt,
      generation: deliveryGeneration,
      samples: this.energySamples,
      gaps: this.ignoredEnergyGaps,
      skipped: this.skippedEnergySamples,
      projectionFailures: this.energyProjectionFailures,
      coveredMs: this.coveredEnergyMs,
      chargedWh: this.chargedWh,
      dischargedWh: this.dischargedWh,
      chargedTile: this.getCapabilityValue('meter_power.charged'),
      dischargedTile: this.getCapabilityValue('meter_power.discharged'),
    };
  }

  private readonly preview = new PowerPreview();
  private readonly simulation = new BatterySimulation();

  private simulationEpoch() {
    return this.isEnergyAggregate() && !this.isStopped() && this.getAvailable()
      && this.getSetting(previewSetting) === true ? this.deliveryGeneration : null;
  }

  simulationAvailable() {
    return this.simulationEpoch() !== null;
  }

  currentSimulation() {
    return this.simulation.current(this.simulationEpoch());
  }

  simulateBattery(args: unknown, returning: boolean, publish: Parameters<BatterySimulation['run']>[3]) {
    return this.simulation.run(args, returning, this.simulationEpoch(), publish);
  }

  latestPowerPreview() {
    return this.preview.latest(Date.now());
  }

  async previewPower(input: PlanRequest, repair?: AbortSignal) {
    const { localSession, deliveryGeneration } = this;
    const allowed = () => !!repair || (this.getSetting(previewSetting) === true && this.getSetting(settingKey) === true);
    if (!allowed()) throw Error('disabled');
    const active = () => this.isEnergyAggregate() && !this.isStopped() && this.getAvailable()
      && this.localSession === localSession && this.deliveryGeneration === deliveryGeneration && allowed()
      && (!!repair || localSession?.current() === true);
    if (!localSession || !active()) throw Error('unavailable');
    const notify = (plan: Plan, id: string) => {
      const {
        mode, watts, maxWh, soc,
      } = plan;
      this.homey.flow.getDeviceTriggerCard('stream_5000_power_previewed')
        .trigger(this, {
          mode, watts, maxWh, soc,
        }, { id }).catch(() => {});
    };
    return this.preview.run(input, async (signal) => {
      const { snapshot, current } = await localSession.previewSample(signal);
      return { snapshot, current: () => active() && current() };
    }, repair ? undefined : notify, repair);
  }

  async compareLocalSystem(signal: AbortSignal) {
    const { localSession, deliveryGeneration } = this;
    if (!localSession || !this.isEnergyAggregate() || this.isStopped()) throw Error('unavailable');
    const reading = await localSession.comparisonSample(signal);
    if (signal.aborted || this.localSession !== localSession || this.deliveryGeneration !== deliveryGeneration
      || this.isStopped()) throw Error('unavailable');
    return reading;
  }

  async inspectControlState(signal: AbortSignal) {
    const { localSession, deliveryGeneration } = this;
    if (!localSession || !this.isEnergyAggregate() || this.isStopped() || !this.getAvailable()) throw Error('unavailable');
    const sample = await localSession.controlStateSample(signal);
    if (signal.aborted || this.localSession !== localSession || this.deliveryGeneration !== deliveryGeneration
      || this.isStopped() || !this.getAvailable()) throw Error('unavailable');
    return sample;
  }

  private readonly scheduleActivity = new ScheduleActivity();

  private inspectActivity(now: number, advance = false) {
    const main = this.energyReporter(now);
    const epoch = getApp(this.homey)?.stream5000OverviewEpoch?.();
    const fields = main && epoch !== undefined ? this.mainSettings(main, epoch, now, true)?.values : undefined;
    const power = fields ? this.input('measure_power', now) : undefined;
    return this.scheduleActivity.inspect(main, fields ?? {}, this.homey.clock?.getTimezone?.() ?? '', power, now, advance);
  }

  activityStatus(now: number) {
    const {
      status, watts, seconds, measured,
    } = this.inspectActivity(now);
    return {
      status, watts, seconds, measured,
    };
  }

  activityCurrent(change: string, state: { change?: unknown; id?: unknown }) {
    try {
      const now = Date.now();
      const { event } = this.inspectActivity(now);
      return !!event && event.id === state?.id && change === event.change && state.change === change;
    } catch {
      return false;
    }
  }

  private checkActivity() {
    if (!this.isEnergyAggregate() || this.isStopped()) return;
    try {
      const { change, event } = this.inspectActivity(Date.now(), true);
      if (change && event) {
        const card = this.homey.flow?.getDeviceTriggerCard?.('stream_5000_window_activity');
        if (card) card.trigger(this, {}, { change, id: event.id }).catch(() => {});
      }
    } catch {
      // An unavailable observation must not interrupt device expiry or telemetry.
      this.scheduleActivity.reset();
    }
  }

  scheduleEvidence() {
    const now = Date.now();
    const main = this.energyReporter(now);
    const epoch = getApp(this.homey)?.stream5000OverviewEpoch?.();
    const settings = main && epoch !== undefined ? this.mainSettings(main, epoch, now, true) : undefined;
    return taskTimeline(settings?.values ?? {}, now, this.homey.clock.getTimezone(), this.energyInputs(now).power?.value);
  }

  async readHealth(signal: AbortSignal, host: unknown) {
    const { localSession, deliveryGeneration } = this;
    if (!localSession || !this.isEnergyAggregate() || this.isStopped()) throw Error('unavailable');
    const sample = await localSession.healthSample(signal, host);
    if (signal.aborted || this.localSession !== localSession || this.deliveryGeneration !== deliveryGeneration
      || this.isStopped()) throw Error('unavailable');
    return sample;
  }

  async readLocalLimits(signal: AbortSignal) {
    const { localSession, deliveryGeneration } = this;
    if (!localSession || !this.isEnergyAggregate() || this.isStopped()) throw Error('unavailable');
    const sample = await localSession.limitsSample(signal);
    if (signal.aborted || this.localSession !== localSession || this.deliveryGeneration !== deliveryGeneration
      || this.isStopped()) throw Error('unavailable');
    return sample;
  }

  getLocalMonitoring(withExpiry = false) {
    const view = this.localSession?.snapshot(withExpiry, this.comparisonResetAt, this.comparisonRouteAt);
    return view ? {
      ...view, powerComparison: this.getPowerComparisonDiagnostics(), reliability: this.getBatteryReliability(),
    } : null;
  }

  widgetCheckSummary() {
    if (!this.isEnergyAggregate() || this.isStopped()) return undefined;
    const latest = recentChecks(this)?.[0];
    const health = this.localSession?.healthSnapshot?.();
    return {
      lost: health?.powerLosses,
      returned: health?.powerReturns,
      matched: latest?.rows?.filter((r) => r.status === 'measured' || r.status === 'stationary').length,
      checked: latest?.state,
    };
  }

  recordDiagramSources(power: WidgetSource, soc: WidgetSource) {
    if (this.isEnergyAggregate() && !this.isStopped()) this.widgetStudy.record(power, soc);
  }

  getDiagramSources() {
    return this.isEnergyAggregate() && !this.isStopped() ? this.widgetStudy.snapshot() : undefined;
  }

  getLocalRecovery() {
    if (!this.isEnergyAggregate() || this.isStopped() || this.getSetting(settingKey) !== true) return undefined;
    return this.localSession?.recoverySnapshot?.();
  }

  localReadTiming() {
    if (!this.isEnergyAggregate() || this.isStopped() || this.getSetting(settingKey) !== true) return undefined;
    return this.localSession?.timingSnapshot?.();
  }

  getBatteryReliability() {
    if (!this.isEnergyAggregate() || this.isStopped()) return null;
    const health = this.localSession?.healthSnapshot?.();
    return health ? {
      ...health,
      ...this.pairStudy.snapshot(),
      deliverySession: this.deliveryGeneration,
      monitorSession: this.monitorGeneration,
    } : null;
  }

  getPowerComparisonDiagnostics() {
    try {
      return this.powerComparisonSnapshot();
    } catch {
      return null; // Diagnostics must never break the existing monitoring view.
    }
  }

  private powerComparisonSnapshot() {
    if (!this.localSession || !this.isEnergyAggregate() || this.isStopped()
      || this.getSetting(settingKey) !== true) return null;
    const now = Date.now();
    const active = this.getAvailable() && this.subscriptionState === 'active' && this.subscribedSn === this.getData().sn;
    const local = this.localSession.batteryReceipt(now);
    const cloud = this.cloudPowerPoint(now);
    const at = this.readingAges.receivedReceiptAt('measure_power') ?? this.readingAges.appliedReceiptAt('measure_power');
    const reset = local && local.at <= this.comparisonResetAt;
    const localBlock = reset ? 'reset' : undefined;
    const cloudBlock = at !== null && at <= this.comparisonRouteAt ? 'reset' : 'unapplied';
    const report = receiptDiagnostics(
      local, cloud ?? (at === null ? undefined : { at, value: NaN }), now,
      active ? localBlock : 'inactive', cloud ? undefined : cloudBlock,
    );
    if (!local || !cloud || report.result !== 'paired') return report;
    return { ...report, direction: powerDirection(local.value, cloud.value) };
  }

  async onInit(): Promise<void> {
    this.simulation.clear();
    this.preview.clear();
    this.alerts = new SystemAlerts();
    this.dispatch.reset();
    this.localSession?.stop();
    this.localSession = undefined;
    this.comparisonRouteAt = 0;
    this.linkedGrid = null;
    this.relayTrace = newRelayTrace();
    this.reporterObservations = new StreamReporterObservations();
    this.ownUnitObservations = new StreamOwnUnitObservations();
    this.subscriptionState = 'starting';
    this.deliveryEpoch = undefined;
    this.overview.clear();
    this.scheduleActivity.reset();
    resetChannels(this);
    this.deliveryGeneration += 1;
    this.batteryPresentation.reset();
    this.startedAt = Date.now();
    this.officialSocLastAttempt = 0;
    this.officialSocEvidence = null;
    this.diagnosticCaptureNext = Boolean(this.getSetting('diagnostic_capture_next'));
    const sn = this.getData().sn as string;
    const model = stream5000ModelFromSn(sn);
    if (!model) {
      await this.setUnavailable('This STREAM 5000-family model has not been verified by this app.');
      this.error(`Unsupported STREAM 5000 serial prefix: ${(sn || '').slice(0, 4) || 'missing'}`);
      return;
    }
    this.telemetryAdapter = stream5000TelemetryAdapter(model);
    // Disabled default and no start/settings/API path. Reuse this subscription
    // only; preparing research must never open another account connection.
    this.timeObserver = new Stream5000TimeObserver(sn);
    this.configurationTracker = new Stream5000ConfigurationTracker(sn);
    this.topologyTracker = this.telemetryAdapter.createTopologyTracker(sn);
    this.mapTelemetry = this.telemetryAdapter.createMapper(sn, this.isEnergyAggregate() ? 'system' : 'unit');
    this.sampleGate = this.telemetryAdapter.createSampleGate();
    if (this.isEnergyAggregate()) {
      const charged = this.storedEnergyWh('chargedWh');
      const discharged = this.storedEnergyWh('dischargedWh');
      this.energyReadOnly = charged === null || discharged === null;
      this.energyKnown = { chargedWh: charged != null, dischargedWh: discharged != null };
      this.chargedWh = charged ?? 0;
      this.dischargedWh = discharged ?? 0;
      if (this.energyReadOnly) this.error('STREAM 5000 energy history requires reconciliation; preserving existing counters and stores.');
      this.energyCheckpoint = new EnergyCheckpoint(this.homey, () => this.persistEnergy());
      await this.initialiseEnergyCapabilities();
      // Homey may have projected a newer total than the coalesced checkpoint.
      // Keep that floor across upgrades/recovery; never reset existing history.
      if (!this.energyReadOnly && ((this.energyKnown.chargedWh && this.chargedWh !== this.getStoreValue('chargedWh'))
        || (this.energyKnown.dischargedWh && this.dischargedWh !== this.getStoreValue('dischargedWh')))) this.energyCheckpoint.mark();
    } else {
      await this.initialisePhysicalUnitCapabilities();
      try {
        if (!this.hasCapability(STREAM_5000_PRESENTATION_CAPABILITY)) await this.addCapability(STREAM_5000_PRESENTATION_CAPABILITY);
        await this.setCapabilityValue(STREAM_5000_PRESENTATION_CAPABILITY, 'waiting');
      } catch (e) {
        this.error('initialise battery reading status', e);
        if (this.hasCapability(STREAM_5000_PRESENTATION_CAPABILITY)) {
          await this.setCapabilityValue(STREAM_5000_PRESENTATION_CAPABILITY, null).catch(() => {});
        }
      }
      for (const [capability, titles] of Object.entries(STREAM_5000_UNIT_TITLES)) {
        if (this.isStopped()) return;
        if (!this.hasCapability(capability)) continue;
        // This is an in-place default-title migration, not a re-pair or custom-title reset.
        // eslint-disable-next-line no-await-in-loop
        await migrateReadingTitle(this, capability, titles, () => !this.isStopped());
      }
    }
    for (const capability of Object.values(STREAM_5000_CONFIGURATION_CAPABILITIES)) {
      if (this.isStopped()) return;
      if (!this.hasCapability(capability)) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await this.addCapability(capability);
        } catch (e) {
          // An optional read-only tile must not make an existing device lose
          // its telemetry subscription during an in-place upgrade.
          this.error(`add configuration ${capability}`, e);
          continue;
        }
      }
      if (STREAM_5000_CONFIGURATION_TITLES[capability]) {
        // Cosmetic, known-default-only migration. A custom title/read failure
        // must not lose devices or prevent their telemetry subscription.
        // eslint-disable-next-line no-await-in-loop
        await migrateReadingTitle(this, capability, STREAM_5000_CONFIGURATION_TITLES[capability], () => !this.isStopped());
      }
      // Clear persisted observations until this session actually reports them.
      // eslint-disable-next-line no-await-in-loop
      await this.setCapabilityValue(capability, null).then(() => {
        this.configurationWriteFailures.delete(capability);
      }).catch((e) => {
        this.configurationWriteFailures.add(capability);
        this.error(`configuration ${capability}`, e);
      });
    }
    for (const capability of STREAM_5000_LIVE_CAPABILITIES) {
      if (this.isStopped()) return;
      if (this.hasCapability(capability)) {
        // eslint-disable-next-line no-await-in-loop
        await this.setCapabilityValue(capability, null).catch((e) => {
          this.readingAges.failed(capability);
          this.error(capability, e);
        });
      }
    }
    if (this.hasApplicationFailures()) await this.setOffline(this.applicationFailedMessage());
    if (this.isStopped()) return;
    const messageKey = this.monitoringOnlyMessageKey();
    const localizedStatus = this.homey.__(messageKey);

    await this.setSettings({
      model: model.name,
      serial_number: sn,
      experimental_notice: localizedStatus && localizedStatus !== messageKey
        ? localizedStatus
        : MONITORING_ONLY_FALLBACK,
      ...(!this.isEnergyAggregate() ? { reading_scope: this.homey.__('device.stream_5000_unit.reading_scope') } : {}),
    }).catch(() => {});
    if (this.isStopped()) return;

    this.frameHandler = (payload, topic, delivery) => {
      if (this.subscriptionState === 'stopped') return;
      if (!delivery) return;
      const { receivedAt } = delivery;
      if (delivery) {
        if (delivery.retained !== false || delivery.duplicate !== false
          || !Number.isFinite(receivedAt) || receivedAt <= 0 || receivedAt > Date.now()
          || !Number.isFinite(delivery.receivedMonoMs) || delivery.receivedMonoMs < 0) return;
        const epoch = delivery.connectionEpoch;
        if (epoch !== undefined) {
          if (!Number.isSafeInteger(epoch) || epoch <= 0
            || (this.deliveryEpoch !== undefined && epoch < this.deliveryEpoch)) return;
          if (this.deliveryEpoch !== undefined && epoch !== this.deliveryEpoch) {
            // Enqueue only: per-packet reactions would grow behind a stalled SDK write.
            this.applyChain = this.resetDeliverySession();
          }
          this.deliveryEpoch = epoch;
        }
      }
      const relayProperty = !this.isEnergyAggregate() && model.telemetryAdapter === 'es21'
        && topic === `/app/device/property/${sn}` && delivery.isCurrent?.();
      if (relayProperty) this.relayTrace.eligiblePropertyCallbacks = Math.min(65535, this.relayTrace.eligiblePropertyCallbacks + 1);
      this.framesReceived += 1;
      this.bytesReceived += payload.length;
      this.lastFrameAt = receivedAt;
      try {
        this.timeObserver?.observe(payload, topic);
      } catch { /* Optional research cannot interrupt production telemetry or log private bytes. */ }
      this.configurationTracker?.observe(payload, this.lastFrameAt, getApp(this.homey)?.stream5000OverviewEpoch?.(),
        this.homey.clock?.getTimezone?.());
      this.applyChain = this.queueConfiguration();
      const telemetry = this.telemetryAdapter.parse(payload, sn);
      if (relayProperty && telemetry && (telemetry as Es22Telemetry).gridW !== undefined
        && (!this.linkedGrid || receivedAt > this.linkedGrid.delivery.receivedAt)) {
        const trace = this.relayTrace;
        trace.gridFrames = Math.min(65535, trace.gridFrames + 1);
        const reading = es21MeterReading(payload, sn);
        if (!reading) trace.rejectedMeterFrames = Math.min(65535, trace.rejectedMeterFrames + 1);
        if (reading?.phaseOne) trace.labelledFrames = Math.min(65535, trace.labelledFrames + 1);
        this.linkedGrid = reading && { host: sn, reading, delivery };
        for (const listener of this.gridListeners) {
          try {
            listener();
          } catch { /* Optional meter display must never interrupt unit telemetry. */ }
        }
      }
      const diagnostic = this.telemetryAdapter.describe(payload, sn, telemetry ? 0 : undefined);
      if (!telemetry) {
        this.unparsedFrames += 1;
        this.recordCommands(diagnostic, false);
        this.captureUnparsedFrame(diagnostic, topic);
        this.maybeLogDiagnosticSummary(topic);
        return;
      }
      this.parsedFrames += 1;
      if (!this.isEnergyAggregate()) {
        this.applyChain = this.queueAccessories(this.telemetryAdapter.accessories(telemetry, sn), receivedAt);
      }
      this.topologyTracker?.observe(telemetry, receivedAt);
      this.reporterObservations.observe(telemetry, sn, receivedAt);
      this.ownUnitObservations.observe(telemetry as Es22Telemetry, sn, receivedAt);
      const values = this.mapTelemetry(telemetry);
      const roleValues = this.capabilityValuesForRole(values);
      const usable = Object.entries(roleValues).some(([capability, value]) => value !== null && this.hasCapability(capability));
      if (usable) this.lastTelemetryAt = receivedAt;
      Object.assign(this.lastValues, values);
      this.recordCommands(diagnostic, true);
      this.captureRequestedSnapshot(diagnostic, topic);
      this.maybeLogDiagnosticSummary(topic);
      if (Object.keys(roleValues).some((capability) => this.hasCapability(capability))) {
        this.applyChain = this.queueTelemetry(values, receivedAt, usable);
      }
    };

    await this.subscribe();
    if (this.isStopped()) return;
    if (this.isEnergyAggregate()) {
      this.energyWatch.start('battery', 'system');
      this.directionAlert = new DirectionAlert();
      let started = false;
      this.localSession = new LocalSession(this, () => {
        this.localSession?.recordFallback?.(this.comparisonRouteAt);
        this.observeLocalHealth();
        this.observePowerPair();
      }, () => {
        this.monitorGeneration++;
        if (started) this.comparisonRouteAt = Date.now();
        started = true;
        this.alerts.local(null, Date.now(), this.notify);
        // A verified main change can occur between adjacent successful polls.
        // Never carry a pending vote or a queued notification across monitors.
        this.directionAlert = new DirectionAlert();
        this.widgetStudy = new WidgetStudy();
        this.pairStudy = new PairStudy();
      });
      try {
        this.localSession.resume();
      } catch {
        this.localSession.stop();
      }
    }
    this.refreshOfficialSystemSoc().catch(() => {});
    this.watchdog = this.homey.setInterval(() => {
      if (!this.isStopped()) {
        try {
          this.localSession?.followReporter();
        } catch { /* Await an unambiguous registry. */ }
      }
      this.observeLocalHealth();
      this.observeAlerts();
      this.refreshOfficialSystemSoc().catch(() => {});
      if (this.isStopped() || this.availabilityPending) return;
      this.availabilityPending = true;
      this.checkAvailability().catch((e) => this.error('availability check', e?.message || e))
        .finally(() => {
          this.availabilityPending = false;
        });
    }, WATCHDOG_INTERVAL_MS);
    if (!this.isEnergyAggregate()) {
      this.readingExpiryTimer = this.homey.setInterval(() => {
        // Coalesce slow SDK writes instead of building an unbounded timer queue.
        if (this.isStopped() || this.readingExpiryPending) return;
        this.readingExpiryPending = true;
        this.queueReadingExpiry().catch((e) => this.error('reading expiry', e?.message || e))
          .finally(() => {
            this.readingExpiryPending = false;
          });
      }, READING_EXPIRY_INTERVAL_MS);
    }

    this.log(`${model.name} ${sn.slice(0, 4)}… initialised (monitoring only)`);
  }

  private async subscribe(): Promise<void> {
    if (this.subscriptionInFlight) {
      await this.subscriptionInFlight;
      return;
    }
    const pending = this.subscribeOnce();
    this.subscriptionInFlight = pending;
    try {
      await pending;
    } finally {
      if (this.subscriptionInFlight === pending) this.subscriptionInFlight = null;
    }
  }

  private async subscribeOnce(): Promise<void> {
    if (this.isStopped()) return;
    const sn = this.getData().sn as string;
    let subscribed = false;
    this.subscriptionState = 'starting';
    this.subscriptionAttempts += 1;
    const handler = this.frameHandler!;
    let app: EcoFlowAppApi | undefined;
    try {
      app = getApp(this.homey);
      this.realtimeApp = app;
      subscribed = await app.subscribeAppRealtime(sn, handler);
    } catch (e: any) {
      if (this.isStopped()) return;
      this.error('app-auth subscribe failed', e?.message || 'unknown error');
    }
    if (this.isStopped()) {
      if (subscribed) app?.unsubscribeAppRealtime(sn, handler);
      return;
    }
    if (subscribed) {
      this.subscribedSn = sn;
      this.subscriptionState = 'active';
      this.log(`[diag] ${this.telemetryAdapter.diagnosticLabel} subscription state=active attempts=${this.subscriptionAttempts} reconnects=${this.resubscribeCount}`);
      if (this.resubscribeTimer) {
        this.homey.clearInterval(this.resubscribeTimer);
        this.resubscribeTimer = null;
      }
      return;
    }
    this.subscriptionState = 'waiting';
    await this.setOffline(NOT_CONNECTED_MESSAGE);
    if (this.isStopped()) return;
    if (!this.resubscribeTimer) {
      this.resubscribeTimer = this.homey.setInterval(() => {
        if (this.subscribedSn) return;
        this.subscribe().catch((e) => this.error('resubscribe', e?.message || e));
      }, RESUBSCRIBE_INTERVAL_MS);
    }
  }

  private isStopped(): boolean {
    return this.subscriptionState === 'stopped';
  }

  private queueTelemetry(values: Stream5000CapabilityValues, receivedAt: number, usable: boolean): Promise<void> {
    return this.queueReadingBatch('telemetry', this.capabilityValuesForRole(values), receivedAt, usable);
  }

  /** One running SDK operation and one pending task per kind, not one closure per packet. */
  private queueWork(kind: DeviceWork, run: () => Promise<void>): Promise<void> {
    if (this.isStopped()) return this.applyChain;
    this.pendingWork.set(kind, run);
    if (this.workRunning) return this.applyChain;
    this.workRunning = true;
    const drain = async () => {
      try {
        while (this.pendingWork.size > 0 && !this.isStopped()) {
          const [nextKind, nextRun] = this.pendingWork.entries().next().value!;
          this.pendingWork.delete(nextKind);
          // eslint-disable-next-line no-await-in-loop
          await nextRun().catch((e) => this.error(`apply ${nextKind}`, e?.message || e));
        }
      } finally {
        this.workRunning = false;
        this.observeAlerts();
      }
    };
    this.applyChain = this.applyChain.then(drain, drain);
    return this.applyChain;
  }

  private queueReadingBatch(
    kind: ReadingWork, values: Stream5000CapabilityValues, receivedAt: number, usable = false,
  ): Promise<void> {
    if (this.isStopped()) return this.applyChain;
    const now = Date.now();
    const batch = this.pendingReadings.get(kind) ?? {
      generation: this.deliveryGeneration, readings: {}, powerInterrupted: false,
    };
    let accepted = false;
    for (const [capability, value] of Object.entries(values)) {
      if (!this.readingAges.canApply(capability, receivedAt, now, this.unavailableAfterMs())) continue;
      const previous = batch.readings[capability];
      if (previous && previous.receivedAt <= now && previous.receivedAt > receivedAt) continue;
      if (capability === 'measure_power' && previous) batch.powerInterrupted = true;
      batch.readings[capability] = {
        value,
        receivedAt,
        observed: value !== 0 || Boolean(previous?.observed),
        usable: usable && value !== null && this.hasCapability(capability),
      };
      accepted = true;
    }
    if (!accepted) return this.applyChain;
    this.pendingReadings.set(kind, batch);
    return this.queueWork(kind, async () => {
      this.pendingReadings.delete(kind);
      if (this.isStopped() || batch.generation !== this.deliveryGeneration) return;
      const acceptedValues = Object.fromEntries(Object.entries(batch.readings).map(([key, reading]) => [key, reading.value]));
      for (const capability of Object.keys(this.capabilityValuesForRole(acceptedValues))) this.applyingReadings.add(capability);
      try {
        if (kind === 'accessories') {
          await this.applyAccessories(batch);
          return;
        }
        // Coalesced power intervals are unknown. Retain totals and anchor only
        // at the final accepted receipt, never integrate across discarded samples.
        if (batch.powerInterrupted) this.lastEnergySampleAt = 0;
        const groups = new Map<number, Stream5000CapabilityValues>();
        for (const [capability, reading] of Object.entries(batch.readings)) {
          const group = groups.get(reading.receivedAt) ?? {};
          group[capability] = reading.value;
          groups.set(reading.receivedAt, group);
        }
        let applied = true;
        for (const [at, group] of [...groups].sort(([a], [b]) => a - b)) {
          if (this.isStopped() || batch.generation !== this.deliveryGeneration) return;
          // eslint-disable-next-line no-await-in-loop
          applied = await this.applyTelemetry(group, at) && applied;
        }
        if (this.isStopped() || batch.generation !== this.deliveryGeneration) return;
        if (this.hasApplicationFailures()) await this.setOffline(this.applicationFailedMessage());
        else if (applied && Object.values(batch.readings).some((reading) => reading.usable)) await this.setOnline();
        await this.updateBatteryPresentation();
      } finally {
        this.applyingReadings.clear();
      }
      // A cloud packet can follow its local poll. Wait for SDK application
      // to complete, and never trigger a new poll from the telemetry path.
      const power = batch.readings.measure_power;
      if (power && this.isEnergyAggregate()) {
        if (!power.usable || batch.powerInterrupted) this.scheduleActivity.reset();
        if (power.usable && batch.generation === this.deliveryGeneration) this.checkActivity();
      }
      if (power && this.localSession && this.getSetting(settingKey) === true) {
        if (!power.usable || batch.powerInterrupted) {
          this.directionAlert.observe(undefined);
          this.pairStudy.interrupt();
        }
        if (power.usable) this.observePowerPair();
      }
    });
  }

  private async applyTelemetry(values: Stream5000CapabilityValues, receivedAt: number): Promise<boolean> {
    if (this.isStopped()) return false;
    const generation = this.deliveryGeneration;
    const roleValues = this.capabilityValuesForRole(values);
    const powerEligible = this.isEnergyAggregate() && Object.prototype.hasOwnProperty.call(values, 'measure_power')
      && this.readingAges.canApply('measure_power', receivedAt, Date.now(), this.unavailableAfterMs());
    if (!this.isEnergyAggregate() && roleValues.stream_unit_power_battery_flow === null && values.battery_charging_state === null
      && !this.linkedPowerWarning) {
      this.linkedPowerWarning = true;
      const key = 'device.stream_5000_unit.linked_power_unverified';
      const translated = this.homey.__(key);
      await this.setWarning(translated && translated !== key ? translated
        : 'Linked installation: individual battery power and direction are not verified. Use Home Battery for combined readings.')
        .catch(() => {
          this.linkedPowerWarning = false;
        });
    }
    let applied = true;
    const appliedValues: Record<string, unknown> = {};
    for (const [capability, value] of Object.entries(roleValues)) {
      if (generation !== this.deliveryGeneration) return false;
      if (!this.hasCapability(capability)) continue;
      // eslint-disable-next-line no-await-in-loop
      const success = await this.applyLiveReading(capability, value, receivedAt);
      if (success) {
        appliedValues[capability] = value;
      }
      applied = success && applied;
    }
    if (generation !== this.deliveryGeneration) return false;
    if (!this.isEnergyAggregate()) {
      if (applied) this.batteryPresentation.observe(appliedValues, receivedAt, Date.now());
      else this.batteryPresentation.reset();
    }
    const batteryPowerW = values.measure_power;
    if (this.isEnergyAggregate() && Object.prototype.hasOwnProperty.call(values, 'measure_power')) {
      // Account only successfully applied, still-fresh battery power. Rejected
      // old/future packets must not move the accepted anchor. An eligible missing
      // or failed power reading breaks continuity rather than filling recovery.
      if (powerEligible && typeof batteryPowerW === 'number' && Number.isFinite(batteryPowerW)
        && appliedValues.measure_power === batteryPowerW
        && this.readingAges.canApply('measure_power', receivedAt, Date.now(), this.unavailableAfterMs())) {
        await this.updateEnergy(batteryPowerW, receivedAt);
      } else {
        this.skippedEnergySamples += 1;
        if (powerEligible) this.lastEnergySampleAt = 0;
      }
    }
    return applied;
  }

  private async applyLiveReading(
    capability: string, value: number | string | null, receivedAt: number,
    sourceEvidence: Stream5000OfficialSocSample | null = null,
  ): Promise<boolean> {
    if (this.isStopped() || !this.readingAges.canApply(capability, receivedAt, Date.now(), this.unavailableAfterMs())) return false;
    this.applyingReadings.add(capability);
    try {
      const generation = this.deliveryGeneration;
      this.readingAges.receive(capability, receivedAt);
      try {
        if (this.getCapabilityValue(capability) !== value) await this.setCapabilityValue(capability, value);
      } catch (e) {
        this.readingAges.failed(capability, receivedAt);
        this.error(capability, e);
        // Best effort: a rejected write must not leave an old number looking current.
        if (!this.isStopped()) await this.setCapabilityValue(capability, null).catch(() => {});
        return false;
      }
      if (this.isStopped() || generation !== this.deliveryGeneration) return false;
      this.readingGenerations.set(capability, generation);
      this.lastValues[capability] = value;
      this.readingAges.observe({ [capability]: value }, receivedAt);
      if (!this.readingAges.canApply(capability, receivedAt, Date.now(), this.unavailableAfterMs())) {
        // Slow SDK writes cannot renew the receipt age or revive expired readings.
        await this.setCapabilityValue(capability, null).catch((e) => {
          this.readingAges.failed(capability, receivedAt);
          this.error(capability, e);
        });
        return false;
      }
      if (capability === 'measure_battery') this.officialSocEvidence = sourceEvidence;
      return true;
    } finally {
      this.applyingReadings.delete(capability);
    }
  }

  private queueConfiguration(): Promise<void> {
    const run = async () => {
      if (this.isStopped()) return;
      const generation = this.deliveryGeneration;
      const values = stream5000ConfigurationValues(this.configurationTracker?.snapshot());
      for (const capability of Object.keys(values)) {
        if (this.isStopped() || generation !== this.deliveryGeneration) return;
        if (!this.hasCapability(capability)) {
          this.configurationWriteFailures.delete(capability);
          continue;
        }
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            const value = stream5000ConfigurationValues(this.configurationTracker?.snapshot())[capability];
            if (this.getCapabilityValue(capability) === value) break;
            // An already-dispatched SDK write cannot be cancelled. Correct its
            // completion against this field's current receipt, not the old snapshot.
            // eslint-disable-next-line no-await-in-loop
            await this.setCapabilityValue(capability, value);
            if (this.isStopped() || generation !== this.deliveryGeneration) {
              const current = stream5000ConfigurationValues(this.configurationTracker?.snapshot())[capability];
              if (attempt === 0 && this.getCapabilityValue(capability) !== current) {
                // Retire only this already-dispatched field; do not start a new
                // rendering run or publish the other old-generation fields.
                // eslint-disable-next-line no-await-in-loop
                await this.setCapabilityValue(capability, current);
              }
              return;
            }
          }
          if (this.isStopped() || generation !== this.deliveryGeneration) return;
          const current = stream5000ConfigurationValues(this.configurationTracker?.snapshot())[capability];
          if (this.getCapabilityValue(capability) === current) this.configurationWriteFailures.delete(capability);
          else this.configurationWriteFailures.add(capability);
        } catch (e) {
          if (this.isStopped() || generation !== this.deliveryGeneration) return;
          // Keep the device unavailable while a stale tile cannot be cleared.
          this.configurationWriteFailures.add(capability);
          this.error(`configuration ${capability}`, e);
        }
      }
      if (this.hasApplicationFailures()) await this.setOffline(this.applicationFailedMessage());
    };
    return this.queueWork('configuration', run);
  }

  /** Observed accessories only, physical monitor only, no solar/grid kWh source. */
  private queueAccessories(candidates: Stream5000CapabilityCandidates, receivedAt: number): Promise<void> {
    const values: Stream5000CapabilityValues = {};
    if (candidates.acSocketW !== undefined) values.stream_5000_socket_power = candidates.acSocketW;
    if (candidates.directPv?.totalW !== undefined) values.stream_5000_direct_pv = candidates.directPv.totalW;
    for (const index of [1, 2, 3, 4] as const) {
      const value = candidates.directPv?.[`string${index}W`];
      if (value !== undefined) values[`stream_unit_power_pv${index}`] = value;
    }
    // Inferred solarNodeW deliberately stays out of production meters/tiles.
    return this.queueReadingBatch('accessories', values, receivedAt);
  }

  private async applyAccessories(batch: ReadingBatch): Promise<void> {
    if (this.isStopped() || batch.generation !== this.deliveryGeneration) return;
    let applied = true;
    for (const [capability, { value, receivedAt, observed }] of Object.entries(batch.readings)) {
      if (this.isStopped() || batch.generation !== this.deliveryGeneration) return;
      if (!this.readingAges.canApply(capability, receivedAt, Date.now(), this.unavailableAfterMs())) continue;
      if (!this.hasCapability(capability)) {
        if (!observed) continue; // Zero alone does not establish that an accessory is installed.
        // eslint-disable-next-line no-await-in-loop
        try {
          await this.addCapability(capability);
        } catch (e) {
          this.readingAges.failed(capability, receivedAt);
          this.error(capability, e);
          applied = false;
          continue;
        }
      }
      if (this.isStopped() || batch.generation !== this.deliveryGeneration) return;
      // eslint-disable-next-line no-await-in-loop
      const success = await this.applyLiveReading(capability, value, receivedAt);
      if (batch.generation === this.deliveryGeneration && !this.isStopped()) {
        recordChannel(this, capability, success ? value : null, receivedAt);
      }
      applied = success && applied;
    }
    if (!this.isStopped() && !applied && this.hasApplicationFailures()) {
      await this.setOffline(this.applicationFailedMessage());
    }
  }

  getAppliedReadingAt(key: string): number | null {
    return this.readingAges.appliedReceiptAt(key);
  }

  private usableSoc(): boolean {
    const value = this.getCapabilityValue('measure_battery');
    const age = this.readingAges.snapshot(Date.now(), this.unavailableAfterMs()).measure_battery as any;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
      && age?.stale === false && age.applicationStatus === 'applied';
  }

  /** A conservative receipt age, never a claim of hardware measurement age. */
  private async refreshOfficialSystemSoc(): Promise<void> {
    if (!this.isEnergyAggregate() || this.isStopped() || this.officialSocAbort || this.usableSoc()) return;
    const app = getApp(this.homey);
    if (Date.now() < this.officialSocLastAttempt) this.officialSocLastAttempt = 0;
    if (!app.readStream5000SystemSoc || Date.now() - this.officialSocLastAttempt < 60000) return;
    const abort = new AbortController(); this.officialSocAbort = abort;
    this.officialSocLastAttempt = Date.now();
    const deadline = this.homey.setTimeout(() => abort.abort(), 15000);
    const { sn } = this.getData();
    try {
      const sample = await app.readStream5000SystemSoc(sn, abort.signal);
      if (!sample || abort.signal.aborted || this.isStopped() || this.getData().sn !== sn
        || sample.basis !== 'cloud_latest_report' || sample.hardwareReportedAt !== null
        || !Number.isInteger(sample.percent) || sample.percent < 0 || sample.percent > 100
        || !Number.isFinite(sample.requestStartedAt) || sample.requestStartedAt < this.officialSocLastAttempt
        || !Number.isFinite(sample.receivedAt) || sample.receivedAt < sample.requestStartedAt
        || sample.receivedAt > Date.now() || Date.now() - sample.requestStartedAt > 15000) return;
      const apply = async () => {
        if (abort.signal.aborted || this.isStopped() || this.getData().sn !== sn || this.usableSoc()) return;
        const appliedAt = this.readingAges.appliedReceiptAt('measure_battery');
        if (appliedAt !== null && appliedAt <= Date.now() && appliedAt >= sample.requestStartedAt) return;
        await this.applyLiveReading('measure_battery', sample.percent, sample.requestStartedAt, sample);
      };
      this.applyChain = this.applyChain.then(apply, apply);
      await this.applyChain;
    } catch { /* Optional read failure cannot stop MQTT or expose API errors/identifiers. */ } finally {
      this.homey.clearTimeout(deadline);
      if (this.officialSocAbort === abort) this.officialSocAbort = undefined;
    }
  }

  // Receipt-scoped observations on this aggregate only. Never present cloud SOC as independent app evidence.
  getComparisonReadings(): import('./stream5000Monitoring').Report {
    const values: import('./stream5000Monitoring').Report = {};
    if (!this.isEnergyAggregate() || this.isStopped() || this.subscriptionState !== 'active' || !this.getAvailable()) return values;
    const now = Date.now();
    for (const [key, capability] of [
      ['systemSoc', 'measure_battery'], ['systemBatteryW', 'measure_power'],
      ['systemGridW', 'measure_power.grid'], ['systemLoadW', 'measure_power.load'],
    ] as const) {
      if (key === 'systemSoc' && this.officialSocEvidence) continue;
      const reading = this.input(capability, now);
      if (reading) values[key] = { value: reading.value, receivedAt: reading.at };
    }
    return values;
  }

  getOfficialSocDiagnostics(): Record<string, unknown> | null {
    if (!this.isEnergyAggregate() || !this.officialSocEvidence) return null;
    const { requestStartedAt, receivedAt } = this.officialSocEvidence;
    const now = Date.now();
    return {
      source: 'developer_api',
      basis: 'cloud_latest_report',
      hardwareReportedAt: null,
      receiptAgeSec: now >= requestStartedAt ? Math.floor((now - requestStartedAt) / 1000) : null,
      requestDurationMs: receivedAt - requestStartedAt,
      stale: !this.usableSoc() || now < requestStartedAt || now - requestStartedAt > this.unavailableAfterMs(),
    };
  }

  getReadingDiagnostics(): Record<string, unknown> {
    const readings = this.readingAges.snapshot(Date.now(), this.unavailableAfterMs());
    for (const capability of this.configurationWriteFailures) {
      readings[capability] = {
        ageSec: null, receivedAgeSec: null, stale: true, applicationStatus: 'write_failed',
      };
    }
    if (this.officialSocEvidence && readings.measure_battery) {
      readings.measure_battery = {
        ...(readings.measure_battery as Record<string, unknown>),
        source: 'developer_api',
        basis: 'cloud_latest_report',
        hardwareReportedAt: null,
        hardwareFreshnessVerified: false,
      };
    }
    return readings;
  }

  /** Display-only status. No last-known number is restored to a live capability. */
  getBatteryReadingStatusDiagnostics(): Record<string, unknown> | null {
    if (this.isEnergyAggregate()) return null;
    const readings = this.readingAges.snapshot(Date.now(), this.unavailableAfterMs()) as any;
    const power = readings.stream_unit_power_battery_flow;
    return this.batteryPresentation.snapshot({
      now: Date.now(),
      connectionLimitMs: this.unavailableAfterMs(),
      telemetryAt: this.lastTelemetryAt,
      active: this.subscriptionState === 'active',
      live: power?.stale === false && power?.applicationStatus === 'applied'
        && typeof this.getCapabilityValue('stream_unit_power_battery_flow') === 'number',
      seen: Boolean(power),
      writeFailed: this.readingAges.hasWriteFailures(),
      linked: this.linkedPowerWarning,
    });
  }

  private async updateBatteryPresentation(): Promise<void> {
    if (this.isStopped() || this.isEnergyAggregate() || !this.hasCapability(STREAM_5000_PRESENTATION_CAPABILITY)) return;
    const status = this.getBatteryReadingStatusDiagnostics()?.status;
    if (typeof status !== 'string' || this.getCapabilityValue(STREAM_5000_PRESENTATION_CAPABILITY) === status) return;
    // Optional presentation failure must not take telemetry, accounting or existing Flows offline.
    await this.setCapabilityValue(STREAM_5000_PRESENTATION_CAPABILITY, status)
      .catch(async (e) => {
        this.error('apply battery reading status', e);
        if (!this.isStopped()) await this.setCapabilityValue(STREAM_5000_PRESENTATION_CAPABILITY, null).catch(() => {});
      });
  }

  /** Status/counts only. Numeric candidates have no support-report/export route. */
  getTimeObserverDiagnostics(): Record<string, unknown> | undefined {
    return this.timeObserver?.status();
  }

  getSystemReporterDiagnostics(): Record<string, unknown> {
    return this.reporterObservations.snapshot(Date.now());
  }

  getSystemFlowDiagnostics(): Record<string, unknown> {
    return this.reporterObservations.flowSnapshot(Date.now());
  }

  getOwnUnitDiagnostics(): Record<string, unknown> {
    return this.ownUnitObservations.snapshot(Date.now());
  }

  getPhysicalPowerDiagnostics(): Record<string, unknown> | null {
    if (this.isEnergyAggregate()) return null;
    const power = this.getCapabilityValue('stream_unit_power_battery_flow');
    const reading = this.readingAges.snapshot(Date.now(), this.unavailableAfterMs())
      .stream_unit_power_battery_flow as { stale?: boolean; applicationStatus?: string } | undefined;
    // An applied reading (including zero) is not independent physical scope/sign validation.
    const available = !this.isStopped() && typeof power === 'number' && Number.isFinite(power)
      && reading?.stale === false && reading.applicationStatus === 'applied';
    let status = available ? 'unit_reading_available' : 'waiting_for_unit_evidence';
    if (this.linkedPowerWarning) status = 'linked_power_unverified';
    return {
      status,
      physicalScopeVerified: false,
      linkedSystemPowerCopiedToUnit: false,
      energyContribution: false,
    };
  }

  getConnectionDiagnostics(): Record<string, unknown> {
    const now = Date.now();
    const age = (at: number) => (at > 0 && at <= now ? Math.floor((now - at) / 1000) : null);
    return {
      subscriptionState: this.subscriptionState, // Registered subscription, not proof the remote socket is alive.
      frameAgeSec: age(this.lastFrameAt),
      telemetryAgeSec: age(this.lastTelemetryAt),
      subscriptionAttempts: this.subscriptionAttempts,
      reconnectCount: this.resubscribeCount,
    };
  }

  /** A member can anchor a Home Battery. Never take that member's limits as the system's. */
  private mainSettings(main: string, epoch: number, now: number, receipt = false) {
    if (main === this.getData().sn) return this.currentSettings(main, epoch, now, receipt);
    const matches: Stream5000UnitDevice[] = [];
    for (const id of STREAM_5000_UNIT_DRIVER_IDS) {
      try {
        const units = this.homey.drivers.getDriver(id).getDevices() as Stream5000UnitDevice[];
        matches.push(...units.filter((unit) => unit.getData().sn === main));
      } catch { /* The developer fields are still usable without an optional Unit Monitor. */ }
    }
    return matches.length === 1 ? matches[0].currentSettings(main, epoch, now, receipt) : undefined;
  }

  private currentSettings(main: string, epoch: number, now: number, receipt = false) {
    if (this.subscribedSn !== main
      || this.subscriptionState !== 'active' || !this.getAvailable()) return undefined;
    return this.configurationTracker?.snapshot(now, epoch, receipt);
  }

  /** Private join keys. Only settingsOverview may project this cached evidence.
   * Never invoke verifiedSystemSettings here, since that would fetch a quota. */
  settingsEvidence(now: number) {
    if (this.isStopped() || !this.getAvailable() || this.subscriptionState !== 'active'
      || !this.subscribedSn || this.subscribedSn !== this.getData().sn) return undefined;
    const anchor = this.subscribedSn;
    const app = getApp(this.homey);
    const epoch = app?.stream5000OverviewEpoch?.();
    if (!Number.isSafeInteger(epoch)) return undefined;
    if (!this.isEnergyAggregate()) {
      const cloud = freshMain(app?.latestStream5000Report?.(anchor), now);
      const solar = selectedSolar(this.homey, anchor, now);
      if (cloud && solar && solar.main !== cloud) return undefined;
      const main = cloud ?? solar?.main;
      return main ? { main, anchor } : undefined;
    }
    const main = this.energyReporter(now);
    if (!main || epoch === undefined) return undefined;
    return {
      main,
      anchor,
      configuration: this.mainSettings(main, epoch, now),
      firmware: this.localSession?.cachedFirmware(main, now),
      packs: this.localSession?.cachedPacks?.(main, now),
      packCheck: this.localSession?.checkedHealth?.(main, now),
    };
  }

  private async verifiedSystemSettings() {
    const app = getApp(this.homey);
    const epoch = app?.stream5000OverviewEpoch?.();
    const anchor = this.getData().sn;
    const generation = this.deliveryGeneration;
    const active = () => this.isEnergyAggregate() && this.getAvailable() && this.subscriptionState === 'active'
      && this.subscribedSn === anchor && generation === this.deliveryGeneration && anchor === this.getData().sn
      && getApp(this.homey) === app && epoch !== undefined && app.stream5000OverviewEpoch?.() === epoch;
    try {
      const reader = app?.readStream5000Overview?.bind(app);
      if (!active() || epoch === undefined || !reader) throw Error('inactive');
      const receipt = await this.overview.read(anchor, epoch, async (signal) => {
        const request = new AbortController();
        const cancel = () => request.abort();
        const timer = this.homey.setTimeout(cancel, 5000);
        signal.addEventListener('abort', cancel, { once: true });
        try {
          const sample = await reader(anchor, request.signal);
          if (request.signal.aborted) throw Error('expired');
          return sample;
        } finally {
          signal.removeEventListener('abort', cancel);
          this.homey.clearTimeout(timer);
        }
      });
      const now = Date.now();
      const { main } = receipt.sample;
      const reported = freshMain(app.latestStream5000Report?.(anchor), now);
      const solar = selectedSolar(this.homey, anchor, now);
      if (!active() || (reported && reported !== main) || (solar && solar.main !== main)) {
        this.overview.clear();
        throw Error('scope');
      }
      return systemOverview(receipt, this.mainSettings(main, epoch, now), now);
    } catch {
      throw new Error(this.homey.__('system_overview.unavailable'));
    }
  }

  async getSystemOverview() {
    const view = await this.verifiedSystemSettings();
    const local = this.getLocalMonitoring();
    let status = 'off';
    if (local) status = ['local', 'mixed'].includes(local.source) ? 'receiving' : 'waiting';
    return { ...view, local: status };
  }

  async systemFeedInLimitEnabled(): Promise<boolean> {
    const { feed } = (await this.verifiedSystemSettings()).rows;
    if (typeof feed.value !== 'boolean') throw new Error(this.homey.__('system_overview.unavailable'));
    return feed.value;
  }

  async systemReserveAtLeast(percent: number): Promise<boolean> {
    if (!Number.isInteger(percent) || percent < 0 || percent > 100) throw new Error(this.homey.__('system_overview.percent'));
    const { reserve, level } = (await this.verifiedSystemSettings()).rows;
    if (reserve.value !== true || typeof level.value !== 'number' || reserve.source === 'app' || level.source === 'app') {
      throw new Error(this.homey.__('system_overview.no_reserve'));
    }
    return level.value >= percent;
  }

  /** Missing/stale configuration throws: returning false would pass an inverted Flow. */
  async configurationModeIs(mode: string): Promise<boolean> {
    if (!['self_powered', 'intelligent_plus', 'custom'].includes(mode)) throw new Error('Invalid STREAM mode');
    if (this.subscriptionState !== 'active') throw new Error('Fresh STREAM operating mode is unavailable');
    const observed = stream5000ConfigurationValues(this.configurationTracker?.snapshot()).stream_5000_mode;
    if (observed === null) throw new Error('Fresh STREAM operating mode is unavailable');
    return observed === mode;
  }

  /** Guard standard Homey SOC/state/power recipes without granting any control authority. */
  monitoringReadingCurrent(field: string, role: string): boolean {
    const actualRole = this.isEnergyAggregate() ? 'system' : 'unit';
    const capability = {
      soc: 'measure_battery',
      state: 'battery_charging_state',
      power: actualRole === 'system' ? 'measure_power' : 'stream_unit_power_battery_flow',
    }[field];
    const now = Date.now();
    const at = capability ? this.readingAges.appliedReceiptAt(capability) : null;
    const reading = capability ? this.readingAges.snapshot(now, this.unavailableAfterMs())[capability] as any : null;
    const value = capability ? this.getCapabilityValue(capability) : null;
    const sourceCapability = capability === 'stream_unit_power_battery_flow' ? 'measure_power' : capability ?? '';
    const pending = capability && (this.applyingReadings.has(capability) || [...this.pendingReadings.values()]
      .some((batch) => Object.prototype.hasOwnProperty.call(batch.readings, capability)
        || Object.prototype.hasOwnProperty.call(batch.readings, sourceCapability)));
    const validValue = field === 'state' ? ['charging', 'discharging', 'idle'].includes(value)
      : typeof value === 'number' && Number.isFinite(value) && (field !== 'soc' || (value >= 0 && value <= 100));
    if (!capability || !['unit', 'system'].includes(role) || role !== actualRole
      || this.subscriptionState !== 'active' || !Number.isFinite(now) || at === null || at > now
      || this.readingGenerations.get(capability) !== this.deliveryGeneration
      || pending
      || this.readingAges.receivedReceiptAt(capability) !== at
      || reading?.stale !== false || reading.applicationStatus !== 'applied'
      || value !== this.lastValues[capability] || !validValue
      || (field === 'soc' && this.officialSocEvidence !== null)
      || (actualRole === 'unit' && ['state', 'power'].includes(field) && this.linkedPowerWarning)) {
      throw new Error(this.homey.__('device.stream_5000_reading_unavailable'));
    }
    return true;
  }

  async configurationReserveEnabled(): Promise<boolean> {
    if (this.subscriptionState !== 'active') throw new Error('Fresh STREAM backup reserve state is unavailable');
    const snapshot = this.configurationTracker?.snapshot() as any;
    const entry = snapshot?.values?.backupReserveEnabled;
    if (entry?.stale !== false || typeof entry.value !== 'boolean') throw new Error('Fresh STREAM backup reserve state is unavailable');
    return entry.value;
  }

  // Null protects unsupported history. Undefined is an unobserved direction.
  private storedEnergyWh(key: string): number | null | undefined {
    const value = this.getStoreValue(key);
    if (value !== null && typeof value === 'object') return null;
    const capability = key === 'chargedWh' ? 'meter_power.charged' : 'meter_power.discharged';
    const projected = this.getCapabilityValue(capability);
    const savedWh = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
    const projectedWh = typeof projected === 'number' && Number.isFinite(projected)
      && projected >= 0 && Number.isFinite(projected * 1000) ? projected * 1000 : undefined;
    if (savedWh === undefined && projectedWh === undefined) {
      return value == null && projected == null ? undefined : null;
    }
    if (savedWh !== undefined && projected === Math.round(savedWh) / 1000) return savedWh;
    return Math.max(savedWh ?? 0, projectedWh ?? 0);
  }

  /** Add the meters defensively so devices paired with an older manifest migrate in place. */
  private async initialiseEnergyCapabilities(): Promise<void> {
    for (const capability of ENERGY_CAPABILITIES) {
      if (!this.hasCapability(capability)) {
        await this.addCapability(capability).catch((e) => this.error(`add ${capability}`, e));
      }
    }
    await this.projectEnergyCapabilities();
  }

  /** Keep all standard Energy capabilities off optional physical-unit monitors. */
  private async initialisePhysicalUnitCapabilities(): Promise<void> {
    if (!this.hasCapability('stream_unit_power_battery_flow')) {
      await this.addCapability('stream_unit_power_battery_flow')
        .catch((e) => this.error('add stream_unit_power_battery_flow', e));
    }
    for (const capability of ['measure_power', ...ENERGY_CAPABILITIES]) {
      if (this.hasCapability(capability)) {
        // eslint-disable-next-line no-await-in-loop
        await this.removeCapability(capability).catch((e) => this.error(`remove ${capability}`, e));
      }
    }
  }

  private retainEnergyFloor(key: 'chargedWh' | 'dischargedWh', projected: unknown): boolean {
    if (projected === 0 && !this.energyKnown[key]) {
      this.energyKnown[key] = true;
      this.energyCheckpoint?.mark();
    }
    const higher = higherCounterWh(projected, this[key]);
    if (higher === undefined) return false;
    this.energyKnown[key] = true;
    this[key] = higher;
    if (this.lastEnergySampleAt > 0) this.ignoredEnergyGaps += 1;
    this.lastEnergySampleAt = 0;
    this.energyCheckpoint?.mark();
    return true;
  }

  private async updateEnergy(batteryPowerW: number, sampleAt: number): Promise<void> {
    if (this.energyReadOnly) {
      this.lastEnergySampleAt = 0;
      this.skippedEnergySamples += 1;
      return;
    }
    // Check before integrating. A normal interval can exceed a small correction
    // and make the higher Homey floor undetectable at projection time.
    this.retainEnergyFloor('chargedWh', this.getCapabilityValue('meter_power.charged'));
    this.retainEnergyFloor('dischargedWh', this.getCapabilityValue('meter_power.discharged'));
    // An accepted anchor can establish zero without an integration delta.
    if (!this.energyKnown.chargedWh || !this.energyKnown.dischargedWh) this.energyCheckpoint?.mark();
    this.energyKnown.chargedWh = true;
    this.energyKnown.dischargedWh = true;
    this.energySamples += 1;
    if (this.lastEnergySampleAt > 0
      && sampleAt - this.lastEnergySampleAt > Math.min(MAX_GAP_MS, stream5000ReadingLimitMs('measure_power', this.unavailableAfterMs()))) {
      this.ignoredEnergyGaps += 1;
      this.lastEnergySampleAt = 0; // Re-anchor, never backfill power that was already considered stale.
    }
    const next = integrateTimedSignedPower({
      posWh: this.chargedWh,
      negWh: this.dischargedWh,
      lastSampleAt: this.lastEnergySampleAt,
    }, batteryPowerW, sampleAt);
    if (this.lastEnergySampleAt > 0 && next.lastSampleAt > this.lastEnergySampleAt) {
      this.coveredEnergyMs += next.lastSampleAt - this.lastEnergySampleAt;
    }
    this.lastEnergySampleAt = next.lastSampleAt;
    if (next.posWh !== this.chargedWh || next.negWh !== this.dischargedWh) {
      this.chargedWh = next.posWh;
      this.dischargedWh = next.negWh;
      this.energyCheckpoint?.mark();
    }
    // Retry an earlier failed SDK projection even at zero power. Never add
    // energy merely to make a failed capability write eligible for retry.
    await this.projectEnergyCapabilities();
  }

  private async projectEnergyCapabilities(recovery = false): Promise<void> {
    if (this.energyReadOnly) return;
    for (const [capability, key] of [
      ['meter_power.charged', 'chargedWh'],
      ['meter_power.discharged', 'dischargedWh'],
    ] as const) {
      if (this.isStopped()) return;
      if (!this.hasCapability(capability)) continue;
      const wh = this[key];
      const kWh = wh / 1000;
      const projected = this.getCapabilityValue(capability);
      if (this.retainEnergyFloor(key, projected)) continue;
      if (!this.energyKnown[key] || matchesEnergyTile(projected, wh)) continue;
      if (recovery && !needsCounterRecovery(projected, wh, this.energyKnown[key])) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.setCapabilityValue(capability, kWh);
      } catch (error) {
        // A later retry can restore the tile, but cannot certify this interval.
        // Never discard the integral or count the accepted power as skipped.
        this.energyProjectionFailures += 1;
        this.error(capability, error);
      }
    }
  }

  private async persistEnergy(): Promise<void> {
    if (this.energyReadOnly) return;
    const { chargedWh } = this;
    const { dischargedWh } = this;
    const { chargedWh: saveCharged, dischargedWh: saveDischarged } = this.energyKnown;
    if (saveCharged) await this.setStoreValue('chargedWh', chargedWh);
    if (saveDischarged) await this.setStoreValue('dischargedWh', dischargedWh);
  }

  /** Private session evidence; supportSnapshot projects it without identifiers. */
  getTopologyEvidence(): StreamTopologyEvidence | null {
    return this.topologyTracker?.evidence() ?? null;
  }

  getConfigurationDiagnostics(): Record<string, unknown> | null {
    return this.configurationTracker?.snapshot() ?? null;
  }

  getEnergyDiagnostics(): EnergyAccountingDiagnostic | null {
    if (!this.isEnergyAggregate()) return null;
    return {
      source: this.lastEnergySampleAt > 0 ? 'integrated_power' : 'waiting',
      samples: this.energySamples,
      skippedSamples: this.skippedEnergySamples,
      ignoredGaps: this.ignoredEnergyGaps,
      counterResets: 0,
      chargedCounterSeen: false,
      dischargedCounterSeen: false,
      lastSampleAgeSec: this.lastEnergySampleAt > 0 ? Math.max(0, Math.round((Date.now() - this.lastEnergySampleAt) / 1000)) : null,
      chargedKWh: this.energyReadOnly || !this.energyKnown.chargedWh ? null : this.chargedWh / 1000,
      dischargedKWh: this.energyReadOnly || !this.energyKnown.dischargedWh ? null : this.dischargedWh / 1000,
      checkpoint: this.energyCheckpoint?.diagnostics(),
    };
  }

  private recordCommands(diagnostic: Stream5000FrameDiagnostic, parsed: boolean): void {
    const commands = diagnostic.commands.length > 0 ? diagnostic.commands : ['none'];
    for (const command of commands) {
      this.commandKeys.add(command);
      const current = this.commandStats.get(command) || { frames: 0, parsed: 0, unparsed: 0 };
      current.frames += 1;
      if (parsed) current.parsed += 1;
      else current.unparsed += 1;
      this.commandStats.set(command, current);
    }
  }

  private captureUnparsedFrame(diagnostic: Stream5000FrameDiagnostic, topic: string): void {
    const shape = this.telemetryAdapter.frameShape(diagnostic);
    if (!this.sampleGate.shouldCapture(diagnostic)) return;
    this.log(
      `[diag] ${this.telemetryAdapter.diagnosticLabel} unparsed frame shape=${shape} topic=${this.telemetryAdapter.topicKind(topic)} bytes=${diagnostic.bytes} `
          + `sha256=${diagnostic.sha256} commands=${diagnostic.commands.join(',') || 'none'} `
          + 'raw_omitted=true',
    );
  }

  private captureRequestedSnapshot(diagnostic: Stream5000FrameDiagnostic, topic: string): void {
    const command = this.telemetryAdapter.requestedSnapshotCommand;
    if (!this.diagnosticCaptureNext || !command || !diagnostic.commands.includes(command)) return;
    this.diagnosticCaptureNext = false;
    this.log(
      `[diag] ${this.telemetryAdapter.diagnosticLabel} requested snapshot topic=${this.telemetryAdapter.topicKind(topic)} `
      + `values=${this.telemetryAdapter.formatSnapshot(this.lastValues)} configuration=${JSON.stringify(this.getConfigurationDiagnostics())}`,
    );
    this.setSettings({ diagnostic_capture_next: false }).catch(() => {});
  }

  private maybeLogDiagnosticSummary(topic: string): void {
    if (this.framesReceived !== 1 && this.framesReceived % DIAGNOSTIC_SUMMARY_EVERY_FRAMES !== 0) return;
    const now = Date.now();
    const frameAgeSec = this.lastFrameAt > 0 ? Math.round((now - this.lastFrameAt) / 1000) : -1;
    const telemetryAgeSec = this.lastTelemetryAt > 0 ? Math.round((now - this.lastTelemetryAt) / 1000) : -1;
    const commandStats = [...this.commandStats.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([command, count]) => `${command}:${count.frames}/${count.parsed}/${count.unparsed}`)
      .join(',') || 'none';
    this.log(
      `[diag] ${this.telemetryAdapter.diagnosticLabel} telemetry frames=${this.framesReceived} parsed=${this.parsedFrames} `
      + `unparsed=${this.unparsedFrames} bytes=${this.bytesReceived} topic=${this.telemetryAdapter.topicKind(topic)} `
      + `subscription=${this.subscriptionState} frame_age_s=${frameAgeSec} telemetry_age_s=${telemetryAgeSec} `
      + `command_frames=${commandStats} values=${this.telemetryAdapter.formatSnapshot(this.lastValues)}`,
    );
  }

  private queueReadingExpiry(): Promise<void> {
    const expire = async () => {
      if (this.isStopped()) return;
      const generation = this.deliveryGeneration;
      for (const capability of this.readingAges.expired(Date.now(), this.unavailableAfterMs())) {
        if (this.isStopped() || generation !== this.deliveryGeneration) return;
        if (this.hasCapability(capability) && this.getCapabilityValue(capability) !== null) {
          // eslint-disable-next-line no-await-in-loop
          try {
            await this.setCapabilityValue(capability, null);
            this.lastValues[capability] = null;
          } catch (e) {
            this.readingAges.failed(capability);
            this.error(capability, e);
          }
        }
      }
      await this.updateBatteryPresentation();
      if (this.isEnergyAggregate() && !this.isStopped() && generation === this.deliveryGeneration) {
        await this.projectEnergyCapabilities(true);
      }
    };
    return this.queueWork('expiry', expire);
  }

  private async checkAvailability(): Promise<void> {
    this.timeObserver?.tick();
    await this.queueConfiguration();
    await this.queueReadingExpiry();
    if (this.isStopped()) return;
    if (this.hasApplicationFailures()) await this.setOffline(this.applicationFailedMessage());
    const limitMs = this.unavailableAfterMs();
    const reference = this.lastTelemetryAt || this.startedAt;
    const age = Date.now() - reference;
    if (this.lastTelemetryAt === 0 && Date.now() - this.startedAt < STARTUP_GRACE_MS) return;
    if (age <= limitMs) return;
    await this.setOffline(streamPairingHint(this.homey, 'waiting'));
    // A subscribed-but-silent device usually means the WSS session died or the
    // stored account changed. Rebuild the subscription (which rebuilds the
    // session with fresh credentials) rather than staying silently stale.
    if (Date.now() - this.lastResubscribeAt < RESUBSCRIBE_INTERVAL_MS) return;
    this.lastResubscribeAt = Date.now();
    await this.resubscribe();
  }

  private async resubscribe(): Promise<void> {
    if (this.isStopped()) return;
    this.subscriptionState = 'starting';
    this.timeObserver?.close(); // Never resume a capture across a connection/session boundary.
    this.resubscribeCount += 1;
    if (this.subscribedSn && this.frameHandler) {
      this.realtimeApp?.unsubscribeAppRealtime(this.subscribedSn, this.frameHandler);
      this.subscribedSn = undefined;
    }
    this.deliveryEpoch = undefined;
    await this.resetDeliverySession();
    if (this.isStopped()) return;
    await this.queueConfiguration();
    if (this.isStopped()) return;
    await this.subscribe();
  }

  private resetDeliverySession(): Promise<void> {
    // The local widget can keep its own receipt across a cloud reconnect.
    // A cross-source comparison needs a new local reading after that boundary.
    this.comparisonResetAt = Date.now();
    this.widgetStudy = new WidgetStudy();
    this.pairStudy = new PairStudy();
    this.directionAlert.observe(undefined);
    this.alerts = new SystemAlerts();
    this.dispatch.reset();
    this.linkedGrid = null;
    this.relayTrace = newRelayTrace();
    this.overview.clear();
    this.scheduleActivity.reset();
    resetChannels(this);
    this.deliveryGeneration += 1;
    this.pendingWork.clear();
    this.pendingReadings.clear();
    this.lastTelemetryAt = 0;
    this.officialSocAbort?.abort();
    this.officialSocEvidence = null;
    this.timeObserver?.close();
    this.configurationTracker = new Stream5000ConfigurationTracker(this.getData().sn);
    this.topologyTracker = this.telemetryAdapter.createTopologyTracker(this.getData().sn);
    // Scope-disqualification latches are not receipts; reconnect cannot prove a singleton.
    this.reporterObservations = new StreamReporterObservations();
    this.ownUnitObservations = new StreamOwnUnitObservations();
    this.batteryPresentation.reset();
    for (const capability of STREAM_5000_LIVE_CAPABILITIES) this.readingAges.forget(capability);
    const reset = async () => {
      if (this.isStopped()) return;
      // Queue behind any SDK write already running, but before the new epoch's
      // telemetry. Lifetime totals survive; no interval crosses the boundary.
      this.lastEnergySampleAt = 0;
      for (const capability of STREAM_5000_LIVE_CAPABILITIES) {
        this.readingAges.forget(capability);
        if (!this.hasCapability(capability)) continue;
        // eslint-disable-next-line no-await-in-loop
        await this.setCapabilityValue(capability, null).catch((e) => {
          this.readingAges.failed(capability);
          this.error(capability, e);
        });
      }
      await this.updateBatteryPresentation();
    };
    return this.queueWork('reset', reset);
  }

  async onSettings({ newSettings, changedKeys }: { newSettings: any; changedKeys: string[] }): Promise<void> {
    this.simulation.clear();
    this.preview.clear();
    if (changedKeys.includes(settingKey)) {
      if (!this.localSession || changedKeys.includes('reserve_request_enabled')) {
        throw Error(this.homey.__('local_monitor.separate'));
      }
      if (newSettings[settingKey] === true) {
        try {
          await this.localSession.enable();
        } catch {
          throw Error(this.homey.__('local_monitor.verify'));
        }
      } else this.localSession.stop();
      this.directionAlert = new DirectionAlert();
      this.alerts.local(null, Date.now(), this.notify);
    }
    if (changedKeys.includes('reserve_request_enabled')) {
      const app = getApp(this.homey);
      app?.cancelStream5000ReserveRequests?.();
      const enabled = newSettings.reserve_request_enabled === true;
      if (this.isEnergyAggregate()) {
        if (enabled && !app?.configureStream5000ReserveMain) throw Error(this.homey.__('reserve_request.binding'));
        await app?.configureStream5000ReserveMain?.(this, enabled);
      }
      let key = this.isEnergyAggregate() ? 'device.stream_5000_system.monitoring_only' : 'device.stream_5000_unit.monitoring_only';
      if (enabled) key = 'reserve_request.notice';
      await this.setSettings({ experimental_notice: this.homey.__(key) }).catch(() => {});
    }
    if (!changedKeys.includes('diagnostic_capture_next')) return;
    this.diagnosticCaptureNext = Boolean(newSettings.diagnostic_capture_next);
    if (this.diagnosticCaptureNext && this.telemetryAdapter) {
      this.log(`[diag] ${this.telemetryAdapter.diagnosticLabel} next telemetry snapshot requested`);
    }
  }

  private unavailableAfterMs(): number {
    const minutes = Number(this.getSetting('unavailable_after')) || DEFAULT_UNAVAILABLE_AFTER_MIN;
    return Math.max(5, Math.min(240, minutes)) * 60 * 1000;
  }

  private applicationFailedMessage(): string {
    const key = 'device.stream_5000_system.application_failed';
    const translated = this.homey.__(key);
    return translated && translated !== key ? translated : APPLICATION_FAILED_MESSAGE;
  }

  private hasApplicationFailures(): boolean {
    return this.readingAges.hasWriteFailures() || this.configurationWriteFailures.size > 0;
  }

  /** Only transitions are applied, so a quiet device is not repeatedly flagged. */
  private async setOnline(): Promise<void> {
    if (this.isStopped() || this.hasApplicationFailures() || this.getAvailable()) return;
    await this.setAvailable().then(() => {
      this.lastOfflineMessage = '';
    }).catch(() => {});
  }

  private async setOffline(message: string): Promise<void> {
    if (this.isStopped() || (!this.getAvailable() && this.lastOfflineMessage === message)) return;
    // A write failure before the first successful frame is not a connection failure.
    await this.setUnavailable(message).then(() => {
      this.lastOfflineMessage = message;
    }).catch(() => {});
  }

  // eslint-disable-next-line @typescript-eslint/no-misused-promises -- SDK types deletion void; teardown must await saved energy.
  async onDeleted(): Promise<void> {
    await this.teardown();
    // Removing the final app-connected STREAM 5000-family device removes the
    // stored EcoFlow account with it. Both current and deprecated drivers are
    // checked so deleting one cannot break devices paired through the other.
    if (!this.hasOtherFamilyDevices() && hasSavedAppAuthCreds(this.homey)) {
      clearSavedAppAuthCreds(this.homey);
      this.log('Last STREAM 5000-family unit removed — stored EcoFlow account cleared');
    }
  }

  async onUninit(): Promise<void> {
    this.energyWatch.stop();
    this.gridListeners.clear();
    await this.teardown();
  }

  private async teardown(): Promise<void> {
    this.simulation.clear();
    this.preview.clear();
    this.dispatch.reset();
    this.localSession?.stop();
    this.localSession = undefined;
    this.linkedGrid = null;
    this.relayTrace = newRelayTrace();
    getApp(this.homey)?.cancelStream5000ReserveRequests?.();
    this.subscriptionState = 'stopped';
    this.overview.clear();
    this.scheduleActivity.reset();
    resetChannels(this);
    this.deliveryGeneration += 1;
    this.configurationTracker = undefined;
    this.pendingWork.clear();
    this.pendingReadings.clear();
    this.officialSocAbort?.abort();
    this.officialSocEvidence = null;
    this.batteryPresentation.reset();
    this.timeObserver?.close();
    if (this.framesReceived > 0) {
      this.log(
        `[diag] ${this.telemetryAdapter.diagnosticLabel} session summary frames=${this.framesReceived} parsed=${this.parsedFrames} `
        + `unparsed=${this.unparsedFrames} bytes=${this.bytesReceived} `
        + `commands=${[...this.commandKeys].sort().join(',') || 'none'} `
        + `values=${this.telemetryAdapter.formatSnapshot(this.lastValues)}`,
      );
    }
    if (this.subscribedSn && this.frameHandler) {
      this.realtimeApp?.unsubscribeAppRealtime(this.subscribedSn, this.frameHandler);
      this.subscribedSn = undefined;
    }
    if (this.watchdog) {
      this.homey.clearInterval(this.watchdog);
      this.watchdog = null;
    }
    if (this.readingExpiryTimer) {
      this.homey.clearInterval(this.readingExpiryTimer);
      this.readingExpiryTimer = null;
    }
    if (this.resubscribeTimer) {
      this.homey.clearInterval(this.resubscribeTimer);
      this.resubscribeTimer = null;
    }
    await this.applyChain.catch(() => {});
    await this.energyCheckpoint?.close();
  }

  private hasOtherFamilyDevices(): boolean {
    return hasOtherAppAuthDevices(this.homey, this);
  }
}

/**
 * A physical STREAM 5000-family monitor. Battery power stays available to the
 * user and Insights through a custom capability. It deliberately exposes no
 * standard Homey Energy power or cumulative meters; the STREAM Home Battery
 * aggregate is the installation's single Energy source.
 */
export class Stream5000PhysicalUnitDevice extends Stream5000UnitDevice {
  protected isEnergyAggregate(): boolean {
    return false;
  }

  protected monitoringOnlyMessageKey(): string {
    return this.getSetting('reserve_request_enabled') === true
      ? 'reserve_request.notice' : 'device.stream_5000_unit.monitoring_only';
  }

  protected capabilityValuesForRole(values: Stream5000CapabilityValues): Stream5000CapabilityValues {
    return stream5000PhysicalCapabilityValues(values);
  }
}
