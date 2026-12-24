import { randomUUID } from 'crypto';
import type Homey from 'homey';
import {
  limitDetail, Plan, PlanRequest, powerPlan, PowerSnapshot, request,
} from './stream5000PowerPlan';

const errors = new Set(['invalid', 'limits', 'grid', 'level', 'occupied', 'solar', 'solarLoad', 'faults',
  'busy', 'scope', 'disabled', 'discovery', 'unavailable']);
export function previewError(e: unknown) {
  return e instanceof Error && errors.has(e.message) ? e.message : 'unavailable';
}

export function previewFailure(e: unknown) {
  return { error: previewError(e), ...limitDetail(e) };
}

type Read = (signal: AbortSignal) => Promise<{ snapshot: PowerSnapshot; current: () => boolean }>;
type Cached = { id: string; plan: Plan; current: () => boolean; at: number };

// This cache is private to one aggregate. A Repair tap can never trigger a Flow.
export class PowerPreview {
  private pending?: AbortController;
  private cached?: Cached;
  private next = 0;

  clear() {
    this.pending?.abort();
    this.cached = undefined;
  }

  latest(now: number) {
    const old = this.cached;
    try {
      if (old && now >= old.at && now < old.plan.expires && old.current()) return old;
    } catch { /* A missing main or changed account invalidates the sample. */ }
    this.cached = undefined;
    return undefined;
  }

  async run(input: PlanRequest, read: Read, notify?: (plan: Plan, id: string) => void, signal?: AbortSignal) {
    const intent = request(input);
    if (signal?.aborted) throw Error('unavailable');
    const start = Date.now();
    if (this.pending || start < this.next) throw Error('busy');
    // Bound self-referencing Flows and never queue a request behind an active read.
    this.next = start + 10000;
    this.cached = undefined;
    const active = new AbortController();
    this.pending = active;
    const cancel = () => active.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const { snapshot, current } = await read(active.signal);
      const at = Date.now();
      if (active.signal.aborted || snapshot.at < start || !current()) throw Error('unavailable');
      const plan = powerPlan(intent, snapshot, at);
      if (notify) {
        const id = randomUUID();
        this.cached = {
          plan, current, at, id,
        };
        try {
          notify(plan, id);
        } catch (e) {
          this.cached = undefined;
          throw e;
        }
      }
      return plan;
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.pending = undefined;
    }
  }
}

export function registerPowerPreview(homey: Homey.App['homey']) {
  const fail = (e: unknown) => {
    const detail = limitDetail(e);
    const message = homey.__(`power_preview.${previewError(e)}`);
    if (!detail) return Error(message);
    return Error([message, homey.__(`local_limits.${detail.bound}`),
      homey.__(`power_preview.reason.${detail.reason}`)].join(' · '));
  };
  homey.flow.getActionCard?.('stream_5000_preview_power').registerRunListener(async (args: any) => {
    try {
      await args.device.previewPower(request({ ...args, mode: args.strategy }));
      return true;
    } catch (e) {
      throw fail(e);
    }
  });
  homey.flow.getDeviceTriggerCard?.('stream_5000_power_previewed').registerRunListener((args: any, state: any) => {
    const current = args.device.latestPowerPreview();
    return !!current && current.id === state?.id;
  });
  homey.flow.getConditionCard('stream_5000_preview_at_least').registerRunListener((args: any) => {
    const current = args.device.latestPowerPreview();
    // Reject both ordinary and inverted conditions on missing evidence.
    if (!current) throw fail(Error('unavailable'));
    const { mode, watts } = request({
      mode: args.strategy, watts: args.watts, minutes: 1, stopAt: 50,
    });
    return current.plan.mode === mode && current.plan.watts >= watts;
  });
}
