import type Homey from 'homey';

export const systemTriggers = {
  soc: 'stream_5000_soc_crossed',
  activity: 'stream_5000_activity_changed',
  freshness: 'stream_5000_freshness_changed',
  local: 'stream_5000_local_changed',
  disagreement: 'stream_5000_power_disagreement',
  solar: 'stream_solar_tracking_lost',
} as const;
type Kind = keyof typeof systemTriggers;
type Tags = Record<string, string | number>;
type Match = (args: any) => boolean;
export type Notify = (kind: Kind, slot: string, tags: Tags, matches: Match) => void;

// Bound pending deliveries per event. A stalled Flow must never hold up telemetry.
// State is deliberately opaque to Flows. Revalidate when the SDK evaluates each rule.
export class AlertDispatch {
  private serial = 0;
  private readonly pending = new Map<string, { id: number; kind: Kind; at: number; matches: Match }>();

  reset() {
    this.pending.clear();
  }

  current(kind: Kind, args: any, state: any) {
    const event = this.pending.get(state?.slot);
    const age = event && Date.now() - event.at;
    return !!event && event.kind === kind && state?.id === event.id && age !== undefined
      && age >= 0 && age < 10000 && event.matches(args);
  }

  send(device: Homey.Device, kind: Kind, slot: string, tags: Tags, matches: Match) {
    const previous = this.pending.get(slot);
    if (previous && Date.now() >= previous.at && Date.now() - previous.at < 10000) return;
    const id = ++this.serial;
    this.pending.set(slot, {
      id, kind, matches, at: Date.now(),
    });
    const done = () => {
      if (this.pending.get(slot)?.id === id) this.pending.delete(slot);
    };
    try {
      const card = device.homey.flow.getDeviceTriggerCard(systemTriggers[kind]);
      Promise.resolve(card.trigger(device, tags, { slot, id })).then(done, done);
    } catch {
      done();
    }
  }
}

export type Field = 'power' | 'soc' | 'state';
export type Reading = { value: string | number; at: number; ttl: number };
const activityDwell = 120000;

export function validPercent(level: unknown): level is number {
  return typeof level === 'number' && Number.isInteger(level) && level >= 0 && level <= 100;
}

// Only committed, receipt-timed system data enters this state machine. No local
// wattage, member or alternate SOC can change an existing device or Energy total.
export class SystemAlerts {
  private readonly seen = new Map<Field, Reading>();
  private readonly stale = new Set<Field>();
  private readonly above = new Set<number>();
  private readonly below = new Set<number>();
  private stable?: string;
  private candidate?: { state: string; since: number };
  private online?: boolean;
  private missingSince?: number;
  private lastLocal = 0;
  private localEvent = 0;

  private breakInterval(field: Field) {
    if (field === 'soc') {
      this.above.clear();
      this.below.clear();
    }
    if (field === 'state') {
      this.stable = undefined;
      this.candidate = undefined;
    }
  }

  update(field: Field, reading: Reading | undefined, now: number, notify: Notify) {
    const prior = this.seen.get(field);
    if (prior && (now < prior.at || (reading && reading.at < prior.at))) {
      this.seen.delete(field);
      this.stale.delete(field);
      this.breakInterval(field);
      return;
    }
    if (!reading || reading.at > now || now - reading.at > reading.ttl) {
      if (!prior) return;
      this.breakInterval(field);
      if (now - prior.at <= prior.ttl || this.stale.has(field)) return;
      this.stale.add(field);
      notify('freshness', field, { field, age: Math.floor((now - prior.at) / 1000) },
        (args) => args.field === field && args.change === 'stale' && this.stale.has(field));
      return;
    }
    if (prior && reading.at === prior.at) return;
    if (prior && reading.at - prior.at > prior.ttl) this.breakInterval(field);
    this.seen.set(field, reading);
    if (this.stale.delete(field)) {
      notify('freshness', field, { field, age: Math.floor((now - reading.at) / 1000) },
        (args) => args.field === field && args.change === 'recovered' && !this.stale.has(field));
    }
    if (field === 'soc') this.threshold(reading.value as number, notify);
    if (field === 'state') this.activity(reading.value as string, reading.at, notify);
  }

  // Arm only a full percentage point on the opposite side. A level equal to
  // the threshold neither crosses nor rearms it. Keep state per integer level.
  private threshold(value: number, notify: Notify) {
    const up: number[] = [];
    const down: number[] = [];
    for (let level = 1; level < 100; level++) {
      if (value <= level - 1) this.above.add(level);
      if (value >= level + 1) this.below.add(level);
      if (value > level && this.above.delete(level)) up.push(level);
      if (value < level && this.below.delete(level)) down.push(level);
    }
    if (up.length || down.length) {
      notify('soc', 'level', { battery: value }, (args) => validPercent(args.level)
      && ((args.direction === 'above' && up.includes(args.level)) || (args.direction === 'below' && down.includes(args.level))));
    }
  }

  private activity(state: string, at: number, notify: Notify) {
    if (!this.stable || this.stable === state) {
      this.stable = state;
      this.candidate = undefined;
      return;
    }
    if (this.candidate?.state !== state) this.candidate = { state, since: at };
    if (at - this.candidate.since < activityDwell) return;
    const previous = this.stable;
    this.stable = state;
    this.candidate = undefined;
    notify('activity', 'activity', { previous, current: state }, (args) => this.stable === state
      && ['charging', 'discharging'].includes(args.activity)
      && ((args.change === 'starts' && args.activity === state) || (args.change === 'stops' && args.activity === previous)));
  }

  local(online: boolean | null, now: number, notify: Notify) {
    if (online === null || !Number.isSafeInteger(now) || now < this.lastLocal) {
      this.localEvent++;
      this.online = undefined;
      this.missingSince = undefined;
    }
    if (!Number.isSafeInteger(now) || now < this.lastLocal) return;
    this.lastLocal = now;
    if (online === null) return;
    if (online) this.missingSince = undefined;
    if (this.online === undefined) {
      if (online) this.online = true;
      return;
    }
    if (this.online === online) return;
    if (!online) {
      this.missingSince ??= now;
      if (now - this.missingSince < 30000) return;
    }
    this.online = online;
    const change = online ? 'recovered' : 'lost';
    // A delayed SDK callback belongs to one transition and one monitor only.
    // Use two bounded slots so an in-flight loss cannot suppress its recovery.
    const event = ++this.localEvent;
    notify('local', `local-${change}`, { change },
      (args) => event === this.localEvent && args.change === change && this.online === online);
  }
}
