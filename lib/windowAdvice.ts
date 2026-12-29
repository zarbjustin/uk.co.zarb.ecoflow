import { bounded, valid, type Sample } from './energyAdvice';
import { headroom } from './propertyAdvice';

type Input = Record<string, unknown>;
const second = (s: unknown) => (typeof s === 'number' && s > 0 && Number.isSafeInteger(s)
  && Number.isSafeInteger(s * 1000) ? s * 1000 : NaN);
const rounded = (n: number) => Math.round(n * 1000000) / 1000000;
const fail = (): never => {
  throw Error('window');
};

// Absolute endpoints avoid skipped/repeated local times. The forecast must
// cover exactly this interval, with calibration already applied by its owner.
export function windowAdvice(a: Input, usable: Sample | undefined, now: number) {
  const {
    watts, efficiency, forecast, kind, buy, sell, unit, lifetime,
  } = a;
  const from = second(a.from);
  const end = second(a.end);
  if (!Number.isSafeInteger(now) || !Number.isFinite(from) || !Number.isFinite(end) || from > now
    || !bounded(lifetime, 1, 900) || !Number.isInteger(lifetime) || now >= from + lifetime * 1000
    || now - from > 30000 || end <= now || end - from > 86400000 || !valid(usable, now) || !bounded(usable.value, 0, 200)
    || !bounded(watts, 1, 100000) || !bounded(efficiency, 1, 100) || !bounded(forecast, 0, 200)
    || (kind !== 'system' && !(kind === 'none' && forecast === 0))
    || !bounded(buy, -10000, 10000) || !bounded(sell, -10000, 10000)) return fail();
  if (unit !== 'GBP' && unit !== 'GBp' && unit !== 'EUR' && unit !== 'ct') return fail();
  const factor = unit === 'GBp' || unit === 'ct' ? 100 : 1;
  const kwh = (watts * (end - from)) / 3600000000;
  const battery = (usable.value * efficiency) / 100;
  const shortfall = Math.max(0, kwh - battery - forecast);
  const until = Math.min(end, usable.until, from + lifetime * 1000);
  return {
    until,
    from,
    tags: {
      demand_kwh: rounded(kwh),
      usable_kwh: rounded(usable.value),
      delivered_kwh: rounded(battery),
      shortfall_kwh: rounded(shortfall),
      import_cost: rounded((shortfall * buy) / factor),
      export_rate: rounded(sell / factor),
      currency: unit === 'GBP' || unit === 'GBp' ? 'GBP' : 'EUR',
      forecast_minutes: kind === 'system' ? (end - from) / 60000 : 0,
    },
  };
}

function solarScope(device: any, main: string, now: number) {
  const matches = [];
  for (const driver of ['stream_solar', 'stream_5000_solar']) {
    for (const tile of device.homey.drivers.getDriver(driver).getDevices()) {
      const data = tile.settingsSolar(now);
      if (data?.main !== main) continue;
      const { members } = data;
      if (!tile.getAvailable() || !['linked', 'original'].includes(data.kind)
        || !Array.isArray(members) || !members.includes(main) || new Set(members).size !== members.length
        || members.length > 64 || !members.every((v) => typeof v === 'string' && /^[A-Z0-9]{8,16}$/.test(v))
        || !['generating', 'zero', 'anchor', 'precision'].includes(data.progress?.status)) return fail();
      matches.push({ tile, key: [...members].sort().join('/') });
    }
  }
  return matches.length === 1 ? matches[0] : fail();
}

type Advice = ReturnType<typeof windowAdvice>;
const plans = new WeakMap<object, Advice & { main: string; solar?: ReturnType<typeof solarScope>; basis?: string;
  epoch: unknown; amount: number }>();

export function saveAdvice(a: any, now: number) {
  const { device } = a;
  const old = plans.get(device);
  plans.delete(device);
  const main = device.energyReporter(now);
  const usable = device.energyWatch.view(now, false, false)?.usable;
  if (!main || !device.getAvailable() || !valid(usable, now)) return fail();
  const plan = windowAdvice(a, usable, now);
  if (old && old.main === main && plan.from < old.from) return fail();
  const solar = a.kind === 'system' ? solarScope(device, main, now) : undefined;
  plans.set(device, {
    ...plan, main, solar, epoch: usable.epoch, basis: usable.basis, amount: usable.value,
  });
  return { ...plan.tags };
}

export function currentAdvice(device: any, now: number) {
  const plan = plans.get(device);
  if (!plan) return undefined;
  try {
    const usable = device.energyWatch.view(now, false, false)?.usable;
    if (Number.isSafeInteger(now) && device.getAvailable() && now >= plan.from && now < plan.until
      && valid(usable, now) && usable.epoch === plan.epoch && usable.basis === plan.basis
      && usable.value === plan.amount && device.energyReporter(now) === plan.main) {
      const scope = plan.solar && solarScope(device, plan.main, now);
      if (scope?.key === plan.solar?.key && scope?.tile === plan.solar?.tile) {
        return { ...plan.tags, remainingMs: Math.min(usable.until, plan.until) - now };
      }
    }
  } catch { /* A missing driver cannot preserve a snapshot. */ }
  plans.delete(device);
  return undefined;
}

export function hasShortfall(device: any, now: number) {
  const view = currentAdvice(device, now);
  return view ? view.shortfall_kwh > 0 : fail();
}

// This tag is an observation, never an ownership transfer. A rejection latches
// the timestamp, so an older external status cannot replace it.
export class PeakAdvice {
  private last = 0;
  private busyUntil = 0;

  assess(a: Input, direct: Sample | undefined, now: number) {
    const at = second(a.observed);
    const {
      limit, request, seconds, controller, priority,
    } = a;
    const reject = (reason: string) => ({ eligible: false, reason });
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(at) || at > now || at <= this.last) return reject('timing');
    this.last = at;
    if (!bounded(seconds, 1, 30) || !Number.isInteger(seconds) || now - at >= seconds * 1000) return reject('expired');
    if (controller !== 'practice' || priority !== 'clear') {
      this.busyUntil = Math.max(this.busyUntil, at + seconds * 1000);
      return reject('ownership');
    }
    if (now < this.busyUntil) return reject('ownership');
    if (!valid(direct, now) || Math.abs(direct.at - at) > 5000 || now - direct.at >= seconds * 1000) return reject('meter');
    const room = headroom(direct, limit, now);
    if (!room || !bounded(request, 1, 100000)) return reject('budget');
    const duration = Math.floor((Math.min(room.until, Math.min(at, direct.at) + seconds * 1000) - now) / 1000);
    if (duration < 1) return reject('expired');
    return {
      eligible: room.value >= request,
      reason: room.value >= request ? 'within' : 'exceeds',
      headroom_w: room.value,
      assumed_w: request,
      valid_seconds: duration,
    };
  }
}
