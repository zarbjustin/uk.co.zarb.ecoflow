import { createHash } from 'node:crypto';
import type Homey from 'homey';
import type { AppDevice } from './appDevices';
import type { EcoFlowClient } from './EcoFlowClient';
import { clientFromSettings, hasSavedCreds } from './pairing';
import { mapWithConcurrency } from './streamPairing';
import { classifyDevice, hasKnownStreamUnitPrefix, quotaIsStreamUnit } from './ecoflowDevices';
import { SYSTEM_POWER_SANITY_MAX_W } from './streamAc5000Mapping';
import { isSupportedStream5000Sn } from './stream5000Models';

type Context = { homey: Homey.Device['homey'] };
type Contributor = { driver: string; device: Homey.Device; anchors: string[] };
export type SolarSystem = { main: string; units: string[]; occupied: boolean; contributors: Contributor[]; membership?: string; originals?: number };

export function membershipKey(members: string[]) {
  return createHash('sha256').update(JSON.stringify([...members].sort())).digest('hex');
}

function contributors(homey: Context['homey'], except?: Homey.Device): Contributor[] {
  const result: Contributor[] = [];
  for (const id of ['stream_5000_solar', 'stream_solar', 'stream_micro']) {
    for (const device of homey.drivers.getDriver(id).getDevices()) {
      if (device === except) continue;
      const { sn } = device.getData();
      if (typeof sn !== 'string' || !sn) throw Error('Unknown solar contributor');
      const bound = device.getStoreValue('originalSolarBinding')?.main || device.getStoreValue('solarSystemMain') || device.getStoreValue('mainSn');
      const anchors = typeof bound === 'string' && bound && bound !== sn ? [sn, bound] : [sn];
      result.push({ driver: id, device, anchors });
    }
  }
  return result;
}

export function solarContributorKey(context: Context, except?: Homey.Device): string {
  return JSON.stringify(contributors(context.homey, except).map(({ driver, anchors }) => JSON.stringify([driver, anchors])).sort());
}

type Family = 'original' | 'micro' | '5000';

async function verifiedGroups(
  context: Context, family: Family, units: string[], owned: Set<string>, except?: Homey.Device, original?: string, pending?: EcoFlowClient,
): Promise<SolarSystem[]> {
  if (!units.length) return [];
  const invalid = () => Error(context.homey.__('solar5000.topology'));
  if (!pending && !hasSavedCreds(context.homey)) throw invalid();
  const paired = contributors(context.homey, except);
  const required = new Set(paired.flatMap((entry) => entry.anchors));
  if (original) required.add(original);
  const api = pending ?? clientFromSettings(context);
  const signal = AbortSignal.timeout(10000);
  const routes = new Map<string, string>();
  const resolve = async (sn: string) => {
    try {
      const main = await api.getMainSn(sn, { fresh: true, signal });
      if (typeof main !== 'string' || !main.trim() || main.trim() !== main) throw invalid();
      routes.set(sn, main);
    } catch {
      // An unknown existing contributor might overlap any system. Runtime and
      // Repair also require complete verification. Only discovery can isolate
      // a failed lookup for an unpaired device.
      if (except || required.has(sn)) throw invalid();
    }
  };
  // Include original units in the membership proof without ever summing them
  // or offering an original-only installation as a new 5000 system.
  const originals = family === '5000' && except ? [...owned].filter(hasKnownStreamUnitPrefix) : [];
  const sources = new Set([...units, ...required, ...originals]);
  await mapWithConcurrency([...sources], 4, resolve);
  const destinations = new Set([...required].map((sn) => routes.get(sn)!));
  const missing = [...new Set(routes.values())].filter((sn) => (owned.has(sn) || destinations.has(sn)) && !sources.has(sn));
  await mapWithConcurrency(missing, 4, resolve);
  for (const sn of required) {
    const main = routes.get(sn)!;
    if (routes.get(main) !== main) throw invalid();
  }
  if (signal.aborted) throw invalid();
  const groups = new Map<string, SolarSystem>();
  let unresolved = false;
  for (const sn of units) {
    const main = routes.get(sn);
    if (family === 'original' && main && isSupportedStream5000Sn(main)) continue;
    if (!main || !owned.has(main) || routes.get(main) !== main
      || (family === 'original' && !units.includes(main))
      || (family === '5000' && !hasKnownStreamUnitPrefix(main) && !isSupportedStream5000Sn(main))
      || (family === 'micro' && main !== sn && !hasKnownStreamUnitPrefix(main) && !isSupportedStream5000Sn(main))) {
      if (except) throw invalid();
      unresolved = true;
      continue;
    }
    if (!groups.has(main)) {
      const matches = paired.filter(({ anchors }) => anchors.some((id) => id === main || routes.get(id) === main));
      groups.set(main, {
        main, units: [], occupied: matches.length > 0, contributors: matches,
      });
    }
    groups.get(main)!.units.push(sn);
  }
  if (unresolved && !groups.size) throw invalid();
  if (family === '5000' && except) {
    for (const group of groups.values()) {
      const linked = originals.filter((sn) => routes.get(sn) === group.main);
      if (linked.length) group.originals = linked.length;
      group.membership = membershipKey([...group.units, ...linked]);
    }
  }
  return [...groups.values()].filter((group) => !original || group.main === routes.get(original));
}

// Never fall back to a member's own serial for Energy. A monitor can still use
// collectStreamUnits independently when a system lookup is unavailable.
export async function developerSolarSystems(context: Context, family: 'original' | 'micro', except?: Homey.Device, pending?: EcoFlowClient) {
  const api = pending ?? clientFromSettings(context);
  const inventory = await api.getDeviceList({ fresh: true });
  if (except && (inventory.some((d) => typeof d.sn !== 'string' || !d.sn || d.sn !== d.sn.trim())
    || new Set(inventory.map((d) => d.sn)).size !== inventory.length)) throw Error('Ambiguous Solar inventory');
  const owned = new Map(inventory.filter((d) => d.sn && !(d as { shared?: boolean }).shared).map((d) => [d.sn, d]));
  const candidates = await mapWithConcurrency([...owned.values()], 4, async (device) => {
    const role = classifyDevice(device);
    if (family === 'micro') return role === 'microinverter';
    if (role !== 'stream_unit' && role !== 'other') return false;
    if (hasKnownStreamUnitPrefix(device.sn)) return true;
    const quota = await api.getQuotaAll(device.sn).catch(() => undefined);
    return quotaIsStreamUnit(quota) && classifyDevice(device, quota) === 'stream_unit';
  });
  const units = [...owned.keys()].filter((_, i) => candidates[i]).sort();
  const groups = await verifiedGroups(context, family, units, new Set(owned.keys()), except, undefined, pending);
  return { groups, owned };
}

export async function solarSystems(
  context: Context, inventory: AppDevice[], except?: Homey.Device, original?: string,
): Promise<SolarSystem[]> {
  const owned = new Set(inventory.filter((d) => d.shared === false).map((d) => d.sn));
  if (original && (!owned.has(original) || !hasKnownStreamUnitPrefix(original))) throw Error(context.homey.__('solar5000.topology'));
  const units = [...owned].filter(isSupportedStream5000Sn).sort();
  return verifiedGroups(context, '5000', units, owned, except, original);
}

// Official quota examples use both flattened HTTP-style keys and nested MQTT fields.
// Conflicting shapes are invalid. Per-unit and relay PV records are never a substitute.
export function systemSolarWatts(main: string, quota: Record<string, any>): number | null | undefined {
  if (!quota || typeof quota !== 'object') return undefined;
  const fields: unknown[] = [];
  if (isSupportedStream5000Sn(main)) {
    if (Object.prototype.hasOwnProperty.call(quota, 'sysEnergyStreamReport-pvPwr')) fields.push(quota['sysEnergyStreamReport-pvPwr']);
    if (quota.sysEnergyStreamReport && Object.prototype.hasOwnProperty.call(quota.sysEnergyStreamReport, 'pvPwr')) fields.push(quota.sysEnergyStreamReport.pvPwr);
  } else if (hasKnownStreamUnitPrefix(main) && Object.prototype.hasOwnProperty.call(quota, 'powGetPvSum')) fields.push(quota.powGetPvSum);
  if (!fields.length) return undefined;
  const watts = fields[0];
  // Reject an impossible aggregate before it raises a durable energy floor.
  // Null breaks the interval. An unrelated packet (undefined) leaves it alone.
  return typeof watts === 'number' && Number.isFinite(watts) && watts >= 0
    && watts <= SYSTEM_POWER_SANITY_MAX_W && fields.every((v) => v === watts) ? watts : null;
}
