// Session-local, fixed-space evidence. A percentile is an inclusive upper
// bucket edge in ms. A null bound with observations means overflow.
const bounds = [250, 500, 1000, 2000, 3000, 5000, 8000, 10000, 20000, 30000, 60000];

function bucket(ms: number) {
  const i = bounds.findIndex((limit) => ms <= limit);
  return i < 0 ? bounds.length : i;
}

export function timingDistribution(bins: number[]) {
  if (!Array.isArray(bins) || bins.length !== bounds.length + 1) return undefined;
  const counts = Array.from({ length: bounds.length + 1 }, (_, i) => bins[i]);
  if (counts.some((n) => !Number.isSafeInteger(n) || n < 0)) return undefined;
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (!Number.isSafeInteger(total)) return undefined;
  function percentile(rank: number) {
    if (!total) return null;
    let left = Math.ceil((total * rank) / 100);
    for (let i = 0; i < bounds.length; i++) {
      left -= counts[i];
      if (left <= 0) return bounds[i];
    }
    return null;
  }
  return {
    bins: counts, total, p50: percentile(50), p95: percentile(95),
  };
}

export class RecoveryTiming {
  private readonly bins: number[] = Array(bounds.length + 1).fill(0);
  private maximum: number | null = null;

  record(ms: number) {
    if (!Number.isSafeInteger(ms) || ms < 0) return;
    this.bins[bucket(ms)]++;
    this.maximum = Math.max(this.maximum ?? 0, ms);
  }

  snapshot() {
    return { ...timingDistribution(this.bins)!, maximum: this.maximum };
  }
}

// Reject malformed evidence, recompute summaries and allow only numeric bins.
export function checkedTiming(data: any) {
  const summary = timingDistribution(data?.bins);
  if (!summary || data.total !== summary.total) return undefined;
  const { maximum } = data;
  if (!summary.total) return maximum === null ? { ...summary, maximum: null } : undefined;
  if (!Number.isSafeInteger(maximum) || maximum < 0 || !summary.bins[bucket(maximum)]
      || summary.bins.slice(bucket(maximum) + 1).some(Boolean)) return undefined;
  return { ...summary, maximum: Number(maximum) };
}

function counts<K extends string>(input: any, keys: readonly K[]) {
  const result = {} as Record<K, number>;
  for (const key of keys) {
    const n = input?.[key];
    if (!Number.isSafeInteger(n) || n < 0) return undefined;
    result[key] = n;
  }
  return result;
}

// Record only fixed phases of the scheduled read. No register values, hosts or device identifiers.
export const wirePhases = ['connect', 'identity', 'verify', 'grouped', 'individual', 'recheck'] as const;
export type WirePhase = typeof wirePhases[number];

export function safeWire(raw: any) {
  const result: Record<string, Record<string, number>> = {};
  for (const key of wirePhases) {
    const item = counts(raw?.[key], ['count', 'slow', 'exceptions', 'failed', 'timedOut', 'elapsedMs']);
    if (!item || item.slow > item.count || item.timedOut > item.failed
      || item.exceptions + item.failed > item.count || item.slow * 1000 > item.elapsedMs) return undefined;
    result[key] = item;
  }
  return result;
}

export function recoverySummary(device: any) {
  try {
    const data = device.getLocalRecovery?.();
    if (!data) return null;
    const wire = safeWire(data.wire);
    const opening = checkedTiming(data.opening);
    const main = checkedTiming(data.main);
    const closing = checkedTiming(data.closing);
    const power = checkedTiming(data.power);
    const soc = checkedTiming(data.soc);
    const timeouts = counts(data.timeouts, ['opening', 'main', 'closing', 'sharedDeadline', 'budgetUsedBeforeMain', 'mainUnderHalfBudget', 'closingUnderSecond']);
    const missingPower = counts(data.missingPower, ['missing', 'beforeRoute', 'expired', 'clock', 'invalid', 'unknown']);
    const sources = ['app', 'cloud', 'none', 'unknown'] as const;
    const powerFallback = counts(data.powerFallback, sources);
    const socFallback = counts(data.socFallback, sources);
    if (!opening || !main || !closing || !power || !soc || !timeouts || !powerFallback || !socFallback) return null;
    const failures = timeouts.opening + timeouts.main + timeouts.closing;
    if (!missingPower || Object.values(missingPower).reduce((a, b) => a + b, 0) !== powerFallback.none
      || timeouts.mainUnderHalfBudget > timeouts.budgetUsedBeforeMain || timeouts.closingUnderSecond > timeouts.closing
      || !Number.isSafeInteger(failures) || timeouts.opening > opening.total || timeouts.main > main.total
      || timeouts.closing > closing.total || timeouts.sharedDeadline > failures || timeouts.budgetUsedBeforeMain > timeouts.main
      || [powerFallback, socFallback].some((row) => Object.values(row).reduce((a, b) => a + b, 0) !== failures)) return null;
    return {
      opening,
      main,
      closing,
      power,
      soc,
      timeouts,
      powerFallback,
      socFallback,
      missingPower,
      ...(wire ? { wire } : {}),
    };
  } catch {
    return null;
  }
}
