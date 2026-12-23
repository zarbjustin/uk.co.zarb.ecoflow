# STREAM 5000 control rehearsal for 2.3.0

23 December 2026 · Sprints 29–33 · Local Development candidate

Based on 2.2.1 commit `6e346ef383002a38b58e5d9e1c520e8e724fe0e5`. The scheduled 2.2.0 installation is independent. This source review grants no hardware, store or control approval.

## What changes on the existing Home Battery

The existing STREAM 5000 Home Battery has two new sections in Repair. No new device, pairing, account submission, setting or Flow is needed.

* **Practise stopping a battery plan** runs locally in the page. The example has one main unit and one member. Choose a direction and a normal stop, a lost connection or a conflicting task. The example runs for up to a minute and can be stopped early. A separate check shows what evidence would be required for handback. All readings and times here are fictional. The scripted exercise cannot start, stop or verify a real battery. Closing the section clears its history.
* **Check the Modbus target** makes one explicit read on the existing linked system. Opening the page performs no inspection. With local read access already available it shows the point number and signed stored target. A nonzero target can persist when the point reads zero. Neither field establishes actual power, consent or the identity of a controller. When either changes during the check, the result is unavailable. No target is cleared by this tool.

The read uses function 03 only. On the verified main it brackets two independent target reads with the point and firmware and checks role and group on both sides. A member anchor also follows existing linked-device checks. The main plan has 11 requests including serial verification. The point is an unsigned word at offset `0x1610` and the target a signed watt value at `0x1611` in the [EcoFlow schema](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/blob/main/custom_components/ha_ecoflow_official/registers_schema.py). The app never reads a heartbeat. The diagnostic declines concurrent reads, allows one attempt per ten seconds per Repair session and discards results at 15 seconds or on closure. Existing monitoring, the 29-request power preview, Energy and saved Flow definitions are unchanged. Preview cards always remain calculations.

Both Repair readouts honour the earlier of Homey's remaining validity and 15 seconds from the original tap. With a 7.8-second read and a 0.2-second round trip outside Homey, the result remains visible for at most seven seconds. The device read time counts once. A late reply cannot revive an expired result.

## Offline study

The simulator, SQLite journal and test peer are in `scripts/`, excluded from the app. No production component accepts these operations. All thresholds and simulated signs below are engineering assumptions.

| Sprint | Behaviour covered |
| --- | --- |
| 29 | Timer and observation order, cancellation, hard expiry, delayed acknowledgements, wall-clock divergence and suspension. Stop takes priority in the last two seconds. An unsent request can be cancelled. One already in flight may take effect. An uncertain result blocks the study for manual review. |
| 30 | A target echo, independent change, tolerance and restoration are distinct. The study rejects targets below 20 W, an indistinguishable baseline and overlapping reduction bands. It requires movement greater than 1 W towards the target and a reading within 10%. No extra time is granted for a nonzero ramp. The initial zero wait is strictly under ten seconds. |
| 31 | An explicit private study database records intent before dispatch. A transaction claims the group, main and each member. The binding includes role, account revision, firmware, model, link, owner and session. A token and revision protect each transition. Only verified handback frees the claims. Reopening the same study never replays work or clears unresolved trials. |
| 32 | The fake peer separates a queued request from one in flight. It can accept a request and drop its reply, retain or clear a target, miss a heartbeat on an open connection, disconnect or fail to resume native control. Widget, Repair and Flow reads cannot queue ahead of a stop in this model. No Energy data is emitted. |
| 33 | The localised practice view covers the linked pair, direction, stop level, power, duration, expiry, stop and uncertainty. The simulator separately requires affirmative absence of conflicts with schedules, reserves and a coordinator. Charging starts only after 23:00 London time, at whole-second resolution. Midnight cannot create or extend permission. |

A real device may behave differently. The [Local API guide](https://cdn-fe.ecoflow.com/69dc953de3f384f94257f6a2/20261117/local-api.html) describes heartbeat expiry. The simulation also exercises a retained target and continued power. Neither a closed socket nor a timer proves physical stop. The conservative simulated handback requires a later clear point and target, an independent zero reading, physical stop and confirmed native restoration. A real native controller might immediately resume nonzero power. This remains a qualification question.

Use the same study database after interruption. A missing or invalid database blocks reopening. Creating a different database creates an independent synthetic study. This mechanism does not provide fencing between real controllers or across hardware resets. A future writer would need its own validated durable storage, channel binding, independent watchdog and manual recovery procedure. No real write path or new live Flow action is included.

## Reproduce

Use Node 22 with the committed lockfile and Playwright Chromium. Follow AGENTS.md for full checks. After compilation run:

```sh
node --test test/stream5000{Study,Practice,PowerPreview,LocalSupport,Lifecycle}.test.js
node scripts/stream-5000-fault-study.cjs
```

Seed 23033 covers 10,000 synthetic trials across 16 scenarios. 4,476 reached confirmed simulated handback and 5,524 remained blocked as expected. These include 1,845 deliberately dropped replies and 6,242 stops with queued reads. The checks reject duplicated operations, false handback, automatic replay and stale authorisation. The device harness separately verifies unchanged Energy values, counters, settings, store and Flow notifications. Five interrupted child processes cover both sides of target and stop replies.

## Open before Sprint 34

* Verify the exact installed runtime and preservation separately. Compare both linked ES21s in View only against the native system, including identity, role, firmware, limits, grid, SOC, power direction and timing. Resolve the earlier power mismatch and load plausibility before any solar-following trial. Never sum a member echo.
* Check the actual target read and mobile rendering after separate installation approval for a candidate containing these changes. Treat missing fields as unknown. Do not change connection mode, local permission or scheduled tasks to manufacture a pass.
* Before any attended trial, obtain separate approval for the exact hardware, version, direction, power, stop level, time window, manual stop and recovery procedure. Charging only after 23:00 Europe/London. Do not assume firmware-specific release, retained-target behaviour, timing or physical direction. There is no live writer in this build.
* Independent CI, live device behaviour, linked role mapping, runtime interruption and physical acceptance remain open. No ES22, three-phase or public control readiness follows from the replay.
