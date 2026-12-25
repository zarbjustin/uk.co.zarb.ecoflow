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
      this.last.set(kind, at);
      return { direct_w: direct.value, reference_w: reference, difference_w: direct.value - reference };
    }
    const capacity = headroom(direct, input.limit, now);
    if (!capacity) return fail();
    this.last.set(kind, at);
    return { headroom_w: capacity.value, ev_peak: watts > 0 && capacity.value < 0 };
  }
}
