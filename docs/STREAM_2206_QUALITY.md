# STREAM 2.20.6 pre-release review

31 December 2026 · Sprints 217–225 · Local candidate on top of the [energy review](STREAM_2206_ENERGY_REVIEW.md)

The earlier 2.20.5 observation keeps its original build and collector. This review covers the software and the available historical evidence. No candidate installation or hardware acceptance took place.

## Accuracy findings

- A linked Solar device and an original Solar device converted to a whole-system source shared a gap in input validation. A finite 100,001 W sample increased the saved generated energy in both driver replays. Both now reject a report above the existing 100,000 W system sanity ceiling, interrupt integration, preserve the counter and start from the next valid observation. Unrelated packets preserve the previous reading. Real zero remains a valid report. Existing high totals are never reduced automatically.
- The shared ES21 and ES22 telemetry mapper could publish excessive load and signed meter watts. Valid individual flow edges could also sum to an out-of-range directional total. The mapper now checks each final field independently before updating its capability. Invalid fields cannot refresh a previous reading. Valid battery, load and meter fields in the same message still update. The ceiling is an input check. It has no bearing on site permissions or hardware ratings.
- These faults were reproduced with synthetic data. Neither establishes a cause for the supplier difference. Import and export continue to use direct CT1 intervals only. Never infer missing kWh from relay watts or apply a site-specific multiplier.

## Sprint evidence

| Sprint | Completed in software | Evidence still required |
| --- | --- | --- |
| 217 | The offline supplier comparison checks London civil days, rejects explicitly estimated or misdated totals and enforces supplied meter identity. Bracket endpoints separately and compare each direction independently. | Complete supplier days within a single observed build. Export needs an independent register. |
| 218 | Separate windows with relay use from uninterrupted direct windows. Independently classify closed CT1 accounting time, gaps, pending tails and unknown evidence. The old observer lacks the interval durations. | Attribute energy differences to actual direct CT1 intervals on the new build. A minute sample can miss brief interruptions. |
| 219 | Signed driver tests use real zero, reversal, duplicate, expiry, reconnection and unexpected-phase cases. A different CT2 load cannot enter CT1. | Observe true import, export and verified zero with matching property boundaries. |
| 220 | Recovery reports reject changed groups and unsafe or late checkpoint boundaries while retaining same-source decreases. The Store fixture checks all previous setting defaults, ranges, capability semantics, tag and Insights options and API declarations. | Real non-clean upgrade from Live with preservation and a usable restore plan. |
| 221 | Both whole-system Solar paths reject spikes and recover without filling the gap. A changed group or inverter invalidates a daylight comparison. Daily registers require a named time zone and a common civil day. | Concurrent individual microinverter and linked system daylight comparisons, each against its own source. Check restart and overnight behaviour. |
| 222 | Tested mixed-direction three-phase net power, CT2 isolation, ES21 and ES22 meter variants, final power sums and valid fields alongside bad ones. | Independent three-phase and AC 5000 hardware evidence for each supported role. |
| 223 | Historical Flow signatures remain available. An offline inventory counts direct Scheduled and Time-of-use actions and flags script references for inspection without running code. | Review any actual scripts and dynamic targets privately. A saved argument does not prove the hardware accepts a command. |
| 224 | A deterministic 48-hour trace includes 2,881 observation points, a socket change and two delivery gaps. All 172,800 seconds reconcile. An omitted sample or changed series withholds credit. | Repeat for 48 hours on the exact installed candidate and inspect unresolved tails, unverified intervals and source changes. |
| 225 | Rebuilt from the lockfile and ran tests, manifest checks, audit, package checks and Homey verified validation. | Review the exact diff, run exact-commit CI and close the applicable release gates before promotion. |

## Reproduce the bounded checks

Run npm ci and npm test in an isolated checkout with the documented Node version. The tests use synthetic inputs or public manifest declarations. The 2.0.1 declaration fixture is derived from app.json at the commit in test/fixtures/store-2.0-upgrade.json. It excludes translated copy and artwork. The test runs without fetching old code. No prior declaration should be regenerated from the candidate to resolve a failure.

The simulation uses 3,600 W in each direction. One second is one Wh. The first day excludes a seven-second interruption and one second at reversal. The second excludes one second at reversal and a 120-second gap. Expected import is 86,392 Wh and export is 86,279 Wh. The observer must account for 172,671 covered seconds, 129 uncovered seconds and no final tail. That proves the arithmetic under these inputs only.

For a private offline Flow inventory, pass a previously authorised projection containing devices, standard and advanced maps to reviewSavedModes in scripts/stream-upgrade-review.cjs. Treat missing inventories, unresolved owners, dynamic arguments, inline scripts and external script references separately. Keep raw inputs and all household details outside Git. Never execute a Flow as part of the inventory.

For measurements, use the existing [production acceptance sequence](STREAM_2206_ENERGY_REVIEW.md#production-acceptance-sequence). Pin both endpoints, scope and version. Check provider precision and timing before setting a tolerance. A recovered counter can coexist with an unmeasured interval. Never describe an unexplained loss or a missing counter as expected upgrade behaviour.

## Local verification

Runtime fingerprint `87ed1747d61436b95191c94d9587e5c955b88f70d22fc318715ddbbb05ad7aa5`. Node 22.23.4 passed 299 focused tests and 3,007 tests in the complete suite with zero skips. Five existing timer warnings remain. npm audit reported zero vulnerabilities on retry. Release boundary checks, Homey CLI 4.5.3 verified validation, notices and packaged Modbus checks passed. The strict full-release check remains blocked. No remote CI, deployment or hardware claim applies to this working tree.
