# STREAM 2.1.3 · Sprint 11 local recovery and Homey Energy evidence

## Scope and decision

The base is [2.1.2 source](https://github.com/zarbjustin/uk.co.zarb.ecoflow/commit/12d94667abb86677a6e23aff20e2c62486269db4). [CI for that commit](https://github.com/zarbjustin/uk.co.zarb.ecoflow/actions/runs/50702222403) passed. The 2.1.3 candidate is on `candidate/stream-sprint11-recovery`. Its CI, package integrity, installation, hardware observations and publication are separate checks.

Keep the existing system power integration as the single input to Homey battery Energy totals. The local reader provides optional monitoring and a comparison of changes in lifetime counters. The two sources have different origins and may cover different measurement points. An external measurement is still required before changing the accounting method.

## Reproduced failures and fixes

| Failure before this change | Behaviour under test |
|---|---|
| A delayed reply could appear current after the discovered service moved, duplicated or disappeared. | Recheck the same serial and unique address and port in Homey's discovery cache on completion. Reject a mismatch and back off. Never open an extra connection to follow a move during a read. |
| Removing a saved association left cached fields eligible. A changed association could also outlive an explicit request. | Snapshot the saved target and group. Reject a changed association before using cached fields, accepting a poll or returning an enabled reader's comparison. Stop that reader and release its polling slot. No automatic reassignment. |
| A field dated in the future could become current as the wall clock caught up. | Accept fields received within the poll only. Preserve independently valid zeroes. If nothing qualifies, do not refresh the successful contact time. |
| A failed charged or discharged tile update could be hidden by a later successful retry. | Record failed writes in memory. Flag a gap for any comparison spanning one, even after the tile catches up. Retain accumulated energy. The next clean interval can qualify. |
| A rejected discovery reply could still set a starting value for the optional Solar comparison. | Validate the paired identity and discovery result before saving or using either endpoint. A rejected start followed by a finish now yields an unknown result. |

No new settings, device capabilities, permissions, reading plans, connection modes, commands, register writes or Flow cards. No automatic comparison or switch away from cloud accounting.

## Offline checks

Sixteen new tests exercise the actual session, Home Battery and comparison code with synthetic responses. The existing tests cover clock rollback, a busy device, grouped register exceptions, timeouts, explicit cancellation, member-only replies, role conflicts, a delayed main driver, duplicate owners and recovery. See [monitor tests](../test/stream5000LocalMonitor.test.js), [Home Battery tests](../test/stream5000Lifecycle.test.js) [interval tests](../test/stream5000CounterComparison.test.js) and [Solar endpoint tests](../test/stream5000LocalComparison.test.js).

- During 8,640 ten-second simulated ticks without a service and with the cloud API throwing, a single timer made 1,441 discovery checks. The retry interval reached 60 seconds. The reader resumed on a new port without creating a new timer.
- A held one-off read occupied the same serial. The background reader deferred and waited for its next eligible tick. This covers application contention. Hardware sharing with an independent client remains unverified.
- Ten minutes at +600 W, ten minutes at zero and ten minutes at −300 W produced the balances below. The replay repeated each timestamp, returned conflicting local widget watts and supplied deliberately different native counter changes. The register endpoints were one second behind Homey. The calculation reports per-counter storage spacing separately from accuracy.

| Direction | Opening Homey | Closing Homey | Integrated change | Simulated register change | Register minus Homey |
|---|---:|---:|---:|---:|---:|
| Charge | 300 Wh | 400 Wh | 100 Wh | 110 Wh | +10 Wh |
| Discharge | 600 Wh | 650 Wh | 50 Wh | 48 Wh | −2 Wh |

The simulated differences did not change either Homey balance. A separate replay withheld 181 seconds of power history. Only the two observed one-minute intervals contributed 10 Wh charged and 5 Wh discharged. The comparison returned a gap. Neither demonstration establishes physical accuracy.

## Remaining hardware checks

Keep the scheduled 2.1.1 installation and soak on their approved source. That observation covers Dual CT continuity. Record missing observer slots separately from explicit unavailability and missing watts. A missing observer sample supplies no evidence about the meter. Compare counter endpoints without estimating what happened in a gap.

1. After separate approval, use the same candidate on the same Homey. Preserve device identities, settings, existing Energy roles, history, Flows and counter floors. Check the saved opt-in before doing anything else. Do not change it as part of the readback.
2. In an attended View only window, verify each linked ES21 by its own advertised service and on-wire identity. Compare firmware, member or main role, group and timestamp with the native device page. Keep Cloud/Local Connection Mode and battery settings unchanged. A missing member or unverified main leaves that observation open.
3. Compare like-for-like system watts, SOC and reported activity. Collect two endpoints about 30 minutes apart during natural charging, idle and discharging when available. Record elapsed time, signed watts, counter changes, spacing, maximum endpoint skew, dropped observations and changes of role or account. Reject partial coverage, interrupted tile updates or mismatched scope. Treat a stationary register as inconclusive.
4. Separately verify a second reader can coexist without duplicate polling or runaway retries. Require separate consent for any widget opt-in. Observe natural service movement and recovery only. End temporary access at the agreed cut-off. Hardware evidence remains specific to the model, firmware, role and runtime.

### First supervised session

These checks need separate approval. Wait for the earlier installation and its fixed observation period to finish. A future non-clean Development installation briefly interrupts all EcoFlow devices. Confirm the exact archive, a compatible recovery package, a fresh preservation baseline, a safe idle window and successful readback before testing.

1. Agree a short attended window and a stop time before any temporary access. Record the original Modbus permission. If a change is approved, the owner selects **View only** under **Third-Party Control → Modbus TCP**. Leave the separate connection mode and the Homey widget option unchanged.
2. On each existing **STREAM 5000 Unit Monitor**, open **Repair → Check local Modbus support**. Leave the address blank and select **Check once**. Check each unit separately. A member may expose pack information only. The group identifier stays hidden. A readable field alone cannot prove that two units belong to the same group.
3. On the existing **STREAM 5000 Home Battery**, verify the paired anchor before using **Compare local battery readings → Read once**. Use the quick comparison as main-system evidence only when that anchor is the verified main. Record simultaneous native and Homey readings. A blank, a member response or an old value cannot be used as an independent system reading.
4. Stop on permission, identity, role or scope uncertainty. Close the view without submitting any account change. End any temporary access at the agreed time and verify the prior permission. Do not extend a discovery check into a counter interval.

### Separate energy interval

Use **Compare energy counters → Take first reading** on the Home Battery only with a separately agreed window. Keep that Repair session open and choose **Compare now** after about 30 minutes. The completed checks must be 1–31 minutes apart. A member-anchored Home Battery needs the verified main and the member checks on both sides of the read. Require stable scope and firmware, current Homey power, at most ten seconds of endpoint skew and uninterrupted coverage. Compare changes in Wh separately for charge and discharge. Never add register deltas to Homey totals.

Record any difference with its sign, duration, timing uncertainty and register spacing. Leave stationary, early, missing, reset, implausible or interrupted results inconclusive. A successful local comparison alone does not establish meter accuracy. Validate the live polling option, recovery and Flow evaluations only in separately authorised tests.

## Flow decision

Keep grid connection and available charging or discharging watts on demand. An AND card would need an explicitly enabled shared cache on the verified main, a per-field receipt time, an expiry and a bounded read budget agreed after hardware testing. Evaluating a Flow should never start a new network read. Reject missing or stale values even for inverted comparisons. Silence cannot establish an outage. Available power, measured power and configured limits remain separate. ES22 and three-phase checks remain independent.
