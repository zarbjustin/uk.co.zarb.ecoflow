import type Homey from 'homey';
import { headroom } from './propertyAdvice';
import {
  bounded, combine, DayEnergy, dayKey, meetsDemand, profitable, Sample, Signals, valid,
} from './energyAdvice';

export const rules = {
  meter: ['meter_reading_health', 'meter_source_changed', 'meter_ct2_high', 'meter_headroom_held', 'meter_headroom_above_held'],
  solar: ['solar_generation_held', 'solar_observed_today', 'solar_reporting_health', 'solar_surplus_held', 'solar_surplus_low_held'],
  battery: ['battery_energy_crossed', 'battery_limit_reached'],
  system: ['battery_temperature_high', 'battery_temperature_low', 'battery_reported_mode_changed'],
  legacy: ['tariff_window_entered'],
};
export const conditions = [
  'meter_ct2_current', 'meter_headroom_at_least', 'solar_generation_power', 'solar_surplus_at_most',
  'battery_at_limit', 'battery_temperature',
  'meter_direct_current', 'meter_circuit_power', 'solar_generation_current', 'solar_observed_above',
  'solar_surplus_above', 'battery_energy_available', 'battery_covers_demand', 'tariff_margin_positive',
];
type Kind = keyof typeof rules;
type Args = Record<string, any>;
export type View = Signals & { source?: string; counter?: Sample };
type Reader = (now: number, includeSurplus: boolean) => View;

function requireValue(s: Sample | undefined, now: number) {
  if (!valid(s, now)) throw Error('No current verified reading');
  return s.value;
}
function direction(args: Args, value: number) {
  if (args.direction !== 'above' && args.direction !== 'below') throw Error('Invalid comparison');
  return args.direction === 'above' ? value > args.level : value < args.level;
}

function signed(value: number, flow: string) {
  if (flow !== 'import' && flow !== 'export') throw Error('Invalid direction');
  return Math.max(0, flow === 'export' ? -value : value);
}

function select(id: string, a: Args, v: View, now: number) {
  switch (id) {
    case 'meter_headroom_above_held':
    case 'meter_headroom_held': return headroom(v.direct, a.limit, now);
    case 'meter_reading_health': return v.direct;
    case 'solar_reporting_health':
    case 'solar_generation_held': return v.solar;
    case 'solar_observed_today': return v.today;
    case 'solar_surplus_low_held':
    case 'solar_surplus_held': return v.surplus;
    case 'battery_reported_mode_changed': return v.mode;
    case 'battery_temperature_low':
    case 'battery_temperature_high': return v.temperature;
    case 'tariff_window_entered': return v.price;
    case 'meter_ct2_high': return v.ct2 && { ...v.ct2, value: signed(v.ct2.value, a.flow) };
    case 'battery_energy_crossed': return a.metric === 'space' ? v.space : v.usable;
    case 'battery_limit_reached': {
      const limit = a.limit === 'reserve' ? v.reserve : v.ceiling;
      const window = combine([v.charge, limit], now);
      if (!window || limit!.epoch !== v.charge!.epoch || !bounded(limit!.value, 0, 100) || !bounded(v.charge!.value, 0, 100)) return undefined;
      return {
        ...window, at: v.charge!.at, basis: String(limit!.value), value: v.charge!.value - limit!.value,
      };
    }
    default: return undefined;
  }
}

function matches(id: string, a: Args, x: number) {
  if (id === 'meter_headroom_above_held') return x > a.level;
  if (id === 'solar_surplus_low_held') return x <= a.level;
  if (id === 'battery_temperature_low') return x < a.level;
  if (id === 'meter_headroom_held') return x < a.level;
  if (id === 'battery_limit_reached') return a.limit === 'reserve' ? x <= 0 : x >= 0;
  if (id === 'solar_generation_held' && a.direction === 'below' && a.level === 0) return x === 0;
  if (id === 'meter_ct2_high' || id === 'solar_observed_today' || id === 'battery_temperature_high'
    || id === 'solar_surplus_held') return x > a.level;
  return direction(a, x);
}

export function evaluate(id: string, a: Args, view: View, now: number) {
  if (id === 'meter_ct2_current') return valid(view.ct2, now);
  if (id === 'meter_headroom_at_least' && bounded(a.limit, 1, 100000) && bounded(a.level, 0, a.limit)) {
    return requireValue(headroom(view.direct, a.limit, now), now) >= a.level;
  }
  if (id === 'solar_generation_power' && bounded(a.level, 0, 100000)) {
    const watts = requireValue(view.solar, now);
    return a.direction === 'at_most' ? watts <= a.level : direction(a, watts);
  }
  if (id === 'solar_surplus_at_most' && bounded(a.level, 0, 100000)) {
    return requireValue(view.surplus, now) <= a.level;
  }
  if (id === 'battery_at_limit' && ['reserve', 'ceiling'].includes(a.limit)) {
    const gap = requireValue(select('battery_limit_reached', a, view, now), now);
    return matches('battery_limit_reached', a, gap);
  }
  if (id === 'battery_temperature' && bounded(a.level, -40, 100)) {
    return direction(a, requireValue(view.temperature, now));
  }
  if (id === 'meter_direct_current') return valid(view.direct, now);
  if (id === 'solar_generation_current') return valid(view.solar, now);
  if (id === 'tariff_margin_positive') return profitable(a.cost, a.future, a.efficiency, a.margin);
  if (id === 'battery_covers_demand') return meetsDemand(requireValue(view.usable, now), a.watts, a.minutes, a.efficiency);
  if (id === 'battery_energy_available' && ['space', 'usable'].includes(a.metric) && bounded(a.level, 0, 200)) {
    return direction(a, requireValue(a.metric === 'space' ? view.space : view.usable, now));
  }
  if (id === 'solar_observed_above' && bounded(a.level, 0, 10000)) return requireValue(view.today, now) > a.level;
  if (id === 'solar_surplus_above' && bounded(a.level, 0, 100000)) return requireValue(view.surplus, now) > a.level;
  if (id === 'meter_circuit_power' && ['ct1', 'ct2'].includes(a.channel) && bounded(a.level, 0, 100000)) {
    return direction(a, signed(requireValue(a.channel === 'ct1' ? view.direct : view.ct2, now), a.flow));
  }
  throw Error('Invalid energy condition');
}

function key(id: string, a: Args) {
  const args: Record<string, string | number> = {};
  const choice = (name: string, choices: string[]) => {
    if (!choices.includes(a[name])) throw Error('Unknown choice');
    args[name] = a[name];
  };
  const number = (name: string, min: number, max: number) => {
    if (!bounded(a[name], min, max)) throw Error('Invalid threshold');
    args[name] = a[name];
  };
  if (id.endsWith('_health')) choice('change', ['lost', 'recovered']);
  if (id === 'battery_limit_reached') choice('limit', ['reserve', 'ceiling']);
  if (id === 'battery_energy_crossed') choice('metric', ['space', 'usable']);
  if (id === 'meter_headroom_held' || id === 'meter_headroom_above_held') {
    number('limit', 1, 100000);
    number('level', 0, a.limit);
  }
  if (id === 'meter_ct2_high') choice('flow', ['import', 'export']);
  if (['solar_generation_held', 'battery_energy_crossed', 'tariff_window_entered'].includes(id)) choice('direction', ['above', 'below']);
  if (id.endsWith('_health') || id.endsWith('_held') || id === 'meter_ct2_high') number('seconds', 1, 1800);
  if (['solar_generation_held', 'solar_surplus_held', 'solar_surplus_low_held', 'meter_ct2_high'].includes(id)) number('level', 0, 100000);
  if (id === 'solar_observed_today') number('level', 0, 10000);
  if (id === 'battery_energy_crossed') number('level', 0, 200);
  if (id === 'battery_temperature_high' || id === 'battery_temperature_low') number('level', -40, 100);
  if (id === 'tariff_window_entered') number('level', -100000, 100000);
  return JSON.stringify(args);
}

/** One observer per distinct rule. Never accumulate time across a stale or replaced receipt. */
export class Edge {
  private previous?: Sample;
  private since?: number;
  private armed = false;
  private lost = false;
  private seen = false;
  private source?: string;
  private lastClock = 0;

  observe(id: string, a: Args, view: View, now: number): string | number | undefined {
    if (now < this.lastClock || now - this.lastClock > 15000) {
      this.previous = undefined; this.since = undefined; this.source = undefined;
      this.seen = false; this.lost = false;
    }
    this.lastClock = now;
    if (id === 'meter_source_changed') {
      const old = this.source;
      this.source = view.source;
      return old && this.source && old !== this.source ? this.source : undefined;
    }
    const point = select(id, a, view, now);
    if (id.endsWith('_health')) {
      if (valid(point, now)) {
        this.since = undefined;
        this.seen = true;
        const send = this.lost && a.change === 'recovered';
        this.lost = false;
        return send ? 'recovered' : undefined;
      }
      if (!this.seen || this.lost) return undefined;
      if (this.since === undefined) this.since = now;
      if (now - this.since < a.seconds * 1000) return undefined;
      this.lost = true;
      return a.change === 'lost' ? 'lost' : undefined;
    }
    if (!valid(point, now)) {
      this.previous = undefined;
      this.since = undefined;
      return undefined;
    }
    const old = this.previous;
    this.previous = point;
    const continuous = old && point.epoch === old.epoch && point.companion === old.companion && point.pvSession === old.pvSession
      && point.basis === old.basis && point.at >= old.at && point.at < old.until;
    if (id === 'battery_reported_mode_changed') {
      return continuous && point.at > old.at && old.value !== point.value ? ['Self-powered', 'Intelligent Mode+', 'Custom'][point.value] : undefined;
    }
    const held = id.endsWith('_held') || id === 'meter_ct2_high';
    const on = matches(id, a, point.value);
    if (!continuous || !on) {
      this.armed = held || !on;
      this.since = on ? now : undefined;
      return undefined;
    }
    if (!this.armed || point.at <= old.at) return undefined;
    if (held) {
      if (this.since === undefined) this.since = now;
      if (point.at - this.since < a.seconds * 1000) return undefined;
    }
    this.armed = false;
    return id === 'battery_limit_reached' ? view.charge!.value : point.value;
  }
}

type Pending = Partial<Omit<Sample, 'value' | 'at'>> & {
  at: number; id: number; value: number | string; receivedAt?: number;
};
type Watch = { args: Args; edge: Edge; pending?: Pending };

function stillCurrent(id: string, args: Args, pending: Pending, view: View, now: number): boolean {
  if (now < pending.at || now - pending.at >= 10000) return false;
  if (id === 'meter_source_changed') return pending.value === view.source;
  const sample = select(id, args, view, now);
  if (id.endsWith('_health')) return valid(sample, now) === (args.change === 'recovered');
  if (!valid(sample, now) || sample.epoch !== pending.epoch || pending.basis !== sample.basis
    || pending.companion !== sample.companion || pending.pvSession !== sample.pvSession
    || pending.receivedAt === undefined || sample.at < pending.receivedAt || !pending.until || now >= pending.until) return false;
  if (id === 'battery_reported_mode_changed') return ['Self-powered', 'Intelligent Mode+', 'Custom'][sample.value] === pending.value;
  return matches(id, args, sample.value);
}

type Topic = { card: any; update: () => void; revision: number; watchers: Map<string, Watch> };

export class EnergyWatch {
  private topics = new Map<string, Topic>();
  private timer?: NodeJS.Timeout;
  private sequence = 0;
  private daily = new DayEnergy();
  private date?: (t: number) => string;
  private zone?: string;

  private readonly device: Homey.Device;
  private readonly read: Reader;

  constructor(device: Homey.Device, read: Reader) {
    this.device = device;
    this.read = read;
  }

  view(now: number, includeSurplus = true, trackDaily = true) {
    const v = this.read(now, includeSurplus);
    if (!trackDaily) return v;
    if (v.counter) {
      const zone = this.device.homey.clock?.getTimezone?.();
      if (typeof zone !== 'string' || !zone) return v;
      if (!this.date || zone !== this.zone) {
        this.date = dayKey(zone);
        this.zone = zone;
        this.daily = new DayEnergy();
      }
      const today = this.date(now);
      if (this.date(v.counter.at) === today) v.today = this.daily.observe(v.counter, today, now);
    } else if (this.date) this.daily.observe(undefined, '', now);
    return v;
  }

  start(...kinds: Kind[]) {
    this.stop();
    for (const kind of kinds) {
      for (const id of rules[kind]) {
        try {
          const card = this.device.homey.flow?.getDeviceTriggerCard?.(id);
          if (!card?.getArgumentValues || !card.on) continue;
          const topic: Topic = {
            card,
            revision: 0,
            watchers: new Map(),
            update: () => {
              const revision = ++topic.revision;
              topic.watchers.clear();
              this.syncTimer();
              Promise.resolve().then(() => card.getArgumentValues(this.device)).then((list) => {
                if (this.topics.get(id) !== topic || topic.revision !== revision || !Array.isArray(list) || list.length > 256) return;
                for (const args of list) {
                  try {
                    const rule = key(id, args);
                    if (topic.watchers.size < 64) topic.watchers.set(rule, { args: JSON.parse(rule), edge: new Edge() });
                  } catch { /* Invalid saved argument. */ }
                }
                this.syncTimer();
              }).catch(() => this.device.error('Energy alert rules unavailable'));
            },
          };
          this.topics.set(id, topic);
          card.on('update', topic.update);
          topic.update();
        } catch { /* An optional alert cannot block pairing or delivery. */ }
      }
    }
  }

  private syncTimer() {
    const active = Array.from(this.topics.values()).some((t) => t.watchers.size > 0);
    if (active && !this.timer) this.timer = this.device.homey.setInterval(() => this.tick(), 2000);
    if (!active && this.timer) {
      this.device.homey.clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  tick(trackDay = false) {
    if (!this.timer && !trackDay) return;
    const now = Date.now();
    let v: View;
    try {
      v = this.view(now, !!this.topics.get('solar_surplus_held')?.watchers.size
        || !!this.topics.get('solar_surplus_low_held')?.watchers.size);
    } catch {
      v = {};
    }
    for (const [id, topic] of this.topics) {
      for (const [rule, watcher] of topic.watchers) {
        // Once a queued trigger loses its evidence, a later reading cannot revive it.
        if (watcher.pending && !stillCurrent(id, watcher.args, watcher.pending, v, now)) watcher.pending = undefined;
        const value = watcher.edge.observe(id, watcher.args, v, now);
        if (value === undefined) continue;
        const sample = select(id, watcher.args, v, now);
        const event = {
          id: ++this.sequence,
          at: now,
          value,
          receivedAt: sample?.at,
          epoch: sample?.epoch,
          basis: sample?.basis,
          companion: sample?.companion,
          pvSession: sample?.pvSession,
          until: sample?.until,
        };
        watcher.pending = event;
        const done = () => {
          if (watcher.pending === event) watcher.pending = undefined;
        };
        try {
          Promise.resolve(topic.card.trigger(this.device, { reading: value }, { rule, serial: event.id })).then(done, done);
        } catch {
          done();
        }
      }
    }
  }

  accepts(id: string, args: Args, state: Args) {
    try {
      const rule = key(id, args);
      const watcher = this.topics.get(id)?.watchers.get(rule);
      const pending = watcher?.pending;
      if (!watcher || !pending || state?.serial !== pending.id || state.rule !== rule) return false;
      try {
        const now = Date.now();
        const view = this.view(now, id === 'solar_surplus_held' || id === 'solar_surplus_low_held', id === 'solar_observed_today');
        if (stillCurrent(id, watcher.args, pending, view, now)) return true;
      } catch { /* An unreadable source invalidates this event, even if it recovers before dispatch ends. */ }
      if (watcher.pending === pending) watcher.pending = undefined;
      return false;
    } catch {
      return false;
    }
  }

  stop() {
    for (const topic of this.topics.values()) topic.card.removeListener?.('update', topic.update);
    this.topics.clear();
    this.syncTimer();
    this.daily = new DayEnergy();
  }
}

// Advanced Flow tags read a single qualified view. They cannot poll or update a device.
export const snapshots = ['meter_read_headroom', 'solar_read_surplus', 'battery_read_runtime'];

export function snapshot(id: string, args: Record<string, unknown>, v: Signals, now: number) {
  if (id === 'meter_read_headroom') {
    const direct = requireValue(v.direct, now);
    const room = requireValue(headroom(v.direct, args.limit, now), now);
    return {
      direct_w: direct, import_w: signed(direct, 'import'), export_w: signed(direct, 'export'), headroom_w: room,
    };
  }
  if (id === 'solar_read_surplus') {
    const { solar, surplus } = v;
    // Surplus is dated to the oldest input, which can precede the PV report.
    if (valid(solar, now) && valid(surplus, now) && solar.epoch === surplus.epoch
      && solar.companion === surplus.pvSession && surplus.companion != null
      && surplus.at <= solar.at && solar.at - surplus.at <= 5000
      && bounded(solar.value, 0, 100000) && bounded(surplus.value, 0, solar.value)) {
      return { generation_w: solar.value, surplus_w: surplus.value };
    }
    throw Error('Current Solar and Home Battery readings from the same system are required.');
  }
  if (id === 'battery_read_runtime') {
    const usable = requireValue(v.usable, now);
    const { watts, efficiency } = args;
    if (bounded(usable, 0, 200) && bounded(watts, 1, 100000) && bounded(efficiency, 1, 100)) {
      // kWh × 1000 Wh/kWh × efficiency / 100 × 60 min/h, divided by watts.
      return { usable_kwh: usable, minutes: Math.floor((usable * 600 * efficiency) / watts) };
    }
    throw Error('Check the load and efficiency for this battery estimate.');
  }
  throw Error('Unknown energy reading');
}

export function registerEnergyCards(homey: Homey.Device['homey']) {
  for (const id of snapshots) {
    homey.flow.getActionCard?.(id).registerRunListener(async (a: any) => {
      const now = Date.now();
      return snapshot(id, a, a.device.energyWatch.view(now, id === 'solar_read_surplus', false), now);
    });
  }
  homey.flow.getConditionCard('smartmeter_grid_power_at_most').registerRunListener(
    (a: any) => {
      const grid = a.device.verifiedGridWatts();
      if (!bounded(grid, -100000, 100000) || !bounded(a.watts, 0, 100000)) throw Error('Invalid grid comparison');
      return signed(grid, a.direction) <= a.watts;
    },
  );
  for (const kind of ['level', 'activity']) {
    homey.flow.getConditionCard(`stream_unit_${kind}`).registerRunListener((a: any) => a.device.unitCondition(kind, a));
  }
  for (const id of conditions) {
    homey.flow.getConditionCard(id).registerRunListener((a: any) => {
      const now = Date.now();
      const view = id === 'tariff_margin_positive' ? {} : a.device.energyWatch.view(
        now, id === 'solar_surplus_above' || id === 'solar_surplus_at_most', id === 'solar_observed_above',
      );
      return evaluate(id, a, view, now);
    });
  }
  for (const id of Object.values(rules).flat()) {
    homey.flow.getDeviceTriggerCard?.(id).registerRunListener((a: any, state: any) => a.device.energyWatch.accepts(id, a, state));
  }
}
