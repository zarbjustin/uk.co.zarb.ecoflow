# STREAM 5000 local Modbus monitoring

## Local follow-up · Consumption and power limits

EcoFlow lists consumption at 40519 as a two-word float in watts. On the linked system studied, the main returned out-of-range consumption during both charging and discharging. The retained diagnostics classify these values as above 100 kW. They do not contain the original words, so the reason remains open. Keep the [published register layout](https://cdn-fe.ecoflow.com/69dc953de3f384f94257f6a2/20261117/local-api.html) and the existing range checks.

- **Check local support** reports a rejected load by category. A plausible value, including zero, remains unverified. Only the diagnostic status and reason leave the reader for this field.
- **Surplus solar** requires verified consumption. While 40519 remains unqualified, a local surplus preview cannot create a plan, refresh a cached result or trigger a preview Flow. Existing fixed charge and discharge previews still require their own checks. PV monitoring and Homey Energy accounting are unchanged.
- **Grid and battery limits** shows what the battery reports for charge and discharge capability (45121–45122). An unsigned 16-bit capability of 65535 is invalid. The power limits are separate 32-bit values. The reader preserves real zeroes and leaves missing values unknown.
- **Compare local battery readings** explains when all eight limits report zero alongside active local battery power (above 5 W in magnitude). Charging and discharging have both been observed with zero limits. Never substitute the capability values for these limits or assume zero means unlimited. A missing or zero bound blocks plans in that direction.

The next evidence needed is the manufacturer's interpretation of 40519 and of zero limits when no external control point is selected. No alternate decoding, extra reads or device changes are introduced here.

## Development 2.4.0 · Read-only comparison checks

The linked Repair comparison adds **What this reading confirms** in English, Dutch and German. It uses existing register receipts and asks for no further access. Positive limits and an idle selector do not grant control. See [Sprints 36–40, software evidence and outstanding hardware checks](STREAM_240_CONTROL_READINESS.md).

## Sprint 35 · Interpreting a changing reading

The source update applies to **STREAM 5000 Home Battery → Repair → Compare local battery readings → Read once**. It keeps the existing register sequence and takes no additional network samples. The published channels and installed 2.3.1 are separate from this update.

- The receipt gap tells you whether a reading arrived earlier or later than the local register. The app compares the existing Homey and Developer API caches before and after a linked check. It shows the final value and withholds the difference and sign warning if the value changed against a fresh earlier observation, the timestamp regressed or the gap reached five seconds. A repeated receipt keeps its original time. An absent final value stays absent.
- A single fresh receipt or a reused reading within the five-second limit can still show a difference in Repair. This gives context only. For hardware validation, use two-sided observations. Require a Homey receipt definitely before and another definitely after the local battery receipt. Include age rounding and response time in the five-second bound and withhold a stable comparison if any readings in that interval disagree. Multiple polls of one receipt do not establish two observations.
- Local consumption can be unsupported, unavailable, negative, non-finite, above the supported range or awaiting verification. Even a plausible reading remains outside the live load and Energy paths. No guessed sign, offset or scaling is applied.
- Read **charge and discharge capability** separately from the battery limits. The summary checks all eight battery, meter, inverter and grid-port limits. It distinguishes partial coverage, all zero, mixed and all positive. Even positive limits alone cannot establish how much power is usable. Preserve the independent backup, floor and power-preview safeguards.

The linked validation checks member identity, role and group before and after reading the main unit. Firmware and system power in this sequence belong to the main unit. The separate member firmware and individual battery power require their own evidence.

## Sprint 34 · One linked-system comparison

This source change follows the 2.3.0 rehearsal. It needs a separate installation and hardware check.

On the existing **STREAM 5000 Home Battery**, open **Repair → Compare local battery readings**. Leave the address empty and tap **Read once**. Homey uses the existing system association and local discovery. The check needs Modbus TCP with at least View only access. It does not save a setting, start the local widget, submit account repair or change the battery.

- For a device paired through a member, Homey checks the member, reads the main once, then verifies the member again. The successful path uses three connections and 5 + 29 + 5 holding-register reads. A main paired directly needs only its own 29 reads. The one-off comparison includes two checks of the control point selector. It never reads a power target or writes to the battery. Run pack and firmware support diagnostics separately.
- A changed pairing, group, role, main or active binding cancels the comparison. An explicit IP still checks the paired unit directly on port 502. It cannot establish the system link. Keep the separate solar interval and energy counter checks distinct.
- **Δ** is the other source minus the signed local value. The one-off comparison shows a difference and checks for opposite signs only with receipt times less than five seconds apart for that field. Other sources can provide context for up to 30 seconds. A pending Homey update, earlier connection or missing local receipt cannot establish a match. The live widget retains its own timing and sign convention. Neither receipt proves when the hardware measured the value.
- A lost reply releases the comparison controls after ten seconds. The result clears 20 seconds after the tap, or sooner when closed or hidden. Opening the panel alone starts no read.

### Reading the result

The [EcoFlow Local API register table](https://cdn-fe.ecoflow.com/69dc953de3f384f94257f6a2/20261117/local-api.html) distinguishes these system values.

| Reading | Interpretation |
| --- | --- |
| Battery W, 40525 | Signed floating point. Positive is charging. Homey derives the app feed from incoming and outgoing energy flows in one report. A different sampling instant or calculation may give a different result. Keep the measured values unchanged. |
| Consumption W, 40519 | Local load remains unqualified. The panel distinguishes an unsupported register, an unavailable response, an invalid value and a plausible value awaiting verification. No local load is inferred or added to Energy. |
| Charge and discharge capability, 45121 and 45122 | These separate fields are in **Grid and battery limits**. They cannot substitute for a missing or zero limit. |
| Eight power limits, 45633 to 45647 in steps of two | Battery, property meter, inverter and grid port. Report all eight as zero only with all eight valid receipts. Zero does not establish usable power. Preview checks still require positive bounds for the requested direction. |
| Backup reserve, 40536 | This is a ratio. A value of 100% cannot establish that backup is enabled. Compare with the separate discharge floor at 48705 and ceiling at 48706. Inverted bounds are invalid. Do not bypass the conservative reserve check. |

### Remaining hardware evidence

After approval of an exact Development archive and preservation checks, compare on an existing linked ES21 system in natural idle and discharge. Use a normal scheduled charging interval after 23:00 for the charging comparison. Record receipt gaps, the local load status, native system battery watts and direction, backup enablement if visible, floor, and separately reported capability and limit fields. Keep an absent native field unverified. Use a separate support check only if a specific identity or firmware question remains. Do not change a mode, reserve or task to obtain evidence. ES22 and physical power control require their own validation.

## Features shared by 2.1.0 and 2.1.1

Start from an **existing** STREAM 5000 Home Battery, 5000 Unit Monitor or legacy AC 5000 monitor. Open **Repair → Check local Modbus support**. Leave the separate account login and confirmation alone. No pairing, new device or migration is needed.

1. In EcoFlow, check **Third-Party Control → Modbus TCP**. The check is for owners who already use this feature. View-only permission suffices. Leave **Cloud/Local Connection Mode** unchanged. Switching to Local Mode can interrupt cloud reporting and history.
2. Leave the address blank for discovery on Homey’s network. If needed, supply the verified private IPv4 address of that exact paired unit on port 502. The check also accepts the port advertised by an automatically discovered service. It never saves the address.
3. Select **Check once**. The check first verifies the unit’s serial number. If you have a linked system, open each existing Unit Monitor separately to compare device support. A member may have no local endpoint.
4. A main unit with matching role and group at both checks can show system readings. A member can show its own pack data. **Readable** means the device returned a plausible response, with the value withheld for identity privacy or system scope. Never add the system figures from two units together.

EcoFlow lists [app 6.18.0 or later and system firmware 1.1.7.28 or later](https://forum.ecoflow.com/post/2130863516698513409) for STREAM 5000 and STREAM AC 5000. See [EcoFlow UK’s explanation of the separate connection and permission settings](https://www.ecoflow.com/uk/blog/ecoflow-app-local-mode). Cloud package metadata cannot prove local support. No firmware version substitutes for a verified response.

## Optional live display

See [2.6.0 source selection and energy comparison](STREAM_260_LOCAL_FALLBACK.md)
for field expiry, recovery and counter checks in the Development candidate.

This feature is off by default. It is separate from the one-off checks and from reserve requests. It requires Homey to discover the battery on the local network. A manual address used for a one-off check is never retained or reused.

1. For an existing **STREAM 5000 Home Battery**, use **Advanced settings → Prefer local readings (read only)**. The setting is available only on the system device. Save it separately from any reserve request option. The initial verification must succeed. No change to Cloud/Local Connection Mode is needed.
2. Select that Home Battery in **STREAM Energy Flow**. The battery value is labelled with its source. When local watts are available the widget shows power in, out or zero. Solar, home load and grid have separate source labels. When comparable, the footer shows the cloud battery reading.
3. **Repair → Live system readings** shows the source and receipt age of each available value. The app feed is the existing cloud telemetry. Developer API readings come from previous system lookups. Opening this panel reads only the display cache. No login or account repair is necessary.
4. Turn the Home Battery option off to stop polling and return to the original widget. No re-pair or reset is needed. Homey never changes EcoFlow permissions.

### Scope and failure behaviour

- Homey must find exactly one matching private service for each selected endpoint. The service identity and the serial read directly from the device must agree. The main must report a valid and stable group and main role. An aggregate anchored on a member can use one **already paired** main Unit Monitor. Initial selection requires the existing account lookup or a uniquely verified Solar device to identify that main. The member is checked before and after each main reading. Member system values are never included.
- Homey retains a private binding to the account revision, paired device, main and linked group. It does not retain an IP, plaintext group or last local watts in this feature. An identity, role or group conflict blocks the live view. Verify the installation before switching the option off and back on. No silent reassignment.
- A successful cycle reads the fixed identity, role, group, system SOC, battery, grid and solar registers. It rechecks role and group. A member verification reads only identity, role and group. Each cycle has an eight-second deadline. The normal interval is ten seconds, increasing to 20, 40 and 60 seconds on successive connection failures. Concurrent requests for the same unit are excluded. Teardown cancels pending work.
- A failed cycle withdraws the local sample. Missing fields fall back individually to available system telemetry, including one verified Solar reading for PV, then cached Developer API values. Local values expire after 20 seconds and other values after 30 seconds. Invalid, future or missing readings are unavailable. Zero is a reading. These limits apply only to this view and measure receipt time.
- The existing devices, Homey Energy, counters, Insights, existing automation triggers and actions, availability, estimated runtime and Dual CT data sources do not consume the local projection. An unavailable device remains unavailable even if the separate diagram has direct readings. No Modbus writes, heartbeat, control register reads, additional cloud polling or endpoint scanning.

In 2.1.2, [two new Flow cards](STREAM_212_FLOW_ALERTS.md) can check local reader availability and individual field freshness. Local watts do not drive charging alerts or replace system readings in existing Flows.

### Interpreting battery power

A short ES21 comparison showed a small positive local reading alongside a larger positive cloud reading. System grid import minus household load agreed with the reported system flow in the sampled no-solar interval. These readings may share an underlying calculation. There is no independent measurement of stored energy or cell current. Do not apply a fixed offset or assume a constant conversion loss. A four-unit system percentage cannot be reconstructed from just two pack percentages.

Repair shows local minus cloud when the battery readings arrived within ten seconds of each other. The widget shows the corresponding cloud reference and flags opposite signs. The cloud label uses the app's existing threshold, above +5 W for charging or below −5 W for discharging. This describes reported system flow. No new cell-charging claim is made. Direct household load at 40519 failed plausibility checks during the trial, so the live view omits that register entirely. The one-off check still rejects out-of-range replies.

## Compare energy counters

Use the existing **STREAM 5000 Home Battery → Repair → Compare energy counters**. This is separate from account login and the optional widget. It requires discovery of the existing main battery and, for an aggregate paired through a member, that member as well. The same identity and membership checks apply. An enabled widget's saved binding must match. Starting a comparison with the widget off does not create a binding.

1. With View only access already available, select **Take first reading**. Leave this screen open. The check reads the six lifetime totals listed below, with role, group and main firmware checks around the reads. Only the main supplies totals. A member may confirm the group. No counter is polled in the background.
2. Select **Compare now** after one to 31 minutes. Aim for 30 minutes during ordinary use. The results show changes in Wh for each direction. Homey shows the change in its published capability. From power shows the change in its unrounded integral. EcoFlow minus Homey compares the two reported changes. Other local counters are context only. Never add them to a Solar device or treat them as independent proof of the property meter.
3. Read the intervals and largest receipt time difference before interpreting a discrepancy. Up to ten seconds of endpoint skew is allowed. Register spacing describes the smallest adjacent stored number at this level. It does not establish transmission cadence or measurement accuracy. A stationary counter cannot establish agreement. A decrease might be a reset or delayed data. No negative increment or implausible jump is applied.
4. A reconnect, missed integration time, failed projection, stale power, new main, group, account or firmware change invalidates the relevant comparison. Only the first sample is held in memory in this Repair session. An early or busy check may be retried within the window. Closing Repair ends the session. Two endpoints cannot exclude an intervening reset that subsequently caught up.

### Accounting decision

Keep the existing power integration for Homey Energy. The documented lifetime counter and the Homey installation can start at different times. A short ES21 trial showed differing origins and no visible change in the native charge total during low positive system power. It did not establish accuracy or a reset policy. Neither replacing the displayed balance nor adding a native increment to already integrated energy is safe. The comparison never writes a balance, fills downtime, updates persisted readings or changes the source of Flow cards.

Before considering an accounting change, compare both directions over longer natural intervals, including idle, against an independently qualified reference. Establish update cadence, rounding, direction, source boundaries, restart continuity and reset behaviour on each firmware and model. A future migration would need an explicit per-direction handover that preserves the existing balance and assigns each interval to at most one source. No such migration is enabled here.

## Grid and battery limits in Sprint 7

This panel is included in the 2.1.1 candidate. The separate 2.1.0 archive excludes it.

In a build that includes Sprint 7, open **STREAM 5000 Home Battery → Maintenance → Repair → Grid and battery limits**. Choose **Check readings** for one local snapshot. The network needs to advertise the required units and Modbus TCP needs at least View only access. There is no need to submit the account form or enable the live widget. No device is added. Opening the panel alone does nothing on the network.

Read the first section as the main unit's view of its grid connection and how many watts it can currently accept or supply. For actual signed battery power use live readings. For stored charge use SOC. An off-grid report does not by itself establish a utility outage, internet failure or EcoFlow connection mode. The backup percentage alone cannot establish whether backup is enabled.

The [EcoFlow Local API register catalogue](https://cdn-fe.ecoflow.com/69dc953de3f384f94257f6a2/20261117/local-api.html) and [official Home Assistant schema](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/blob/main/custom_components/ha_ecoflow_official/registers_schema.py) list these distinct values. The dedicated check uses the following decimal wire addresses with function 03. It reads each value separately.

| Reading in display order | Address | Interpretation |
| --- | --- | --- |
| Grid connection | 49217 | Unsigned 16-bit enum, 0 off grid, 1 on grid. Other values are invalid. |
| Available charging and discharging power | 45121, 45122 | Unsigned 16-bit W. All bits set is withheld. |
| Battery charge and discharge limits | 45633, 45635 | Unsigned 32-bit W. The app rejects values above its 100 kW sanity bound. |
| Discharge floor and charge ceiling | 48705, 48706 | Unsigned 16-bit %, 0–100. Reject both if the floor exceeds the ceiling. |
| Backup reserve level | 40536 | Unsigned 16-bit %, 0–100. Zero is valid. |
| Grid port input and output limits | 45647, 45645 | Unsigned 32-bit W. Output has the lower address. |
| Property meter import and export limits | 45637, 45639 | Unsigned 32-bit W. Import has the lower address. |

The two connection points stay separate. The electrical relationship between them and the native app's labels still needs verification. No change to any ceiling, reserve, task, target, mode or permission is sent. The new plan excludes command, target, heartbeat and feed-in mode registers. It leaves existing support, widget, quick comparison, counter and daylight read plans unchanged.

- One tap has a shared eight-second read budget. The main receives 19 requests including paired identity and checks of role, group and firmware before and after the measurements. A member anchor must match a separately paired main and be verified in the same group on both sides. A member never supplies the displayed values. Another in-progress read by the same widget or comparison session prevents a second check.
- Each missing, unsupported or implausible field has its own status. A protocol error, scope conflict, firmware change or interrupted sequence discards the snapshot. A new check clears the prior values. Closing or hiding the screen removes them. The display expires 20 seconds from the tap, including transit time. No automatic refresh, subscription, store, new Flow, Energy contribution or cloud fallback is involved.
- Before broader use, compare main-unit firmware, connectivity, available watts and each limit against the native app during normal operation. Keep ES21 and ES22 evidence separate. Record a missing native counterpart as unverified. Never change a limit or disconnect the grid to provoke a reading. If a member lacks discovery, keep the scope check and record the gap.

## Read scope

Uses the [EcoFlow Local API](https://cdn-fe.ecoflow.com/69dc953de3f384f94257f6a2/20261117/local-api.html) and [EcoFlow’s register catalogue](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/blob/main/custom_components/ha_ecoflow_official/registers_schema.py). Numbers below are decimal start addresses on the wire, including the 40001 base. Unit ID 1, function 03, high word and byte first. The catalogue combines products. Availability, timing, scale and physical meaning must be checked on each model.

| Scope | Start addresses | Interpretation |
| --- | --- | --- |
| Device identity | 40004 | Eight words. Exact paired serial required before any other read. Never returned to the panel. |
| Local firmware | 40012 | Four version components in a 32-bit word. |
| Role and group | 44098, 44101 | Checked before and after the readings. No raw group identifier leaves the reader. |
| System watts | 40519, 40521, 40523, 40525 | Consumption, grid (+ import), solar, battery (+ charging). System battery power alone cannot establish cell charging or per-unit power. |
| System SOC | 40527 | 0–100%, including zero. |
| System energy | 42161, 42177, 42225, 42241, 42257, 44609 | Import, export, battery charged, battery discharged, solar generation and home consumption in kWh. Origins and reset behaviour remain unverified. |
| Device packs | 42081, 42082–42084 | Online count and up to three pack charge levels. Pack slots are separate from linked devices. |
| Device PV | 48453, 48455, 48457, 48459 | ES21 only in this check. A zero reading does not prove panels are fitted. |

The original **Check local Modbus support** diagnostic uses a single connection, with up to 25 requests on ES21 or 21 on ES22 within eight seconds. No scan, background polling, retry, heartbeat or Modbus write. No Homey capabilities, Energy sources, counters, settings, Insights, Flows or credentials are updated. A missing address is isolated from adjacent readings. A rejected value, invalid float, unfinished request, busy reply and failed identity are distinct. Malformed responses discard the check. Nothing is silently replaced with zero.

## Sprint 8 recovery and API compatibility

These changes are in the 2.1.1 candidate. Follow the [hardware checklist](STREAM_5000_211_VALIDATION.md) for a future approved validation. The separate 2.1.0 package excludes them.

### Two different switches

- EcoFlow controls its own Modbus TCP service under **Third-Party Control**. Its [Modbus setup guide](https://www.ecoflow.com/nl/blog/home-assistant) describes **View only** and **View and control**. View only is sufficient for this integration. The [connection mode](https://www.ecoflow.com/uk/blog/ecoflow-app-local-mode) is separate. Neither the local register catalogue nor the reviewed cloud reference provided a documented permission switch for Homey.
- Homey's **Prefer local readings (read only)** starts or stops the existing Home Battery reader. Switching it off cancels an active poll and releases ownership. It cannot disable EcoFlow's network service. No part of this reader sends a Modbus write, including when the battery allows control. A discovery failure cannot tell us which permission the owner chose.

### Recovery and polling

On startup the reader waits for the saved main to appear in Homey's driver registry. It never picks another main. Only one poller per main can run in a Homey instance. A member anchor still needs its own identity and group checked on both sides of every sample. The reader resolves the address and port from discovery on each connection. Loss of service, a missing driver or an incomplete scope reply discards the sample and backs off. Positive evidence of a mismatched identity, group, role or ambiguous main stops the reader and releases its timer. Never infer zero or a grid outage from silence.

The normal ten-second cycle reads grid, PV, battery power and SOC together from 40521 through 40527. Each value is validated separately. The main uses six FC03 requests instead of nine, and a member-anchored cycle uses 16 instead of 19. These are synthetic protocol counts, not measured hardware performance. A rejected range (exception 2 or 3) falls back to the four original fields once within the same connection and eight-second budget. The session then uses individual reads. Busy, timeout, disconnect and malformed frames never trigger this fallback. The dedicated support, limits, counter, daylight and comparison plans are unchanged. No new background settings reads.

### Cloud boundary

The existing signed quota path still requires a valid flat system SOC and both checks of the current main. For its comparison display, the app can also read individual power fields under a nested system report. Conflicting versions are withheld. Never use a pack reading in place of a system reading.

EcoFlow's [Cloud V3 reference](https://cdn-fe.ecoflow.com/69dc953de3f384f94257f6a2/20261117/cloud-api.html) describes a per-device telemetry snapshot, which can be historical for an offline device. It recommends at least 30 seconds between reads and describes telemetry refreshes up to a minute apart. The separate offline fixture checker in `scripts/stream5000-v3-compatibility.mjs` requires the expected serial, explicit online flag, UTC device timestamp and age below 30 seconds. It has no HTTP client and is excluded from the app. Neither account eligibility nor equivalence to linked-system telemetry has been established. No endpoint migration or new permissions.

## Sprint 11 in 2.1.3

The [Sprint 11 replay and validation plan](STREAM_5000_SPRINT_11.md) covers changed discovery results, lost saved associations, clock corrections and a Homey counter write that fails then recovers. The optional Solar comparison also checks discovery before recording an endpoint. A comparison with an interrupted tile update now reports a gap even if the displayed balance has caught up. The next clean interval can be compared normally.

## Evidence still needed

- On a consenting installation with view access, compare the exact unit’s advertised endpoint, wire firmware, role and group stability with the native app. Check each endpoint independently. Record only sanitised field availability.
- Compare system SOC and signed watts during naturally occurring import, export, charging and idle. Compare counter **changes** over equal time windows. Record gaps, group changes and firmware separately. Keep mixed-generation, ES22 and three-phase evidence independent.
- On the exact installed candidate, verify native Homey discovery, opt-in, the widget and Repair panel, timeout and natural recovery, switch-off and preservation of existing counters. Do not force device silence or change tasks to manufacture an observation. Keep Energy migration separate until counter continuity, firmware behaviour and source boundaries are qualified. Never use system grid power to qualify direct Dual CT readings.
