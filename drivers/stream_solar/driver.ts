'use strict';

import Homey from 'homey';
import type { OriginalRoute } from '../../lib/originalSolarRoute';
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
    const account = registerCredentialHandlers(this, session);
    const selection = solarSelection(this, 'original', undefined, account.pendingClient);
    account.bind(selection.list, selection.add, selection.cancel);
  }

  async onRepair(session: any, device: any): Promise<void> {
    let original: OriginalRoute | undefined;
    let revision = 0;
    let preview: { main: string; account: string; membership: string; at: number } | undefined;
    session.setHandler('disconnect', async () => {
      revision++;
      original = undefined;
      preview = undefined;
    });
    session.setHandler('review_original_source', async () => {
      const current = ++revision;
      original = undefined;
      preview = undefined;
      const route: OriginalRoute = await device.reviewOriginalSource();
      if (revision !== current) throw Error(this.homey.__('solar5000.selection'));
      original = route;
      return { suffix: route.main.slice(-4), count: route.members.length };
    });
    session.setHandler('confirm_original_source', async () => {
      const expected = original;
      revision++;
      original = undefined;
      preview = undefined;
      if (!expected) throw Error(this.homey.__('solar5000.selection'));
      await device.confirmOriginalSource(expected);
      return true;
    });
    session.setHandler('review_solar_source', async () => {
      const current = ++revision;
      original = undefined;
      preview = undefined;
      if (device.getStoreValue('originalSolarBinding')) return { selected: true };
      const source = await device.reviewLinkedSource();
      if (revision !== current) throw Error(this.homey.__('solar5000.selection'));
      preview = source;
      return { suffix: source.main.slice(-4), count: source.members.length, originals: source.originals };
    });
    session.setHandler('confirm_solar_source', async () => {
      const expected = preview;
      revision++;
      original = undefined;
      preview = undefined;
      if (!expected) throw Error(this.homey.__('solar5000.selection'));
      await device.confirmLinkedSource(expected);
      return true;
    });
  }
};
