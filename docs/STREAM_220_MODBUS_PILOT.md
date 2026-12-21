# STREAM 2.2.0 Development review

21 December 2026 · Sprints 19–24 · Preview and offline control study

This candidate is based on the 2.1.4 source tree `e41b46205b1822a4819b97de613d45150d7ee096`. It adds an on-demand preview on the existing STREAM 5000 Home Battery and three optional Flow cards. The app only reads Modbus. A separate engineering simulation exercises the proposed control sequence entirely in memory. The archive excludes that simulation. No hardware or store acceptance is claimed.

## 19 · What the protocol establishes

The [EcoFlow Local API](https://cdn-fe.ecoflow.com/69dc953de3f384f94257f6a2/20261117/local-api.html), [official Home Assistant register schema](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/blob/main/custom_components/ha_ecoflow_official/registers_schema.py) (reviewed blob `8c63395c66970fc4747add271f3f403099e4eb94`) and [control points](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/blob/main/custom_components/ha_ecoflow_official/const.py) are the reference. Decimal addresses include the 40001 base. The schema covers ES21 and ES22. Each model, firmware and role needs its own hardware result.

| Register | Meaning under review | Use in this candidate |
| --- | --- | --- |
| 40608 | Keepalive, unsigned 16-bit | Simulation only |
| 42049 | Fault count | Require zero on the main |
| 45633–45648 | Four pairs of unsigned 32-bit power limits | Check battery, property meter, inverter and grid port in the requested direction |
| 45649 | Control point, unsigned 16-bit | Require zero at both ends of the preview. Selection and release are simulated only |
| 45650 | Battery target in signed watts | Simulation only |

EcoFlow describes the current function stopping when the 60-second heartbeat requirement is missed. [One AC 5000 field report](https://www.p1meter.nl/ecoflow-stream-ac-5000-aansturen-met-homey/) describes a retained target. This conflict remains unresolved. The [community integration](https://homey.app/en-us/app/com.local.ecoflowstream/test/) offers useful examples of user actions. Its options cannot confirm release on a different unit. Local Mode, enabling Modbus and granting write permission are separate choices. This app changes none of them.

## 20 · Simulated commands

`scripts/stream-5000-control-pilot.cjs` constructs a single proposed FC06 frame at a time and has no socket or live caller. Only signed non-zero battery requests, battery selection, release and keepalive are modelled. Charge positive and discharge negative are hypotheses for the battery point. Staging a target before selection, the order of selection and heartbeat, and clearing the target on release all require independent verification. Never infer release from 0 W. Grid following, hold, reserve, schedule, inverter and meter control are excluded.

The study requires a synthetic permission, confirmed direction, confirmed manual recovery path, model and firmware match, main role, exclusive owner, linked group, session and fixed end. It checks every echo, re-reads before selection and requires independent power direction and magnitude. Only a reduction can change an observed request. The end time cannot move. A simulated 20-second heartbeat depends on continuing fresh observations. These are test design choices, not vendor timing guarantees.

## 21 · Stops and uncertainty

A confirmed owner with fresh evidence can request release on manual stop, expiry, fault, lost grid, changed limits or wrong power. An unknown acknowledgement, missing observation, changed owner or replaced link halts the simulation for operator review. No retries or automatic takeover. Release requires a further independent observation of cleared point and target, physical stop and restoration in the native app. Both possible outcomes of missing the heartbeat keep the group blocked. The shared test journal models restart with retained state. It is an in-memory map and cannot guarantee recovery after a real Homey power failure. A durable, exclusive record of intent and unresolved sessions must precede any live writer.

## 22 · Review on an existing Home Battery

After a separately authorised installation and local read access, open the existing STREAM 5000 Home Battery's Repair panel and expand **Preview a battery plan**. Opening the panel performs no preview. One tap on **Check plan** requests a fresh comparison. Example for a synthetic 42% system with sufficient limits — 100 W for five minutes to 80% gives a maximum of 9 Wh rounded up. The estimate assumes constant power and excludes losses. Repair neither emits a Flow event nor saves a plan.

The Flow setting **Allow power preview Flows** defaults to off. Preview Flows also require the existing local monitor and a current binding. One Flow can use **Preview a battery plan**. Another can use **A Flow calculated a battery preview**, check **A current preview meets a power threshold** and display a notification. Use separate notification-only Flows for any approved validation. These cards report a calculation. They never request power, arm a future command or convert an existing Flow to a live action. A later control would need distinct cards and fresh permission.

The new fixed read plan uses 29 FC03 requests on the main, including paired identity, main role, group, firmware, fault count, limits, SOC and point. A member anchor needs separate checks before and after. Never sum the replies. The existing eight-second session budget applies. Accept a main sample spanning at most five seconds. Expire at 15 seconds from the start of the main read, sooner on invalidation. The panel also deducts transit time. Missing evidence rejects a threshold condition even when inverted. Each aggregate accepts at most one request per ten seconds and queues none. No new timer polls for previews. There is no cloud fallback, change to accounts, counters, Energy, capabilities or existing card definitions.

## 23 · Solar and tariffs

Whole watts from 1 to 500 and durations from 1 to 30 minutes are bounds for estimates. Charge stops must exceed current SOC and stay within the ceiling. Discharge stops must be below SOC and respect the higher of floor and reserve. Available power and all four applicable limits must be readable and positive. Surplus solar is capped by measured export and generation left after demand and existing charging. It leaves 50 W unallocated. Missing or implausible solar readings and battery discharge cannot qualify. Load and power signs remain unverified on site. Avoid relying on the estimate as evidence of energy delivered.

For a cost comparison, use the existing tariff margin condition with current prices in the same units, efficiency and a minimum margin. The isolated study additionally checks that a supplied price window covers the whole charge. The app does not fetch prices or guarantee the tariff lasts. No autonomous scheduling.

## 24 · Regression and acceptance

Run the full project checks in AGENTS.md. Focused coverage lives in `test/stream5000PowerPreview.test.js`, `test/stream5000LocalSupport.test.js`, `test/stream5000Lifecycle.test.js`, `test/appLifecycle.test.js` and `test/releaseBoundaries.test.js`. Check the exact read addresses, malformed replies, conflicts and restart quarantine, delayed or inverted conditions, price and surplus boundaries, mobile rendering in all three languages, identity changes and absence of the pilot in the archive.

## Next review · No physical approval implied

1. Keep the existing 2.1.4 soak independent. Review its conclusion, the exact proposed archive and a compatible rollback package. Require fresh approval and a private preservation baseline before any Development install. Compare device identities, settings, counters, Insights history, saved Flows, Energy roles and startup after a non-clean update.
2. With separately approved View only access, compare the linked main and member identity, firmware, group, SOC, grid direction, power and limits with native readings during natural operation. The earlier view-only trial found a power discrepancy and questionable load. Reconcile these and check actual latency before relying on surplus. Record unsupported fields. Never change limits to force a result.
3. Hold physical writes until there is a verified independent stop, restoration sequence, trustworthy command ownership across restart, confirmed register semantics and a bounded test design with an independent observer. Any hardware trial needs a separately reviewed writer, exact approved power, duration, end time, operator attendance and explicit stop and restoration instructions. Never disconnect a running household battery to simulate a failure. Separate ES22 and three-phase evidence remains necessary.
