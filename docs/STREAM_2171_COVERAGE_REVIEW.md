# STREAM 2.17.1 coverage review

26 December 2026 · Sprints 131–136 · Local candidate for review

Base commit `1923eb62bb7dc4d0b50bd0fda3250138819294c2` (2.17.0). The separate worktree uses branch `candidate/stream-2171-coverage`. The 2.17.0 package and the running 2.16.2 observation remain separate. The local source fingerprint from the release checks is `cd6c401897d7f67ad1ec9d0e667fe5654a3c31ab9c641d5151fc680eca8f8414`.

## What changed

| Sprint | Evidence and decision | Review files |
| --- | --- | --- |
| 131 · Microinverter generation | In the 2.17.0 replay, 600 W for ten minutes gave 100 Wh with complete reports but 0 Wh when unchanged reports for just one input arrived between them. The candidate gives 100 Wh in both cases and 0 Wh at measured zero. | `drivers/stream_micro/device.ts`, `lib/microGenerationCoverage.ts`, `test/microEnergyLifecycle.test.js` |
| 132 · Counter evidence | The support report separates full positive and zero reports, partial or invalid inputs, interrupted intervals, covered time, protected counters, failed writes to the tile and failed checkpoints. A failure of the optional statistics leaves generation status available. | `lib/supportSnapshot.ts`, `test/supportSnapshot.test.js` |
| 133 · Battery comparisons | Differences of at least 500 W now fall into three groups. A comparable predecessor is missing, at least one source changed by 500 W or more, or both changes were smaller. The longest consecutive run is also recorded. | `lib/streamReliability.ts`, `test/streamReliability.test.js` |
| 134 · Single-phase Dual CT | A numeric value could be labelled direct even after the tile diverged from the committed reading. Support now checks the actual tile, committed source, age and current source status. The existing refresh loop records interruptions, recoveries and unknown readings between support checks. | `lib/dualCtGridEnergyDeviceAdapter.ts`, `lib/dualCtRecoveryDiagnostics.ts`, `drivers/smartmeter_dual_ct_energy/device.ts`, `test/dualCtEnergyDriver.test.js` |
| 135 · Future observation | A standalone, offline supplement preserves the new statistics from the existing support read. It separates the baseline from elapsed minutes, flags missing evidence and avoids computing changes across missing minutes or detected resets. | `scripts/stream-reliability-soak.cjs`, `test/streamReliabilitySoak.test.js` |
| 136 · Independent checks | Tested boundary values, zero, reconnection, partial frames, changing inputs, failures and privacy. Corrected two review findings around missing battery statistics and false recoveries after an unknown tile state. | Version metadata, local validation below |

### Limits on energy accounting

Each qualifying interval starts and ends with complete reports with the same power on **each** PV input. An intervening partial report must match its own channel. An explicit bound source, live MQTT delivery and the same connection epoch are required. The total interval must be at most ten seconds, measured from the initial complete receipt. A partial report adds no energy and never extends the tile deadline. The closing report charges the elapsed interval once. Changed or incomplete inputs, resets of the accounting interval, a higher restored counter, an unconfirmed source or a longer wait prevent that calculation.

Ten seconds is a conservative engineering choice for the five-second replay cadence. Generation can vary between equal endpoints. The result remains a local estimate. There is no historic backfill, substitution of system solar or assumption that an unreported input produced zero. The normal rules for uninterrupted complete reports still apply.

### Interpreting the additional evidence

- The app requires both power receipts to advance before counting another pair. A 20-second gap on either side or an interruption clears the comparison reference. A step describes a difference from an earlier pair. Receipt timing alone cannot establish sensor synchronisation, which power value was right or whether a load changed. Power calculations, control limits and Flow thresholds are unchanged.
- For Dual CT, distinguish the committed publication from the newest eligible sample, which may still be waiting for display. A linked net-only value cannot establish CT1 power. The ticker counts completed observations of the committed tile. The support snapshot also evaluates the current relay evidence. Counts are neither outage durations nor evidence of continuous availability. An unknown observation clears the transition baseline. Relay readings cannot advance direct counters or grant direct-only Flows.
- No new device, permission, network request, timer, pairing change, Energy role, write command, control or saved Flow migration. New diagnostic state stays in memory and resets with its session. Only fixed categories, counts, durations, flags and ages are added to support output.

## Using the offline supplement later

After a separate approval for a new observation, use the compiled candidate checkout. Verify exact runtime, one linked aggregate, one monitored microinverter, one single-phase Energy meter and unchanged device identities with the preservation baseline. The helper checks the report shape. The calling monitor must verify actual inventory and bindings.

1. Call `capture(support)` from `scripts/stream-reliability-soak.cjs` once on the already obtained support report. Store only its allowlisted projection under `coverage` beside the original observation time `at`. Include slot zero. Keep the primary sample even if a supplementary projection fails and mark that supplement incomplete. A version or scope mismatch requires investigation.
2. Call `coverageReport(start, samples)` on that separate series. For 48 hours at one-minute intervals expect 2,881 observations and 2,880 elapsed minutes. Inspect compared intervals, missing evidence and resets for each group. Session maxima may predate the baseline. A restart that catches up between two observations may escape a monotonicity check. Independently track session continuity.
3. Continue the existing strict checks for late samples, version drift, missing or decreasing counters, device availability, power sources, battery SOC, settings, saved Flows, Insights and Energy. Report direct and relayed readings separately. Do not pool app pairs with the independent minute sample. This helper cannot pass a hardware gate or run a schedule.

## Local validation

- Node 22.23.4, locked dependencies, Homey CLI 4.5.3. All 2,669 tests passed, 28 more than the base, none skipped. The focused suite passed 188 tests. Lint had zero errors and five existing timer warnings in the comparison and SQLite helpers. The dependency audit found zero vulnerabilities.
- Release boundary checks, verified-level Homey validation, notice comparison, compiled Modbus package checks and whitespace checks passed. The offline supplement and its tests were absent from the app bundle.
- A separate sweep of 640 synthetic MQTT cases used the compiled driver. It included both inputs, fractional and zero power, just inside and outside the ten-second limit, changed values and new delivery epochs. All 40 qualifying intervals and 600 excluded intervals matched the independent expectation. Three ten-minute replays each used 121 callbacks.
- A synthetic 160-pair series with repeat callbacks counted 44 large differences, including 43 in the same direction. The timing and change categories reconciled. A simulated 48-hour series verified slot counts. Neither exercise constitutes physical acceptance.

## Open before a hardware decision

1. Review the final 2.16.2 observation, preserving its strict availability failures and separate earlier startup gap. It lacks the microinverter input and interval evidence needed to attribute a flat total to this defect.
2. Review and approve the source separately. Require exact-commit CI, rollback compatibility, a fresh preservation baseline and separate installation approval. Sample startup before the first regular minute, including all eight counters.
3. On a separately authorised candidate run, compare the same microinverter's native generation and Homey change over a shared daylight interval. Check positive reports against covered time, checkpoint and projection failures. Review natural direct-to-relay transitions and power discrepancies against an independent reference.
4. A new exact-runtime observation is required. Single-phase evidence cannot qualify three-phase accounting. Native power accuracy, controls and full release approval remain open.
