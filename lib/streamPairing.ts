'use strict';

import { EcoFlowApiError, EcoFlowClient } from './EcoFlowClient';
import { streamPairingHint } from './stream5000PairingAccess';
import { isSupportedStream5000Sn } from './stream5000Models';
import {
  classifyDevice, hasKnownStreamUnitPrefix, quotaIsStreamUnit,
} from './ecoflowDevices';
import { EcoFlowDevice } from './types';

export interface StreamUnit {
  device: EcoFlowDevice;
  mainSn: string;
  quota: Record<string, any>;
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await mapper(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, worker));
  return results;
}

/**
 * Discover the controllable STREAM units (Ultra/Pro/AC/AC Pro/Max/Ultra X) on the
 * account, each resolved to its system main SN with its current quota. Shared by
 * the stream, stream_unit, stream_solar and stream_socket pairing flows. The
 * Smart Meter and Microinverter are excluded.
 */
export async function collectStreamUnits(
  client: EcoFlowClient, pairing?: { homey: any; role: 'unit' | 'system' },
): Promise<StreamUnit[]> {
  // The auxiliary Solar and socket collectors keep their independent discovery policies.
  const denied = (error: unknown) => error instanceof EcoFlowApiError && error.code === '1006';
  const devices = await client.getDeviceList().catch((error) => {
    if (!pairing) throw error;
    throw new Error(streamPairingHint(pairing.homey, denied(error) ? 'denied' : 'developer_failed'));
  });
  let deniedAccess = false;
  let use5000 = devices.some((d) => classifyDevice(d) === 'stream_5000_unit');
  const discovered = await mapWithConcurrency(devices, 4, async (d): Promise<StreamUnit | null> => {
    const metadataKind = classifyDevice(d);
    // A STREAM AC 5000 (ES22) shares the STREAM name but neither the protocol
    // nor the API surface; it belongs to the app-auth STREAM 5000 family path.
    if (metadataKind === 'stream_5000_unit' || metadataKind === 'unsupported_stream_5000') return null;
    if (metadataKind !== 'stream_unit' && metadataKind !== 'other') return null;
    const knownStreamPrefix = hasKnownStreamUnitPrefix(d.sn);
    let quota: Record<string, any> = {};
    try {
      quota = await client.getQuotaAll(d.sn);
    } catch (error) {
      if (pairing && denied(error)) {
        deniedAccess = true;
        return null;
      }
      quota = {};
    }
    // Known BK products remain pairable through transient API failures. An
    // unknown prefix, however, needs positive STREAM quota evidence: a product
    // name alone must never turn an API 1006 into a false-positive pairing.
    if (!knownStreamPrefix && !quotaIsStreamUnit(quota)) return null;
    if (classifyDevice(d, quota) !== 'stream_unit') return null;
    let mainSn = d.sn;
    try {
      mainSn = await client.getMainSn(d.sn);
    } catch (error) {
      if (pairing && denied(error)) {
        deniedAccess = true;
        return null;
      }
      mainSn = d.sn;
    }
    if (pairing?.role === 'system' && isSupportedStream5000Sn(mainSn)) {
      use5000 = true;
      return null;
    }
    return { device: d, mainSn, quota };
  });
  const units = discovered.filter((unit): unit is StreamUnit => unit !== null);
  if (pairing && !units.length) {
    if (deniedAccess) throw new Error(streamPairingHint(pairing.homey, 'denied'));
    throw new Error(streamPairingHint(pairing.homey, use5000 ? 'use_5000' : 'none_original'));
  }
  return units;
}

/** Group STREAM units by their system main SN. */
export function groupByMainSn(units: StreamUnit[]): Map<string, StreamUnit[]> {
  const groups = new Map<string, StreamUnit[]>();
  for (const u of units) {
    const g = groups.get(u.mainSn);
    if (g) g.push(u);
    else groups.set(u.mainSn, [u]);
  }
  return groups;
}

/** Best name for a system, preferring the main unit's device name. */
export function systemName(units: StreamUnit[], mainSn: string): string {
  const main = units.find((u) => u.device.sn === mainSn);
  return main?.device.deviceName || units[0]?.device.deviceName || 'EcoFlow STREAM';
}

export function householdBatteryName(
  units: StreamUnit[],
  mainSn: string,
  includeSystemName = false,
): string {
  const base = 'STREAM Home Battery';
  return includeSystemName ? `${base} (${systemName(units, mainSn)})` : base;
}
