# STREAM 2.17.0 reliability review

26 December 2026 · Sprints 126–130 · Local source candidate

Review the linked worktree on `candidate/stream-217-reliability` against the 2.16.2 base `4bee0d102e8cb6e2e4d7e2c834756020a01428c1`. The shared receipt policy is in `lib/energyReceipt.ts`. Source fingerprint from the local release checks is `bd7a0c72eacb811a97a1d1b74e0f7a900caca1ee3ea87e7ccce75871525def44`.

## What changed

| Sprint | Finding and change | What to look for |
| --- | --- | --- |
| 126 · Modbus and cloud power | The display could flag opposing directions inside the ±5 W idle band. It now uses the same comparison rule as Flow and support. It preserves the signed values and their difference. | Compare independent pairs received less than one, one to under two, and two to under five seconds apart. For differences of at least 500 W, the summary also counts which receipt arrived later. |
| 127 · Dual CT | Late or failed withdrawal of linked watts could leave an expired value on the tile. The adapter rechecks the direct receipt after the write, waits for both clears and retries safely. A newer eligible relay in the last second before expiry can wake the display early. | Check the last single-phase gap reason and age after recovery. A net-only reading cannot supply standard grid power. The firmware fallback needs a matching meter label. The relay cannot advance import or export totals or authorise direct-only Flows. |
| 128 · Modbus recovery | The shared read deadline could appear as a generic failure. A clock step during a failed poll could postpone recovery or count a false outage. | Check completed polls separately for discovery, busy, deadline, read, empty reply and missing fields. Cancelled work, skipped ticks and diagnostic reads do not count as losses. A clock correction discards the interval. |
| 129 · Microinverter | Expired queued data and invalid PV inputs could contribute energy or leave the old total visible. The driver rejects those intervals, clears invalid solar watts and retains independent valid grid data. | Fresh zero, silence after zero, partial data and silence after generation have distinct support states. A partial report never refreshes the last complete total. The UI describes possible sleep only after a reported zero. |
| 130 · Energy continuity | Retained or duplicate MQTT reports could replace a valid in-flight REST response or change metered energy. Delayed packets could acquire a fresh timestamp in the queue. | The original Smart Meter and microinverter filter replays before REST arbitration and recheck session validity in the queue. They use receipt time and anchor a new interval on reconnection. The original meter also re-anchors when switching sources. |

## Evidence and limits

- The earlier soak showed differences even when both sources reported the same direction. A battery reading alone does not establish that a matching CT1 relay was available. Arrival times cannot prove simultaneous measurement or explain the cause of any particular household interruption.
- Regression tests reproduced delayed and failed SDK clears, a final-tick handover, sign disagreement near idle, missing relay identity, a clock rollback during a failed read, stale PV and grid data, invalid PV totals, replayed packets and an in-flight REST race. The older PV ordering fixture now places the oldest report exactly on the live boundary. A separate case exercises expired reports.
- No new controls, polling jobs, device identifiers, capability definitions, settings, Energy roles or Flow cards. No historical energy was recalculated. Genuine gaps stay visible. Single-phase observations cannot qualify three-phase operation.

## Local verification

Node 22.23.4 with the committed lockfile and Homey CLI 4.5.3. All 2,641 tests passed with zero skipped, up from 2,620. Lint had zero errors and five pre-existing global timer warnings in the comparison and SQLite helpers. The dependency audit reported zero vulnerabilities. Release boundary checks, verified-level Homey validation, bundled notice comparison, compiled Modbus package checks and whitespace checks passed.

A separate sweep compared the compiled display and comparison results against the signed idle band over 2,197 synthetic power and timing combinations. It accepted 1,859 pairs, ignored repeated observations and excluded all 338 cases at exactly five seconds. The three timing bands and arrival-order counts reconciled.

## Before testing on a Homey

1. Finish and review the independent 2.16.2 run. The earlier startup gap across eight counter values remains open and preceded that run. Keep the existing collection window intact.
2. Check GitHub Actions for the exact candidate revision before preparing an installation. Hardware acceptance remains open.
3. Before any separately approved non-clean install, capture a fresh preservation baseline and check the rollback package. Compare device identities, definitions, settings, Energy roles, counters, history and saved Flows across startup and recovery.
4. With approval, observe a fresh 48-hour window on the exact candidate. Check natural CT1 loss and return against the retained gap reason, new Modbus failure counts against field recovery, and overnight microinverter silence against daylight recovery. Compare signed values and cumulative deltas over matched intervals. Record unobserved transitions as open. Do not force connectivity loss or change battery behaviour to obtain a result.
