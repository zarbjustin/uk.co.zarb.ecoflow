# STREAM 5000 · Development 2.7.1 test plan

This is the Sprint 57 offline review of [local fallback](STREAM_260_LOCAL_FALLBACK.md)
and the [2.7.0 diagnostic cards and rehearsal](STREAM_270_CONTROL_REHEARSAL.md).
Sprint 55 physical testing remains separate. Real Modbus commands are absent.
Existing cloud actions retain their previous safeguards.

## Why this version

In 2.7.0 the comparison could show local +100 W and cloud −80 W while
the direction alert never fired. The local reader checked first, then the cloud
report arrived one second later. A test reproduced this for two polls ten
seconds apart. The second pair had a 180 W difference and generated no event.

2.7.1 checks the cached values when each local poll completes and when Homey
has applied a cloud power update. The first complete pair counts once. A
consistent cloud refresh for that local reading cannot add a vote. A conflicting
refresh breaks the partial sequence. A new local reading can wait for a fresh
cloud report when two polls overlap the same report by a few milliseconds.
There is no new timer, write, poll or permission.

A valid pair still requires two independent readings received less than five
seconds apart. Both must exceed 5 W in magnitude and point in opposite
directions for two consecutive pairs to alert. Two new agreements re-arm the
card. Missing power is unknown. The widget can show valid cloud fallback
while the comparison remains unavailable. Never use a disagreement as proof
of a fault or authority to change the battery.

## Reproducible offline checks

After the locked install, run the repository checks in AGENTS.md. The lifecycle
tests exercise both arrival orders, simultaneous updates, three reports per poll,
conflicting reports, reconnect and the 4,999/5,000 ms boundary. The pair
diagnostics suite also checks 162 timing and direction combinations.

The local monitoring regression advances a synthetic clock by 48 hours.
There are 17,280 ten-second intervals and an initial reading. Four failed
reads each suppress one retry tick, leaving 17,277 attempts. The next successful
reading establishes a fresh baseline. The comparison excludes three intervals
per outage, 120 seconds in total. At 360 W the reference records 8,640 Wh
in each direction. The compared intervals contain 8,628 Wh in and 8,640 Wh
out because all four interruptions occur while charging. The test verifies
the same totals on both sides, with no double counting or gap filling.
This is an accelerated software simulation. No physical soak has passed here.

## Order for later hardware validation

1. Finish and review the existing 2.5.1 comparison separately. Check reader
   closure, preservation, stable sample windows, load validity and directional
   bounds. Record unknowns. Do not change its target, repeat it or transfer its
   result to 2.7.1.
2. Review the combined source, existing Flow contracts and separate commit/CI
   decision. Use a reviewed artifact from the exact source under test.
3. Before a separately approved non-clean Development update, verify the
   intended Homey, previous package, recovery compatibility, reserve execution,
   native tasks and fresh telemetry. Take a private baseline of all paired
   identities, capabilities, titles, settings, Energy roles, counters, Insights
   and saved Flows including error branches. Updating restarts app readings for
   every EcoFlow device. Defer if ownership or preservation is uncertain.
4. Read back the same fields and check monotonic counters. Confirm the
   existing aggregate is the only battery Energy writer. Compare system
   readings with the native display when fresh. Check the three cards are
   visible on the correct driver without creating or executing a Flow.
5. With separate approval for an exact-runtime read-only soak, observe
   natural charge, idle, discharge and recovery. Record missed observations,
   restarts, stale data and counter continuity separately. Missing evidence
   remains pending. Do not cause a dropout or change native tasks to test it.
6. Reserve physical charging, discharge, stop and handback for an attended,
   separately approved Sprint 55 plan. No charging pilot before 23:00 London
   time. Require verified ownership, acceptable bounds and an independent
   stop procedure. Neither installing this archive nor a green test suite can
   activate controls or authorise publication.
