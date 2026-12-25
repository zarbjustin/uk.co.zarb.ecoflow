import { cloudPairLifetimeMs, pairWindowMs } from './stream5000PairDiagnostics';
import { localLifetimeMs } from './stream5000Continuity';

// Allowlist for owner settings and exportable support summaries.
export function receiptSummary(device: any) {
  try {
    const report = device.getPowerComparisonDiagnostics?.();
    if (!report) return null;
    const {
      localAgeMs, cloudAgeMs, gapMs, localStatus, cloudStatus, result,
    } = report;
    const statuses = ['ready', 'expired', 'reset', 'inactive', 'unapplied', 'future', 'clock', 'missing', 'invalid'];
    if (![localStatus, cloudStatus].every((status) => statuses.includes(status))
      || !['paired', 'timing', 'local', 'cloud', 'both'].includes(result)
      || ![localAgeMs, cloudAgeMs, gapMs].every((v) => v === null
        || (Number.isSafeInteger(v) && v >= 0 && v <= 86400000))) return null;
    if (localStatus === 'ready' && (localAgeMs === null || localAgeMs >= localLifetimeMs)) return null;
    if (cloudStatus === 'ready' && (cloudAgeMs === null || cloudAgeMs >= cloudPairLifetimeMs)) return null;
    const gap = localAgeMs === null || cloudAgeMs === null ? null : Math.abs(localAgeMs - cloudAgeMs);
    if (gap !== gapMs) return null;
    const summary = {
      localAgeMs, cloudAgeMs, gapMs, localStatus, cloudStatus, result,
    };
    if (localStatus !== 'ready' || cloudStatus !== 'ready') {
      let rejected = 'both';
      if (localStatus === 'ready') rejected = 'cloud';
      if (cloudStatus === 'ready') rejected = 'local';
      return result === rejected ? summary : null;
    }
    if (gap === null || gap >= pairWindowMs) return result === 'timing' ? summary : null;
    if (result !== 'paired') return null;
    const { direction } = report;
    return ['same', 'oneIdle', 'lowOpposite', 'opposite'].includes(direction)
      ? { ...summary, direction } : summary;
  } catch {
    return null;
  }
}
