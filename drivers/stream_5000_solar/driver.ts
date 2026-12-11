import Homey from 'homey';
import { appAccountBinding, registerAppAuthHandlers } from '../../lib/appAuthPairing';
import { registerAppAuthRepair } from '../../lib/appAuthRepair';
import { SolarSystem, solarContributorKey, solarSystems } from '../../lib/stream5000SolarSystems';

module.exports = class Stream5000SolarDriver extends Homey.Driver {
  async onPair(session: any): Promise<void> {
    let listed = new Map<string, SolarSystem>();
    let binding = '';
    let listedClient: object | null = null;
    let revision = 0;
    let contributorKey = '';
    const expired = () => new Error(this.homey.__('solar5000.selection'));
    const auth = registerAppAuthHandlers(this, session, {
      beforeAdd: (candidate) => {
        const sn = candidate?.data?.sn;
        if (Object.keys(candidate?.data || {}).length !== 1 || !listed.has(sn) || solarContributorKey(this) !== contributorKey
          || Object.keys(candidate?.store || {}).length !== 2 || candidate?.store?.solarSystemMain !== listed.get(sn)?.main
          || candidate?.store?.solarAccountBinding !== binding || auth.getClient() !== listedClient) throw expired();
        listed.delete(sn);
      },
    });
    session.setHandler('list_devices', async () => {
      const token = ++revision;
      listed.clear(); listedClient = null;
      const client = auth.getClient();
      if (!client) throw expired();
      const account = appAccountBinding(await client.getSession());
      const inventory = await client.getDeviceList();
      if (token !== revision || client !== auth.getClient()) throw expired();
      const key = solarContributorKey(this);
      const groups = await solarSystems(this, inventory);
      if (token !== revision || client !== auth.getClient()) throw expired();
      if (solarContributorKey(this) !== key) throw expired();
      contributorKey = key;
      if (groups.length && groups.every((group) => group.occupied)) {
        throw Error(groups.map((group) => this.occupiedMessage(group)).join('\n\n'));
      }
      const choices = groups.filter((group) => !group.occupied).map((group) => {
        const anchor = group.units.includes(group.main) ? group.main : group.units[0];
        return { anchor, group };
      });
      listed = new Map(choices.map(({ anchor, group }) => [anchor, group]));
      binding = account;
      listedClient = client;
      return choices.map(({ anchor, group }) => ({
        name: `STREAM 5000 Solar · ${inventory.find((d) => d.sn === anchor)?.name || anchor.slice(-4)}`,
        data: { sn: anchor },
        store: { solarAccountBinding: account, solarSystemMain: group.main },
      }));
    });
  }

  private occupiedMessage(group: SolarSystem): string {
    const names = group.contributors.map(({ device }) => device.getName() || this.homey.__('solar5000.existingTile'));
    const heading = this.homey.__('solar5000.occupied', { main: group.main.slice(-4), tiles: names.join(', ') });
    let guidance = 'reviewContributors';
    if (group.contributors.length === 1) {
      const { driver, device } = group.contributors[0];
      const main = driver === 'stream_solar' ? device.getStoreValue('originalSolarBinding')?.main : device.getStoreValue('solarSystemMain');
      if ((driver === 'stream_solar' || driver === 'stream_5000_solar') && main === group.main) guidance = 'wholeSystem';
      else if (!main && driver === 'stream_5000_solar' && group.units.includes(device.getData().sn)) guidance = 'unitRepair';
      else if (!main && driver === 'stream_solar' && typeof (device as { reviewLinkedSource?: unknown }).reviewLinkedSource === 'function') guidance = 'originalRepair';
    }
    const nextStep = this.homey.__(`solar5000.${guidance}`);
    return `${heading} ${nextStep}`;
  }

  async onRepair(session: any, device: any): Promise<void> {
    registerAppAuthRepair(this, session, device);
    session.setHandler('use_system_solar', () => device.adoptSystemSolar());
  }
};
