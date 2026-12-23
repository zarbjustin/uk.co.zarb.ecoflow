'use strict';

// Future read-only observers only. No network, credentials, launch or Homey API.
// Persist the receipt before closing a failed reader. A successful sample clears it.
const delays = [15000, 30000, 60000, 120000, 240000, 300000];
const valid = n => Number.isSafeInteger(n) && n >= 0;
const hold = Object.freeze({ action: 'hold' });
const stop = Object.freeze({ action: 'stop' });

// Retry-After can be delta seconds or an HTTP date. A malformed directive
// must never turn a long server cooldown into an immediate reconnect.
function retryDelay(value, now) {
  if (value == null) return 0;
  if (!valid(now) || !['number', 'string'].includes(typeof value)) return null;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) {
    const delay = Number(raw) * 1000;
    return valid(delay) ? delay : null;
  }
  const timestamp = Date.parse(raw);
  if (!valid(timestamp) || new Date(timestamp).toUTCString() !== raw) return null;
  return Math.max(0, timestamp - now);
}

function failurePlan({ now, end, kind, failures = 0, retryAfterMs = 0 } = {}) {
  if (!valid(now) || !valid(end) || !valid(failures) || !valid(retryAfterMs)) return hold;
  if (now >= end) return stop;
  // A server error while connecting is still transient. A change of owner,
  // identity, runtime, credentials or an unclassified error requires review.
  if (!['network', 'server', 'timeout', 'limited'].includes(kind)) return hold;
  const delay = kind === 'limited' ? 900000 : delays[Math.min(failures, delays.length - 1)];
  const until = now + Math.max(delay, retryAfterMs);
  if (until >= end) return stop;
  return { action: 'wait', end, at: now, until, failures: Math.min(failures + 1, delays.length), kind };
}

function resumePlan({ now, end, receipt } = {}) {
  if (!valid(now) || !valid(end)) return hold;
  if (now >= end) return stop;
  if (receipt?.action === 'stop') return stop;
  if (receipt?.action !== 'wait' || receipt.end !== end || !valid(receipt.at) || now < receipt.at
    || !valid(receipt.until) || receipt.until >= end || !valid(receipt.failures)
    || !receipt.failures || receipt.failures > delays.length) return hold;
  const minimum = failurePlan({ now: receipt.at, end, failures: receipt.failures - 1, kind: receipt.kind });
  if (minimum.action !== 'wait' || receipt.until < minimum.until) return hold;
  if (now < receipt.until) return { action: 'wait', until: receipt.until };
  // Read once at the current time. There is no catch-up loop or new deadline.
  return { action: 'read', failures: receipt.failures };
}

module.exports = { failurePlan, resumePlan, retryDelay };
