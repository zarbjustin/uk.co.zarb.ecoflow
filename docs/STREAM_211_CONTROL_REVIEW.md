# STREAM 5000 Modbus readiness review — Development 2.11.0

25 December 2026 · candidate/stream-211-readiness · base cb93be8f6feceda638e105e19c6a0aa0a1aa3269

**Ready for source and simulation review. Physical pilot on hold.** No control transport is added. No soak, hardware acceptance or CI result transfers from the base or any earlier version. Leave the 2.9.0 run and 2.10.0 installation plan intact.

## What to review

| Sprint | Delivered | Acceptance boundary |
|---|---|---|
| 86 | Offline power classification and stricter soak receipts | Only direct same-group system pairs with advancing clocks count. Distinguish opposite directions at up to 31 W on both sides from larger disagreements. The 5 W idle band, timing rules, alerts and counters are unchanged. Standby, conversion losses and scope differences remain hypotheses. |
| 87 | Replay of capacity, all eight directional bounds, configured and effective reserve | Positive capacity cannot override a missing or zero bound. Require stable decoded whole watts, explicit matching reserve evidence and consistent firmware. ES21 1.1.7.34 is an observed example only. ES22 and other firmware remain unqualified here. |
| 88 | Two membership snapshots and repeated checks through handback | A changed main, cross-system member, unknown participation or mixed participating families blocks rehearsal. No rerouting or transfer of ownership. |
| 89 | Simulated contention and native changes | Require an unchanged synthetic custom schedule, no active native task, idle coordinator, no pending request, neutral selector and target. Reject another controller, manual intervention, restart or task revision change. Never change a real mode. |
| 90 | Timed stop and recovery trace | Require 21 simulated reads, allow a 300 ms margin before simulated dispatch and check ACK timing. This exercise requires ordered stop, ACK, neutral native readback and independent recovery evidence strictly inside 2,000 ms. A missing step cannot resume a plan. These are synthetic budgets. Physical latency remains unknown. |
| 91 | Settings → Flows, per STREAM 5000 Home Battery | Preview opt-in and simulation eligibility are separate. Physical Modbus commands are disabled. Permission, effective limits, ownership and independent stop are explicitly unknown. No probing or extra polling. |
| 92 | Four existing simulation cards extended | Model a reached target, expiry, conflict, lost local link, no solar surplus, cancellation and a stop without confirmed handback. Check simulated link, exclusivity, surplus and strategy-specific eligibility. Existing card IDs, choices and tokens remain. |
| 93 | Offline failure campaign and release checks | Mutated telemetry and total frames after identity, clock changes, missing and duplicate events, restarts and controller intervention. Study code stays outside the app. |
| 94 | Supervised pilot checklist below | No physical action or authorisation. |

### Simulation review

Use the automated fixtures first. Any later on-device rehearsal requires separate approval. The existing power preview opt-in gates practice. Examples are fictional and short-lived. They do not watch the battery, wait out a requested duration, cancel a real task or verify EcoFlow control. Simulation triggers **can start real downstream Flows**. Use an isolated notification only. Missing evidence must fail even for inverted conditions. A simulated stop, cancellation or expiry must never satisfy confirmed return.

### Evidence review

Use scripts/stream-5000-rehearsal.cjs with synthetic data after compilation. See test/stream5000Rehearsal.test.js for the input contract. No identifiers or watts are emitted. A simulated recovery always returns hold and resume=false.

For scripts/stream-5000-pilot-review.cjs use separately reviewed, sanitised receipts for one acknowledged running Development installation, exact source and archive digests and one system scope. The soak start and at fields represent scheduled endpoints exactly 172,800,000 ms apart. Require firstSlot 0, lastSlot 2880, 2,881 slots, no misses, drift, counter losses or missing counters, plus affirmative fullCoverage, quality.integrityOK, terminalPreserved and availabilityReviewed. Check the original evidence independently before forming this aggregate. The reviewer cannot authenticate self-asserted fields or infer missing coverage. Never manufacture missing endpoint evidence. Hardware gates remain separate even if all 17 rows are recorded.

## Sprint 94 — supervised pilot decision

**Hold. No wattage or time window is approved.**

1. Pin the candidate and obtain separate installation approval. Establish preservation of devices, configuration, Flows, history and counters. Review an uninterrupted exact-runtime soak and the full evidence checklist.
2. Verify both units, firmware, main role, linked participants including any original STREAM units, and an independent measurement of the same system. Resolve positive limits, effective reserve, load and direction. A cloud fallback cannot qualify a local command.
3. Verify local permission separately from ownership. Confirm native mode, tasks, controller, manual overrides, reserve execution, retained target and selector. Any ambiguity blocks the pilot.
4. Establish an independent operator stop and return-to-EcoFlow procedure that remains usable without Homey or the LAN. Obtain hardware-specific evidence for stop latency and loss of communication. A read-only round trip or protocol acknowledgement cannot prove either. If unavailable, keep the pilot blocked.
5. Only after review propose an attended, single-system discharge with exact watts, duration, scheduled boundary, native stop steps and restoration checks for fresh approval. No charge before 23:00 London time. Do not approve a write based on this document.
6. On lost evidence, other-controller activity or uncertain stop, require the separately verified operator procedure. No automatic resume, retry, takeover or silent cloud command. Verify native ownership, neutral target, independent power and preserved counters afterwards.

## Local validation

Node 22, committed lockfile and pinned Homey CLI 4.5.3. All 2,497 tests passed. This includes settings at 320 px in light and dark mode in English, German and Dutch. Lint had five existing timer warnings and no errors. Verified validation, structural release checks, package and notices checks passed. The npm audit returned zero vulnerabilities after two proxy errors. Comparing the generated manifest against the base preserved all 93 cards and all previous dropdown entries.

The additional seeded run (211093) exercised 10,000 simulated failures. 4,412 ended with simulated release and 5,588 required review. These are fixture outcomes, not hardware reliability estimates. No new exact-commit CI, installation, real Flow execution, physical timing test or publication.
