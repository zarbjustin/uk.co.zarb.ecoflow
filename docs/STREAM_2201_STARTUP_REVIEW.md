# Energy counters during Homey app replacement

29 December 2026. Local source review based on [2.20.1](https://github.com/zarbjustin/uk.co.zarb.ecoflow/commit/a0943e83aeb00f5343f9208a6a4e83487119d8be). The installed build and its active observation are unchanged.

## What the data shows

All 240 recorded startup reads succeeded. Each of six updates had one read with all eight counter keys missing. The same five devices were present, unavailable and still declared those capabilities. The next read in each case met or exceeded every previous high. There was no observed counter reset. These are elapsed observation times after the installation attempt, rounded to milliseconds.

| Version | Missing poll | Empty maps observed | All totals visible | Totals unchanged since preceding good read | Other EcoFlow maps | Other apps |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| 2.16.2 | 3 | 6.173 s | 9.205 s | 7 | Unmeasured | Unmeasured |
| 2.17.1 | 3 | 6.177 s | 9.236 s | 8 | Unmeasured | Unmeasured |
| 2.17.2 | 3 | 6.207 s | 9.163 s | 5 | Unmeasured | Unmeasured |
| 2.17.3 | 4 | 9.140 s | 12.194 s | 8 | Empty | Populated |
| 2.17.6 | 4 | 9.153 s | 12.288 s | 7 | Empty | Populated |
| 2.20.1 | 4 | 9.161 s | 12.268 s | 8 | Empty | Populated |

The last three studies compared the same response with the other baseline-populated devices. All 13 EcoFlow maps were empty while the eligible other-app maps remained populated. The earlier studies have no peer evidence.

On 2.20.1 the installer acknowledged at 8.283 s. The 3.107 s between the missing and recovered observations is a sampling interval. It does not establish outage duration. The Dual CT, original Smart Meter and STREAM 5000 Home Battery were available when values returned. STREAM 5000 Solar was observed available 5.995 s after the gap. The microinverter remained unavailable through the startup study with its total visible again. Five of eight Homey update timestamps matched their pre-installation values at the later settled read. The original poll records do not contain the timestamps at first return.

## What remains unresolved

The pattern points to temporary loss of visibility in the Homey device list during app replacement. The [Homey Web API](https://athombv.github.io/node-homey-api/HomeyAPIV3Local.ManagerDevices.Device.html) exposes availability, capability declarations and the map separately. The [SDK availability setter](https://apps-sdk-v3.developer.homey.app/Device.html#setUnavailable) changes availability. The [previous offline client replay](STREAM_STARTUP_MAP_REVIEW.md) retained supplied values on unavailable devices. Loss of MQTT traffic alone would not explain the simultaneous omission of entire maps across unrelated drivers.

The study sees the result after the Homey client processed it. It has neither a raw service response nor an internal Homey lifecycle trace. Exact attribution to the service, lifecycle or client remains open. A missing map is a failed visibility observation even if the values return. Do not add retries that overwrite it, substitute cached totals, force availability or recreate devices. If this recurs, the most useful external question for Athom is whether device-list maps are expected to be temporarily omitted during replacement and whether there is a supported readiness signal. No contact made.

## Confirmed defects addressed locally

- The original Smart Meter, STREAM 5000 Home Battery and STREAM 5000 Solar could recognise a zero without scheduling its first persistent checkpoint. A quiet shutdown followed by a blank startup could then lose that evidence. Save through the existing coalesced checkpoint on first confirmed evidence, including an accepted initial power sample. A visible zero in one direction alone cannot establish its partner.
- A sleeping microinverter ignored a delayed, explicit zero after an initially blank tile. Preserve that evidence through the existing source and ownership guards without making the inverter available or crediting generation.
- A map enumeration error could suppress otherwise readable counter values, including a real decrease. Inherited values could be mistaken for real fields. Read own values independently of that optional metadata and keep invalid map evidence unknown.
- The offline minute audit counted a failed transport read as a successful all-missing response and could bridge unobserved minutes in its longest streak. Failed observations cannot supply power, availability or pairing evidence. Preserve high-water marks across gaps.

These defects are separate from the app-wide visibility interruption. Dual CT accounting, cadence, permissions, capabilities, Flow definitions and Energy roles are unchanged.

## Next validation, on a separately approved runtime

1. Keep the existing uncached deployment observations and the preserved baseline. Run the updated startup probe on the same device-list response before serialisation. The first complete return now counts Homey update timestamps that are unchanged, newer, older or unknown relative to the baseline. No timestamp, ID or error text is exported by this comparison. Do not infer a new measurement from a newer Homey write.
2. Use a fresh 48-hour run with 2,881 regular slots including baseline and endpoint. Record the exact version, binding, definitions and independent preservation checks. Keep the counter order returned by the probe. Use the existing support snapshot in capture and pass the same samples to coverageReport. Include meterAvailable from the original Smart Meter alongside ctAvailable, systemAvailable, solarAvailable and microAvailable. Old observations lacking a field cannot establish that device's availability.
3. Review counterHealth by role. A pair is visible only if both directions are numeric. Check for drops even with a missing partner. Compare returns above or at prior highs with simultaneous recent power evidence, and count totals visible while unavailable. Gaps in slot coverage, failed reads and changed definitions break recovery credit. The supplementary high starts at the first observed sample. The independent preservation baseline remains authoritative.
4. Keep power evidence separate. Check direct and relay publication against the actual CT tile and age, applied battery power, a valid Solar listener and recent PV sample, the microinverter's total generation status, and the original meter's active grid source. Silence or a partial report is inconclusive. Old rows lacking these fields remain unknown. Recent evidence on successive polls does not prove two independent receipts.
5. During natural operation review direct CT1 to relay and return, local to cloud fallback and return, local SOC, idle and direction transitions, and overnight solar recovery. Verify individual microinverter and House generation against separate native kWh deltas over matched daylight intervals. Count each source once. Do not force outages, charge, discharge or execute Flows. A scenario that never occurs stays unobserved.
6. Check checkpoint failures, device identities, roles, settings, history, Insights and saved Flows at the endpoint. Flag any decline, unexplained missing counter, time gap or definition drift for review. A complete timetable alone does not establish physical accuracy, three-phase support or release readiness.

## Verification

22 additional synthetic tests. The full Node 22 suite passed 2,904 tests with no skips. Lint completed with five pre-existing global timer warnings. Release boundary checks, Homey CLI 4.5.3 verified validation, Modbus package checks and independent replay of the six recorded installations passed. Hardware validation of this source remains open.
