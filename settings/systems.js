(function () {
  'use strict';

  // Use only the single settings snapshot. Rendering never asks a device for a reading.
  function render({ parent, summary, snapshotVersion, devices, partial, t, translate, add, line, flag }) {
    const c = key => translate('checks.' + key);
    const s = key => translate('systems_panel.' + key);
    const main = key => translate('system_overview.' + key);
    const unknown = t('unknown');
    const age = seconds => seconds < 60 ? seconds + '\u00a0s' : Math.floor(seconds / 60) + '\u00a0min';
    const duration = ms => ms >= 1000 ? (ms / 1000) + ' s' : ms + ' ms';
    const windowTime = minute => [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':');
    const batteries = devices.filter(d => ['stream', 'stream_5000_system'].includes(d.driver));
    const names = {
      stream_socket:'STREAM Socket', smartmeter_dual_ct_preview:'Dual CT · ' + c('unit'),
      stream: s('original'), stream_5000_system: t('system'), stream_micro: s('inverter'),
      stream_5000_solar: 'STREAM 5000 ' + s('solarSystem'), stream_solar: 'STREAM ' + s('solarSystem'),
      smartmeter: 'Smart Meter', smartmeter_dual_ct_energy: 'Dual CT',
    };
    function name(d) {
      if (d.label) {
        const matches = devices.filter(item => item.label === d.label);
        return d.label + (matches.length > 1 ? ' · ' + (matches.indexOf(d) + 1) : '');
      }
      if (!names[d.driver]) {
        const label = d.driver === 'stream_unit' ? s('original') : 'STREAM 5000';
        return label + ' · ' + c('unit') + ' ' + (devices.indexOf(d) + 1);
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
    function setup(card, d, modern) {
      const box = details(card, c('setup'), 'system-group');
      const source = index => Number.isInteger(index) && devices[index] ? name(devices[index]) : c('unverified');
      if (d.available === false) add(box, 'p', c('offline'), 'help');
      line(box, c('reporter'), d.link && !d.conflict ? (d.model || s('original')) : c('unverified'));
      line(box, s('solarSystem'), source(d.solarIndex));
      line(box, c('property'), source(d.meterIndex));
      if (modern) {
        if (d.support) line(box, c('compatibility'), c(d.support.status === 'checked' ? 'compared' : 'noData'));
        line(box, c('packs'), Number.isInteger(d.packs) ? d.packs : unknown);
        line(box, c('localSetup'), d.local === false ? c('setupNeeded') : d.local === true
          && d.widget?.status === 'ready' ? t('available') : c('noData'));
        line(box, c('commands'), d.practice ? c('simulation') : c('unsupported'));
        if (d.model === 'STREAM AC 5000') add(box, 'p', c('ac'), 'help');
        add(box, 'p', c('permissions'), 'help');
      }
      add(box, 'p', c('accounts'), 'help');
      const guide = add(box, 'a', t('connections'), 'check-link');
      guide.href = '#connections';
      guide.onclick = () => { document.getElementById('connections').open = true; };
      add(box, 'p', c('repair'), 'help');
    }

    const r = key => translate('recovery_view.' + key);
    const stages = ['opening','main','closing'];
    function showTiming(box, timing) {
      const panel = details(box, r('timing'), 'system-group stage-timing');
      add(panel, 'p', r('budget'), 'help');
      for (const key of stages) {
        const value = timing[key];
        if (!value) continue;
        line(panel, r(key) + ' (' + value.attempts + ')', duration(value.lastMs) + ' / ' + duration(value.peakMs));
        line(panel, r('left'), duration(value.leftMs));
      }
      const f = timing.failure;
      if (f) {
        line(panel, r('timeout'), r(f.stage));
        line(panel, r('spent'), duration(f.spentMs) + ' / ' + duration(f.leftMs));
        line(panel, r('fallback'), r(f.fallback));
      }
    }
    function showComparison(box, h, a) {
      const panel = details(box, r('differences'), 'system-group power-outcomes');
      line(panel, r('total'), a.total + ' / ' + a.pairs);
      line(panel, c('steps'), h.steps);
      line(panel, r('withoutStep'), a.withoutStep);
      line(panel, r('unanchored'), a.unanchored);
      add(panel, 'p', r('next'), 'help');
      line(panel, c('settled'), h.settled);
      line(panel, r('middle'), a.middle);
      line(panel, c('persistent'), h.persistent);
      line(panel, r('broken'), a.broken);
      line(panel, r('pending'), a.pending);
      add(panel, 'p', r('runHelp'), 'help');
      for (const key of ['single','double','sustained','cut','longestRun']) line(panel, r(key), a[key]);
      add(panel, 'p', r('order'), 'help');
      line(panel, r('localLater'), a.localLarge + ' / ' + a.localLater);
      line(panel, r('cloudLater'), a.cloudLarge + ' / ' + a.cloudLater);
      line(panel, r('together'), a.togetherLarge + ' / ' + a.together);
    }
    function showGaps(box, h) {
      const panel = details(box, r('ctHistory'), 'system-group ct-recovery');
      if (h.current) line(panel, r('current'), r(h.current.cause) + ' · ' + duration(h.current.ms));
      if (h.last) {
        line(panel, r('completed'), r(h.last.cause) + ' · ' + duration(h.last.ms));
        line(panel, r('via'), r(h.last.via));
        line(panel, r('since'), age(h.last.ageSec));
      }
      for (const key of ['expired','netOnly','otherGap','unresolved','noWatts','unavailable']) line(panel, r(key), h[key]);
      add(panel, 'p', r('coverage'), 'help');
    }
    function health(card, h) {
      const box = details(card, c('health'), 'system-group');
      line(box, s('power') + ' · ' + c('events'), h.lost + ' / ' + h.returned);
      line(box, s('soc') + ' · ' + c('events'), h.socLost + ' / ' + h.socReturned);
      if (h.returned) line(box, c('longest'), duration(h.longestMs));
      for (const key of ['opening','reading','closing','other']) line(box, c(key), h[key]);
      if (h.timing) showTiming(box, h.timing);
      if (h.comparison) showComparison(box, h, h.comparison);
      else for (const key of ['steps','persistent','settled']) line(box, c(key), h[key]);
      add(box, 'p', c('healthHelp'), 'help');
    }

    function generation(box, g, micro) {
      const view = details(box, c('solarTrace'), 'system-group solar-trace');
      line(view, c('coverage'), c(g.kind));
      if (g.members) line(view, c('monitored'), g.members);
      if (g.originals) line(view, s('original') + ' · ' + c('unit'), g.originals);
      add(view, 'p', c(g.status), 'help');
      if (g.failed) add(view, 'p', c('write_failed'), 'connection-notice');
      if (g.inputs.length) line(view, c('inputs'), g.inputs.map(i => 'PV' + i).join(', '));
      for (const field of ['receiptSec','creditSec','confirmedSec']) {
        line(view, c(field), Number.isFinite(g[field]) ? age(g[field]) : unknown);
      }
      if (g.durationMs && g.creditSec != null) line(view, c('duration'), duration(g.durationMs));
      add(view, 'p', c(micro ? 'microHelp' : 'solarHelp'), 'help');
    }

    function history(card, records) {
      const box = details(card, c('history'), 'system-group check-history');
      add(box, 'p', c(records === null ? 'unsaved' : 'historyHelp'), 'help');
      const wh = v => Number(v.toPrecision(5)) + ' Wh';
      for (const item of records || []) {
        const from = new Date(item.start).toLocaleString();
        const to = new Date(item.end).toLocaleString();
        const check = details(box, from + ' – ' + to + ' · ' + c(item.state), 'system-group');
        if (!item.rows) add(check, 'p', c('excludedHelp'), 'help');
        for (const r of item.rows || []) {
          const title = c(r.name);
          line(check, title, c(r.status));
          if (r.excluded) add(check, 'p', c(r.excluded === 'coverage' ? 'gap' : r.excluded), 'help');
          if (!Number.isFinite(r.nativeWh)) continue;
          line(check, 'EcoFlow · ' + r.elapsedSec + ' s', wh(r.nativeWh));
          line(check, c('spacing'), wh(r.resolutionWh));
          if (!Number.isFinite(r.homeyWh)) continue;
          line(check, 'Homey', wh(r.homeyWh));
          line(check, c('difference'), wh(r.differenceWh));
          line(check, c('skew'), r.skewSec + ' s');
        }
      }
    }

    function compatibility(info) {
      const fields = {};
      const allowed = ['role','firmware','soc','battery','grid','pv','load','charged','discharged',
        'generated','consumed','imported','exported','packs','pack1','pack2','pack3','input1','input2','input3','input4'];
      for (const key of allowed) {
        const v = info.fields?.[key];
        if (['read','unsupported','unavailable','invalid','untested','readable','unverified'].includes(v)) fields[key] = v;
      }
      const model = ['es21','es22'].includes(info.model) ? info.model : 'unknown';
      const role = ['main','member'].includes(info.role) ? info.role : 'unknown';
      const firmware = typeof info.firmware === 'string' && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(info.firmware)
        ? info.firmware : undefined;
      const states = ['discovery','busy','identity','invalid','timeout','protocol','unavailable','untested','checked','expired'];
      const status = states.includes(info.status) ? info.status : 'untested';
      return {model,role,firmware,connection:'modbus',status,fields};
    }
    const m = key => translate('measurements.' + key);
    const amount = (n, unit) => Number.isFinite(n) ? Number(n.toFixed(2)) + unit : unknown;
    function checked(card, h) {
      const i = key => translate('installation_evidence.' + key);
      const box = details(card, m('checked'), 'system-group');
      line(box, m('age'), age(h.ageSec));
      line(box, m('reporting'), amount(h.online, '') + ' / ' + amount(h.expected, ''));
      line(box, i('grid'), h.grid ? i(h.grid) : unknown);
      if (h.event) add(box, 'p', m('transition'), 'help');
      line(box, i('cells'), amount(h.low, ' °C') + ' – ' + amount(h.high, ' °C'));
      line(box, i('systemFaults'), amount(h.faults, ''));
      line(box, i('mainErrors'), amount(h.errors, ''));
      line(box, c('packs'), amount(h.slots?.length, ''));
      for (const [n, slot] of (h.slots || []).entries()) {
        line(box, m('slot') + ' ' + (n + 1) + ' · SOC / SOH', amount(slot.soc, '%') + ' / ' + amount(slot.health, '%'));
      }
      if (h.missing || h.restored) add(box, 'p', m(h.missing ? 'loss' : 'restored'), 'connection-notice');
      add(box, 'p', m('packHelp'), 'help');
    }
    function channels(group, rows) {
      const box = details(group, m('channel'), 'system-group');
      for (const ch of rows) {
        const title = ch.solar ? 'PV' + ch.index : m('backup') + (ch.index || '');
        line(box, title, amount(ch.watts, ' W') + (ch.ageSec == null ? '' : ' · ' + age(ch.ageSec)));
        if (ch.solar) {
          if (ch.wh != null) line(box, '≈ ' + title, amount(ch.wh, ' Wh') + ' / ' + ch.seconds + ' s');
          const label = add(box, 'label', m('label') + ' · ' + title, 'help');
          const input = add(label, 'input', '');
          input.type = 'text';
          input.autocomplete = 'off';
          input.maxLength = 32;
          input.style.maxWidth = '100%';
          input.style.boxSizing = 'border-box';
          input.oninput = () => { label.firstChild.textContent = title + ' · ' + (input.value || m('label')); };
        } else if (ch.state != null) line(box, title, m(ch.state ? 'on' : 'off'));
      }
      add(box, 'p', m('estimate'), 'help');
    }
    function circuits(box, view) {
      if (view.phases) {
        view.phases.forEach((watts, i) => line(box, 'CT1 · ' + (i + 1), amount(watts, ' W')));
        add(box, 'p', m('gridNote'), 'help');
      }
      if (view.circuit) {
        line(box, 'CT2 · ' + m(view.circuit.role), amount(view.circuit.watts, ' W'));
        add(box, 'p', m('downstream'), 'help');
      }
      const ref = view.comparison?.reference;
      if (ref) {
        line(box, m('ref') + ' · ' + ref.source.toUpperCase(), amount(ref.difference, ' W') + ' · ' + age(ref.age));
        line(box, m('paired'), ref.samples + ' / ' + ref.covered + ' s');
        line(box, m('held'), ref.held + ' s');
      }
      const ev = view.comparison?.ev;
      if (ev) {
        line(box, 'EV', amount(ev.watts, ' W') + ' · ' + age(ev.age));
        line(box, m('room'), amount(ev.headroom, ' W'));
      }
    }
    const advice = key => translate('decisions.' + key);
    function decisions(card, d) {
      if (!d.activity && !d.plan) return;
      const box = details(card, advice('title'), 'system-group');
      if (d.activity) {
        const a = d.activity;
        line(box, advice('window'), advice(a.status));
        if (Number.isFinite(a.watts)) line(box, advice('requested'), amount(a.watts, ' W'));
        if (Number.isFinite(a.measured)) line(box, advice('observed'), amount(a.measured, ' W'));
        if (a.seconds) line(box, advice('duration'), a.seconds + ' s');
        add(box, 'p', advice('caution'), 'help');
      }
      if (d.plan) {
        line(box, advice('demand'), amount(d.plan.demand_kwh, ' kWh'));
        line(box, advice('delivered'), amount(d.plan.delivered_kwh, ' kWh'));
        line(box, advice('gapKwh'), amount(d.plan.shortfall_kwh, ' kWh'));
        line(box, advice('pv'), amount(d.plan.forecast_minutes, ' min'));
        line(box, advice('cost'), amount(d.plan.import_cost, ' ' + d.plan.currency));
        add(box, 'p', advice('snapshot'), 'help');
      }
    }
    function recipes(root) {
      const box = details(root, advice('recipes'), 'system-card recipe-list');
      add(box, 'p', advice('notify'), 'help');
      const items = [
        ['price', 'battery_plan_interval', 'capacity'],
        ['charging', 'stream_5000_window_activity', 'schedule'],
        ['runtime', 'battery_read_runtime', 'capacity'],
        ['sun', 'solar_surplus_held', 'surplus'],
        ['grid', 'meter_reading_health', 'direct'],
        ['ev', 'meter_headroom_above_held', 'direct'],
        ['recovery', 'stream_5000_local_changed', 'local'],
        ['other', 'meter_peak_preview', 'direct'],
      ];
      for (const [key, id, need] of items) {
        const panel = details(box, advice('case_' + key), 'system-group');
        line(panel, advice('card'), translate('recipe_cards.' + id));
        add(panel, 'p', advice('how_' + key), 'help');
        const ready = devices.filter(d => {
          if (!d.available || d.conflict || partial) return false;
          if (need === 'schedule') return d.link && d.driver === 'stream_5000_system'
            && ['match','waiting','mismatch'].includes(d.activity?.status);
          if (need === 'local') return d.link && d.driver === 'stream_5000_system'
            && d.local === true && d.widget?.status === 'ready' && !d.cloudOnly;
          if (need === 'direct') return d.driver === 'smartmeter_dual_ct_energy' && d.guide?.direct;
          if (need === 'capacity') return ['stream','stream_5000_system'].includes(d.driver) && d.link && d.guide?.capacity;
          return ['stream_solar','stream_5000_solar'].includes(d.driver) && d.guide?.surplus;
        });
        if (ready.length) line(panel, advice('inputs'), ready.map(name).join(', '));
        else add(panel, 'p', advice('need_' + need), 'help');
      }
    }

    function inventory(parent) {
      const others = devices.filter(d => !batteries.includes(d) && !d.generation);
      if (!others.length) return;
      const group = details(parent, c('roles'), 'system-card roles');
      add(group, 'p', c('scopeHelp'), 'help');
      for (const d of others) {
        const role = ['not_included','included','unreviewed'].includes(d.role) ? t(d.role) : null;
        const state = typeof d.available === 'boolean' ? t(d.available ? 'available' : 'unavailable') : unknown;
        line(group, name(d), role || state);
        if (d.channels?.length) channels(group, d.channels);
        if (d.inputs?.length) line(group, c('inputs'), d.inputs.map(i => 'PV' + i).join(', '));
      }
    }
    // Only summary counts, never raw power or timestamps, leave this view.
    const countsForReport = (obj, fields) => Object.fromEntries(fields.filter(k =>
      Number.isSafeInteger(obj[k]) && obj[k] >= 0).map(k => [k, obj[k]]));
    function report(parent) {
      const rows = devices.filter(d => d.support || d.health || d.checks?.length || d.ct || d.generation);
      if (!rows.length) return;
      const box = details(parent, c('report'), 'system-card support-check');
      add(box, 'p', c('reportHelp'), 'help');
      const data = rows.map(d => {
        const item = {driver:d.driver};
        if (d.support) item.compatibility = compatibility(d.support);
        if (d.health) {
          item.recovery = {};
          for (const key of ['lost','returned','socLost','socReturned','opening','reading','closing','other','steps','persistent','settled']) {
            if (Number.isSafeInteger(d.health[key]) && d.health[key] >= 0) item.recovery[key] = d.health[key];
          }
          if (d.health.comparison) Object.assign(item.recovery, countsForReport(d.health.comparison,
            ['pairs','total','pending','middle','broken','withoutStep','unanchored','localLater','cloudLater',
             'together','localLarge','cloudLarge','togetherLarge','single','double','cut','sustained','longestRun']));
          const timing = d.health.timing;
          if (timing) {
            item.stages = {};
            for (const key of stages) if (timing[key]) item.stages[key] =
              countsForReport(timing[key], ['attempts','lastMs','peakMs','leftMs']);
            const f = timing.failure;
            if (f && stages.includes(f.stage) && ['app','cloud','unknown','none'].includes(f.fallback)) {
              item.stages.failure = {stage:f.stage,fallback:f.fallback,...countsForReport(f,['leftMs','spentMs'])};
            }
          }
        }
        if (d.ct) {
          item.ct = countsForReport(d.ct, ['losses','returns']);
          const h = d.ct.history;
          if (h) {
            Object.assign(item.ct, countsForReport(h, ['expired','netOnly','otherGap','unresolved','noWatts','unavailable']));
            for (const key of ['current','last']) {
              const v = h[key];
              if (!v || !['expired','netOnly','otherGap'].includes(v.cause)) continue;
              item.ct[key] = {cause:v.cause,...countsForReport(v, ['ms'])};
              if (key === 'last' && ['direct','relay'].includes(v.via)) item.ct.last.via = v.via;
            }
          }
        }
        if (d.generation) item.solar = {kind:d.generation.kind,status:d.generation.status,failed:d.generation.failed};
        if (d.checks?.length) item.windows = d.checks.map(x => ({
          result:x.state, fields:x.rows?.map(y => [y.name,y.status,...(y.excluded ? [y.excluded] : [])]),
        }));
        return item;
      });
      const area = add(box, 'textarea', '', 'support-report');
      area.setAttribute('aria-label', c('report'));
      area.readOnly = true;
      area.value = JSON.stringify({schema:1, version:snapshotVersion, devices:data}, null, 2);
      const select = add(box, 'button', c('select'), 'secondary-action');
      select.type = 'button';
      select.onclick = () => { area.focus(); area.select(); };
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
      setup(card, d, modern);
      decisions(card, d);
      if (modern && d.packCheck) checked(card, d.packCheck);
      if (d.health) health(card, d.health);
      if (modern) history(card, d.checks);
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
        if (d.counterReadError) add(list, 'p', c('readError'), 'connection-notice');
        if (d.generation) generation(list, d.generation, d.driver === 'stream_micro');
        if (d.circuits) circuits(list, d.circuits);
        if (d.ct) {
          line(list, 'CT1 · ' + c('events'), d.ct.losses + ' / ' + d.ct.returns);
          if (d.ct.gapSec != null) line(list, c('lastGap'), age(d.ct.gapSec));
          if (d.ct.history) showGaps(list, d.ct.history);
          add(list, 'p', c('independent'), 'help');
        }
        if (d.source === 'direct' || d.source === 'linked') add(list, 'p', s(d.source), 'help');
      }
      add(list, 'p', s('counterNote'), 'help');
    } else if (!partial) add(parent, 'p', s('noTotals'), 'help');
    recipes(parent);
    inventory(parent);
    report(parent);
  }
  window.StreamSystems = { render };
}());
