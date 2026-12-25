// Observation-only projection for a single explicit linked comparison.
// No preview, stored authorisation, target scan or command can originate here.
import { authorityView } from './stream5000Authority';
import type { readPowerSnapshot } from './stream5000LocalComparison';

type Snapshot = Awaited<ReturnType<typeof readPowerSnapshot>>;
type Status = 'verified' | 'failed' | 'unknown';
type Row = { status: Status; reason: string; observedAt: number | null };

export function comparisonChecks(sample: Snapshot, main: string, diagnostic: {
  watts: (key: string) => number | null;
  capability: (key: string) => number | null;
  level: (key: string) => number | null;
}) {
  const {
    at, last, values, receipts, version, model,
  } = sample;
  const row = (status: Status, reason: string, observedAt: number | null = null): Row => ({
    status, reason, observedAt,
  });
  const stamp = (key: string) => {
    const time = receipts[key];
    return typeof time === 'number' && Number.isSafeInteger(time) && time >= at && time <= last ? time : null;
  };
  const check = (keys: string[], predicate: (value: unknown) => boolean | null) => {
    const observations = keys.map((key) => ({ time: stamp(key), pass: predicate(values[key]) }));
    const failed = observations.find((x) => x.time !== null && x.pass === false);
    if (failed) return row('failed', 'conflict', failed.time);
    if (observations.some((x) => x.time === null || x.pass === null)) return row('unknown', 'missing');
    return row('verified', 'snapshot', Math.max(...observations.map((x) => x.time!)));
  };
  const zero = (value: unknown) => (typeof value === 'number' && Number.isInteger(value)
    && value >= 0 && value < 65535 ? value === 0 : null);
  const latest = (keys: string[]) => {
    const times = keys.map(stamp);
    return times.every((t): t is number => t !== null) ? Math.max(...times) : null;
  };
  const direction = (charge: boolean) => {
    const keys = charge ? ['availableCharge', 'chargeLimit', 'portInput', 'meterInput', 'inverterInput']
      : ['availableDischarge', 'dischargeLimit', 'portOutput', 'meterOutput', 'inverterOutput'];
    if (sample.limitProfile === 'stream134') keys.pop();
    const limits = keys.map((key, i) => (i === 0 ? diagnostic.capability(key) : diagnostic.watts(key)));
    const zeroAt = limits.indexOf(0);
    if (zeroAt !== -1) return row('failed', 'zero', stamp(keys[zeroAt]));
    const time = latest(keys);
    if (time === null || !limits.every((w) => w !== null && w > 0)) return row('unknown', 'missing');
    if (sample.limitProfile === 'stream134') return row('unknown', 'unconfirmed', time);
    return row('verified', 'positive', time);
  };
  const first = stamp('firmwareStart');
  const end = stamp('firmware');
  // Firmware and the main role have already been bracketed by readScoped.
  // Never reflect an address, arbitrary string, serial or group in the result.
  const identified = (model === 'ES21' || model === 'ES22') && main.startsWith(model)
    && typeof version === 'string' && /^(?:\d{1,3}\.){3}\d{1,3}$/.test(version)
    && version.split('.').every((n) => String(Number(n)) === n && Number(n) <= 255)
    && version !== '0.0.0.0' && version !== '255.255.255.255'
    && values.firmware === version && first !== null && end !== null && first <= end
    && /^[a-f0-9]{64}$/.test(sample.groupKey);
  const levels = () => {
    const keys = ['soc', 'floor', 'ceiling'];
    const [soc, floor, ceiling] = keys.map(diagnostic.level);
    const time = latest(keys);
    if (time === null || soc === null || floor === null || ceiling === null) return row('unknown', 'missing');
    if (floor > ceiling || soc < floor || soc > ceiling) return row('failed', 'conflict', time);
    return row('verified', 'snapshot', time);
  };
  const invalidLoad = stamp('load') !== null && sample.loadStatus === 'invalid';
  const onGrid = (value: unknown) => {
    if (value === 'onGrid') return true;
    return value === 'offGrid' ? false : null;
  };
  return {
    decision: 'hold' as const,
    evaluatedAt: last,
    authority: authorityView(identified ? model : null, identified ? version : null, diagnostic, sample.limitProfile === 'stream134'),
    model: identified ? model : null,
    firmware: identified ? version : null,
    checks: {
      main: identified ? row('verified', 'snapshot', last) : row('unknown', 'missing'),
      grid: check(['connection'], onGrid),
      faults: check(['faults'], zero),
      selector: check(['point', 'pointAfter'], zero),
      charge: direction(true),
      discharge: direction(false),
      levels: levels(),
      load: invalidLoad ? row('failed', 'conflict', stamp('load')) : row('unknown', 'unconfirmed'),
      target: row('unknown', 'separate'),
      backup: row('unknown', 'unconfirmed'),
      members: row('unknown', 'unconfirmed'),
      stability: row('unknown', 'unconfirmed'),
      measurement: row('unknown', 'unconfirmed'),
      tasks: row('unknown', 'unconfirmed'),
      recovery: row('unknown', 'unconfirmed'),
    },
  };
}
