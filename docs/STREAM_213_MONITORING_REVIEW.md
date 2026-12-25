# STREAM 2.13.0 monitoring review

Source candidate only. Worktree candidate/stream-213-monitoring includes the complete local 2.12.0 candidate on 90b9e156cd5ba860c06fa98445a3a6a54d9fe805. Review the incremental patch against that local 2.12.0 tree. Git HEAD alone omits the uncommitted work.

## Scope

- **105** · The STREAM schema comparison used [1.3.2](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/tree/7744eb167c07ed25a1b371835c894d505a47af5b) and [1.3.4](https://github.com/ecoflow-oasis-official/ha-ecoflow-official/tree/26160a94eff37ae0fc319e8716dce0df2020477d). ES21 and ES22 now omit inverter limits 0x1608 and 0x160A from new requests. Keep six observed fields, report the excluded two separately and retain historical eight-field evidence. Zero, unsupported, invalid and missing are separate outcomes. The six readings cannot establish an effective control limit. The shorter simulated request sequence still uses the original absolute stop deadline.
- **106** · An existing system Solar device follows a new reporter only after two independent topology checks of the same membership. Previously unbound memberships have to see the original main first. Duplicate, split, merged and conflicting routes pause attribution. Use Solar Repair to inspect the reason. Verify the native group before considering a conversion. Never delete the previous tile to clear a hold. When the pinned local battery session is eligible, it can follow the same verified handover in memory. This requires the corroborating Solar route. A missing unit, an ambiguous owner or an altered group cannot silently create a pin.
- **107** · Keep the original solar tracking warning. A linked whole-system comparison can warn on two minutes of persistent local PV against zero generation. Late readings cannot bridge a route change. No relayed watts are added on top of a system total.
- **108** · Home Battery Repair summarises completed manual comparisons on the local calendar day. The observed EcoFlow total can cover more time than the matched difference. Coverage outside checked windows remains missing. Direct CT1, linked relay and unknown time are separate. There is no independent Homey reference for consumption. A restart clears this volatile summary, leaving existing Energy records alone.

## Checks and limits

2,529 tests passed, including the small-screen checks. Lint had five existing timer warnings, no errors. Release structure, verified Homey CLI 4.5.3, packaged notices and Modbus request checks, npm audit and diff whitespace passed. Removing the version yields the same app manifest as 2.12.0.

No GitHub CI, hardware, install, live polling or physical acceptance is claimed. Validate a real role change, independent daytime PV, matching counters and native screens on the same reviewed runtime after separate approval. No result from another build substitutes for those checks.
