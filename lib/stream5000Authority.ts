// Diagnostic evidence from the existing bounded snapshot only. Capability
// describes the battery. None of these fields grants external control.
type Read = (field: string) => number | null;
type Direction = 'charge' | 'discharge';

export function authorityView(model: string | null, firmware: string | null,
  { watts, capability, level }: { watts: Read; capability: Read; level: Read }, stream134 = false) {
  const profile = model === 'ES21' && firmware === '1.1.7.34' ? 'observed' : 'unqualified';
  const direction = (side: Direction) => {
    const charge = side === 'charge';
    const suffix = charge ? 'Input' : 'Output';
    const keys = [`${side}Limit`, `port${suffix}`, `meter${suffix}`, `inverter${suffix}`];
    if (stream134) keys.pop();
    const reported = keys.map(watts);
    const capacity = capability(charge ? 'availableCharge' : 'availableDischarge');
    return {
      capacity,
      zero: keys.filter((_, i) => reported[i] === 0),
      missing: keys.filter((_, i) => reported[i] === null),
      // Do not publish a partial ceiling or substitute capacity for a missing limit.
      lowestReported: reported.every((w): w is number => w !== null) ? Math.min(...reported) : null,
      permittedWatts: null,
    };
  };
  return {
    decision: 'hold' as const,
    profile,
    storedBackup: level('reserve'),
    effectiveBackup: null,
    charge: direction('charge'),
    discharge: direction('discharge'),
  };
}
