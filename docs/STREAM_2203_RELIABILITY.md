# EcoFlow STREAM 2.20.3 reliability review

29 December 2026 · Sprints 181–188 · Local development candidate

**Ready for source review.** The worktree starts at [the 2.20.2 release commit](https://github.com/zarbjustin/uk.co.zarb.ecoflow/commit/01b29166350cadd5bcf68aa517d8359050f2747c) on a separate branch named candidate/stream-2203-reliability. The candidate has no commit, remote CI result, installation or hardware acceptance yet. Its release-check fingerprint is `485e59d44eedaa36afa7356c93f753b9447e48fe5acc18170a8b8c8af62a77c5`.

## Findings and decisions

The earlier soak showed occasional linked timeouts, short Dual CT interruptions and isolated large power differences. Its startup probe saw two consecutive empty capability maps across all eight counters. The numbers returned at or above baseline. These observations motivated the tests. Reproducing an error in software does not establish its frequency on hardware or explain every observed gap.

| Sprint | Change | Verification |
| --- | --- | --- |
| 181 | Record opening, main and closing round-trip times separately. Track shared deadline expiry and main timeouts where the opening check had consumed part of the budget. | Forced expiry at each leg, including failure during closing verification. The complete linked transaction still has eight seconds. |
| 182 | After two consecutive main timeouts, allow a single second retry at 20 seconds instead of 40 when both local battery fields were valid less than 45 seconds before the second attempt started. | The first retry is still 20 seconds. Third and subsequent failures wait 60 seconds. Initial discovery, old or partial successes, other errors, clock changes and relinking cannot enable the shortcut. No extra timer or overlapping request. |
| 183 | Count eligible power and SOC fallback independently at each timeout. An unanswered callback stays unknown. A later read cannot supply evidence for that timeout. | Checked zero, expiry, future dates, invalid SOC, missing values and change of main. A remote display value never becomes a local receipt or a new Energy or Flow input. |
| 184 | Fixed a false offline pulse when a newer single-phase direct CT1 reading covered the old deadline but the refresh ran late. | Reproduced before the change. Retested either side of expiry and at the exact boundary, zero, a blocked Homey write, existing direct and relay handovers and loss of qualification. Old watts and Flow observations retire immediately. The incoming deadline and the next refresh bound the handover. No synthetic energy across a gap. |
| 185 | Fixed a skipped comparison counted as convergence when two 9.9-second polls fitted inside the 20-second lifetime. Classify large power steps by local side, cloud side or both. | Reproduced before the change. Tested a late cloud receipt completing the same poll, duplicate receipts, missing sources and independent steps. Receipt timing alone cannot establish which sensor was more accurate. |
| 186 | Separate empty-map polls from startup episodes and numeric return from simultaneous device readiness. Count failed reads in each wait separately. | Two consecutive declared empty maps count as one episode. A second loss after full numeric return starts another. The high-water marks and visibility verdict remain intact. No counter writes or invented zeros. |
| 187 | Add per-session duration histograms, timeout clusters and field-specific fallback totals. Fixed an offline reviewer counting a fallback return across changed device definitions. | Verified both sides of a changed definition, missed observations, malformed counts, clock jumps, relinking, interrupted power and SOC, and Dual CT recovery independent of battery availability. |
| 188 | Review the implementation, run regression tests, replay failure patterns and validate the package. | Manifest comparison preserved 12 drivers, 47 triggers, 46 conditions, 26 actions, permissions, capabilities and Energy definitions. There is no pairing or data migration. |

## Interpreting the evidence

The STREAM 5000 system support entry adds `localRecovery`. Only numeric counts, fixed duration bins and summaries leave the monitor. `powerFallback` and `socFallback` record which cached source could have served each field at a timeout. The categories are app, cloud, none and unknown. They do not confirm a screen render. A deadline ending in the main stage may include earlier work. The preceding time alone cannot identify a slow device.

For a future authorised observer, use the version-matched `capture` and `coverageReport` in `scripts/stream-reliability-soak.cjs`. Keep the regular scope, checkpoint, tile agreement, timing and preservation checks. The supplementary `recovery` and `ctRecovery` sections use differences between adjacent, valid session histograms. A run of affected minute intervals is a cluster, not a continuous outage. An interrupted or unknown interval cannot count as a clean minute. Local recovery durations run from an observed field loss to its observed return. Dual CT measures the time from an observed interruption until a confirmed direct or relay publication. They have different sampling cadences.

P50 and P95 are upper bounds in milliseconds. The inclusive edges are 250, 500, 1,000, 2,000, 3,000, 5,000, 8,000, 10,000, 20,000, 30,000 and 60,000. A null percentile with a positive total is above the last bucket. A zero total means no completed observation. Omitted distributions mean no usable coverage. A release verdict still requires the independent existing acceptance checks.

## Offline checks

- Node 22.23.4 with the committed lockfile. All 2,922 tests passed without skips, cancellations or failures. Lint had zero errors and five existing global timer warnings in unchanged files. The dependency audit reported zero vulnerabilities.
- Release boundary checks passed. Homey CLI 4.5.3 validated the app at verified level. The packaged third-party notice, read-only Modbus reader plans and manifest comparison passed.
- A separate synthetic 48-hour replay used 17,281 scheduler ticks, 15,711 attempted reads and 943 injected timeouts. Of 472 loss episodes, 471 ended before the simulation stopped and one correctly remained pending. Independent sorting confirmed 2,000 percentile bounds. These figures describe the simulation only.
- The strict full-release command remains blocked on physical evidence. No acceptance ledger, monitoring schedule, installed app, store channel or device setting changed.

## Next review

1. Preserve the ongoing 2.20.2 run and its original observer. Keep the new code and its future samples separate.
2. After review, obtain approval for source publication and an exact-candidate hardware test. Capture fresh paired identities, settings, all eight cumulative high-water marks, Flow definitions, Energy roles and Insights continuity before any update.
3. On a future approved non-clean update, record the empty-map episodes, scope evidence, first numeric return and simultaneous readiness. Investigate any decrease independently. Do not clear, replace or rewrite a counter.
4. Compare timeout stage distributions, power and SOC recoveries, missing-source cases and direct CT1 or relay gaps over an independent normal-use run. Include a matched microinverter daylight interval. Leave three-phase and other unobserved hardware gates open. Never force a disconnect to create evidence.
