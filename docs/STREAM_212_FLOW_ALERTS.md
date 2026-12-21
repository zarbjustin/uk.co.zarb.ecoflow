# STREAM 2.1.2 · source health and Flow alerts

This candidate starts from 2.1.1 at `dfb8bca`. It adds monitoring options to existing devices. There is no new pairing, counter migration, control action, permission or Energy contributor. Installation and physical validation are separate decisions.

## Which reading should I use?

On **STREAM 5000 Home Battery**, open **Repair → Live system readings**. Check the source and age beside each measurement. The panel uses cached observations. It can show an inactive local reader, discovery or identity problems, delayed readings, mixed sources or a cloud fallback. When known, it shows seconds since a successful local check. An unavailable result cannot tell you which EcoFlow connection mode or permission is selected.

EcoFlow app sign-in supplies system reports. Optional developer credentials provide additional readings on supported devices. Optional local monitoring needs EcoFlow Modbus TCP access and the Home Battery widget option. View only is sufficient. Homey cannot change that permission. Battery activity comes from the verified system report. Small local wattages can differ near idle.

## Eight new cards

| Card | Example use | Behaviour |
|---|---|---|
| WHEN system charge crosses a level | Notify below 20% | Choose 1–99%. Requires a prior reading at least one percentage point on the opposite side. Equality is silent. |
| WHEN sustained battery activity changes | Tell me when discharge stops | Select start or stop and charging or discharging. A change needs repeated fresh system reports spanning two minutes. |
| WHEN a system reading becomes stale or recovers | Warn if battery power stops updating | Select battery level, power or state. Each has its own expiry. Only previously observed values can go stale. |
| WHEN the local reader is lost or recovers | Warn if local monitoring drops out | Requires successful local data first, then at least 30 seconds of observed absence. Disabling monitoring is silent. |
| AND system charge is above or below a level | Check whether charge is below 20% | Uses current system charge. Missing data stops the comparison, including inverted checks. |
| AND battery activity matches | Check for charging, discharging or idle | Uses the reported state. Stale power never implies idle. |
| AND the selected source has a current reading | Require local battery watts | Check charge or battery power from the system report or local monitor. Fallback cannot pass a local check. This condition does not switch the source of any other card. |
| WHEN original STREAM Solar stays at zero during verified generation | Check an existing Solar tile | Requires a single matching original Home Battery and repeated reports of at least 50 W while Solar reports zero for two minutes. |

The first seven cards belong to the aggregate STREAM 5000 Home Battery. They do not act on individual Unit Monitors. The Solar card belongs to original STREAM Solar only. It requires a verified common main, readings within 30 seconds of each other and successive observations no more than 75 seconds apart. Ambiguous scope, missing data, a changed route or darkness interrupts the check. A continuing discrepancy warns once. It cannot create generation or alter kWh. Converted systems and STREAM 5000 Solar need a separately verified reference before equivalent checks can be supported.

## Before wider release

- Review the picker on real Homey mobile devices, including generic cards, translations, icons and saved Flows. Compare the actual previous channel builds and the exact candidate. The offline upgrade rehearsal checks saved manifest contracts only.
- With approval, verify original Solar startup and daytime readings on an affected system. Check existing identity, Insights and totals. An unknown reporting route must still withhold readings. Never remove a device to test the fix.
- Check receipt expiry, a natural recovery, alerts and local monitoring with independent observations on eligible hardware. Keep the separate 2.1.1 installation and soak pinned to their own archive. Their results cannot qualify 2.1.2.
