'use strict';
// Local offline arithmetic only. No device identifiers, credentials or packet capture needed.
// Compare each interval with its own independent reference, never silently shift the reference window.
const unknown = { hardwareValidated: false, contributesToEnergy: false, status: 'unavailable' };
const bounded = value => Number.isFinite(value) && value >= 0 && value <= 1e12;
const time = value => Number.isSafeInteger(value) && value > 0;

function compareReference(point, reference) {
  const period = point?.interval;
  if (!period || !['compared', 'opposite', 'one_sided', 'flat'].includes(point.status)
    || !time(period.startAt) || !time(period.endAt) || period.endAt <= period.startAt
    || period.endAt - period.startAt > 120000 || period.elapsedMs !== period.endAt - period.startAt
    || ![period.startSkewMs, period.endSkewMs].every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms < 5000)
    || period.estimateMs !== period.elapsedMs + period.startSkewMs - period.endSkewMs
    || period.endAt - period.endSkewMs <= period.startAt
    || !['single_phase', 'three_phase_community'].includes(point.wiring)
    || reference?.wiring !== point.wiring || reference?.circuit !== 'same_ct1_incomer'
    || reference?.independent !== true || reference?.unit !== 'Wh' || reference?.complete !== true
    || reference?.reset !== false || !bounded(reference.resolutionWh) || reference.resolutionWh === 0) return unknown;
  const { startAt, endAt } = period;
  const meter = reference.startAt === startAt && reference.endAt === endAt;
  const homey = reference.startAt === startAt - period.startSkewMs && reference.endAt === endAt - period.endSkewMs;
  if (!meter && !homey) return unknown;
  const result = { ...unknown, status: 'compared', referenceResolutionWh: reference.resolutionWh };
  for (const direction of ['import', 'export']) {
    const sample = period[direction];
    const expected = reference[direction];
    if (!bounded(expected?.startWh) || !bounded(expected?.endWh) || expected.endWh < expected.startWh
      || !bounded(sample?.nativeWh) || !bounded(sample?.estimatedWh)) return unknown;
    const delta = expected.endWh - expected.startWh;
    result[direction] = {
      referenceWh: delta,
      nativeMinusReferenceWh: meter ? sample.nativeWh - delta : null,
      homeyMinusReferenceWh: homey ? sample.estimatedWh - delta : null,
    };
  }
  return result;
}

module.exports = { compareReference };
if (require.main === module) {
  try {
    const { point, reference } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    const result = compareReference(point, reference);
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== 'compared') process.exitCode = 1;
  } catch {
    console.error('Expected a local JSON object containing point and reference.');
    process.exitCode = 1;
  }
}
