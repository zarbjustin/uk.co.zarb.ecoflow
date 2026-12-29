# Homey STREAM 2.19.0 • Sprints 164–166

Local candidate on top of the uncommitted 2.18.0 source, based on dabb068d0eb813df910caacef0f7bb622af1c160. No installed or hardware claim.

## Battery health and grid status

Open the existing STREAM 5000 Home Battery Repair health check to read the verified main. System Overview can show the result for up to five minutes. Units online versus expected refer to the system. Pack slot counts, SOC and reported health are a different scope. Treat positions as one snapshot. No permanent identity or remaining lifespan is inferred. The health check uses the existing three read-only SOC offsets from support, bracketed by pack count, firmware, member and main checks. It now costs 24 main requests instead of 21. A linked route adds two 5-request checks. Normal grouped monitoring remains six per main.

Two known consecutive grid states can show a transition. A gap, changed main, group, account, firmware or unknown state breaks the relevant evidence. A falling count must persist for at least one minute across fresh observations. Recovery is a return to a previously seen count. A simultaneous swap cannot be detected. Review relay and pack count evidence separately.

The cadence experiment is offline only. It uses the actual compiled request counts, a virtual 30-minute trace, a 10-second poll clock, rejection during contention and backoff. Simulated timing is a budget assumption. No firmware profile has earned automatic health polling or live alert delivery. Keep those gates closed pending measured request latency, unit and pack scope, disconnect recovery and an opt-in design.

## Unit inputs and circuits

System Overview shows recent per-unit PV, active outlet readings and available relay state. A temporary label stays in that view. Estimated Wh uses trapezoidal integration between consecutive reports less than 30 seconds apart. It resets across gaps. It never becomes a meter or feeds generation back into Homey Energy.

Advanced Flow • Compare two PV inputs. Use one Flow per pair of matched panels on one unit. Both ports must be fresh and active within two seconds of each other. At least five continuous minutes above the 4:1 divergence threshold with the stronger at 150 W or more gives one advisory. Use a notification. Check shading, panel rating and orientation. Missing, low or zero readings cannot diagnose a panel. No direct AC 5000 PV is inferred.

Advanced Flow • Read the second circuit. Confirm CT2 wiring and sign in the existing device settings before selecting a role. The role is temporary and follows the selected Flow input. Opposite load or generation direction prompts a review. No downstream load becomes an extra contributor. Three-phase display requires three same-receipt positions whose sum agrees with direct CT1. Wiring order, circuit ratings and actual three-phase operation remain unqualified.

Existing independent meter and EV cards retain their signatures. Settings show a recent comparison with receipt age, matched sample span and duration of a same-sign difference of 500 W or more. Direct readings must advance. Stale, repeated, relay-only and unaligned evidence cannot extend a comparison. EV demand is already included. An export never increases estimated import capacity.

## Validation

Node 22.23.4 and locked dependencies. All 2,848 tests passed. Homey CLI 4.5.3 verified validation and release consistency passed. Five existing timer warnings, no lint errors. Browser fixtures covered 320 px and 980 px, dark and light, in English, Dutch and German. The previous 113 Flow definitions and all 12 drivers remain intact. No additional permissions. Separate installation, natural daylight, actual outlet, pack and three-phase validation remain outstanding.
