'use strict';

import en from '../locales/en.json';
import { STREAM_5000_SYSTEM_DRIVER_IDS, STREAM_5000_UNIT_DRIVER_IDS } from './stream5000Models';

// The old stream5000BetaEnabled value is deliberately neither read nor removed.
// Existing paired devices keep running, and rollback retains their old opt-in.
export const STREAM_5000_AGGREGATE_PAIRING_SETTING = 'stream5000AggregatePairingEnabled';
export const STREAM_5000_AGGREGATE_DISABLED_MESSAGE = en.stream_5000_pairing.disabled;

export function streamPairingHint(homey: any, key: keyof typeof en.stream_5000_pairing): string {
  const path = `stream_5000_pairing.${key}`;
  const value = homey?.__?.(path);
  return value && value !== path ? value : en.stream_5000_pairing[key];
}

export type Stream5000PairingRole = 'unit' | 'system';

/** Role comes from the real driver, never a browser-supplied role or serial. */
export function stream5000PairingRole(driverId: string): Stream5000PairingRole {
  if ((STREAM_5000_SYSTEM_DRIVER_IDS as readonly string[]).includes(driverId)) return 'system';
  if ((STREAM_5000_UNIT_DRIVER_IDS as readonly string[]).includes(driverId)) return 'unit';
  throw new Error('Unsupported STREAM 5000 pairing driver.');
}

export function isStream5000AggregatePairingEnabled(homey: any): boolean {
  return homey?.settings?.get(STREAM_5000_AGGREGATE_PAIRING_SETTING) === true;
}

/** New pairing only: not a runtime availability switch or Energy migration. */
export function requireStream5000PairingAccess(role: Stream5000PairingRole, homey: any): void {
  if (role === 'unit') return;
  if (role !== 'system') throw new Error('Unsupported STREAM 5000 pairing role.');
  if (!isStream5000AggregatePairingEnabled(homey)) throw new Error(streamPairingHint(homey, 'disabled'));
}
