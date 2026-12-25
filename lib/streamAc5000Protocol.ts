'use strict';

import { SYSTEM_POWER_SANITY_MAX_W } from './streamAc5000Mapping';

/**
 * EXPERIMENTAL — shared corroborated STREAM AC 5000 (ES22) / STREAM 5000 (ES21) decoder.
 *
 * Despite the shared product name this is NOT the BK-series STREAM protocol:
 * an ES22 sends no `254/21` frame, its telemetry rides on `254/39`, and it
 * nests power readings where the BK series uses flat scalars. The only frame
 * the two families share is the `32/50` BMS heartbeat.
 *
 * Ported from the MIT-licensed https://github.com/shuette42/ecoflow-energy-ha
 * (`ecoflow/proto/decoder.py`, `ecoflow/parsers/stream_ac5000_proto.py`), whose
 * field map was derived from captures of live ES22 hardware. Only the subset of
 * fields that project verified against hardware or the EcoFlow app is mapped
 * here — nothing is inferred or guessed.
 * Serial-keyed PV candidates additionally follow pinned ES21 public captures
 * reviewed in Sprint 3. They are not admitted Homey capabilities; model admission
 * and the separate ES21 runtime adapter are documented in STREAM_MODEL_COVERAGE.md.
 *
 * This module is pure: no network, no Homey APIs, no logging.
 */

type ScalarType = 'int' | 'float';

interface FieldSpec {
  key: string;
  type: ScalarType;
  scale: number;
}

interface FieldNode {
  [fieldNumber: number]: FieldNode | FieldSpec;
}

/** `f11` node totals arrive in half-watt units. */
const HALF_WATT = 0.5;
const FLOAT_ZERO_EPS = 1e-6;

const HEADER_PDATA = 1;
const HEADER_CMD_FUNC = 8;
const HEADER_CMD_ID = 9;
const HEADER_DEVICE_SN = 25;

/**
 * cmd_func/cmd_id → dotted field path → mapping.
 *
 * A path is only followed where it is declared, which keeps the walker out of
 * length-delimited fields that are not submessages (timezone strings, packed
 * cell-voltage arrays).
 *
 * Keys prefixed with `_` are intermediates consumed by {@link finalize}.
 */
const FIELD_MAP: Record<string, Record<string, FieldSpec>> = {
  '254/39': {
    // --- node totals (half-watt) ---
    'f11.1': { key: 'homeW', type: 'float', scale: HALF_WATT },
    'f11.5': { key: 'socPct', type: 'int', scale: 1 },
    'f11.7': { key: 'acSocketW', type: 'float', scale: HALF_WATT },
    // Separate solar-system node, not the direct MPPT/string total. Watts.
    'f11.9': { key: 'solarW', type: 'float', scale: 1 },
    // --- flow matrix edges (watts) ---
    'f12.2': { key: '_mpptToBattW', type: 'float', scale: 1 },
    'f12.4': { key: 'homeFromBattW', type: 'float', scale: 1 },
    'f12.5': { key: '_battToGridW', type: 'float', scale: 1 },
    'f12.6': { key: 'homeFromGridW', type: 'float', scale: 1 },
    'f12.7': { key: '_gridToBattW', type: 'float', scale: 1 },
    // `12.8` (solar → home) is deliberately NOT mapped: it appears in no
    // capture, so its position is inferred rather than shown.
    'f12.9': { key: '_solarToBattW', type: 'float', scale: 1 },
    'f12.10': { key: '_solarToGridW', type: 'float', scale: 1 },
    'f12.18': { key: '_gridToSocketW', type: 'float', scale: 1 },
    // ES22 socket capture issue #458: battery outflow, not grid export.
    'f12.19': { key: '_battToSocketW', type: 'float', scale: 1 },
    // --- meter block: Tibber Pulse variant ---
    'f15.3': { key: '_meterNetW', type: 'float', scale: 1 },
    // --- meter block: EcoFlow P1 variant (a unit reports one or the other) ---
    'f16.16': { key: '_meterNetW', type: 'float', scale: 1 },
    // Precise *unit* SoC, NOT a refinement of the installation's f11.5.
    'f33.6': { key: 'socPrecisePct', type: 'float', scale: 1 },
    // f50/f54 contain repeated serial-keyed units; read separately, never flatten.
  },
  '32/2': {
    'f1.7': { key: 'maxChargeSocPct', type: 'int', scale: 1 },
    'f1.21': { key: 'minDischargeSocPct', type: 'int', scale: 1 },
  },
  // BMS heartbeat — same field numbers as the BK-series STREAM.
  '32/50': {
    f7: { key: '_battVoltageMv', type: 'int', scale: 1 },
    f8: { key: '_bmsCurrentMa', type: 'int', scale: 1 },
    f9: { key: 'battTempC', type: 'int', scale: 1 },
    f15: { key: 'bmsSohPct', type: 'int', scale: 1 },
  },
};

/**
 * Paths whose absence inside a *present* parent group decodes as zero.
 *
 * This reads proto3 rather than inventing a value: an omitted scalar in a
 * message that was sent is zero by definition. Without it an idle battery edge
 * would report its last power forever. An absent group means "unchanged".
 */
const ZERO_FILL_PATHS: Record<string, string[]> = {
  '254/39': ['f11.7', 'f11.9', 'f12.2', 'f12.4', 'f12.5', 'f12.6', 'f12.7', 'f12.9', 'f12.10', 'f12.18', 'f12.19'],
};

function cmdKey(cmdFunc: number, cmdId: number): string {
  return `${cmdFunc}/${cmdId}`;
}

/** `'f12.4'` → `[12, 4]`. The `f` prefix keeps the map keys readable. */
function pathParts(path: string): number[] {
  return path.replace(/^f/, '').split('.').map((part) => Number(part));
}

/** `'f12.4'` → `'12'`: the group whose presence enables zero-filling. */
function groupOf(path: string): string {
  return pathParts(path).slice(0, -1).join('.');
}

function compile(fieldMap: Record<string, FieldSpec>): FieldNode {
  const root: FieldNode = {};
  for (const [path, spec] of Object.entries(fieldMap)) {
    const parts = pathParts(path);
    let node = root;
    for (const part of parts.slice(0, -1)) {
      const child = node[part];
      if (child === undefined || 'key' in (child as FieldSpec)) {
        const created: FieldNode = {};
        node[part] = created;
        node = created;
      } else {
        node = child as FieldNode;
      }
    }
    node[parts[parts.length - 1]] = spec;
  }
  return root;
}

const FIELD_TREE: Record<string, FieldNode> = {};
for (const [cmd, map] of Object.entries(FIELD_MAP)) FIELD_TREE[cmd] = compile(map);

/** group path → [key, zeroValue] pairs applied once that group is seen. */
const ZERO_FILL_KEYS: Record<string, Record<string, Array<[string, number]>>> = {};
for (const [cmd, paths] of Object.entries(ZERO_FILL_PATHS)) {
  const groups: Record<string, Array<[string, number]>> = {};
  for (const path of paths) {
    const group = groupOf(path);
    const spec = FIELD_MAP[cmd][path];
    if (!groups[group]) groups[group] = [];
    groups[group].push([spec.key, spec.type === 'int' ? 0 : 0.0]);
  }
  ZERO_FILL_KEYS[cmd] = groups;
}

interface VarintResult {
  value: bigint;
  next: number;
}

function readVarint(buf: Buffer, pos: number): VarintResult {
  let shift = 0n;
  let value = 0n;
  let i = pos;
  for (;;) {
    if (i >= buf.length) throw new RangeError('truncated varint');
    const byte = buf[i];
    i += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: i };
    shift += 7n;
    if (shift > 63n) throw new RangeError('oversized varint');
  }
}

const TWO_POW_63 = 1n << 63n;
const TWO_POW_64 = 1n << 64n;

function signedFromVarint(raw: bigint): number {
  return Number(raw >= TWO_POW_63 ? raw - TWO_POW_64 : raw);
}

interface RawField {
  bytes: Buffer;
  next: number;
}

function readField(buf: Buffer, pos: number, wireType: number): RawField {
  if (wireType === 0) {
    const { next } = readVarint(buf, pos);
    return { bytes: buf.subarray(pos, next), next };
  }
  if (wireType === 1) {
    if (pos + 8 > buf.length) throw new RangeError('truncated 64-bit field');
    return { bytes: buf.subarray(pos, pos + 8), next: pos + 8 };
  }
  if (wireType === 2) {
    const { value, next } = readVarint(buf, pos);
    const length = Number(value);
    if (next + length > buf.length) throw new RangeError('truncated length-delimited field');
    return { bytes: buf.subarray(next, next + length), next: next + length };
  }
  if (wireType === 5) {
    if (pos + 4 > buf.length) throw new RangeError('truncated 32-bit field');
    return { bytes: buf.subarray(pos, pos + 4), next: pos + 4 };
  }
  throw new RangeError(`unsupported wire type ${wireType}`);
}

function decodeScalar(wireType: number, raw: Buffer, type: ScalarType): number | undefined {
  if (wireType === 0) {
    let value = 0n;
    let shift = 0n;
    for (const byte of raw) {
      value |= BigInt(byte & 0x7f) << shift;
      shift += 7n;
    }
    return signedFromVarint(value);
  }
  if (wireType === 5) {
    if (raw.length !== 4) return undefined;
    const f = raw.readFloatLE(0);
    return type === 'float' ? f : Math.round(f);
  }
  if (wireType === 1) {
    if (raw.length !== 8) return undefined;
    const d = raw.readDoubleLE(0);
    return type === 'float' ? d : Math.round(d);
  }
  return undefined;
}

function walk(
  payload: Buffer,
  node: FieldNode,
  out: Record<string, number>,
  seenGroups: Set<string>,
  prefix = '',
): void {
  let pos = 0;
  while (pos < payload.length) {
    const tag = readVarint(payload, pos);
    pos = tag.next;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x07n);
    const field = readField(payload, pos, wireType);
    pos = field.next;

    const child = node[fieldNumber];
    if (child === undefined) continue;

    if (!('key' in (child as FieldSpec))) {
      // Declared as a group but arriving as a scalar is a layout difference,
      // not something to guess at.
      if (wireType !== 2) continue;
      seenGroups.add(`${prefix}${fieldNumber}`);
      walk(field.bytes, child as FieldNode, out, seenGroups, `${prefix}${fieldNumber}.`);
      continue;
    }

    const spec = child as FieldSpec;
    const value = decodeScalar(wireType, field.bytes, spec.type);
    if (value === undefined) {
      // A present but unreadable edge must overwrite earlier bundle data
      // and must not receive a proto3 default. Removed before projection.
      if (prefix === '12.') out[spec.key] = NaN;
      continue;
    }
    out[spec.key] = spec.scale === 1 ? value : value * spec.scale;
  }
}

export interface Es22FrameHeader {
  cmdFunc: number;
  cmdId: number;
  deviceSn?: string;
  pdata?: Buffer;
  /** Preserve actual marker presence; only a scoped research policy may trial an absent marker. */
  encType?: number;
  candidateHeaderValid?: boolean;
}

function decodeHeader(buf: Buffer): Es22FrameHeader {
  const header: Es22FrameHeader = { cmdFunc: -1, cmdId: -1 };
  const seen = new Set<number>();
  let declaredLength: number | undefined;
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    if (tag.value < 8n || tag.value > 0xffffffffn) header.candidateHeaderValid = false;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x07n);
    if ([1, 6, 8, 9, 10, 25].includes(fieldNumber)) {
      if (seen.has(fieldNumber) || wireType !== ([1, 25].includes(fieldNumber) ? 2 : 0)) {
        header.candidateHeaderValid = false;
      }
      seen.add(fieldNumber);
    }
    const field = readField(buf, pos, wireType);
    pos = field.next;
    if (fieldNumber === HEADER_PDATA && wireType === 2) header.pdata = field.bytes;
    else if (fieldNumber === HEADER_DEVICE_SN && wireType === 2) header.deviceSn = field.bytes.toString('utf8');
    else if (wireType === 0) {
      const raw = readVarint(field.bytes, 0).value;
      const value = signedFromVarint(raw);
      // Research validity only: an over-wide integer must not wrap into a zero marker.
      if ([6, 8, 9, 10].includes(fieldNumber) && (raw >= TWO_POW_64 || !Number.isSafeInteger(value))) header.candidateHeaderValid = false;
      if (fieldNumber === HEADER_CMD_FUNC) header.cmdFunc = value;
      else if (fieldNumber === HEADER_CMD_ID) header.cmdId = value;
      else if (fieldNumber === 6) header.encType = value;
      else if (fieldNumber === 10) declaredLength = value;
    }
  }
  if (declaredLength !== undefined && (!header.pdata || declaredLength !== header.pdata.length)) header.candidateHeaderValid = false;
  return header;
}

/** Decode the EcoFlow frame wrapper into its headers (field 1, repeated). */
export function decodeFrameHeaders(frame: Buffer): Es22FrameHeader[] {
  const headers: Es22FrameHeader[] = [];
  let candidateWrapperValid = true;
  let pos = 0;
  while (pos < frame.length) {
    const tag = readVarint(frame, pos);
    pos = tag.next;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x07n);
    if (tag.value < 8n || tag.value > 0xffffffffn || (fieldNumber === 1 && wireType !== 2)) candidateWrapperValid = false;
    const field = readField(frame, pos, wireType);
    pos = field.next;
    if (fieldNumber !== 1 || wireType !== 2) continue;
    headers.push(decodeHeader(field.bytes));
  }
  if (!candidateWrapperValid) {
    headers.forEach((header) => {
      header.candidateHeaderValid = false;
    });
  }
  return headers;
}

/** Direct MPPT readings from one serial-keyed f50.1 entry, not f11.9. */
export interface Stream5000PvTelemetry {
  totalW?: number;
  string1W?: number;
  string2W?: number;
  string3W?: number;
  string4W?: number;
}

export interface Es22UnitTelemetry {
  socPct?: number;
  socPrecisePct?: number;
  /** f54.1.4, half-watts normalized to watts; direction is NOT verified. */
  batteryPowerRawW?: number;
  /** Capture-derived candidates; not yet admitted to Homey capabilities. */
  pv?: Stream5000PvTelemetry;
}

/** System totals and serial-keyed unit telemetry; these are different scopes. */
export interface Es22Telemetry {
  /** Whole-home consumption (W). */
  homeW?: number;
  /** Separate solar-system node (f11.9), NOT direct MPPT production (W). */
  solarW?: number;
  /** Installation state of charge (%) from f11.5 only. */
  socPct?: number;
  /** Fractional *source unit* state of charge (%), not system SoC. */
  socPrecisePct?: number;
  sourceSn?: string;
  unitsBySn?: Record<string, Es22UnitTelemetry>;
  /** Observed records, not a stable installation identity or complete topology. */
  unitRecordCount?: number;
  /** Legacy single-record candidate; must never override a known system SoC. */
  singleUnitSocPct?: number;
  singleUnitSn?: string;
  acSocketW?: number;
  /** Signed battery power (W); positive charges the pack. */
  battW?: number;
  battChargePowerW?: number;
  battDischargePowerW?: number;
  /** Same-frame flow edges for read-only derivation diagnostics, not accounting. */
  batteryFlowEdges?: Record<string, number>;
  /** Signed grid power (W) from the linked meter; positive imports. */
  gridW?: number;
  /** Non-negative grid import (W), derived from the flow matrix. */
  gridImportPowerW?: number;
  /** Non-negative grid export (W), derived from the flow matrix. */
  gridExportPowerW?: number;
  homeFromBattW?: number;
  homeFromGridW?: number;
  /** Battery temperature (°C) from the BMS heartbeat. */
  battTempC?: number;
  /** State of health (%) from the BMS heartbeat. */
  bmsSohPct?: number;
  battVoltageV?: number;
  bmsCurrentA?: number;
  maxChargeSocPct?: number;
  minDischargeSocPct?: number;
}

function finalize(parsed: Record<string, number>): Es22Telemetry {
  const raw: Record<string, number> = { ...parsed };
  for (const [key, value] of Object.entries(raw)) {
    if (Number.isFinite(value) && Math.abs(value) < FLOAT_ZERO_EPS) raw[key] = 0;
  }

  // Direction comes from the edge, not the sign of its magnitude. Check
  // before netting so cancellation cannot conceal a defective reading.
  for (const [key] of ZERO_FILL_KEYS['254/39']['12']) {
    const watts = raw[key];
    if (!Number.isFinite(watts) || watts < 0 || watts > SYSTEM_POWER_SANITY_MAX_W) delete raw[key];
  }

  const out: Es22Telemetry = {};
  const copy: Array<keyof Es22Telemetry> = [
    'homeW', 'solarW', 'socPct', 'socPrecisePct', 'acSocketW', 'homeFromBattW', 'homeFromGridW',
    'battTempC', 'bmsSohPct', 'maxChargeSocPct', 'minDischargeSocPct',
  ];
  for (const key of copy) {
    const value = raw[key as string];
    if (typeof value === 'number') (out as Record<string, number>)[key as string] = value;
  }

  if (typeof raw._battVoltageMv === 'number') out.battVoltageV = raw._battVoltageMv / 1000;
  if (typeof raw._bmsCurrentMa === 'number') out.bmsCurrentA = raw._bmsCurrentMa / 1000;

  // The meter block is the only signed grid reading an ES22 sends, so a unit
  // without a linked meter reports no signed grid value at all.
  if (typeof raw._meterNetW === 'number') out.gridW = raw._meterNetW;

  const battToGrid = raw._battToGridW;
  const gridToBatt = raw._gridToBattW;
  const solarToGrid = raw._solarToGridW;
  const solarToBatt = raw._solarToBattW;
  const { homeFromGridW, homeFromBattW } = out;

  // Only an explicitly present matrix supplied the zero defaults. A missing
  // edge here means unknown. Keep independent paths usable.
  const { _mpptToBattW: mppt, _gridToSocketW: gridSocket, _battToSocketW: battSocket } = raw;
  if (homeFromGridW !== undefined && gridToBatt !== undefined && gridSocket !== undefined) {
    out.gridImportPowerW = homeFromGridW + gridToBatt + gridSocket;
  }
  if (battToGrid !== undefined && solarToGrid !== undefined) {
    out.gridExportPowerW = battToGrid + solarToGrid;
  }

  if (homeFromBattW !== undefined && battToGrid !== undefined && gridToBatt !== undefined
    && mppt !== undefined && solarToBatt !== undefined && battSocket !== undefined) {
    out.batteryFlowEdges = {
      mpptToBatteryW: mppt,
      solarToBatteryW: solarToBatt,
      gridToBatteryW: gridToBatt,
      batteryToHomeW: homeFromBattW,
      batteryToGridW: battToGrid,
      batteryToSocketW: battSocket,
    };
    if (homeFromGridW !== undefined) out.batteryFlowEdges.gridToHomeW = homeFromGridW;
    if (gridSocket !== undefined) out.batteryFlowEdges.gridToSocketW = gridSocket;
    if (solarToGrid !== undefined) out.batteryFlowEdges.solarToGridW = solarToGrid;
    const into = gridToBatt + solarToBatt + mppt;
    out.battW = into - (homeFromBattW + battToGrid + battSocket);
    out.battChargePowerW = out.battW > 0 ? out.battW : 0;
    out.battDischargePowerW = out.battW < 0 ? Math.abs(out.battW) : 0;
  }

  return out;
}

const PV_FIELDS: Readonly<Record<number, keyof Stream5000PvTelemetry>> = Object.freeze({
  3: 'totalW', 9: 'string1W', 10: 'string2W', 11: 'string3W', 12: 'string4W',
});
// Public relayed captures round individual strings; do not infer their residual.
const PV_TOTAL_SLACK_W = 2.5;

function completePvEntry(pv: Stream5000PvTelemetry, fieldsSeen: boolean, invalidFields: boolean): Stream5000PvTelemetry {
  const values = Object.values(pv);
  const total = pv.totalW;
  const strings = (pv.string1W ?? 0) + (pv.string2W ?? 0) + (pv.string3W ?? 0) + (pv.string4W ?? 0);
  // Empty entry is the captured night shape. A missing string in a relayed
  // daylight entry is only zero when the stated total accounts for it. Invalid
  // scalar fields must not turn into the empty/night shape.
  if (!invalidFields && (!fieldsSeen || (values.every((value) => value >= 0)
    && total !== undefined && Math.abs(total - strings) <= PV_TOTAL_SLACK_W))) {
    return {
      totalW: 0, string1W: 0, string2W: 0, string3W: 0, string4W: 0, ...pv,
    };
  }
  return pv;
}

function mergeUnitTelemetry(previous: Es22UnitTelemetry | undefined, next: Es22UnitTelemetry): Es22UnitTelemetry {
  const merged = { ...previous, ...next };
  if (next.pv) merged.pv = { ...previous?.pv, ...next.pv };
  return merged;
}

/** Read each f50/f54 entry independently; serial strings are never walked as messages. */
function readUnitRecords(payload: Buffer, solarTotals?: Map<string, number | null>): {
  units: Record<string, Es22UnitTelemetry>; count: number; soc?: number; sn?: string;
} {
  const units: Record<string, Es22UnitTelemetry> = {};
  let count = 0;
  let candidateSoc: number | undefined;
  let candidateSn: string | undefined;
  let pos = 0;
  while (pos < payload.length) {
    const tag = readVarint(payload, pos);
    const number = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    const group = readField(payload, tag.next, wire);
    pos = group.next;
    if ((number !== 50 && number !== 54) || wire !== 2) continue;
    let entryPos = 0;
    let entries = 0;
    while (entryPos < group.bytes.length) {
      const entryTag = readVarint(group.bytes, entryPos);
      const entryWire = Number(entryTag.value & 7n);
      const entry = readField(group.bytes, entryTag.next, entryWire);
      entryPos = entry.next;
      if (Number(entryTag.value >> 3n) !== 1 || entryWire !== 2) continue;
      entries += 1;
      // A corrupt nested entry is contained; other units can still be read.
      try {
        const unit: Es22UnitTelemetry = {};
        const pv: Stream5000PvTelemetry = {};
        let totalFields = 0;
        let serialFields = 0;
        let pvFieldsSeen = false;
        let invalidPvFields = false;
        let serial: string | undefined;
        let valuePos = 0;
        while (valuePos < entry.bytes.length) {
          const valueTag = readVarint(entry.bytes, valuePos);
          const valueNumber = Number(valueTag.value >> 3n);
          const valueWire = Number(valueTag.value & 7n);
          const value = readField(entry.bytes, valueTag.next, valueWire);
          valuePos = value.next;
          if (valueNumber === 1) serialFields += 1;
          if (valueNumber === 1 && valueWire === 2) {
            const text = value.bytes.toString('ascii');
            if (/^[A-Z0-9]{1,64}$/.test(text) && Buffer.from(text, 'ascii').equals(value.bytes)) serial = text;
          } else if (valueNumber === 2) {
            const soc = decodeScalar(valueWire, value.bytes, number === 50 ? 'float' : 'int');
            if (soc !== undefined && Number.isFinite(soc)) {
              if (number === 50) unit.socPrecisePct = soc;
              else unit.socPct = soc;
            }
          } else if (number === 54 && valueNumber === 4 && valueWire === 0) {
            const power = decodeScalar(valueWire, value.bytes, 'int');
            if (power !== undefined && Number.isFinite(power)) unit.batteryPowerRawW = power * HALF_WATT;
          } else if (number === 50 && PV_FIELDS[valueNumber]) {
            if (valueNumber === 3) totalFields += 1;
            pvFieldsSeen = true;
            const power = valueWire === 5 ? decodeScalar(valueWire, value.bytes, 'float') : undefined;
            if (power !== undefined && Number.isFinite(power)) pv[PV_FIELDS[valueNumber]] = power;
            else invalidPvFields = true;
          }
          // f50.1.4 latches at rest: deliberately never use it for battery power.
        }
        if (solarTotals && number === 50 && serial && serialFields === 1) {
          // Energy requires an explicit aggregate MPPT measurement. Display-only
          // zero completion and the four string breakdowns never enter this path.
          const watts = pv.totalW;
          solarTotals.set(serial, !solarTotals.has(serial) && totalFields === 1 && !invalidPvFields
            && watts !== undefined && watts >= 0 && watts <= 5000 ? watts : null);
        }
        if (number === 50) unit.pv = completePvEntry(pv, pvFieldsSeen, invalidPvFields);
        if (serial) units[serial] = mergeUnitTelemetry(units[serial], unit);
        const soc = unit.socPrecisePct ?? unit.socPct;
        if (soc !== undefined && (number === 50 || candidateSoc === undefined)) {
          candidateSoc = soc;
          candidateSn = serial;
        }
      } catch {
        // Missing, malformed or unattributable data never becomes another unit's reading.
      }
    }
    count = Math.max(count, entries);
  }
  count = Math.max(count, Object.keys(units).length);
  return {
    units, count, soc: count === 1 ? candidateSoc : undefined, sn: count === 1 ? candidateSn : undefined,
  };
}

export interface Es21MeterPhaseOne {
  meter: string;
  power: number;
  voltage?: number;
  current?: number;
}
export interface Es21MeterReading {
  watts: number;
  phaseOne?: Es21MeterPhaseOne;
}

// Field 3 names the physical meter inside the reporting ES21's block 16.
// Accept only explicit single-phase measurements from this same block.
function meterPhaseOne(block: Buffer, net: number): Es21MeterPhaseOne | undefined {
  let meter: string | undefined;
  const values = new Map<number, number>();
  for (let at = 0; at < block.length;) {
    const tag = readVarint(block, at);
    const id = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    const field = readField(block, tag.next, wire); at = field.next;
    if (id === 3) {
      if (meter !== undefined || wire !== 2) return undefined;
      meter = field.bytes.toString('utf8');
    }
    if ([4, 5, 6, 7, 10].includes(id)) {
      if (values.has(id) || wire !== 5) return undefined;
      const value = field.bytes.readFloatLE();
      if (!Number.isFinite(value)) return undefined;
      values.set(id, value);
    }
  }
  const power = values.get(4);
  if (!meter || !/^ES81[A-Z0-9]{4,60}$/.test(meter) || power === undefined || Math.abs(power - net) > 1
    || (values.get(5) ?? 0) !== 0 || (values.get(6) ?? 0) !== 0) return undefined;
  const voltage = values.get(7);
  const current = values.get(10);
  return {
    meter,
    power,
    voltage: voltage !== undefined && voltage >= 0 && voltage <= 500 ? voltage : undefined,
    current: current !== undefined && Math.abs(current) <= 1000 ? current : undefined,
  };
}

/** Only one plain display upload and one explicit signed meter field can supply the linked meter display. */
export function es21MeterReading(frame: Buffer, reporter: string): Es21MeterReading | null {
  if (!/^ES21[A-Z0-9]{4,60}$/.test(reporter) || !frame.length || frame.length > 65536) return null;
  try {
    const headers = decodeFrameHeaders(frame);
    const [h] = headers;
    if (headers.length !== 1 || !h.pdata || h.candidateHeaderValid === false || (h.encType ?? 0) !== 0
      || (h.deviceSn !== undefined && h.deviceSn !== reporter) || h.cmdFunc !== 254 || h.cmdId !== 39) return null;
    let watts: number | null = null;
    let meterBlocks = 0;
    let phaseBlock: Buffer | undefined;
    for (let at = 0; at < h.pdata.length;) {
      const tag = readVarint(h.pdata, at);
      if (tag.value < 8n || tag.value > 0xffffffffn) return null;
      const field = readField(h.pdata, tag.next, Number(tag.value & 7n)); at = field.next;
      const block = Number(tag.value >> 3n);
      if (block !== 15 && block !== 16) continue;
      if ((tag.value & 7n) !== 2n) return null;
      meterBlocks++;
      if (block === 16 && h.deviceSn === reporter) phaseBlock = field.bytes;
      for (let inner = 0; inner < field.bytes.length;) {
        const key = readVarint(field.bytes, inner);
        if (key.value < 8n || key.value > 0xffffffffn) return null;
        const wire = Number(key.value & 7n);
        const value = readField(field.bytes, key.next, wire); inner = value.next;
        if (Number(key.value >> 3n) !== (block === 15 ? 3 : 16)) continue;
        if (watts !== null || wire !== 5) return null;
        watts = value.bytes.readFloatLE();
      }
    }
    if (watts === null || !Number.isFinite(watts) || Math.abs(watts) > 100000) return null;
    return { watts, phaseOne: meterBlocks === 1 && phaseBlock ? meterPhaseOne(phaseBlock, watts) : undefined };
  } catch {
    return null;
  }
}

export function es21MeterBlockWatts(frame: Buffer, reporter: string): number | null {
  return es21MeterReading(frame, reporter)?.watts ?? null;
}

/** Read only serial-labelled ES21 direct PV totals from an owned live property frame. */
export function es21SolarTotals(frame: Buffer, reporter: string): Map<string, number | null> {
  const totals = new Map<string, number | null>();
  if (!frame.length || frame.length > 256 * 1024) return totals;
  try {
    for (const header of decodeFrameHeaders(frame)) {
      if (header.candidateHeaderValid === false || (header.deviceSn && header.deviceSn !== reporter)) return new Map();
      if (header.cmdFunc === 254 && header.cmdId === 39 && header.pdata) readUnitRecords(header.pdata, totals);
    }
  } catch {
    totals.clear();
  }
  return totals;
}

/**
 * Parse one STREAM AC 5000 MQTT frame.
 *
 * Returns `null` for a frame that is not valid protobuf, carries no recognised
 * command, or yields no mapped field — callers treat that as "nothing to apply"
 * rather than as an error.
 */
export function parseStreamAc5000Frame(frame: Buffer, expectedSerial?: string): Es22Telemetry | null {
  let headers: Es22FrameHeader[];
  try {
    headers = decodeFrameHeaders(frame);
  } catch {
    return null;
  }
  if (headers.length === 0) return null;

  const merged: Record<string, number> = {};
  const unitsBySn: Record<string, Es22UnitTelemetry> = {};
  let unitRecordCount = 0;
  let singleUnitSocPct: number | undefined;
  let singleUnitSn: string | undefined;
  let sourceSn: string | undefined;
  let matched = false;
  for (const header of headers) {
    // A bundled response from a different unit must not overwrite local BMS/SoC.
    if (expectedSerial && header.deviceSn
      && header.deviceSn.toUpperCase() !== expectedSerial.toUpperCase()) continue;
    const tree = FIELD_TREE[cmdKey(header.cmdFunc, header.cmdId)];
    if (!tree || !header.pdata || header.pdata.length === 0) continue;
    const decoded: Record<string, number> = {};
    const seenGroups = new Set<string>();
    let records: ReturnType<typeof readUnitRecords>;
    try {
      walk(header.pdata, tree, decoded, seenGroups);
      records = header.cmdFunc === 254 && header.cmdId === 39
        ? readUnitRecords(header.pdata) : { units: {}, count: 0 };
    } catch {
      // A malformed message is contained: the rest of the bundle still counts.
      continue;
    }
    const zeroFill = ZERO_FILL_KEYS[cmdKey(header.cmdFunc, header.cmdId)] || {};
    for (const [group, defaults] of Object.entries(zeroFill)) {
      if (!seenGroups.has(group)) continue;
      for (const [key, zero] of defaults) if (decoded[key] === undefined) decoded[key] = zero;
    }
    matched = true;
    Object.assign(merged, decoded);
    if (Object.keys(decoded).length > 0 || records.count > 0) sourceSn = header.deviceSn || expectedSerial || sourceSn;
    for (const [sn, unit] of Object.entries(records.units)) {
      unitsBySn[sn] = mergeUnitTelemetry(unitsBySn[sn], unit);
    }
    unitRecordCount = Math.max(unitRecordCount, records.count, Object.keys(unitsBySn).length);
    if (records.count === 1 && records.soc !== undefined) {
      singleUnitSocPct = records.soc;
      singleUnitSn = records.sn;
    }
  }
  if (!matched) return null;

  const telemetry = finalize(merged);
  if (sourceSn) telemetry.sourceSn = sourceSn.toUpperCase();
  if (unitRecordCount > 0) telemetry.unitRecordCount = unitRecordCount;
  if (Object.keys(unitsBySn).length > 0) telemetry.unitsBySn = unitsBySn;
  if (unitRecordCount === 1 && singleUnitSocPct !== undefined) {
    telemetry.singleUnitSocPct = singleUnitSocPct;
    if (singleUnitSn) telemetry.singleUnitSn = singleUnitSn;
  }
  return Object.keys(telemetry).length > 0 ? telemetry : null;
}
