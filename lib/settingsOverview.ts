import { receiptSummary } from './receiptSummary';
import {
  counterVisibility, displayName, projectSystems, type SettingsInventory,
} from './settingsSystems';

// Owner-facing projection. No discovery, transport, raw identifiers or account settings.
const ids = [
  'stream', 'stream_unit', 'stream_5000_system', 'stream_5000_unit', 'stream_ac5000',
  'stream_solar', 'stream_5000_solar', 'smartmeter', 'smartmeter_dual_ct_energy',
  'smartmeter_dual_ct_preview', 'stream_micro', 'stream_socket',
];

export function settingsOverview(homey: any) {
  const version = homey.manifest?.version ?? homey.app?.manifest?.version;
  let partial = false;
  const incomplete = () => {
    partial = true;
  };
  const inventory: SettingsInventory = [];
  const now = Date.now();
  const devices: Record<string, unknown>[] = [];
  for (const driver of ids) {
    try {
      const rows = homey.drivers.getDriver(driver).getDevices();
      if (!Array.isArray(rows)) throw Error('missing');
      if (rows.length > 64) partial = true;
      for (const device of rows.slice(0, 64)) {
        const row: Record<string, unknown> = { driver };
        devices.push(row);
        inventory.push({ device, row });
        try {
          const counters = counterVisibility(driver, device, () => {
            row.counterReadError = true;
            incomplete();
          });
          if (counters) row.counters = counters;
          if (counters || ['stream_unit', 'stream_5000_unit', 'stream_ac5000', 'stream_socket'].includes(driver)) {
            const label = displayName(device);
            if (label) row.label = label;
          }
        } catch {
          partial = true;
        }
        try {
          const available = device.getAvailable();
          row.available = typeof available === 'boolean' ? available : null;
          if (driver === 'smartmeter' || driver === 'smartmeter_dual_ct_energy') {
            const role = device.getSetting('property_meter_role');
            row.role = ['included', 'not_included'].includes(role) ? role : 'unreviewed';
          }
          if (driver === 'smartmeter_dual_ct_energy' && available === true) {
            const source = device.settingsMeterSource?.(now);
            if (source === 'direct' || source === 'linked') row.source = source;
          }
          if (driver === 'stream_5000_system') {
            const flag = (key: string) => {
              const value = device.getSetting(key);
              return typeof value === 'boolean' ? value : null;
            };
            row.local = flag('local_monitoring_enabled');
            row.cloudOnly = flag('local_widget_cloud_only');
            row.preview = flag('local_power_preview');
            row.reserve = flag('reserve_request_enabled');
            const practice = device.simulationAvailable?.();
            row.practice = typeof practice === 'boolean' ? practice && row.available === true && row.preview === true : null;
            row.comparison = row.local && row.available ? receiptSummary(device) : null;
          }
        } catch {
          partial = true;
        }
      }
    } catch {
      partial = true;
    }
  }
  projectSystems(inventory, now, incomplete);
  if (partial) {
    // The missing row might be a second contributor. Show evidence independently.
    for (const device of devices) {
      delete device.solarIndex;
      delete device.meterIndex;
    }
  }
  return {
    version: typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version : null,
    devices,
    partial,
  };
}
