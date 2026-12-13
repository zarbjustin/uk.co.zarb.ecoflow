'use strict';

import Homey from 'homey';
import { registerAppAuthRepair } from '../../lib/appAuthRepair';
import { registerStream5000Pairing } from '../../lib/stream5000Pairing';
import { STREAM_5000_SYSTEM_DRIVER_IDS } from '../../lib/stream5000Models';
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
      noAccountMessage: 'No EcoFlow account is configured for STREAM 5000 Home Battery pairing.',
    });
  }

  async onRepair(session: any, device: any): Promise<void> {
    registerAppAuthRepair(this, session, device);
    session.setHandler('compare_local_readings', async (host: unknown) => {
      if (this.comparing.has(device)) throw Error('busy');
      this.comparing.add(device);
      try {
        const serial = device.getData().sn;
        if (host === '') {
          const services = this.homey.discovery.getStrategy('stream5000_local').getDiscoveryResults();
          const matches = Object.values(services).filter((service) => service.id.toUpperCase() === serial);
          if (matches.length !== 1) throw Error('discovery');
          const endpoint = discoveredBatteryEndpoint(matches[0], serial);
          return await readLocalStream5000(endpoint.host, serial, undefined, endpoint.port);
        }
        return await readLocalStream5000(host, serial);
      } finally {
        this.comparing.delete(device);
      }
    });
  }
};
