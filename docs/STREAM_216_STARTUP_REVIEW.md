# Cumulative energy during startup

25 December 2026 · Source review only · Based on 2.16.0 at `78e8f3ad945102a17cbfe72b3657f9c5c11f5020`

## What the previous updates establish

Two independent non-clean updates each had one successful device read in 40 that returned no usable total for any of eight counters. Both gaps occurred at the third observation. All eight were present at the fourth observation about three seconds later. None fell below its previous high. The gap duration between observations is unknown.

The previous collector resolved all five driver roles and saved only the eight values and time. Serialisation made an absent counter, undefined value, null and non-finite number indistinguishable. Some last-update times still predated the installation after the gap. This is consistent with temporary loss of visibility. It cannot prove which layer was responsible, that the app attempted to clear the totals or that no energy was missed between samples.

## Fixes reproduced offline

- The original Smart Meter, microinverter and STREAM 5000 Home Battery could leave a saved counter blank following a rejected first SDK write while no new power arrived. The existing serial maintenance jobs can now restore known totals without a power report. The meter checks every 30 seconds. The microinverter and battery use their existing 60-second checks. An unresponsive SDK can delay recovery. No timer, cloud read, new subscription or generated power sample is added.
- The battery could subsequently overwrite a higher Homey total. Apply the same higher-floor rule used at startup, retaining whole-Wh rounding tolerance. Break any open integration interval on correction and require a fresh anchor before adding Wh. An active comparison spanning that correction has a gap.
- The original meter and microinverter unnecessarily rewrote matching rounded totals during startup. Retain fractional Wh in the checkpoint and leave matching visible values alone.
- Recovery leaves unknown ownership and protected history alone. The maintenance path requires evidence for a zero. Recovery does not mark live power as fresh or declare the device online.
- The Dual CT and STREAM 5000 Solar already have their own refresh and accounting paths. No alternate writer was added to either.

These fixes address reproducible app failures. They do not establish a cause for the shared one-poll gap.

## Next approved update

1. Use a fresh, private device baseline with all eight finite, non-negative totals. Keep the recorded IDs, store evidence, history and Flow checks separate. Stop if a role is ambiguous. This probe is specific to the five-role study.
2. In the private startup collector import `createStartupProbe` from `scripts/stream-startup-probe.cjs`. Call `const probe = createStartupProbe(before.devices)` once. Use `probe.read(devices, atMs)` on each original device map **before JSON serialisation**. Use `probe.read(null, atMs)` for failed device reads. The atMs clock is the observation time in epoch milliseconds. Never rebind a replacement device.
3. Keep the original 40 observations at three-second intervals and retain each row privately. No extra reconnect, control, pairing, counter write, retry burst or replacement sample is needed. The adapter itself does no I/O. Compare `startup(probe.initial, rows)` from `scripts/stream-reliability.cjs`. Device availability is separate from value visibility. Re-read the original timestamps in the normal post-update preservation check.
4. Order is Dual CT import/export, STREAM 5000 charged/discharged, STREAM 5000 Solar, microinverter and original meter import/export. Report only grouped states, elapsed times and counts. The adapter does not output device identities, credentials or exception text. Keep numeric rows private.
5. Any failed read or missing value breaks continuity. A complete return still reports `returned-with-gap`. Any reduction against the previous high remains a failure. Do not infer recovery between samples or infer a healthy restart from a later steady-state soak.

## Validation

Synthetic regression tests cover failures on first write, unresponsive sources, precision, no duplicate retries on success, changed microinverter ownership, reconciliation after a newer battery total, and probe classification and identity. Replaying historical rows preserves both failures. No deployment, physical validation or store release is part of this change.
