'use strict';

import Homey from 'homey';
import { streamPairingHint } from '../../lib/stream5000PairingAccess';
import { registerCredentialHandlers, clientFromSettings } from '../../lib/pairing';
import { collectStreamUnits, groupByMainSn, householdBatteryName } from '../../lib/streamPairing';
import { observedAggregateSerials } from '../../lib/stream5000Pairing';

module.exports = class StreamDriver extends Homey.Driver {
  async onInit(): Promise<void> {
    this.registerFlowCards();
    this.log('STREAM driver initialised');
  }

  private registerFlowCards(): void {
    const { flow } = this.homey;

    // Conditions
    flow.getConditionCard('operating_mode_is').registerRunListener(
      (args: any) => {
        return args.device.reportedOperatingModeIs(args.mode);
      },
    );
    flow.getConditionCard('feed_in_enabled').registerRunListener(
      (args: any) => {
        return args.device.reportedFeedInEnabled();
      },
    );
    flow.getConditionCard('is_charging').registerRunListener((args: any) => {
      args.device.assertFlowReadings('core', ['measure_power']);
      return args.device.isCharging();
    });
    flow.getConditionCard('is_exporting').registerRunListener((args: any) => {
      args.device.assertFlowReadings('installation', ['measure_power.grid']);
      return args.device.isExporting();
    });
    flow.getConditionCard('solar_power_above').registerRunListener(
      (args: any) => {
        args.device.assertFlowReadings('installation', ['measure_power.pv']);
        return args.device.solarPowerIs('above', args.watts);
      },
    );
    flow.getConditionCard('solar_power_below').registerRunListener(
      (args: any) => {
        args.device.assertFlowReadings('installation', ['measure_power.pv']);
        return args.device.solarPowerIs('below', args.watts);
      },
    );
    flow.getConditionCard('charging_from_solar').registerRunListener(
      (args: any) => {
        args.device.assertFlowReadings('installation', ['measure_power', 'measure_power.pv', 'measure_power.load'], true);
        return args.device.isChargingFromSolar();
      },
    );
    flow.getConditionCard('solar_forecast_today').registerRunListener(
      (args: any) => args.device.solarForecastIs('today', args.direction, args.kwh),
    );
    flow.getConditionCard('solar_forecast_tomorrow').registerRunListener(
      (args: any) => args.device.solarForecastIs('tomorrow', args.direction, args.kwh),
    );
    flow.getConditionCard('electricity_price').registerRunListener(
      (args: any) => args.device.priceIs(args.direction, args.price),
    );
    flow.getConditionCard('electricity_price_negative').registerRunListener(
      (args: any) => args.device.priceIsNegative(),
    );
    flow.getConditionCard('battery_soc').registerRunListener(
      (args: any) => {
        args.device.assertFlowReadings('core', ['measure_battery']);
        return args.device.batterySocIs(args.direction, args.level);
      },
    );

    // Actions
    flow.getActionCard('refresh_now').registerRunListener((args: any) => args.device.flowRefresh());
    // Keep saved standard and Advanced Flows on the same guarded path as the replacement card.
    const setMode = (args: any) => args.device.flowSetOperatingMode(args.mode);
    flow.getActionCard('set_operating_mode').registerRunListener(setMode);
    flow.getActionCard('set_stream_operating_mode').registerRunListener(setMode);
    flow.getActionCard('set_backup_reserve').registerRunListener(
      (args: any) => args.device.flowSetBackupReserve(args.level),
    );
    flow.getActionCard('set_feed_in').registerRunListener(
      (args: any) => args.device.flowSetFeedIn(args.state === 'on'),
    );
    flow.getActionCard('set_charge_limit').registerRunListener(
      (args: any) => args.device.flowSetChargeLimit(args.level),
    );
    flow.getActionCard('set_discharge_limit').registerRunListener(
      (args: any) => args.device.flowSetDischargeLimit(args.level),
    );
    flow.getActionCard('prepare_for_cheap_import').registerRunListener(
      (args: any) => args.device.flowPrepareCheapImport(args.reserve),
    );
    flow.getActionCard('prepare_for_peak_export').registerRunListener(
      (args: any) => args.device.flowPreparePeakExport(args.reserve),
    );
    flow.getActionCard('release_for_export').registerRunListener(
      (args: any) => args.device.flowReleaseForExport(),
    );
    flow.getActionCard('set_electricity_price').registerRunListener(
      (args: any) => args.device.flowSetElectricityPrice(args.price),
    );

    // Trigger arg-matching for the battery threshold card
    flow.getDeviceTriggerCard('battery_level_crossed').registerRunListener((args: any, state: any) => {
      const up = state.prevSoc < args.level && state.soc >= args.level;
      const down = state.prevSoc > args.level && state.soc <= args.level;
      return (args.direction === 'above' && up) || (args.direction === 'below' && down);
    });

    // Grid import/export threshold-crossing triggers (fire only when rising through the arg).
    flow.getDeviceTriggerCard('grid_import_above').registerRunListener(
      (args: any, state: any) => state.prevPower < args.watts && state.power >= args.watts,
    );
    flow.getDeviceTriggerCard('grid_export_above').registerRunListener(
      (args: any, state: any) => state.prevPower < args.watts && state.power >= args.watts,
    );
  }

  async onPair(session: any): Promise<void> {
    const account = registerCredentialHandlers(this, session);

    account.bind(async () => {
      const client = account.pendingClient() ?? clientFromSettings(this);
      const units = await collectStreamUnits(client, { homey: this.homey, role: 'system' });
      const paired = observedAggregateSerials(this, 'Home Battery inventory could not be checked. Reopen pairing; existing devices are unchanged.');
      // A multi-unit STREAM installation is one household battery addressed by
      // its main SN. Only add the physical main-unit name when multiple systems
      // need to be distinguished from each other.
      const results: any[] = [];
      const groups = groupByMainSn(units);
      for (const [mainSn, groupUnits] of groups) {
        if (paired.has(mainSn.toUpperCase()) || groupUnits.some((unit) => paired.has(unit.device.sn.toUpperCase()))) continue;
        results.push({
          name: householdBatteryName(groupUnits, mainSn, groups.size > 1),
          data: { sn: mainSn },
          store: { mainSn },
        });
      }
      if (!results.length) throw new Error(streamPairingHint(this.homey, 'paired_system'));
      return results;
    });
  }
};
