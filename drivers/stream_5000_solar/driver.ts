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
    registerAppAuthRepair(this, session, device);
    session.setHandler('solar_route_status', () => device.solarRouteStatus());
    session.setHandler('use_system_solar', () => device.adoptSystemSolar());
  }
};
