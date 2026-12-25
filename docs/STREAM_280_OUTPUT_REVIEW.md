# STREAM 2.8.0 review · Sprints 58–63

24 December 2026 · Local candidate based on 2.7.1 at e2841825dfe3c0eb0d2b807001b72a0bbedc0d01.
Modbus remains read-only. No new driver, permissions, polling schedule,
Energy contributor, Flow card, battery command or store release.

## 58 · Reading battery power

The Energy Flow widget previously rounded ±0.4 W to zero while showing
opposing directions. It also showed 104 W and 101 W as the same 0.10 kW.
The live comparison now uses watts on both lines. The main number is a
magnitude. The cloud comparison is signed. Nonzero readings up to and
including 5 W are labelled near idle. Real zero is preserved.

| Evidence | Display | Advanced Flow |
| --- | --- | --- |
| Two independent receipts under 5 seconds apart | Compare in W | Local minus applied cloud, with both raw values and receipt gap |
| 5 to 10 seconds apart, inclusive | Show timing, withhold opposition warning | Timing error |
| More than 10 seconds apart | No comparison | Timing error if both are still fresh |
| Only developer-report fallback available as a reference | Display only | No applied cloud pair |
| MQTT session changed | Retain valid local power and await a new local poll | No comparison across sessions |
| One or both sources missing or expired | Omit missing values | Explain which source is missing, never substitute zero |

Local expiry is 20 seconds and the display's cloud limit is 30 seconds.
Each field expires separately. The opposite direction alert still requires
two distinct consecutive pairs, both magnitudes above 5 W, then two
agreements to re-arm. These are receipt times. Physical sampling may differ.
Repair's explicit one-off source table retains its labelled **source minus
local** convention. Live comparisons and Flow tags use **local minus cloud**.

The boundary matrix exercised 43,681 combinations, with 5,929 valid pairs
and 7,865 wider display comparisons. These are test counts. Chromium tested
the live widget and Repair in English, German and Dutch at 280 px. A browser
test cannot verify a particular phone or physical battery.

## 59 · Assess measurement coverage

Run the excluded tool with a sanitised projection on standard input after
the TypeScript build. Never feed it raw diagnostics, identifiers or private
credentials. Use one run per linked system, delivery session, operating
state and measurement point. Use a distinct numeric epoch for each scope.
Comparing a system meter against a single battery is invalid.

```sh
node scripts/stream-5000-accuracy.cjs < projected-study.json
```

An example with invented relative receipt times in milliseconds follows.

```json
{
  "study": "accuracy", "expectedEpoch": 1, "scope": "linked-system",
  "reference": "homey-applied",
  "local": [{"at":10000,"watts":104,"epoch":1}],
  "remote": [{"at":9000,"watts":101,"epoch":1},{"at":11000,"watts":101,"epoch":1}]
}
```

Use a separate run for developer-report. The optional uncertaintyMs field
extends the possible receipt time backwards. Local observations need two
independent, unchanged remote observations strictly before and after them.
Both worst-case gaps must be less than 5 seconds. The offline review also
checks surrounding readings in that window. A change can rule out a
comparison even when the two nearest values agree. Uncertainty, intervening
changes, conflicting duplicates or reused endpoints cannot establish
stability. Averages, ranges and maximum receipt gaps are available separately
for charge and discharge. Compare counts against observed by direction.
Empty groups have null metrics. This tool cannot establish instrument
accuracy or a calibration offset.

## 60 · Energy accounting

The tests use synthetic reports through the actual application code with
stand-ins for Homey storage, broker and capability calls.

- Original STREAM native counter rollback, fractional floors, daily history,
  restart and projection retry are covered separately from 5000 estimates.
- The 5000 comparison uses an independent one-hour reference crossing
  midnight. It yields 500 Wh in and 250 Wh out. Local readings cannot write
  Energy counters. No gap is integrated across a missed observation.
- The linked Solar replay uses one member via two reporters across midnight,
  a failed projection and expiry. It yields 6.25 Wh exactly once.
- Single-phase CT1 splits the zero crossing into two triangles. Import reaches
  1.5 Wh and export 2.5 Wh including the next direct interval. The intervening
  relay and disconnected CT2 contribute no energy. The tile rounds to whole
  Wh while the checkpoint retains precision. Independent tests cover excluded
  meters and three-phase netting. No three-phase hardware result is inferred.
- The driver, capability, Insights and Flow definitions are unchanged. Physical
  Homey Energy charts, history retention and mobile rendering need their own
  exact-runtime checks before acceptance.

## 61 · Missing data and recovery

Repair reports missed usable local observations separately from unmatched
intervals. The latter give duration by cause, including skew, repeated
receipts, session changes, rollback, gaps and incomplete coverage. A missing
local reading has no known duration. The study is in memory for the active
monitor and does not rewrite counters or persist user data.

The same offline tool also accepts a soak projection, with expectedEpoch,
expectedSlots and rows. Each slot is zero-based. Each row includes slot,
epoch, now, reference (homey-applied) and optional local and cloud points
with numeric at and value. All times use one relative millisecond clock.
Supply only direct local and independently applied cloud readings. Derive
slots from the original schedule and keep missing slots missing. An absent,
duplicate, out-of-scope, stale, reused or unprovable sample cannot pass.
The one-minute replay accounts for 2,880 expected slots including ten
explicit rejection cases. One-minute sampling cannot exclude shorter
interruptions. No existing collector or scheduled job needs changing.

## 62 · Timing and eligibility

Run `node scripts/stream-5000-confirmation.cjs` after building. The study uses
the package verifier's in-memory socket to count real reader requests, then
replays simulated elapsed times with the fake peer. The short path checks the
identity, group, firmware, selector and retained target of an existing owner.
It cannot grant permission to start, extend or change power. Full eligibility
checks still need current evidence for both endpoints.

| Simulated stop profile | Requests | Missed / 63 | Latest timely ack | Worst budget needed |
| --- | ---: | ---: | ---: | ---: |
| Main, full plus target | 40 | 45 | 1,600 ms | 8,600 ms |
| Main, target only | 11 | 12 | 1,975 ms | 2,800 ms |
| Linked, full plus target | 60 | 46 | 1,900 ms | 12,600 ms |
| Linked, target only | 21 | 28 | 1,975 ms | 4,800 ms |

The grid combines setup of 0, 100 or 300 ms, 10, 25, 50, 75, 100, 150 or
200 ms per read and an acknowledgement delay of 25, 100 or 300 ms. It
models aggregate setup. It does not measure network latency. Linked reads
retain a five-request member check on each side of each main reader. A reply
at or beyond 2,000 ms is late. An acknowledgement alone cannot confirm a stop.
The model is intentionally separate from the hardware path and ships no
control commands. All 12,500 synthetic directional limit combinations keep
physical eligibility on hold, including positive bounds. A zero never means
unlimited.

## 63 · Recovery and decision

The offline rehearsal covers lost replies, peer or session replacement,
clock reversal, retained targets, incomplete handback, resumed nonzero native
power, meter evidence loss and competing owners. Ambiguous stops retain
their claim and require operator review. No retry, replay or ownership
transfer occurs. Crash and journal recovery tests also cover restart.
The simulation only allows charging after 23:00 London time, with the whole
window including return to native operation before midnight.

**Hold Sprint 55C and full release.** Verify firmware-specific zero bounds,
effective backup, participant scope, control ownership, independent
battery-side feedback, a stop independent of Homey and the network, and the
retained-target and native handback behaviour. The shorter confirmation
path still misses deadlines. A separate review and explicit approval would
be needed before any physical control test. Keep the existing comparison
and conditional monitoring on their original runtime. Review actual evidence
separately, including elapsed time, direction, missed observations, coverage,
counters and preservation. No prior soak transfers to this candidate.
