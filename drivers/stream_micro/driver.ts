'use strict';

import Homey from 'homey';
import { registerCredentialHandlers } from '../../lib/pairing';
import { solarSelection } from '../../lib/solarPairing';

/**
 * STREAM Microinverter (BK01) — a panels-to-grid microinverter with no battery.
 * It is its own single-device "system" and publishes PV1/PV2 + grid feed over
 * MQTT (its REST quota is empty), so it is surfaced as a solarpanel device.
 */
module.exports = class StreamMicroDriver extends Homey.Driver {
  async onInit(): Promise<void> {
    this.log('STREAM Microinverter driver initialised');
  }

  async onPair(session: any): Promise<void> {
    const account = registerCredentialHandlers(this, session);
    const selection = solarSelection(this, 'micro', undefined, account.pendingClient);
    account.bind(selection.list, selection.add, selection.cancel);
  }
};
