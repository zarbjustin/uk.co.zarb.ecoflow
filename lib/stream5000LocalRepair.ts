import type Homey from 'homey';
import { rememberSupport } from './streamCompatibility';
import { checkLocalStream5000, discoveredBatteryEndpoint } from './stream5000LocalComparison';
import { isSupportedStream5000Sn } from './stream5000Models';

// The system and physical monitor can address the same battery, even in different Repair sessions.
const active = new Set<string>();
type PairedDevice = { getData(): { sn: string } };

// Re-read Homey's cached advertisements only. Never use a changed address
// or port as permission to open another socket during the same observation.
function endpointFor(homey: Homey.Driver['homey'], serial: string) {
  const services = homey.discovery.getStrategy('stream5000_local').getDiscoveryResults();
  const matches = Object.values(services).filter((service) => typeof service?.id === 'string'
    && service.id.toUpperCase() === serial);
  if (matches.length !== 1) throw Error('discovery');
  return discoveredBatteryEndpoint(matches[0], serial);
}

export async function withLocalBattery<T>(homey: Homey.Driver['homey'], device: PairedDevice, host: unknown,
  read: (address: unknown, serial: string, port?: number) => Promise<T>): Promise<T> {
  const serial = device.getData().sn;
  if (typeof serial !== 'string' || !isSupportedStream5000Sn(serial)) throw Error('identity');
  if (active.has(serial)) throw Error('busy');
  active.add(serial);
  try {
    const endpoint = host === '' ? endpointFor(homey, serial) : undefined;
    const result = await read(endpoint?.host ?? host, serial, endpoint?.port);
    if (device.getData().sn !== serial) throw Error('identity');
    if (endpoint) {
      const current = endpointFor(homey, serial);
      if (current.host !== endpoint.host || current.port !== endpoint.port) throw Error('discovery');
    }
    return result;
  } finally {
    active.delete(serial);
  }
}

const errors = new Set(['discovery', 'busy', 'identity', 'invalid', 'timeout', 'protocol']);
export function registerLocalSupport(homey: Homey.Driver['homey'], session: any, device: PairedDevice) {
  session.setHandler('check_local_support', async (host: unknown) => {
    try {
      const identity = device.getData().sn;
      const checked = await withLocalBattery(homey, device, host,
        (address, serial, port) => checkLocalStream5000(address, serial, undefined, port));
      if (device.getData().sn !== identity) throw Error('identity');
      rememberSupport(device, identity, checked);
      return checked;
    } catch (err) {
      // Do not serialise an operating-system message, endpoint or device identity.
      const error = err instanceof Error && errors.has(err.message) ? err.message : 'unavailable';
      try {
        rememberSupport(device, device.getData().sn, { error });
      } catch { /* identity unavailable */ }
      return { error };
    }
  });
}
