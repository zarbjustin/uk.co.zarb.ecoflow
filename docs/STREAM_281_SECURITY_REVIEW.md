# EcoFlow STREAM 2.8.1 security and reliability review

24 December 2026 · Sprints 66–71 · Local Development candidate

The candidate starts from Sprint 64 at `225ee517e96f9f8c1ab685a23f7909630d908efb`.
Sprint 65 timing analysis stays in its own worktree. The implementation addresses
the eight items in the December defensive review and limits workflow permissions.
The GitHub organisation defaults have not been verified.

| Sprint | Changes | Verification |
| --- | --- | --- |
| 66 | App-account requests have a 15-second per-request wall deadline and a 4 MiB body limit. Errors, aborted responses and early closure settle the shared login. Both HTTP success and a valid service status are required. | Fake HTTPS and clock tests for both regional attempts, shared callers and a later successful login. Includes HTTP errors carrying a success body. |
| 67 | Developer MQTT accepts only the two selected TLS destinations on port 8883, validates certificate fields before connecting, checks exact subscribed topics and keeps raw broker errors out of logs. | Fake certificates and a local MQTT packet harness cover rejected hosts, ports and credentials, TLS verification and unrelated topics. |
| 68 | Realtime registration survives switching the transport off and on. Missing keys or a changed account retire the old session and abort certification. A new broker receives current listeners only. | Replays include key rotation, removal during an outage or a pending request, disposed and deleted listeners, late acknowledgements and shared subscriptions. |
| 69 | First-time Developer login stays in the pairing session. All six original drivers require a listed device identity and store at Add. Solar and microinverter recheck topology. A guarded settings operation handles replacement, realtime-only edits and explicit disconnection separately. | Covers cancellation, empty lists, selection changes, two simultaneous pairings, a stale settings page and failures after each of five writes. Chromium exercises English, German and Dutch. |
| 70 | Strict status parsing keeps malformed objects and upstream descriptions out of errors. Git and Homey exclude local diagnostics. Validation and publication request read-only contents with transient checkout credentials. The manual version workflow stages only named release files. | Synthetic private markers, malformed API envelopes, workflow guardrails and ignore checks. No GitHub workflow was dispatched. |
| 71 | Review the generated manifest, packaged runtime, regression suite and release gates separately. | Node 22, locked dependencies, Homey CLI 4.5.3 verified validation and packaged Modbus checks with synthetic responses. |

## Decisions and limits

Developer keys remain app-wide so existing devices can share one connection.
The settings page loads status only when the section opens. Stored keys are
never prefilled. A replacement requires both fields. Disconnect requires a
warning and confirmation, and removes only the Developer account fields.
The app-account sign-in, device identities, histories, Flow definitions and
Energy configuration are independent. A user with permission to the app can
call the new endpoint. This uses [Homey's default Web API authentication](https://apps.developer.homey.app/advanced/web-api),
without a public override or new manager permission. A revision check rejects
stale submissions. The confirmation flag expresses intent and is not an
additional privilege check.

Homey provides individual [settings writes](https://apps-sdk-v3.developer.homey.app/ManagerSettings.html).
A failed write triggers restoration. During a rotation, the old secret is
removed before changing the access key or region. The secret is written last.
If restoration also fails the code attempts to leave the connection disabled
and reports the failure. Power loss mid-write and persistent storage failure
still need hardware evidence. Add is the SDK pairing admission point.
Successful device creation after that event needs a separate native check.

The broker policy pins `mqtt.ecoflow.com` and `mqtt-e.ecoflow.com` over
`mqtts`. The [Open Platform API example](https://apis.io/apis/ecoflow/ecoflow-mqtt-api/)
and a [European developer API report](https://github.com/tolwi/hassio-ecoflow-cloud/issues/876)
support the two choices. They are not an exhaustive vendor guarantee. New
regional endpoints require separate evidence. Until then unsupported broker
destinations are rejected and devices with REST polling retain that path.
App-account WSS and local Modbus are separate transports.

## Next checks after separate approval

1. Review and commit this worktree, push the candidate branch and check CI at
   that exact commit. Do not include Sprint 65 tooling or canonical dirty work.
2. Preserve the previous archive and take a fresh private baseline before any
   approved non-clean update. Compare device and Flow identities, titles,
   settings, history, counter continuity and subscription diagnostics.
3. Verify the selected broker and native rendering without exposing keys.
   Use an isolated account or rig for explicit pairing cancellation,
   disconnect and rotation trials. A live household disconnect affects every
   device that uses the shared Developer API connection.
4. Keep all model, role, Energy, recovery, physical-control and soak evidence
   tied to the runtime tested. Do not transfer the 2.7.1 results to 2.8.1.
