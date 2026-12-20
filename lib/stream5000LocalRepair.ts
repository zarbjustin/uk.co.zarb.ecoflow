import type Homey from 'homey';
import { checkLocalStream5000, discoveredBatteryEndpoint } from './stream5000LocalComparison';
import { isSupportedStream5000Sn } from './stream5000Models';

// The system and physical monitor can address the same battery, even in different Repair sessions.
const active = new Set<string>();
type PairedDevice = { getData(): { sn: string } };

export async function withLocalBattery<T>(homey: Homey.Driver['homey'], device: PairedDevice, host: unknown,
  read: (address: unknown, serial: string, port?: number) => Promise<T>): Promise<T> {
  const serial = device.getData().sn;
  if (typeof serial !== 'string' || !isSupportedStream5000Sn(serial)) throw Error('identity');
  if (active.has(serial)) throw Error('busy');
  active.add(serial);
  try {
    let address = host;
    let port: number | undefined;
    if (host === '') {
      const services = homey.discovery.getStrategy('stream5000_local').getDiscoveryResults();
      const matches = Object.values(services).filter((service) => typeof service?.id === 'string'
        && service.id.toUpperCase() === serial);
      if (matches.length !== 1) throw Error('discovery');
      const endpoint = discoveredBatteryEndpoint(matches[0], serial);
      address = endpoint.host;
      port = endpoint.port;
    }
    const result = await read(address, serial, port);
    if (device.getData().sn !== serial) throw Error('identity');
    return result;
  } finally {
    active.delete(serial);
  }
}

const errors = new Set(['discovery', 'busy', 'identity', 'invalid', 'timeout', 'protocol']);
export function registerLocalSupport(homey: Homey.Driver['homey'], session: any, device: PairedDevice) {
  session.setHandler('check_local_support', async (host: unknown) => {
    try {
      return await withLocalBattery(homey, device, host,
        (address, serial, port) => checkLocalStream5000(address, serial, undefined, port));
    } catch (err) {
      // Do not serialise an operating-system message, endpoint or device identity.
      return { error: err instanceof Error && errors.has(err.message) ? err.message : 'unavailable' };
    }
  });
}
