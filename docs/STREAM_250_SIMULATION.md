# STREAM 5000 control rehearsal · 2.5.0

This Development candidate contains a practice screen and read-only Modbus diagnostics. The simulator exercises a main and member offline. The app contains no Modbus write transport, live control card, automatic recovery command or new permission. Existing EcoFlow reserve requests are a separate feature. The 2.4.0 build and the scheduled charging comparison remain separate.

## Try the example in a reviewed build

In **STREAM 5000 Home Battery → Maintenance → Repair → Practise a battery Flow**, choose a scenario and direction. Tick **Run this example only**, then choose **Start practice**. One request covers the example system. Read the example timeline, choose **Stop practice**, then check whether EcoFlow took over. Opening the example makes no request to EcoFlow or Homey. No account submission is needed.

Try **Target still set**. A stop request alone cannot confirm that control has returned. The example ends with an uncertain result. Changing the plan clears permission. Closing or hiding the screen clears the example. Only the example uses these buttons. They cannot stop a real battery.

## What changed

| Sprint | Implementation | Evidence and limits |
| --- | --- | --- |
| 41 | Check the whole simulated charging window against London time before claiming a session and again at handoff. | Begin after 23:00:00. Reserve the last two seconds for stopping and ten additional seconds for observing recovery. Finish strictly before midnight. This conservative simulation policy does not set a household schedule. |
| 42 | The preview names the first required capability or limit that blocks the requested direction. | Missing, invalid, zero and below-request values are distinct. Only approved labels reach Repair or a Flow error. Capability is a 16-bit value, separate from the four directional 32-bit bounds. No extra network reads. |
| 43 | Use fixed examples from the fake peer. Both example power readings share one synthetic source. | The Repair page embeds the results. Tests compare the embedded JSON to regenerated outcomes. This demonstrates decisions using synthetic inputs, without distributing the engineering harness. |
| 44 | Recheck active ownership, both selector and target readings, the linked group and the power evidence immediately before a simulated dispatch. | Recheck the original grant and use the last pre-dispatch power as the baseline. A changed owner requires review. A known owner with withdrawn permission to continue can still stop once after fresh verification. |
| 45 | Exercise the stop deadline, lost requests, lost replies, relinking, restart, retained targets and continuing power. | A new simulation cannot take over a persisted unresolved claim, including through a previously linked member. A stop acknowledgement cannot establish physical recovery. |
| 46 | Demonstrate the When, And and Then decisions in the existing Home Battery Repair view. | No real Flow execution, registration, events, settings or stored approvals. Mobile coverage includes English, Dutch and German. |

## Simulated Flow design

| Stage | Example | Rule for future controls |
| --- | --- | --- |
| When | The user starts a practice run. The example records a request, acknowledgement, measured response and stop outcome separately. | Separate a requested action, confirmed battery response, lost communication and confirmed handback. Acknowledgement alone cannot fire a success event. |
| And | The example checks permission, time, ownership, direction and limits. | Revalidate the entire linked system. Unknown ownership or evidence blocks starting. Never assume 0 W means unlimited. |
| Then | Charge or discharge at 100 W for up to one minute, stopping at 80% or 20% respectively. The reduction scenario goes from 200 W to 100 W in the same direction. | One main, one bounded request. No increases, reversals or automatic retries. A separate Stop needs confirmed ownership. |
| Handback | The example checks a cleared selector and target, native recovery and corroborating power readings. | Keep an uncertain stop under review. Native power may resume immediately, so continuing watts do not establish either a failed or a successful stop. |

The surplus solar example stays blocked because the local consumption measurement is unqualified. See [load and power limit evidence](STREAM_5000_LOCAL_MODBUS.md). Practice watts and timings are illustrative. The offline peer supplies an instantaneous observation that cannot establish atomic control on a real network.

## Upgrade and saved Flows

The **Stop reply timeout** example drops the reply and waits for the simulated deadline. It cannot confirm handback. The separate offline integrity tests also cover replies that arrive after the deadline.

Before an upgrade, check standard and Advanced Flows for **Preview a battery plan** with **Surplus solar** and any downstream preview conditions or triggers. This action returns an error while local consumption is unverified, even if a plausible number arrives. It emits no successful preview event. Allow for error paths in existing automations. The Flow definitions, Solar Energy counters and paired devices are preserved by design. Check them again after installation without running the Flows.

## Reproduce offline

Use Node 22 and the locked dependencies. Run the repository checks in AGENTS.md. The tests compile the source before loading the synthetic study. To review the static examples after compilation, run `node scripts/stream-5000-practice-fixtures.cjs`. After Homey verification, run `node scripts/check-stream-5000-modbus-package.cjs .homeybuild` and repeat against an unpacked review archive.

The package check inspects first-party code, the practice section and twelve reader plans. It does not audit every dependency. The physical gates in [the 2.4.0 checklist](STREAM_240_CONTROL_READINESS.md) remain open. Require separate approval for any installation or hardware test. The scheduled read-only comparison is evidence for monitoring only.
