'use strict';

import Homey from 'homey';
import { registerAppAuthRepair } from '../../lib/appAuthRepair';
import { registerStream5000Pairing } from '../../lib/stream5000Pairing';
import { STREAM_5000_SYSTEM_DRIVER_IDS } from '../../lib/stream5000Models';
import { compareReadings, DaylightComparison, selectedSolar } from '../../lib/stream5000Comparison';
import { discoveredBatteryEndpoint, readLocalStream5000 } from '../../lib/stream5000LocalComparison';

module.exports = class Stream5000SystemDriver extends Homey.Driver {
  private readonly comparing = new WeakSet<object>();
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
    registerAppAuthRepair(this, session, device);
    const interval = new DaylightComparison();
    const compare = async (host: unknown, phase?: 'start' | 'finish') => {
      if (this.comparing.has(device)) throw Error('busy');
      this.comparing.add(device);
      try {
        const serial = device.getData().sn;
        let address = host;
        let port: number | undefined;
        if (host === '') {
          const services = this.homey.discovery.getStrategy('stream5000_local').getDiscoveryResults();
          const matches = Object.values(services).filter((service) => service.id.toUpperCase() === serial);
          if (matches.length !== 1) throw Error('discovery');
          const endpoint = discoveredBatteryEndpoint(matches[0], serial);
          address = endpoint.host;
          port = endpoint.port;
        }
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
      } finally {
        this.comparing.delete(device);
      }
    };
    session.setHandler('compare_local_readings', (host: unknown) => compare(host));
    session.setHandler('compare_solar_endpoint', async (input: { address: string; phase: string }) => {
      if (input?.phase !== 'start' && input?.phase !== 'finish') throw Error('invalid');
      return compare(input.address, input.phase);
    });
  }
};
