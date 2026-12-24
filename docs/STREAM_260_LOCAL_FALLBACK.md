# STREAM 5000 local readings with cloud fallback

2.6.0 is a Development candidate for offline review. It builds on 2.5.1 at
`4d1155e3efa42ec4d8bb2eba80c489dd1ab9004b`. No installation or hardware acceptance is implied.

## Sprint 51 · Choose the source in Homey

Leave EcoFlow in **Cloud Mode**. Homey's preference works alongside EcoFlow's
separate **Third-Party Control → Modbus TCP** service. View only access is enough.
The app does not change either setting.

On the existing **STREAM 5000 Home Battery**, the two Advanced settings have their
original IDs and defaults. There is no device migration or new Energy contributor.

| Prefer local readings (read only) | Always use cloud readings in the Energy Flow widget | Result |
| --- | --- | --- |
| Off | Either | Original cloud display. No background local polling. |
| On | Off | Fresh local readings first. Each missing value falls back independently. |
| On | On | Original cloud display. Local health checks and local status Flows can continue. |

The first option requires verification of the paired system and local discovery.
The widget labels battery power, charge level, grid power, solar power and household
consumption. Household consumption stays on the trusted cloud path. Local register
40519 remains unqualified. An unknown value is shown as a dash. A real zero stays zero.
Local battery power is signed system power. It cannot confirm individual cell charging.

## Sprint 52 · Handle interruptions

- Use one existing poller for the verified main. Keep the same account, paired anchor,
  main and group checks. A linked member can verify membership without adding watts.
  A changed identity or conflicting main blocks the view pending verification.
- Expire local values at 20 seconds and display fallback candidates at 30 seconds,
  measured from receipt. Prefer existing verified system Solar for fallback PV,
  then the app report and the cached Developer API reading. Never sum those feeds.
- Use the original deadlines even if the dashboard response is delayed. As each
  reading expires, select the next still valid value. A missing or invalid reading
  cannot revive. A failed request or changed selection clears the previous display.
- After a failed local read, clear the local sample. Existing retries back off to
  20, 40 and then 60 seconds. A normal poll runs every 10 seconds. Opening the
  widget or the live section of Repair never starts another Modbus read.
- **Repair → Live system readings** shows the widget preference, current sources,
  last contact, local attempts, recoveries and retry timing. A recovery means
  a valid local poll after an interruption or an expired contact. A single field
  may still be absent. Local freshness conditions never pass using cloud data.

## Sprint 53 · Check energy continuity

Only the existing Home Battery updates its charged and discharged Homey counters.
During a local monitoring session, Repair compares separate estimates for power
in and out with the changes to that device's unrounded energy integral. Both
published counter values must agree with the integral to their displayed precision.
No estimates are added to Homey Energy, backfilled, persisted or used for commands.
An outage can still leave a gap in Homey totals. The separate **Compare energy
counters** action checks native lifetime registers on demand.

The comparison uses consecutive verified local battery receipts less than 20 seconds
apart. It integrates the later signed watts over the interval, with separate Wh for
each direction. A failed or missing battery sample, clock reversal or long gap breaks
the comparison. A new monitoring session starts from zero with no old baseline.

Homey endpoints must each be less than five seconds from the corresponding local
receipt, with positive intervals under 20 seconds in the same cloud delivery session.
The overlap must cover more than half of both intervals. Only uninterrupted coverage
with plausible, non-decreasing totals qualifies. An intervening skip, failed counter
projection or gap disqualifies that interval. Unmatched local estimates remain
separate on cloud return. The panel shows both durations so differing sample
windows are visible. These are diagnostic bounds, not an accuracy guarantee.

## Later hardware review

After separate approval and preservation checks, use an existing paired system.
Compare its native readings with the labelled widget and Repair during normal activity.
Check for a single Energy contributor, stable counters, saved Flows, Insights and
unchanged battery settings. Observe natural interruptions and return if they occur.
Record unobserved states as pending. Do not create a network failure or alter charging
for this check. A different runtime's comparison cannot certify this build.
