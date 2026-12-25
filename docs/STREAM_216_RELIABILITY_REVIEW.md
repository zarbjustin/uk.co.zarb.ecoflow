# STREAM 2.16.0 reliability review

25 December 2026 · Local candidate for review · Physical controls remain disabled

## What to review

A main-unit change could let the first comparison from the new unit complete an earlier disagreement alert. The candidate retires the pending alert and the old reference. It requires fresh evidence from the new route. Cached diagnostics cannot poll the battery or create an extra vote.

The interrupted 2.9.0 soak is useful for test design only. Its low-power disagreement pattern and a much larger same-direction difference have different signatures. The cause of each still needs a comparison on real hardware. There is no automatic sign inversion, offset adjustment or new idle threshold.

## Sprint coverage

| Sprint | Change | How to check |
|---|---|---|
| 117 | Classify the signed local and cloud battery readings. Keep the existing 5 W idle band. Split opposite readings where both magnitudes are at most 31 W from larger disagreements. | Replay a run of 44 small disagreements and a synthetic same-direction 1,300 W gap. Check that the large gap cannot inflate the opposite-direction count. |
| 118 | Keep receipt ages and reject stale, reused, wrong-scope and out-of-order evidence. | Try a 5,000 ms separation, a 20 s local receipt and a 30 s cloud receipt. Each is outside its respective comparison limit. |
| 119 | Count local battery power and state-of-charge gaps and recoveries independently. Record the maximum observed delay for each field. | A successful grid-only poll cannot show a battery recovery. Reopening the support view cannot increment a count. |
| 120 | Separate availability and numeric watts on the single-phase Dual CT. Label the direct and linked paths independently. | Exercise loss, relay at zero watts and return to direct CT1. No relay reading qualifies as direct grid evidence. Three-phase evidence remains separate. |
| 121 | Compare eight existing counters with their individual high-water marks through startup. | A missed poll followed by a full return remains visible. A lower value remains flagged after recovery. |
| 122 | Compare charge and discharge independently in Wh when both local and recorded intervals have identical endpoints. | Offset windows remain visible in coverage. Residuals stay unavailable without an aligned window. The diagnostic never writes to Energy. |
| 123 | Retire partial Flow votes and queued disagreement events when the monitor changes. Invalidate broken sample sequences in the offline simulation. | Relink in the fixture, replay callbacks and step the clock backwards. Require a new cloud reference and two valid independent votes. |
| 124 | Check all 2,881 expected minutes, both endpoints and final preservation separately. Estimate demand for extra cached observations offline. | Duplicate, missed, mis-scoped and delayed minutes cannot be filled with additional samples. Check bounded windows, expiry and the five-minute cooldown. |
| 125 | Require an additional power agreement record in the offline pilot review. | Charge, discharge and idle need independent evidence. Missing recovery, unexplained direction changes or large differences keep the check open. Even the complete synthetic example returns a hold. |

## Reading the results

The STREAM 5000 Home Battery repair view shows local gaps, returns, opposite directions and large differences in English, German and Dutch. Counts are diagnostic and scoped to the current monitor. Local poll counts and one-minute analysis have different sampling rates. Do not add them together. The 100 W and 500 W difference counts overlap. A large gap is a reason to investigate.

The support projection admits bounded numeric fields only. The new review scripts stay outside the Homey package. The review can run after a build with a sanitised JSON projection on standard input to `node scripts/stream-reliability.cjs`. See `test/streamReliabilityReview.test.js` for complete synthetic fixtures.

- For startup supply `study="startup"`, eight finite non-negative baseline readings and increasing polls with `at` in milliseconds and `counters`. Pin the eight identities, their order and their units before projecting. Pass missing values as null. Never substitute zero.
- For the soak supply `study="run"`, a pinned version, non-identifying numeric binding epoch, start, baseline, minute rows and terminal verification. Verify the exact installed archive separately. In each row keep system scope, source, applied cloud reference, local direct status, clock, receipt times, SOC freshness, definitions, meter state and counters. Only use evidence the collector actually observed.
- `proposedWindows` describes places to inspect. A proposed window permits at most six cached readings at five-second intervals. There is no extra polling job, backfill or timer. A recovered gap still appears in the report.
- `fullCoverage` describes observed slots only. Review source availability, radio or cloud delivery, direction and energy separately. Missing data and terminal failures stay visible. Review scripts cannot authorise a control trial.

## Before hardware acceptance

1. Review the delta against the entire 2.15.0 snapshot. The candidate worktree contains inherited uncommitted changes. A checkout of its base commit alone omits them.
2. After separate approval, verify the exact archive, a compatible rollback copy and a fresh preservation baseline. Check device identities, roles, settings, counters, Insights history, saved Flows and battery ownership before and after any update.
3. Keep startup polls separate. Compare the new runtime for 48 consecutive hours. Observe normal charge, discharge and idle periods, local losses, fallback and recovery without forcing transitions. If a transition never occurs, mark it unobserved.
4. Check large discrepancies against an independent reference at the same system boundary and time. If no aligned Energy windows are observed, keep that check open. Review any new startup gap and check the microinverter in daylight.
5. Hold physical control work pending separate hardware evidence for permissions, power limits, ownership, stop latency, independent recovery and explicit approval. Keep single-phase and three-phase acceptance separate.

## Local verification

All 2,581 tests passed with no skips, including the repair view. The lockfile install, TypeScript, lint, release boundary check, Homey CLI verified validation, packaged Modbus checks and third-party notices passed. The audit returned zero known vulnerabilities. Five pre-existing timer warnings remain in the local comparison and SQLite control store. The generated manifest changes only the version from 2.15.0.

Candidate fingerprint `e780638246cb9d68453aa9a8fb82f0037d4cd46b754c6ca43634821e64a4b261`. This identifies the local source for review. No exact-source CI run, installation or new hardware acceptance is recorded.
