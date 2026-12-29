'use strict';

import Homey from 'homey';
import { previewFailure } from '../../lib/stream5000Preview';
import { DailyEnergyReport } from '../../lib/streamDailyEnergy';
import { saveCheck } from '../../lib/comparisonHistory';
import { CounterComparison } from '../../lib/stream5000CounterComparison';
import { registerLocalSupport, withLocalBattery } from '../../lib/stream5000LocalRepair';
import { registerAppAuthRepair } from '../../lib/appAuthRepair';
import { registerStream5000Pairing } from '../../lib/stream5000Pairing';
import { STREAM_5000_SYSTEM_DRIVER_IDS } from '../../lib/stream5000Models';
import { compareReadings, DaylightComparison, selectedSolar } from '../../lib/stream5000Comparison';
import { readLocalStream5000 } from '../../lib/stream5000LocalComparison';

module.exports = class Stream5000SystemDriver extends Homey.Driver {
  private readonly dailyReports = new WeakMap<Homey.Device, DailyEnergyReport>();

  async onInit(): Promise<void> {
    this.log('STREAM 5000 installation Home Battery driver initialised (monitoring only)');
  }

  async onPair(session: any): Promise<void> {
    registerStream5000Pairing(this, session, {
      duplicateDriverIds: STREAM_5000_SYSTEM_DRIVER_IDS,
      deviceName: (device) => `STREAM 5000 Home Battery (${device.name})`,
    });
  }

  async onRepair(session: any, device: any): Promise<void> {
    const daily = this.dailyReports.get(device) ?? new DailyEnergyReport();
    this.dailyReports.set(device, daily);
    const counters = new CounterComparison(daily, () => this.homey.clock.getTimezone(), (record) => saveCheck(device, record));
    const limits = new AbortController();
    registerAppAuthRepair(this, session, device, Date.now, () => {
      counters.cancel();
      limits.abort();
    });
    let nextInspection = 0;
    session.setHandler('inspect_local_target', async () => {
      const start = Date.now();
      if (limits.signal.aborted || start < nextInspection) return { error: 'unavailable' };
      nextInspection = start + 10000;
      try {
        const {
          point, target, version, at,
        } = await device.inspectControlState(limits.signal);
        const now = Date.now();
        if (limits.signal.aborted || !Number.isSafeInteger(at) || at < start || at > now
          || now - start >= 15000) return { error: 'unavailable' };
        return {
          point, target, version, validMs: 15000 - (now - start),
        };
      } catch {
        return { error: 'unavailable' };
      }
    });
    session.setHandler('preview_local_power', async (args: unknown) => {
      if (limits.signal.aborted) return { error: 'unavailable' };
      try {
        const plan = await device.previewPower(args, limits.signal);
        if (limits.signal.aborted) return { error: 'unavailable' };
        const {
          model, version, mode, watts, soc, maxWh, expires,
        } = plan;
        return {
          model, version, mode, watts, soc, maxWh, validMs: expires - Date.now(),
        };
      } catch (e) {
        return previewFailure(e);
      }
    });
    session.setHandler('schedule_evidence', () => {
      if (limits.signal.aborted) return null;
      try {
        return device.scheduleEvidence();
      } catch {
        return null;
      }
    });
    session.setHandler('read_system_health', async (host: unknown) => {
      const start = Date.now();
      if (limits.signal.aborted || start < nextInspection) return null;
      nextInspection = start + 10000;
      try {
        const data = await device.readHealth(limits.signal, host);
        const now = Date.now();
        return limits.signal.aborted || now < start || now - start >= 15000 ? null : data;
      } catch {
        return null;
      }
    });
    session.setHandler('read_local_limits', async () => {
      if (limits.signal.aborted) return { error: 'unavailable' };
      try {
        const sample = await device.readLocalLimits(limits.signal);
        return limits.signal.aborted ? { error: 'unavailable' } : sample;
      } catch (err) {
        const reason = err instanceof Error ? err.message : '';
        if (reason === 'identity' || reason === 'scope') return { error: 'scope' };
        if (reason === 'busy' || reason === 'discovery') return { error: reason };
        return { error: 'unavailable' };
      }
    });
    session.setHandler('compare_system_counters', (phase: unknown) => counters.run(phase, (signal) => device.readCounterComparison(signal)));
    registerLocalSupport(this.homey, session, device);
    session.setHandler('system_overview', () => device.getSystemOverview());
    session.setHandler('local_monitor_snapshot', () => device.getLocalMonitoring?.(true) ?? null);
    const interval = new DaylightComparison();
    const compare = async (host: unknown, phase?: 'start' | 'finish') => {
      if (limits.signal.aborted) throw Error('unavailable');
      // A paired anchor can be a member. Automatic comparisons must verify
      // membership around one main read, without extra support connections.
      if (typeof host !== 'string') throw Error('invalid');
      if (!phase && host === '') {
        const paired = device.getData().sn;
        const result = await device.compareLocalSystem(limits.signal);
        if (limits.signal.aborted || device.getData().sn !== paired) throw Error('unavailable');
        return result;
      }
      // Only retain a daylight endpoint after the read, identity and discovery
      // checks all succeed. A rejected reply must not start or finish an interval.
      const serial = device.getData().sn;
      const local = await withLocalBattery(this.homey, device, host, (address, sn, port) => {
        if (phase) return readLocalStream5000(address, sn, undefined, port, true);
        return readLocalStream5000(address, sn);
      });
      if (!local || device.getData().sn !== serial) throw Error('identity');
      const now = Date.now();
      const solar = selectedSolar(this.homey, serial, now);
      if (phase) return interval.snapshot(local, solar, phase === 'start');
      let app;
      let cloud;
      try {
        app = device.getComparisonReadings();
      } catch { /* No verified app receipt. */ }
      try {
        cloud = (this.homey.app as any).latestStream5000Report(serial);
      } catch { /* No cloud evidence. */ }
      return compareReadings(local, serial, app ?? {}, cloud, solar, now);
    };
    session.setHandler('compare_local_readings', async (host: unknown) => {
      try {
        return await compare(host);
      } catch (error) {
        const category = error instanceof Error ? error.message : '';
        throw Error(['discovery', 'scope', 'identity', 'busy', 'timeout', 'invalid'].includes(category) ? category : 'unavailable');
      }
    });
    session.setHandler('compare_solar_endpoint', async (input: { address: string; phase: string }) => {
      if (input?.phase !== 'start' && input?.phase !== 'finish') throw Error('invalid');
      return compare(input.address, input.phase);
    });
  }
};
