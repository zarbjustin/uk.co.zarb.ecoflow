(function () {
  'use strict';

  // Use only the single settings snapshot. Rendering never asks a device for a reading.
  function render({ parent, summary, devices, partial, t, translate, add, line, flag }) {
    const s = key => translate('systems_panel.' + key);
    const main = key => translate('system_overview.' + key);
    const unknown = t('unknown');
    const age = seconds => seconds < 60 ? seconds + '\u00a0s' : Math.floor(seconds / 60) + '\u00a0min';
    const windowTime = minute => [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':');
    const batteries = devices.filter(d => ['stream', 'stream_5000_system'].includes(d.driver));
    const names = {
      stream: s('original'), stream_5000_system: t('system'), stream_micro: s('inverter'),
      stream_5000_solar: 'STREAM 5000 ' + s('solarSystem'), stream_solar: 'STREAM ' + s('solarSystem'),
      smartmeter: 'Smart Meter', smartmeter_dual_ct_energy: 'Dual CT',
    };
    function name(d) {
      if (d.label) {
        const matches = devices.filter(item => item.label === d.label);
        return d.label + (matches.length > 1 ? ' · ' + (matches.indexOf(d) + 1) : '');
      }
      const peers = devices.filter(other => other.driver === d.driver);
      return names[d.driver] + (peers.length > 1 ? ' ' + (peers.indexOf(d) + 1) : '');
    }
    function details(box, title, style) {
      const group = add(box, 'details', '', style);
      add(group, 'summary', title);
      return group;
    }

    const tracked = devices.filter(d => d.counters);
    const present = tracked.reduce((n,d) => n + d.counters.present, 0);
    const expected = tracked.reduce((n,d) => n + d.counters.expected, 0);
    const ratio = row => row.present + ' / ' + row.expected;
    if (expected) {
      line(summary, s('counterTitle'), ratio({present,expected}));
      if (present < expected) add(summary, 'p', s('counterGap'), 'connection-notice');
    }
    function sourceFields(box, d) {
      const rows = d.widget?.fields || {};
      const prefer = d.local === true && d.cloudOnly !== true;
      const header = details(box, s('view'), 'system-group');
      if (d.driver === 'stream_5000_system') {
        line(header, s('widgetSource'), typeof d.local === 'boolean'
          ? t(prefer ? 'prefer' : 'cloudOnly') : unknown);
      }
      for (const [field, label] of [
        ['systemBatteryW','power'], ['systemSoc','soc'], ['systemGridW','gridReading'],
        ['systemPvW','solarReading'], ['systemLoadW','load'],
      ]) {
        const r = rows[field];
        let text = unknown;
        if (r?.source === 'local') text = t('local');
        if (r?.source === 'solar') text = s('solarTile');
        if (['app','cloud'].includes(r?.source)) {
          text = prefer && field !== 'systemLoadW' ? s('fallbackShort') : t('cloud');
        }
        if (text !== unknown && Number.isFinite(r.ageSec)) text += ' · ' + age(r.ageSec);
        line(header, s(label), text);
      }
      const status = d.widget?.status;
      if (prefer && status !== 'ready') {
        const reason = {waiting:'waitLocal', scope:'verifyLocal', identity:'verifyLocal', busy:'busy', discovery:'discovery'};
        add(header, 'p', s(reason[status] || 'localUnavailable'), 'help');
      }
    }
    function schedules(box, tasks) {
      line(box, s('tasks'), Array.isArray(tasks) ? tasks.length : unknown);
      if (!tasks?.length) return;
      for (const task of tasks) {
        const time = Number.isInteger(task.startMinute) && Number.isInteger(task.endMinute)
          ? windowTime(task.startMinute) + ' – ' + windowTime(task.endMinute) : s('taskUnknown');
        const targets = [];
        if (Number.isFinite(task.chargeW)) targets.push(s('charge') + ' ' + task.chargeW + ' W');
        if (Number.isFinite(task.dischargeW)) targets.push(s('discharge') + ' ' + task.dischargeW + ' W');
        line(box, time, targets.join(' · ') || unknown);
      }
      add(box, 'p', s('taskHelp'), 'help');
    }
    function configuration(box, d, modern) {
      if (d.conflict || !d.link) {
        add(box, 'p', s(d.conflict ? 'duplicate' : 'unknownMain'), 'help');
        return;
      }
      const settings = d.config?.settings || {};
      const config = details(box, s('config'), 'system-group');
      if (modern) {
        line(config, s('mainModel'), d.model || unknown);
        line(config, s('anchor'), s(d.link === 'member' ? 'member' : 'mainUnit'));
        if (d.monitors?.length) {
          add(config, 'h4', s('unitMonitors'));
          for (const unit of d.monitors) line(config, s(unit.role === 'main' ? 'mainUnit' : 'member'), unit.model);
        }
        if (d.firmware) line(config, s('firmware'), d.firmware);
        else add(config, 'p', s('healthHint'), 'help');
      }
      if (d.config?.expired) add(config, 'p', s('expiredSettings'), 'help');
      if (!Object.keys(settings).length) {
        add(config, 'p', s('mainMissing'), 'help');
        return;
      }
      for (const key of ['reserve','level','lower','upper','input','output']) {
        if (!modern && ['reserve','input','output'].includes(key)) continue;
        const value = settings[key];
        const unit = ['input','output'].includes(key) ? ' W' : '%';
        line(config, main(key), key === 'reserve' ? flag(value) : Number.isFinite(value) ? value + unit : unknown);
      }
      if (modern) {
        schedules(config, settings.tasks);
        if (Number.isFinite(d.config.oldestSec)) line(config, s('configAge'), age(d.config.oldestSec));
      } else add(config, 'p', s('legacyNote'), 'help');
    }

    if (batteries.length) {
      add(parent, 'h3', s('systems'), 'system-title');
      add(parent, 'p', s('snapshot'), 'help');
    } else add(parent, 'p', partial ? t('partial') : s('noBatteries'), 'help');
    for (const d of batteries) {
      const modern = d.driver === 'stream_5000_system';
      const card = add(parent, 'article', '', 'system-card');
      const top = add(card, 'header', '', 'system-heading');
      const title = add(top, 'div', '');
      if (d.label) add(title, 'small', names[d.driver]);
      add(title, 'h3', name(d));
      const state = typeof d.available === 'boolean' ? t(d.available ? 'available' : 'unavailable') : unknown;
      add(top, 'span', state, d.available === true ? 'system-state is-ready' : 'system-state');
      const mode = d.config?.settings?.mode;
      let caption = unknown;
      if (['self_powered','intelligent_plus','custom'].includes(mode)) caption = main(mode);
      if (['ai','scheduled','tou'].includes(mode)) caption = s(mode);
      line(card, main('mode'), caption);
      if (d.counters) line(card, s('counterTitle'), ratio(d.counters));
      configuration(card, d, modern);
      if (!d.conflict) sourceFields(card, d);
      if (modern) {
        const automation = details(card, t('automation'), 'system-group');
        line(automation, t('preview'), flag(d.preview));
        line(automation, t('reserve'), flag(d.reserve));
        line(automation, t('pilot_control'), t('pilot_disabled'));
        add(automation, 'p', t('flowHelp'), 'help');
      }
    }
    if (tracked.length) {
      const list = details(parent, s('energyDetails'), 'system-card');
      for (const d of tracked) {
        line(list, name(d), ratio(d.counters));
        if (d.source === 'direct' || d.source === 'linked') add(list, 'p', s(d.source), 'help');
      }
      add(list, 'p', s('counterNote'), 'help');
    } else if (!partial) add(parent, 'p', s('noTotals'), 'help');
  }
  window.StreamSystems = { render };
}());
