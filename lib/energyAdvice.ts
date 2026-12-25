/** Read-only calculations. No capability writes, commands or accounting inputs. */
export interface Sample {
  value: number;
  at: number;
  until: number;
  // In-memory route/session identity. Never serialised to Flow state or widgets.
  epoch: unknown;
  basis?: string;
  companion?: unknown;
  // Keep the Solar delivery session separate from the battery route in a derived reading.
  pvSession?: unknown;
}
export type Signals = Partial<Record<'direct' | 'ct2' | 'solar' | 'surplus' | 'today' | 'charge' | 'reserve'
  | 'ceiling' | 'usable' | 'space' | 'temperature' | 'power' | 'mode' | 'price' | 'floor', Sample>>;

export function bounded(n: unknown, min: number, max: number): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
}

export function valid(s: Sample | undefined, now: number): s is Sample {
  return !!s && Number.isFinite(s.value) && Number.isFinite(s.at) && s.at > 0 && s.at <= now
    && Number.isFinite(s.until) && now < s.until && s.epoch != null;
}

export function combine(input: (Sample | undefined)[], now: number, skew = Infinity) {
  if (!input.length || !input.every((s) => valid(s, now))) return undefined;
  const first = input[0]!;
  const at = Math.min(...input.map((s) => s!.at));
  if (Math.max(...input.map((s) => s!.at)) - at > skew) return undefined;
  return { epoch: first.epoch, at, until: Math.min(...input.map((s) => s!.until)) };
}

// A conservative estimate. Do not attribute exports from a discharging battery
// to solar, add unit watts, or use a meter from a neighbouring installation.
export function spareSolar(pv: Sample, load: Sample, grid: Sample, battery: Sample, now: number) {
  const window = combine([pv, load, grid, battery], now, 5000);
  if (!window || load.epoch !== battery.epoch || grid.epoch !== battery.epoch || !bounded(pv.value, 0, 100000) || !bounded(load.value, 0, 100000)
    || !bounded(grid.value, -100000, 100000) || !bounded(battery.value, -100000, 100000)) return undefined;
  return {
    ...window,
    companion: battery.epoch,
    pvSession: pv.companion,
    value: Math.max(0, Math.min(-grid.value, pv.value - load.value - Math.max(0, battery.value),
      battery.value < 0 ? 0 : pv.value)),
  };
}

export function withCapacity(data: Signals, capacity: unknown, now: number): Signals {
  const {
    charge, reserve, ceiling, floor,
  } = data;
  const fields = [charge, reserve, floor, ceiling];
  const window = combine(fields, now);
  if (!window || !fields.every((s) => bounded(s!.value, 0, 100))
    || !bounded(capacity, 0.1, 200)) return data;
  const minimum = Math.max(reserve!.value, floor!.value);
  if (minimum > ceiling!.value || fields.some((s) => s!.epoch !== charge!.epoch)) return data;
  // Configuration is typically slower than SOC. Anchor crossings to new SOC
  // samples, rebaseline when limits change and expire on the oldest input.
  const basis = [capacity, minimum, ceiling!.value].join('/');
  const estimate = { ...window, at: charge!.at, basis };
  return {
    ...data,
    usable: { ...estimate, value: (capacity * Math.max(0, charge!.value - minimum)) / 100 },
    space: { ...estimate, value: (capacity * Math.max(0, ceiling!.value - charge!.value)) / 100 },
  };
}

/** Session lower bound only. Never assume midnight started at zero lifetime kWh.
 * Ignore an interval spanning a reset, source change, clock reversal or outage. */
export class DayEnergy {
  private last?: Sample;
  private day?: string;
  private total = 0;
  private route = {};
  private origin?: unknown;

  observe(sample: Sample | undefined, day: string, now: number) {
    if (!day || !valid(sample, now) || !bounded(sample.value, 0, 1e9)) {
      this.last = undefined;
      return undefined;
    }
    const previous = this.last;
    if (day !== this.day || this.origin !== sample.epoch
      || (previous && (sample.at < previous.at || sample.value < previous.value))) {
      this.total = 0;
      this.route = {};
    } else if (previous && sample.at > previous.at && sample.at < previous.until && previous.companion === sample.companion) {
      this.total += sample.value - previous.value;
    }
    this.origin = sample.epoch;
    this.day = day;
    this.last = sample;
    return { ...sample, value: Math.round(this.total * 1e6) / 1e6, epoch: this.route };
  }
}

export function profitable(importRate: number, laterRate: number, efficiency: number, margin: number) {
  if (!bounded(importRate, -100000, 100000) || !bounded(laterRate, -100000, 100000)
    || !bounded(efficiency, 1, 100) || !bounded(margin, 0, 100000)) throw Error('Invalid tariff comparison');
  // Margin per kWh delivered, both prices in the same unit. Signed prices are intentional.
  return laterRate * efficiency > (importRate * 100 + margin * efficiency) + 1e-8;
}

export function meetsDemand(usable: number, watts: number, minutes: number, efficiency: number) {
  if (!bounded(usable, 0, 200) || !bounded(watts, 1, 100000) || !bounded(minutes, 1, 1440)
    || !bounded(efficiency, 1, 100)) throw Error('Invalid energy comparison');
  return usable * 600 * efficiency >= watts * minutes;
}

export function dayKey(zone: string) {
  const date = new Intl.DateTimeFormat('en-GB', { timeZone: zone, dateStyle: 'short' });
  return (t: number) => date.format(t);
}

/** Ask only paired aggregates that can prove membership. One match or no estimate. */
export function solarSupply(homey: any, driver: 'stream' | 'stream_5000_system', main: string, pv: Sample, now: number) {
  if (!main || !valid(pv, now)) return undefined;
  try {
    const matches = homey.drivers.getDriver(driver).getDevices()
      .filter((d: any) => d.energyReporter?.(now) === main);
    return matches.length === 1 ? matches[0].surplusReading(main, pv, now) : undefined;
  } catch {
    return undefined;
  }
}
