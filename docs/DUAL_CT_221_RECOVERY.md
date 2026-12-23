# Dual CT recovery · 2.2.1 Development review

Based on 2.2.0 `957d64a97876c23ed42ecb69ec80349c2dcfa0a9`. This work is separate from the earlier observation and planned upgrade. It changes no pairing, device identifiers, Flow cards, permissions, battery controls or counter formula.

## 26 · Distinguish device availability from a gap in data

An offline reproduction switched from direct CT1 to a fresh reading relayed by the paired STREAM 5000 and back. The previous adapter requested an unavailable state during each clean switch. It also waited for the next periodic check when a replacement first arrived. This could explain some short interruptions. Samples taken several seconds apart cannot establish every cause.

- `lib/dualCtGridEnergyDeviceAdapter.ts` withdraws the app’s grid observation immediately and requests removal of the old watts. It avoids an offline/online pair only when the receipts overlap, the same meter qualifies and the SDK reports the outgoing watts cleared. A stalled clear requires an unavailable state. Homey may briefly display empty watts during the write.
- The allowance ends at the next one-second check or the incoming receipt's earlier expiry. Freshness remains five seconds. A missing replacement, genuine gap, failed standard write or stalled handover still requires withdrawal. Repeated ticks cannot extend the deadline.
- `lib/Stream5000UnitDevice.ts` signals a local cache change. `drivers/smartmeter_dual_ct_energy/device.ts` checks the current generation, binding and unique unit again before refreshing. The listener conveys no reading and grants no new source authority. No additional network subscription or polling is required.
- Only qualified direct observations advance import/export estimates or supply this app’s direct CT1 grid conditions and triggers. Generic Homey Power tags and Insights can reflect relayed watts. A relay cannot fill an accounting gap. Unlabelled system power stays on the linked tile. CT2, unknown firmware restrictions and the three-phase path keep their existing limits.

## 27 · Keep Phase 1 consistent with the published reading

A repeated sequence could replace optional detail after rejection by the primary meter. A delayed Homey write could also leave Phase 1 ahead of Power. The driver skips duplicate sequences for optional details. `lib/dualCtEnergyDetails.ts` uses the fresh published direct watts for the verified positive-import single-phase profile while the next write is pending. During a handover it clears Phase 1 power until the replacement is published, including when the next tick arrives before a blocked write finishes. It does not derive phase voltage, current or other phases from total watts. The observed small differences alone cannot establish whether these paths occurred on hardware.

## 28 · Separate observer recovery from meter recovery

The earlier observer applied a five-minute delay to any failed connection, even after a transient server error. `scripts/dual-ct-soak-recovery.cjs` is an offline policy for a future reader. It has no network access or scheduler and is excluded from the Homey package. The prior recorder stopped early at the owner’s request. Its partial record cannot establish a full soak.

For a new run, persist the retry decision before closing a failed worker, enforce it again on restart and clear it only after a successful sample. Transient failures back off from 15 seconds to five minutes. Respect longer server delays and a minimum 15 minutes for rate limits. Hold on authentication, identity changes, invalid receipts or unclassified errors. Never extend the deadline, backfill missed observations or infer hardware status during a gap. The separate private observer integration requires review and fresh file pins before use.

## Verification and next observation

Run `npm ci`, `npm test`, `npm run lint`, `npm run release:check`, `npm audit`, `git diff --check` and Homey CLI 4.5.3 verified validation under Node 22. The focused suites are `dualCtGridEnergyDeviceAdapter`, `dualCtEnergyDriver`, `stream5000Lifecycle` and `dualCtSoakRecovery` under `test/`. They cover both directions, zero and signed watts, loss during a switch, failed and stalled writes, bursts, duplicate sequences, shutdown, checkpoint continuity and retry deadlines.

After a separately approved 2.2.1 installation, compare the same meter, Energy inclusion and excluded meters, counters, Insights and saved Flows with the fresh preservation baseline. Observe spontaneous direct → labelled relay → direct transitions and cases with neither valid source. Compare source, age, availability, Power and Phase 1 at matched receipt times, recording asynchronous reads separately. Verify that no relayed or stale observation advances a counter or triggers a direct-only Flow. Report missing coverage and unobserved transitions explicitly. Do not force a disconnect. Single-phase results cannot qualify three-phase wiring.
