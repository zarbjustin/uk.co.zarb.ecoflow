import { safeVersion } from './streamCompatibility';

export interface PackSample {
  firmware: string;
  expected?: number | null;
  online?: number | null;
  grid: unknown;
  packs: (number | null)[] | null;
  slotSoc?: (number | null)[] | null;
  systemFaults: number | null;
  mainErrors: number | null;
  coolest: number | null;
  warmest: number | null;
}

const ageLimit = 300000;
const count = (n: unknown, max = 65534) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= max ? n : null);

// Count changes are observations of a group. Never join a slot across samples.
export class PackChecks {
  private last?: { scope: string; version: string; at: number; grid: string | null; peak: number | null;
    belowSince?: number; missing: boolean; event?: string };

  reset() {
    this.last = undefined;
  }

  observe(scope: string, sample: PackSample, at: number) {
    const version = safeVersion(sample.firmware);
    if (!scope || !version || !Number.isSafeInteger(at) || at <= 0) {
      this.reset();
      return undefined;
    }
    const old = this.last;
    const prev = old && old.scope === scope && old.version === version && at > old.at && at - old.at < ageLimit
      ? old : undefined;
    const grid = sample.grid === 'onGrid' || sample.grid === 'offGrid' ? sample.grid : null;
    const total = count(sample.packs?.length, 3);
    const peak = total == null ? null : Math.max(total, prev?.peak ?? 0);
    const belowSince = peak != null && total != null && total < peak ? prev?.belowSince ?? at : undefined;
    const missing = belowSince !== undefined && at - belowSince >= 60000;
    const event = grid && prev?.grid && prev.grid !== grid ? grid : undefined;
    const loss = missing && !prev?.missing;
    const restored = !!prev?.missing && total !== null && total === prev.peak;
    this.last = {
      scope, version, at, grid, peak, belowSince, missing, event,
    };
    const expected = count(sample.expected);
    const online = count(sample.online);
    const coherent = expected && online && online <= expected;
    const temperature = typeof sample.coolest === 'number' && typeof sample.warmest === 'number'
      && sample.coolest >= -50 && sample.warmest <= 120 && sample.warmest >= sample.coolest;
    return {
      grid,
      event,
      peak,
      missing,
      loss,
      restored,
      expected: coherent ? expected : null,
      online: coherent ? online : null,
      faults: count(sample.systemFaults),
      errors: count(sample.mainErrors),
      low: temperature ? sample.coolest : null,
      high: temperature ? sample.warmest : null,
      slots: total === null ? null : Array.from({ length: total }, (_, i) => ({
        soc: count(sample.slotSoc?.[i], 100), health: count(sample.packs?.[i], 100),
      })),
    };
  }
}
