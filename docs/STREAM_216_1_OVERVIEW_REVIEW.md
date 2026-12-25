# EcoFlow STREAM 2.16.1 review

25 December 2026 · Local source candidate on `candidate/stream-216-startup` based on `78e8f3ad945102a17cbfe72b3657f9c5c11f5020`

The changes combine [startup counter recovery](STREAM_216_STARTUP_REVIEW.md) with a read-only System overview. Development 2.16.0 and its ongoing observation period are separate. There is no commit, remote CI run, installation or publication for this candidate.

## What to review

Open app settings and choose **Check status**. The existing private GET returns a snapshot using cached readings. There is no new endpoint, automatic refresh, discovery, control or account request. The display shows when the check took place. Repeat the check to refresh it. Leaving the page or a failed refresh clears the old result.

- **Energy counters** shows available totals against the expected capabilities of the paired drivers. Zero is valid. Missing, invalid and negative values are absent. A device can be unavailable with all its counters intact. Counter details separates the devices and identifies the Dual CT's last valid published power source. A relay reading does not become a billing source.
- **Home batteries** has one card per paired Home Battery. Display names help identify the cards but are never evidence of membership. Original STREAM uses its own verified binding and fresh settings. STREAM 5000 and STREAM AC 5000 use the current main unit. A missing main, a changed account or conflicting ownership suppresses unverified settings. Unit monitors require matching current evidence. This is not an inventory of unpaired hardware.
- **Reported by the main unit** separates operating mode, backup reserve status and level, discharge floor, charge ceiling and grid input and output limits. Values are reported settings, not effective power guarantees. STREAM 5000 configuration expires per field after 20 minutes. Only a recent explicit local health check can supply firmware for the same main and account. It expires after five minutes and is never polled by Settings.
- **Schedules** shows enabled windows as EcoFlow reported them, including overnight ranges and zero targets. Unknown differs from zero enabled schedules. Windows alone cannot establish what is running or forecast the next action.
- **Reading sources** shows the local or cloud preference and the selected source for each supported Energy Flow widget field. It retains individual receipt ages where available. Consumption stays on the cloud path. It does not infer the EcoFlow connection mode or write permissions.
- **Automation** distinguishes simulations and optional reserve requests from physical Modbus commands, which remain disabled. All existing Homey Energy assignments, pairing, settings, saved Flows, automation permissions and battery behaviour are unchanged.

## Validation

Node 22 with the existing dependency lock. The combined suite passed all 2,605 tests, including 24 additional cases since 2.16.0. Tests exercise driver recovery, rounding, counter presence across the manifest, a verified member and main swap, account changes, firmware expiry, duplicate bindings, zero values, stale settings, overnight tasks, a failed getter, and local, mixed and cloud-only sources. Playwright checked English, Dutch and German in light and dark at 320 px with synthetic data.

Lint passed with five existing timer warnings. The dependency audit returned zero vulnerabilities after a transient registry error. Release boundary checks, Homey CLI verified validation, packaged Modbus checks and notices passed. The manifests and dependency lock differ only in application version. Packaged settings assets and translated content match source.

Source fingerprint `7096f3a43e03202a77016695ae8d936c1e0904d6e6487a8c19e8a0fb1c258538`. This is a source identifier, not an installable archive checksum.

## Still open

1. Review the source and UI before any commit, push or installation. A separately approved future installation requires exact commit CI, fresh preservation and safety checks.
2. Use the new startup probe in the private collector before serialisation. Preserve the original one-poll failures. The cause of the simultaneous gap is unproven.
3. Compare the native system, main unit, operating mode, limits and schedules against Settings on the same candidate. Confirm the currently paired devices, totals, history, saved Flows and real phone display. Observe natural fallback and recovery without changing connections.
4. Keep exact-runtime startup and soak checks separate. The 2.16.0 soak cannot qualify 2.16.1. Monitoring, accounting and control gates remain open.
