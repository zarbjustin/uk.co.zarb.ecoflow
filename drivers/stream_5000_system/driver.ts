'use strict';

import Homey from 'homey';
import { CounterComparison } from '../../lib/stream5000CounterComparison';
import { registerLocalSupport, withLocalBattery } from '../../lib/stream5000LocalRepair';
import { registerAppAuthRepair } from '../../lib/appAuthRepair';
import { registerStream5000Pairing } from '../../lib/stream5000Pairing';
import { STREAM_5000_SYSTEM_DRIVER_IDS } from '../../lib/stream5000Models';
import { compareReadings, DaylightComparison, selectedSolar } from '../../lib/stream5000Comparison';
import { readLocalStream5000 } from '../../lib/stream5000LocalComparison';

module.exports = class Stream5000SystemDriver extends Homey.Driver {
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
    const counters = new CounterComparison();
    registerAppAuthRepair(this, session, device, Date.now, () => counters.cancel());
    session.setHandler('compare_system_counters', (phase: unknown) => counters.run(phase, (signal) => device.readCounterComparison(signal)));
    registerLocalSupport(this.homey, session, device);
    session.setHandler('local_monitor_snapshot', () => device.getLocalMonitoring?.() ?? null);
    const interval = new DaylightComparison();
    const compare = async (host: unknown, phase?: 'start' | 'finish') => {
      return withLocalBattery(this.homey, device, host, async (address, serial, port) => {
        let local;
        if (phase) local = await readLocalStream5000(address, serial, undefined, port, true);
        else if (port) local = await readLocalStream5000(address, serial, undefined, port);
        else local = await readLocalStream5000(address, serial);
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
      });
    };
    session.setHandler('compare_local_readings', (host: unknown) => compare(host));
    session.setHandler('compare_solar_endpoint', async (input: { address: string; phase: string }) => {
      if (input?.phase !== 'start' && input?.phase !== 'finish') throw Error('invalid');
      return compare(input.address, input.phase);
    });
  }
};
