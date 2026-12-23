# STREAM 5000 Modbus readiness · Development 2.4.0

23 December 2026 · Sprints 36–40

**Decision — hold physical controls.** Review the read-only Development package separately. It has no Modbus write transport. The offline study and the app have different purposes. All control scenarios below use synthetic observations. No credential, household route or real device is needed to run them. Existing reserve requests are separate and remain unchanged.

## Sprint 36 · Stop and acknowledgement

The excluded study in `scripts/stream-5000-control-pilot.cjs` now uses a single exclusive deadline for the first Stop through confirmation. It takes the earlier of the original end and Stop plus 2,000 ms. A second Stop cannot extend it. The final two seconds are reserved for stopping. Observation freshness still applies. Simulated restoration has its own ten-second upper bound after acknowledgement. Both are study assumptions. The deadline for a human intervention and the effect of losing communication still need evidence.

An unsent heartbeat or reduction can be discarded. The previous acknowledged target remains the ownership check. A fresh observation must still confirm the same main, members, selected point and target. A command that might already have gone out is uncertain. The study holds the claim and flags operator intervention. An old callback cannot retry it.

## Sprint 37 · Ownership

`scripts/stream-5000-study-journal.cjs` uses a versioned SQLite schema and an exact digest of group, main and all member claims. It checks each disk study against its original file identity, schema, revision and a separate witness before transitions and dispatch. Samples and timer ticks recheck active claims. Changing a member, replacing a table without its constraints, restoring one older file or losing a claim blocks further progress. A transaction covers the synchronous handoff to the fake channel. It cannot make a database and a device commit atomically.

Use a new disposable study for offline tests. A missing or older journal cannot be used to resume an unresolved session. A failed commit after publication of a witness can intentionally quarantine the study. Simultaneous rollback of both files, independent journals, malicious file replacement and competition from an outside controller remain outside this model. There is no automatic replay or operator override.

## Sprint 38 · Independent observations

`scripts/stream-5000-fake-peer.cjs` accepts a separate battery trace with measurement times, delivery delay and noise. A missing trace entry stays missing. Fixtures without a scripted trace use an idealised plant for simpler tests. Agreement requires distinct, fresh battery measurements with the expected sign and movement. Grid or household power cannot stand in for battery power. A ramp can wait at zero only while both readings show zero. A response, an acknowledgement and a return to native operation are separate observations.

A released simulation needs a clear point and target, native recovery, a fresh stop indication and simultaneous corroborating zero power. A retained target, local disagreement or immediate nonzero native takeover stays under review. The last case could represent normal native activity. It cannot prove handback.

## Sprint 39 · Transport isolation

`scripts/stream-5000-study-channel.cjs` models a single outstanding exchange in memory. The connection callback supplies an opaque ticket. Tests cover every split of a 12-byte reply, malformed and coalesced frames, old sessions, delayed and duplicate callbacks, queued reads, a missing heartbeat and continued delivery of power. The seeded fault study is a separate deterministic exercise.

After verified Homey validation, run `node scripts/check-stream-5000-modbus-package.cjs .homeybuild`. Repeat against an unpacked review archive. The validation workflow checks the first-party package for leaked study code and unexpected imports of the TCP module. It exercises twelve reader paths with a recording fake socket, including grouped-read fallback. Each frame must have the expected identity, transaction, function 03, address and length. No plan can touch the heartbeat. Only the separate explicit target check reads the retained target. Static checks cover first-party code and do not audit the implementation of every dependency. The validation job has no publication step.

## Sprint 40 · Reading the local report

In an approved installation, open **STREAM 5000 Home Battery → Repair → Compare local battery readings**. Leave the optional address empty and choose **Read once**. Expand **What this reading confirms**. The report reuses the same sample. Opening it does not contact another device or submit account Repair. A manual address has no linked report. A member anchor still uses five identity reads, 29 main reads and five closing identity reads. No second battery totals are added.

The report translates each finding in English, Dutch and German. Verified applies only to the named observation. Directional rows require positive battery, port, inverter and meter limits plus positive capacity in that direction. A known zero fails the check. Incomplete readings remain unknown. Positive numbers do not establish usable power. The backup percentage cannot show whether backup is enabled. Scope, model and firmware refer to the main only. Timestamps refer to receipt, with grouped rows showing the latest contributing receipt. The report expires with the comparison 20 seconds after opening the request. Closing or hiding the comparison, starting a new read or changing the address discards it.

## Open gates before a future test

| Evidence | Current assessment | Required next evidence |
| --- | --- | --- |
| Candidate and hardware | Unknown on hardware | Record exact installed archive and protected baseline for the test runtime. |
| Topology | Main can be checked in a linked sample | Reconfirm both identities, roles, model, firmware and the full member set. Exclude other spaces. |
| Timing and sign | Earlier discharge data lacked a stable paired interval | Use separate receipts on either side of the local battery reading. Each must be strictly within five seconds including uncertainty. Reject changes and reused receipts as independent samples. |
| Charge and discharge | Earlier snapshots returned zero bounds | Confirm all bounds in the relevant direction and verify their meaning and stability. A capability alone is insufficient. |
| Load and backup | Unconfirmed | Keep local load out of automatic decisions. Verify backup enablement separately. |
| Ownership | Unknown | Inspect the selector and retained target separately. Check every native task, reserve policy, external coordinator, pending operation and competing writer. |
| Physical response | Unknown | Use independent battery-side evidence. Two views of a shared source count once. |
| Emergency stop and restoration | Unknown | Establish an independent stop and demonstrate safe native recovery on the exact configuration using vendor evidence or a separate rig. Exercise loss of power to the controller and loss of communications. |

[EcoFlow’s Local API guide](https://cdn-fe.ecoflow.com/69dc953de3f384f94257f6a2/20261117/local-api.html) describes stopping the running function when its heartbeat times out. That leaves the hardware state of the retained target, recovery timing, native ownership and the emergency stop path on the linked system unverified.

### Separate proposal for review only

For a later approved date, consider a single attended linked ES21 system using a fixed charging target of 100 W, nominally 23:15–23:16 London time, maximum 60 seconds from start, stopping earlier at 80% SOC. This is a design example. No pilot is scheduled or enabled. Do not use an existing charging schedule as consent or run during an overlapping task. A validated shorter limit takes precedence.

Before approval record the exact current native mode, tasks, reserve, selector and stored target, an independent stop action verified to work with Homey absent, the intervention deadline, and the exact native restoration path. If any remain unknown, defer. Abort for Stop, unexpected direction, a reading outside the qualified envelope, invalid limits, changing ownership, lost attendance, a missing acknowledgement or stale data. Stop must be independently available throughout. An uncertain operation requires operator review with no retry. Confirm the selector and target have cleared, independent power has stopped, and the original native mode, task and reserve state are accounted for. Continuing power needs separate reconciliation. Never infer restoration from a watchdog, disconnected socket or elapsed time.

Solar following, discharging, other models and other topologies require separate evidence. No new authority follows from this document.
