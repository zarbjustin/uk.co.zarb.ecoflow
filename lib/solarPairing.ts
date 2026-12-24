import type Homey from 'homey';
import { createHash } from 'node:crypto';
import { appAccountBinding, AppAuthPairingSession, appAuthCredentialsRevision } from './appAuthPairing';
import type { EcoFlowClient } from './EcoFlowClient';
import { getSavedCreds } from './pairing';
import {
  developerSolarSystems, solarContributorKey, solarSystems, SolarSystem,
} from './stream5000SolarSystems';
import { isSupportedStream5000Sn } from './stream5000Models';

type Context = { homey: Homey.Device['homey'] };
type Family = 'original' | 'micro' | '5000';
type Choice = { name: string; data: { sn: string }; store?: Record<string, string> };
type Offer = { choice: Choice; main: string; members: string[] };

// Cover the short interval between admission and Homey's driver inventory update.
// Never persist a claim. A failed Homey creation can be retried after 30 seconds.
const recent = new WeakMap<object, Map<string, number>>();

function reserve(context: Context, main: string) {
  const scope = context.homey.app || context.homey;
  const claims = recent.get(scope) || new Map<string, number>();
  const now = Date.now();
  for (const [key, at] of claims) if (now < at || now - at >= 30000) claims.delete(key);
  if (claims.has(main)) throw Error(context.homey.__('solar5000.selection'));
  claims.set(main, now);
  recent.set(scope, claims);
}

function occupiedMessage(context: Context, group: SolarSystem): string {
  const { homey } = context;
  const names = group.contributors.map(({ device }) => device.getName?.() || homey.__('solar5000.existingTile'));
  const heading = homey.__('solar5000.occupied', { main: group.main.slice(-4), tiles: names.join(', ') });
  let guidance = 'reviewContributors';
  if (group.contributors.length === 1) {
    const { driver, device } = group.contributors[0];
    const main = driver === 'stream_solar' ? device.getStoreValue('originalSolarBinding')?.main : device.getStoreValue('solarSystemMain');
    if ((driver === 'stream_solar' || driver === 'stream_5000_solar') && main === group.main) guidance = 'wholeSystem';
    else if (!main && driver === 'stream_5000_solar' && group.units.includes(device.getData().sn)) guidance = 'unitRepair';
    else if (!main && driver === 'stream_solar' && isSupportedStream5000Sn(group.main)
      && typeof (device as { reviewLinkedSource?: unknown }).reviewLinkedSource === 'function') guidance = 'originalRepair';
  }
  return `${heading} ${homey.__(`solar5000.${guidance}`)}`;
}

function sameChoice(candidate: any, choice: Choice): boolean {
  if (candidate?.data?.sn !== choice.data.sn || Object.keys(candidate.data).length !== 1) return false;
  const store = candidate.store ?? {};
  const expected = choice.store ?? {};
  return typeof store === 'object' && !Array.isArray(store)
    && Object.keys(store).length === Object.keys(expected).length
    && Object.keys(expected).every((key) => store[key] === expected[key]);
}

export function solarSelection(context: Context, family: Family, auth?: () => AppAuthPairingSession, pending?: () => EcoFlowClient | undefined) {
  let revision = 0;
  const listed = new Map<string, Offer>();
  let account = '';
  let client: ReturnType<AppAuthPairingSession['getClient']> | undefined;
  const expired = () => Error(context.homey.__('solar5000.selection'));
  const credentials = () => createHash('sha256').update(JSON.stringify([
    getSavedCreds(context.homey), auth && appAuthCredentialsRevision(context.homey),
  ])).digest('hex');
  const current = (token: number) => token === revision && credentials() === account && auth?.().getClient() === client;
  const discover = async (token: number): Promise<Offer[]> => {
    const key = solarContributorKey(context);
    let groups: SolarSystem[];
    let choice: (group: SolarSystem) => Choice[];
    if (family === '5000') {
      const connected = client;
      if (!connected) throw expired();
      const binding = appAccountBinding(await connected.getSession());
      const inventory = await connected.getDeviceList();
      if (!current(token)) throw expired();
      groups = await solarSystems(context, inventory);
      if (appAccountBinding(await connected.getSession()) !== binding) throw expired();
      choice = (group) => {
        const anchor = group.units.includes(group.main) ? group.main : group.units[0];
        return [{
          name: `STREAM 5000 Solar · ${inventory.find((d) => d.sn === anchor)?.name || anchor.slice(-4)}`,
          data: { sn: anchor },
          store: { solarAccountBinding: binding, solarSystemMain: group.main },
        }];
      };
    } else {
      const { groups: found, owned } = await developerSolarSystems(context, family, undefined, pending?.());
      groups = found;
      choice = ({ main, units }) => {
        if (family === 'micro') {
          return units.map((sn) => ({
            name: owned.get(sn)?.deviceName || 'EcoFlow STREAM Microinverter',
            data: { sn },
          }));
        }
        const label = groups.length > 1 ? ` (${owned.get(main)?.deviceName || main.slice(-4)})` : '';
        return [{ name: `STREAM Solar System${label}`, data: { sn: main }, store: { mainSn: main } }];
      };
    }
    if (!current(token) || solarContributorKey(context) !== key) throw expired();
    if (groups.length && groups.every((group) => group.occupied)) {
      throw Error(groups.map((group) => occupiedMessage(context, group)).join('\n\n'));
    }
    return groups.filter((group) => !group.occupied).flatMap((group) => choice(group).map((item) => ({
      choice: item,
      main: group.main,
      members: group.units,
    })));
  };

  return {
    cancel() {
      revision++; listed.clear();
    },
    async list() {
      const token = ++revision;
      listed.clear();
      account = credentials();
      client = auth?.().getClient();
      const offers = await discover(token);
      if (!current(token)) throw expired();
      for (const offer of offers) listed.set(offer.choice.data.sn, offer);
      // Pairing views must not be able to mutate the server-side admission record.
      return offers.map(({ choice }) => ({
        name: choice.name,
        data: { ...choice.data },
        ...(choice.store ? { store: { ...choice.store } } : {}),
      }));
    },
    add(candidate: any) {
      const token = revision;
      const sn = candidate?.data?.sn;
      const offer = listed.get(sn);
      if (!offer || !current(token) || !sameChoice(candidate, offer.choice)) throw expired();
      listed.delete(sn);
      return discover(token).then((fresh) => {
        const match = fresh.find((item) => item.choice.data.sn === sn);
        if (!current(token) || !match || match.main !== offer.main || !sameChoice(candidate, match.choice)
          || JSON.stringify(match.members) !== JSON.stringify(offer.members)) throw expired();
        reserve(context, match.main);
      });
    },
  };
}
