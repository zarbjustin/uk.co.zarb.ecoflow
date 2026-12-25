# 2.10.0 settings review

This source candidate starts at 2.9.1 commit 85b7770. Its controls and permissions are unchanged. No installation, publication or hardware acceptance is implied.

| Sprint | Review in Settings |
| --- | --- |
| 79 | Connections masks the stored email. Reveal it explicitly. Closing the section hides it again. Removal requires a separate warning. The Developer API connection remains independent. |
| 80 | Check status requests a single local snapshot. The resulting version and availability counts describe Homey devices, including virtual tiles. Availability does not establish that every field is fresh. |
| 81 | Local Modbus monitoring shows each STREAM 5000 Home Battery's configured monitoring and widget preference. Local and cloud ages are for battery power at the check. A 5,000 ms gap fails the timing comparison. No native mode or transport switch is inferred. |
| 82 | Homey Energy groups paired grid meters, batteries, Solar systems and monitors. It shows the user's selected property roles. Multiple possible property meters prompt review. This does not verify actual Energy settings, membership or other apps. |
| 83 | Automation summarises preview and reserve opt-ins on STREAM 5000 Home Battery devices. Live read-only previews and simulations differ from reserve requests. Simulations can trigger downstream Flows. No Modbus writes are enabled. |
| 84 | Help and support separates local report generation, privacy information, the optional remote reporter check and Dual CT tools. No report is sent automatically. |
| 85 | Browser checks cover light and dark themes, long addresses at 320 px, English, German and Dutch, consent failure, timeout recovery and late callbacks. Native mobile rendering is still unverified. |

## Boundaries

The private GET /settings-overview accepts no device targets. It reads only known app-owned drivers and selected cached fields. Driver failures or more than 64 entries for any driver mark the result partial. Row numbers distinguish entries in the current snapshot only. No names, serials, account details, device addresses, power values or raw failures are returned. The report and overview share the receipt allowlist. No new timers poll the household.

## After separate installation approval

Check the installed version and preservation first. Compare availability with the Homey device list. Inspect receipt ages and the timing reason for each enabled system. Compare selected meter roles with Homey Energy manually. Check the existing simulation and reserve permissions without changing or running them. Verify light and dark mode on the phone. Never use a previous runtime's soak as qualification for this candidate.
