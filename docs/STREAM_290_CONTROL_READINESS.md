# STREAM 5000 control readiness for Development 2.9.0

24 December 2026 · Sprints 72–78 · Local candidate based on `21e6f244a470381785086449aa2e8b73322308c2`

**Decision — hold physical controls.** This candidate adds diagnostic explanations and four opt-in Flow cards that use fictional scenarios. There is no new command transport, pilot permission, extra polling, public API or change of Energy source. Existing reserve functions retain their own restrictions. Nothing in this review enables them.

## What changed

| Sprint | Behaviour and evidence |
| --- | --- |
| 72 | `lib/stream5000Authority.ts` separates capability from four directional limits per side in the existing comparison. The Home Battery account screen distinguishes zero from missing values. A stored backup percentage does not establish effective reserve. ES21 1.1.7.34 is an observed profile only. Other firmware stays unqualified for controls. |
| 73 | `scripts/stream-5000-participant-study.cjs` compares two synthetic membership snapshots, up to five seconds apart. It checks main identity, roles, system, revision and participation across STREAM generations. It rejects incomplete or duplicate records and changes after relinking. A matching count cannot establish participation. |
| 74 | `scripts/stream-5000-stop-jitter.cjs` varies setup, response costs and pauses within the existing 21-read stop model. It checks the clock and reserves 300 ms before the two-second deadline. The model agreed with the earlier study on 63 uniform examples. In 2,520 artificial cases 882 replies were timely, 126 were late and 1,512 attempts were withheld. These counts do not estimate real failure rates. |
| 75 | The offline ownership study checks controller session, mode, task revision, coordinator, target, control point, pending actions, freshness and independent stop. Changed scope, another controller or uncertain ownership blocks rehearsal. Recovery tests cover intervening restarts and a retained target. |
| 76 | `lib/stream5000Simulation.ts` adds a WHEN, an IF and two THEN cards to the existing STREAM 5000 Home Battery. Registration, lifecycle and opt-in checks are in `app.ts` and `lib/Stream5000UnitDevice.ts`. English, German and Dutch text and the composed manifest are included. All 89 previous Flow contracts are retained. |
| 77 | Seven simulated days cover 60,480 ten-second intervals, source changes, true zero, invalid or missing data and 14 gaps in the counter comparison. Additional tests cover 32 MQTT reconnects. The 10,000 synthetic faults at seed 29078 ended with 4,429 simulated releases and 5,571 cases requiring review. |
| 78 | `scripts/stream-5000-pilot-review.cjs` evaluates 17 separate evidence checks against an exact acknowledged Development delivery and system scope. Earlier runtime data and simulations cannot be substituted. Even a complete set of receipts cannot switch on control. |

## Using the examples after a separately approved installation

The default is off. An operator would need to opt into **Allow power preview Flows**. For an initial test, isolate the example trigger from all existing automations. Display its text in a test notification only. A simulated event can run any real action connected to that Flow.

* The plan action models charge, discharge or surplus solar at an integer 1–500 W for 1–30 minutes. The fictional solar case has 200 W spare with a 50 W buffer. Minutes describe the example. No countdown or battery job starts.
* The return action models confirmed or lost handback. It cannot cancel an actual task.
* The event reports ready, interrupted, restored or unknown. Its only tag is labelled example text. The condition checks readiness, native control, capacity or reserve in the example.
* Results belong to one device and generation. They expire after 15 seconds. Repeated requests inside ten seconds and concurrent calls are rejected. Unknown or expired evidence cannot satisfy an inverted condition. A settings change or teardown clears the result.

## Validation boundary

Node 22 and the committed lockfile were used. All 2,462 tests passed. Homey CLI 4.5.3 verified validation, the structural release checks, packaged reader checks and the dependency audit passed. The audit returned zero vulnerabilities on retry. Lint reported five existing timer warnings in two unchanged files and zero errors. Another 252 combinations were checked directly against the extracted archive. The separate observer passed 12 offline tests.

The full release gate stays open. Native evidence, firmware-specific authority, scope, stop and loss-of-connection recovery require their own review. A different runtime cannot supply the 48 hours. No exact-commit CI, installation, physical pilot or publication was performed for this candidate.
