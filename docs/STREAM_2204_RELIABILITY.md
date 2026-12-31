# EcoFlow STREAM 2.20.4 reliability review

30 December 2026 · Sprints 189–198 · Local candidate for review

The separate worktree on `candidate/stream-2204-recovery` started from all 1,060 files of the verified 2.20.3 source snapshot. Both worktrees have an uncommitted delta over 2.20.2 commit `01b29166350cadd5bcf68aa517d8359050f2747c`. Comparing only Git heads misses those changes. The 2.20.4 runtime fingerprint is `fc4f04f0aa71be489d69fa8967e46e951823491d0547104da8b8a79258f3386f`.

**Ready for source review. Full release remains on hold.** No deployment, Git publication, channel change, hardware interaction or observer change was part of this work.

## What the previous run established

Only the first 124 minutes of a planned 48 hours were recorded. The last observation preceded a host reboot. The saved dashboard lagged by one sample. All 125 observations had the eight totals, with no decreases or definition drift. A separate earlier installation probe saw one poll with empty app capability maps and full numeric return at the next poll. The cause of that startup gap remains open.

- 82 of 620 local attempts timed out. Two ended during the opening membership check, 65 on the main read and 15 during closing verification. The shared budget expired in each case. Time spent earlier in a group can reduce the budget available to a later read.
- The time bands differed. A time-of-day split cannot establish charging state or identify the cause. In 536 independent power comparisons there were 34 differences of at least 500 W, 33 in the same direction. Two runs reached the sustained threshold. No recalibration is justified.
- The 38 cloud-only minute observations formed 21 episodes. Local readings returned after all 21. Nine lasted multiple observations, with a maximum of five consecutive cloud-only samples. The faster in-app study separately counted 55 power losses and 55 returns. Two timeout checks lacked eligible backup watts, even though every minute sample had a power source.
- All nine Dual CT interruptions recovered on direct CT1. Five interruption intervals also contained a battery timeout and four did not. A delayed refresh and a queue overload warrant investigation, but the data do not establish one common cause. The run did not cover daylight.

## Changes and regression evidence

| Sprint | Implementation | Regression or check |
| --- | --- | --- |
| 189 | Split qualified attempts and timeouts before, across and after an optional clock boundary. Detect stale evidence, a new boot and missing workers independently of a saved running flag. | Exclude the crossing interval from both bands. Reject bad clocks and preserve all overdue and skipped slots. |
| 190 | Keep one eight-second deadline through member, main and member. Check it inside the socket plan before connecting, writing or processing another response. Record low remaining budget by stage. | A delayed socket callback at expiry cannot issue another read or restart the budget. Reject inconsistent stage increments even with plausible endpoint totals. |
| 191 | Base eligibility for the bounded main retry on the older of the two healthy receipts. Allow a single short wake-up for scheduler jitter after a recent healthy read. | A slow closing check cannot make a stale sample young. There is no early network read, extension of the data lifetime or additional polling loop. |
| 192 | Record why no fallback watts qualified. Keep a failed lookup unknown if the other source has no usable value. Separate cloud-only samples from episodes and immediate from eventual returns. | Zero remains valid. Expiry, pre-route, invalid, missing, clock and unknown outcomes are separate. Gaps, scope changes and session breaks cannot manufacture a recovery. |
| 193 | Suspend the direct projection immediately on a pending reset or queue overflow. Keep the existing writer, authority lifetime, bounded queue and checkpoint ordering. | A stalled write cannot keep old power visible. An overflow cannot be relabelled as ordinary waiting. Only adjacent reset barriers coalesce. |
| 194 | Refresh on both sides of the ordered reset. Only a fresh qualified same-meter relay can provide standard watts through a gap. | A blocked checkpoint, relay export and direct zero exercise the handover. No relay-derived energy, cross-gap integration or direct-only Flow reading. |
| 195 | Split large same-direction discrepancies by absolute magnitude and count close receipts with a previous pair and no 500 W step. | Both signs, sub-second and exact one-second boundaries, opposing readings and impossible summary partitions. No values are adjusted. |
| 196 | Report numeric return by device and longest completed empty-map return separately from simultaneous readiness. | Two unequal gaps, a partial return, failed polls and high-water protection. The observation times bound the evidence only. No total is invented or rewritten. |
| 197 | Check the first microinverter window as it grows. Reject cached failed rows, inconsistent meter totals, timing holes and diagnostic resets. | The first invalid interval stays incomplete. A different later interval cannot replace it. Native endpoints must match the same inverter and period. |
| 198 | Review across modules, replay outages and compare manifests and package contents. | A synthetic 2,881-point study, 65,536 independently evaluated fallback sequences and 5,765 clock positions passed. |

## Checks and limitations

- Node 22.23.4, the existing locked dependencies and 2,942 passing tests with zero skipped. Lint had zero errors and five pre-existing global timer warnings. The release consistency checks, Homey CLI 4.5.3 verified validation, packaged third-party notice comparison, read-only Modbus plan checks and whitespace checks passed.
- Both manifests, the package and the lockfile were identical to 2.20.3 after normalising version fields. All 12 drivers, 47 triggers, 46 conditions, 26 actions, permissions, Energy definitions and capability IDs were preserved. This comparison does not establish installed preservation.
- Production dependency audit passed. The full audit is blocked by the development-only [minimatch advisory](https://github.com/advisories/GHSA-p9q2-3w37-w9wr). The registry did not offer the patched 11.0.25. An isolated 10.2.6 trial reported other advisories. Neither a downgrade nor a forced ESLint change was applied. Recheck the registry before promotion, then rerun lint compatibility, tests and both audits.
- The strict full-release gate remains closed. No hardware ledger was edited. Clock-based analysis detects an interruption when invoked. It does not start a collector, schedule a restart or reconstruct lost evidence.

## Next validation, after separate approval

1. Verify the exact source and resolve the development audit before release. Preserve the old observer and its evidence. On an authorised non-clean update compare the eight high-water marks, device and Insights identities, settings, Energy roles, saved Flows and startup probe with a fresh baseline.
2. Give the next observer its own run directory and version. Use the optional third argument to `coverageReport(start, samples, clock)` with current epoch milliseconds in `now`, an independently checked `bootAt`, boolean `worker` and `supervisor` checks, and optionally `cutAt`. Verify relaunch and duplicate prevention with a disposable simulated worker before relying on unattended monitoring. A new boot, missing worker or missed slot needs review. Never splice runs.
3. Observe normal use through both time bands and daylight. Review timeouts by stage, rejected fallback reasons, direct versus relay handovers, unevidenced intervals, sustained differences and counter behaviour. Compare the first complete 30-minute generation interval with native readings on the individual microinverter. Keep three-phase, controls and other model gates separate.
