# STREAM firmware evidence and compatibility checks

Sprint 163 • 29 December 2026 • Offline review for 2.18.0

## Decision

Keep passive monitoring capability-based and physical Modbus commands disabled. A model prefix identifies a possible protocol. A successful, scoped read establishes the availability of that field for that observation. Neither establishes authority to write. A newer firmware must independently qualify for control. Do not use a successful write echo to infer physical movement, ownership or return to EcoFlow.

[Machine-readable matrix](STREAM_218_FIRMWARE_MATRIX.json) • [Existing operating notes](STREAM_5000_LOCAL_MODBUS.md) • [Previous schema review](STREAM_213_MONITORING_REVIEW.md)

## Evidence and limits

Reviewed the recorded [official Home Assistant 1.3.2 source](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/tree/7744eb167c07ed25a1b371835c894d505a47af5b), [1.3.4 source](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/tree/26160a94eff37ae0fc319e8716dce0df2020477d) references and the prior roadmap's register inventory against the local implementation. These are Home Assistant integration versions. The device firmware has its own four-part version. No live schema or network lookup took place. No later pinned schema was available in the material reviewed. The next comparison remains open.

| Model and path | Evidence | Behaviour in this candidate |
|---|---|---|
| ES21 main, local | Historical 1.1.7.34 trial verified main and member roles. See the 20 December Sprint 2–3 checkpoint in STATUS.md. | Validate identity, role and group before accepting local system fields. Check role and group again on the same socket. |
| ES21 member, local | Historical linked role only | Continuous checks verify membership. System echoes cannot produce a second battery or Solar total. The explicit support check can examine physical PV inputs. |
| ES22 main and member, local | Synthetic replies for both roles. Physical validation remains open. | Same system checks. A system PV total can exist without PV inputs on the AC unit. No ES21 input probes on ES22. |
| Mixed installation, cloud | A system may contain older STREAM members. | Use one verified system PV total. Member or microinverter figures are never added to that total. A membership change breaks continuity. |
| Unknown firmware on a known model | No automatic qualification | Admit individually valid passive fields after scope checks. Expire the compatibility snapshot on a known version mismatch. No new register access or write rights. |
| STREAM 3000 | No qualified model and transport evidence in this review | Research only. No pairing or protocol change. |

## Wire comparison

Offsets below are hexadecimal, relative to 40001. The read function is 03, unit 1. The offline test asserts the frame type and entire normal offset sequence on both models. One normal grouped main poll takes six requests including identity and scope checks. A membership poll takes five. Existing individual fallback is unchanged.

| Offsets | Decision |
|---|---|
| 0003, 000B, 1001, 1004 | Identity, firmware, role and group have separate meanings. No serial or group leaves the compatibility projection. |
| 0208 through 020E | Existing seven-word grouped live read covers grid, PV, battery power and SOC. No extra register for dashboard refresh. |
| 0206 | Consumption remains excluded from live reads. Out-of-range floats stay invalid. Even a plausible diagnostic value lacks confirmation of the intended household scope. |
| 0820 through 0823, 2104 through 210A | The reported online pack count cannot identify an expansion model. Distinguish pack count from linked unit count. PV input addresses are device-specific and remain optional on ES21. |
| 0870, 0880, 08B0, 08C0, 08D0, 1200 | Manual import, export, charged, discharged, generated and consumption totals. Compare increases with independent, time-aligned counters only. |
| 1400, 1401, 1600 through 160E | Capabilities differ from configured limits. Zero is data. A sentinel or rejected register provides no value. The two inverter limits 1608 and 160A removed from the 1.3.4 profile stay out of new requests. |
| 025F, 1610 through 1614 | No heartbeat, control selection or target operation from this work. Existing explicit offline simulations remain isolated. |

The prior roadmap recorded [connection loss](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/issues/19), [native schedule interaction](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/issues/26) and [an ineffective target on 1.1.8.15](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/issues/27). These reports justify regression cases. They cannot identify the cause on another installation. A simulated 1.1.8.15 fixture exercises the version path only.

## Optional support evidence

Use the existing local support check in Repair, then refresh System Overview within five minutes. Preview and select the report text manually. It contains the app version, driver family, model class, role, firmware when proven, transport, allowed field statuses and summary categories. Recovery counts and interval classifications are separate from raw readings. The app does not send the report. Restart clears the volatile compatibility cache. Review before sharing.

- A genuine zero can be read. Invalid data, unsupported registers, unavailable replies and fields never tested remain distinct.
- Readable means a reply was seen without sufficient system scope. Unverified values cannot supply production readings. A timed-out check may have completed some fields. Expired results lose their field list.
- A selected tile's compatibility report describes its physical pairing anchor. A system health check describes the verified main. A member's version must never substitute for its main's version.

## Next evidence

Pin a later official schema before changing offsets. Compare widths, signedness, units, model and role, exception handling and request count against this matrix. Run the synthetic peer before considering a separately authorised observation. Preserve independent stop, restoration, ownership and native schedule checks before any control trial. No physical qualification or forward compatibility guarantee is claimed.
