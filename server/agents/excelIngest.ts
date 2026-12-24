import * as XLSX from 'xlsx';
import type {
  AlarmEvent,
  AlarmSeverity,
  DetectedEquipment,
  EquipmentLogEntry,
  ExcelImportReport,
  KpiSample,
  SheetDetection,
  SheetKind,
} from '../../shared/types.js';
import {
  mapRawObjectToEntry,
  parseValueWithUnit,
  pickField,
} from './logTrainingAgent.js';
import { MEASUREMENT_ALIASES, normalizeColumnKey } from '../../shared/columns.js';
import {
  detectEquipment,
  nodeKey,
  outOfScopeKeys,
  restrictToRadio,
  type NodeObservation,
} from './equipmentDetection.js';

/**
 * Excel workbook import (.xlsx, .xlsm, .xls, .ods).
 *
 * Each sheet is classified from its column names as measurements, alarms or
 * equipment inventory; the header row is searched in the first rows so that
 * title lines above the table are tolerated.
 */

export const MAX_EXCEL_BYTES = 5 * 1024 * 1024;
const MAX_SHEETS = 30;
const MAX_ROWS_PER_SHEET = 100_000;
const MAX_MEASUREMENT_ROWS = 50_000;
const HEADER_SEARCH_ROWS = 10;

export class ExcelImportError extends Error {}

// Chinese aliases follow the column names of China Mobile / Huawei northbound (U2000/U2020)
// exports: 告警标题 alarm title, 告警级别 alarm level, 网元名称 NE name…
const ALARM_ALIASES = {
  node_id: [
    ...MEASUREMENT_ALIASES.node_id,
    'source', 'alarmsource', 'managedobject', 'mo', 'objet', 'object', 'nealias', 'equipmentname',
    '告警对象', '对象名称', '告警源',
  ],
  severity: [
    'severity', 'severite', 'gravite', 'niveau', 'level', 'perceivedseverity', 'criticite', 'alarmseverity', 'priority', 'priorite',
    '告警级别', '告警等级', '级别', '严重程度', '严重级别',
  ],
  code: [
    'alarmcode', 'codealarme', 'code', 'alarmid', 'idalarme', 'typedalarme', 'libellealarme','probablecause', 'cause', 'alarmname', 'nomalarme', 'alarme', 'alarm', 'alarmtype', 'eventtype', 'typealarme',
    '告警标题', '告警名称', '告警码', '告警原因',
  ],
  description: [
    'description', 'message', 'msg', 'details', 'detail', 'texte', 'additionaltext', 'libelle', 'alarmtext', 'commentaire',
    '告警正文', '告警描述', '告警内容', '附加信息', '描述',
  ],
  raised_at: [
    'raisedtime', 'raisedat', 'occurtime', 'occurrencetime', 'occurredon', 'starttime', 'debut', 'datedebut',
    'firstoccurrence', 'eventtime', 'apparition', 'dateapparition',
    '告警发生时间', '发生时间', '首次发生时间', '告警时间', ...MEASUREMENT_ALIASES.timestamp,
  ],
  cleared_at: [
    'clearedtime', 'clearedat', 'cleartime', 'clearedon', 'clearancetime', 'endtime', 'fin', 'datefin', 'datedefin', 'recoverytime', 'restoretime', 'retablissement', 'dateretablissement',
    'levee', 'datelevee', 'heurelevee', 'datecloture',
    '告警清除时间', '清除时间', '恢复时间', '告警恢复时间',
  ],
  state: ['state', 'status', 'etat', 'statut', 'alarmstatus', 'clearancestate', 'clearstate', '告警状态', '清除状态'],
} satisfies Record<string, readonly string[]>;

const INVENTORY_ALIASES = {
  node_id: ALARM_ALIASES.node_id,
  vendor: ['vendor', 'fabricant', 'constructeur', 'manufacturer', 'marque', 'brand', 'editeur', '设备厂家', '厂家', '厂商', '设备厂商', '生产厂家'],
  model: [
    'model', 'modele', 'productname', 'produit', 'hardware', 'hardwaretype', 'boardtype',
    '网元型号', '设备型号', '型号',
  ],
  // Kind of element (eNodeB, BTS, faisceau hertzien, SMF…), as opposed to the product model
  ne_type: [
    'nefunction', 'networkfunction', 'nftype', 'fonctionreseau', 'elementtype',
    'equipmenttype', 'netype', 'typeequipement', 'typene', '网元类型',
  ],
  sys_descr: ['sysdescr', 'systemdescription', 'sysdescription'],
  sys_object_id: ['sysobjectid', 'objectid', 'oid', 'sysoid'],
  ip_address: ['ip', 'ipaddress', 'adresseip', 'managementip', 'mgmtip', 'neip', 'ipadmin', 'snmpip', '设备ip', 'ip地址', '管理ip', '网元ip'],
  tech_type: MEASUREMENT_ALIASES.tech_type,
  frequency_ghz: MEASUREMENT_ALIASES.frequency_ghz,
} satisfies Record<string, readonly string[]>;

/** Long format: one row per node, indicator and time (typical of NMS performance exports). */
const LONG_ALIASES = {
  node_id: ALARM_ALIASES.node_id,
  timestamp: MEASUREMENT_ALIASES.timestamp,
  metric_name: [
    'kpi', 'kpiname', 'metric', 'metricname', 'indicator', 'indicatorname', 'indicateur', 'nomindicateur',
    'counter', 'countername', 'compteur', '指标名称', '指标', '性能指标', 'kpi名称',
  ],
  metric_value: ['value', 'valeur', 'kpivalue', 'metricvalue', 'countervalue', '指标值', '数值', '值'],
} satisfies Record<string, readonly string[]>;

const MAX_KPI_SAMPLES = 200_000;

const METRIC_FIELDS = (Object.keys(MEASUREMENT_ALIASES) as (keyof typeof MEASUREMENT_ALIASES)[]).filter(
  (f) =>
    f !== 'node_id' &&
    f !== 'timestamp' &&
    f !== 'tech_type' &&
    // Site coordinates describe where the equipment is, not what it measures
    f !== 'site_lat' &&
    f !== 'site_lon' &&
    f !== 'peer_lat' &&
    f !== 'peer_lon'
);

type AliasTable = Record<string, readonly string[]>;

function fieldOf(header: string, table: AliasTable, only?: readonly string[]): string | null {
  const k = normalizeColumnKey(header);
  if (!k) return null;
  for (const [field, aliases] of Object.entries(table)) {
    if (only && !only.includes(field)) continue;
    if (aliases.includes(k)) return field;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cell values
// ---------------------------------------------------------------------------

const EXCEL_EPOCH_OFFSET_DAYS = 25569; // 1970-01-01 as an Excel 1900 serial

function serialToDate(serial: number, date1904: boolean): Date {
  const days = serial + (date1904 ? 1462 : 0) - EXCEL_EPOCH_OFFSET_DAYS;
  // Rounded to the second: serials carry binary floating-point noise
  return new Date(Math.round(days * 86_400) * 1000);
}

/** Text dates without a time zone, read as UTC wall-clock time like Excel dates. */
function parseTextDate(s: string): Date | null {
  let m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const [, d, mo, y, h = '0', mi = '0', se = '0'] = m;
    const date = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +se));
    return date.getUTCDate() === +d && date.getUTCMonth() === +mo - 1 ? date : null;
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/);
  if (m) {
    const [, y, mo, d, h = '0', mi = '0', se = '0'] = m;
    const date = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +se));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : new Date(t);
  }
  return null;
}

function cellValue(cell: XLSX.CellObject | undefined, date1904: boolean): unknown {
  if (!cell) return null;
  switch (cell.t) {
    case 'n': {
      const v = cell.v as number;
      if (cell.z && XLSX.SSF.is_date(String(cell.z))) return serialToDate(v, date1904);
      return v;
    }
    case 'd':
      return cell.v instanceof Date ? cell.v : new Date(String(cell.v));
    case 's': {
      const s = String(cell.v ?? '').trim();
      if (!s) return null;
      return parseTextDate(s) ?? s;
    }
    case 'b':
      return cell.v ? 'true' : 'false';
    default:
      return null; // errors (#N/A…) and empty stubs
  }
}

function readGrid(ws: XLSX.WorkSheet, date1904: boolean): unknown[][] {
  const ref = ws['!ref'];
  if (!ref) return [];
  const range = XLSX.utils.decode_range(ref);
  const lastRow = Math.min(range.e.r, range.s.r + MAX_ROWS_PER_SHEET);
  const lastCol = Math.min(range.e.c, range.s.c + 200);
  const grid: unknown[][] = [];
  for (let r = range.s.r; r <= lastRow; r++) {
    const row: unknown[] = [];
    for (let c = range.s.c; c <= lastCol; c++) {
      row.push(cellValue(ws[XLSX.utils.encode_cell({ r, c })] as XLSX.CellObject | undefined, date1904));
    }
    grid.push(row);
  }
  return grid;
}

// ---------------------------------------------------------------------------
// Sheet classification
// ---------------------------------------------------------------------------

interface ParsedSheet {
  detection: SheetDetection;
  rows: Record<string, unknown>[];
  /** Excel row number of each entry of `rows`. */
  rowNumbers: number[];
}

function headerScore(row: unknown[]): number {
  let score = 0;
  let hasNode = false;
  for (const v of row) {
    if (typeof v !== 'string') continue;
    if (fieldOf(v, ALARM_ALIASES, ['node_id'])) hasNode = true;
    if (
      fieldOf(v, MEASUREMENT_ALIASES) ||
      fieldOf(v, ALARM_ALIASES) ||
      fieldOf(v, INVENTORY_ALIASES) ||
      fieldOf(v, LONG_ALIASES)
    ) {
      score++;
    }
  }
  return hasNode ? score : 0;
}

function classifySheet(name: string, headers: string[]): { kind: SheetKind; reason: string; table: AliasTable } {
  const has = (table: AliasTable, field: string) => headers.some((h) => fieldOf(h, table, [field]) === field);
  const metricCols = headers.filter((h) => fieldOf(h, MEASUREMENT_ALIASES, METRIC_FIELDS)).length;
  const hasSeverity = has(ALARM_ALIASES, 'severity');
  const hasCodeOrText = has(ALARM_ALIASES, 'code') || has(ALARM_ALIASES, 'description');
  const invCols = ['vendor', 'model', 'ne_type', 'sys_descr', 'sys_object_id', 'ip_address'].filter((f) =>
    has(INVENTORY_ALIASES, f)
  ).length;
  const lname = normalizeColumnKey(name);
  const nameSaysAlarms = /alarm|alarme|event|evenement|trap|incident/.test(lname);

  if (hasCodeOrText && (hasSeverity || nameSaysAlarms) && metricCols < 2) {
    return {
      kind: 'alarms',
      reason: hasSeverity
        ? 'colonnes de sévérité et de code/description d’alarme'
        : `nom d’onglet « ${name} » et colonnes de code/description d’alarme`,
      table: ALARM_ALIASES,
    };
  }
  if (metricCols === 0 && has(LONG_ALIASES, 'metric_name') && has(LONG_ALIASES, 'metric_value')) {
    // Pivoted later: becomes 'measurements' if some indicators are radio/transport measurements
    return {
      kind: 'kpi',
      reason: 'format long (une ligne par équipement, indicateur et date)',
      table: LONG_ALIASES,
    };
  }
  if (metricCols >= 1) {
    return {
      kind: 'measurements',
      reason: `${metricCols} colonne(s) de mesure radio/transport reconnue(s)`,
      table: MEASUREMENT_ALIASES,
    };
  }
  if (invCols >= 1) {
    return {
      kind: 'inventory',
      reason: `${invCols} colonne(s) d’inventaire (constructeur, modèle, type d’élément, sysDescr, sysObjectID, IP)`,
      table: INVENTORY_ALIASES,
    };
  }
  return { kind: 'ignored', reason: 'aucune colonne de mesure, d’alarme ou d’inventaire reconnue', table: {} };
}

function parseSheet(name: string, ws: XLSX.WorkSheet, date1904: boolean): ParsedSheet {
  const grid = readGrid(ws, date1904);
  const ignored = (reason: string): ParsedSheet => ({
    detection: { sheet_name: name, kind: 'ignored', header_row: null, data_rows: 0, column_mapping: [], unmapped_columns: [], reason },
    rows: [],
    rowNumbers: [],
  });
  if (grid.length === 0) return ignored('onglet vide');

  let headerIdx = -1;
  let best = 1;
  for (let r = 0; r < Math.min(HEADER_SEARCH_ROWS, grid.length); r++) {
    const s = headerScore(grid[r]);
    if (s > best) {
      best = s;
      headerIdx = r;
    }
  }
  if (headerIdx < 0) {
    return ignored(
      `aucune ligne d’en-tête avec un identifiant d’équipement (node_id, NE, site, liaison…) dans les ${HEADER_SEARCH_ROWS} premières lignes`
    );
  }

  const startRow = XLSX.utils.decode_range(ws['!ref']!).s.r;
  const headers = grid[headerIdx].map((v, i) => (typeof v === 'string' && v.trim() ? v.trim() : `colonne_${i + 1}`));
  const { kind, reason, table } = classifySheet(name, headers);

  const rows: Record<string, unknown>[] = [];
  const rowNumbers: number[] = [];
  for (let r = headerIdx + 1; r < grid.length; r++) {
    const values = grid[r];
    if (values.every((v) => v === null || v === '')) continue;
    const obj: Record<string, unknown> = {};
    headers.forEach((h, i) => {
      if (values[i] !== null) obj[h] = values[i];
    });
    rows.push(obj);
    rowNumbers.push(startRow + r + 1);
  }

  const mapping: { column: string; field: string }[] = [];
  const unmapped: string[] = [];
  for (const h of headers) {
    const f = kind === 'ignored' ? null : fieldOf(h, table) ?? fieldOf(h, INVENTORY_ALIASES);
    if (f) mapping.push({ column: h, field: f });
    else if (!/^colonne_\d+$/.test(h)) unmapped.push(h);
  }

  return {
    detection: {
      sheet_name: name,
      kind,
      header_row: startRow + headerIdx + 1,
      data_rows: kind === 'ignored' ? 0 : rows.length,
      column_mapping: mapping,
      unmapped_columns: unmapped,
      reason,
    },
    rows: kind === 'ignored' ? [] : rows,
    rowNumbers,
  };
}

// ---------------------------------------------------------------------------
// Alarms
// ---------------------------------------------------------------------------

/**
 * Some exports serialise enumerations as a small record, e.g. "{name=二级告警, id=2}"
 * (Java toString) or "{'name': '三级告警', 'id': 3}" (Python repr). Keep the name, else the id.
 */
export function unwrapEnumValue(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!/^\{.*\}$/s.test(s)) return s;
  const name = s.match(/["']?name["']?\s*[=:]\s*["']?([^,"'}]+)/i)?.[1]?.trim();
  if (name) return name;
  return s.match(/["']?id["']?\s*[=:]\s*["']?([^,"'}]+)/i)?.[1]?.trim() ?? s;
}

export function normalizeSeverity(raw: unknown): AlarmSeverity | null {
  const s = normalizeColumnKey(unwrapEnumValue(raw));
  if (!s) return null;
  if (/^(critical|critique|crit|cr|urgent|1|emergency|alert)$/.test(s) || s.startsWith('critic') || s.startsWith('critiq')) return 'critical';
  if (/^(major|majeur|majeure|maj|ma|2|error|erreur)$/.test(s)) return 'major';
  if (/^(minor|mineur|mineure|min|mi|3)$/.test(s)) return 'minor';
  if (/^(warning|avertissement|attention|warn|wa|4)$/.test(s)) return 'warning';
  if (/^(info|information|informational|indeterminate|indetermine|cleared|5|notice)$/.test(s)) return 'info';
  // Chinese levels: 一级/紧急 (Huawei)/严重 (ZTE) critical, 二级/重要/主要 major, 三级/次要 minor, 四级/提示/警告 warning
  if (/^(一级|紧急|严重|致命)/.test(s)) return 'critical';
  if (/^(二级|重要|主要)/.test(s)) return 'major';
  if (/^(三级|次要|一般)/.test(s)) return 'minor';
  if (/^(四级|提示|警告)/.test(s)) return 'warning';
  if (/^(五级|信息|通知)/.test(s)) return 'info';
  return null;
}

const SERVICE_AFFECTING =
  /\b(los|lof|lom|ais|link\s*_?down|linkdown|loss\s+of\s+(signal|frame)|signal\s*loss|perte\s+(de\s+)?(signal|liaison|trame)|hors\s+service|out\s+of\s+service|ne\s*_?(unreachable|disconnected)|unreachable|injoignable|equipment\s*_?fail\w*|hardware\s*_?fail\w*|board\s*_?fail\w*|power\s*_?fail\w*|coupure|odu\s*_?fail\w*|radio\s*_?link\s*_?fail\w*|rl\s*_?fail|mw\s*_?los|port\s*_?down|eth\w*\s*_?down)\b/i;
// Chinese: link failure, unreachable, communication failure, interruption, out of service, down
const SERVICE_AFFECTING_ZH = /链路故障|不可达|通信故障|通讯中断|中断|退服|断站|宕机|断链|掉线/;

function isClearedState(raw: unknown): boolean {
  const s = normalizeColumnKey(unwrapEnumValue(raw));
  return (
    /^(cleared|clear|resolved|resolu|closed|ferme|fermee|retabli|retablie|termine|terminee|ok|recovered|inactive|inactif|cloture|cloturee)$/.test(s) ||
    /^(已清除|清除|已恢复|恢复|已消除|已关闭)$/.test(s)
  );
}

/**
 * Alarm text exported as "<![CDATA[{json}]]>" (northbound interface records): keep the
 * readable parts, and the alarm status when present (alarmStatus 0 = cleared).
 */
function readAlarmText(raw: string): { text: string; cleared: boolean } {
  let s = raw.trim().replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
  let cleared = false;
  if (s.startsWith('{') && s.endsWith('}')) {
    try {
      const o = JSON.parse(s) as Record<string, unknown>;
      const parts = [o.alarmType, o.addInfo, o.locationInfo]
        .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        .map((v) => v.trim());
      if (parts.length) s = parts.join(' — ');
      if (o.alarmStatus === 0 || o.alarmStatus === '0') cleared = true;
    } catch {
      // not JSON after all: keep the text
    }
  }
  return { text: s.length > 300 ? `${s.slice(0, 297)}…` : s, cleared };
}

/** Unix epoch in milliseconds (13 digits) or seconds (10 digits), plausible years only. */
function epochToDate(v: unknown): Date | null {
  const s = typeof v === 'number' ? String(Math.round(v)) : typeof v === 'string' ? v.trim() : '';
  if (!/^\d{10}$|^\d{13}$/.test(s)) return null;
  const ms = s.length === 13 ? Number(s) : Number(s) * 1000;
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  return y >= 2000 && y <= 2100 ? d : null;
}

function toIso(v: unknown): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  const epoch = epochToDate(v);
  if (epoch) return epoch.toISOString();
  if (typeof v === 'string') {
    const d = parseTextDate(v.trim());
    if (d) return d.toISOString();
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  }
  return null;
}

function parseAlarms(sheet: ParsedSheet, warnings: string[]): AlarmEvent[] {
  const out: AlarmEvent[] = [];
  let noNode = 0;
  let noTime = 0;
  let unknownSeverity = 0;
  const name = sheet.detection.sheet_name;
  sheet.rows.forEach((row, i) => {
    const node = String(pickField(row, ALARM_ALIASES.node_id) ?? '').trim();
    if (!node) {
      noNode++;
      return;
    }
    const raisedAt = toIso(pickField(row, ALARM_ALIASES.raised_at));
    if (!raisedAt) {
      noTime++;
      return;
    }
    const clearedAt = toIso(pickField(row, ALARM_ALIASES.cleared_at));
    const codeRaw = unwrapEnumValue(pickField(row, ALARM_ALIASES.code));
    const text = readAlarmText(String(pickField(row, ALARM_ALIASES.description) ?? ''));
    const description = text.text;
    const sevRaw = pickField(row, ALARM_ALIASES.severity);
    let severity = normalizeSeverity(sevRaw);
    if (!severity) {
      if (sevRaw !== undefined && sevRaw !== null && String(sevRaw).trim()) unknownSeverity++;
      severity = 'warning';
    }
    const code = codeRaw || description.split(/[\s:;,]/)[0] || 'ALARME';
    out.push({
      id: `${name}!${sheet.rowNumbers[i]}`,
      node_id: node,
      raised_at: raisedAt,
      cleared_at: clearedAt,
      active: !clearedAt && !text.cleared && !isClearedState(pickField(row, ALARM_ALIASES.state)),
      code,
      description: description || codeRaw,
      severity,
      service_affecting:
        severity === 'critical' ||
        SERVICE_AFFECTING.test(`${codeRaw} ${description}`) ||
        SERVICE_AFFECTING_ZH.test(codeRaw),
      source: `${name}, ligne ${sheet.rowNumbers[i]}`,
    });
  });
  if (noNode) warnings.push(`Onglet « ${name} » : ${noNode} alarme(s) sans équipement ignorée(s).`);
  if (noTime) warnings.push(`Onglet « ${name} » : ${noTime} alarme(s) sans date d’apparition lisible ignorée(s).`);
  if (unknownSeverity) {
    warnings.push(`Onglet « ${name} » : ${unknownSeverity} sévérité(s) non reconnue(s), classée(s) « warning ».`);
  }
  return out;
}

function dedupeAlarms(alarms: AlarmEvent[], warnings: string[]): AlarmEvent[] {
  const seen = new Set<string>();
  const out: AlarmEvent[] = [];
  for (const a of alarms) {
    const k = `${nodeKey(a.node_id)}|${a.code.toUpperCase()}|${a.raised_at}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(a);
  }
  if (out.length < alarms.length) {
    warnings.push(`${alarms.length - out.length} alarme(s) en double (même équipement, code et date) fusionnée(s).`);
  }
  return out.sort((a, b) => a.raised_at.localeCompare(b.raised_at));
}

// ---------------------------------------------------------------------------
// Observations for equipment detection
// ---------------------------------------------------------------------------

function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s || undefined;
}

function observationFromRow(row: Record<string, unknown>, isMeasurement: boolean): NodeObservation | null {
  const node = str(pickField(row, INVENTORY_ALIASES.node_id));
  if (!node) return null;
  const freq = parseValueWithUnit(pickField(row, INVENTORY_ALIASES.frequency_ghz), 'freq_ghz');
  return {
    node_id: node,
    measurement_rows: isMeasurement ? 1 : 0,
    tech_hint: str(pickField(row, INVENTORY_ALIASES.tech_type)),
    frequency_ghz: freq?.value,
    vendor: str(pickField(row, INVENTORY_ALIASES.vendor)),
    model: str(pickField(row, INVENTORY_ALIASES.model)),
    sys_descr: str(pickField(row, INVENTORY_ALIASES.sys_descr)),
    sys_object_id: str(pickField(row, INVENTORY_ALIASES.sys_object_id)),
    ip_address: str(pickField(row, INVENTORY_ALIASES.ip_address)),
    ne_type: str(pickField(row, INVENTORY_ALIASES.ne_type)),
  };
}

// ---------------------------------------------------------------------------
// Long format (node, indicator, value, time)
// ---------------------------------------------------------------------------

function parseNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/\s/g, '').replace(/,(\d+)$/, '.$1');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?%?$/i.test(s)) return null;
  const n = Number(s.replace(/%$/, ''));
  return Number.isFinite(n) ? n : null;
}

interface PivotResult {
  /** Wide rows built from the indicators that are radio/transport measurements. */
  measurementRows: Record<string, unknown>[];
  kpis: KpiSample[];
  recognised: Map<string, string>;
  indicatorCount: number;
  /** Every time was a Unix epoch, which carries its own time zone (UTC). */
  epochOnly: boolean;
}

/**
 * Indicators whose name is a known measurement (RSL, SNR, BER, throughput…) are
 * grouped by node and time into wide rows for the analysis agents. All other
 * indicators are kept as raw KPI samples: they are never turned into radio values.
 */
function pivotLongSheet(sheet: ParsedSheet, warnings: string[]): PivotResult {
  const name = sheet.detection.sheet_name;
  const recognised = new Map<string, string>();
  const indicators = new Set<string>();
  const wide = new Map<string, Record<string, unknown>>();
  const kpis: KpiSample[] = [];
  let noTime = 0;
  let notNumeric = 0;
  let kpiTruncated = false;
  let epochOnly = true;

  for (const row of sheet.rows) {
    const node = str(pickField(row, LONG_ALIASES.node_id));
    const indicator = str(pickField(row, LONG_ALIASES.metric_name));
    if (!node || !indicator) continue;
    indicators.add(indicator);
    const tsRaw = pickField(row, LONG_ALIASES.timestamp);
    if (!epochToDate(tsRaw)) epochOnly = false;
    const tsIso = toIso(tsRaw);
    if (!tsIso) {
      noTime++;
      continue;
    }
    const rawValue = pickField(row, LONG_ALIASES.metric_value);
    const field = fieldOf(indicator, MEASUREMENT_ALIASES, METRIC_FIELDS);
    if (field) {
      recognised.set(indicator, field);
      const key = `${nodeKey(node)}|${tsIso}`;
      const w = wide.get(key) ?? { node_id: node, timestamp: new Date(tsIso) };
      // The original indicator name is kept as the column, so units in the name still apply
      w[indicator] = rawValue;
      wide.set(key, w);
      continue;
    }
    const value = parseNumber(rawValue);
    if (value === null) {
      notNumeric++;
      continue;
    }
    if (kpis.length >= MAX_KPI_SAMPLES) {
      kpiTruncated = true;
      continue;
    }
    kpis.push({ node_id: node, timestamp: tsIso, name: indicator, value });
  }

  if (noTime) warnings.push(`Onglet « ${name} » : ${noTime} valeur(s) sans date lisible ignorée(s).`);
  if (notNumeric) warnings.push(`Onglet « ${name} » : ${notNumeric} valeur(s) d’indicateur non numérique(s) ignorée(s).`);
  if (kpiTruncated) warnings.push(`Onglet « ${name} » : indicateurs limités aux ${MAX_KPI_SAMPLES} premières valeurs.`);

  const measurementRows = Array.from(wide.values()).sort((a, b) =>
    (a.timestamp as Date).getTime() - (b.timestamp as Date).getTime()
  );
  return { measurementRows, kpis, recognised, indicatorCount: indicators.size, epochOnly };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export interface ExcelIngestResult {
  entries: EquipmentLogEntry[];
  alarms: AlarmEvent[];
  kpis: KpiSample[];
  observations: NodeObservation[];
  equipment: DetectedEquipment[];
  skippedRows: number;
  report: ExcelImportReport;
}

export function isSpreadsheetFileName(name: string): boolean {
  return /\.(xlsx|xlsm|xls|ods)$/i.test(name.trim());
}

/** Accept only real workbook containers, so the parser never guesses on text files. */
function looksLikeWorkbook(buf: Buffer): boolean {
  const zip = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  const ole = buf.length > 8 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;
  return zip || ole;
}

export function ingestExcelWorkbook(buffer: Buffer, fileName: string): ExcelIngestResult {
  if (buffer.length === 0) throw new ExcelImportError('Le fichier Excel est vide.');
  if (buffer.length > MAX_EXCEL_BYTES) {
    throw new ExcelImportError(`Fichier Excel trop volumineux (limite ${MAX_EXCEL_BYTES / 1024 / 1024} Mo).`);
  }
  if (!looksLikeWorkbook(buffer)) {
    throw new ExcelImportError(
      `« ${fileName} » n’est pas un classeur Excel valide (.xlsx, .xlsm, .xls ou .ods). Pour un fichier texte, utilisez l’import CSV.`
    );
  }

  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(buffer, {
      type: 'buffer',
      cellNF: true,
      cellDates: false,
      cellFormula: false,
      cellHTML: false,
      sheetRows: MAX_ROWS_PER_SHEET + HEADER_SEARCH_ROWS,
    });
  } catch (err) {
    throw new ExcelImportError(`Classeur illisible : ${(err as Error).message}`);
  }

  const date1904 = Boolean(wb.Workbook?.WBProps?.date1904);
  const warnings: string[] = [];
  const sheetNames = wb.SheetNames.slice(0, MAX_SHEETS);
  if (wb.SheetNames.length > MAX_SHEETS) {
    warnings.push(`Seuls les ${MAX_SHEETS} premiers onglets ont été lus (${wb.SheetNames.length} au total).`);
  }

  const sheets = sheetNames.map((n) => parseSheet(n, wb.Sheets[n], date1904));
  for (const s of sheets) {
    if (s.detection.data_rows >= MAX_ROWS_PER_SHEET) {
      warnings.push(`Onglet « ${s.detection.sheet_name} » tronqué à ${MAX_ROWS_PER_SHEET} lignes.`);
    }
  }

  // Long-format sheets: radio/transport indicators become measurement rows, the rest raw KPIs
  const kpis: KpiSample[] = [];
  const utcSheets = new Set<string>();
  for (const s of sheets) {
    if (s.detection.kind !== 'kpi') continue;
    const p = pivotLongSheet(s, warnings);
    if (p.epochOnly) utcSheets.add(s.detection.sheet_name);
    kpis.push(...p.kpis);
    const known = Array.from(p.recognised, ([ind, f]) => `${ind} → ${f}`);
    const kpiCount = p.indicatorCount - p.recognised.size;
    s.detection.reason =
      `format long : ${p.indicatorCount} indicateur(s) ; ` +
      (known.length
        ? `${known.length} reconnu(s) comme mesure radio/transport (${known.slice(0, 5).join(', ')}${known.length > 5 ? '…' : ''})`
        : 'aucun n’est une mesure radio/transport (RSL, SNR, BER, débit…)') +
      (kpiCount > 0 ? ` ; ${kpiCount} conservé(s) comme KPI bruts, sans conversion ni imputation` : '');
    s.detection.column_mapping.push(...Array.from(p.recognised, ([ind, f]) => ({ column: ind, field: f })));
    if (p.measurementRows.length) {
      s.detection.kind = 'measurements';
      s.rows = p.measurementRows;
      s.detection.data_rows = p.measurementRows.length;
    }
  }

  const measurementSheets = sheets.filter((s) => s.detection.kind === 'measurements');
  const alarmSheets = sheets.filter((s) => s.detection.kind === 'alarms');
  const inventorySheets = sheets.filter((s) => s.detection.kind === 'inventory');
  const kpiSheets = sheets.filter((s) => s.detection.kind === 'kpi');

  const allAlarms = dedupeAlarms(alarmSheets.flatMap((s) => parseAlarms(s, warnings)), warnings);

  const observations: NodeObservation[] = [];
  for (const s of [...measurementSheets, ...inventorySheets, ...alarmSheets]) {
    for (const row of s.rows) {
      const o = observationFromRow(row, s.detection.kind === 'measurements');
      if (o) observations.push(o);
    }
  }
  const kpiPerNode = new Map<string, NodeObservation>();
  for (const k of kpis) {
    const o = kpiPerNode.get(nodeKey(k.node_id)) ?? { node_id: k.node_id, kpi_samples: 0 };
    o.kpi_samples = (o.kpi_samples ?? 0) + 1;
    kpiPerNode.set(nodeKey(k.node_id), o);
  }
  observations.push(...kpiPerNode.values());
  const equipment = detectEquipment(observations, allAlarms);
  const outKeys = outOfScopeKeys(equipment);
  const alarms = allAlarms.filter((a) => !outKeys.has(nodeKey(a.node_id)));

  // Technology found from the inventory, model or frequency fills rows without a technology column
  const detectedTech = new Map<string, string>();
  for (const e of equipment) {
    if (e.tech_type && e.tech_source && e.tech_source !== 'nom') detectedTech.set(nodeKey(e.node_id), e.tech_type);
  }

  const entries: EquipmentLogEntry[] = [];
  let skippedRows = 0;
  let truncated = false;
  for (const s of measurementSheets) {
    s.rows.forEach((row, i) => {
      if (entries.length >= MAX_MEASUREMENT_ROWS) {
        truncated = true;
        return;
      }
      const node = str(pickField(row, MEASUREMENT_ALIASES.node_id));
      const ownTech = str(pickField(row, MEASUREMENT_ALIASES.tech_type));
      const injected = node && !ownTech ? detectedTech.get(nodeKey(node)) : undefined;
      const entry = mapRawObjectToEntry(injected ? { tech_type: injected, ...row } : row, i);
      if (entry) entries.push(entry);
      else skippedRows++;
    });
  }
  if (truncated) warnings.push(`Import limité aux ${MAX_MEASUREMENT_ROWS} premières mesures.`);
  const scoped = restrictToRadio(equipment, entries, allAlarms);
  entries.splice(0, entries.length, ...scoped.entries);
  for (let i = kpis.length - 1; i >= 0; i--) if (outKeys.has(nodeKey(kpis[i].node_id))) kpis.splice(i, 1);
  if (scoped.warning) warnings.push(scoped.warning);
  if (skippedRows) warnings.push(`${skippedRows} ligne(s) de mesure sans identifiant d’équipement ignorée(s).`);

  const usesDates = sheets.some(
    (s) =>
      !utcSheets.has(s.detection.sheet_name) &&
      s.detection.kind !== 'ignored' &&
      s.detection.column_mapping.some((m) => /timestamp|raised_at|cleared_at/.test(m.field))
  );
  if (usesDates) {
    warnings.push('Les dates Excel n’ont pas de fuseau horaire : elles sont lues comme des heures UTC.');
  }
  if (measurementSheets.length === 0) {
    warnings.push('Aucun onglet de mesures détecté : les agents d’analyse n’ont pas été relancés.');
  }
  if (kpiSheets.length > 0 && kpis.length > 0) {
    warnings.push(
      `${kpis.length} valeur(s) d’indicateurs non radio conservée(s) comme KPI bruts (consultables via /api/kpis) : les agents radio ne les utilisent pas.`
    );
  }
  if (measurementSheets.length + alarmSheets.length + inventorySheets.length + kpiSheets.length === 0) {
    throw new ExcelImportError(
      `Aucun onglet exploitable dans « ${fileName} ». ${sheets.map((s) => `« ${s.detection.sheet_name} » : ${s.detection.reason}`).join(' ; ')}.`
    );
  }

  return {
    entries,
    alarms,
    kpis,
    observations,
    equipment,
    skippedRows,
    report: {
      file_name: fileName.replace(/[^\w.\-() ]+/g, '_').slice(0, 100),
      imported_at: new Date().toISOString(),
      sheets: sheets.map((s) => s.detection),
      measurement_rows: entries.length,
      alarm_count: alarms.length,
      kpi_samples: kpis.length,
      equipment_count: equipment.length,
      warnings,
    },
  };
}
