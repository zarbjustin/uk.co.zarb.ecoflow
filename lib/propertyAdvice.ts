import { bounded, valid, type Sample } from './energyAdvice';

type Input = Record<string, unknown>;
const fail = () => {
  throw Error('A current independent observation and direct CT1 are required');
};

export function headroom(direct: Sample | undefined, limit: unknown, now: number) {
  if (!valid(direct, now) || !bounded(direct.value, -100000, 100000) || !bounded(limit, 1, 100000)) return undefined;
  // Export is never promised as extra safe import capacity. A negative value denotes excess.
  return { ...direct, value: limit - Math.max(0, direct.value), basis: String(limit) };
}

// Only for an explicit comparison in a Flow. No IDs, stored readings, Energy
// accounting, automatic fallback or control authority. Numeric tags carry no
// origin metadata, so require a declared independent source and property scope.
export class PropertyAdvice {
  private readonly last = new Map<string, number>();
  private peer?: { source: string; sign: string; at: number; directAt: number; until: number; epoch: unknown;
    difference: number; since: number; first: number; samples: number };

  private ev?: { at: number; until: number; epoch: unknown; watts: number; headroom: number };

  reset() {
    this.peer = undefined;
    this.ev = undefined;
  }

  view(direct: Sample | undefined, now: number) {
    if (!valid(direct, now)) return undefined;
    const p = this.peer;
    const e = this.ev;
    const fresh = (row: { epoch: unknown; at: number; until: number }) => row.epoch === direct.epoch
      && now >= row.at && now < row.until;
    const reference = p && fresh(p) && direct.at >= p.directAt ? {
      source: p.source,
      difference: p.difference,
      age: Math.floor((now - p.at) / 1000),
      samples: p.samples,
      covered: Math.floor((p.at - p.first) / 1000),
      held: Math.abs(p.difference) >= 500 ? Math.floor((p.at - p.since) / 1000) : 0,
    } : undefined;
    const ev = e && fresh(e) ? {
      age: Math.floor((now - e.at) / 1000), watts: e.watts, headroom: e.headroom,
    } : undefined;
    return reference || ev ? { reference, ev } : undefined;
  }

  compare(input: Input, direct: Sample | undefined, now: number, kind: 'grid' | 'ev') {
    const {
      source, scope, sign, watts, observed, expires,
    } = input;
    const grid = kind === 'grid';
    if ((!grid && kind !== 'ev') || typeof source !== 'string' || !(grid ? ['p1', 'tibber', 'utility'].includes(source) : source === 'evse')
      || scope !== (grid ? 'whole_property' : 'inside_property')
      || !bounded(watts, grid ? -100000 : 0, 100000)
      || (grid && sign !== 'import_positive' && sign !== 'export_positive')
      || typeof observed !== 'number' || !Number.isSafeInteger(observed) || observed <= 0
      || !bounded(expires, 1, 30) || !Number.isInteger(expires)
      || !Number.isSafeInteger(now) || !valid(direct, now) || !bounded(direct.value, -100000, 100000)) return fail();
    const at = observed * 1000;
    if (!Number.isSafeInteger(at) || at > now || now - at >= expires * 1000 || Math.abs(at - direct.at) > 5000
      || now - direct.at >= expires * 1000 || at <= (this.last.get(kind) ?? 0)) return fail();
    if (grid) {
      const reference = sign === 'import_positive' ? watts : -watts;
      const previous = this.peer;
      const difference = direct.value - reference;
      const joined = previous && previous.source === source && previous.sign === sign
        && previous.epoch === direct.epoch && direct.at > previous.directAt
        && Math.max(at, direct.at) < previous.until;
      const continues = joined && Math.abs(previous.difference) >= 500 && Math.abs(difference) >= 500
        && Math.sign(previous.difference) === Math.sign(difference);
      this.peer = {
        source,
        sign: String(sign),
        difference,
        at,
        directAt: direct.at,
        epoch: direct.epoch,
        until: Math.min(direct.until, Math.min(direct.at, at) + expires * 1000),
        first: joined ? previous.first : at,
        samples: joined ? previous.samples + 1 : 1,
        since: continues ? previous.since : at,
      };
      this.last.set(kind, at);
      return { direct_w: direct.value, reference_w: reference, difference_w: direct.value - reference };
    }
    const capacity = headroom(direct, input.limit, now);
    if (!capacity) return fail();
    this.ev = {
      at,
      watts,
      epoch: direct.epoch,
      headroom: capacity.value,
      until: Math.min(direct.until, Math.min(direct.at, at) + expires * 1000),
    };
    this.last.set(kind, at);
    return { headroom_w: capacity.value, ev_peak: watts > 0 && capacity.value < 0 };
  }
}

export function circuitView(role: unknown, input: Sample | undefined, now: number) {
  if (!valid(input, now) || !bounded(input.value, -100000, 100000)
    || (role !== 'load' && role !== 'generation' && role !== 'battery')) return fail();
  // A positive value always means demand under the owner-confirmed CT2 sign.
  return {
    circuit_w: input.value,
    demand_w: Math.max(0, input.value),
    supply_w: Math.max(0, -input.value),
    unexpected: (role === 'load' && input.value < 0) || (role === 'generation' && input.value > 0),
  };
}

export function sameReceiptPhases(fields: Map<string, { value: number | null; at: number | null }>,
  direct: Sample, now: number) {
  if (!valid(direct, now)) return undefined;
  const phases: number[] = [];
  for (let i = 1; i <= 3; i++) {
    const row = fields.get(`dual_ct_preview_power.a_p${i}`);
    if (row?.at !== direct.at || !bounded(row.value, -100000, 100000)) return undefined;
    phases.push(row.value);
  }
  return Math.abs(phases.reduce((a, b) => a + b, 0) - direct.value) < 0.1 ? phases : undefined;
}
