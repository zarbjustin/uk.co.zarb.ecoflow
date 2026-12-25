import { type Sample, valid, bounded } from './energyAdvice';
import { FORECAST_FLOW_TTL_MS } from './forecastFlowReadings';

const hour = 3600000;
export type HourlyWeather = { end: string; radiation: number }[];

export function parseHours(data: any): HourlyWeather | undefined {
  const times = data?.hourly?.time;
  const values = data?.hourly?.shortwave_radiation;
  if (data?.hourly_units?.shortwave_radiation !== 'W/m²' || !Array.isArray(times) || !Array.isArray(values)
    || !times.length || times.length !== values.length || times.length > 52) return undefined;
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  const hours: HourlyWeather = [];
  for (let i = 0; i < times.length; i += 1) {
    const end = times[i];
    if (typeof end !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:00$/.test(end)) continue;
    if (seen.has(end)) duplicate.add(end);
    seen.add(end);
    if (bounded(values[i], 0, 2000)) hours.push({ end, radiation: values[i] });
  }
  return hours.filter((item) => !duplicate.has(item.end));
}

function clock(zone: string) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  return (now: number) => {
    const p = Object.fromEntries(fmt.formatToParts(now).map(({ type, value }) => [type, value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  };
}

type Bucket = { wh: number; ms: number; edge?: number; expected: number; at: number };
// In-memory estimates only. Freeze each forecast before the measured hour.
// Open-Meteo hourly shortwave_radiation is averaged over the preceding hour.
export class HourlySolar {
  private readonly hours = new Map<number, Bucket>();
  private previous?: Sample;
  private route?: string;
  private key?: string;
  private zone?: string;
  private offset = 0;

  forecast(data: HourlyWeather, factor: number, requested: number, received: number, zone: string, key: string) {
    if (!Number.isSafeInteger(received) || !Number.isSafeInteger(requested) || !zone || !key || received < requested
      || received - requested >= FORECAST_FLOW_TTL_MS || !bounded(factor, 0.05, 5)) return;
    const label = clock(zone);
    if (key !== this.key || zone !== this.zone) {
      this.hours.clear();
      this.previous = undefined;
      this.key = key;
      this.zone = zone;
    }
    this.offset = ((Number(label(received).slice(-2)) - new Date(received).getUTCMinutes() + 60) % 60) * 60000;
    const index = new Map(data.map(({ end, radiation }) => [end, radiation]));
    const next = Math.ceil((received + this.offset) / hour) * hour - this.offset;
    for (const time of this.hours.keys()) if (time < next - 3 * hour || time > next + 6 * hour) this.hours.delete(time);
    for (let start = next; start + hour - requested < FORECAST_FLOW_TTL_MS; start += hour) {
      const end = start + hour;
      const stamp = label(end);
      const radiation = index.get(stamp);
      // Withhold repeated wall-clock labels and non-hour DST transitions.
      if (!bounded(radiation, 0, 2000) || !stamp.endsWith(':00') || label(start) === stamp
        || label(end + hour) === stamp || label(start - hour) === label(start)) continue;
      this.hours.set(start, {
        wh: 0, ms: 0, expected: radiation * 3.6 * factor, at: requested,
      });
    }
  }

  observe(sample: Sample | undefined, main: string | undefined, now: number) {
    if (!this.key) return;
    const prior = this.previous;
    if (!main || !valid(sample, now) || !Number.isSafeInteger(sample.at) || !bounded(sample.value, 0, 100000)) {
      this.previous = undefined;
      return;
    }
    if (this.route && (this.route !== main || (prior && prior.epoch !== sample.epoch))) this.hours.clear();
    if (prior && sample.at < prior.at) {
      this.hours.clear();
      this.previous = undefined;
      return;
    }
    this.route = main;
    this.previous = sample;
    if (!prior || prior.epoch !== sample.epoch || sample.at <= prior.at || sample.at >= prior.until
      || sample.at - prior.at > 120000) return;
    const slope = (sample.value - prior.value) / (sample.at - prior.at);
    let cursor = prior.at;
    while (cursor < sample.at) {
      const start = Math.floor((cursor + this.offset) / hour) * hour - this.offset;
      const end = Math.min(sample.at, start + hour);
      const bucket = this.hours.get(start);
      if (bucket && cursor === (bucket.edge ?? start)) {
        bucket.edge = end;
        const dt = end - cursor;
        bucket.ms += dt;
        bucket.wh += ((prior.value + (cursor - prior.at + dt / 2) * slope) * dt) / hour;
      }
      cursor = end;
    }
  }

  result(now: number, main: string | undefined, key: string) {
    const start = (Math.floor((now + this.offset) / hour) - 1) * hour - this.offset;
    const b = this.hours.get(start);
    if (!main || main !== this.route || key !== this.key || !b?.at || now < b.at || start + hour > now
      || b.ms !== hour || b.edge !== start + hour || b.expected <= 0 || !Number.isFinite(b.wh)) throw Error('No complete daylight comparison');
    return {
      expected_wh: b.expected, measured_wh: b.wh, difference_wh: b.wh - b.expected, hour_start: start / 1000,
    };
  }
}
