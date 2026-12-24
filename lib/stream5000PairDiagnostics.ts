import { SYSTEM_POWER_SANITY_MAX_W } from './streamAc5000Mapping';
import { localLifetimeMs } from './stream5000Continuity';

type Point = { value: number; at: number };

function usable(point: Point | undefined, now: number, ttl: number): point is Point {
  return !!point && Number.isSafeInteger(point.at) && point.at > 0 && point.at <= now && now - point.at < ttl
    && Number.isFinite(point.value) && Math.abs(point.value) <= SYSTEM_POWER_SANITY_MAX_W;
}

export const pairWindowMs = 5000;
export const idleBandW = 5;

export function pairIssue(local: Point | undefined, cloud: Point | undefined, now: number) {
  const a = Number.isSafeInteger(now) && usable(local, now, localLifetimeMs);
  const b = Number.isSafeInteger(now) && usable(cloud, now, 30000);
  if (!a) return b ? 'pairMissingLocal' : 'pairMissing';
  if (!b) return 'pairMissingCloud';
  return Math.abs(local.at - cloud.at) >= pairWindowMs ? 'pairMissingTiming' : undefined;
}

// Only the direct Modbus system observation and the independently applied
// system report. Widget fallback is never an input to this comparison.
export function comparePower(local: Point | undefined, cloud: Point | undefined, now: number) {
  if (pairIssue(local, cloud, now) || !local || !cloud) return undefined;
  const skewMs = Math.abs(local.at - cloud.at);
  const localW = local.value;
  const cloudW = cloud.value;
  const direction = (w: number) => (Math.abs(w) > idleBandW ? Math.sign(w) : 0);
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
    if (localAt === undefined) return this.observe(undefined);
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
