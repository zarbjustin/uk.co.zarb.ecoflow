import { taskTimeline } from './streamTaskTimeline';
import { valid, type Sample } from './energyAdvice';
import { chargingState } from './streamAc5000Mapping';

type Fields = Parameters<typeof taskTimeline>[0];
type Change = 'mismatch' | 'recovery';
type Activity = 'unknown' | 'clock' | 'zero' | 'overlap' | 'gap' | 'match' | 'waiting' | 'mismatch';

function assess(values: Fields, now: number, zone: string, power?: Sample) {
  const task = taskTimeline(values, now, zone);
  if (task.state !== 'clockMatch' || !('start' in task) || !Array.isArray(values.tasks?.value)) {
    if (task.state === 'overlap') return { status: 'overlap' } as const;
    if (task.state === 'nextWindow' || task.state === 'noneVisible') return { status: 'clock' } as const;
    return { status: 'unknown' } as const;
  }
  const row = values.tasks.value.find((r) => r.enabled === true && r.startMinute === task.start);
  // Task fields are unsigned by direction. Display the target on the same
  // axis as measured battery power, where discharging is negative.
  const magnitude = task.kind === 'charge' ? row?.chargeW : row?.dischargeW;
  if (!Number.isSafeInteger(magnitude) || magnitude < 0) return { status: 'unknown' } as const;
  const watts = task.kind === 'charge' ? magnitude : -magnitude;
  if (watts === 0) return { status: 'zero' } as const;
  if (!valid(power, now) || now - power.at >= 30000 || Math.abs(power.value) > 100000) return { status: 'gap' } as const;
  // A still-visible power sample from before the window cannot count as evidence.
  const sampled = taskTimeline(values, power.at, zone);
  if (sampled.state !== 'clockMatch' || !('start' in sampled) || sampled.start !== task.start || sampled.end !== task.end
    || sampled.kind !== task.kind) return { status: 'gap' } as const;
  const direction = chargingState(power.value);
  const match = direction === (task.kind === 'charge' ? 'charging' : 'discharging');
  const key = [zone, task.kind, task.start, task.end, watts, row.chargeTargetSoc].join('/');
  return {
    status: match ? 'match' : 'waiting', key, direction, power, watts,
  } as const;
}

export class ScheduleActivity {
  private last?: { main: string; key: string; epoch: unknown; at: number; since: number; mismatch: boolean; waiting: boolean; sign: string };
  private event?: { change: Change; id: number; until: number };
  private serial = 0;

  reset() {
    this.last = undefined;
    this.event = undefined;
  }

  inspect(main: string | undefined, values: Fields, zone: string, power: Sample | undefined, now: number, advance = false) {
    let point;
    try {
      if (main) point = assess(values, now, zone, power);
    } catch { /* An invalid clock zone is not a missed task. */ }
    if (!point?.power || !main) {
      if (advance) this.reset();
      return { status: (point?.status ?? 'unknown') as Activity };
    }
    const { key, direction, watts } = point;
    const { at, epoch, until } = point.power;
    const old = this.last;
    const same = old && old.main === main && old.key === key && old.epoch === epoch
      && at >= old.at && at - old.at < 30000 && (at !== old.at || direction === old.sign);
    const prior = same && old.mismatch;
    const match = point.status === 'match';
    const since = !match && same && old.waiting ? old.since : at;
    const mismatch = !match && at - since >= 120000;
    let change: Change | undefined;
    if (advance) {
      if (mismatch && !prior) change = 'mismatch';
      else if (match && prior) change = 'recovery';
      this.last = {
        main, key, epoch, at, since, mismatch, waiting: !match, sign: direction,
      };
      if (!same || at !== old.at) this.event = undefined;
      if (change) this.event = { change, id: ++this.serial, until: Math.min(until, at + 30000) };
    }
    const retained = this.event && same && at === old.at && now < this.event.until;
    return {
      status: (mismatch ? 'mismatch' : point.status) as Activity,
      direction,
      watts,
      measured: point.power.value,
      seconds: Math.floor((at - since) / 1000),
      event: retained || change ? this.event : undefined,
      change,
    };
  }
}
