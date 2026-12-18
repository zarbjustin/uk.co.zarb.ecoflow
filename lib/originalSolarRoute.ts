import type Homey from 'homey';
import { createHash } from 'node:crypto';
import { getSavedCreds } from './pairing';
import { developerSolarSystems, solarContributorKey } from './stream5000SolarSystems';

export const ORIGINAL_VERIFY_MS = 60000;
export type OriginalRoute = {
  main: string; members: string[]; scope: string; owners: string; credentials: string; at: number;
};

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function originalRouteCurrent(device: Homey.Device, route?: OriginalRoute, maxAge = 2 * ORIGINAL_VERIFY_MS): boolean {
  if (!route) return false;
  const age = Date.now() - route.at;
  try {
    return age >= 0 && age < maxAge && route.credentials === digest(getSavedCreds(device.homey))
      && route.owners === solarContributorKey(device, device);
  } catch {
    return false;
  }
}

// The paired serial is a permanent member anchor. A main is only a reporter.
// Never use collectStreamUnits' fallback-to-self on a failed main lookup as proof.
export async function inspectOriginalRoute(device: Homey.Device): Promise<OriginalRoute> {
  const at = Date.now();
  const anchor = device.getData().sn;
  const owners = solarContributorKey(device, device);
  const credentials = digest(getSavedCreds(device.homey));
  const { groups } = await developerSolarSystems(device, 'original', device);
  const matches = groups.filter((group) => group.units.includes(anchor));
  if (matches.length !== 1 || matches[0].occupied) throw Error('Original Solar ownership unresolved');
  const { main, units: members } = matches[0];
  const scope = digest([anchor, members]);
  const route = {
    main, members, scope, owners, credentials, at,
  };
  if (!originalRouteCurrent(device, route, ORIGINAL_VERIFY_MS)) throw Error('Original Solar verification expired');
  return route;
}

export function sameOriginalSelection(a: OriginalRoute, b: OriginalRoute): boolean {
  return a.scope === b.scope && a.main === b.main && a.credentials === b.credentials && a.owners === b.owners;
}
