# STREAM Microinverter energy accounting review

29 December 2026. Source only on `candidate/stream-micro-accounting`, based on the installed 2.17.3 source `0864958112bd6ad14a10e2554c8e7d07a73e30e3`. Development candidate 2.17.4. No migration, backfill or deployment.

Runtime source fingerprint `ff3eafd33041816f31fbbd859dd5f1d8027f8e835e45746df376b431f092a1a2`.

## Why the tile can show watts while kWh barely moves

The tile can show a recent complete power reading. Energy requires a measured interval. The installed build confirmed its counter writes during the observed interval but credited very little elapsed time. Its aggregate interruption count includes receipts after a measurement window has already been lost. It cannot identify every discarded packet or quantify omitted energy.

Two synthetic sequences reproduced losses. A repeated zero from the already idle PV input erased the active run. A valid voltage or current update without watts erased even the measured portion of a run. Existing data cannot tell how often these exact sequences occurred in the field.

## What changes

- `drivers/stream_micro/device.ts` distinguishes valid component-only updates from malformed or mixed partials. Power on the live tile still needs a complete reading.
- `lib/microGenerationCoverage.ts` keeps the active measurement clock unchanged on a repeated direct zero from the idle input. A component-only update cuts the run. Completed spans wait for confirmation in memory. A new run starts with a fresh direct sample.
- For sparse single-input accounting, require matching complete direct reports from the same source and connection within the existing 180-second window. The active input must still be positive and the other explicitly zero. Each credited run needs at least two intermediate direct samples. Count spans at most ten seconds apart at the lower measured endpoint power. Never integrate across an unmeasured break. Keep the existing separate short unchanged-report and ordinary complete-pair rules.
- Discard unconfirmed measurements on conflict, disconnection, loss of ownership, expiry or restart. Keep the existing cumulative floor and checkpoint format. Never substitute grid, House Solar or battery power.
- `scripts/stream-reliability-soak.cjs` checks the new anonymous counts for consistency. Packet shapes and processing outcomes each partition the same partial reports. Do not sum the two groups together. Use this reader with the matching candidate only. Leave existing runs and their original collectors intact.

## Offline evidence

Five new cases failed on the baseline. Both input orientations and the half-hour replay now pass. The replay credited 12 Wh for the conservative reference trace, retained the same total after restart and did not credit an extra interval. This is a synthetic reference value.

Added 26 tests in `test/microEnergyLifecycle.test.js` and `test/streamReliabilitySoak.test.js`. Coverage includes conflicting input, missed samples, idle zero on reconnect, malformed components, delayed confirmation, restored counters and inconsistent diagnostic totals. An additional independent local calculation matched 4,000 generated sequences, including 572 conflicting closures.

Node 22 and the lockfile passed the full suite (2,768 tests), 148 focused tests, lint with five existing warnings, release checks, Homey CLI 4.5.3 verified validation, package checks and whitespace checks. Strict hardware release gates remain open. Confirm the exact GitHub Actions result separately. No hardware approval is implied.

## Next hardware evidence

After separate approval, compare the same individual inverter in EcoFlow and Homey over a shared 30-minute daylight window. Record start and end times, generated energy, display resolution, availability and live watts. Use the change in each counter. Check credited seconds, partial shapes and reasons, counter advances and confirmed readbacks. A displayed increment alone does not establish accuracy. Mark an interval incomplete if the device drops out or the reference cannot resolve the change. Do not infer missing historical energy or rewrite counters.

## Comparing the same half hour

Use the 2.17.4 `compareMicroDaylight(samples, native)` export in `scripts/stream-reliability-soak.cjs` offline. It makes no network requests. Select the window before sampling. Bind the existing physical inverter and its `meter_power` history explicitly. Keep the collector and native readings outside Git.

1. Verify the installed receipt and fingerprint, definitions and ownership. Choose a naturally generating interval away from the daily reset. Confirm the native counter is for this inverter and measures the same generation scope. Grid delivery and a space total cannot supply the reference.
2. Collect one baseline and 30 consecutive minute observations. Include version, slot, receipt time in milliseconds, `microAvailable`, `definitionsMatch`, `microKWh`, `checkpointFailures` and matching support `coverage`. Apply the existing timing checks. A missing, unavailable, stale, mismatched or decreasing sample prevents a complete comparison.
3. Supply `native.driver` as `stream_micro`, `sameInverter` and `samePeriod` only after verification, the display increment in Wh as `stepWh`, and `start` and `end` with `at` in milliseconds and `kWh` on the same register. Capture each endpoint within ten seconds of its Homey reading. Preserve a missing reference as unknown.
4. Read the signed difference (Homey change minus native change) alongside both changes, precision, per-reason counts and pending intervals at the boundaries. A native change no larger than one display increment remains unresolved. A comparison is evidence for review only. It never grants automatic acceptance or writes energy.

Keep battery diagnostic resets and Dual CT availability events separate from this inverter comparison. Check their timing and recovery independently. Neither indicates an energy counter reset by itself.
