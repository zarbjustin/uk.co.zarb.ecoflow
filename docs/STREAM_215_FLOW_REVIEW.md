# EcoFlow STREAM 2.15.0 Flow review

25 December 2026 · Local source candidate following the [2.14.0 feature review](STREAM_214_INSIGHTS_REVIEW.md)

The candidate expands the app from 97 to 113 explicit cards. It adds four When triggers, nine And conditions and three Advanced Flow actions that return numbers. The totals include existing compatibility cards. Homey determines which cards appear for each device. No saved Flows are created or run by this work.

## Four examples to try after installation approval

1. **Is there room for another load?** On the property Dual CT choose “Import headroom stays above a level”. For example, enter an import limit of 4,000 W and require more than 1,000 W spare for 60 seconds. After any delay, check “Import headroom is sufficient” again. Send a notification with the current headroom tag. The example is an arithmetic budget. It cannot establish safe wiring or per-phase limits.
2. **Has the spare solar run out?** On either system Solar device use “Estimated Solar surplus stays low” with 100 W for 90 seconds. Check “Estimated Solar surplus is low” before notifying. Use “Read Solar generation and estimated surplus” to include both figures. A battery discharging alongside PV makes this conservative estimate zero. Generation alone cannot prove spare power.
3. **How long might the battery last?** At the start of a tariff window, use the Home Battery runtime estimate with a constant 650 W load and 90% efficiency. With 1.5 kWh usable the result is 124 whole minutes. The estimate needs configured capacity, state of charge and verified limits. It makes no promise about available discharge power.
4. **Did a particular unit settle?** Choose an Ultra X or AC Pro Unit Monitor. When it becomes idle, check its own level and activity before notifying. The first valid report after reconnect establishes a baseline. These cards use the selected unit's data. A change of pack can be normal even if the linked system is still charging or discharging.

## Coverage by scenario

| Area | New cards | What the app checks |
|---|---|---|
| Smart Meter and Dual CT | And · Grid import or export is within a limit | Uses the selected direction, including zero and equality. Opposite power contributes zero. The original meter uses the applied grid value even in home-load display mode. Dual CT requires direct CT1. |
| Dual CT property meter | When · Import headroom stays above a level. And · Import headroom is sufficient. Advanced · Read grid power and import headroom | Complements the existing low-headroom trigger. The trigger needs newer readings over the full interval. The condition includes equality. Headroom equals the selected limit less positive import. Export adds no capacity. Negative headroom indicates excess. Output tags are signed CT1 watts, import, export and headroom. |
| Dual CT second input | And · CT2 has a current reading | The selected circuit and direction must be configured. A partial reading, stale sample or lost session cannot qualify. CT2 never renews CT1. No additional Energy source. |
| STREAM Solar and STREAM 5000 Solar | When · Estimated Solar surplus stays low. And · Check Solar generation against a level. And · Estimated Solar surplus is low. Advanced · Read Solar generation and estimated surplus | Use a strict generation threshold or “at most” to include zero. A surplus needs one matching Home Battery and current PV, load, grid and battery observations within five seconds. Low surplus includes equality. The tags return generation and estimated surplus in watts. |
| Both Home Battery generations | And · Battery has reached a limit. Advanced · Estimate battery runtime | Checks at or below a reported reserve, or at or above a reported charge ceiling. Runtime respects the higher of the reserve and discharge floor. Returns estimated usable kWh and whole minutes. A missing reported reserve cannot stand in as a zero threshold. |
| STREAM 5000 Home Battery | When · Battery temperature fell below a level. And · Check reported battery temperature | Complements the existing rising alert. Strict crossing on fresh, consecutive system reports. A missing or unrelated reading cannot indicate cooling. |
| Original STREAM Unit Monitor | When · Unit battery became idle. And · Unit battery level meets a threshold. And · Check whether the unit is charging, discharging or idle | Ultra X and AC Pro only. Idle is −5 to +5 W inclusive after active charging or discharging. Level includes equality. The shared driver can show cards for other models, which reject these checks. |

## What stays separate

- The Dual CT detailed-readings device has no authority to supply a grid automation. Linked battery watts remain a display fallback. Headroom describes aggregate net power, including on a qualified three-phase source. Phase safety and wiring cannot be inferred.
- The STREAM 5000 and AC 5000 unit monitors remain distinct from the Home Battery. Existing source, freshness, activity and comparison cards stay in place. Repair diagnostics, clock windows and manual checks do not prove a scheduled command ran.
- The microinverter and socket keep their existing power and switch capabilities. A sleeping inverter cannot confirm darkness or zero generation. The review found no basis for automated socket writes or adding microinverter output a second time.
- Tariff, forecast, independent reference, EV comparison and simulation cards retain their contracts. A time window or low price cannot establish battery ownership or authorise control. Physical Modbus writes stay disabled. No new permissions, device polling, settings, Energy or counter writes.
- Missing measurements reject numeric conditions and actions, including when a condition is inverted. The explicit CT2 health condition answers false when unavailable. A sustained rule can fire after a complete qualifying interval without an earlier opposite event. Recheck after any delay, as tags represent a single observation.

## Regression review

The test suite reproduced a queued alert that could become eligible again after a brief loss of evidence. The candidate invalidates the pending event on interruption. A derived surplus now tracks the PV session and the battery connection independently. A timer cannot span a change of either. The tests cover duplicate rules, stale dispatch, source changes, disabled CT2, real zero, signed grid power, changed display values, independent battery readings, numerical boundaries and teardown.

This is an uncommitted working tree on candidate/stream-215-flows. Its base commit alone omits the preceding candidate changes. Compare against the complete 2.14.0 working tree. Check the [previous review](STREAM_214_INSIGHTS_REVIEW.md) for the inherited limits and required hardware evidence.

## Local validation

- Node 22.23.4 with locked dependencies. All 2,564 tests passed, with no skips. Homey CLI 4.5.3 verified validation, bundled notices and Modbus package checks passed. Dependency audit reported zero known vulnerabilities. ESLint reported zero errors and five inherited timer warnings.
- Compared the two generated app manifests. All 97 earlier card definitions, argument order, filters, tag types and translations match. The only additions were four triggers, nine conditions and three advanced actions. All other manifest sections apart from the version match. The resulting counts are 46 When, 45 And and 22 Then.
- An independent check exercised 8,005 combinations of signed power and import limits. It verified the directional split, signed balance, remaining headroom, threshold equality and exact expiry. A long scheduler pause restarts the timer. If dispatch cannot read a matching rule's evidence, that event cannot be retried against a later good reading.
- Local release boundary checks passed. Candidate fingerprint d80c4d1811a1f6409088923cc20a4461af63abfbd7425f64cdea09ed37696f28. Hardware and publication gates remain open. There is no CI, installed-runtime or household acceptance result for this candidate.

## Review and later device checks

After separate approval, compare the previous saved Flow definitions and installed devices before and after an update. Review card wording and numeric tags in Homey mobile and Advanced Flow. On a real meter check both signs against a known reference, then check normal expiry and recovery without forcing an outage. Confirm a real idle transition on a supported unit and compare battery estimates with the displayed settings. Check Solar with a qualified matching battery and again when the underlying readings expire naturally. Use notification-only test Flows after approval. Keep controls, charging tasks and existing automations untouched. A single-phase run cannot qualify three-phase operation.
