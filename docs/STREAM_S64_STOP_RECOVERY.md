# Sprint 64 — How long can a stop take?

24 December 2026 · Offline study on top of [2.8.0](https://github.com/zarbjustin/uk.co.zarb.ecoflow/commit/4ba6033b8b10eb5c6731f59603224aeaab848197).
The [2.8.0 CI run](https://github.com/zarbjustin/uk.co.zarb.ecoflow/actions/runs/51657720253) covers the parent only.
The new study lives in scripts and test. Neither ships with the Homey app.
There is no hardware transport or real stop command in this study.

**Decision — keep Modbus monitoring read-only.** Shorter checks alone did
little for timely acknowledgement. They also increased the number of times
a simulated command could take effect without a timely reply. An operator
needs a way to establish control independently of the app and network.

## Timing

The linked study keeps five member reads on either side of the main
observation. In the alternative model two adjacent values, the controller
selector and retained power target, arrive together twice. The model checks
every response in order against the expected scope and value. A missing,
partial, reordered or conflicting response ends the attempt. There is no
retry, fallback to a different read plan, or deadline extension. Device
support for this grouping is unknown.

Each row uses the same 63 combinations of setup (0, 100, 300 ms), read
(10, 25, 50, 75, 100, 150, 200 ms) and reply delay (25, 100, 300 ms).
The total must be strictly less than 2,000 ms, including the reply.
These are synthetic stress cases with equal weighting. They cannot predict
a household failure rate. An acknowledgement still needs separate evidence
of recovery.

| Reads | Reserved reply time | Timely replies | Withheld before dispatch | Late after dispatch | Total needing intervention |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 21 | 0 ms | 35 | 27 | 1 | 28 |
| 19 | 0 ms | 36 | 24 | 3 | 27 |
| 21 | 300 ms | 33 | 30 | 0 | 30 |
| 19 | 300 ms | 33 | 30 | 0 | 30 |

The 300 ms margin was selected in advance to cover the largest modelled
reply delay. It adds three withheld attempts to the 21-read plan and six
to the 19-read plan. A withheld stop still requires intervention. Slower
replies than the assumed margin can still be late. With 300 ms of setup and
300 ms of reply time, the largest uniform read duration is 66 ms for 21
reads and 73 ms for 19. The absolute deadline also applies to partial
responses, processing and suspension.

## Recovery

The original synthetic pilot could clear its claim when a zero reading
taken before native handback arrived afterwards. Both battery readings now
have to be sampled at or after confirmation of handback. This applies to
the original fixtures as well as the stricter rehearsal.

The independent rehearsal in the new tests requires a separate scripted
battery meter, plus a native observation identifying the system, main,
members, native operating mode, task revision, reserve and operator access.
It pins the original settings. Two fresh observations in a new, stable
native ownership interval must agree, with at least 500 ms between the
last sample of the first observation and the second native check. The first
witness never extends the original 10-second recovery budget. Recovery is
reported only after the journal records the release. If that write fails, the
claim stays locked and the operator must review the stop. Zero power is
a conservative study criterion. Nonzero native activity remains unresolved
even when legitimate operation is plausible.

If a stop reply is lost, a separate operator evidence check can compare
two fresh native and battery observations without consulting the simulated
connection. Even matching evidence leaves the claim locked for review,
including across restart. A late command could still arrive. A real source
for every field, an independent stop path and a safe physical procedure
are unverified. The native ownership interval is a synthetic label.

## Reproduction and next decision

With the locked dependencies and compiled app, run the following offline.

    node --test test/stream5000StopStudy.test.js test/stream5000IndependentMeter.test.js
    node scripts/stream-5000-stop-study.cjs
    node scripts/stream-5000-fault-study.cjs

The separately seeded 10,000-case study exercised the legacy simulation
with the corrected timestamp guard. It ended with 4,476 released claims
and 5,524 held for review. These totals do not measure the stricter
two-observation rehearsal or real hardware.

Next, inspect the approved read-only comparison for existing per-read
timings, gaps and scope evidence. Mark missing data unknown. A read-only
run cannot establish write acknowledgement latency or independent handback.
Do not shorten either membership check or assume the 300 ms margin holds.
Keep Sprint 55C blocked pending effective limits, backup, linked participant
scope, ownership, retained targets, independent battery measurement and
independent stop evidence. Any physical pilot needs separate review and
approval.
