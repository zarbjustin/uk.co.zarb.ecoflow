# Startup visibility and counter accuracy on 2.20.5

31 December 2026 · Local investigation on the source for build 104, revision f9d7e80. See the [customer upgrade notes](UPGRADING_2_0_1_TO_2_20_5.md).

## Decision

Keep the existing 2.20.5 observation running. **Startup visibility failed. The saved totals returned. Coverage during the interruption remains uncertain.** The only reproduced software defect in this investigation was in the offline timestamp comparison. The app runtime, release fingerprint and the active collector are unchanged. Keep the physical release checks open.

## What came back

The same five device roles provided eight totals in 11 non-clean Development upgrades from 2.16.0 through 2.20.5. Across 440 scheduled device-list responses, 12 responses had all eight totals absent. Ten upgrades had one such response, one had two consecutive responses. No API read failed. Each run had a complete response immediately before the gap. At the first complete response afterwards, 76 of the 88 totals matched that last complete response, 12 increased and none decreased. No captured value fell below its previous high, including the pre-dispatch baseline. Observed time from first absence to full return ranged from 2.945 to 5.705 seconds. These are times between observations.

All nine runs with declaration and map evidence showed declared counters with empty capability maps during the gap. The other two runs lack that evidence. In all six runs with peer evidence, the other baseline-populated EcoFlow maps were also empty and eligible other-app peers retained populated maps. Device availability alone cannot explain this. In none of the nine runs with readiness evidence were all five devices available when the totals returned.

## Development update to 2.20.5

- All 13 baseline-populated EcoFlow device maps appeared empty in the third response, 6.156 seconds after dispatch. All eight numeric totals returned at the next response, 3.086 seconds later. Every value matched the previous response exactly. Relative to pre-dispatch, five update timestamps were unchanged and three were newer. Those categories were already present before the empty response.
- Only the battery system was ready on return. The first observed increases after the empty response occurred at 5.986 seconds for original meter import, 8.979 seconds for battery charge and 41.981 seconds for CT1 import. Neither Solar nor the microinverter needed to be available for the saved total to reappear.
- The first post-installation support snapshot showed no reconnect attempt, timed-out or rejected meter subscription. The earliest retained eligible direct CT1 frame was about 45.6 seconds after dispatch. No message groups had been evicted. The linked unit had 23 grid-bearing reports, zero accepted meter labels and no usable relay cache. These are counts at the snapshot, with no exact per-frame timeline for the relay.
- The Energy session requires a new direct anchor and an eligible interval. Its direct checkpoint is bound to the verified source. Even a qualified linked relay can supply only live watts. It cannot increase CT1 kWh. Do not count the same supply twice or fill missing time with cached watts.
- Existing preservation records showed 13 identical device identities, 116 unchanged Flow definitions, 48 preserved bindings and 1,257 matching Insights definitions. The in-place Development update was from 2.20.3. The separate 2.0.1 Store compatibility tests cover manifest and Flow contracts. They cannot establish a real Store upgrade.

## How much energy did Homey observe?

The eight kWh series had all 176 expected points, aligned one minute apart, in the 22-bucket sample spanning the update. None decreased. A stored minute can include averaging or a carried value. It cannot establish that all the intervening measurements arrived.

For each moving direction, compare the kWh change with the time integral of the same device’s Homey Energy power history. Use the first and last minute at half weight, the intervening minutes at full weight, and divide watt-minutes by 60 for Wh. Reject a missing or skewed minute, a sign change, a decrease or a moving opposite direction. The differences below are the change in the counter minus that estimate. Never add the three differences together. The feeds overlap.

| Direction | Four minutes around update | One settled hour | Settled relative difference |
| --- | ---: | ---: | ---: |
| Dual CT imported | −102 Wh | −15 Wh | −0.17% |
| STREAM 5000 charged | −21 Wh | −1 Wh | −0.01% |
| Original meter imported | −8 Wh | −1 Wh | −0.02% |

The intervals were 00:14–00:18 and 00:30–01:30 GMT. All three active counters increased in all 60 settled minutes. The update-period differences are consistent with an interval without accepted power samples. **The differences are estimates. We cannot quantify actual lost coverage from these figures.** Power and totals share Homey as a source. The meter may hold or average power during a gap. Physical accuracy needs independent, time-aligned meter readings. No correction has been applied.

## Emporia comparison for context only

**The owner confirmed Emporia must also be treated as unverified.** Neither meter establishes physical accuracy. Emporia is excluded from all pass/fail decisions and corrections. The two devices previously covered the same incoming supply, assuming unchanged wiring. Both reported positive power, the Emporia counter advanced each minute and CT1 export stayed flat. The percentages below use Emporia only as an arithmetic denominator. They are differences between readings. They cannot establish an error rate or a quantity of missing energy.

| Interval, GMT | CT1 import change minus Emporia change | Difference as % of Emporia change |
| --- | ---: | ---: |
| 00:05–00:14 | −5 Wh | −0.42% |
| 00:14–00:18 | −93 Wh | −16.53% |
| 00:18–00:26 | +12 Wh | +1.07% |
| 00:30–01:30 | +192 Wh | +2.19% |

The difference changed direction. Sensor calibration, sampling time and aggregation can all differ. No adjustment, change in Energy inclusion or addition of a second contributor is justified. The separate evidence for a delay comes from the first eligible direct CT1 frame and the first observed counter increase. Neither source measures actual consumption while the app was offline.

## Reproduce without hardware

- Use Node 22, the committed lockfile and TypeScript output. Run `node --test test/streamStartupAudit.test.js test/streamStartupProbe.test.js` from the source root.
- The offline `scripts/stream-startup-audit.cjs` exposes `reviewStartup(initial, rows)` for the existing ordered eight-counter probe and `reviewInterval(power, energy, opposite, expectedSign)` for matched one-minute series. The latter expects 3–61 points per series, each with a canonical ISO timestamp and numeric value, and a preselected sign of 1 or −1. Supply only identity-verified, same-device and same-interval records. Poll and history inputs stay private. A return after a gap retains the gap verdict. The separate high-water check catches a fall even when a later sample recovers.
- The optional `compareImports` comparison additionally requires explicit same-incomer confirmation, aligned peer power and kWh samples, positive power and continuous peer progression. It reports rounded differences only and has no role in acceptance. Use an independently verified physical scope. Do not supply a downstream submeter.
- One read-only calibration compared the same decoded HTTP response before and after device conversion using homey-api 3.21.2. Raw Homey timestamps arrived as millisecond numbers. The previous probe accepted Dates and ISO text only. That affected timestamp classification at the HTTP boundary. The existing collector used SDK Dates, and the fix changes no counters. The corrected comparison matched all eight slots on a live settled response and 1,024 synthetic map and availability combinations.
- The original startup capture begins after SDK conversion. The [Homey device lifecycle](https://apps-sdk-v3.developer.homey.app/Device.html#onInit) and [Web API device map](https://athombv.github.io/node-homey-api/HomeyAPIV3Local.ManagerDevices.Device.html#capabilitiesObj) do not establish what the server returned during replacement. A response before SDK conversion is still needed during the next real update. Do not attribute the omission to a specific Homey component from the current evidence.

## Next evidence worth collecting

Use the next necessary, authorised upgrade for the boundary check. The isolated companion reader observes the same device-list response once, before and after SDK conversion. Retain only timing, equality, count and map-shape evidence alongside the normal private preservation check. Keep raw responses out of logs. Keep a genuinely missing or lower total visible as a failed check. If maps are already empty before conversion, ask Athom which lifecycle states can suppress the values during replacement and whether Store updates have the same behaviour. If they disappear only after conversion, isolate the client version and transport.

For a physical accuracy judgement, use time-aligned utility import and export registers plus separate native battery and generation registers for their own scopes. Confirm units, reset periods and source identity first. Never extrapolate single-phase CT1 to three-phase, restore energy from an unqualified relay or write an inferred register. Overnight evidence leaves daylight generation and export open.

## Verification

All 2,974 tests passed, including 13 new regressions. Lint had zero errors and five existing timer warnings. Release consistency checks, verified Homey validation, packaged notices and Modbus package checks passed. The runtime fingerprint remains `5020ee5e3513a126267af3f1d48b1e768b264118b6f623f7a91edd5eb2530334`. The strict full-release check still reports pending physical evidence.
