import { SYSTEM_POWER_SANITY_MAX_W } from './streamAc5000Mapping';
import { localLifetimeMs } from './stream5000Continuity';

type Point = { value: number; at: number };

export const cloudPairLifetimeMs = 30000;
export const pairWindowMs = 5000;
export const idleBandW = 5;

const direction = (watts: number) => (Math.abs(watts) > idleBandW ? Math.sign(watts) : 0);

// Descriptive only. Keep small disagreements visible without changing Flow or Energy thresholds.
export function powerDirection(a: number, b: number) {
  if (direction(a) === direction(b)) return 'same';
  if (!direction(a) || !direction(b)) return 'oneIdle';
  return Math.max(Math.abs(a), Math.abs(b)) <= 31 ? 'lowOpposite' : 'opposite';
}

type Block = 'inactive' | 'reset' | 'unapplied';

function describe(point: Point | undefined, now: number, ttl: number, block?: Block) {
  if (!point) return { age: null, status: 'missing' };
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(point.at) || point.at <= 0) {
    return { age: null, status: 'clock' };
  }
  if (point.at > now) return { age: null, status: 'future' };
  const age = now - point.at;
  if (block) return { age, status: block };
  if (age >= ttl) return { age, status: 'expired' };
  const valid = Number.isFinite(point.value) && Math.abs(point.value) <= SYSTEM_POWER_SANITY_MAX_W;
  return { age, status: valid ? 'ready' : 'invalid' };
}

// One clock for both receipts. Never expose raw timestamps or rejected watts.
export function receiptDiagnostics(
  local: Point | undefined, cloud: Point | undefined, now: number, localBlock?: Block, cloudBlock?: Block,
) {
  const a = describe(local, now, localLifetimeMs, localBlock);
  const b = describe(cloud, now, cloudPairLifetimeMs, cloudBlock);
  const gapMs = a.age === null || b.age === null ? null : Math.abs(a.age - b.age);
  let result = 'paired';
  if (a.status !== 'ready') result = b.status === 'ready' ? 'local' : 'both';
  else if (b.status !== 'ready') result = 'cloud';
  else if (gapMs === null || gapMs >= pairWindowMs) result = 'timing';
  return {
    localAgeMs: a.age, cloudAgeMs: b.age, gapMs, localStatus: a.status, cloudStatus: b.status, result,
  };
}

export function pairIssue(local: Point | undefined, cloud: Point | undefined, now: number) {
  switch (receiptDiagnostics(local, cloud, now).result) {
    case 'local': return 'pairMissingLocal';
    case 'cloud': return 'pairMissingCloud';
    case 'timing': return 'pairMissingTiming';
    case 'paired': return undefined;
    default: return 'pairMissing';
  }
}

// Only the direct Modbus system observation and the independently applied
// system report. Widget fallback is never an input to this comparison.
export function comparePower(local: Point | undefined, cloud: Point | undefined, now: number) {
  if (pairIssue(local, cloud, now) || !local || !cloud) return undefined;
  const skewMs = Math.abs(local.at - cloud.at);
  const localW = local.value;
  const cloudW = cloud.value;
  return {
    localAt: local.at,
    cloudAt: cloud.at,
    localW,
    cloudW,
    deltaW: localW - cloudW,
    skewMs,
    opposite: direction(localW) * direction(cloudW) < 0,
    agree: direction(localW) === direction(cloudW),
  };
}

type Pair = NonNullable<ReturnType<typeof comparePower>>;

export function comparisonTags(pair: Pair) {
  return {
    local_watts: pair.localW,
    cloud_watts: pair.cloudW,
    difference_watts: pair.deltaW,
    receipt_gap_ms: pair.skewMs,
  };
}

// Two distinct, consecutive pairs to alert. Two agreeing pairs to re-arm.
// One idle source and one moving source do neither. Unavailable is not agreement.
export class DirectionAlert {
  private previous?: Pair;
  private latestLocal = 0;
  private latestCloud = 0;
  private alerted = false;
  private waitingAt?: number;

  // Local polls are the cadence. An applied cloud receipt may complete the
  // same poll later. Replacing an unmatched poll breaks the streak.
  update(localAt: number | undefined, pair?: Pair): boolean {
    if (localAt === undefined || (pair && pair.localAt !== localAt)) return this.observe(undefined);
    if (localAt < this.latestLocal || (this.waitingAt !== undefined && localAt < this.waitingAt)) {
      return this.observe(undefined);
    }
    if (this.waitingAt !== undefined && localAt !== this.waitingAt) this.observe(undefined);
    // With a little poll jitter, consecutive five-second windows can overlap.
    // Don't spend a new poll on the previous poll's cloud receipt.
    if (!pair || (localAt > this.latestLocal && pair.cloudAt === this.latestCloud
      && pair.cloudW === this.previous?.cloudW)) {
      if (localAt > this.latestLocal) this.waitingAt = localAt;
      return false;
    }
    this.waitingAt = undefined;
    const prior = this.previous;
    // More reports can arrive within one poll. A consistent refresh isn't a
    // new vote. Conflicting or corrected data invalidates the partial streak.
    if (prior && pair.localAt === prior.localAt && pair.localW === prior.localW
      && pair.cloudAt > this.latestCloud && pair.agree === prior.agree && pair.opposite === prior.opposite) {
      this.latestCloud = pair.cloudAt;
      this.previous = pair;
      return false;
    }
    return this.observe(pair);
  }

  observe(pair?: Pair): boolean {
    const prior = this.previous;
    if (!pair) {
      this.waitingAt = undefined;
      this.previous = undefined;
      return false;
    }
    if (pair.localAt <= this.latestLocal || pair.cloudAt <= this.latestCloud) {
      if (pair.localAt !== prior?.localAt || pair.cloudAt !== prior?.cloudAt
        || pair.localW !== prior.localW || pair.cloudW !== prior.cloudW) this.previous = undefined;
      this.latestLocal = Math.max(this.latestLocal, pair.localAt);
      this.latestCloud = Math.max(this.latestCloud, pair.cloudAt);
      return false;
    }
    this.previous = pair;
    this.latestLocal = pair.localAt;
    this.latestCloud = pair.cloudAt;
    if (!prior || pair.localAt - prior.localAt >= localLifetimeMs || pair.cloudAt - prior.cloudAt >= localLifetimeMs) return false;
    if (pair.agree && prior.agree) this.alerted = false;
    if (!this.alerted && pair.opposite && prior.opposite) {
      this.alerted = true;
      return true;
    }
    return false;
  }
}
