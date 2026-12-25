# EcoFlow STREAM 2.12.0 quality and pilot review

25 December 2026 · candidate/stream-212-quality · base 90b9e156cd5ba860c06fa98445a3a6a54d9fe805

**Ready for source review. Physical Modbus control and full release remain on hold.** This work does not supersede an installation, activate a Flow or transfer a soak result. No firmware, mode, reserve or task changes. Existing separate reserve requests retain their own restrictions.

## Changes and review findings

| Sprint | Outcome |
|---|---|
| 95 | Reproduced the duplicate expiry key in English, German and Dutch. The event now uses planExpired. The condition retains expired. Added nested JSON key detection, escaped-key tests, language parity and placeholder checks. |
| 96 | Settings classify only independently accepted local and cloud system battery receipts. Below 5,000 ms separation and within 20 s local and 30 s cloud freshness, the display distinguishes matching direction, one idle source, and two kinds of opposite readings. Both magnitudes at most 31 W is a descriptive category only. The 5 W idle band, tags, alerts and accounting remain unchanged. Mismatched ages, reset and unapplied data cannot qualify. |
| 97 | Tested signed import/export, battery and solar arithmetic, replay, rollback and recovery. Prevented overflow in signed, positive and native counter addition. Retained original counter authority. Existing driver tests cover linked generation, Solar relays, CT2 exclusion, secondary meters, microinverter expiry and restart. None establishes physical accuracy. |
| 98 | A failed settings lookup during the polling callback could escape as an exception. The local session now stops and releases its timer and in-flight read. A later normal session start can resume the saved binding. No new automatic re-pairing or session takeover. A stale interval alone was already fenced by monitor identity. |
| 99 | The offline reviewer rejects an unsupported pass label for limits, linked scope, effective reserve, neutral target, ownership, native tasks, physical stop and recovery. Contradictory soak quality also blocks that row. The output is always hold. |
| 100 | A backwards clock step inside the same 15-second simulation could extend the usable result. Once an earlier clock is seen the old ticket cannot satisfy WHEN or IF. No new action IDs, physical commands or downstream Flow executions. |
| 101 | Settings show what needs checking in EcoFlow instead of four static unknowns. Shared guidance is shown once for the installation. Updated the three store descriptions and reviewed synthetic mobile layouts, icons and widget art. Native phone and store rendering remain unverified. |
| 102 | Single-frame views skip unnecessary fallback projections. Full widget expiry frames keep all fallbacks. Tested 1,296 combinations, 12 simultaneous systems, loss, overlapping ticks, recovery and cache reads. Reviewed socket and worker deadline cleanup. Five existing timer warnings remain. |
| 103 | Compared with 2.1.4 source 93ce708573e92c5dcd0a607f29342f4d14359c1a. The baseline fixture pins 83 earlier Flow contracts, 12 driver contracts, permissions and private API routes. It excludes only the new preview checkbox and revised monitoring checkbox wording from prior settings. All 93 cards and the entire 2.11.0 manifest apart from version are unchanged. No wider access or new dependency. |
| 104 | Prepared the supervised test decision below. There is no live Modbus writer in this candidate. |

The disagreement classification is a prompt for comparison. A receipt time is not a device measurement time. Low-power standby and conversion losses are hypotheses. Compare stable periods with the same system scope, independent reference and direction before changing thresholds. A fallback value cannot independently corroborate its own source.

## Reproducible checks

Node 22.23.4, npm ci, npm test (2,517 passed), npm run lint (zero errors, five existing timer warnings), npm run release:check, Homey CLI 4.5.3 verified validation, third-party notice comparison, the packaged read-only Modbus check and diff whitespace check passed. npm audit returned zero vulnerabilities on retry after proxy errors. No dependency update was needed. The separate npm run release:full gate remains pending for CT1, direct PV, model and role checks, reserve and native acceptance.

Monitoring source fingerprint d0bb242a3a14a0ad71db1753bac76bd90505d3fc2f130fedd52132f48496cdc3. This is not a delivery or installation receipt.

A separate local stress run covered 48 virtual hours, 12 independent monitors, two concurrent tick attempts per slot and 207,372 reads. Peak simultaneous reads were 12. Post-GC heap samples ranged from 4.47 to 4.63 MB. This is a short Node simulation, not a Homey memory or soak result. The additional 10,000 seeded faults (212103) produced 4,394 simulated releases and 5,606 cases requiring intervention. These frequencies describe synthetic fixtures only.

## Review before any hardware pilot

1. Review and pin the exact commit, CI and archive. Obtain separate owner approval before a non-clean Development install on Justin’s Homey Pro. Check rollback compatibility, all devices, titles, settings, paired identities, Flow definitions and references, Insights, counters and Energy roles before and after. Do not alter the existing installation schedule from this packet.
2. Review the on-demand overview against native EcoFlow in a stable interval. Check each ES21 and system power, direction, battery state and SOC. Record both source ages and distinguish actual direct CT1 from relayed grid readings. Verify House versus Office independently. Confirm local loss and recovery from natural events. Never manufacture a disconnect.
3. For a separately approved rehearsal, isolate the preview trigger from existing automations. Use a notification only. Confirm expiry, unknown, loss, controller conflict and stop without confirmed handback. Simulated events can trigger real actions. Do not exercise reserve requests.
4. Require the exact-runtime 48-hour receipt with all 2,881 endpoints and minute slots, zero drift, drops, missing counters, unknown sources or intervals with neither source, intact terminal readback, reviewed fallback and explicit integrity. Preserve historical evidence separately. A single-phase run cannot qualify three-phase accounting.
5. Independently confirm the active main, firmware, participating members including older units, grid and load scope, effective reserve and all four external bounds in each direction. Verify permission separately from power capability. Check selector, retained target, pending requests, coordinator, competing controllers and native tasks. Missing evidence, changed scope or a zero bound blocks a pilot.
6. Require independently verified operator stop without Homey or LAN, physical stop timing below the existing two-second study budget and confirmed native handback with independent power evidence. A read-only request, selector acknowledgement or simulated timeout cannot prove this. The reviewer tests synthetic evidence shape and cannot authenticate a self-declared pass.
7. Keep the pilot blocked until the above is resolved. Only then prepare a separate supervised discharge proposal with exact approved watts, duration, stop steps and restoration checks. No charging before 23:00 London time. No retry or automatic resume after uncertainty. The current build has no authorised pilot wattage or write route.
