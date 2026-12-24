'use strict';

import { createHmac, randomBytes } from 'node:crypto';
import { normalizeApiHost } from './apiHost';
import { EcoFlowClient } from './EcoFlowClient';

const keys = ['accessKey', 'secretKey', 'host', 'mqtt_enabled'] as const;
type Key = typeof keys[number];
type Configuration = Record<Key, unknown>;
const revisionKey = randomBytes(32);
const versions = new WeakMap<object, number>();
const updating = new WeakSet<object>();
const invalid = () => Error('Developer connection changed or invalid. Reopen settings or pairing.');

function snapshot(homey: any): Configuration {
  return Object.fromEntries(keys.map((key) => [key, homey.settings.get(key)])) as Configuration;
}

// Opaque compare-and-swap token. Never return an API key or a reusable credential digest.
export function developerRevision(homey: any): string {
  const current = [versions.get(homey.settings) ?? 0, snapshot(homey)];
  return createHmac('sha256', revisionKey).update(JSON.stringify(current)).digest('hex');
}

export function developerKeys(input: any) {
  const field = (value: unknown) => {
    if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /\p{Cc}/u.test(value)) throw invalid();
    return value.trim();
  };
  if (input?.host !== undefined && typeof input.host !== 'string') throw invalid();
  return {
    accessKey: field(input?.accessKey),
    secretKey: field(input?.secretKey),
    host: normalizeApiHost(input.host),
  };
}

function status(homey: any) {
  const config = snapshot(homey);
  let host = normalizeApiHost();
  let configured = false;
  try {
    host = developerKeys({ ...config, host: config.host ?? undefined }).host;
    configured = true;
  } catch { /* An incomplete account can be replaced or disconnected. */ }
  return {
    configured,
    present: !!(config.accessKey || config.secretKey),
    host,
    mqtt: config.mqtt_enabled !== false,
    revision: developerRevision(homey),
  };
}

// ManagerSettings writes synchronously. Invalidate the old pair before rotating
// its region or access key. Publish a usable secret last, including on rollback.
export function updateDeveloperConnection(homey: any, expected: string, change: Partial<Configuration>): void {
  if (updating.has(homey.settings) || developerRevision(homey) !== expected) throw invalid();
  const before = snapshot(homey);
  const write = (key: Key, value: unknown) => {
    if ((homey.settings.get(key) ?? null) === (value ?? null)) return;
    if (value == null) homey.settings.unset(key);
    else homey.settings.set(key, value);
    if ((homey.settings.get(key) ?? null) !== (value ?? null)) throw invalid();
  };
  const apply = (config: Configuration) => {
    if ('accessKey' in change) {
      write('secretKey', null);
      write('accessKey', config.accessKey);
      write('host', config.host);
    }
    write('mqtt_enabled', config.mqtt_enabled);
    if ('accessKey' in change) write('secretKey', config.secretKey);
  };
  updating.add(homey.settings);
  try {
    apply({ ...before, ...change });
    versions.set(homey.settings, (versions.get(homey.settings) ?? 0) + 1);
  } catch {
    try {
      apply(before);
    } catch {
      // A storage failure during restoration must not activate a mixed pair.
      try {
        write('secretKey', null);
      } catch { /* report storage failure below */ }
      throw Error('Developer connection recovery failed. Check app settings.');
    }
    throw invalid();
  } finally {
    updating.delete(homey.settings);
  }
}

export async function developerConnection(homey: any, input: any) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid();
  const { action, revision, mqtt } = input;
  const only = (...names: string[]) => Object.keys(input).every((k) => names.includes(k));
  const current = status(homey);
  if (action === 'status' && only('action')) return current;
  if (revision !== current.revision) throw invalid();
  if (action === 'disconnect' && input.confirm === true && only('action', 'revision', 'confirm')) {
    updateDeveloperConnection(homey, revision, { accessKey: null, secretKey: null, host: null });
  } else if (action === 'realtime' && current.configured && typeof mqtt === 'boolean' && only('action', 'revision', 'mqtt')) {
    updateDeveloperConnection(homey, revision, { mqtt_enabled: mqtt });
  } else if (action === 'replace' && typeof mqtt === 'boolean' && only('action', 'revision', 'mqtt', 'host', 'accessKey', 'secretKey')) {
    const creds = developerKeys(input);
    try {
      await new EcoFlowClient(creds).getDeviceList({ fresh: true });
    } catch {
      throw invalid();
    }
    updateDeveloperConnection(homey, revision, { ...creds, mqtt_enabled: mqtt });
  } else throw invalid();
  return status(homey);
}
