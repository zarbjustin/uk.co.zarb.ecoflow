import { valid } from './energyAdvice';
import { currentAdvice } from './windowAdvice';
import { unitSnapshot } from './unitChannels';
import type { SettingsInventory } from './settingsSystems';
import { recentChecks } from './comparisonHistory';
import { comparisonSummary, reliabilitySummary } from './streamReliability';
import { supportSnapshot } from './streamCompatibility';

type Row = Record<string, any>;
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const states = ['offline', 'expired', 'waiting', 'conflict', 'unverified', 'mismatch', 'blocked', 'partial',
  'zero', 'anchor', 'generating', 'precision', 'invalid', 'write_failed'];

// Project only counts, durations and known categories. An incomplete diagnostic
// must never hide the rest of the device or add a raw error to a support report.
function stageHistory(raw: any) {
  if (!raw) return undefined;
  const history: Row = {};
  for (const key of ['opening', 'main', 'closing']) {
    const stage = raw[key];
    if (!stage || !count(stage.attempts) || !stage.attempts) continue;
    const {
      attempts, lastMs, peakMs, leftMs,
    } = stage;
    if ([lastMs, peakMs, leftMs].every(count) && lastMs <= peakMs && peakMs <= 60000 && leftMs <= 8000) {
      history[key] = {
        attempts, lastMs, peakMs, leftMs,
      };
    }
  }
  const issue = raw.failure;
  if (issue && ['opening', 'main', 'closing'].includes(issue.stage)
    && ['app', 'cloud', 'none', 'unknown'].includes(issue.fallback)
    && count(issue.spentMs) && issue.spentMs <= 60000 && count(issue.leftMs) && issue.leftMs <= 8000) {
    const {
      stage, fallback, spentMs, leftMs,
    } = issue;
    history.failure = {
      stage, fallback, spentMs, leftMs,
    };
  }
  return Object.keys(history).length ? history : undefined;
}

function gridHistory(h: any) {
  if (!h || ![h.expired, h.netOnly, h.otherGap, h.noWatts, h.unavailable, h.unresolved].every(count)) return undefined;
  const {
    expired, netOnly, otherGap, noWatts, unavailable, unresolved, current, last,
  } = h;
  const validGap = (v: any) => v && count(v.ms) && ['expired', 'netOnly', 'otherGap'].includes(v.cause);
  return {
    expired,
    netOnly,
    otherGap,
    noWatts,
    unavailable,
    unresolved,
    current: validGap(current) ? { cause: current.cause, ms: current.ms } : undefined,
    last: validGap(last) && count(last.ageSec) && ['direct', 'relay'].includes(last.via)
      ? {
        cause: last.cause, ms: last.ms, via: last.via, ageSec: last.ageSec,
      } : undefined,
  };
}

// These links are local to one response. They confer no Energy or control rights.
export function projectChecks(inventory: SettingsInventory, mains: Map<Row, string>, now: number, incomplete: () => void) {
  const links = new Map<Row, Row[]>();
  const meters = inventory.filter(({ row }) => ['smartmeter', 'smartmeter_dual_ct_energy'].includes(row.driver)
    && row.role !== 'not_included');
  const attach = (row: Row, main: string) => {
    if (!main || typeof main !== 'string') return;
    const matching = [...mains].filter(([, key]) => key === main);
    if (matching.length !== 1 || matching[0][0].conflict) return;
    const battery = matching[0][0];
    links.set(battery, [...(links.get(battery) || []), row]);
  };
  for (const { device, row } of inventory) {
    try {
      if (['stream_unit', 'stream_5000_unit', 'stream_ac5000'].includes(row.driver) && row.available === true) {
        const channels = unitSnapshot(device, now);
        if (channels?.length) row.channels = channels;
        const fields = device.getReadingDiagnostics?.();
        if (fields) {
          row.inputs = [1, 2, 3, 4].filter((i) => {
            const key = `stream_unit_power_pv${i}`;
            if (fields[key]?.stale !== false || device.hasCapability?.(key) === false) return false;
            const watts = device.getCapabilityValue(key);
            return Number.isFinite(watts) && watts > 0 && watts <= 100000;
          });
        }
      }
      if (row.available && !row.conflict && device.energyWatch?.view) {
        try {
          const solar = ['stream_solar', 'stream_5000_solar'].includes(row.driver);
          const v = device.energyWatch.view(now, solar, false);
          row.guide = {
            capacity: !!row.link && valid(v.usable, now),
            direct: valid(v.direct, now),
            surplus: solar && valid(v.solar, now) && valid(v.surplus, now),
          };
        } catch { /* Optional preview requires complete same-scope input. */ }
      }
      if (row.link && row.available && !row.conflict) {
        const plan = currentAdvice(device, now);
        if (plan) row.plan = plan;
        if (row.driver === 'stream_5000_system') row.activity = device.activityStatus?.(now);
      }
      const support = supportSnapshot(device, now, row.firmware);
      if (support) row.support = support;
      if (row.driver === 'stream_5000_system') {
        const checks = recentChecks(device);
        if (checks === null || checks?.length) row.checks = checks;
        const h = row.local && !row.conflict && reliabilitySummary(device);
        if (h) {
          row.health = {
            lost: h.powerLosses,
            returned: h.powerReturns,
            longestMs: h.powerMaxMs,
            socLost: h.socLosses,
            socReturned: h.socReturns,
            opening: h.timeoutOpening,
            reading: h.timeoutMain,
            closing: h.timeoutClosing,
            other: h.timeoutUnattributed,
            comparison: comparisonSummary(h),
            timing: stageHistory(device.localReadTiming?.()),
            steps: h.difference500AfterStep,
            persistent: h.difference500Next500,
            settled: h.difference500NextUnder100,
          };
        }
      }
      if (row.driver === 'smartmeter_dual_ct_energy') {
        if (row.available) {
          const view = device.settingsCircuits?.(now);
          if (view?.phases || view?.comparison || view?.circuit) row.circuits = view;
        }
        const evidence = device.settingsGrid?.(now);
        if (evidence && count(evidence.interruptions) && count(evidence.recoveries)) {
          row.ct = {
            history: gridHistory(evidence.history),
            losses: evidence.interruptions,
            returns: evidence.recoveries,
            gapSec: count(evidence.gapSec) ? evidence.gapSec : null,
          };
          if (meters.length === 1 && row.role === 'included' && row.available) attach(row, evidence.main);
        }
      }
      if (!['stream_solar', 'stream_5000_solar', 'stream_micro'].includes(row.driver)) continue;
      const evidence = device.settingsSolar?.(now);
      const p = evidence?.progress;
      if (!p || !states.includes(p.status) || !['micro', 'unit', 'linked', 'original'].includes(evidence.kind)) continue;
      const inputs = Array.isArray(evidence.inputs) ? [1, 2, 3, 4].filter((n) => evidence.inputs.includes(n)) : [];
      row.generation = {
        kind: evidence.kind,
        status: p.status,
        failed: p.failed === true,
        receiptSec: count(p.receiptSec) ? p.receiptSec : null,
        creditSec: count(p.creditSec) ? p.creditSec : null,
        durationMs: count(p.durationMs) ? p.durationMs : null,
        confirmedSec: count(p.confirmedSec) ? p.confirmedSec : null,
        inputs,
      };
      const { members, main } = evidence;
      if (row.driver !== 'stream_micro' && ['linked', 'original'].includes(evidence.kind)
        && !['conflict', 'unverified'].includes(p.status) && Array.isArray(members)
        && members.length <= 64 && members.includes(main) && new Set(members).size === members.length
        && members.every((sn) => typeof sn === 'string' && sn.length > 0)) {
        row.generation.members = members.length;
        if (count(evidence.originals) && evidence.originals <= 64) row.generation.originals = evidence.originals;
        attach(row, main);
      }
    } catch {
      incomplete();
    }
  }
  const index = (row: Row) => inventory.findIndex((entry) => entry.row === row);
  for (const [battery, joins] of links) {
    const solar = joins.filter((row) => row.generation);
    if (solar.length === 1) battery.solarIndex = index(solar[0]);
    if (solar.length > 1) {
      solar.forEach((row) => {
        row.generation.status = 'conflict';
      });
    }
    const grid = joins.filter((row) => row.ct);
    if (grid.length === 1) battery.meterIndex = index(grid[0]);
  }
}
