import { readStream5000OfficialSoc, Stream5000OfficialSocClient, systemReportValue } from './stream5000OfficialSoc';
import { boundedWatts } from './stream5000LocalComparison';

export type ReportField = 'systemSoc' | 'systemGridW' | 'systemBatteryW' | 'systemPvW' | 'systemLoadW';
export type Report = Partial<Record<ReportField, { value: number; receivedAt: number }>>;
export type CloudReport = { main: string; fields: Report };

export function cloudFields(quota: Record<string, unknown>, receivedAt: number): Report {
  const fields: Report = {};
  for (const [key, field] of [
    ['systemSoc', 'bpSoc'], ['systemGridW', 'gridPwr'], ['systemBatteryW', 'bpPwr'],
    ['systemPvW', 'pvPwr'], ['systemLoadW', 'loadPwr'],
  ] as const) {
    const raw = systemReportValue(quota, field);
    const value = boundedWatts(raw, key === 'systemGridW' || key === 'systemBatteryW');
    if (value !== null && (key !== 'systemSoc' || value <= 100)) fields[key] = { value, receivedAt };
  }
  return fields;
}

type Pending = {
  abort: AbortController;
  consumers: number;
  started: number;
  result: Promise<{ quota: Record<string, unknown>; at: number }>;
};

/**
 * Per-app, account-scoped in-flight monitoring only. Never used by controls,
 * pairing, Energy, or fresh main checks. Completed results are not reused for reads.
 */
export class Stream5000Monitoring {
  private readonly requests = new Map<string, Pending>();
  private readonly reports = new Map<string, CloudReport>();
  private readonly latestLookup = new Map<string, object>();
  private generation = 0;

  clear(): void {
    this.generation += 1;
    this.reports.clear();
    this.latestLookup.clear();
    for (const pending of this.requests.values()) pending.abort.abort();
    this.requests.clear();
  }

  latest(account: string, address: string): CloudReport | undefined {
    return this.reports.get(JSON.stringify([account, address]));
  }

  async read(
    client: Stream5000OfficialSocClient, account: string, address: string,
    signal: AbortSignal, current: () => boolean,
  ) {
    const key = JSON.stringify([account, address]);
    const { generation } = this;
    const active = () => generation === this.generation && !signal.aborted && current();
    if (!active() || !account) return null;
    this.reports.delete(key);
    if (this.latestLookup.size >= 64) this.latestLookup.clear();
    const lookup = {};
    this.latestLookup.set(key, lookup);
    let report: CloudReport | undefined;
    let started = Infinity;
    const sample = await readStream5000OfficialSoc({
      getMainSn: (sn, options) => client.getMainSn(sn, options),
      getQuotaAll: async (main) => {
        if (!active()) return {};
        const shared = await this.quota(client, JSON.stringify([account, main]), main, signal);
        started = shared.started;
        if (!active() || shared.at < started || !shared.quota) return {};
        report = { main, fields: cloudFields(shared.quota, shared.at) };
        return shared.quota;
      },
    }, address, signal);
    if (!sample || !active() || !report || sample.receivedAt - started > 15000) return null;
    // Keep only a bounded numerical projection. This is receipt time, never device time.
    // A slower final main check must not overwrite a later observation or resurrect a failed lookup.
    if (this.latestLookup.get(key) === lookup) {
      this.latestLookup.delete(key);
      if (this.reports.size >= 64) this.reports.clear();
      this.reports.set(key, report);
    }
    return { ...sample, requestStartedAt: Math.min(sample.requestStartedAt, started) };
  }

  private async quota(client: Stream5000OfficialSocClient, key: string, main: string, signal: AbortSignal) {
    let entry = this.requests.get(key);
    if (!entry) {
      const abort = new AbortController();
      const started = Date.now();
      const result = client.getQuotaAll(main, { fresh: true, signal: abort.signal })
        .then((quota) => ({ quota, at: Date.now() }))
        .finally(() => {
          if (this.requests.get(key)?.abort === abort) this.requests.delete(key);
        });
      entry = {
        abort, started, consumers: 0, result,
      };
      this.requests.set(key, entry);
    }
    const pending = entry;
    pending.consumers += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      pending.consumers -= 1;
      if (!pending.consumers && this.requests.get(key) === pending) {
        this.requests.delete(key);
        pending.abort.abort();
      }
    };
    signal.addEventListener('abort', release, { once: true });
    try {
      return { ...await pending.result, started: pending.started };
    } finally {
      signal.removeEventListener('abort', release);
      release();
    }
  }
}
