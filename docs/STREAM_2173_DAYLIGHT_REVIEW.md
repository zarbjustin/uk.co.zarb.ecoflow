# STREAM 2.17.3 daylight and reliability review

29 December 2026 · Sprints 141–146 · Local candidate for review

Worktree branch `candidate/stream-2173-daylight` is based on `2a8489c1c57cc8c5c6076d377d4694b1f102d93f`. Use `git worktree list` to find the **uncommitted** changes. Runtime source fingerprint `313568cc73da04b64fb50bd43a0c931ffa7be551db06ffcdd0cf7e66359e49ac`. The previous startup worktree remains separate. No push, CI result, installation, publication or hardware acceptance for this candidate.

## Evidence and scope

On the installed 2.17.2, the individual inverter and Homey agreed closely on the active input and grid power during daylight. The other PV input reported zero. The combined Homey value sometimes lagged. Overlapping monitoring intervals recorded positive complete reports interrupted by partial reports, zero time integrated and no request to update the energy capability. A separate period with very small positive readings showed sub-Wh progress. Both can produce a flat external counter for different reasons. The existing observation lacks the per-packet detail needed to establish exactly which intervals would qualify under 2.17.3. The native space summary cannot establish an individual device's counter delta.

The observation establishes neither the cause of an earlier device error nor which socket supplies the inverter. The single-phase property meter cannot qualify three-phase operation. No household measurements or identifiers are needed in the test fixtures.

## Changes and limits

| Sprint | Behaviour | Independent checks |
| --- | --- | --- |
| 141 · Microinverter | Keep live total watts tied to a complete packet. A newer single-input report marks the diagnostic status partial without renewing the total. Reject malformed primary watts and negative factors in derived watts. Count confirmed short spans from one active channel as described below. | Both input orders, signal changes, incomplete inputs, session loss, gaps, duplicate times and driver restart. |
| 142 · Energy precision | Retain fractional Wh. Suppress duplicate writes only after reading back the same whole-Wh projection. A new rounded value, higher restored floor or missing capability gets rechecked. Distinguish sub-watt reports, rounded readbacks and skipped writes. | Exact and rounded SDK readback, restored higher counters, unknown store formats and a ten-hour low-power replay. |
| 143 · Dual CT | A relay change during a pending tile refresh now triggers one follow-up evaluation. Recheck direct CT1, expiry, unit identity, current listener and host. A detached listener cannot wake the adapter. | Held refresh with 100 notifications, direct return, changed host and replacement unit. Net-only data still cannot supply phase or accounting evidence. This does not explain every field interruption. |
| 144 · Modbus comparisons | A missing or unusable source ends a pending power comparison. A timing difference between two valid readings alone does not. The offline supplement detects statistic resets across absent samples without adding differences across a gap. A meter decrease remains visible across a missing reading. | Reproduced the false continuity and masked reset, tested missing and recovering samples. No polling, register, threshold or control changes. |
| 145 · System Solar | Hold only the newest parsed system-PV report received during registration. Before applying it, confirm registration, source, membership, current connection, original receipt and meter ownership. Remove failed listeners. Reject invalid clocks. | Simulated early delivery, offline, rejection, exception, retirement, expiry, changed account and invalid PV. A pending sample can establish one anchor, never energy on its own. The cause of previously observed outages remains open. |
| 146 · Startup and review | Includes [the prior startup changes](STREAM_STARTUP_MAP_REVIEW.md) to the original Smart Meter, 5000 Home Battery, Solar and startup observer. Keep unknown values distinct from measured zero. | A missing capabilities map remains a failed visibility check. The common empty-map incident still requires observation on a future approved update. |

## Microinverter accounting

The usual complete report path and short unchanged echoes retain their existing behaviour. The new path requires two complete direct-watt reports from the same bound inverter and live MQTT connection. Both must show the same sole active channel and explicit zero on the other. At least two intermediate direct readings of the active channel must be positive. The complete reports must fit inside the three-minute live deadline.

Only adjacent observed spans of up to ten seconds contribute. Use the lower endpoint watts times elapsed seconds divided by 3,600 to estimate Wh. Skip longer spans. Commit once on confirmation. Never add an echo twice, infer a missing input, substitute grid watts, bridge a disconnect or change a past counter. The estimate can be low on a varying input. It is not a native generation meter. Packets that only contain partial electrical data may leave the counter flat. A closed window increases `singleChannelIntervals`, with `singleChannelMs` recording the time credited. `singleChannelReports` counts eligible interim readings, including those subsequently discarded.

A synthetic ten-minute sequence alternated 24 W and 36 W at five-second intervals with complete reports every two minutes. It counted 4 Wh and survived restart. A separate check of 500 generated sequences used an independent watt-second calculation. Neither is physical evidence.

## Checks and next decision

- Node 22.23.4 with the committed dependency set. All 292 non-root dependency entries and both app manifests match the base apart from root versions. The packaged manifest also matched. No new capabilities, permissions, Flow or Energy definitions.
- 435 focused tests and all 2,742 tests passed with no skips. Lint passed with five existing timer warnings. Release consistency, Homey CLI 4.5.3 verified validation, notice comparison, compiled read-only Modbus checks and whitespace checks passed.
- The strict full-release command remains blocked on physical and product evidence. The existing 2.17.2 soak and its scripts are unchanged. The updated offline supplement only accepts 2.17.3. No prior samples should be relabelled.
- After review and separate approval, capture the fresh preservation baseline, observe the upgrade and check all eight meters, settings, Flows and history. During natural generation compare the individual inverter's watts and change in generated Wh with its Homey tile over the same 30 minutes. Record confirmed spans, excluded time, counter precision, projection outcomes and any missing evidence. Keep whole-system Solar separate. Observe direct and qualified relay recovery, Modbus loss and return, startup visibility and an exact-runtime soak separately.
