import type { Stream5000OfficialSocClient } from './stream5000OfficialSoc';
import { isSupportedStream5000Sn } from './stream5000Models';
import { CONFIGURATION_MAX_AGE_MS, type Stream5000ConfigurationTracker } from './stream5000Configuration';
import { stream5000ConfigurationValues } from './stream5000Readings';

const scopeMs = 30000;
const modes = new Map([
  ['SELF_CONSUMPTION', 'self_consumption'], ['AI_MODE', 'ai_mode'], ['TIMER_TASK', 'timer_task'],
  ['POU_MODE', 'pou_mode'], ['EMERGENCY_STOP', 'emergency_stop'],
]);
const valid = (sn: unknown): sn is string => typeof sn === 'string'
  && /^[A-Z0-9]{8,16}$/.test(sn) && isSupportedStream5000Sn(sn);
const flag = (value: unknown) => (typeof value === 'boolean' ? value : undefined);
const percent = (value: unknown) => (typeof value === 'number' && Number.isInteger(value)
  && value >= 0 && value <= 100 ? value : undefined);

// Only the projections below may outlive a request. No quota, identifiers or errors go to the view.
export async function readOverview(client: Stream5000OfficialSocClient, anchor: string, signal: AbortSignal) {
  if (!valid(anchor) || signal.aborted) throw Error('scope');
  const options = { fresh: true, signal };
  const main = await client.getMainSn(anchor, options);
  if (!valid(main) || signal.aborted) throw Error('scope');
  const quota = await client.getQuotaAll(main, options);
  const received = Date.now();
  if (signal.aborted || !quota) throw Error('scope');
  const confirmed = await client.getMainSn(anchor, options);
  if (signal.aborted || confirmed !== main) throw Error('scope');
  return {
    main,
    received,
    mode: typeof quota.workMode === 'string' ? modes.get(quota.workMode) : undefined,
    reserve: flag(quota['bpBackupConfig-backupSocOnOff']),
    level: percent(quota['bpBackupConfig-backupSoc']),
    feed: flag(quota['powerParameterConfig-feedToGridLimitOnOff']),
  };
}

type Sample = Awaited<ReturnType<typeof readOverview>>;
type Fetch = (signal: AbortSignal) => Promise<Sample>;
type Receipt = { sample: Sample; started: number };

/** Per aggregate, only on demand. Share simultaneous checks and bound retries after a failure. */
export class OverviewSession {
  private request?: { anchor: string; epoch: number; started: number; abort: AbortController; result: Promise<Sample> };

  clear() {
    this.request?.abort.abort();
    this.request = undefined;
  }

  async read(anchor: string, epoch: number, fetch: Fetch): Promise<Receipt> {
    const now = Date.now();
    if (!Number.isSafeInteger(now) || now <= 0) throw Error('clock');
    const last = this.request;
    if (last && (last.anchor !== anchor || last.epoch !== epoch || now < last.started || now - last.started >= scopeMs)) {
      this.clear();
    }
    if (!this.request) {
      const abort = new AbortController();
      this.request = {
        anchor,
        epoch,
        started: now,
        abort,
        result: fetch(abort.signal).then((sample) => {
          const end = Date.now();
          if (!Number.isSafeInteger(end) || end < sample.received || end - now >= 5000) throw Error('expired');
          return sample;
        }),
      };
    }
    const current = this.request;
    const sample = await current.result;
    if (current !== this.request || current.abort.signal.aborted || !Number.isSafeInteger(sample.received)
      || sample.received < current.started || sample.received - current.started >= 5000) throw Error('expired');
    return { sample, started: current.started };
  }
}

type Observation = {
  value: string | number | boolean | null;
  source: 'api' | 'app' | 'both' | 'conflict' | 'unknown';
  ageSec?: number;
};

/** Only pass the configuration of the verified main. Re-evaluate app changes on every use. */
export function systemOverview(
  { sample, started }: Receipt, config: ReturnType<Stream5000ConfigurationTracker['snapshot']> | undefined, now: number,
) {
  if (!Number.isSafeInteger(now) || now < sample.received || now - started >= scopeMs) throw Error('expired');
  const app = stream5000ConfigurationValues(config);
  const age = Math.ceil((now - sample.received) / 1000);
  let validMs = scopeMs - (now - started);
  function field(key: string, value: Observation['value'], official?: Observation['value']): Observation {
    const ageSec = config?.values?.[key]?.ageSec;
    const good = value != null && typeof ageSec === 'number' && Number.isSafeInteger(ageSec) && ageSec >= 0 && (ageSec + 1) * 1000 < CONFIGURATION_MAX_AGE_MS;
    if (good) validMs = Math.min(validMs, CONFIGURATION_MAX_AGE_MS - (ageSec + 1) * 1000);
    if (official != null) {
      if (good && value !== official) return { value: null, source: 'conflict' };
      return { value: official, source: good ? 'both' : 'api', ageSec: good ? Math.max(age, ageSec + 1) : age };
    }
    return good ? { value, source: 'app', ageSec: ageSec + 1 } : { value: null, source: 'unknown' };
  }
  const enabled = app.stream_5000_backup_reserve_state;
  // Keep the API's own vocabulary when no recent app observation corroborates it.
  const appMode = app.stream_5000_mode;
  const compatible = (appMode === 'self_powered' && sample.mode === 'self_consumption')
    || (appMode === 'intelligent_plus' && sample.mode === 'ai_mode')
    || (appMode === 'custom' && sample.mode === 'timer_task');
  const mode = field('mode', appMode, compatible ? appMode : sample.mode);
  if (mode.source === 'api' && sample.mode) mode.value = sample.mode;
  const rows = {
    mode,
    reserve: field('backupReserveEnabled', enabled === null ? null : enabled === 'enabled', sample.reserve),
    level: field('backupReservePct', app.stream_5000_backup_reserve, sample.level),
    lower: field('minDischargeSocPct', app.stream_5000_discharge_limit),
    upper: field('maxChargeSocPct', app.stream_5000_charge_limit),
    input: field('maxGridInputW', app.stream_5000_grid_input_limit),
    output: field('maxGridOutputW', app.stream_5000_grid_output_limit),
    feed: field('', null, sample.feed),
  };
  return { rows, validMs };
}
