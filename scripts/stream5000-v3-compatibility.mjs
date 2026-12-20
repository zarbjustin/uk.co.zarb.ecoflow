// Offline schema comparison only. No network, credentials or app import.
// https://cdn-fe.ecoflow.com/69dc953de3f384f94257f6a2/20261117/cloud-api.html
// The V3 telemetry endpoint addresses one device. It cannot prove linked-system
// scope, meter identity, device control state or the meaning of a battery cap.
export function inspectV3Telemetry(envelope, expectedSerial, now) {
  if (typeof expectedSerial !== 'string' || !/^ES2[12][A-Z0-9]{4,12}$/.test(expectedSerial)
    || !Number.isSafeInteger(now) || now <= 0 || envelope?.message !== 'success'
    || typeof envelope.requestId !== 'string' || !envelope.requestId.trim()) return null;
  const { data } = envelope;
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.sn !== expectedSerial
    || data.online !== 1 || typeof data.timestamp !== 'string'
    || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(data.timestamp)) return null;
  const time = Date.parse(data.timestamp);
  if (!Number.isSafeInteger(time) || time <= 0 || time > now || now - time >= 30000
    || new Date(time).toISOString().slice(0,19) !== data.timestamp.slice(0,19)) return null;
  const values = {};
  for (const key of ['solarPower','batteryPower','loadPower','gridPower','batterySoc','maxChargePower','maxDischargePower']) {
    const value = data[key];
    if (!Number.isFinite(value) || Math.abs(value) > 100000) continue;
    if (value < 0 && key !== 'gridPower' && key !== 'batteryPower') continue;
    if (key === 'batterySoc' && (!Number.isInteger(value) || value > 100)) continue;
    if (key.startsWith('max') && !Number.isInteger(value)) continue;
    values[key] = value;
  }
  return Object.keys(values).length ? { ageMs: now - time, values } : null;
}
