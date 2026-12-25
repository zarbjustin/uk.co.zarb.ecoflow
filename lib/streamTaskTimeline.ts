import type { Stream5000Task } from './stream5000Configuration';

type Observation = { value: unknown; at?: number; stale: boolean; clockZone?: string };
const recent = (row: Observation | undefined, now: number) => !!row && row.stale === false && row.at !== undefined
  && Number.isSafeInteger(row.at) && row.at > 0 && now >= row.at && now - row.at < 180000;
const minute = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0 && Number(value) < 1440;

// This feed only has clock times. Never infer a calendar, recurrence or permission
// to control the battery. A clock match is distinct from actual measured power.
export function taskTimeline(values: Record<string, Observation>, now: number, zone: string, power?: number) {
  const mode = recent(values.mode, now) && typeof values.mode.value === 'string'
    && ['custom', 'self_powered', 'intelligent_plus'].includes(values.mode.value) ? values.mode.value : 'unknown';
  const watts = typeof power === 'number' && Number.isFinite(power) ? power : null;
  const result = { mode, watts };
  const hidden = { ...result, state: 'unknown' };
  const item = values.tasks;
  if (!zone || !recent(item, now) || item.clockZone !== zone || !Array.isArray(item.value)
    || item.value.length > 32 || !Number.isSafeInteger(now) || mode !== 'custom') return hidden;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const current = Number(parts.find((p) => p.type === 'hour')?.value) * 60
    + Number(parts.find((p) => p.type === 'minute')?.value);
  const intervals: { start: number; end: number; kind: string; span: number; offset: number }[] = [];
  for (const task of item.value as Stream5000Task[]) {
    if (!task || typeof task.enabled !== 'boolean') return hidden;
    if (!task.enabled) continue;
    const {
      startMinute: start, endMinute: end, chargeW, dischargeW,
    } = task;
    if (!minute(start) || !minute(end) || start === end || (chargeW === undefined) === (dischargeW === undefined)
      || !Number.isSafeInteger(chargeW ?? dischargeW) || Number(chargeW ?? dischargeW) < 0) return hidden;
    const span = (end - start + 1440) % 1440;
    const age = (current - start + 1440) % 1440;
    intervals.push({
      start, end, kind: chargeW === undefined ? 'discharge' : 'charge', span, offset: age < span ? 0 : 1440 - age,
    });
  }
  if (!intervals.length) return { ...result, state: 'noneVisible' };
  intervals.sort((a, b) => a.start - b.start);
  for (let i = 0; i < intervals.length; i += 1) {
    const next = intervals[i + 1]?.start ?? intervals[0].start + 1440;
    if (intervals[i].start + intervals[i].span > next) return { ...result, state: 'overlap' };
  }
  const [{
    start, end, kind, offset,
  }] = intervals.sort((a, b) => a.offset - b.offset);
  return {
    ...result, state: offset ? 'nextWindow' : 'clockMatch', start, end, kind,
  };
}
