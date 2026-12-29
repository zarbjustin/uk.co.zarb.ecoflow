# STREAM 2.20.0 monitoring and control review

29 December 2026 · Sprints 171–174 · Offline work only

**Decision.** The monitoring changes are ready for source review. A store rollout and a battery pilot both remain on hold. No physical Modbus control was enabled. Existing cloud actions retain their existing permissions and separate safeguards.

## 171 • Compatibility and ownership

The offline matrix uses two families, three firmware cases, two routes, three group compositions and three controller states. It evaluates 108 cases with synthetic observations and a virtual clock. Every case returns a hold with physical control and resume both false. Two can describe a simulated recovery. Neither confers permission.

| Device and role | Monitoring to check | Pilot disposition |
| --- | --- | --- |
| ES21 main, 1.1.7.34 | Compare fresh system readings and pack scope | The only observed diagnostic profile in the rehearsal. A single main and a matched linked pair with one owner can pass synthetic recovery only |
| ES21 1.1.8.15 or unknown firmware | Recheck each read-only mapping and sign | No inherited authority or limits |
| ES22 AC 5000, all tested versions | Verify external and linked PV separately | No control qualification or assumed direct PV |
| Linked member, changed main or mixed participating family | Verify identity, generation, group and primary reporter | Block member routing, relink, incomplete or mixed participation |
| Original STREAM | Check unit PV, outlets and system energy separately | No new control path |
| Dual CT | Verify CT1 source, CT2 declaration and independent reference | No control role. Single-phase evidence cannot qualify three-phase guidance |

An external or unknown controller, missing fresh consent, native task conflict, retained target, ambiguous selection or pending command blocks investigation beyond observation. A controller label supplied by a Flow is never ownership proof. Keep native coordinator state, reserves and modes unchanged.

The study uses signed battery W for a target, positive for charging, negative for discharge, and zero for a neutral target. A neutral target alone does not demonstrate handback. Validate selector and target separately. For each direction inspect the battery, port, meter and inverter input or output limits in W plus availability, effective reserve and SOC in percent. An absent, zero, stale or changing bound cannot be replaced by nominal capacity. No raw register encoding or write is approved.

## 172 • Outcomes and recovery

Check separate evidence for a request, acceptance, measured movement from the baseline, stop, native readback and independently observed recovery. The existing fake peer covers loss, restart, relink, conflict, retained target and late replies. The added tests explicitly reject missing independent observation even after an accepted reply and a neutral native echo. A recovery at 1,999 ms can qualify only in the simulation. At 2,000 ms or later it fails. No automatic retry or resume follows a lost claim.

| Virtual study | Margin | Missed or withheld out of 63 | Worst projected time |
| --- | --- | --- | --- |
| 21 requests | 0 ms | 28, including one uncertain | 4,800 ms |
| 19 requests, hypothetical grouping | 0 ms | 27, including three uncertain | 4,400 ms |
| 21 requests | 300 ms | 30 skipped, none uncertain | 4,800 ms |
| 19 requests, hypothetical grouping | 300 ms | 30 skipped, none uncertain | 4,400 ms |

These are synthetic stop-study results, separate from the on-demand health reader and independent of the household soak. A skipped attempt is not a safe stop. Fewer reads did not close the deadline. The study cannot establish real hardware latency or autonomous release on loss of Homey or LAN.

## 173 • Evidence required before requesting an attended test

| Evidence to retain privately | Status for this candidate |
| --- | --- |
| Exact archive, Homey target, tested firmware, main, identity and participating members | Source only, no installed proof |
| Current system and member SOC, effective reserve, load direction, grid role, usable limits, timer validity and independent reference | Unknown |
| Native mode and next task, empty control intent, selector, target, exclusive ownership and local permission | Unverified |
| Vendor-backed or bench-demonstrated independent stop including loss of Homey and loss of LAN, with measured worst-case time | Missing, blocking |
| Attended window, abort criteria, restoration and next native task confirmation | No approved trial |

An independent stop must still work with Homey unavailable and its LAN path interrupted. Obtain evidence of an autonomous expiry or a documented independent local procedure, including timing and readback. An app button, a normal network reply or a neutral target is insufficient without that evidence. Do not disconnect live hardware to test the hypothesis.

Only after those gaps close, seek approval for a named system and exact build, signed power, duration, responsible observer, expiry, independent stop and restoration. Charging is restricted to after 23:00 London time. Abort on identity, task, power, bound, freshness or ownership drift. Verify release, actual measured direction, unchanged settings and the next native schedule independently. No live wattage or procedure is proposed here.

## 174 • Monitoring rollout checklist

- Compare all previous driver and Flow definitions, permissions and retained device data. Check clean-pair fixtures and existing-device startup separately. Synthetic comparisons do not certify upgrades from older store releases.
- Before a separately approved installation, retain the previous signed or reproducible archive, private preservation baseline, restore compatibility and backup. Include counters, capabilities, settings, history anchors, Energy sources and normal and Advanced Flows. A rollback would require its own decision.
- Validate the actual installed fingerprint. Review startup and settled snapshots separately, then daylight, CT1 return, local fallback and the exact-runtime 48-hour soak. No previous soak substitutes for this one.
- Confirm Test auto-update behaviour before changing channels. Keep Test, certification and Live as separate decisions. No tester contact or control pilot is authorised here.

**Draft for future monitoring volunteers.** Keep your existing devices and Flows. Try System Overview, then one relevant notification example. For overnight activity, compare the clock window and actual battery direction. For Solar, check one linked system and its existing generated total. For a meter, tell us which circuit and phase arrangement you use. Please report app version, model, firmware, main or member, expected result, observed result and approximate time. Include failures and missing values. Leave out serials, credentials, private screenshots and raw logs. No re-pairing or battery changes are needed.
