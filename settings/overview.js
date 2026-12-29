(function () {
  'use strict';
  function mount(Homey) {
    const byId = id => document.getElementById(id);
    const t = key => Homey.__('overview.' + key);
    document.querySelectorAll('[data-overview]').forEach(node => { node.textContent = t(node.dataset.overview); });
    const refresh = byId('checkOverview');
    const message = byId('overviewMessage');
    const panels = byId('systemRows');
    const targets = ['overviewRows', 'localRows', 'energyRows', 'flowRows'].map(byId);
    const flag = v => typeof v === 'boolean' ? t(v ? 'on' : 'off') : t('unknown');
    function add(parent, tag, text, style) {
      const item = document.createElement(tag);
      item.textContent = text;
      if (style) item.className = style;
      parent.appendChild(item);
      return item;
    }
    function line(parent, label, value) {
      const row = add(parent, 'div', '', 'overview-line');
      add(row, 'span', label);
      add(row, 'strong', value);
    }
    const statuses = ['ready','expired','reset','inactive','unapplied','future','clock','missing','invalid'];
    function reading(status, age) {
      if (!statuses.includes(status)) return t('unknown');
      return t(status) + (Number.isSafeInteger(age) && age >= 0 && age <= 86400000 ? ' · ' + age + ' ms' : '');
    }
    function render(data) {
      if (!Array.isArray(data?.devices) || typeof data.partial !== 'boolean') throw Error();
      const devices = data.devices;
      const [summary, local, energy, flows] = targets;
      const count = (...ids) => devices.filter(d => ids.includes(d.driver)).length;
      const systems = devices.filter(d => d.driver === 'stream_5000_system');
      const meters = devices.filter(d => ['smartmeter','smartmeter_dual_ct_energy'].includes(d.driver));
      line(summary, t('count'), devices.length);
      line(summary, t('available'), devices.filter(d => d.available === true).length);
      line(summary, t('unavailable'), devices.filter(d => d.available === false).length);
      const unknown = devices.filter(d => typeof d.available !== 'boolean').length;
      if (unknown) line(summary, t('unknown'), unknown);
      if (data.partial) add(summary, 'p', t('partial'), 'connection-notice');
      window.StreamSystems.render({ parent: panels, summary, snapshotVersion: data.version, devices, partial: data.partial,
        t, translate: key => Homey.__(key), add, line, flag });
      line(energy, t('grid'), meters.length);
      meters.forEach((d,i) => {
        const label = d.driver === 'smartmeter' ? 'Smart Meter' : 'Dual CT';
        line(energy, d.label || (label + ' ' + (i+1)), t(['included','not_included'].includes(d.role) ? d.role : 'unreviewed'));
      });
      if (meters.length > 1 && meters.filter(d => d.role !== 'not_included').length > 1) {
        add(energy, 'p', t('overlap'), 'connection-notice');
      }
      line(energy, t('batteries'), count('stream','stream_5000_system'));
      line(energy, t('solar'), count('stream_solar','stream_5000_solar'));
      line(energy, t('units'), count('stream_unit','stream_5000_unit','stream_ac5000'));
      if (!systems.length) [local, flows].forEach(box => add(box, 'p', t(data.partial ? 'partial' : 'noSystem'), 'help'));
      systems.forEach((d,i) => {
        const label = d.label || (t('system') + ' ' + (i+1));
        [local, flows].forEach(box => add(box, 'h3', label));
        line(flows, t('preview'), flag(d.preview));
        line(flows, t('reserve'), flag(d.reserve));
        line(flows, t('pilot_practice'), flag(d.practice));
        line(local, t('modbus'), flag(d.local));
        if (d.local !== true) return;
        line(local, t('widget'), typeof d.cloudOnly === 'boolean' ? t(d.cloudOnly ? 'cloudOnly' : 'prefer') : t('unknown'));
        const p = d.comparison;
        if (!p || d.available !== true) {
          add(local, 'p', t(d.available === false ? 'unavailable' : 'unknown'));
          return;
        }
        line(local, t('local'), reading(p.localStatus,p.localAgeMs));
        line(local, t('cloud'), reading(p.cloudStatus,p.cloudAgeMs));
        if (Number.isSafeInteger(p.gapMs) && p.gapMs >= 0 && p.gapMs <= 86400000) line(local, t('gap'), p.gapMs + ' ms');
        add(local, 'p', t(['paired','timing'].includes(p.result) ? p.result : 'blocked'), 'help');
        if (p.result === 'paired' && p.localStatus === 'ready' && p.cloudStatus === 'ready'
            && ['same','oneIdle','lowOpposite','opposite'].includes(p.direction)) {
          add(local, 'h4', t('direction'));
          add(local, 'p', t(p.direction), 'help');
        }
        if (p.cloudStatus === 'ready' && statuses.includes(p.localStatus) && p.localStatus !== 'ready') add(local, 'p', t('fallback'), 'help');
      });
      if (systems.length) {
        line(flows, t('pilot_control'), t('pilot_disabled'));
        if (systems.some(system => system.preview === true)) add(flows, 'p', t('pilot_note'), 'help');
        const checks = add(flows, 'dl', '', 'control-checks');
        for (const [key, help] of [['permission','permissionHelp'],['limits','limitsHelp'],
          ['ownership','ownershipHelp'],['stopPath','stopHelp']]) {
          add(checks, 'dt', t('pilot_' + key));
          add(checks, 'dd', t(help));
        }
      }
      if (typeof data.version === 'string' && /^\d+\.\d+\.\d+$/.test(data.version)) byId('appVersion').textContent = 'v' + data.version;
      message.textContent = t('asOf') + ' ' + new Date().toLocaleString();
      targets.slice(1).forEach(box => add(box, 'p', message.textContent, 'help'));
    }
    function reset() {
      panels.replaceChildren();
      targets.forEach(node => node.replaceChildren());
      byId('appVersion').textContent = '';
    }
    function initialise() {
      reset();
      targets.slice(1).forEach(box => add(box, 'p', t('start'), 'help'));
      message.textContent = '';
    }
    let cancel;
    initialise();
    window.addEventListener('pagehide', () => {
      if (cancel) cancel(true);
      initialise();
    });
    refresh.addEventListener('click', () => {
      if (refresh.disabled) return;
      refresh.disabled = true;
      reset();
      message.textContent = t('loading');
      let done = false;
      const timer = setTimeout(() => finish(true), 10000);
      function finish(err, data) {
        if (done) return;
        done = true;
        cancel = null;
        clearTimeout(timer);
        refresh.disabled = false;
        try {
          if (err) throw Error();
          render(data);
        } catch {
          reset();
          message.textContent = t('failed');
        }
      }
      cancel = finish;
      try { Homey.api('GET', '/settings-overview', null, finish); } catch { finish(true); }
    });
  }
  window.StreamOverview = { mount };
}());
