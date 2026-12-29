import { stream5000ConfigurationSnapshot, type Stream5000Task } from './stream5000Configuration';
import { projectChecks } from './settingsChecks';
import { safeVersion } from './streamCompatibility';
import { localLifetimeMs } from './stream5000Continuity';
import { stream5000ModelFromSn } from './stream5000Models';

const battery = ['meter_power.charged', 'meter_power.discharged'];
const grid = ['meter_power.imported', 'meter_power.exported'];
const solar = ['meter_power'];
const expected: Record<string, string[]> = {
  stream: battery,
  stream_5000_system: battery,
  smartmeter: grid,
  smartmeter_dual_ct_energy: grid,
  stream_solar: solar,
  stream_5000_solar: solar,
  stream_micro: solar,
};

export function counterVisibility(driver: string, device: any, incomplete: () => void) {
  const keys = expected[driver];
  if (!keys || typeof device.getCapabilityValue !== 'function') return undefined;
  const present = keys.filter((key) => {
    try {
      if (device.hasCapability?.(key) === false) return false;
      const value = device.getCapabilityValue(key);
      return Number.isFinite(value) && value >= 0;
    } catch {
      incomplete();
      return false;
    }
  }).length;
  return { expected: keys.length, present };
}

// Names are for the private settings page only. Do not use them to join systems.
export function displayName(device: any) {
  const name = device.getName?.();
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)
    || /[<>@]|[a-z0-9]{12,}|(?:\d{1,3}\.){3}\d{1,3}/i.test(name)) return undefined;
  return name.trim();
}

const readings = [
  ['systemBatteryW', 'measure_power'], ['systemSoc', 'measure_battery'],
  ['systemGridW', 'measure_power.grid'], ['systemPvW', 'measure_power.pv'], ['systemLoadW', 'measure_power.load'],
] as const;

function sources(device: any, localFirst: boolean, available: boolean) {
  const fields: Record<string, { source: string; ageSec: number | null }> = {};
  if (localFirst) {
    // Match the Energy Flow diagram. Never use a comparison reference as a selected reading.
    const view = device.getLocalMonitoring?.();
    for (const [key] of readings) {
      const item = view?.readings?.[key];
      if (!item || !['app', 'cloud', 'local', 'solar'].includes(item.source)
        || (item.source === 'solar' && key !== 'systemPvW') || (item.source === 'local' && key === 'systemLoadW')
        || !Number.isFinite(item.value) || !Number.isSafeInteger(item.validMs) || item.validMs <= 0
        || !Number.isSafeInteger(item.ageSec) || item.ageSec < 0) continue;
      const lifetime = item.source === 'local' ? localLifetimeMs : 30000;
      if (item.ageSec * 1000 + item.validMs > lifetime) continue;
      fields[key] = { source: item.source, ageSec: item.ageSec };
    }
    const status = ['ready', 'waiting', 'unavailable', 'discovery', 'busy', 'scope', 'identity'].includes(view?.status)
      ? view.status : null;
    return { fields, status };
  }
  if (available) {
    const diag = device.getReadingDiagnostics?.();
    for (const [key, cap] of readings) {
      const item = diag?.[cap];
      if (item?.stale !== false || device.hasCapability?.(cap) === false
        || !Number.isFinite(device.getCapabilityValue(cap))) continue;
      fields[key] = {
        source: 'cloud', ageSec: Number.isSafeInteger(item.ageSec) && item.ageSec >= 0 ? item.ageSec : null,
      };
    }
  }
  return { fields, status: null };
}

function schedule(task: Stream5000Task) {
  const {
    startMinute, endMinute, chargeW, dischargeW,
  } = task;
  return {
    startMinute, endMinute, chargeW, dischargeW,
  };
}

// The underlying allowlist also checks units, ranges, task bounds and explicit freshness.
export function mainConfiguration(input: any) {
  const settings: Record<string, unknown> = {};
  let oldestSec = 0;
  let expired = false;
  if (input?.scope !== 'subscription_source') return null;
  const rows = stream5000ConfigurationSnapshot(input)?.values as Record<string, any> | undefined;
  if (!rows) return null;
  for (const [field, key] of [
    ['mode', 'mode'], ['backupReserveEnabled', 'reserve'], ['backupReservePct', 'level'],
    ['minDischargeSocPct', 'lower'], ['maxChargeSocPct', 'upper'], ['maxGridInputW', 'input'],
    ['maxGridOutputW', 'output'], ['tasks', 'tasks'],
  ]) {
    const row = rows[field];
    if (!row || row.value == null) continue;
    if (row.stale !== false) {
      expired = true; continue;
    }
    if (field === 'tasks') {
      settings.tasks = row.value.filter((task: Stream5000Task) => task.enabled).map(schedule);
    } else settings[key] = row.value;
    oldestSec = Math.max(oldestSec, row.ageSec);
  }
  return { settings, oldestSec, expired };
}

function originalSettings(device: any) {
  const diag = device.getReadingDiagnostics?.();
  const settings: Record<string, unknown> = {};
  for (const [cap, key] of [
    ['operating_mode', 'mode'], ['backup_reserve_soc', 'level'], ['charge_limit', 'upper'], ['discharge_limit', 'lower'],
  ]) {
    if (diag?.[cap]?.stale !== false || device.hasCapability?.(cap) === false) continue;
    const value = device.getCapabilityValue(cap);
    if (key === 'mode' ? ['self_powered', 'ai', 'scheduled', 'tou'].includes(value)
      : Number.isSafeInteger(value) && value >= 0 && value <= 100) settings[key] = value;
  }
  return { settings };
}

type Row = Record<string, any>;
type Binding = { main: string; anchor: string; configuration?: unknown; firmware?: string; packs?: number; packCheck?: unknown };
export type SettingsInventory = { row: Row; device: any }[];

// Only this function sees the private join keys. Never attach them or a raw report to a row.
export function projectSystems(inventory: SettingsInventory, now: number, incomplete: () => void) {
  const mains = new Map<Row, string>();
  const monitors: Binding[] = [];
  const batteries: { row: Row; binding: Binding }[] = [];
  for (const { row, device } of inventory) {
    try {
      if (row.driver === 'stream') {
        const reporter = row.available === true && device.energyReporter?.(now);
        if (reporter) {
          mains.set(row, reporter);
          row.link = 'main';
          row.config = originalSettings(device);
        }
        row.widget = sources(device, false, row.available === true);
      } else if (row.driver === 'stream_5000_system') {
        if (typeof device.getCapabilityValue === 'function') {
          row.widget = sources(device, row.local === true && row.cloudOnly !== true, row.available === true);
        }
        const binding = row.available === true && device.settingsEvidence?.(now);
        if (binding?.main && binding.anchor) batteries.push({ row, binding });
      } else if (['stream_5000_unit', 'stream_ac5000'].includes(row.driver) && row.available === true) {
        const binding = device.settingsEvidence?.(now);
        if (binding?.main && binding.anchor) monitors.push(binding);
      }
    } catch {
      incomplete();
    }
  }
  for (const { row, binding } of batteries) {
    try {
      const { main, anchor, firmware } = binding;
      const model = stream5000ModelFromSn(main);
      if (!model || !stream5000ModelFromSn(anchor)) continue;
      if (batteries.some((entry) => entry.row !== row && (entry.binding.main === main || entry.binding.anchor === anchor
        || entry.binding.anchor === main || entry.binding.main === anchor))
        || monitors.some((m) => (m.anchor === main || m.anchor === anchor) && m.main !== main)) {
        row.conflict = true;
        delete row.widget;
        continue;
      }
      row.link = main === anchor ? 'main' : 'member';
      mains.set(row, main);
      row.model = model.name;
      if (Number.isInteger(binding.packs) && binding.packs! >= 0 && binding.packs! <= 3 && safeVersion(firmware)) {
        row.packs = binding.packs;
        if (binding.packCheck) row.packCheck = binding.packCheck;
      }
      row.config = mainConfiguration(binding.configuration);
      if (safeVersion(firmware)) row.firmware = firmware;
      row.monitors = monitors.filter((m) => m.main === main && stream5000ModelFromSn(m.anchor)
        && monitors.filter((other) => other.anchor === m.anchor).length === 1)
        .map((m) => ({ role: m.anchor === main ? 'main' : 'member', model: stream5000ModelFromSn(m.anchor)!.name }));
    } catch {
      incomplete();
    }
  }
  for (const [row, main] of mains) {
    if ([...mains.values()].filter((key) => key === main).length > 1) {
      row.conflict = true;
      delete row.widget;
      delete row.link;
      delete row.config;
    }
  }
  projectChecks(inventory, mains, now, incomplete);
}
