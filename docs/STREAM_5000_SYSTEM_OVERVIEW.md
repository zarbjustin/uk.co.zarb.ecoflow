# STREAM 5000 Home Battery system overview

The 2.1.1 review candidate combines Sprints 6–8. The separate 2.1.0 package excludes this work. See the [hardware checklist](STREAM_5000_211_VALIDATION.md).

## How to use it in a build with Sprint 6

Open **STREAM 5000 Home Battery → Maintenance → Repair → System overview**. Opening the panel requests a settings snapshot. The account form is separate. No login submission, re-pairing, reserve request, local monitoring, Modbus access or change of operating mode is involved.

The panel uses the existing EcoFlow developer API credentials. It shows operating mode, backup reserve switch and level, discharge floor and charge ceiling, grid input and output limits, the feed-in limit switch and the state of the optional local widget readings. An aggregate paired through a member needs a matching, active main Unit Monitor to show the additional limits from app telemetry. A missing field stays unknown. Conflicts are labelled. Ages refer to receipt by Homey at the time of the check. A cloud receipt alone cannot establish the physical measurement time.

An enabled reserve can be 0%. Battery SOC is a separate reading. A grid power limit is a configured ceiling. For actual export, use a fresh meter reading. Local widget status describes Homey's optional reader. It cannot identify EcoFlow's native connection mode.

## Flow conditions

Both additions are **And** cards filtered to `stream_5000_system`. They require recent, verified main-unit API readings.

| Condition | Behaviour |
| --- | --- |
| Grid feed-in limit is enabled | Checks the limit switch. Explicit false is valid. Unknown or expired data stops evaluation, including inversion. |
| Backup reserve is at least a chosen percentage | Checks an enabled reserve against a whole number from 0 to 100. Equality passes. Disabled, missing or conflicting reserve evidence stops evaluation, including inversion. |

The existing reported mode and reserve-enabled cards retain their original IDs, arguments and subscription-based behaviour. No trigger, action or permission was added.

## Engineering notes

- `lib/stream5000Overview.ts` resolves the paired unit to its current main, reads that main's quota and repeats the resolution. Requests share a result per aggregate for at most 30 seconds from the start, including failed attempts. No background polling. A fresh request has a five-second budget.
- `app.ts`, `lib/appApi.ts` and `lib/Stream5000UnitDevice.ts` isolate the lookup by account and delivery session. Conflicting recent main evidence, a reconnect or removal blocks reuse. `lib/stream5000Configuration.ts` tags observations for comparison without changing existing consumers.
- The panel is in `drivers/stream_5000_system/repair/app_account_repair.html`. Collapsing, hiding, expiry or failure clears readings. A delayed response cannot refill a retired view.
- Tests cover the projection, real driver with simulated SDK, Flow routing and browser interactions in `test/stream5000Overview.test.js`, `test/stream5000Lifecycle.test.js`, `test/appLifecycle.test.js` and `test/appAuthRepairWorkflow.test.js`.
- [EcoFlow's STREAM 5000 developer page](https://developer-eu.ecoflow.com/us/document/PP3?id=2115695633708867585) describes the public fields. API-only modes retain their own names. For comparison with app telemetry, self-consumption, AI and scheduled operation are treated as compatible with self-powered, Intelligent Mode+ and Custom respectively. Confirm these correspondences across models and firmware before using them for further automation.

## Outstanding validation

A future separately approved candidate needs preservation checks, real mobile rendering and main/member comparisons. Check both states of the feed-in switch when naturally observed and reserve level versus actual SOC. Physical ES21 and ES22 acceptance is still open. No write, Flow execution, install or publication is implied.
