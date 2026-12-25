import { bounded, profitable, spareSolar } from './energyAdvice';

export const previewSetting = 'local_power_preview';
export const snapshotLifetime = 15000;
export const previewCap = 500;
export type PlanMode = 'charge' | 'discharge' | 'solar';
export type PlanRequest = { mode: PlanMode; watts: number; minutes: number; stopAt: number };
export type PowerSnapshot = {
  version: string; model: string; at: number; last: number;
  values: Record<string, string | number | null>;
  invalidKeys?: readonly string[];
  limitProfile?: 'stream134';
};
type Price = { cost: number; future: number; efficiency: number; margin: number; from: number; until: number };
export type Plan = {
  mode: PlanMode; watts: number; minutes: number; stopAt: number; expires: number;
  version: string; model: string; maxWh: number; soc: number;
};

function integer(value: unknown, min: number, max: number): value is number {
  return bounded(value, min, max) && Number.isSafeInteger(value);
}

const chargeBounds = ['availableCharge', 'chargeLimit', 'portInput', 'meterInput', 'inverterInput'] as const;
const dischargeBounds = ['availableDischarge', 'dischargeLimit', 'portOutput', 'meterOutput', 'inverterOutput'] as const;
const reasons = ['missing', 'invalid', 'zero', 'low'] as const;
type Bound = typeof chargeBounds[number] | typeof dischargeBounds[number];
type Reason = typeof reasons[number];

class LimitFailure extends Error {
  constructor(readonly bound: Bound, readonly reason: Reason) {
    super('limits');
  }
}

// Allow only known labels across the Repair and Flow boundaries. Never send
// source values, exception details, the raw snapshot or an arbitrary key.
export function limitDetail(e: unknown) {
  if (!(e instanceof LimitFailure) || !reasons.includes(e.reason)
    || ![...chargeBounds, ...dischargeBounds].includes(e.bound)) return undefined;
  return { bound: e.bound, reason: e.reason };
}

function directionalLimit(snapshot: PowerSnapshot, discharge: boolean, minimum: number) {
  const direction = discharge ? dischargeBounds : chargeBounds;
  // Unversioned offline rehearsals retain the stricter historical eight-field contract.
  const bounds = snapshot.limitProfile === 'stream134' ? direction.slice(0, -1) : direction;
  let limit = Infinity;
  for (const key of bounds) {
    const value = snapshot.values[key];
    if (snapshot.invalidKeys?.includes(key)) throw new LimitFailure(key, 'invalid');
    if (value === null || value === undefined) throw new LimitFailure(key, 'missing');
    // The capability word reserves 65535. The directional limits are 32-bit watts.
    if (!integer(value, 0, key === bounds[0] ? 0xfffe : 100000)) throw new LimitFailure(key, 'invalid');
    if (!value) throw new LimitFailure(key, 'zero');
    if (value < minimum) throw new LimitFailure(key, 'low');
    limit = Math.min(limit, value);
  }
  return limit;
}

export function request(input: PlanRequest): PlanRequest {
  const {
    mode, watts, minutes, stopAt,
  } = input ?? {};
  if (!['charge', 'discharge', 'solar'].includes(mode) || !integer(watts, 1, previewCap)
    || !integer(minutes, 1, 30) || !integer(stopAt, 0, 100)) throw Error('invalid');
  return {
    mode, watts, minutes, stopAt,
  };
}

function calculate(input: PlanRequest, snapshot: PowerSnapshot, now: number, point: 0 | 1, price?: Price): Plan {
  if (snapshot.limitProfile !== undefined && (snapshot.limitProfile !== 'stream134' || point !== 0)) throw Error('limits');
  const intent = request(input);
  const { mode, minutes, stopAt } = intent;
  const {
    version, model, at, last, values: v,
  } = snapshot;
  const expires = at + snapshotLifetime;
  if (!Number.isSafeInteger(now) || !integer(at, 1, now) || !integer(last, at, now)
    || last - at > 5000 || now >= expires || !['ES21', 'ES22'].includes(model)
    || !version || !v) throw Error('unavailable');
  if (v.connection !== 'onGrid') throw Error('grid');
  if (v.faults !== 0) throw Error('faults');
  if (v.point !== point || v.pointAfter !== point) throw Error('occupied');
  const {
    soc, floor, reserve, ceiling,
  } = v;
  const discharge = mode === 'discharge';
  if (!integer(soc, 0, 100) || !integer(floor, 0, 100) || !integer(reserve, 0, 100)
    || !integer(ceiling, Math.max(floor, reserve), 100)) throw Error('limits');
  if (discharge ? stopAt < Math.max(floor, reserve) || soc <= stopAt : stopAt > ceiling || soc >= stopAt) {
    throw Error('level');
  }
  // Surplus previews may be capped. A fixed request must fit every bound.
  const limit = directionalLimit(snapshot, discharge, mode === 'solar' ? 1 : intent.watts);
  if (price !== undefined) {
    if (mode !== 'charge' || !price || !integer(price.from, 1, now)
      || !Number.isSafeInteger(price.until) || price.until < now + minutes * 60000
      || !profitable(price.cost, price.future, price.efficiency, price.margin)) throw Error('price');
  }
  let { watts } = intent;
  if (mode === 'solar') {
    if (!bounded(v.load, 0, 100000)) throw Error('solarLoad');
    const sample = (key: string) => ({
      value: typeof v[key] === 'number' ? v[key] as number : NaN, at, until: expires, epoch: snapshot,
    });
    const surplus = spareSolar(sample('pv'), sample('load'), sample('grid'), sample('battery'), now);
    // Leave 50 W of measured export unallocated. A forecast cannot substitute for this snapshot.
    if (!surplus || surplus.value <= 50) throw Error('solar');
    watts = Math.floor(Math.min(limit, watts, surplus.value - 50));
    if (watts < 1) throw Error('solar');
  }
  if (watts > limit) throw Error('limits');
  return {
    ...intent, watts, maxWh: Math.ceil((watts * minutes) / 60), expires, model, version, soc,
  };
}

// This is an estimate, never permission to write. There is no cloud fallback.
export function powerPlan(input: PlanRequest, snapshot: PowerSnapshot, now: number, price?: Price): Plan {
  return calculate(input, snapshot, now, 0, price);
}

// Used only by the excluded session study, after confirming uninterrupted ownership.
// Evaluate an existing target against current limits without rewriting the point evidence.
export function recheckBatteryPlan(input: PlanRequest, snapshot: PowerSnapshot, now: number): Plan {
  return calculate(input, snapshot, now, 1);
}
