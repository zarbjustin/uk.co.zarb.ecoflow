# STREAM 2.17.2 reliability review

27 December 2026 · Sprints 137–140 · Separate local source candidate

Base `d68439a6097823293684c3833dd6f7808788ff3e` (2.17.1). Worktree branch `candidate/stream-2172-reliability`. Source fingerprint `2fce52ddae6025028fbf4d77c6ddc21464a5e84b75562ef666b6c6c094af2e69`. Locate the checkout with `git worktree list`. The fingerprint covers runtime inputs. It does not identify an installed build.

**Decision** — Ready for source review. The existing 2.17.1 observation continues separately. No 2.17.2 commit, remote CI, install, publication or hardware acceptance at this checkpoint.

## 137 · Microinverter accumulation

The earlier run contained positive input reports and covered intervals while the external microinverter kWh reading stayed flat. The separate system Solar counter advanced. Those observations do not establish the cause. The earlier build counted rejected writes but could not show whether a successful SDK call updated the device's cached capability.

- Reproduced a separate ownership defect. A checkpoint replaced by a foreign source or unsupported format after startup could still allow live power to change the energy total. Live accounting, capability projection, the maintenance tick and both checkpoint writes now recheck ownership. An unreadable record blocks energy work. Current power can still display. After a blocked interval, a trusted receipt establishes a new anchor.
- Count positive changes to the precise total and the subset crossing a whole Wh boundary. These are event counts, not an energy quantity. Restoring a higher tile does not count as generation.
- Separate attempted writes, rejected writes, matching SDK readbacks and unconfirmed readbacks. Exact or whole-Wh-rounded equality counts as a match. A match does not prove that the external API or the mobile tile updated. A late or missing readback does not by itself prove data loss. Retain full precision and let the existing maintenance tick retry a missing or lower projection. Do not re-integrate, backfill, reset or substitute another Solar source.

Changes are in `drivers/stream_micro/device.ts`, `lib/microGenerationCoverage.ts` and `test/microEnergyLifecycle.test.js`.

## 138 · Dual CT continuity

Reproduced a false offline pulse when the same linked host supplied a newer qualified meter receipt before expiry but the next refresh ran just after expiry. The existing bounded handover now covers that overlap. It withdraws outgoing power and direct-only Flow authority before projecting the replacement. An actual gap, host change, missing label or stalled write still triggers withdrawal. No added lifetime, counter integration from a relay, new Flow authority or change to three-phase qualification.

The ticker attributes each interruption once at its first observed failure. The categories distinguish a net-only publication with no standard watts, a waiting refresh with an expired linked sample, and other conditions. These describe the observation, not a proven network cause or duration. Net-only watts remain a separate display. They cannot be used to infer CT1 watts or current.

Changes are in `drivers/smartmeter_dual_ct_energy/device.ts`, `lib/dualCtGridEnergyDeviceAdapter.ts`, `lib/dualCtRecoveryDiagnostics.ts` and `test/dualCtGridEnergyDeviceAdapter.test.js`.

## 139 · Local battery freshness and comparison

The running build recorded timeouts, including repeated failures within individual interruptions. A replay showed that a delayed timer could admit a reply after the nominal deadline or let the next member check start. The client checks wall and monotonic elapsed time on socket requests, replies and between linked reads. The original four-second quick comparison, eight-second diagnostic and shared eight-second group limits remain in force. No additional requests, writable registers, retry acceleration, substituted cloud readings or changed Flow thresholds.

For each difference of at least 500 W, classify the next independent, timely pair as under 100 W, 100–499 W or at least 500 W apart. Count interruptions separately. The final pending comparison has no outcome until a new pair or interruption. Reused receipts cannot vote. A smaller difference cannot identify the more accurate source.

Changes are in `lib/stream5000LocalComparison.ts`, `lib/stream5000LocalSession.ts`, `lib/streamReliability.ts` and the corresponding three test files.

## 140 · Offline checks and future observation

The new `scripts/stream-reliability-soak.cjs` supplement accepts only 2.17.2. Do not replace the running 2.17.1 observer. The new supplement checks that each group of counts reconciles, including one potentially pending SDK write or comparison. The tests in `test/streamReliabilitySoak.test.js` cover mixed versions, incomplete coverage, resets, readback classification and simulated full-duration sampling.

For a future approved observation, verify inventory, source, exact runtime and continuity separately. Attach the existing same-sample microinverter `meter_power` value in kWh as `microKWh` alongside `at` and `coverage` in each private observation, including the baseline. Never use a positional guess or a system Solar reading. Call `coverageReport` on a daylight window with its own first timestamp. No network or scheduling is built into this helper.

- `flat_with_progress` requests investigation after at least two whole-Wh crossings without external growth. A single crossing can still round to the same displayed Wh.
- `unobserved`, `incomplete` and `protected` require better evidence or an ownership review. A decrease requires immediate preservation review. An advance alone does not establish accuracy.
- Compare the same inverter's native generated energy, Homey change, integrated progress, SDK readbacks and checkpoint outcomes across the same daylight window. Include real zero, overnight silence, stale inputs, and recovery. Retain the separate startup visibility failure from the earlier run.
- Check natural direct and qualified relay transitions, actual outages and cumulative values. Review timeout recovery, generation, SOC and power differences against independent evidence. A fresh exact-runtime soak is still required.

## Local validation

- Node 22.23.4 and the committed dependency set. All 292 non-root lock entries match the base. Only version metadata changed in the app manifests, package and lockfile. The three-language changelog was updated.
- 308 focused checks and 2,687 full tests passed with no skips, 18 more tests than the base. Lint passed with the five existing timer warnings. The dependency audit succeeded after the registry rate limit cleared and reported zero vulnerabilities.
- Homey CLI 4.5.3 verified-level validation, release consistency, bundled notice comparison, compiled read-only Modbus request checks and whitespace checks passed. The strict full release gate remains blocked by hardware and product evidence.
- A separate offline replay used synthetic 360 W input and 209 covered intervals. Precise and rounded SDKs tracked the independent integral. A simulated SDK that resolved writes without changing the capability produced 209 unconfirmed writes. The existing recovery tick restored the current total once writes worked again. This is a diagnostic reproduction, not a claim about the household SDK.

Before deployment, review the final 2.17.1 results, obtain exact-source CI, verify rollback compatibility and take a fresh preservation baseline. Installation, physical validation and store actions require separate decisions. No changes to permissions, device identities, settings, Flows, Energy configuration, battery behaviour or release channels are part of these sprints.
