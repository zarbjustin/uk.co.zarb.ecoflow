import { bounded } from './energyAdvice';

type Point = { at: number; w: number; ms: number; wh: number; start: number };
type Match = { first: number; second: number; at: number; began: number; weak: number; sent: boolean };
const maxGap = 30000;
const sameTime = 2000;
const pv = 'stream_unit_power_pv';
const keys = ['stream_unit_power_ac1', 'stream_unit_power_ac2', 'stream_5000_socket_power',
  ...[1, 2, 3, 4].map((i) => pv + i)];
const mapped = (key: string) => keys.includes(key) || /^onoff\.ac[12]$/.test(key);

// Read-only, one short-lived trace per channel. No account, counter, Energy or
// network joins. The two peers must be on this physical monitor.
export class UnitChannels {
  private readonly points = new Map<string, Point>();
  private readonly pairs = new Map<number, Match>();

  accept(key: string, value: unknown, at: number, now: number) {
    if (!mapped(key)) return;
    const relay = key.startsWith('onoff.');
    const prev = this.points.get(key);
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(at) || at <= 0 || at > now || now - at >= maxGap
      || (relay ? typeof value !== 'boolean' : !bounded(value, 0, 100000))) {
      this.points.delete(key);
      this.clearPairs(key);
      return;
    }
    const w = Number(value);
    if (prev && at <= prev.at) {
      if (at === prev.at && w !== prev.w) {
        this.points.delete(key);
        this.clearPairs(key);
      }
      return;
    }
    const dt = prev && at - prev.at < maxGap ? at - prev.at : 0;
    this.points.set(key, prev && dt ? {
      w, at, start: prev.start, ms: prev.ms + dt, wh: prev.wh + ((w + prev.w) * dt) / 7200000,
    } : {
      w, at, start: at, wh: 0, ms: 0,
    });
    if (!key.startsWith(pv)) return;
    const i = Number(key.slice(-1));
    for (let j = 1; j <= 4; j++) {
      if (j !== i) this.join(Math.min(i, j), Math.max(i, j));
    }
  }

  private clearPairs(key: string) {
    if (!key.startsWith(pv)) return;
    const id = Number(key.slice(-1));
    for (const k of this.pairs.keys()) {
      if (k % 10 === id || Math.floor(k / 10) === id) this.pairs.delete(k);
    }
  }

  private join(a: number, b: number) {
    const id = a * 10 + b;
    const first = this.points.get(pv + a);
    const second = this.points.get(pv + b);
    if (!first || !second) return;
    const old = this.pairs.get(id);
    const at = Math.max(first.at, second.at);
    if (old && (first.at <= old.first || second.at <= old.second)) return;
    if (Math.abs(first.at - second.at) > sameTime) {
      this.pairs.delete(id);
      return;
    }
    const max = Math.max(first.w, second.w);
    let weak = 0;
    if (max >= 150 && Math.min(first.w, second.w) <= max * 0.25 && first.w > 0 && second.w > 0) {
      weak = first.w < second.w ? a : b;
    }
    const same = old && old.weak === weak && at - old.at < maxGap && old.at >= Math.max(first.start, second.start);
    this.pairs.set(id, {
      first: first.at, second: second.at, at, weak, began: same ? old.began : at, sent: same ? old.sent : false,
    });
  }

  snapshot(now: number) {
    const fresh = (key: string) => {
      const p = this.points.get(key);
      return p && p.at <= now && now - p.at < maxGap ? p : undefined;
    };
    return keys.flatMap((key) => {
      const p = fresh(key);
      const solar = key.startsWith(pv);
      const index = key === 'stream_5000_socket_power' ? 0 : Number(key.slice(-1));
      const relay = !solar && index ? fresh(`onoff.ac${index}`) : undefined;
      if (!p && !relay) return [];
      return [{
        solar,
        index,
        watts: p?.w ?? null,
        state: relay ? relay.w === 1 : null,
        ageSec: p ? Math.floor((now - p.at) / 1000) : null,
        wh: solar && p && p.ms ? p.wh : null,
        seconds: p ? Math.floor(p.ms / 1000) : 0,
      }];
    });
  }

  compare(args: Record<string, unknown>, now: number) {
    const { first, second, exposure } = args;
    if (!bounded(first, 1, 4) || !Number.isInteger(first) || !bounded(second, 1, 4)
      || !Number.isInteger(second) || first === second || (exposure !== 'matched' && exposure !== 'shade')) throw Error('PV pair');
    const id = Math.min(first, second) * 10 + Math.max(first, second);
    const current = this.pairs.get(id);
    if (exposure !== 'matched') this.pairs.delete(id);
    if (!current || !Number.isSafeInteger(now) || now < current.at || now - Math.min(current.first, current.second) >= maxGap
      || current.first !== this.points.get(pv + Math.min(first, second))?.at
      || current.second !== this.points.get(pv + Math.max(first, second))?.at) throw Error('PV data');
    const held = exposure === 'matched' && current.weak ? Math.floor((current.at - current.began) / 1000) : 0;
    const advisory = held >= 300 && !current.sent;
    if (advisory) current.sent = true;
    return {
      first_w: this.points.get(pv + first)!.w,
      second_w: this.points.get(pv + second)!.w,
      held_seconds: held,
      weaker_input: held >= 300 ? current.weak : 0,
      advisory,
    };
  }
}

const traces = new WeakMap<object, UnitChannels>();

export function recordChannel(device: object, key: string, value: unknown, at: number) {
  if (!mapped(key)) return;
  if (!traces.has(device)) traces.set(device, new UnitChannels());
  traces.get(device)!.accept(key, value, at, Date.now());
}

export function unitSnapshot(device: object, now: number) {
  return traces.get(device)?.snapshot(now);
}

export function resetChannels(device: object) {
  traces.delete(device);
}

export function comparePanels(args: any) {
  const trace = traces.get(args.device);
  if (!trace || args.device.getAvailable() !== true) throw Error('PV unavailable');
  return trace.compare(args, Date.now());
}
