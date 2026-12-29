# EcoFlow STREAM 2.20.0 for Homey Pro

29 December 2026 · Local review candidate · Homey Apps SDK v3

This candidate combines the [2.18.0 monitoring work](STREAM_218_REVIEW.md), [2.19.0 measurements](STREAM_219_MEASUREMENTS.md) and Sprints 167–170. The [control and rollout review](STREAM_220_RELEASE_REVIEW.md) covers the offline part of Sprints 171–174. No physical pilot, store release or Homey upgrade has been performed for this candidate.

## Where to start

Refresh System Overview in the existing app settings. Expand **Flow examples for your devices**. The eight examples cover cheap electricity, overnight charging, runtime, sustained solar surplus, direct CT1 reporting, EV headroom, local recovery and competing controllers. Each identifies a real Homey card and checks its source at refresh. The user still supplies their own tags, thresholds and conditions. Start with a notification. Opening this page never creates or executes a Flow.

| Additional card since 2.18.0 | Homey device | What the user gets |
| --- | --- | --- |
| unit_compare_pv | Compatible unit monitor | A comparison of two owner-confirmed matching PV inputs. Check shading before drawing conclusions |
| meter_inspect_ct2 | Dual CT | A reading for a declared circuit role with direction checked. Does not add a second Energy contributor |
| battery_plan_interval | Original or 5000 Home Battery | Advanced Flow estimate of demand, usable and delivered battery energy, shortfall, price and forecast coverage |
| battery_plan_shortfall | Same Home Battery | Whether its most recent valid estimate has a positive shortfall. An expired or unknown estimate fails even for an inverted condition |
| stream_5000_window_activity | STREAM 5000 Home Battery | A mismatch or a subsequent recovery in observed direction within a reported Custom window |
| meter_peak_preview | Dual CT | A dry run of an extra household load with a reason and a bounded validity period |

## 167 • Plan one tariff interval

At the price change, use Unix seconds for both endpoints. Start at the current time or no more than 30 seconds ago. End in the future, at most 24 hours from the start. Use 1–900 seconds of validity from the start. Absolute times account for repeated and missing local hours. Refresh the estimate after any change to its inputs. The current price and average demand are assumed constant over the interval.

Supply the import and export prices separately in GBP, pence, EUR or cents per kWh. Signed prices are supported. Export is reported separately and is never deducted from import cost. Supply one calibrated forecast for the entire verified linked Solar system or select no PV and enter zero. Avoid using a panel total in addition to a system total. This app cannot validate the accuracy of a forecast supplied by a Flow.

Example with no PV. A 650 W average over three hours needs 1.95 kWh. If fresh usable energy above reserve is 1.50 kWh, applying 90% efficiency once gives 1.35 kWh. The 0.60 kWh gap costs £0.15 at 25 p/kWh. This is a forecast. No generated kWh or billing counters change.

Only the last valid estimate for the selected battery is available in memory. A failed replacement, changed usable energy, lost reporter, changed Solar membership, conflicting tile, expired reading or restart can invalidate it. Use the returned action tags for a specific calculation. A shared condition reads the latest applicable snapshot on that device.

## 168 • Compare the clock window with measured direction

A fresh Custom task is compared with battery power received inside the same window. Positive is charging and negative is discharge for both target and observed watts. Matching direction does not mean matching magnitude. Overlap, a zero target, an unknown time zone and incomplete data are distinct from a sustained mismatch. The task clock does not prove recurrence, calendar day, controller ownership or the cause of a difference.

A two-minute discrepancy needs advancing measurements less than 30 seconds apart. The first recovery requires a later match on the same continuous timeline. Reconnection, a changed task or reporter and stale evidence break the sequence. A settings refresh cannot advance the timer or send an alert. No native task, mode or reserve changes.

## 169 • Preview additional household demand

Use only a fresh direct CT1 reading and a timestamped controller status. Priority is valid for 1–30 seconds. Readings must align within five seconds. Replayed, expired, incomplete and competing inputs cannot recommend a load. A busy report holds the preview until its validity ends. Clear means a simulation may be evaluated. It does not grant ownership. Account for an existing car or downstream circuit once. Export never increases the import budget. The calculation cannot start an appliance.

## 170 • Validation and outstanding evidence

The 2.20.0 full candidate fingerprint is 1357ba84bcdae752ffd7ff595bdc6221f0000ac64422d8e623953600a1b0fe79. The 2.19.0 checkpoint is 376d65e1cf15f8cc957444a35d5bc2bc174b17bc6fbeafb05f7f1ae50566bb68. Both local worktrees are cumulative changes based on dabb068d0eb813df910caacef0f7bb622af1c160. Review the 2.20.0 patch on its own.

- Locked dependencies, Node 22.23.4, Homey CLI 4.5.3 verified and release consistency. All 2,865 tests passed, with five existing lint warnings about global timers and no errors.
- Browser fixtures covered English, Dutch and German at 320 px dark and 980 px light. They checked the eight examples, a long device name, safe display text, no overflow, no unexpected API calls and the example shortfall.
- Preserve the 12 driver definitions, all 113 prior card definitions and the existing permissions. No new public API or active Modbus control.
- Automatic pack checks and unattended grid or pack alerts remain deferred pending a measured reader budget and firmware evidence. The health check remains on demand. Direct CT1 report loss cannot demonstrate a power cut.
- Strict hardware release checks remain pending, including exact-runtime preservation, Energy, native comparisons, model and role coverage, real three-phase observation, daylight and a new soak. No remote CI was run on this uncommitted source.
