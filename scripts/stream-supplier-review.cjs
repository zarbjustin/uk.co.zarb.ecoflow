'use strict';

// Offline only. Caller pins one property, EDF meter and Homey device for the
// entire window. Never query a supplier, publish a reading or return identities.
const { counterLayout } = require('./stream-startup-probe.cjs');
const hour = 3600000;
const validTime = (t, ms) => t === undefined || t === ms || (typeof t === 'string'
  && /(?:Z|[+-]\d{2}:\d{2})$/.test(t) && Date.parse(t) === ms);
// The EDF daily projection omits optional metadata. When a source supplies
// provenance, never discard an explicit conflict with the reviewed boundary.
function consistentDay(supplier, ref, start, end) {
  return (ref.estimated === undefined || ref.estimated === false)
    && (ref.meterId === undefined || (typeof ref.meterId === 'string'
      && !!ref.meterId.trim() && ref.meterId === supplier.meterId))
    && validTime(ref.start,start) && validTime(ref.end,end);
}
const uk = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23',
});
const dateOf = time => new Date(time).toISOString().slice(0, 10);
const midnight = utc => utc - Number(uk.format(utc)) * hour;
const good = n => Number.isFinite(n) && n >= 0 && n <= 1e9;
const wh = kwh => Math.round(kwh * 1000);
const percentage = (delta, ref) => ref > 0 ? Math.round(100000 * delta / ref) / 1000 : null;
const unique = (reports, date) => {
  const rows = reports.filter(r => r?.date === date);
  return rows.length === 1 ? rows[0] : undefined;
};

function aligned(report, key, id, start, end) {
  const map = report?.electricity?.devices?.[key];
  if (!map || !Object.hasOwn(map, id)) return false;
  const per = key + 'Period';
  const period = report.electricity[per];
  const hours = Object.entries(report.subReports ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const devices = Object.values(map);
  if (!good(period) || !devices.every(value => good(value?.period)) || hours.length !== (end - start) / hour
    || !hours.every(([ts, r], i) => ts === new Date(start + i * hour).toISOString() && good(r?.electricity?.[per]))) return false;
  return Math.abs(devices.reduce((s, v) => s + v.period, 0) - period) < 1e-7
    && Math.abs(hours.reduce((s, [, v]) => s + v.electricity[per], 0) - period) < 1e-7;
}

// Optional cross-check against private, version-pinned minute observations.
// Each midnight must be strictly bracketed. No interpolation, estimates or
// inference that the sample's completion was the exact time of the reading.
function bracket(study, deviceId, direction, start, end, opening, closing, reference) {
  if (study?.deviceId !== deviceId || !Array.isArray(study.samples)
      || !/^\d+\.\d+\.\d+$/.test(study.version)) return null;
  const roles = counterLayout().find(([name]) => name === 'smartmeter_dual_ct_energy')[1];
  const column = roles[direction === 'imported' ? 0 : 1];
  const rows = study.samples.filter(s=>s?.at >= start - 75000 && s?.at <= end + 75000);
  const value = s => s.counters[column];
  for(const [i,s] of rows.entries()) {
    const prior = rows[i-1];
    if (!Number.isSafeInteger(s.at) || !Number.isSafeInteger(s.began) || !Number.isSafeInteger(s.slot)
        || s.at < s.began || s.at - s.began > 10000 || s.version !== study.version
        || s.readFailed || s.definitionsMatch !== true || s.sameGroup === false || s.checkpointFailures !== 0
        || !Array.isArray(s.counters) || s.counters.length !== 8 || !good(value(s))
        || (prior && (prior.slot + 1 !== s.slot || Math.abs(s.at - prior.at - 60000) > 10000
          || value(s) < value(prior)))) return null;
  }
  const before = t => rows.findLast(s=>s.at <= t);
  const after = t => rows.find(s=>s.began >= t);
  const a = before(start); const b = after(start); const c = before(end); const d = after(end);
  if (!a || !b || !c || !d || b.at - start > 75000 || end - c.at > 75000
      || opening < value(a) || opening > value(b) || closing < value(c) || closing > value(d)) return null;
  const lo = value(c)-value(b)-reference;
  const hi = value(d)-value(a)-reference;
  return { lowWh:wh(lo), highWh:wh(hi), lowPercent:percentage(lo,reference), highPercent:percentage(hi,reference) };
}

function reviewWindow({ startDate, dayCount, asOf, sameProperty, deviceId, direction, supplier, reports, study }) {
  const first = Date.parse(startDate);
  if (!Number.isFinite(first) || first < Date.UTC(2000, 0) || dateOf(first) !== startDate
    || !Number.isInteger(dayCount) || dayCount < 1 || dayCount > 366 || !Number.isSafeInteger(asOf)
    || !['imported', 'exported'].includes(direction) || !Array.isArray(reports)) throw Error('Invalid review window');
  const rows = [];
  let reference = 0; let movement = 0; let periods = 0; let count = 0;
  for (let i = 0; i < dayCount; i++) {
    const utc = first + i * 24 * hour;
    const date = dateOf(utc);
    const start = midnight(utc);
    const end = midnight(utc + 24 * hour);
    const expected = (end - start) / (hour / 2);
    const reject = reason => rows.push({ date, reason });
    if (sameProperty !== true || typeof deviceId !== 'string' || !deviceId.trim()) reject('scope_unverified');
    else if (end > asOf) reject('open_day');
    else if (!supplier || supplier.kind !== (direction === 'imported' ? 'electricity' : 'export')) reject('no_matching_register');
    else {
      const ref = supplier.days?.[date];
      if (ref?.date !== date || ref.complete !== true || ref.expected !== expected || ref.count !== expected
        || ref.unit !== 'kWh' || !good(ref.kwh)) { reject('supplier_incomplete'); continue; }
      if (!consistentDay(supplier,ref,start,end)) { reject('supplier_provenance'); continue; }
      const day = unique(reports, date);
      const prior = unique(reports, dateOf(utc - 24 * hour));
      const before = prior?.electricity?.devices?.[direction];
      const current = day?.electricity?.devices?.[direction];
      if (!before || !current || !Object.hasOwn(before, deviceId) || !Object.hasOwn(current, deviceId)
        || !good(before[deviceId]?.total) || !good(current[deviceId]?.total)) { reject('missing_boundary'); continue; }
      const change = current[deviceId].total - before[deviceId].total;
      if (change < 0) { reject('counter_decrease'); continue; }
      if (!aligned(day, direction, deviceId, start, end)) { reject('homey_incomplete'); continue; }
      const bounds = study === undefined ? null : bracket(study,deviceId,direction,start,end,
        before[deviceId].total,current[deviceId].total,ref.kwh);
      if (study !== undefined && !bounds) { reject('unverified_bracket'); continue; }
      const period = current[deviceId].period;
      count += expected;
      movement += change;
      reference += ref.kwh;
      periods += period;
      rows.push({ date, expected, ...(bounds ? { bounds } : {}), otherContributors: Object.keys(current).length - 1,
        differenceWh: wh(change - ref.kwh), differencePercent: percentage(change - ref.kwh, ref.kwh),
        periodMinusCounterWh: wh(period - change) });
    }
  }
  const matched = rows.filter(r => !r.reason).length;
  return { direction, matched, rows, summary: matched !== dayCount ? null : {
    supplierIntervals: count, differenceWh: wh(movement - reference),
    differencePercent: percentage(movement - reference, reference), periodMinusCounterWh: wh(periods - movement),
  } };
}

// Secondary diagnostic only. These Insights streams can share the same
// underlying measurements, smoothing and stale values. Only report grouped
// differences. Never promote these estimates to independent meter evidence.
function reviewGapWindows({ start, windows, readings, study, deviceId, direction }) {
  const { reviewInterval } = require('./stream-startup-audit.cjs');
  const minute = 60000;
  const sign = direction === 'imported' ? 1 : -1;
  if (!Number.isSafeInteger(start) || start <= 0 || start % minute || !Number.isInteger(windows)
      || windows < 1 || windows > 288 || !['imported','exported'].includes(direction)
      || typeof deviceId !== 'string' || !deviceId.trim() || study?.deviceId !== deviceId || readings?.deviceId !== deviceId
      || !Array.isArray(study.samples) || !/^\d+\.\d+\.\d+$/.test(study.version)) throw Error('Invalid study scope');
  const sources = [readings.power,readings[direction],readings[sign === 1 ? 'exported' : 'imported']];
  const empty = () => ({ windows:0, sumOfRoundedWh:0, interruptions:0, observedRecoveryMs:0 });
  const bucket = () => ({ ...empty(), coveredMs:0, uncoveredMs:0 });
  const accounting = { covered:bucket(), gapped:bucket(), pending:bucket(), unknown:bucket() };
  const result = { uninterrupted:empty(), interrupted:empty(), relayed:empty(), unverified:0, accounting };
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  const fields = ['interruptions','recoveries','delayedRefreshes','clockBreaks','unresolvedGaps','observedRecoveryMs'];
  for (let w = 0; w < windows; w++) {
    const from = start + w*10*minute;
    const to = from + 10*minute;
    const rows = study.samples.filter(s=>s?.at >= from && s.at <= to+10000);
    const ticks = rows.map(s=>s.coverage?.ct);
    if (rows.length !== 11 || !rows.every((s,i)=>{
      const t = from + i*minute;
      return valid(s.slot) && valid(s.began) && valid(s.at) && s.began >= t && s.at >= s.began && s.at <= t + 10000
        && s.version === study.version && !s.readFailed && s.definitionsMatch === true
        && s.checkpointFailures === 0 && s.sameGroup !== false && (!i || s.slot === rows[i-1].slot+1)
        && fields.every(k=>valid(ticks[i]?.[k]) && (!i || ticks[i][k] >= ticks[i-1][k]));
    })) { result.unverified++; continue; }
    const a=ticks[0]; const b=ticks[10];
    const changes=b.interruptions-a.interruptions;
    if (['delayedRefreshes','clockBreaks','unresolvedGaps'].some(k=>b[k]!==a[k])
        || a.interruptions!==a.recoveries || b.interruptions!==b.recoveries
        || (!changes && b.observedRecoveryMs!==a.observedRecoveryMs)) { result.unverified++; continue; }
    const range = sources.map(s=>({step:s?.step, values:Array.isArray(s?.values)
      ? s.values.filter(p=>Date.parse(p?.t)>=from && Date.parse(p.t)<=to) : []}));
    const check = reviewInterval(...range,sign);
    if (check.reason !== 'estimate_only' || check.minutes !== 10) { result.unverified++; continue; }
    // The original grouping describes visible power only. A linked battery
    // can cover the display even when CT1 contributes no accounting samples.
    const hasRelay = ticks.some(t=>t.relay !== undefined);
    if (hasRelay && ticks.some((t,i)=>!valid(t.relay) || (i && t.relay < ticks[i-1].relay))) {
      result.unverified++;
      continue;
    }
    const stat = changes ? result.interrupted : b.relay > a.relay ? result.relayed : result.uninterrupted;
    stat.windows++;
    stat.sumOfRoundedWh += check.differenceWh;
    stat.interruptions += changes;
    stat.observedRecoveryMs += b.observedRecoveryMs-a.observedRecoveryMs;
    const kind = accountingClass(rows);
    const group = accounting[kind.label];
    group.windows++;
    group.sumOfRoundedWh += check.differenceWh;
    group.interruptions += changes;
    group.observedRecoveryMs += b.observedRecoveryMs-a.observedRecoveryMs;
    group.coveredMs += kind.coveredMs;
    group.uncoveredMs += kind.uncoveredMs;
  }
  return result;
}
function accountingClass(rows) {
  const { accountingStudy } = require('./stream-soak-intervals.cjs');
  const { DUAL_CT_LIVE_INTERVAL_MS } = require('../.homeybuild/lib/dualCtLiveDelivery');
  const series = accountingStudy();
  for (const [i,row] of rows.entries()) {
    const previous = rows[i-1];
    series.observe(row.coverage.ctIntervals, previous?.coverage.ctIntervals,
      previous ? row.at-previous.at : 0, i === 0);
  }
  const r=series.report();
  if (r.unverified || r.compared !== rows.length-1 || r.tailMs === null) {
    return {label:'unknown',coveredMs:0,uncoveredMs:0};
  }
  // A pause can cross an endpoint. Do not assign an unclosed duration to
  // either ten-minute window or silently mark a known reset as continuous.
  const pending = r.tailMs >= DUAL_CT_LIVE_INTERVAL_MS
    || (!r.uncoveredMs && (r.socketChanges || r.sequenceResets || r.deliveryGaps || r.backpressure));
  return {label:pending?'pending':r.uncoveredMs?'gapped':'covered',
    coveredMs:r.coveredMs,uncoveredMs:r.uncoveredMs};
}

module.exports = { reviewWindow, reviewGapWindows };
