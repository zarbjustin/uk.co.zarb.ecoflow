# STREAM 2.17.5 Development candidate

29 December 2026 · Local review on `candidate/stream-2175-reliability` from [2.17.4](https://github.com/zarbjustin/uk.co.zarb.ecoflow/commit/89cb58da2e2a111d801f2f93cc5b96f6390fb7c1).

The installed 2.17.3 observation and the packaged 2.17.4 build retain their own source and tools. Older results cannot qualify 2.17.5. This candidate includes the [microinverter accounting work](STREAM_MICRO_ACCOUNTING_REVIEW.md). It leaves the power and energy algorithms, bindings, settings, permissions and saved Flow definitions unchanged from 2.17.4.

## 148 · Dual CT recovery

An initially unavailable tile could count its first healthy observation as a recovery without an observed interruption. An unknown observation or a reversed clock could produce the same false recovery. `lib/dualCtRecoveryDiagnostics.ts` now requires an observed start before closing a gap. It records whether a matching direct CT1 reading or a qualified same-meter relay ended it. A net-only battery reading remains ineligible.

Elapsed milliseconds run from the first affected completed refresh to the first qualified return. These are observation intervals, not physical outage durations. The nominal refresh runs every second. If observations during a gap are more than 2.5 seconds apart, invalid, unknown or reversed, the gap remains unresolved. This diagnostic cutoff does not change data freshness. Session maxima are not summed. A source change without a gap does not count as an interruption.

## 149 · Local battery polling and session boundaries

An early 10-second timer tick could miss a 20, 40 or 60 second retry deadline by one millisecond and postpone the next attempt for a full tick. `lib/stream5000LocalMonitor.ts` reports the short wait remaining when a tick falls within 100 milliseconds of that deadline. `lib/stream5000LocalSession.ts` permits a single cancellable timer, rechecks the original deadline, opt-in, owner, binding and in-flight state, and never chains delayed retries. It preserves the existing backoff and network timeout.

A replacement reader could catch up to the previous diagnostic counts and conceal a session change. `lib/Stream5000UnitDevice.ts` and `lib/streamReliability.ts` expose device-local reader and delivery ordinals. The offline supplement checks changes independently and excludes the crossing interval once. A missing sample breaks comparison. The ordinals are private to the running device instance. Verify the app run and device identity separately. An ordinal change does not establish why a reconnect occurred or imply a kWh reset.

## 150 · Microinverter return after silence

In offline lifecycle tests a long silence following zero, sub-watt or positive power contributed no energy. Standalone grid, voltage and single-channel readings did not restore the total. No additional production accounting change was justified.

The version-specific `scripts/stream-reliability-soak.cjs` reports `microWake` for the latest observed expiry. It separates the first active full PV report (at least 1 W), credited time with an energy increase and a visible meter increase with a confirmed projection. These are minute-sampled milestones from observed expiry. They include silence, cannot identify sunrise and do not certify measurement accuracy. The observer rejects gaps, resets and failed writes. The 1 W evidence threshold never changes the live display or accounting. Use the 2.17.5 version of the separate half-hour comparison for accuracy.

## 151 · Startup availability

A successful device-list response can contain declarations but empty value maps across the EcoFlow devices while other monitored apps remain populated. Existing evidence cannot attribute this to the Homey service or the app lifecycle. No counter rewrite, substitute zero, capability migration or extra polling is justified.

`scripts/stream-startup-probe.cjs` and `scripts/stream-reliability.cjs` use the existing reads. After a declared empty-map gap, `lastDeclaredGap` distinguishes the first return of eight numeric values, the number of ready devices then, each role's first ready observation and the first simultaneous ready read. A device must be available with all its declared totals present. Separate responses cannot establish simultaneous readiness. A later recovery cannot erase a decrease or pass uninterrupted visibility. A null milestone is unknown.

## Checks and remaining decisions

- Added 24 tests across the Dual CT and battery reliability supplement, local poller, battery lifecycle, microinverter lifecycle, support projection and startup probe. Full suite 2,792 passed, 478 focused tests passed. No skips.
- Additional local deterministic checks covered 5,000 Dual CT sequences, 300 strict retry boundaries and 1,000 startup schedules. The startup timing logic also matched a private visibility-only replay with all numeric values replaced.
- Node 22, locked dependencies, lint with five existing warnings, release consistency, Homey CLI 4.5.3 verified validation, notices, packaged read-only Modbus checks and whitespace checks passed. Two packaging runs matched byte for byte. The build has the same 1,859 paths, 12 drivers and 113 Flow cards as 2.17.4. Only five compiled modules and three version records differ.
- Exact source CI, installation, measured recovery on hardware, a real overnight return, the individual daylight comparison and strict hardware acceptance remain open. Do not attribute existing interruptions to the retry timing defect without matched evidence.
- Keep the installed observer on its pinned version. After separate approval for a selected candidate, require a fresh preservation baseline. Check all eight totals, identities, settings, Energy roles, history and saved Flows. Use the matching observer on natural events. Never trigger outages, change a setting or replay an old install to generate evidence.
