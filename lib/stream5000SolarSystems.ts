import type Homey from 'homey';
import type { AppDevice } from './appDevices';
import { clientFromSettings, hasSavedCreds } from './pairing';
import { mapWithConcurrency } from './streamPairing';
import { hasKnownStreamUnitPrefix } from './ecoflowDevices';
import { isSupportedStream5000Sn } from './stream5000Models';

type Context = { homey: Homey.Device['homey'] };
type Contributor = { driver: string; device: Homey.Device; anchors: string[] };
export type SolarSystem = { main: string; units: string[]; occupied: boolean; contributors: Contributor[] };

function contributors(homey: Context['homey'], except?: Homey.Device): Contributor[] {
  const result: Contributor[] = [];
  for (const id of ['stream_5000_solar', 'stream_solar', 'stream_micro']) {
    for (const device of homey.drivers.getDriver(id).getDevices()) {
      if (device === except) continue;
      const { sn } = device.getData();
      if (typeof sn !== 'string' || !sn) throw Error('Unknown solar contributor');
      const bound = device.getStoreValue('solarSystemMain') || device.getStoreValue('mainSn');
      const anchors = typeof bound === 'string' && bound && bound !== sn ? [sn, bound] : [sn];
      result.push({ driver: id, device, anchors });
    }
  }
  return result;
}

export function solarContributorKey(context: Context, except?: Homey.Device): string {
  return JSON.stringify([...new Set(contributors(context.homey, except).flatMap((entry) => entry.anchors))].sort());
}

export async function solarSystems(context: Context, inventory: AppDevice[], except?: Homey.Device): Promise<SolarSystem[]> {
  const owned = new Set(inventory.filter((d) => !d.shared).map((d) => d.sn));
  const units = [...owned].filter(isSupportedStream5000Sn).sort();
  if (!units.length) return [];
  if (!hasSavedCreds(context.homey)) throw Error(context.homey.__('solar5000.topology'));
  const paired = contributors(context.homey, except);
  const others = paired.flatMap((entry) => entry.anchors);
  const sources = [...new Set([...units, ...others])];
  const api = clientFromSettings(context);
  const signal = AbortSignal.timeout(10000);
  const routes = new Map(await mapWithConcurrency(sources, 4, async (sn) => [sn, await api.getMainSn(sn, { fresh: true, signal })] as const));
  const missingMains = [...new Set(units.map((sn) => routes.get(sn)!))].filter((sn) => owned.has(sn) && !routes.has(sn));
  await mapWithConcurrency(missingMains, 4, async (sn) => {
    routes.set(sn, await api.getMainSn(sn, { fresh: true, signal }));
  });
  const groups = new Map<string, SolarSystem>();
  for (const sn of units) {
    const main = routes.get(sn)!;
    if (!owned.has(main) || (!hasKnownStreamUnitPrefix(main) && !isSupportedStream5000Sn(main))
      || (routes.has(main) && routes.get(main) !== main)) throw Error(context.homey.__('solar5000.topology'));
    if (!groups.has(main)) {
      const matches = paired.filter(({ anchors }) => anchors.some((id) => id === main || routes.get(id) === main));
      groups.set(main, {
        main, units: [], occupied: matches.length > 0, contributors: matches,
      });
    }
    groups.get(main)!.units.push(sn);
  }
  return [...groups.values()];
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
  return typeof watts === 'number' && Number.isFinite(watts) && watts >= 0 && fields.every((v) => v === watts) ? watts : null;
}
