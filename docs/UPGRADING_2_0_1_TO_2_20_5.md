# Updating EcoFlow STREAM on Homey Pro

**Version 2.0.1 to 2.20.5** · Keep your existing devices paired. Update the app in place so Homey can keep the same tiles, Insights history and Flow references.

## Check your Flows before updating

If you use an original STREAM battery, look for the **Set operating mode** action in Flows and Advanced Flows.

- **Self-powered** and **AI** are still supported.
- **Scheduled** and **Time-of-use** must be set in the EcoFlow app. An existing Flow that requests either mode will report an error and send no command. Later actions in that path may not run.

Check any steps that depend on that action, including error paths in Advanced Flow. If you rely on a schedule, check it in EcoFlow before you update. Homey won’t transfer a schedule for you.

## What to expect during the update

Choose a quieter time if you can. Take a screenshot of the kWh totals you want to compare. Homey Pro needs software version 12.4.0 or later. Separate charged and discharged totals in Homey Energy require 12.4.5 or later.

Homey restarts the app as part of the update. A tile may briefly show a dash or “Device unavailable”. A blank reading means the value is unknown. **Keep the device paired and give readings a few minutes to settle.**

A saved kWh total can return before live watts. Homey estimates energy from valid power readings, so a short period without readings can leave some energy uncounted. The app won’t guess how much you used. An inverter with no sunlight may stay quiet until daylight.

## Check your setup afterwards

1. Open the EcoFlow STREAM app settings in Homey and select **Check status**. The **System overview** shows the latest readings Homey has received.
2. Compare the same devices and kWh totals with your screenshot. Check Insights and your usual Homey Energy view. Totals can stay flat while a device is idle.
3. Check that each energy source is counted once. Keep a single whole-home grid meter. A second meter covering part of the property should stay outside the whole-home total.

## Which devices should I use?

- **Battery** · Use Home Battery for the linked system. Add a Unit Monitor only if you want to see an individual unit. A monitor adds no extra battery to Homey Energy.
- **Solar** · Keep your existing Solar device. If prompted after relinking original STREAM units, use Repair on that device to keep its history. STREAM 5000 Solar can cover a linked system. Check for existing per-unit Solar devices before adding it so the same panels aren’t counted twice.
- **Dual CT** · CT1 is the property feed. CT2 is optional and separate. A linked battery can provide live grid watts while the import and export totals wait for direct CT1 readings. Three-phase support remains a community trial.

## Optional features

You can leave your EcoFlow connection and battery settings as they are. Local Modbus monitoring is optional on supported STREAM 5000 systems. Keep **Cloud mode** and use **View only** for monitoring. Homey uses local readings for comparison and monitoring. They don’t change Energy totals or send battery commands.

For a practice Flow, start with a notification as the only action. Simulated events can run real actions you connect to them. The separate experimental reserve request is off by default. Leave it off for normal monitoring.

## If something looks wrong

If a total falls, stays blank after live readings return or stops moving during sustained use, keep the device paired. Note the device type, app version and time, and take a screenshot of the change. In app settings, select **Show integration support report**. Check the report for private details before sharing it privately with support. Keep account details, keys and raw diagnostics out of public posts.
