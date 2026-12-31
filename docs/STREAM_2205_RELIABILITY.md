# EcoFlow STREAM 2.20.5 reliability review

## 31 December 2026 · Reviewed dependency revision

The reviewed candidate below is the original 30 December snapshot. The new installable source fingerprint is 5020ee5e3513a126267af3f1d48b1e768b264118b6f623f7a91edd5eb2530334. The earlier fingerprint and audit findings remain historical.

- Pinned the callable development-only matcher to minimatch 6.2.3. The available 11.x packages were affected by GHSA-p9q2-3w37-w9wr. ESLint, its configuration loader and the import plugin now resolve one directly tested implementation. No forced ESLint change or audit exclusion.
- Updated the lockfile to js-yaml 4.3.3 for development and ws 8.23.4 for MQTT. Verify the latter in the delivered archive.
- Clean installation, 2,961 tests, lint with five existing timer warnings, release consistency, verified Homey validation, notices, packaged Modbus checks and both audits passed. The separate full release gate remains pending. CI and hardware validation require their own receipts.

30 December 2026 · Sprints 199–210 · Local candidate for review

**Ready for source review. Full release remains on hold.** The 2.20.5 worktree on
`candidate/stream-2205-observability` started from the complete 1,063-file [2.20.4 snapshot](STREAM_2204_RELIABILITY.md).
The common base commit is 01b29166350cadd5bcf68aa517d8359050f2747c. The preceding candidates include uncommitted work. A diff against the Git base alone includes the 2.20.3, 2.20.4 and 2.20.5 changes together. Compare the two content inventories for the incremental review.

Runtime fingerprint e61286253edd466ca20d117d000936d9820d068f6899a54ca155f0e7d2f0318b.
There is no new commit, CI result, installation or publication. No recording was started, resumed, joined or replaced.

## What changed

| Sprint | Implementation and limits |
| --- | --- |
| 199 | Measure the Modbus connection, identity, initial membership, grouped reads, individual reads and closing checks. Count responses, elapsed time, readings taking at least a second, exceptions, failures and timeouts. A synchronous socket write failure now closes the socket and ends the request. No extra register reads. |
| 200 | A successful cycle using at least 6 of the 8 seconds leaves the normal 40-second second backoff in place after two main timeouts. Faster complete observations retain the existing bounded retry. This conservative trade-off needs timing evidence on hardware. |
| 201 | Group validated attempt and timeout deltas by movement in the two battery counters. Separate charge only, discharge only, both, flat and unknown. A flat minute can include sub-resolution energy. The groups describe counter changes only. |
| 202 | After repeated main timeouts, a scheduler tick up to one second early can request a short wake at the real deadline. The 60-second delay remains intact. No overlapping or early requests. |
| 203 | For established single-phase Dual CT service, count recovery starts, repeated attempts, interruptions, pending observations and the time until a matching direct or relay publication. This can include time without an active timer. Keep it separate from observed tile outages. Three-phase logic is unchanged. |
| 204 | Count consecutive independent, same-direction discrepancies of at least 500 W with each receipt pair under a second apart and no intervening large step. Indicate which magnitude is larger. Receipt alignment cannot identify the more accurate sensor. |
| 205 | Record applied SOC separately from local source availability. Count local, fallback and missing watts and SOC independently on initial live diagram responses. No identifiers or readings retained in these counts. Delivery to a phone and successful rendering still need observation. |
| 206 | Compare adjacent counter endpoints by role. Track flat, rising, below-floor and unverified intervals. A missing value, failed read, scope change or rebound from a decrease cannot earn an increment. No totals are rewritten or estimated from sampled watts. |
| 207 | Separate missing Solar listeners, unavailable Solar with recent or older power, unknown freshness and microinverter waiting, expiry and generation. Reject microinverter progression and wake credit on inconsistent counters or changed scope. Preserve evidence of decreases. |
| 208 | An offline, opt-in resume helper locks the private run, checks the original identity and time window, and makes a durable single-slot claim before any callback. A crashed claim stays missing. No backfill or second baseline. No OS job was installed or enabled. |
| 209 | A queued local recovery can no longer become current on a replacement monitor. A pending loss can no longer mask a quick recovery. The two bounded internal slots preserve public card IDs and arguments. Replayed short losses, 21 sustained loss/return cycles, direct-meter freshness and suspended Solar observation with fake SDK calls. |
| 210 | Exercised the full local suite, package, release checks, audit and two-day simulation. Accepted no changes to credentials, control paths, settings, pairing, Energy roles or saved Flows. |

## Verification

- Node 22.23.4 and committed lockfile. All 2,960 tests passed without skips. Two regression tests first exposed the delayed local-alert problem. Synthetic failures include a transport write exception and an observer process exiting after its claim.
- The 48-hour simulation covered 2,881 endpoints and 2,880 intervals across eight counters. Each of four counter movement bands had 720 intervals, 4,320 attempts and 36 injected timeouts. The aggregate matched 17,280 attempts and 144 injected timeouts. These figures are synthetic. The previous 2.20.3 observation ended after 124 minutes and supplies no hardware acceptance for this candidate.
- Lint passed with five existing timer warnings. Release consistency, Homey CLI 4.5.3 verified validation, packaged notices, the packaged Modbus check and production audit passed.
- The full dependency audit reported 12 moderate entries through one development-only [minimatch advisory](https://github.com/advisories/GHSA-p9q2-3w37-w9wr). The registry offered 11.0.22 as latest and did not supply 11.0.25. An isolated 9.0.9 trial returned two other advisories. Keep the development gate open and recheck before promotion. No downgrade or forced lint-tool change.
- Full acceptance failed on open native and hardware gates. No new claim about the eight-counter startup gap, physical accuracy, three-phase behaviour, available controls or platform reboot recovery.

## Next validation on a separately approved build

1. Verify the source inventory, audits and exact CI. Compare a fresh preservation baseline with post-install identities, eight counter floors, settings, Energy roles, Insights and saved Flows. Keep the installation probe separate from the soak. A transient empty capability map must remain visible in the report.
2. Prepare a new private run directory. Use the version-matched support projection and coverage report. Bind the resume helper to a separately verified read-only worker, using the same lock. Its state callback must verify the runtime, run pin, original start, last durable slot and terminal flags under lock. Invoke on re-entry under supervision only after approval. A claim is never a sample. Exercise a disposable restart and verify that a second collector is excluded before unattended use.
3. Observe 48 fresh hours through natural charge and discharge, day and night. Compare phase timings, timeout rates by activity, recovery tails, fallback SOC, diagrams actually requested, repeated large differences, direct and relay restoration, and eight counter floors. Inspect every missed or late observation and every mismatch before judging the run.
4. During generation, compare the same individual microinverter and House Solar separately for 30 minutes with matched EcoFlow endpoints. Check for a fresh report, a covered interval, a confirmed write and a visible kWh increase. Hardware stop, settings and pairing changes remain outside this review.
