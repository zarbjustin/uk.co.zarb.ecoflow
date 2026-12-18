'use strict';

import { AppDevice, stream5000Devices } from './appDevices';
import { EcoFlowAppAuthError } from './EcoFlowAppAuthClient';
import { hasKnownStreamUnitPrefix } from './ecoflowDevices';
import { registerAppAuthHandlers } from './appAuthPairing';
import { readStreamTopologyEvidence, TOPOLOGY_STALE_AFTER_MS } from './streamTopology';
import {
  isStream5000AggregatePairingEnabled,
  requireStream5000PairingAccess,
  stream5000PairingRole,
  streamPairingHint,
} from './stream5000PairingAccess';
import {
  STREAM_5000_UNIT_DRIVER_IDS,
  STREAM_5000_SYSTEM_DRIVER_IDS,
  stream5000ModelFromSn,
  Stream5000ModelSpec,
} from './stream5000Models';

export interface Stream5000PairingOptions {
  /** Optional compatibility filter for a deprecated model-specific driver. */
  selectDevices?: (devices: AppDevice[]) => AppDevice[];
  /** Driver IDs which represent the same pairing role and must not duplicate a serial. */
  duplicateDriverIds?: readonly string[];
  /** Optional aggregate-oriented device naming. */
  deviceName?: (device: AppDevice, model: Stream5000ModelSpec) => string;
}

/**
 * Serial numbers already paired in the requested 5000-family role. Homey
 * scopes identity to a driver, so this cross-driver check prevents duplicate
 * monitors across the active and deprecated unit drivers while keeping the
 * aggregate namespace independent.
 */
export function pairedStream5000Serials(
  driver: any,
  driverIds: readonly string[] = STREAM_5000_UNIT_DRIVER_IDS,
): Set<string> {
  const serials = new Set<string>();
  const visited = new Set<any>();
  const collect = (familyDriver: any) => {
    if (!familyDriver || visited.has(familyDriver)) return;
    visited.add(familyDriver);
    let devices: any[] = [];
    try {
      devices = typeof familyDriver.getDevices === 'function' ? familyDriver.getDevices() : [];
    } catch {
      return;
    }
    for (const device of devices) {
      try {
        const sn = String(device?.getData?.().sn || '').trim().toUpperCase();
        if (sn) serials.add(sn);
      } catch {
        // One malformed device must not prevent the remaining account devices
        // from being discovered during pairing.
      }
    }
  };

  collect(driver);
  for (const driverId of driverIds) {
    try {
      collect(driver?.homey?.drivers?.getDriver(driverId));
    } catch {
      // The compatibility driver can be absent in a development fixture.
    }
  }
  return serials;
}

/** Fresh shared serials are overlap evidence, never proof that other candidates are disjoint. */
export function observedAggregateSerials(driver: any, inventoryMessage: string): Set<string> {
  const serials = new Set<string>();
  const visited = new Set<any>();
  const now = Date.now();
  const fresh = (at: unknown): at is number => typeof at === 'number' && Number.isFinite(at)
    && at > 0 && at <= now && now - at <= TOPOLOGY_STALE_AFTER_MS;
  const collect = (owner: any) => {
    if (!owner || visited.has(owner)) return;
    visited.add(owner);
    let devices: any[];
    try {
      devices = owner.getDevices();
      if (!Array.isArray(devices)) throw new Error('Unavailable inventory');
    } catch {
      throw new Error(inventoryMessage);
    }
    for (const device of devices) {
      let sn: string;
      try {
        sn = device.getData().sn.trim().toUpperCase();
        if (!sn) throw new Error('Unavailable identity');
      } catch {
        throw new Error(inventoryMessage);
      }
      serials.add(sn);
      try {
        const source = device.getAggregateSourceSn?.();
        if (source != null) {
          if (typeof source !== 'string' || !source.trim()) throw new Error('Unavailable source identity');
          serials.add(source.trim().toUpperCase());
        }
      } catch {
        throw new Error(inventoryMessage);
      }
      const evidence = readStreamTopologyEvidence(device);
      if (evidence?.addressSn === sn) {
        for (const peer of evidence.peers) if (fresh(peer.seenAt)) serials.add(peer.sn);
      }
      try {
        const resolved = device.getResolvedReporterEvidence?.();
        if (fresh(resolved?.receivedAt) && typeof resolved.sn === 'string'
          && typeof resolved.readSn === 'string' && typeof resolved.currentReadSn === 'string'
          && resolved.readSn.toUpperCase() === resolved.currentReadSn.toUpperCase()) {
          serials.add(resolved.sn.toUpperCase());
        }
      } catch { /* Missing reporter evidence leaves scope unknown; it is not disjointness. */ }
    }
  };
  collect(driver);
  for (const id of [...STREAM_5000_SYSTEM_DRIVER_IDS, 'stream']) {
    let owner: any;
    try {
      owner = driver?.homey?.drivers?.getDriver(id);
    } catch {
      throw new Error(inventoryMessage);
    }
    collect(owner);
  }
  return serials;
}

/**
 * Register the common app-auth pairing flow for a STREAM 5000-family driver.
 * Each returned unit records the model and adapter chosen by the verified
 * registry, but only the immutable serial number is used as Homey's identity.
 */
export function registerStream5000Pairing(
  driver: any,
  session: any,
  options: Stream5000PairingOptions = {},
): void {
  const role = stream5000PairingRole(driver.id);
  const requireAccess = () => requireStream5000PairingAccess(role, driver?.homey);
  const hint = (key: Parameters<typeof streamPairingHint>[1]) => streamPairingHint(driver?.homey, key);
  const inventoryMessage = () => hint('inventory');
  const selectDevices = options.selectDevices || stream5000Devices;
  const duplicateDriverIds = options.duplicateDriverIds
    || (role === 'system' ? STREAM_5000_SYSTEM_DRIVER_IDS : STREAM_5000_UNIT_DRIVER_IDS);
  // Compare identities case-insensitively but admit only the exact address returned by discovery.
  const listedSerials = new Set<string>();
  let listedClient: object | null = null;
  let listingEpoch = 0;
  let scopeConfirmed = false;
  const appAuth = registerAppAuthHandlers(driver, session, {
    beforeAdd: (candidate) => {
      requireAccess();
      if (role === 'system' && !scopeConfirmed) throw new Error(hint('unconfirmed'));
      const sn = candidate?.data?.sn;
      if (typeof sn !== 'string' || !listedSerials.has(sn) || !listedClient || appAuth.getClient() !== listedClient) {
        throw new Error(hint('selection'));
      }
      const identity = sn.trim().toUpperCase();
      if (role === 'system') {
        if (observedAggregateSerials(driver, inventoryMessage()).has(identity)) throw new Error(hint('overlap'));
      } else if (pairedStream5000Serials(driver, duplicateDriverIds).has(identity)) {
        throw new Error(hint('paired_unit'));
      }
      listedSerials.delete(sn);
    },
  });

  if (role === 'system') {
    session.setHandler('check_stream_5000_aggregate_access', async () => isStream5000AggregatePairingEnabled(driver?.homey));
    session.setHandler('confirm_stream_5000_installation_scope', async (confirmed: unknown) => {
      requireAccess();
      scopeConfirmed = confirmed === true;
      return scopeConfirmed;
    });
  }

  session.setHandler('list_devices', async () => {
    // Physical monitors need no opt-in. Only new aggregate pairing is gated.
    requireAccess();
    listedSerials.clear();
    listedClient = null;
    const epoch = ++listingEpoch;
    const client = appAuth.getClient();
    if (!client) {
      throw new Error(hint('app_sign_in'));
    }
    const observe = driver?.homey?.app?.beginStreamDiscoveryObservation?.();
    const accountDevices = await client.getDeviceList().catch((error) => {
      const rejected = error instanceof EcoFlowAppAuthError && error.authFailure;
      throw new Error(hint(rejected ? 'app_rejected' : 'app_list_failed'));
    });
    // Revoking consent during an in-flight cloud read must not return a list.
    requireAccess();
    if (epoch !== listingEpoch || appAuth.getClient() !== client) {
      throw new Error(hint('selection'));
    }
    if (typeof observe === 'function') observe(accountDevices);
    const pairedSerials = role === 'system' ? observedAggregateSerials(driver, inventoryMessage())
      : pairedStream5000Serials(driver, duplicateDriverIds);
    const eligible = selectDevices(accountDevices);
    if (!eligible.length) {
      if (!accountDevices.length) throw new Error(hint('app_empty'));
      if (accountDevices.every((d) => hasKnownStreamUnitPrefix(d.sn))) throw new Error(hint('original'));
      throw new Error(hint('unsupported'));
    }
    const seen = new Set(pairedSerials);
    const devices = eligible.filter((device) => {
      const identity = device.sn.trim().toUpperCase();
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
    if (!devices.length) throw new Error(hint(role === 'system' ? 'paired_system' : 'paired_unit'));
    const candidates = devices.map((device) => {
      const model = stream5000ModelFromSn(device.sn);
      if (!model) throw new Error(`No verified STREAM 5000 model for serial prefix ${device.sn.slice(0, 4)}`);
      return {
        name: options.deviceName ? options.deviceName(device, model) : device.name,
        data: { sn: device.sn },
        store: {
          stream5000ModelId: model.id,
          stream5000TelemetryAdapter: model.telemetryAdapter,
        },
      };
    });
    for (const candidate of candidates) listedSerials.add(candidate.data.sn);
    listedClient = client;
    return candidates;
  });
}
