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
    return {
      localAgeMs, cloudAgeMs, gapMs, localStatus, cloudStatus, result,
    };
  } catch {
    return null;
  }
}
