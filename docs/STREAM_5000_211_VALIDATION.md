# STREAM 5000 Home Battery · 2.1.1 validation

**Review candidate only.** This document grants no authority to change a Homey, start an update, run a Flow or alter EcoFlow settings. The separate 2.1.0 schedule and its fixed observation period take precedence. Data from another release, app, model or role cannot close these gates.

## Before an approved hardware window

1. Record the exact source, successful validation run, runtime fingerprint, archive SHA-256 and target. Check the archive independently against a second clean build. Require fresh approval for that archive. The update briefly interrupts the entire integration.
2. Confirm no maintenance, daylight interval or soak would be disrupted. Review prior attempt markers, current installation and recovery material. Require a known compatible rollback package and check storage compatibility. A rollback needs a separate decision. Never retry an uncertain installation.
3. Take a fresh private baseline of the installed version, identities, device roles, names, capability IDs and titles, settings, opt-ins, confirmed main, linked membership and existing Energy inclusions. Capture each cumulative counter, sampled Insights history and identifiers, standard and Advanced Flow definitions, battery modes, existing tasks where visible and coordinator status. Require a settled checkpoint, no active writer, pending operation or lease conflict, and sustained natural non-charging. Defer on uncertainty. Never change settings to satisfy a check.

## Preservation before local checks

After a separately approved non-clean Development update, verify the running version, availability, restart behaviour and every baseline item. Distinguish normal counter accumulation from resets, missing history or startup jumps. Check the existing Solar, Dual CT, secondary meter and battery Energy roles. No pairing, conversion or new Energy source. Preserve the local widget opt-in exactly. If upgrading from before 2.1.0, the only expected new option is the disabled local reader. Verify existing Flows retain their definitions. Stop on drift and retain private evidence.

## Native checks on the same candidate

| Check | Evidence to collect | What must remain separate |
| --- | --- | --- |
| System overview | Open the [overview](STREAM_5000_SYSTEM_OVERVIEW.md) in Repair without submitting account credentials. Compare the native main, operating mode, backup state and level, discharge floor, charge ceiling and grid limits at the same time. | A zero level can be valid. An enabled limit does not establish actual export. |
| Home Battery conditions | Inspect the two And cards in the picker without saving or running a Flow. Under separate approval, evaluate supported states and inversion safely. Missing or conflicting evidence must halt evaluation. | Reserve level differs from current SOC. Picker visibility alone proves no runtime result. |
| Local support | Use only existing or separately approved supervised View only access. Check each already paired Unit Monitor independently and record model, firmware, role and supported fields. | No service advertisement means discovery is unresolved. Never assume a permission, reuse a guessed address or sign off a member using its main. |
| Grid and battery limits | Use the [one-off check](STREAM_5000_LOCAL_MODBUS.md). Compare physical grid status, available W, battery caps, cutoffs, reserve percentage, meter-point limits and grid-port limits. Confirm expiry, missing-field handling and layout. | Keep available, configured and measured power distinct. Leave a missing native counterpart unverified. Never induce an outage. |
| Live widget | If already enabled or separately approved, check source and age, signed W, SOC and zeros. Confirm one main, no duplicate contribution and stable counters. Observe naturally occurring loss, fallback, new endpoint and recovery. | With the widget disabled, verify it stays off. Neither local observations nor the offline cloud V3 checker change accounting. |
| Normal use | Track at least 48 hours on the exact candidate for each claimed scope. Report actual coverage, gaps, native comparisons and counter continuity. | No backfill, inherited pass, forced reconnect or battery task. ES21 and ES22, unit and aggregate, single and three phase require separate evidence. |

Restore only explicitly approved temporary access at the end of a supervised window and verify its original state. Record actual observations, unknowns and criteria still open. Use the [monitoring RC](STREAM_5000_MONITORING_RC.md) and [acceptance ledger](STREAM_5000_MONITORING_ACCEPTANCE.json). Keep raw data and private identifiers outside Git.
