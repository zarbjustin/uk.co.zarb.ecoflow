import type Homey from 'homey';
import type { AppDevice } from './appDevices';
import { clientFromSettings, hasSavedCreds } from './pairing';
import { mapWithConcurrency } from './streamPairing';
import { hasKnownStreamUnitPrefix } from './ecoflowDevices';
import { isSupportedStream5000Sn } from './stream5000Models';

type Context = { homey: Homey.Device['homey'] };
export type SolarSystem = { main: string; units: string[]; occupied: boolean };

function contributors(homey: Context['homey'], except?: Homey.Device): string[] {
  const sns = new Set<string>();
  for (const id of ['stream_5000_solar', 'stream_solar', 'stream_micro']) {
    for (const device of homey.drivers.getDriver(id).getDevices()) {
      if (device === except) continue;
      const { sn } = device.getData();
      if (typeof sn !== 'string' || !sn) throw Error('Unknown solar contributor');
      sns.add(sn);
      const bound = device.getStoreValue('solarSystemMain') || device.getStoreValue('mainSn');
      if (typeof bound === 'string' && bound) sns.add(bound);
    }
  }
  return [...sns].sort();
}

export function solarContributorKey(context: Context, except?: Homey.Device): string {
  return JSON.stringify(contributors(context.homey, except));
}

export async function solarSystems(context: Context, inventory: AppDevice[], except?: Homey.Device): Promise<SolarSystem[]> {
  const owned = new Set(inventory.filter((d) => !d.shared).map((d) => d.sn));
  const units = [...owned].filter(isSupportedStream5000Sn).sort();
  if (!units.length) return [];
  if (!hasSavedCreds(context.homey)) throw Error(context.homey.__('solar5000.topology'));
  const others = contributors(context.homey, except);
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
    if (!groups.has(main)) groups.set(main, { main, units: [], occupied: others.some((id) => id === main || routes.get(id) === main) });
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
