# STREAM 5000 Home Battery · Development 2.7.0

This review build includes the [2.6.0 local display and fallback](STREAM_260_LOCAL_FALLBACK.md).
Keep EcoFlow in Cloud Mode. View only access is enough for the existing optional
local reader. This build adds no Modbus write path, device, settings, permissions,
automatic control or change to Energy accounting. The separate, default-off
cloud reserve request and original STREAM settings actions retain their existing rules.

## Sprint 54 · Offline transport and stop rehearsal

The study is a synthetic peer and an in-memory queue. No battery connection is
made. The Homey package contains only the example results and the practice screen.

1. Keep one operation in flight. Buffer up to one 12-byte request and require an
   explicit end. Compare all bytes with the proposed operation, check the header,
   transaction and permitted register/value combinations, then match the original
   ticket against the pilot's private copy. Never resynchronise or replay a frame.
2. At dispatch recheck the main, group, session, observation, selector, retained
   target, authority and journal. The study cannot confer exclusive ownership on
   real hardware. A third party may act between observation and delivery.
3. A stop can cancel an unsent reduction or renewal. It cannot recall a request
   already handed off. Losing the peer, changing session during dispatch, a partial
   stop or an incomplete reply leaves the run unresolved. Preserve the claim and
   require operator review. No automatic retry or speculative release.
4. A matching reply alone cannot prove that power changed or EcoFlow took over.
   The study checks target, selector, independent power and native recovery again.
   Its synthetic zero-power test is conservative. Real native activity could
   immediately resume. Do not infer a real stop from silence or timeout.

**Repair → Practise a battery Flow** offers 31 examples across charge, discharge
and surplus solar. New cases include a cancelled reduction, a conflicting task,
an incomplete stop and a partial reply. The examples cannot start or stop a battery.

## Sprint 55 · Required before any physical pilot

Hold all real controls. A future pilot requires a separate reviewed implementation,
fresh approval for the exact candidate, target, power, timing, independent native
stop and restoration procedure, and an attended operator. Installing this archive
cannot switch on physical Modbus controls.

- Review the existing read-only charging comparison against its exact installed
  runtime. Record the actual source, model, firmware, main/member scope, time
  alignment, sign, charge/discharge bounds and any invalid fields. A positive
  comparison is evidence for monitoring only. Zero, missing and invalid limits
  cannot authorise a power request. Surplus solar remains blocked on unknown load.
- Verify the native handback mechanism, retained target semantics, fallback when
  communication fails and a stop independent of Homey and its network. Do not
  substitute an echo, a selector position or a nominal heartbeat timeout.
- Check active tasks, owner, reserve coordination, limits, settings, competing
  controllers and preservation before a trial. Never override another controller.
  Any charging trial would be after 23:00 London time with a separately approved
  window. Do not interrupt the existing comparison.
- Record the before/after native state and fresh battery observations from both
  sources. An uncertain stop blocks further attempts. Require explicit review of
  recovery and native settings before making any real control Flow available.

## Sprint 56 · Read-only cards prepared for review

On the existing STREAM 5000 Home Battery, with local monitoring already active,
use these cards for diagnosis. The reader uses the same paired system and the
existing polling cycle. The widget's choice of display source has no effect.

| Card | Behaviour |
| --- | --- |
| When local and cloud readings show opposite directions | Two consecutive pairs with both magnitudes above 5 W in opposite directions. Both timestamps must advance, with gaps below 20 seconds. Two agreeing pairs re-arm the alert. |
| And the difference exceeds a chosen number of watts | Strictly greater absolute difference. The threshold is a whole number from 0 to 100,000 W. |
| Then compare local and cloud power in Advanced Flow | Returns local W, cloud W, signed local minus cloud W and receipt gap in ms. It reads the cache only. |

Use the signed values for this system, positive charging and negative discharging.
For example, local +100 W and cloud −80 W give +180 W. The And card is false
at a threshold of 180 W. Two directions may differ during a real transition.
A disagreement does not identify which source is correct.

Each pair needs a verified direct Modbus reading under 20 seconds old and an
applied system reading under 30 seconds old, received less than five seconds
apart. These are receipt times, not simultaneous sample times. An MQTT reset
requires a new local reading. Missing, unavailable, pending, stale or unpaired
values block evaluation, including an inverted condition. An older queued event
cannot match a replacement sample. No comparing a cloud fallback to itself.

The study also tests proposed events for a blocked request, a requested target,
measured power, stop pending, required intervention and confirmed handback.
These events and the proposed owner, allowed power, charge, discharge, stop,
return and surplus controls are reserved for later review. Homey only registers
the three diagnostic cards above. Do not use them to authorise battery changes.

## Offline checks

Follow AGENTS.md for the locked install, TypeScript, tests, lint, acceptance checks
and Homey verified validation. Run the package guard on both the build and unpacked
archive. The study, request decoder, journal and synthetic events must be absent.
Review [control readiness](STREAM_240_CONTROL_READINESS.md) and the
[earlier simulation limits](STREAM_250_SIMULATION.md) before Sprint 55.
