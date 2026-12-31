import { createHash } from 'crypto';
import { createConnection, isIPv4, Socket } from 'net';
import type { LinkedPollTiming } from './linkedPollTiming';
import type { WirePhase } from './recoveryTiming';
import type { Report, ReportField } from './stream5000Monitoring';
import { SYSTEM_POWER_SANITY_MAX_W } from './streamAc5000Mapping';
import { isSupportedStream5000Sn } from './stream5000Models';

// Offsets, base address and high-word-first encoding from EcoFlow's official
// HA register schema and Modbus client at 7744eb167c07ed25a1b371835c894d505a47af5b.
// The existing quick comparison and daylight endpoint retain their exact read sets.
const reads = [{ offset: 3, words: 8 }, { offset: 0x0208, words: 7 }, { offset: 0x08d0, words: 2 }] as const;
const addressBase = 40001;
const unit = 1;

export type LocalReading = {
  systemSoc: number | null; systemBatteryW: number | null; systemGridW: number | null;
  systemPvW: number | null; receivedAt: number; solarKwh?: number | null; totalReceivedAt?: number;
};

export function boundedWatts(value: unknown, signed = true): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= SYSTEM_POWER_SANITY_MAX_W
    && (signed || value >= 0) ? value : null;
}

function privateAddress(value: unknown): value is string {
  if (typeof value !== 'string' || !isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

type Endpoint = { host: string; port: number };
type Service = { address?: unknown; port?: unknown; txt?: { serial?: unknown } };

/** Resolve only the paired unit. Homey can return the SRV port as a string. */
export function discoveredBatteryEndpoint(service: Service | undefined, serial: string): Endpoint {
  if (!service || typeof service.txt?.serial !== 'string'
    || service.txt.serial.toUpperCase() !== serial || !privateAddress(service.address)) throw Error('discovery');
  const rawPort = service.port;
  const port = typeof rawPort === 'string' && /^[0-9]{1,5}$/.test(rawPort) ? Number(rawPort) : rawPort;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('discovery');
  return { host: service.address, port };
}

type Connect = (options: Endpoint) => Socket;
type Read = { readonly offset: number; readonly words: number; readonly recheckRoute?: boolean; readonly parts?: readonly Read[] };
type Response = { data: Buffer; receivedAt: number } | 'unsupported' | 'unavailable';
type Stop = 'timeout' | 'unavailable' | 'protocol' | 'busy';
export type GroupCheck = (groupKey: string) => boolean;
type OpeningCheck = (roleReply: Response, groupReply: Response) => 'scope' | 'unavailable' | undefined;
type Result = { replies: Response[]; stopped?: Stop; split?: boolean };

// The event loop may dispatch a queued socket event before the timeout callback.
// Check both clocks so a suspended process or wall clock adjustment cannot revive it.
export function readDeadline(limitMs: number) {
  const wall = Date.now();
  const mono = performance.now();
  return () => {
    const elapsed = Date.now() - wall;
    return elapsed < 0 || elapsed >= limitMs || performance.now() - mono >= limitMs;
  };
}

// The linked member/main/member read has one shared abort signal. A late
// socket callback can beat the group timer, even when its own socket is new.
// Keep the earlier boundary on every leg without exposing any mutable budget.
const groupDeadlines = new WeakMap<AbortSignal, ReturnType<typeof readDeadline>>();

const profilers = new WeakMap<AbortSignal, LinkedPollTiming>();

export function groupReadDeadline(signal: AbortSignal, limitMs: number, timing?: LinkedPollTiming) {
  const existing = groupDeadlines.get(signal);
  if (existing) return existing;
  const expired = readDeadline(limitMs);
  groupDeadlines.set(signal, expired);
  if (timing) profilers.set(signal, timing);
  return expired;
}

/** Only the fixed plans in this module can reach the wire. D1 is always first. */
async function readPaired(host: unknown, expectedSerial: string, connect: Connect, port: number,
  requested: readonly Read[], diagnostic: boolean, signal?: AbortSignal,
  opening?: OpeningCheck): Promise<Result> {
  if (signal?.aborted) throw Error('cancelled');
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !privateAddress(host) || typeof expectedSerial !== 'string'
    || !/^[A-Z0-9]{8,16}$/.test(expectedSerial) || !isSupportedStream5000Sn(expectedSerial)) throw Error('invalid');
  return new Promise((resolve, reject) => {
    const limitMs = diagnostic ? 8000 : 4000;
    const socketExpired = readDeadline(limitMs);
    const groupExpired = signal && groupDeadlines.get(signal);
    const expired = () => socketExpired() || groupExpired?.();
    if (expired()) throw Error('timeout');
    const timing = signal && profilers.get(signal);
    let phase: WirePhase | undefined = 'connect';
    let wall = Date.now();
    let monotonic = performance.now();
    const settle = (outcome: 'ok' | 'failed' | 'timeout' | 'exception') => {
      if (!phase || !timing) return;
      const elapsed = Math.max(Date.now() - wall, Math.round(performance.now() - monotonic));
      timing.recordRequest(phase, elapsed, outcome);
      phase = undefined;
    };
    const socket = connect({ host, port });
    const plan = [...requested];
    const replies: Response[] = [];
    let split = false;
    let step = 0;
    let done = false;
    let buffer = Buffer.alloc(0);
    let deadline: NodeJS.Timeout;
    let cancel: () => void;
    const finish = (reason?: Stop | 'identity' | 'scope') => {
      if (done) return;
      done = true;
      if (reason === 'timeout' || (reason === 'unavailable' && expired())) settle('timeout');
      else settle(reason ? 'failed' : 'ok');
      signal?.removeEventListener('abort', cancel);
      clearTimeout(deadline);
      socket.destroy();
      if (!reason) resolve({ replies, split });
      else if (!diagnostic || !step || reason === 'identity' || reason === 'protocol' || reason === 'scope') reject(Error(reason));
      else resolve({ replies, stopped: reason });
    };
    cancel = () => finish('unavailable');
    signal?.addEventListener('abort', cancel, { once: true });
    deadline = setTimeout(() => finish('timeout'), limitMs);
    const request = () => {
      if (done) return;
      if (expired()) {
        finish('timeout'); return;
      }
      const block: Read = step === 0 ? reads[0] : plan[step - 1];
      const frame = Buffer.from([0, step + 1, 0, 0, 0, 6, unit, 3, 0, 0, 0, block.words]);
      frame.writeUInt16BE(addressBase + block.offset, 8);
      if (timing) {
        if (step === 0) phase = 'identity';
        else if (step <= 2) phase = 'verify';
        else if (step >= plan.length - 1) phase = 'recheck';
        else phase = block.parts ? 'grouped' : 'individual';
        wall = Date.now();
        monotonic = performance.now();
      }
      try {
        socket.write(frame);
      } catch {
        finish('unavailable');
      }
    };
    socket.once('connect', () => {
      if (done) return;
      settle(expired() ? 'timeout' : 'ok');
      request();
    });
    socket.on('error', () => finish('unavailable'));
    socket.once('close', () => finish('unavailable'));
    socket.on('data', (chunk: Buffer) => {
      if (done) return;
      if (expired()) {
        finish('timeout'); return;
      }
      const block: Read = step === 0 ? reads[0] : plan[step - 1];
      const bytes = block.words * 2;
      if (buffer.length + chunk.length > bytes + 9) {
        finish('protocol'); return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 8) return;
      if (buffer.readUInt16BE(0) !== step + 1 || buffer.readUInt16BE(2) !== 0 || buffer[6] !== unit) {
        finish('protocol'); return;
      }
      if (diagnostic && buffer[7] === 0x83) {
        if (buffer.readUInt16BE(4) !== 3 || buffer.length > 9) {
          finish('protocol'); return;
        }
        if (buffer.length < 9) return;
        settle('exception');
        const exception = buffer[8];
        if (exception === 6) {
          finish('busy'); return;
        }
        if (!step || (exception !== 2 && exception !== 3)) {
          finish('unavailable'); return;
        }
        if (block.parts) {
          // Some firmware rejects a range while serving its individual fields.
          // Stay on this verified socket with the original deadline and unique transaction IDs.
          plan.splice(step, 0, ...block.parts);
          split = true;
        } else {
          // Only an illegal address establishes this exact read was unsupported.
          replies.push(exception === 2 ? 'unsupported' : 'unavailable');
        }
      } else {
        if (buffer.readUInt16BE(4) !== bytes + 3 || buffer[7] !== 3) {
          finish('protocol'); return;
        }
        if (buffer.length < bytes + 9) return;
        if (buffer[8] !== bytes) {
          finish('protocol'); return;
        }
        if (step === 0) {
          if (buffer.toString('latin1', 9).replace(/\0+$/, '') !== expectedSerial) {
            finish('identity'); return;
          }
        } else if (block.parts) {
          const receivedAt = Date.now();
          for (const field of block.parts) {
            const from = 9 + (field.offset - block.offset) * 2;
            replies.push({ data: buffer.subarray(from, from + field.words * 2), receivedAt });
          }
        } else {
          replies.push({ data: buffer.subarray(9), receivedAt: Date.now() });
        }
      }
      settle('ok');
      // Scoped plans start with role and group. Check them on this socket
      // before requesting any system fields, including the selector and target.
      // For on-demand control fields also re-evaluate local routing before
      // each request. This does not add any reads or replace the closing bracket.
      if (opening && (step === 2 || plan[step]?.recheckRoute)) {
        try {
          const issue = opening(replies[0], replies[1]);
          if (issue) {
            finish(issue); return;
          }
        } catch {
          finish('scope'); return;
        }
      }
      if (step === plan.length) {
        finish(); return;
      }
      step++;
      buffer = Buffer.alloc(0);
      request();
    });
  });
}

function boundedTotal(total: number): number | null {
  // Even 100 kW continuously for a century is below this ceiling.
  return Number.isFinite(total) && total >= 0 && total < 100000000 ? total : null;
}

/** Preserve the original two/three requests and their individual receipt times. */
export async function readLocalStream5000(host: unknown, expectedSerial: string,
  connect: Connect = createConnection, port = 502, withTotal = false): Promise<LocalReading> {
  const plan = withTotal === true ? [reads[1], reads[2]] : [reads[1]];
  const { replies: [sample, total] } = await readPaired(host, expectedSerial, connect, port, plan, false);
  if (typeof sample !== 'object') throw Error('unavailable');
  const soc = sample.data.readUInt16BE(12);
  const reading: LocalReading = {
    systemGridW: boundedWatts(sample.data.readFloatBE(0)),
    systemPvW: boundedWatts(sample.data.readFloatBE(4), false),
    systemBatteryW: boundedWatts(sample.data.readFloatBE(8)),
    systemSoc: soc <= 100 ? soc : null,
    receivedAt: sample.receivedAt,
  };
  if (typeof total === 'object') {
    reading.solarKwh = boundedTotal(total.data.readFloatBE(0));
    reading.totalReceivedAt = total.receivedAt;
  }
  return reading;
}

// EcoFlow Local API and ha-ecoflow-official registers_schema.py, D1/D2/D4 and S2/S4.
// One read per field so a missing address cannot hide its neighbours.
type Point = Read & {
  key: string; unit?: 'W' | 'kWh' | '%'; system?: boolean;
  decode: (bytes: Buffer) => string | number | null;
};
const role: Point = {
  key: 'role',
  offset: 0x1001,
  words: 1,
  decode: (b) => ['member', 'main'][b.readUInt16BE()] ?? null,
};
const group: Point = {
  key: 'group',
  offset: 0x1004,
  words: 2,
  decode: (b) => {
    const n = b.readUInt32BE();
    return n && n !== 0xffffffff ? n : null;
  },
};
const percentage = (b: Buffer) => (b.readUInt16BE() <= 100 ? b.readUInt16BE() : null);
const power = (key: string, offset: number, signed: boolean, system = true): Point => ({
  key, offset, words: 2, unit: 'W', system, decode: (b) => boundedWatts(b.readFloatBE(), signed),
});
const counter = (key: string, offset: number): Point => ({
  key, offset, words: 2, unit: 'kWh', system: true, decode: (b) => boundedTotal(b.readFloatBE()),
});
const packCount: Point = {
  key: 'packs',
  offset: 0x0820,
  words: 1,
  decode: (b) => (b.readUInt16BE() <= 3 ? b.readUInt16BE() : null),
};
const points: readonly Point[] = [
  {
    key: 'firmware',
    offset: 0x000b,
    words: 2,
    decode: (b) => (b.readUInt32BE() && b.readUInt32BE() !== 0xffffffff ? [...b].join('.') : null),
  },
  role, group,
  {
    key: 'soc', offset: 0x020e, words: 1, unit: '%', system: true, decode: percentage,
  },
  power('battery', 0x020c, true), power('grid', 0x0208, true),
  power('load', 0x0206, false), power('pv', 0x020a, false),
  counter('charged', 0x08b0), counter('discharged', 0x08c0),
  counter('imported', 0x0870), counter('exported', 0x0880),
  counter('generated', 0x08d0), counter('consumed', 0x1200),
  packCount,
  ...[1, 2, 3].map((n): Point => ({
    key: `pack${n}`, offset: 0x0820 + n, words: 1, unit: '%', decode: percentage,
  })),
];
const inputs = [1, 2, 3, 4].map((n) => power(`input${n}`, 0x2102 + 2 * n, false, false));

// Classify rejected consumption without retaining or displaying the raw float.
function rejectedLoad(data: Buffer) {
  const watts = data.readFloatBE();
  if (!Number.isFinite(watts)) return 'nonFinite' as const;
  return watts < 0 ? 'negative' as const : 'aboveRange' as const;
}

export type LocalSupportRow = {
  key: string; status: 'read' | 'unsupported' | 'unavailable' | 'invalid' | 'untested' | 'readable' | 'unverified';
  loadReason?: ReturnType<typeof rejectedLoad>;
  value?: string | number; unit?: Point['unit'];
};

/** Standalone diagnostics only. Never publish a member's echo as another system. */
export async function checkLocalStream5000(host: unknown, expectedSerial: string,
  connect: Connect = createConnection, port = 502) {
  const list = typeof expectedSerial === 'string' && expectedSerial.startsWith('ES21') ? [...points, ...inputs] : points;
  const { replies, stopped } = await readPaired(host, expectedSerial, connect, port, [...list, role, group], true);
  const decode = (p: Point, i: number) => {
    const r = replies[i];
    return typeof r === 'object' ? p.decode(r.data) : null;
  };
  const firstRole = decode(role, list.indexOf(role));
  const firstGroup = decode(group, list.indexOf(group));
  const stableRole = firstRole !== null && firstRole === decode(role, list.length);
  const stableGroup = firstGroup !== null && firstGroup === decode(group, list.length + 1);
  const showSystem = stableRole && stableGroup && firstRole === 'main';
  const packs = decode(packCount, list.indexOf(packCount));
  const rows: LocalSupportRow[] = [];
  for (const [i, point] of list.entries()) {
    const { key, unit: symbol } = point;
    const reply = replies[i];
    const value = decode(point, i);
    if (/^pack[1-3]$/.test(key) && (typeof packs !== 'number' || Number(key.slice(-1)) > packs)) continue;
    if (typeof reply !== 'object') rows.push({ key, status: reply ?? 'untested' });
    else if (key === 'load' && showSystem) {
      rows.push(value === null ? { key, status: 'invalid', loadReason: rejectedLoad(reply.data) }
        : { key, status: 'unverified' });
    } else if (value === null) rows.push({ key, status: 'invalid' });
    else if (point === group) rows.push({ key, status: stableGroup ? 'readable' : 'unavailable' });
    else if (point === role && !stableRole) rows.push({ key, status: 'unavailable' });
    else if (point.system && !showSystem) rows.push({ key, status: 'readable' });
    else {
      rows.push({
        key, status: 'read', value, unit: symbol,
      });
    }
  }
  return {
    rows, showSystem, stopped, receivedAt: Date.now(),
  };
}

// The continuous reader deliberately omits totals, pack data and the unqualified load point.
// A member may verify membership but must never supply system values.
const liveKeys: Readonly<Record<string, ReportField>> = {
  soc: 'systemSoc', battery: 'systemBatteryW', grid: 'systemGridW', pv: 'systemPvW',
};
const livePoints = points.filter((p) => Object.prototype.hasOwnProperty.call(liveKeys, p.key));

// Only the continuous main reader batches the existing 40521–40527 span.
// Settings, counters and explicit support checks keep their separate read plans.
const liveBlock = { ...reads[1], parts: livePoints };
export type LocalPollPlan = { individual: boolean };

const groupDigest = (id: number | string) => createHash('sha256').update(String(id)).digest('hex');

async function readScoped(host: unknown, expectedSerial: string, signal: AbortSignal, connect: Connect,
  port: number, memberOnly: boolean, selected: readonly Point[], poll?: LocalPollPlan, accepts?: GroupCheck) {
  const plan = [role, group, ...selected, role, group];
  const wire = selected === livePoints && poll && !poll.individual ? [role, group, liveBlock, role, group] : plan;
  const expected = memberOnly ? 'member' : 'main';
  const opening: OpeningCheck = (unitRole, link) => {
    if (typeof unitRole === 'object' && role.decode(unitRole.data) !== expected) return 'scope';
    if (typeof link !== 'object') return 'unavailable';
    const id = group.decode(link.data);
    if (!id) return 'scope';
    if (typeof unitRole !== 'object') return 'unavailable';
    return accepts && !accepts(groupDigest(id)) ? 'scope' : undefined;
  };
  const { replies, stopped, split } = await readPaired(host, expectedSerial, connect, port, wire, true, signal, opening);
  if (signal.aborted || stopped || replies.length !== plan.length) throw Error(stopped ?? 'unavailable');
  const values = plan.map((p, i) => {
    const r = replies[i];
    return typeof r === 'object' ? p.decode(r.data) : null;
  });
  const last = values.length - 2;
  for (const i of [0, last]) {
    if ((typeof replies[i] === 'object' && values[i] !== expected)
      || (typeof replies[i + 1] === 'object' && !values[i + 1])) throw Error('scope');
  }
  // An exception is missing evidence, never permission to reuse cached fields
  // and never evidence of a different main. Discard the cycle and back off.
  if (values[1] && values[last + 1] && values[1] !== values[last + 1]) throw Error('scope');
  if (!values[0] || !values[1] || !values[last] || !values[last + 1]) throw Error('unavailable');
  if (split && poll) poll.individual = true;
  return {
    groupKey: groupDigest(values[1]),
    items: selected.map((point, i) => {
      const reply = replies[i + 2];
      return {
        key: point.key,
        value: values[i + 2],
        receivedAt: typeof reply === 'object' ? reply.receivedAt : null,
        missing: typeof reply === 'object' ? undefined : reply,
        loadReason: point.key === 'load' && typeof reply === 'object' && values[i + 2] === null
          ? rejectedLoad(reply.data) : undefined,
      };
    }),
  };
}

export async function readLocalMonitor(host: unknown, expectedSerial: string, signal: AbortSignal,
  connect: Connect = createConnection, port = 502, memberOnly = false, poll?: LocalPollPlan, accepts?: GroupCheck) {
  const selected = memberOnly ? [] : livePoints;
  const { items, groupKey } = await readScoped(host, expectedSerial, signal, connect, port, memberOnly, selected, poll, accepts);
  const fields: Report = {};
  for (const { key, value, receivedAt } of items) {
    if (receivedAt !== null && typeof value === 'number') fields[liveKeys[key]] = { value, receivedAt };
  }
  if (!memberOnly && !Object.keys(fields).length) throw Error('unavailable');
  return { fields, groupKey };
}

export const counterNames = ['charged', 'discharged', 'imported', 'exported', 'generated', 'consumed'] as const;
export type CounterName = typeof counterNames[number];
export type NativeCounters = Partial<Record<CounterName, { kWh: number; at: number }>>;
const firmware = points.find((p) => p.key === 'firmware')!;
const totals = counterNames.map((name) => points.find((p) => p.key === name)!);

// Separate explicit diagnostic plan. The two capability words are unsigned watts,
// not floats, commanded power or remaining energy. Never read through to a target.
const capability = (key: string, offset: number): Point => ({
  key, offset, words: 1, unit: 'W', decode: (b) => (b.readUInt16BE() === 0xffff ? null : b.readUInt16BE()),
});
const limit = (key: string, offset: number): Point => ({
  key, offset, words: 2, unit: 'W', decode: (b) => boundedWatts(b.readUInt32BE(), false),
});
const level = (key: string, offset: number): Point => ({
  key, offset, words: 1, unit: '%', decode: percentage,
});
const connection: Point = {
  key: 'connection', offset: 0x2400, words: 1, decode: (b) => ['offGrid', 'onGrid'][b.readUInt16BE()] ?? null,
};
const limits: readonly Point[] = [
  connection,
  capability('availableCharge', 0x1400), capability('availableDischarge', 0x1401),
  limit('chargeLimit', 0x1600), limit('dischargeLimit', 0x1602),
  level('floor', 0x2200), level('ceiling', 0x2201), level('reserve', 0x0217),
  // The grid port lists output first. The property meter lists input first.
  limit('portInput', 0x160e), limit('portOutput', 0x160c),
  limit('meterInput', 0x1604), limit('meterOutput', 0x1606),
];

export async function readLocalLimits(host: unknown, expectedSerial: string, signal: AbortSignal,
  connect: Connect = createConnection, port = 502, accepts?: GroupCheck) {
  const { items, groupKey } = await readScoped(host, expectedSerial, signal, connect, port, false,
    [firmware, ...limits, firmware], undefined, accepts);
  const version = items[0].value;
  if (typeof version !== 'string' || version !== items[items.length - 1].value) throw Error('scope');
  const floor = items.find((p) => p.key === 'floor')?.value;
  const ceiling = items.find((p) => p.key === 'ceiling')?.value;
  const inverted = typeof floor === 'number' && typeof ceiling === 'number' && floor > ceiling;
  const rows = limits.map(({ key, unit: symbol }, i): LocalSupportRow => {
    const { value, missing } = items[i + 1];
    if (missing) return { key, status: missing };
    if (value === null || (inverted && (key === 'floor' || key === 'ceiling'))) return { key, status: 'invalid' };
    return {
      key, status: 'read', value, unit: symbol,
    };
  });
  return { groupKey, version, rows };
}

/** Explicit Repair action only. A changed firmware invalidates the interval. */
export async function readLocalCounters(host: unknown, expectedSerial: string, signal: AbortSignal,
  connect: Connect = createConnection, port = 502, accepts?: GroupCheck) {
  const { items, groupKey } = await readScoped(host, expectedSerial, signal, connect, port, false,
    [firmware, ...totals, firmware], undefined, accepts);
  const version = items[0].value;
  if (typeof version !== 'string' || version !== items[items.length - 1].value) throw Error('scope');
  const counters: NativeCounters = {};
  for (const [i, name] of counterNames.entries()) {
    const { value, receivedAt } = items[i + 1];
    if (typeof value === 'number' && receivedAt !== null) counters[name] = { kWh: value, at: receivedAt };
  }
  if (!counters.charged && !counters.discharged) throw Error('unavailable');
  return { groupKey, version, counters };
}

// On-demand preview only. Never poll targets or access the write-only heartbeat.
// Keep each field independent, using the same verified main and single socket.
const controlPoint = (key: string): Point => ({
  key, offset: 0x1610, words: 1, recheckRoute: true, decode: (b) => b.readUInt16BE(),
});

// Separate on-demand FC03 diagnostic. A retained signed target can exist even
// with no point selected. Never use it as actual watts, ownership or consent.
const batteryTarget: Point = {
  key: 'batteryTarget', offset: 0x1611, words: 1, recheckRoute: true, unit: 'W', decode: (b) => b.readInt16BE(),
};
export async function readControlState(host: unknown, expectedSerial: string, signal: AbortSignal,
  connect: Connect = createConnection, port = 502, accepts?: GroupCheck) {
  const at = Date.now();
  const fields = [firmware, controlPoint('point'), batteryTarget, batteryTarget, controlPoint('pointAfter'), firmware];
  const { items, groupKey } = await readScoped(host, expectedSerial, signal, connect, port, false, fields, undefined, accepts);
  const [version, point, target, after, endPoint, endVersion] = items.map((item) => item.value);
  const last = Date.now();
  if (typeof version !== 'string' || version !== endVersion || typeof point !== 'number' || point !== endPoint
    || typeof target !== 'number' || target !== after || point === 0xffff || target === -32768
    || last < at || last - at > 5000 || signal.aborted) throw Error('unavailable');
  return {
    groupKey, version, point, target, at,
  };
}

const previewFields: readonly Point[] = [
  firmware, controlPoint('point'),
  {
    key: 'faults', offset: 0x0800, words: 1, decode: (b) => b.readUInt16BE(),
  },
  ...limits, // EcoFlow 26160a94 assigns 0x1608 and 0x160a only to DELTA 4.
  ...points.filter((p) => ['battery', 'grid', 'load', 'pv', 'soc'].includes(p.key)),
  controlPoint('pointAfter'), firmware,
];

export async function readPowerSnapshot(host: unknown, expectedSerial: string, signal: AbortSignal,
  connect: Connect = createConnection, port = 502, accepts?: GroupCheck) {
  const at = Date.now();
  const { items, groupKey } = await readScoped(host, expectedSerial, signal, connect, port, false, previewFields, undefined, accepts);
  const version = items[0].value;
  if (typeof version !== 'string' || version !== items[items.length - 1].value) throw Error('scope');
  const values = Object.fromEntries(items.map((field) => [field.key, field.value]));
  // Per-register receipt, not the end of the group check. Preserve why load
  // was withheld without exposing raw frames or promoting it to a live field.
  const receipts = Object.fromEntries(items.map((field) => [field.key, field.receivedAt]));
  receipts.firmwareStart = items[0].receivedAt;
  const load = items.find((field) => field.key === 'load');
  let loadStatus: LocalSupportRow['status'] = load?.missing ?? 'unavailable';
  if (load && !load.missing) loadStatus = load.value === null ? 'invalid' : 'unverified';
  // 40519 has no qualified consumption mapping. A bounded float is still
  // diagnostic only. The preview consumes values without diagnostic metadata.
  values.load = null;
  const invalidKeys = items.filter((field) => field.receivedAt !== null && field.value === null)
    .map((field) => field.key);
  return {
    limitProfile: 'stream134' as const,
    unsupported: items.filter((field) => field.missing === 'unsupported').map((field) => field.key),
    receipts,
    invalidKeys,
    loadStatus,
    loadReason: load?.loadReason,
    groupKey,
    version,
    model: expectedSerial.slice(0, 4),
    at,
    last: Date.now(),
    values,
  };
}

// Optional Repair snapshot. Read-only D2/D4/D5 and S1 fields from the
// 26160a94 STREAM table. No periodic polling, alarm, raw codes or battery SNs.
const countPoint = (key: string, offset: number): Point => ({
  key, offset, words: 1, decode: (b) => (b.readUInt16BE() === 65535 ? null : b.readUInt16BE()),
});
const cellPoint = (key: string, offset: number): Point => ({
  key,
  offset,
  words: 2,
  decode: (b) => {
    const v = b.readFloatBE();
    return v >= -50 && v <= 120 ? v : null;
  },
});
const members = countPoint('members', 0x1000);
const online = countPoint('online', 0x1002);
const healthFields: readonly Point[] = [
  firmware, members, online, countPoint('systemFaults', 0x0800), countPoint('mainErrors', 0x2010),
  connection, cellPoint('coolest', 0x2202), cellPoint('warmest', 0x2204), packCount,
  ...points.filter((p) => /^pack[1-3]$/.test(p.key)),
  ...[1, 2, 3].map((n): Point => ({
    key: `health${n}`, offset: 0x22ff + n, words: 1, decode: percentage,
  })),
  packCount, online, members, firmware,
];

export async function readLocalHealth(host: unknown, expectedSerial: string, signal: AbortSignal,
  connect: Connect = createConnection, port = 502, accepts?: GroupCheck) {
  const { items, groupKey } = await readScoped(host, expectedSerial, signal, connect, port, false, healthFields, undefined, accepts);
  const stable = (key: string) => {
    const fields = items.filter((item) => item.key === key);
    return fields.length && fields.every((item) => item.value === fields[0].value) ? fields[0].value : null;
  };
  const numeric = (key: string) => {
    const value = stable(key);
    return typeof value === 'number' ? value : null;
  };
  const version = stable('firmware');
  if (typeof version !== 'string') throw Error('scope');
  const total = numeric('members');
  const reporting = numeric('online');
  const lo = numeric('coolest');
  const hi = numeric('warmest');
  const range = lo !== null && hi !== null && lo <= hi;
  const n = numeric('packs');
  return {
    groupKey,
    summary: {
      firmware: version,
      expected: total !== null && reporting !== null && reporting >= 1 && total >= reporting ? total : null,
      online: total !== null && reporting !== null && reporting >= 1 && total >= reporting ? reporting : null,
      slotSoc: n === null ? null : Array.from({ length: n }, (_, i) => numeric(`pack${i + 1}`)),
      // A responding main with zero devices online is contradictory.
      offline: total !== null && reporting !== null && reporting >= 1 && total >= reporting ? total - reporting : null,
      systemFaults: numeric('systemFaults'),
      mainErrors: numeric('mainErrors'),
      grid: stable('connection'),
      coolest: range ? lo : null,
      warmest: range ? hi : null,
      packs: n === null ? null : Array.from({ length: n }, (_, i) => numeric(`health${i + 1}`)),
    },
  };
}
