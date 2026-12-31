import { checkedIntervalCoverage, DualCtIntervalCoverage } from './dualCtIntervalCoverage';
import { checkedTiming, RecoveryTiming } from './recoveryTiming';
import { meterCondition } from './streamReliability';
import { LINKED_POWER_STATUSES } from './dualCtLinkedEs21';
import { appMqttDiagnosticsSnapshot } from './appMqttDiagnostics';
import { messageEvidenceSnapshot } from './dualCtMessageEvidence';

// Classifications shared with the bounded community feedback report.
export const CT1_PACKET_REJECTIONS = ['delivery_gap', 'connection_changed', 'sequence_required', 'sequence_duplicate', 'sequence_reset',
  'clock_discontinuity', 'delivery_not_live', 'delivery_scope', 'not_ct1_property_upload',
  'invalid_grid_payload', 'invalid_header', 'out_of_order',
  'unrelated_grid_packet', 'contract_blocked', 'source_qualification_mismatch', 'transport_rejected',
  'receipt_expired', 'measurement_time_required', 'timing_basis_conflict', 'header_rejected', 'ambiguous_packet',
  'encoding_contract_conflict', 'decode_rejected', 'incomplete_grid_phases', 'wiring_outside_qualification',
  'complete_grid_total_required', 'grid_total_mismatch', 'power_rejected'];

const otherSessionRejections = ['backpressure', 'clock_reset', 'accounting_overflow', 'checkpoint_conflict',
  'checkpoint_readback_failed', 'storage_failed', 'authority_lost', 'source_selection_mismatch',
  'model_firmware_changed', 'contract_changed', 'review_unavailable', 'inactive_session', 'invalid_scope',
  'consent_required', 'inventory_unknown', 'grid_source_overlap', 'external_overlap_review_required', 'other_rejection'];
function safeRejection(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return CT1_PACKET_REJECTIONS.includes(value) || otherSessionRejections.includes(value) ? value : 'other_rejection';
}

const emptyCoverage = () => ({
  direct: 0,
  relay: 0,
  no_watts: 0,
  unavailable: 0,
  unverified: 0,
  unknown: 0,
  interruptions: 0,
  delayedRefreshes: 0,
  clockBreaks: 0,
  recoveries: 0,
  recoveredDirect: 0,
  recoveredRelay: 0,
  observedRecoveryMs: 0,
  longestRecoveryMs: 0,
  unresolvedGaps: 0,
  netOnlyStarts: 0,
  expiredStarts: 0,
  otherStarts: 0,
});

// Recovery spans include the inactive adapter and its scheduled retry.
// They can overlap a tile gap. Never sum the two as measured downtime.
function reconnectCounts() {
  return {
    started: 0, repeated: 0, direct: 0, relay: 0, interrupted: 0, elapsedMs: 0, longestMs: 0,
  };
}

function reconnectSnapshot(raw: any) {
  if (!raw || typeof raw.pending !== 'boolean') return undefined;
  const view = reconnectCounts();
  for (const key of Object.keys(view) as (keyof typeof view)[]) {
    const value = raw[key];
    if (!Number.isSafeInteger(value) || value < 0) return undefined;
    view[key] = value;
  }
  if (view.started !== view.direct + view.relay + view.interrupted + Number(raw.pending)
    || view.longestMs > view.elapsedMs || (!view.direct && !view.relay && view.elapsedMs)) return undefined;
  return { ...view, pending: raw.pending as boolean };
}

function powerCoverageSnapshot(raw: any) {
  if (!raw) return undefined;
  const view = emptyCoverage();
  for (const key of Object.keys(view) as (keyof typeof view)[]) {
    if (!Number.isSafeInteger(raw[key]) || raw[key] < 0) return undefined;
    view[key] = raw[key];
  }
  return view;
}

function publicationSnapshot(raw: any) {
  if (raw === undefined) return undefined;
  if (!raw || !['direct', 'relay', 'net_only', 'none'].includes(raw.source)
    || typeof raw.matchesTile !== 'boolean') return { source: 'none', matchesTile: false, receiptAgeMs: null };
  return {
    source: raw.source as string,
    matchesTile: raw.matchesTile && (raw.source === 'direct' || raw.source === 'relay'),
    receiptAgeMs: Number.isSafeInteger(raw.receiptAgeMs) && raw.receiptAgeMs >= 0 ? raw.receiptAgeMs as number : null,
  };
}

/** Observation only, scoped to one paired device and account. Store no frame, ID, or power value. */
export class DualCtSinglePhaseFeed {
  private packetAt: number | null = null;
  private acceptedAt: number | null = null;
  private rejectedAt: number | null = null;
  private reason: string | null = null;
  private gap?: { at: number; reason: string };

  private readonly ticks = emptyCoverage();
  readonly intervals = new DualCtIntervalCoverage();
  private readonly reconnects = reconnectCounts();
  private retryAt?: number;
  private retryClock = 0;

  private reviewClock(at: number) {
    if (!Number.isSafeInteger(at) || at < Math.max(this.retryClock, this.lastTick)) {
      this.retryClock = 0;
      if (this.retryAt !== undefined) this.reconnects.interrupted++;
      this.retryAt = undefined;
    }
  }

  reconnecting(at: number) {
    this.reviewClock(at);
    // Startup and initial acquisition are not losses of an established connection.
    if ((!this.ticks.direct && !this.ticks.relay) || !Number.isSafeInteger(at)
      || at < this.lastTick || at < this.retryClock) return;
    this.retryClock = at;
    if (this.retryAt !== undefined) this.reconnects.repeated++;
    else {
      this.retryAt = at;
      this.reconnects.started++;
    }
    this.loseContinuity();
  }

  reconnectSnapshot() {
    return { ...this.reconnects, pending: this.retryAt !== undefined };
  }

  private readonly durations = new RecoveryTiming();
  private lastTick = 0;
  private healthy?: boolean;
  private interruptionAt?: number;
  private startReason?: 'expired' | 'netOnly' | 'otherGap';
  private completed?: { ms: number; at: number; via: 'direct' | 'relay'; cause: 'expired' | 'netOnly' | 'otherGap' };

  gapDetails(now: number) {
    const last = this.completed;
    const elapsed = now - this.lastTick;
    const current = this.interruptionAt !== undefined && this.startReason && Number.isSafeInteger(now)
      && elapsed >= 0 && elapsed <= 2500 ? {
        cause: this.startReason, ms: this.lastTick - this.interruptionAt,
      } : undefined;
    return {
      current,
      last: last && Number.isSafeInteger(now) && now >= last.at ? {
        ms: last.ms, cause: last.cause, via: last.via, ageSec: Math.floor((now - last.at) / 1000),
      } : undefined,
      expired: this.ticks.expiredStarts,
      netOnly: this.ticks.netOnlyStarts,
      otherGap: this.ticks.otherStarts,
      noWatts: this.ticks.no_watts,
      unavailable: this.ticks.unavailable,
      unresolved: this.ticks.unresolvedGaps,
    };
  }

  private loseContinuity() {
    if (this.interruptionAt !== undefined) this.ticks.unresolvedGaps++;
    this.interruptionAt = undefined;
    this.healthy = undefined;
  }

  // Count completed local refreshes. Support reads and duplicate callbacks
  // cannot extend a gap or turn an observation count into a duration.
  observeTile(at: number, available: unknown, numeric: unknown, published?: { source: string; matchesTile: boolean },
    waitingReason?: string) {
    this.reviewClock(at);
    if (!Number.isSafeInteger(at) || at <= 0) {
      this.ticks.clockBreaks++;
      this.completed = undefined;
      this.loseContinuity();
      return;
    }
    if (at === this.lastTick) return;
    // The local refresh runs once a second. Never assign a suspended loop's
    // elapsed time to the meter. A known bad tick can still start a new gap.
    const delayed = this.lastTick > 0 && at - this.lastTick > 2500;
    if (delayed) this.ticks.delayedRefreshes++;
    if (at < this.lastTick) {
      this.ticks.clockBreaks++;
      this.completed = undefined;
    }
    if (at < this.lastTick || (this.interruptionAt !== undefined && delayed)) {
      this.loseContinuity();
    }
    this.lastTick = at;
    let origin;
    if (published?.matchesTile && published.source === 'direct') origin = 'direct_ct1_active';
    if (published?.matchesTile && published.source === 'relay') origin = 'phase_relay_available';
    const kind = meterCondition(available, numeric, origin);
    this.ticks[kind]++;
    if (kind === 'unknown') {
      this.loseContinuity();
      return;
    }
    const ok = kind === 'direct' || kind === 'relay';
    if (ok && this.retryAt !== undefined && at > this.retryClock) {
      const elapsed = at - this.retryAt;
      this.reconnects.elapsedMs += elapsed;
      this.reconnects.longestMs = Math.max(this.reconnects.longestMs, elapsed);
      this.reconnects[kind === 'direct' ? 'direct' : 'relay']++;
      this.retryAt = undefined;
    }
    if (this.healthy === true && !ok) {
      // The last reason can change several times within one interruption.
      // Count the first observable condition only, without retaining input text.
      this.interruptionAt = at;
      this.ticks.interruptions++;
      const netOnly = kind === 'no_watts' && published?.source === 'net_only';
      if (netOnly) this.startReason = 'netOnly';
      else this.startReason = waitingReason === 'sample_expired' ? 'expired' : 'otherGap';
      if (netOnly) this.ticks.netOnlyStarts++;
      else if (waitingReason === 'sample_expired') this.ticks.expiredStarts++;
      else this.ticks.otherStarts++;
    }
    // Initial acquisition is not recovery. Only close a gap we saw begin.
    if (ok && this.interruptionAt !== undefined) {
      const elapsed = at - this.interruptionAt;
      this.completed = {
        ms: elapsed, at, via: kind === 'direct' ? 'direct' : 'relay', cause: this.startReason ?? 'otherGap',
      };
      this.interruptionAt = undefined;
      this.ticks.recoveries++;
      this.durations.record(elapsed);
      this.ticks[kind === 'direct' ? 'recoveredDirect' : 'recoveredRelay']++;
      this.ticks.observedRecoveryMs += elapsed;
      this.ticks.longestRecoveryMs = Math.max(this.ticks.longestRecoveryMs, elapsed);
    }
    this.healthy = ok;
  }

  recoveryTiming() {
    return this.durations.snapshot();
  }

  powerCoverage() {
    return { ...this.ticks };
  }

  recordPowerGap(reason: string, at: number) {
    this.gap = { reason, at };
  }

  lastPowerGap(now = Date.now()) {
    return this.gap && now >= this.gap.at
      ? { reason: this.gap.reason, ageSec: Math.floor((now - this.gap.at) / 1000) } : undefined;
  }

  packet(now: number): void {
    this.packetAt = now;
  }

  outcome(status: string, receivedAt: number, durationMs = 0): void {
    this.intervals.record(status, receivedAt, durationMs);
    if (status === 'anchor' || status === 'gap' || status === 'eligible_interval') {
      this.acceptedAt = receivedAt;
    } else {
      this.rejectedAt = Date.now();
      this.reason = safeRejection(status);
    }
  }

  snapshot(now = Date.now()) {
    const age = (at: number | null) => (at !== null && at > 0 && now >= at ? (now - at) / 1000 : null);
    return {
      lastPacketAgeSec: age(this.packetAt),
      lastAcceptedCt1AgeSec: age(this.acceptedAt),
      lastRejectionAgeSec: age(this.rejectedAt),
      lastRejectionReason: this.reason,
    };
  }
}

function singlePhaseFeedSnapshot(feed: any) {
  const age = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  return {
    lastPacketAgeSec: age(feed?.lastPacketAgeSec),
    lastAcceptedCt1AgeSec: age(feed?.lastAcceptedCt1AgeSec),
    lastRejectionAgeSec: age(feed?.lastRejectionAgeSec),
    lastRejectionReason: safeRejection(feed?.lastRejectionReason),
  };
}

/** Fixed classifications only; no source IDs, values, raw errors or authority to change Energy. */
const drivers = ['smartmeter', 'smartmeter_dual_ct_energy', 'smartmeter_dual_ct_preview', 'stream', 'stream_unit',
  'stream_5000_unit', 'stream_5000_system', 'stream_ac5000', 'stream_micro', 'stream_socket', 'stream_solar'];
export const safeOwnedDriver = (value: unknown): string | null => (typeof value === 'string' && drivers.includes(value) ? value : null);
export function dualCtContextFailureSnapshot(input: any) {
  try {
    if (!input || !['selection', 'inventory'].includes(input.stage)) return null;
    const reasons = ['owned_inventory_read_failed', 'inventory_incomplete', 'account_required', 'owned_source_required',
      'firmware_readback_unavailable', 'source_changed', 'source_closed', 'inventory_read_cancelled', 'read_failed', 'energy_role_review_required'];
    const stages = ['manifest', 'driver', 'devices', 'identity', 'energy', 'capabilities', 'settings', 'classification'];
    return {
      stage: input.stage as string,
      reason: reasons.includes(input.reason) ? input.reason as string : 'read_failed',
      inventoryStage: stages.includes(input.inventoryStage) ? input.inventoryStage as string : null,
      driver: safeOwnedDriver(input.driver),
    };
  } catch {
    return null;
  }
}
function linkedRelaySnapshot(input: any) {
  if (!input || typeof input !== 'object') return null;
  const m = input.monitor;
  const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 65535 ? v : null);
  return {
    transport: appMqttDiagnosticsSnapshot(input.transport),
    monitor: m ? {
      eligiblePropertyCallbacks: count(m.eligiblePropertyCallbacks),
      gridFrames: count(m.gridFrames),
      rejectedMeterFrames: count(m.rejectedMeterFrames),
      labelledFrames: count(m.labelledFrames),
      cache: ['empty', 'net_only', 'same_meter', 'other_meter'].includes(m.cache) ? m.cache as string : null,
      cacheAgeSec: typeof m.cacheAgeSec === 'number' && Number.isFinite(m.cacheAgeSec) && m.cacheAgeSec >= 0 ? m.cacheAgeSec : null,
    } : null,
  };
}

export function dualCtEnergyRecoverySnapshot(input: any) {
  try {
    if (!input || !['single_phase', 'three_phase_community'].includes(input.mode)) return null;
    const publication = publicationSnapshot(input.publication);
    const powerCoverage = powerCoverageSnapshot(input.powerCoverage);
    const intervalCoverage = checkedIntervalCoverage(input.intervalCoverage);
    const reconnect = input.mode === 'single_phase' ? reconnectSnapshot(input.reconnect) : undefined;
    const duration = input.mode === 'single_phase' ? checkedTiming(input.recoveryTiming) : undefined;
    const origin = input.active === true ? input.linkedPowerStatus : null;
    const condition = meterCondition(input.availability, input.numericPower, origin);
    // Older snapshots did not carry a publication. New reports must agree on
    // the committed source, its actual tile value and current source evidence.
    const mismatch = publication && (condition === 'direct' || condition === 'relay')
      && (!publication.matchesTile || publication.source !== condition);
    const stages = ['idle', 'source', 'contract', 'binding', 'admission', 'subscription', 'ready'];
    const admission = ['not_started', 'inventory_unknown', 'grid_source_overlap', 'external_overlap_review_required', 'consent_required',
      'source_qualification_mismatch', 'contract_blocked', 'checkpoint_invalid', 'checkpoint_rollback', 'projection_failed', 'waiting_for_fresh_power'];
    return {
      mode: input.mode as string,
      ...(input.mode === 'single_phase' ? {
        ...(input.linkedRelay ? { linkedRelay: linkedRelaySnapshot(input.linkedRelay) } : {}),
        ...(publication ? { publication } : {}),
        ...(powerCoverage ? { powerCoverage } : {}),
        ...(intervalCoverage ? { intervalCoverage } : {}),
        ...(reconnect ? { reconnect } : {}),
        ...(powerCoverage && duration && duration.total === powerCoverage.recoveries
          && (duration.maximum ?? 0) === powerCoverage.longestRecoveryMs ? { recoveryTiming: duration } : {}),
        ...(typeof input.availability === 'boolean' && typeof input.numericPower === 'boolean' ? {
          availability: input.availability,
          numericPower: input.numericPower,
          condition: mismatch ? 'unverified' : condition,
        } : {}),
        feed: singlePhaseFeedSnapshot(input.feed),
        ...(Number.isSafeInteger(input.lastPowerGap?.ageSec) && input.lastPowerGap.ageSec >= 0
          && (LINKED_POWER_STATUSES.includes(input.lastPowerGap.reason) || input.lastPowerGap.reason === 'net_only')
          ? { lastPowerGap: { reason: input.lastPowerGap.reason as string, ageSec: input.lastPowerGap.ageSec as number } } : {}),
        linkedPowerStatus: LINKED_POWER_STATUSES.includes(input.linkedPowerStatus) ? input.linkedPowerStatus as string : null,
        transport: appMqttDiagnosticsSnapshot(input.transport),
        messageEvidence: messageEvidenceSnapshot(input.messageEvidence),
      } : {}),
      startupStage: stages.includes(input.startupStage) ? input.startupStage as string : 'idle',
      context: dualCtContextFailureSnapshot(input.context),
      admission: admission.includes(input.admission) ? input.admission as string : null,
      retryScheduled: input.retryScheduled === true,
      active: input.active === true,
      readOnly: true,
    };
  } catch {
    return null;
  }
}
