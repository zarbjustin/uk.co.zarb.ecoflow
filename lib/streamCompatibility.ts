import type { LocalSupportRow } from './stream5000LocalComparison';
import { stream5000ModelFromSn } from './stream5000Models';

const common = ['role', 'firmware', 'soc', 'battery', 'grid', 'load', 'pv', 'charged', 'discharged',
  'generated', 'imported', 'exported', 'consumed', 'packs', 'pack1', 'pack2', 'pack3'];
const inputs = ['input1', 'input2', 'input3', 'input4'];
const states = ['read', 'unsupported', 'unavailable', 'invalid', 'untested', 'readable', 'unverified'] as const;
const errors = ['discovery', 'busy', 'identity', 'invalid', 'timeout', 'protocol', 'unavailable'] as const;
type Check = { rows?: LocalSupportRow[]; showSystem?: boolean; stopped?: string; error?: string };

export function safeVersion(v: unknown) {
  return typeof v === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(v)
    && v.split('.').every((n) => Number(n) <= 255) && !['0.0.0.0', '255.255.255.255'].includes(v) ? v : undefined;
}

// Only the existing explicit Repair check feeds this report. No discovery,
// new offsets or client-supplied register names. No bytes, readings or group.
export function classifySupport(sn: string, check: Check) {
  if (typeof sn !== 'string' || !/^[A-Z0-9]{8,16}$/.test(sn)) return undefined;
  const model = stream5000ModelFromSn(sn)?.telemetryAdapter;
  if (!model) return undefined;
  const fields: Record<string, string> = {};
  const rows = Array.isArray(check.rows) ? check.rows : [];
  const row = (key: string) => {
    const items = rows.filter((r) => r?.key === key);
    return items.length === 1 ? items[0] : undefined;
  };
  for (const key of [...common, ...(model === 'es21' ? inputs : [])]) {
    const item = row(key);
    fields[key] = item && states.includes(item.status) ? item.status : 'untested';
  }
  const role = fields.role === 'read' ? row('role')?.value : null;
  const firmware = fields.firmware === 'read' ? safeVersion(row('firmware')?.value) : undefined;
  if (!firmware && fields.firmware === 'read') fields.firmware = 'invalid';
  const fault = errors.find((v) => v === check.error || v === check.stopped);
  let knownRole = 'unknown';
  if (role === 'member' || (role === 'main' && check.showSystem === true)) knownRole = role;
  return {
    schema: 1,
    model,
    connection: 'modbus',
    firmware,
    role: knownRole,
    status: fault || (rows.length ? 'checked' : 'untested'),
    fields,
  };
}

type Result = ReturnType<typeof classifySupport>;
const cache = new WeakMap<object, { report: Result; at: number }>();

export function rememberSupport(device: object, sn: string, check: Check, at = Date.now()) {
  cache.set(device, { report: classifySupport(sn, check), at });
}

export function supportSnapshot(device: object, now: number, currentFirmware?: string) {
  const saved = cache.get(device);
  if (!saved?.report) return undefined;
  const { report, at } = saved;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(at) || now < at || now - at >= 300000
    || (currentFirmware && currentFirmware !== report.firmware)) {
    return {
      schema: 1, model: report.model, connection: 'modbus', status: 'expired',
    };
  }
  return { ...report, fields: { ...report.fields } };
}
