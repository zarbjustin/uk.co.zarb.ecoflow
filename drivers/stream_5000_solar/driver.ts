import Homey from 'homey';
import { AppAuthPairingSession, registerAppAuthHandlers } from '../../lib/appAuthPairing';
import { registerAppAuthRepair } from '../../lib/appAuthRepair';
import { solarSelection } from '../../lib/solarPairing';

module.exports = class Stream5000SolarDriver extends Homey.Driver {
  async onPair(session: any): Promise<void> {
    let auth: AppAuthPairingSession;
    const selection = solarSelection(this, '5000', () => auth);
    auth = registerAppAuthHandlers(this, session, { beforeAdd: selection.add });
    session.setHandler('list_devices', selection.list);
  }

  async onRepair(session: any, device: any): Promise<void> {
    session.setHandler('solar_route_status', () => device.solarRouteStatus());
    let preview: { main: string; membership: string; revision: number; key: string; at: number } | undefined;
    let revision = 0;
    registerAppAuthRepair(this, session, device, Date.now, () => {
      preview = undefined;
      revision++;
    });
    session.setHandler('review_system_solar', async () => {
      const generation = ++revision;
      preview = undefined;
      const group = await device.reviewSystemSolar();
      if (generation !== revision) throw Error(this.homey.__('solar5000.selection'));
      preview = group;
      return { count: group.count, originals: group.originals, suffix: group.main.slice(-4) };
    });
    session.setHandler('use_system_solar', async () => {
      const expected = preview;
      revision++;
      preview = undefined;
      if (!expected || Date.now() < expected.at || Date.now() - expected.at >= 60000) throw Error(this.homey.__('solar5000.selection'));
      await device.adoptSystemSolar(expected);
    });
  }
};
