# Eight cumulative totals missing during an app update

28 December 2026 · Offline review on `candidate/stream-2172-startup-review` from [2a8489c1](https://github.com/zarbjustin/uk.co.zarb.ecoflow/commit/2a8489c1c57cc8c5c6076d377d4694b1f102d93f). No new installation or change to the 2.17.2 observation. The uncommitted source retains the base version.

## What disappeared

The device list came back successfully. The same five devices still declared the eight cumulative capabilities. All five were unavailable and all five returned empty `capabilitiesObj` maps. The fields containing the totals were absent. None of those fields reported a reset to zero.

| Development update | Missing poll | Upload acknowledged | All eight visible again | Totals unchanged from prior poll | Decreases |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2.16.2 | 6.173 s | 6.033 s | 9.205 s | 7 | 0 |
| 2.17.1 | 6.177 s | 5.262 s | 9.236 s | 8 | 0 |
| 2.17.2 | 6.207 s | 7.086 s | 9.163 s | 5 | 0 |

These are elapsed observation times from each installation attempt. The gap occurred on read three of 40 in each case. By read four, each total met or exceeded its previous high. In 2.17.2, three increased and five stayed the same. Five of eight retained their pre-installation update timestamp at the later preservation check. At least one device was unavailable in each of the other 39 reads per run while all totals were visible. The time between reads does not measure the outage duration. No claim is made about data between samples or internal database state.

The eight comprise Dual CT import/export, STREAM 5000 Home Battery charged/discharged, STREAM 5000 Solar generation, microinverter generation and original Smart Meter import/export. [Earlier observations](STREAM_COUNTER_VISIBILITY_REVIEW.md) show similar timing with less detailed evidence.

## How far the evidence reaches

A synthetic replay through the collector's `homey-api` 3.21.2 `ManagerDevices.getDevices` used cache and cache updates disabled, with both HTTP and socket responses stubbed. Marking devices unavailable kept their supplied totals. Returning empty maps reproduced the gap. The five drivers keep their cumulative capabilities through teardown. The [Homey Device API](https://apps-sdk-v3.developer.homey.app/Device.html) exposes availability and capability removal separately.

This localises the symptom to the device list seen during replacement. The saved samples cannot show whether the omission originated in Homey's app lifecycle, its service response or another layer before the probe. They also cannot tell us whether devices outside these five were affected. Do not mask the gap with a cached value, recreate devices or force counter writes. It remains a failed continuity observation even though every total returned.

## Separate faults reproduced and fixed

- The original Smart Meter and STREAM 5000 Home Battery could publish zero for a direction with no saved or displayed total. Saving the other direction could also persist that zero. Each direction now waits for a known total or an accepted power sample. A genuine zero still restores. Unknown battery totals remain unknown in diagnostics.
- The battery could replace a structured checkpoint it did not recognise with a rounded display value. It now preserves the record and withholds accounting while continuing to display live power.
- STREAM 5000 Solar could publish zero when both the saved and displayed totals were absent, before a valid PV reading. It now waits for evidence and keeps a genuine saved zero.
- A failed availability lookup in the startup probe could conceal a genuine decrease. The probe reads each device's map once and isolates failures in metadata and individual directions. Invalid map types cannot establish a gap.

These defects are reproducible independently. None explains all five maps being empty simultaneously. Driver identities, Energy roles, Flow definitions, intervals and permissions are unchanged.

## Next separately approved validation

1. Preserve the pre-update highest totals, identities, capabilities, settings, history, Insights and Flows. Use this worktree's `scripts/stream-startup-probe.cjs` on the original device-list result before serialisation and keep the regular 40 observations. No additional requests are needed. Leave the existing 2.17.2 collector unchanged.
2. On a complete declared empty-map gap, compare the same response with other previously populated EcoFlow and other-app devices. Pin identity and driver at baseline. Only map shape is inspected. The optional `scope` describes each group as empty, populated, mixed or unknown. No peer names, IDs, keys, measurements or error strings are exported. Missing or changed peers and empty comparison groups are inconclusive.
3. In `scripts/stream-reliability.cjs`, `declaredEmptyMapGaps` requires all eight declarations and missing keys on unavailable devices with empty maps in the same poll. `appScopedGaps` requires the other eligible EcoFlow maps to be empty and all eligible other-app maps populated. `allGroupGaps` requires both comparison groups empty. These labels only describe observed groups. Historical samples lack this comparison. No synthetic backfill or change to the pass criteria.
4. Investigate any lasting absence, decrease or change in definition independently. Verify the counter highs again after startup. The 2.17.2 soak cannot validate these source changes.

## Verification

Six driver and five probe regressions failed against the prior implementation. Fourteen new cases cover the defects and safeguards. All 2,701 tests passed with Node 22 and the committed lockfile. Lint had five existing timer warnings in unchanged files. Release checks, verified Homey CLI 4.5.3 validation, bundled notice comparison, Modbus package checks and offline replay of 120 observations passed. Runtime source fingerprint `9bb6b92bad2ea31f6f0c04b470a9c870154a15083b3027f105329b77b2b67034`. No new CI, installation or hardware acceptance.

## Draft for Athom, for owner review only

Hi Athom team,

During three consecutive non-clean Development updates on Homey Pro, a successful uncached device-list read about six seconds into each update returned our five Energy devices with their usual IDs and capability lists. All five were unavailable and their `capabilitiesObj` maps were empty. All eight cumulative totals reappeared by the next read, around nine seconds into the update, with no observed decrease. Other reads included unavailable devices with their totals intact.

Is this an expected part of app replacement? Is there a supported lifecycle signal or read method that lets us distinguish this transition from lost capability values? We use `homey-api` 3.21.2 with caching and cache updates disabled. We'd like to preserve the real counters and report the interruption accurately.

Thanks,
JZ
