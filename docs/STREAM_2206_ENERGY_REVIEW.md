# 2.20.6 · Dual CT energy review and release gates

Local development candidate based on 2.20.5 commit `f9d7e80c972c4acbfa3a5e2ed98e66038fa9f660`. No candidate hardware acceptance. The EDF comparison runs outside the Homey app. The app gains no cross-app access or credentials. No checkpoint, device, Flow, counter sign, rounding, source selection or installation policy was migrated.

## Sprints 211–216

| Sprint | Change | Evidence and limits |
| --- | --- | --- |
| 211 | Compare a single meter’s consecutive closing totals with closed UK supplier days. | All 11 historical days were lower for CT1 import. An additional Homey meter contributed on one day. The discrepancy remained across four days with no peer. |
| 212 | Group short, aligned same-direction intervals by observed tile interruptions. Track actual closed energy intervals in the new runtime. | The earlier build showed a larger difference across three interrupted windows. This small comparison shares a data source. It cannot identify actual missing Wh. |
| 213 | Exercise signed trapezoids, fractional Wh carry, zero crossings, monotonic timing and connection changes. | Two reproducible delivery defects fixed. Neither establishes the cause of the supplier discrepancy. Keep the original Wh calculation. |
| 214 | Run the export comparison separately, including zero, unavailable and incomplete register cases. | No matching independent export register was available. A missing direction remains unverified. |
| 215 | Add single-phase duration statistics to existing support and offline soak reports. Add label-only triage for gaps, pending data and optional supplier differences. | The previous build lacks these durations. Future observations require a new runtime pin. No change to the running collector. |
| 216 | Carry forward the startup probe, offline audit and customer upgrade draft. Keep counter restoration, visibility and measurement continuity separate. | A returned counter with a gap still requires review. A Store upgrade remains unverified. |

## What changed in the app

On a replacement MQTT connection the previous code checked the retained or duplicate flag before noticing the connection change. This left the prior watts visible until another qualified frame or expiry. In a synthetic driver test, 3,600 W remained visible after a retained message on the new connection. The connection boundary now clears the anchor immediately. The retained message cannot supply power. A fresh anchor and another valid sample are required before kWh can advance.

A one-second increase in wall time with no increase in the monotonic clock could advance the counter by 1 Wh at 3,600 W. The delivery guard now rejects this interval and starts a new anchor. This artificial case would overstate energy. It does not explain an import shortfall.

The single-phase support field `intervalCoverage` has a temporary series number. No meter identifiers, timestamps or individual values are added. It measures the following independently.

- `coveredMs` counts eligible intervals after checkpoint confirmation, including actual zero-power intervals.
- `uncoveredMs` counts elapsed time between the last accounted endpoint and a subsequent anchor. It includes a return to service after a disconnect. The first anchor adds no elapsed time.
- `tailMs` reports the time since the last endpoint. An open tail has unknown outcome. Never add it repeatedly or count it as missed energy.
- `deliveryGaps`, `socketChanges`, `sequenceResets`, `clockBreaks` and `backpressure` report events. These are not durations. Tile downtime, reconnect time and uncounted time can overlap.
- `intervals.accounting.closedCoveragePercent` in the next soak applies only to closed, comparable spans. Inspect unverified intervals, open tail, collector coverage and restarts separately. A high percentage cannot establish energy accuracy. A qualified relay can still supply watts without advancing either CT1 counter.

## Reproducible read-only comparison

Use a private in-memory adapter with existing read access. Do not log SDK responses, send them to a model, or store them in the checkout. No EDF dependency is shipped in the app.

1. Verify the same incoming supply, the specific paired CT1 Energy device, the direction and the associated supplier register. Confirm the register remains valid across the whole period. Check model, topology, source and runtime independently. Do not compare the office submeter, CT2, another app's net balance, Emporia or a household aggregate.
2. Use `reviewWindow` from `scripts/stream-supplier-review.cjs` once for each direction. Pass `{startDate, dayCount, asOf, direction, deviceId, sameProperty, supplier, reports}`. Dates use YYYY-MM-DD and asOf is UTC epoch milliseconds. The caller must explicitly verify sameProperty. The supplier object contains its validated kind and the corresponding daily history keyed by date under days. Imported requires electricity and exported requires export.
3. Supply the Homey Energy day reports including the preceding day. The primary comparison uses the selected device's total at consecutive midnight boundaries. Daily periods and hourly aggregates provide reconciliation checks. Do not substitute another contributor. Compare Europe/London days with 46, 48 or 50 half-hours. EDF exposes daily aggregates here. Individual half-hour values have not been matched. Reject an incomplete window. Compute the percentage over summed supplier energy. Zero reference energy permits an absolute difference only.
4. For a hardware check, also pass `study: {deviceId, version, samples}` from the private observer whose identity and fingerprint match. The two readings bracketing each midnight bound the plausible change. Missing slots, mismatched versions, clock problems, reversals or a boundary outside the bracket withhold the result. A historical daily comparison without a pinned study remains exploratory.
5. Separately use `reviewGapWindows({start, windows, readings, study, deviceId, direction})`. Use a UTC minute boundary and consecutive ten-minute windows. The readings object holds deviceId, power, imported and exported minute streams. Each has step in milliseconds and ordered values with ISO t and numeric v. Require exact alignment, single-direction power and a flat opposite register. Cross-check the tick counters against each minute. This compares Homey's own estimates. It cannot measure the true amount of unrecorded energy.
6. The optional next-run local review takes only categories. Offline callers can attach the direction-specific results under `supplierReview.imported` and `supplierReview.exported` in the local summary. Do not feed raw reports into the triage process. Verify with `python3 -IB test/soakReview2201.py` and `python3 -IB test/soakResume2205.py`. The latter retains its historical filename and tests the 2.20.6 observer's exact pin.

## Production acceptance sequence

1. Finish the existing observation in its original environment. Inspect counter floors, collection gaps, hardware restarts, power source, overlap and available complete supplier days. Preserve this evidence under the original version.
2. Review the diff, run exact-commit CI and retain the previous signed-off archive with a compatible rollback plan. For a separately approved upgrade record identities, settings, custom titles, paired roles, Energy inclusion, Flow definitions and bindings, Insights and all eight counters. Compare the same device-list response before and after SDK conversion. Preserve the original startup verdict, first numeric return, first qualified watts and first eligible movement. Treat any rollback, unexpected change or unresolved blank as a blocker. Do not recreate devices to make the checks pass.
3. Repeat a real in-place Store upgrade from the supported Live version. Review dependent Scheduled and Time-of-use actions, recovery when readings return, native mobile and desktop views and a compatible restore. The [upgrade draft](UPGRADING_2_0_1_TO_2_20_5.md) describes the previous build. For 2.20.6 also explain the change below.
4. Collect a fresh 48-hour run on the exact reviewed runtime. Inspect every interruption, independent import, export, true zero, direction, one-source accounting and uncovered periods. Set the allowed difference against the reference precision and timing uncertainty before acceptance. Extend observation if export never occurs. Do not apply a blanket multiplier or use the linked battery as a kWh substitute.
5. Require the [Dual CT ledger](DUAL_CT_ENERGY_ACCEPTANCE.json), linked solar daylight and restart evidence, ES21/ES22, original models, three-phase, reserve and [full scope checks](FULL_RELEASE_SCOPE_ACCEPTANCE.json) for the supported feature set. Keep experimental controls gated. A narrower product scope requires a separate decision and truthful availability and documentation. Keep automatic publication off.

## Customer wording for 2.20.6

After a connection change, the Dual CT may briefly show a dash while it waits for a fresh reading. On supported systems you may still see power from the linked battery. The import and export totals wait for direct meter readings. The app leaves unmeasured time out of those totals. Keep the device paired. If a total drops or stays blank after live readings resume, note the time and app version and contact support.

## Historical local checks for Sprints 211–216

See the [subsequent quality review](STREAM_2206_QUALITY.md) for the current local candidate. The following fingerprint predates the Solar and telemetry checks.

Node 22.23.4 and the committed dependency set passed 2,991 tests. The offline Python observer tests are included via their Node wrappers. Lint passed with five pre-existing timer warnings. npm audit found no vulnerabilities. Release boundary checks, Homey CLI 4.5.3 verified validation, third-party notices and packaged Modbus checks passed. The runtime fingerprint is `c2127054154f1d96dee0d7a312c7707758e2835ca5a57582cc2a368288d434ba`. The strict full-release check remains blocked by the existing physical acceptance gates.
