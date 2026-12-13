'use strict';

import Homey from 'homey';
import { registerCredentialHandlers } from '../../lib/pairing';
import { solarSelection } from '../../lib/solarPairing';

/**
 * Per Homey's Energy rules, a STREAM system's solar generation must be its own
 * `solarpanel` device. One solar device is created per STREAM system (main SN).
 */
module.exports = class StreamSolarDriver extends Homey.Driver {
  async onInit(): Promise<void> {
    this.log('STREAM Solar driver initialised');
  }

  async onPair(session: any): Promise<void> {
    registerCredentialHandlers(this, session);
    const selection = solarSelection(this, 'original');
    session.setHandler('list_devices', selection.list);
    session.setHandler('add_device', selection.add);
    session.setHandler('disconnect', selection.cancel);
  }

  async onRepair(session: any, device: any): Promise<void> {
    let preview: { main: string; account: string } | undefined;
    session.setHandler('review_solar_source', async () => {
      preview = undefined;
      if (device.getStoreValue('originalSolarBinding')) return { selected: true };
      const source = await device.reviewLinkedSource();
      preview = source;
      return { suffix: source.main.slice(-4) };
    });
    session.setHandler('confirm_solar_source', async () => {
      const expected = preview;
      preview = undefined;
      if (!expected) throw Error(this.homey.__('solar5000.selection'));
      await device.confirmLinkedSource(expected);
      return true;
    });
  }
};
