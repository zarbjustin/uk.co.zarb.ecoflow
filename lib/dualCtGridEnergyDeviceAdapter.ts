/** Homey write boundary: publish committed CT1 totals and preserve honest power availability. */
import { DualCtGridEnergySession } from './dualCtGridEnergySession';
import { dualCtHomeyEnergyKwh } from './dualCtEnergyCheckpoint';
import { DUAL_CT_ENERGY_RUNTIME_ENABLED } from './dualCtGridEnergySource';

import { LINKED_GRID_CAPABILITY, type LinkedGridSample } from './dualCtLinkedEs21';

interface DevicePort {
  hasCapability?: (id: string) => boolean;
  getCapabilityValue?: (id: string) => unknown;
  setCapabilityValue: (id: string, value: number | null) => Promise<unknown>;
  setCapabilityOptions: (id: string, options: { approximation: boolean }) => Promise<unknown>;
  setEnergy: (energy: { cumulative: boolean; cumulativeImportedCapability: string; cumulativeExportedCapability: string }) => Promise<unknown>;
  setAvailable: () => Promise<unknown>;
  setUnavailable: (reason: string) => Promise<unknown>;
}

let observationGeneration = 0;

export type QualifiedCt1PowerObservation = Readonly<{
  powerW: number; receivedAt: number; validUntil: number; generation: number;
}>;

export class DualCtGridEnergyDeviceAdapter {
  private generation = 0;
  private observationEpoch = 0;
  private active = false;
  private chain: Promise<void> = Promise.resolve();
  private status = 'not_started';
  private refreshPending: Promise<void> | null = null;
  private clearPending = false;
  private powerClear: Promise<void> | null = null;
  private unavailableWrite: Promise<void> | null = null;
  private nullPowerWrite: Promise<void> | null = null;
  private clearGoal: { generation: number; reason: string; unavailable: boolean; power: boolean } | null = null;
  private powerClearRevision = 0;
  private handover: { host: string | null; at: number; until: number } | null = null;
  private publishedPower: { host: string | null; relayQualified: boolean; at: number; until: number; value: number; receivedAt: number | null } | null = null;

  private readonly session: DualCtGridEnergySession;
  private readonly port: DevicePort;
  private readonly runtimeEnabled: () => boolean;
  private readonly onPowerObservation: (observation: QualifiedCt1PowerObservation | null) => void;

  private readonly readLinked?: (now: number) => LinkedGridSample | null;

  constructor(session: DualCtGridEnergySession, port: DevicePort,
    /** Code-owned injection for synthetic lifecycle verification; never a setting/request parameter. */
    runtimeEnabled: () => boolean = () => DUAL_CT_ENERGY_RUNTIME_ENABLED,
    onPowerObservation: (observation: QualifiedCt1PowerObservation | null) => void = () => {},
    readLinked?: (now: number) => LinkedGridSample | null,
    private readonly waitingReason = 'Waiting for fresh CT1 power') {
    this.session = session; this.port = port; this.runtimeEnabled = runtimeEnabled;
    this.onPowerObservation = onPowerObservation;
    this.readLinked = readLinked;
  }

  private notifyPowerObservation(observation: QualifiedCt1PowerObservation | null): void {
    try {
      this.onPowerObservation(observation);
    } catch {
      // Optional synchronous observation must not own projection or checkpoint completion.
    }
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const pending = this.chain.catch(() => {}).then(work);
    this.chain = pending;
    return pending;
  }

  private current(generation: number): boolean {
    return generation === this.generation && this.active && this.runtimeEnabled() === true;
  }

  private async guard(generation: number): Promise<boolean> {
    if (this.current(generation)) {
      const view = this.session.view();
      if (view.candidateCapabilities['meter_power.imported'] !== null) return true;
      await this.fail(view.status); return false;
    }
    if (generation === this.generation && this.active) await this.fail('runtime_blocked');
    return false;
  }

  /** Only a meter-labelled single-phase relay may supply standard watts during a direct gap. */
  private presentation() {
    const view = this.session.view();
    let linked: LinkedGridSample | null = null;
    if (view.candidateCapabilities.measure_power === null && view.candidateCapabilities['meter_power.imported'] !== null) {
      try {
        linked = this.readLinked?.(view.projectionNow) ?? null;
      } catch { /* Optional unit unavailable. */ }
    }
    const relayQualified = this.session.acceptsRelayedPowerFrom(linked?.phaseOne?.meter);
    return {
      ...view,
      host: linked?.host ?? null,
      // The driver verifies the paired meter serial. Unlabelled system watts remain a separate reading.
      relayQualified,
      standardPower: relayQualified && linked ? linked.watts : view.candidateCapabilities.measure_power,
      powerFreshUntil: linked?.until ?? view.powerFreshUntil,
      powerReceivedAt: linked?.receivedAt ?? view.powerReceivedAt,
      candidateCapabilities: { ...view.candidateCapabilities, measure_power: linked?.watts ?? view.candidateCapabilities.measure_power },
    };
  }

  /** Presentation only. Check the live binding and meter identity again on every render. */
  currentLinkedPhaseOne(meter: string) {
    if (!this.current(this.generation) || this.status !== 'linked_grid_display') return null;
    const view = this.session.view();
    if (view.candidateCapabilities.measure_power !== null || view.candidateCapabilities['meter_power.imported'] === null) return null;
    const sample = this.readLinked?.(view.projectionNow);
    return sample?.phaseOne?.meter === meter && this.session.acceptsRelayedPowerFrom(meter)
      && this.hasPublishedLinkedSample(sample, view.projectionNow)
      ? { ...sample.phaseOne, receivedAt: sample.receivedAt } : null;
  }

  private powerSourceStillCurrent(generation: number, previous: { host: string | null; relayQualified: boolean }): boolean {
    if (!this.current(generation)) return false;
    const view = this.presentation();
    return view.host === previous.host && view.relayQualified === previous.relayQualified && view.candidateCapabilities.measure_power !== null;
  }

  private async clearLinkedPower(): Promise<void> {
    if (this.port.hasCapability?.(LINKED_GRID_CAPABILITY) && this.port.getCapabilityValue?.(LINKED_GRID_CAPABILITY) !== null) {
      await this.port.setCapabilityValue(LINKED_GRID_CAPABILITY, null);
    }
  }

  /** A slow SDK write must not keep an old projected power available past its own receipt deadline. */
  private checkPublishedPower(generation: number, newRefresh = false, periodic = false): void {
    if (!this.current(generation)) return;
    const view = this.presentation();
    // Coalesce a burst during the same handover, but expire independently
    // of SDK IO at the earlier of the incoming deadline and one tick.
    if (this.handover && !periodic && view.standardPower !== null && view.host === this.handover.host
      && view.projectionNow >= this.handover.at && view.projectionNow < this.handover.until) return;
    if (this.clearPending || this.handover) {
      this.requestPowerClear(generation).catch(() => {});
      return;
    }
    const previous = this.publishedPower;
    if (!previous) return;
    const changed = view.host !== previous.host || view.relayQualified !== previous.relayQualified;
    if (changed || view.candidateCapabilities.measure_power === null
      || view.projectionNow < previous.at || view.projectionNow >= previous.until) {
      // Withdraw the outgoing watts and Flow observation immediately. Avoid
      // an offline/online pair only for a ready, qualified same-meter swap.
      // A delayed tick can also cross the outgoing deadline while a newer
      // direct receipt or same-host labelled relay already covers the boundary.
      const renewal = view.host === previous.host
        && (view.host === null ? this.session.canRenewDirectPower() : previous.relayQualified && view.relayQualified)
        && previous.receivedAt !== null && view.powerReceivedAt !== null
        && view.powerReceivedAt > previous.receivedAt;
      const swap = newRefresh && !this.refreshPending && view.projectionNow >= previous.at
        && view.powerReceivedAt !== null && view.powerReceivedAt <= previous.until
        && view.standardPower !== null && ((previous.host === null && view.relayQualified)
          || (previous.relayQualified && view.host === null) || renewal);
      if (swap && view.powerFreshUntil !== null) {
        this.handover = { host: view.host, at: view.projectionNow, until: Math.min(view.projectionNow + 1000, view.powerFreshUntil) };
      }
      this.requestPowerClear(generation, this.waitingReason, this.handover !== null).catch(() => {});
    }
  }

  private requestPowerClear(generation: number, reason = this.waitingReason, handover = false): Promise<void> {
    if (generation !== this.generation) return Promise.resolve();
    if (this.active) this.status = 'waiting_for_fresh_power';
    this.publishedPower = null;
    this.notifyPowerObservation(null);
    const escalate = this.handover && !handover;
    if (!handover) this.handover = null;
    if (!this.clearPending || this.clearGoal?.generation !== generation || this.clearGoal.reason !== reason || escalate) {
      ++this.powerClearRevision;
      this.clearGoal = {
        generation, reason, unavailable: handover, power: false,
      };
    }
    this.clearPending = true;
    this.dispatchClear('unavailable');
    this.dispatchClear('power');
    if (this.handover && this.clearGoal) {
      // Suppress the offline transition only if the SDK already reflects
      // withdrawal. A queued null write is not evidence of a cleared tile.
      let withdrawn = false;
      try {
        withdrawn = this.port.getCapabilityValue?.('measure_power') === null
          && (!this.port.hasCapability?.(LINKED_GRID_CAPABILITY)
            || this.port.getCapabilityValue?.(LINKED_GRID_CAPABILITY) === null);
      } catch { /* Unknown display state also requires withdrawal. */ }
      if (!withdrawn) {
        this.handover = null;
        this.clearGoal.unavailable = false;
        this.dispatchClear('unavailable');
      }
    }
    if (this.powerClear) return this.powerClear;
    const pending = Promise.all([this.unavailableWrite, this.nullPowerWrite]).then(() => {}).finally(() => {
      if (this.powerClear === pending) this.powerClear = null;
    });
    this.powerClear = pending; return pending;
  }

  private dispatchClear(action: 'unavailable' | 'power'): void {
    const lane = action === 'unavailable' ? 'unavailableWrite' : 'nullPowerWrite';
    if (this[lane] || !this.clearGoal || this.clearGoal[action]) return;
    const pending = (async () => {
      // A retired completion may need one current-generation correction, but
      // never starts an unbounded retry loop or releases checkpoint authority.
      for (let attempt = 0; attempt < 2; attempt++) {
        const goal = this.clearGoal;
        if (!goal) return;
        try {
          // eslint-disable-next-line no-await-in-loop
          if (action === 'unavailable') await this.port.setUnavailable(goal.reason);
          else {
            // Settle both writes before retrying. A late clear must never erase
            // a newer projection, or leave stale linked watts on an available tile.
            // eslint-disable-next-line no-await-in-loop
            const writes = await Promise.allSettled([this.port.setCapabilityValue('measure_power', null), this.clearLinkedPower()]);
            if (writes.some((write) => write.status === 'rejected')) throw Error('power_clear_failed');
          }
        } catch {
          if (goal === this.clearGoal && this.handover) {
            this.handover = null;
            goal.unavailable = false;
            this.dispatchClear('unavailable');
          }
          return;
        }
        if (goal === this.clearGoal) {
          goal[action] = true;
          this.clearPending = !(goal.unavailable && goal.power);
          return;
        }
      }
    })().finally(() => {
      if (this[lane] === pending) this[lane] = null;
    });
    this[lane] = pending;
  }

  /** Runtime withdrawal blocks before storage, configuration or capability writes. */
  start(): Promise<void> {
    const wasActive = this.active;
    const generation = ++this.generation;
    // Queued events must not match a replacement adapter at the same receipt.
    this.observationEpoch = ++observationGeneration;
    this.active = false; this.publishedPower = null; this.handover = null;
    this.notifyPowerObservation(null);
    return this.enqueue(async () => {
      if (generation !== this.generation) return;
      try {
        await this.powerClear;
        if (generation !== this.generation) return;
        if (wasActive) {
          await this.session.close();
          await this.port.setUnavailable('Restarting CT1 meter readings');
          await this.port.setCapabilityValue('measure_power', null);
          if (generation !== this.generation) return;
        }
        if (!this.runtimeEnabled()) {
          this.status = 'runtime_blocked'; return;
        }
        await this.session.start();
        if (generation !== this.generation) return;
        const view = this.session.view();
        if (view.candidateCapabilities['meter_power.imported'] === null) {
          this.status = view.status; return;
        }
        this.active = true;
        // Fail unavailable through configuration/partial SDK writes. Never publish an old persisted watt value.
        await this.port.setUnavailable(this.waitingReason);
        if (!await this.guard(generation)) return;
        await this.port.setCapabilityValue('measure_power', null); this.clearPending = false;
        if (!await this.guard(generation)) return;
        await this.port.setCapabilityOptions('measure_power', view.proposedCapabilityOptions.measure_power);
        if (!await this.guard(generation)) return;
        await this.port.setEnergy({ ...view.proposedEnergyConfiguration });
        if (!await this.guard(generation)) return;
        await this.project(generation);
      } catch {
        await this.fail('projection_failed');
      }
    });
  }

  /** Feed from the existing owned subscription; opens no network connection itself. */
  observe(payload: Buffer, topic: string, receivedAt: number, measuredAt: number | null = null): Promise<void> {
    const { generation } = this;
    if (!this.current(generation)) return this.refresh();
    // Session owns/copies bounded bytes synchronously and enforces its eight-packet limit.
    const applied = this.session.observe(payload, topic, receivedAt, measuredAt);
    // Queue overload revokes the writer synchronously. Do not wait for
    // its blocked readback and authority release to retire published watts.
    if (this.session.directSuspended()) this.checkPublishedPower(generation);
    return applied.then(() => this.refresh());
  }

  /** Local expiry/catch-up tick; never requests or replays telemetry. */
  refresh(periodic = false): Promise<void> {
    // This check deliberately runs outside the serialized projection queue.
    this.checkPublishedPower(this.generation, true, periodic);
    if (!this.active && this.clearPending) this.clearPower(this.status).catch(() => {});
    if (this.refreshPending) return this.refreshPending;
    const { generation } = this;
    this.refreshPending = this.enqueue(async () => {
      if (generation !== this.generation) return;
      if (!this.active) {
        if (this.clearPending) await this.clearPower(this.status);
        return;
      }
      try {
        await this.project(generation);
      } catch {
        await this.fail('projection_failed');
      }
    }).finally(() => {
      this.refreshPending = null;
    });
    return this.refreshPending;
  }

  /* eslint-disable no-await-in-loop -- Ordered SDK writes/guards inside a bounded catch-up loop. */
  private async project(generation: number): Promise<void> {
    // Bound catch-up work; continuous traffic cannot create an unbounded SDK loop.
    // Measurement/checkpoint commits remain independent of this UI queue.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!await this.guard(generation)) return;
      await this.powerClear;
      if (!await this.guard(generation)) return;
      const view = this.presentation();
      const values = view.candidateCapabilities;
      if (values['meter_power.imported'] === null || values['meter_power.exported'] === null) {
        await this.fail(view.status); return;
      }
      if (values.measure_power === null || this.clearPending) {
        await this.requestPowerClear(generation);
        if (!await this.guard(generation) || this.clearPending) return;
      }
      let superseded = false;
      let powerWriteClearRevision = -1;
      for (const id of ['meter_power.imported', 'meter_power.exported', 'measure_power'] as const) {
        if (!await this.guard(generation)) return;
        this.checkPublishedPower(generation); await this.powerClear;
        if (!await this.guard(generation) || this.clearPending) return;
        const fresh = this.presentation();
        if (fresh.host !== view.host || fresh.relayQualified !== view.relayQualified || JSON.stringify(fresh.candidateCapabilities) !== JSON.stringify(values)) {
          superseded = true; break;
        }
        // Null/stale power was already cleared with an unavailable status above.
        if (id === 'measure_power' && values[id] === null) continue;
        if (id === 'measure_power') powerWriteClearRevision = this.powerClearRevision;
        try {
          if (id !== 'measure_power') {
            // Admission checked the tile before asynchronous Energy setup. Recheck
            // both keys immediately before each write. Only the bound checkpoint
            // can authorise a Dual CT total, never an unexpected higher projection.
            let unchanged = false;
            for (const key of ['meter_power.imported', 'meter_power.exported'] as const) {
              const shown = this.port.getCapabilityValue?.(key);
              if (shown == null) continue;
              const next = dualCtHomeyEnergyKwh(values[key]! * 1000);
              if (typeof shown !== 'number' || !Number.isFinite(shown) || shown < 0) {
                await this.fail('projection_failed'); return;
              }
              if (shown > next + 1e-9) {
                await this.fail('checkpoint_rollback'); return;
              }
              if (key === id && shown >= next) unchanged = true;
            }
            if (!unchanged) await this.port.setCapabilityValue(id, dualCtHomeyEnergyKwh(values[id]! * 1000));
          } else if (view.host) {
            try {
              await this.port.setCapabilityValue(LINKED_GRID_CAPABILITY, values[id]);
            } catch {
              await this.requestPowerClear(generation);
              if (this.current(generation)) this.status = 'linked_display_write_failed';
              return;
            }
            const latest = this.presentation();
            if (!this.current(generation) || latest.host !== view.host || latest.standardPower !== view.standardPower) {
              superseded = true; break;
            }
            if (this.port.getCapabilityValue?.(id) !== view.standardPower) {
              await this.port.setCapabilityValue(id, view.standardPower);
            }
          } else {
            if (this.readLinked) {
              try {
                await this.clearLinkedPower();
              } catch {
                if (this.current(generation)) await this.requestPowerClear(generation);
                return;
              }
              if (!this.current(generation)) return;
              // Clearing a previous relay may outlast the direct receipt.
              const latest = this.presentation();
              if (latest.host !== null || latest.standardPower !== values[id]
                || latest.powerReceivedAt !== view.powerReceivedAt) {
                superseded = true; break;
              }
            }
            if (!this.current(generation)) return;
            await this.port.setCapabilityValue(id, values[id]);
          }
        } finally {
          if (id === 'measure_power' && !this.powerSourceStillCurrent(generation, view)) {
            if (this.clearGoal) this.clearGoal.power = false;
            this.requestPowerClear(this.generation, this.active ? this.waitingReason : this.status).catch(() => {});
          }
        }
      }
      if (!await this.guard(generation)) return;
      this.checkPublishedPower(generation); await this.powerClear;
      if (!await this.guard(generation) || this.clearPending) return;
      const after = this.presentation();
      if (superseded || after.host !== view.host || after.relayQualified !== view.relayQualified || JSON.stringify(after.candidateCapabilities) !== JSON.stringify(values)) continue;
      // An urgent clear may have landed after a slow power write. Republish before availability.
      if (values.measure_power !== null && powerWriteClearRevision !== this.powerClearRevision) continue;
      if (values.measure_power === null || after.powerFreshUntil === null) {
        this.status = 'waiting_for_fresh_power'; return;
      }
      this.handover = null;
      this.publishedPower = {
        host: after.host,
        relayQualified: after.relayQualified,
        at: after.projectionNow,
        until: after.powerFreshUntil,
        value: values.measure_power,
        receivedAt: after.powerReceivedAt,
      };
      this.status = after.host ? 'linked_grid_display' : 'recent';
      // Deliver this concrete matched projection before another SDK/source update can overwrite it.
      this.notifyPowerObservation(this.currentPowerObservation());
      try {
        await this.port.setAvailable();
      } finally {
        if (!this.powerSourceStillCurrent(generation, view)) {
          if (this.clearGoal) this.clearGoal.unavailable = false;
          this.requestPowerClear(this.generation, this.active ? this.waitingReason : this.status).catch(() => {});
        }
      }
      if (!await this.guard(generation)) return;
      this.checkPublishedPower(generation); await this.powerClear;
      if (!await this.guard(generation) || this.clearPending) return;
      const latest = this.presentation();
      if (latest.candidateCapabilities.measure_power === null) {
        await this.requestPowerClear(generation);
        this.status = 'waiting_for_fresh_power'; return;
      }
      // A coalesced refresh may have withdrawn the outgoing source while
      // setAvailable was pending. Publish the fresh replacement in this loop.
      if (!this.publishedPower || latest.candidateCapabilities.measure_power !== this.publishedPower.value
        || latest.host !== this.publishedPower.host || latest.relayQualified !== this.publishedPower.relayQualified) continue;
      return;
    }
    // Keep the last still-fresh committed projection, rather than blanking healthy power.
    // The next normal tick catches up; the independent deadline check still expires it.
    this.status = 'projection_superseded'; this.notifyPowerObservation(null);
    if (this.handover) await this.requestPowerClear(generation);
    else {
      this.checkPublishedPower(generation); await this.powerClear;
    }
  }

  /* eslint-enable no-await-in-loop */

  private async fail(reason: string): Promise<void> {
    this.active = false; this.publishedPower = null; this.status = reason;
    this.notifyPowerObservation(null);
    this.clearPower(reason).catch(() => {});
    await this.session.close();
    // Retain committed cumulative totals; never reset/migrate another device or clear its checkpoint.
  }

  private clearPower(reason: string): Promise<void> {
    return this.requestPowerClear(this.generation, reason);
  }

  close(): Promise<void> {
    const wasActive = this.active;
    ++this.generation; this.active = false; this.publishedPower = null; this.status = 'closed';
    this.notifyPowerObservation(null);
    if (wasActive || this.clearPending) this.clearPower('closed').catch(() => {});
    const closed = this.session.close();
    return this.enqueue(async () => {
      await closed;
    });
  }

  diagnostics() {
    return {
      status: this.status, active: this.active, valuesIncluded: false, controlsEnabled: false,
    };
  }

  /** Snapshot of the displayed reading. Do not re-read the relay or renew a lease. */
  publishedSource(now: number) {
    if (this.hasFreshDirectProjection(now)) return 'direct';
    const sample = this.publishedPower;
    return this.current(this.generation) && this.status === 'linked_grid_display'
      && !this.clearPending && !this.powerClear && sample && sample.host !== null
      && now >= sample.at && now < sample.until ? 'linked' : null;
  }

  /** Support evidence only. Reading a tile must never renew or retire a source. */
  powerPublication(now: number, tile: unknown) {
    const origin = this.publishedSource(now);
    const published = this.publishedPower;
    if (!origin || !published) return { source: 'none', matchesTile: false, receiptAgeMs: null } as const;
    const linked = published.relayQualified ? 'relay' : 'net_only';
    const source = origin === 'direct' ? 'direct' : linked;
    const at = published.receivedAt;
    return {
      source,
      matchesTile: source !== 'net_only' && tile === published.value,
      receiptAgeMs: at !== null && now >= at ? now - at : null,
    } as const;
  }

  /** A blank tile alone cannot identify which relay was published. */
  hasPublishedNetOnly(now: number): boolean {
    return this.publishedSource(now) === 'linked' && this.publishedPower?.relayQualified === false;
  }

  /** Support reads only the published receipt. Rechecking session authority here can retire a session. */
  hasFreshDirectProjection(now = Date.now()): boolean {
    const published = this.publishedPower;
    return !this.session.directSuspended() && this.current(this.generation) && this.status === 'recent' && !this.clearPending && !this.powerClear
      && published !== null && published.host === null && now >= published.at && now < published.until;
  }

  /** In the verified single-phase profile the two other phase powers must
   * both be zero. Use the same published receipt while the next write waits. */
  publishedSinglePhaseWatts(meter: string, now: number): number | null | undefined {
    if (!this.session.acceptsRelayedPowerFrom(meter)) return undefined;
    if (this.hasFreshDirectProjection(now)) return this.publishedPower?.value ?? null;
    // Null explicitly clears Phase 1 until the replacement is committed.
    // Undefined leaves the independent diagnostic path alone.
    return this.handover || this.clearPending || this.refreshPending ? null : undefined;
  }

  /** Return only the published direct estimate. A pending or rounded-back projection is ambiguous. */
  counterReference(now: number) {
    const at = this.publishedPower?.receivedAt;
    if (!at || !this.hasFreshDirectProjection(now)) return null;
    const point = this.session.counterReference(at);
    if (!point || this.port.getCapabilityValue?.('measure_power') !== this.publishedPower?.value
      || this.port.getCapabilityValue?.('meter_power.imported') !== dualCtHomeyEnergyKwh(point.importedWh)
      || this.port.getCapabilityValue?.('meter_power.exported') !== dualCtHomeyEnergyKwh(point.exportedWh)) return null;
    return point;
  }

  /** Refresh a replacement that arrived before expiry but cannot wait for the next one-second tick. */
  needsLinkedRefresh(now: number): boolean {
    const current = this.publishedPower;
    if (!this.current(this.generation) || this.hasFreshDirectProjection(now)) return false;
    const sample = this.readLinked?.(now);
    if (!sample) return !!current && current.host !== null;
    const qualified = this.session.acceptsRelayedPowerFrom(sample.phaseOne?.meter);
    return !current || current.host !== sample.host || now < current.at || now >= current.until
      || current.relayQualified !== qualified
      || (qualified && current.receivedAt !== null && sample.receivedAt > current.receivedAt
        && sample.until > current.until && current.until - now <= 1000);
  }

  /** A newer unit cache entry is not evidence that Homey has published that reading. */
  hasPublishedLinkedSample(sample: LinkedGridSample, now: number): boolean {
    const published = this.publishedPower;
    return this.current(this.generation) && this.status === 'linked_grid_display' && !this.clearPending && !this.powerClear
      && published !== null && published.host === sample.host && now >= published.at && now < published.until
      && published.receivedAt === sample.receivedAt && published.value === sample.watts
      && published.relayQualified === Boolean(sample.phaseOne);
  }

  /** Read-only Flow guard: qualified source and successful current projection, not a cached tile. */
  currentPower(): number {
    const power = this.qualifiedPower(this.session.view());
    if (power === null) throw new Error('Fresh qualified CT1 power is unavailable');
    return power;
  }

  private qualifiedPower(view: ReturnType<DualCtGridEnergySession['view']>): number | null {
    const power = view.candidateCapabilities.measure_power;
    if (!this.current(this.generation) || this.status !== 'recent' || this.clearPending || this.powerClear
      || !Number.isFinite(view.projectionNow) || !this.publishedPower || view.projectionNow < this.publishedPower.at
      || view.projectionNow >= this.publishedPower.until || power === null || power !== this.publishedPower.value) {
      return null;
    }
    return power;
  }

  /** Successfully published CT1 receipt/deadline; never a renewed view/cache timestamp. */
  currentPowerObservation(now = Date.now()): QualifiedCt1PowerObservation | null {
    const view = this.session.view(now);
    const published = this.publishedPower;
    if (this.qualifiedPower(view) === null || !published || published.receivedAt === null
      || !Number.isFinite(published.receivedAt) || published.receivedAt <= 0 || published.receivedAt > now
    ) return null;
    return Object.freeze({
      powerW: published.value,
      receivedAt: published.receivedAt,
      validUntil: published.until,
      generation: this.observationEpoch,
    });
  }
}
