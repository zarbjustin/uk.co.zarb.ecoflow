# STREAM 2.17.6 recovery review

29 December 2026 · Sprints 152–158 · Local Development candidate on candidate/stream-2176-recovery

The separate worktree starts at [2.17.4](https://github.com/zarbjustin/uk.co.zarb.ecoflow/commit/89cb58da2e2a111d801f2f93cc5b96f6390fb7c1) with the complete [2.17.5 changes](STREAM_2175_RELIABILITY_REVIEW.md) applied and verified before editing. The combined 2.17.6 source includes both layers. The 2.17.3 observation and the 2.17.5 worktree stay independent. No hardware acceptance or publication.

## Findings and decisions

| Sprint | What changed or was established |
|---|---|
| 152 · Shared interruptions | A read-only review found overlap between timeout and Dual CT interruption counts even after omitting an early cluster. Cloud battery power remained available at the sampled local gaps. One incomplete battery snapshot prevents joining its adjacent intervals. No evidence establishes event order, a shared software fault or the responsible network component. |
| 153 · Opposing directions | An additional cloud report within a Modbus poll could be counted again when two five-second windows overlapped. PairStudy now consumes the newer cloud receipt once without extending the age of the previously counted pair. Support distinguishes disagreement after a 500 W step, without a step, or with no predecessor. The next eligible pair distinguishes sustained disagreement, reversed signs, agreement, inconclusive power and interrupted comparison. The legacy comparison and Flow thresholds are unchanged. |
| 154 · Linked reads | A generic read failure that settled after the shared deadline but before its timer callback could be counted as a read error. The reader now checks the deadline on rejection too. Timeout counts distinguish the opening member check, main read, closing member check and unknown stage. Identity and scope failures still stop monitoring. The fixed read plan, single in-flight rule, eight-second deadline and retry limits are unchanged. |
| 155 · Cloud fallback | After switching the verified reporter, only old battery power was filtered. An older SOC, grid, load or solar value could survive in the widget or appear when a local value expired. Every remote field must now postdate that route change. Fresh zero remains valid. The filter does not alter stored values. |
| 156 · Energy and Flows | When a source became unavailable, the power study cleared its pending comparison but the disagreement Flow could retain a partial vote. Both now interrupt an incomplete sequence. A pending SDK application waits for settlement. Two independent qualifying readings are still required. A simulated charge, loss, cloud fallback, both sources absent, reconnect and discharge produced the expected separate Wh changes. No local readings were promoted to the Energy ledger. |
| 157 · Combined failures | Replayed timeouts at all three linked read stages, held writes, stale fallback, route replacement and connection loss. A failed closing check discards the whole linked read. No early retries, duplicate votes, gap filling or replayed delivery across sessions were observed in the new cases. |
| 158 · Observation | The version-bound offline supplement compares consecutive minute intervals with advancing battery and CT diagnostics. It counts both events, each alone, or neither recorded. It reports delayed CT refreshes separately and excludes timing, scope, session and activity gaps. Solar and source checks represent endpoint samples only. No new Homey calls, timers or collection jobs. |

## Review details

- Runtime changes are in lib/streamReliability.ts, lib/Stream5000UnitDevice.ts, lib/stream5000LocalSession.ts, lib/stream5000LocalMonitor.ts and lib/dualCtRecoveryDiagnostics.ts. scripts/stream-reliability-soak.cjs consumes the existing support projection. Never relabel a previous run as 2.17.6.
- New regression coverage is in test/streamReliability.test.js, test/streamReliabilitySoak.test.js, test/stream5000Lifecycle.test.js and test/stream5000LocalMonitor.test.js. All 2,815 tests passed including 23 additions. The focused suite passed 528 tests. An independent synthetic check covered 50,000 pairs, 49,000 overlapping refreshes and a 2,880-interval schedule. Simulated coverage does not qualify the hardware.
- Node 22 with locked dependencies, release consistency, lint with five existing warnings, Homey CLI 4.5.3 verified validation, notices, packaged Modbus checks and whitespace checks passed. Two Development packages matched. Compared with 2.17.5, all 1,859 paths, modes, dependencies, 12 drivers and 113 Flow definitions are preserved. Only five compiled modules and three version records differ.
- The strict full-release check remains pending. Record exact-commit CI and the local installation separately. Neither establishes physical accuracy. These fixes do not establish that an observed timeout caused a meter gap or which power reading was physically correct. Control eligibility is unchanged.

## Next checks after review

1. Preserve the running observer. Review the combined diff against the 2.17.4 commit and the smaller delta against 2.17.5. Obtain approval for source publication and verify exact-commit CI.
2. Before any separately approved installation, take a fresh baseline for all eight counters, settings, device and history identities, Energy roles and saved Flows. Keep the startup visibility check separate.
3. For a future version-matched observer, sample the same existing fields including definitionsMatch and tileAgrees. Require comparable intervals in the overlap summary. A missing source check is unknown. Compare the delayed-refresh and timeout-stage counts and observe natural recovery without provoking failures.
4. During natural generation compare actual Wh changes for the same individual microinverter over 30 minutes. Keep the House Solar comparison, 48-hour continuity and three-phase validation separate. Do not enable physical controls from this evidence.
