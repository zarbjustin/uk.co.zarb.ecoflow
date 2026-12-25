# Startup visibility and late recovery of Homey Energy totals

25 December 2026 · Source review on top of 2.16.1 at `7e5bcc0c3328bb67d30e2626de7aada1fa61d02e`

## What disappeared

Three non-clean Development updates each had one incomplete observation in 40. In each run the third observation lacked all eight totals. The fourth returned all eight at or above their previous highs. These are elapsed times from the local installation receipt, measured at observation and acknowledgement. They do not time the start or end of the actual interruption.

| Version | Incomplete poll | Upload acknowledged | First complete return | Time between polls | Decreases observed |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2.15.0 | 6.203 s | 5.583 s | 9.300 s | 3.097 s | 0 |
| 2.16.0 | 6.180 s | 5.226 s | 9.260 s | 3.080 s | 0 |
| 2.16.1 | 6.157 s | 7.084 s | 9.298 s | 3.141 s | 0 |

The older rows retained values only. In 2.16.1 the device read succeeded. All five baseline identities and drivers matched, all five reported unavailable and the eight expected keys were missing from the returned capability objects. A missing key differs from a present counter reporting null or zero. In 38 other polls at least one of those devices was unavailable while all eight counters were visible. Four counters still had their pre-update last-update times at preservation readback.

The timing across unrelated drivers points to a shared visibility gap around Homey's app replacement. The read failed the continuity requirement. There is no observed counter reset. We cannot infer the state of the underlying database, the precise duration, or energy transferred between samples. The incomplete response arrived after acknowledgement twice and before it once. Use the full observation window.

## What the code establishes

The teardown paths for the five Energy contributors do not remove their cumulative capabilities. The original meter removes legacy live readings. The 5000 physical monitor removes aggregate Energy capabilities, while the independent Home Battery driver keeps them. The Solar, meter and battery paths may clear stale watts. Re-adding capabilities or writing zero in response to one unavailable read would risk history and Flows. The [Homey SDK Device reference](https://apps-sdk-v3.developer.homey.app/Device.html) documents availability and capability removal separately.

An offline exercise with the collector's `homey-api` 3.21.2 used synthetic devices through `Device.transformGet` and the normal item update method. Availability alone preserved all eight keys. Supplying empty maps reproduced the missing-key pattern with declarations still present. The older probe did not record map size or declarations. An omitted subset, whole-map replacement, and the source of the omission remain unresolved. A simulated response cannot prove what the Homey service sent.

## Separate defects reproduced and fixed offline

- **Dual CT import and export** can reappear between checkpoint admission and the two ordered writes. Recheck both displayed totals before each write. Skip unchanged values and restore missing values from the verified checkpoint, including real zero. If either value is invalid or ahead of the checkpoint, stop the projection and leave the meter unavailable for reconciliation. Never promote a displayed value into this source-bound checkpoint.
- **Original Smart Meter, microinverter and STREAM 5000 Solar** could retain an older internal amount after seeing a higher same-device value, then project the stale amount when the tile went blank again. Keep the higher amount through the existing checkpoint path and break the interval across the correction.
- **STREAM 5000 Home Battery and Solar** could miss a small correction when the next power interval exceeded it. Compare before integration and again at projection. Preserve precise Wh across whole-Wh display rounding. Solar continues to honour the current reporter, its original freshness deadline and relay duplicate rejection. A new accepted anchor is required before accumulating further Wh.
- **Startup study** rejects malformed array maps and entries, distinguishes field-read errors and unavailable missing keys, and records map contents as empty, populated or unknown. It records whether each key is declared, without logging lists, identifiers or errors. Older rows cannot establish either property.

None of these simulations demonstrates that a recovery defect caused the simultaneous gap. There are no changes to the running collector, account, pairing, device identity, Energy role, Flow definitions, control paths or deployment.

## Next approved validation

1. Use a new preservation baseline and the established non-clean procedure only if separately approved. Use the candidate's `scripts/stream-startup-probe.cjs` on the original device map before serialisation. Keep the eight original bindings and the 40 observations every three seconds from dispatch. Record acknowledgement separately. No extra API requests, artificial outage or forced retry.
2. Compare `startup(probe.initial, rows)` in `scripts/stream-reliability.cjs`. Each `unavailableKeyGaps` poll requires all eight keys missing on the correct unavailable devices. The optional `emptyMapGaps`, `populatedMapGaps` and `stillDeclaredGaps` count only unanimous evidence. Inspect mixed rows locally. Absent metadata is unknown. Keep actual totals and raw records private.
3. Compare capabilities, last-update times, settings, Insights, history, saved Flows and the highest observed totals before and after the update. Any missing observation still breaks continuity. An unresolved gap, drop, changed binding or checkpoint conflict needs review. Never infer hardware acceptance from a later soak.
4. If full-map disappearance repeats with declarations preserved, prepare a sanitised Homey support case for owner review. If other keys survive, localise by driver and compare declaration and value timing before making another change.

## Verification

The new cases reproduced the late-restore failures against the previous logic. Replay retained `returned-with-gap` for all three historical runs. All 2,620 automated tests passed including 15 added tests. TypeScript, release boundary checks, dependency audit, Homey CLI 4.5.3 verified validation, bundled notices, the read-only Modbus package check and diff checks passed. Lint reported five existing timer warnings. After versioning, the 2.16.2 runtime fingerprint is `e5be674ceceb8c7c3512144aa6325ed123f41153f2c4b3b13c95a149433882ad`. The app manifest, dependencies and lockfile match 2.16.1 apart from the version. Software checks alone do not establish startup continuity or physical acceptance.
