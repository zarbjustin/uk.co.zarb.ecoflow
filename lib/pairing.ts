'use strict';

import { isDeepStrictEqual } from 'node:util';
import { developerKeys, developerRevision, updateDeveloperConnection } from './developerConnection';
import { EcoFlowApiError, EcoFlowClient } from './EcoFlowClient';
import { streamPairingHint } from './stream5000PairingAccess';

export interface Creds {
  accessKey: string;
  secretKey: string;
  host?: string;
}

/** Read the account credentials saved once in the app settings. */
export function getSavedCreds(homey: any): Creds {
  return {
    accessKey: homey.settings.get('accessKey') as string,
    secretKey: homey.settings.get('secretKey') as string,
    host: homey.settings.get('host') as string | undefined,
  };
}

export function hasSavedCreds(homey: any): boolean {
  const { accessKey, secretKey } = getSavedCreds(homey);
  return Boolean(accessKey && secretKey);
}

// A login belongs to this pairing session until Homey admits a listed device.
// Never put pending keys on the driver, a candidate, or another session's client.
export function registerCredentialHandlers(driver: any, session: any) {
  const { homey } = driver;
  let disposed = false;
  let generation = 0;
  let listing = 0;
  let pending: { creds: Required<Creds>; client: EcoFlowClient; revision: string } | undefined;
  let offered: any[] = [];
  let revision = '';
  let cancel: (() => void) | undefined;
  const expired = () => Error('Developer selection expired. Reopen pairing.');
  const clear = () => {
    generation++;
    listing++;
    pending = undefined;
    offered = [];
    cancel?.();
  };
  const check = (id: number, expected: string) => {
    if (disposed || generation !== id || developerRevision(homey) !== expected) throw expired();
  };
  session.setHandler('disconnect', async () => {
    disposed = true; clear();
  });
  session.setHandler('check_credentials', async () => !disposed && (Boolean(pending) || hasSavedCreds(homey)));
  session.setHandler('login', async (data: Creds) => {
    clear();
    if (disposed || hasSavedCreds(homey)) throw expired();
    const id = generation;
    const expected = developerRevision(homey);
    const creds = developerKeys(data);
    const client = new EcoFlowClient(creds);
    try {
      await client.getDeviceList({ fresh: true });
    } catch (error) {
      if (driver.id !== 'stream' && driver.id !== 'stream_unit') throw Error('Developer sign-in failed.');
      const denied = error instanceof EcoFlowApiError && error.code === '1006';
      throw new Error(streamPairingHint(homey, denied ? 'denied' : 'developer_failed'));
    }
    check(id, expected);
    pending = { creds, client, revision: expected };
    return true;
  });
  return {
    pendingClient: () => pending?.client,
    bind(list: () => Promise<any[]>, beforeAdd?: (candidate: any) => Promise<void>, onCancel?: () => void) {
      cancel = onCancel;
      session.setHandler('list_devices', async () => {
        const id = generation;
        const token = ++listing;
        offered = [];
        const expected = pending?.revision ?? developerRevision(homey);
        check(id, expected);
        if (!pending && !hasSavedCreds(homey)) throw expired();
        const choices = await list();
        check(id, expected);
        if (listing !== token) throw expired();
        revision = expected;
        offered = choices.map(({ data, store }) => ({ data: { ...data }, store: { ...store } }));
        return choices;
      });
      session.setHandler('add_device', async (candidate: any) => {
        const id = generation;
        const token = listing;
        check(id, revision);
        const index = offered.findIndex(({ data, store }) => isDeepStrictEqual(candidate?.data, data) && isDeepStrictEqual(candidate?.store ?? {}, store));
        if (index < 0) throw expired();
        offered.splice(index, 1);
        if (beforeAdd) await beforeAdd(candidate);
        if (listing !== token) throw expired();
        check(id, revision);
        if (pending) {
          updateDeveloperConnection(homey, pending.revision, pending.creds);
          pending = undefined;
          revision = developerRevision(homey);
        }
      });
    },
  };
}

/** Build an API client from the saved account credentials. */
export function clientFromSettings(driver: any): EcoFlowClient {
  const { accessKey, secretKey, host } = getSavedCreds(driver.homey);
  return new EcoFlowClient({ accessKey, secretKey, host });
}
