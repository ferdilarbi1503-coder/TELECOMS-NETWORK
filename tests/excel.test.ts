import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { ExcelImportError, ingestExcelWorkbook, normalizeSeverity } from '../server/agents/excelIngest.js';
import { detectEquipment, observationsFromEntries } from '../server/agents/equipmentDetection.js';
import { runLogTrainingAgent } from '../server/agents/logTrainingAgent.js';

type Cell = string | number | null | { date: string };

/** Build an .xlsx in memory; `{ date }` cells become real Excel dates (serial + date format). */
function buildWorkbook(sheets: Record<string, Cell[][]>): Buffer {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    const ws = XLSX.utils.aoa_to_sheet(rows.map((r) => r.map((c) => (c && typeof c === 'object' ? null : c))));
    rows.forEach((r, ri) =>
      r.forEach((c, ci) => {
        if (c && typeof c === 'object') {
          const serial = Date.parse(c.date) / 86_400_000 + 25569;
          ws[XLSX.utils.encode_cell({ r: ri, c: ci })] = { t: 'n', v: serial, z: 'yyyy-mm-dd hh:mm' };
        }
      })
    );
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

function measurementRows(): Cell[][] {
  const rows: Cell[][] = [
    ['Export PM — réseau de démonstration'], // title line above the table
    [],
    ['NE Name', 'Date', 'RSL (dBm)', 'TSL', 'SNR', 'Débit', 'Fréquence'],
  ];
  for (let i = 0; i < 16; i++) {
    const ts = new Date(Date.UTC(2026, 11, 1, 8, i * 15)).toISOString();
    rows.push(['MW-ALGER-01', { date: ts }, -42 - i * 0.2, 18, 31 - i * 0.3, 300 + i * 2, '18 GHz']);
    rows.push(['GNB-ORAN-07', { date: ts }, -78 - i * 0.1, 43, 22, 450 + i, '3500 MHz']);
  }
  return rows;
}

test('Excel import classifies sheets, reads dates as UTC and maps measurement columns', () => {
  const buf = buildWorkbook({
    Mesures: measurementRows(),
    Alarmes: [
      ['Équipement', 'Sévérité', 'Code alarme', 'Description', 'Date apparition', 'Date fin'],
      ['MW-ALGER-01', 'Critique', 'MW_LOS', 'Perte de signal radio', { date: '2026-12-01T09:10:00Z' }, null],
      ['MW-ALGER-01', 'Majeur', 'HIGH_BER', 'BER élevé', '01/12/2026 08:40', '01/12/2026 08:55'],
      ['MW-ALGER-01', 'Majeur', 'HIGH_BER', 'BER élevé', '01/12/2026 08:40', '01/12/2026 08:55'], // duplicate
      ['GNB-ORAN-07', 'warning', 'TEMP_HIGH', 'Température élevée', { date: '2026-12-01T10:00:00Z' }, null],
      ['', 'Mineur', 'X', 'sans équipement', { date: '2026-12-01T10:00:00Z' }, null],
    ],
    Inventaire: [
      ['NE', 'Constructeur', 'Modèle', 'sysObjectID', 'Adresse IP'],
      ['MW-ALGER-01', '', 'OptiX RTN 950A', '1.3.6.1.4.1.2011.2.25', '10.0.0.1'],
      ['GNB-ORAN-07', 'Ericsson', 'Baseband 6630', '', '10.0.0.2'],
    ],
    Notes: [['Commentaire libre'], ['rien à importer']],
  });

  const r = ingestExcelWorkbook(buf, 'reseau.xlsx');
  const kinds = Object.fromEntries(r.report.sheets.map((s) => [s.sheet_name, s.kind]));
  assert.deepEqual(kinds, { Mesures: 'measurements', Alarmes: 'alarms', Inventaire: 'inventory', Notes: 'ignored' });
  assert.equal(r.report.sheets.find((s) => s.sheet_name === 'Mesures')?.header_row, 3);

  assert.equal(r.entries.length, 32);
  const first = r.entries.find((e) => e.node_id === 'MW-ALGER-01')!;
  assert.equal(first.timestamp, '2026-12-01T08:00:00.000Z');
  assert.equal(first.timestamp_estimated, false);
  assert.equal(first.rx_power_dbm, -42);
  assert.equal(first.frequency_ghz, 18);
  assert.ok(!(first.missing_fields ?? []).includes('throughput_mbps'));
  // Technology was not in the measurement sheet: it comes from the model / frequency
  const gnb = r.entries.find((e) => e.node_id === 'GNB-ORAN-07')!;
  assert.equal(gnb.tech_type, 'nr_5g_3500');
  assert.equal(gnb.frequency_ghz, 3.5);

  assert.equal(r.alarms.length, 3, 'duplicate and node-less alarms are dropped');
  const los = r.alarms.find((a) => a.code === 'MW_LOS')!;
  assert.equal(los.severity, 'critical');
  assert.equal(los.active, true);
  assert.equal(los.service_affecting, true);
  const ber = r.alarms.find((a) => a.code === 'HIGH_BER')!;
  assert.equal(ber.raised_at, '2026-12-01T08:40:00.000Z');
  assert.equal(ber.cleared_at, '2026-12-01T08:55:00.000Z');
  assert.equal(ber.active, false);
  assert.equal(ber.service_affecting, false);
  assert.ok(r.report.warnings.some((w) => /double/.test(w)));
  assert.ok(r.report.warnings.some((w) => /UTC/.test(w)));

  const mw = r.equipment.find((e) => e.node_id === 'MW-ALGER-01')!;
  assert.equal(mw.vendor, 'Huawei');
  assert.equal(mw.tech_type, 'microwave_18ghz');
  assert.equal(mw.confidence, 'élevé');
  assert.equal(mw.ip_address, '10.0.0.1');
  assert.equal(mw.measurement_rows, 16);
  assert.equal(mw.alarm_count, 2);
  assert.equal(mw.active_alarm_count, 1);
  const ran = r.equipment.find((e) => e.node_id === 'GNB-ORAN-07')!;
  assert.equal(ran.vendor, 'Ericsson');
  assert.equal(ran.tech_type, 'nr_5g_3500');

  // The imported measurements are usable by Agent 1 as they are
  const a1 = runLogTrainingAgent({ entries: r.entries, detectedFormat: 'excel', sourceName: 'reseau.xlsx' });
  assert.equal(a1.origin, 'measured_log');
  assert.equal(a1.node_count, 2);
  assert.ok(a1.training.train_samples > 0);
});

test('Excel import rejects non-workbooks and workbooks without usable sheets', () => {
  assert.throws(() => ingestExcelWorkbook(Buffer.from('node_id,rx\nA,-40\n'), 'faux.xlsx'), ExcelImportError);
  assert.throws(() => ingestExcelWorkbook(Buffer.alloc(0), 'vide.xlsx'), ExcelImportError);
  const empty = buildWorkbook({ Feuil1: [['a', 'b'], [1, 2]] });
  assert.throws(() => ingestExcelWorkbook(empty, 'inutile.xlsx'), /Aucun onglet exploitable/);
});

test('Excel alarm-only workbook does not produce measurements', () => {
  const buf = buildWorkbook({
    Events: [
      ['Source', 'Alarm Name', 'Occurrence Time', 'Status'],
      ['RTR-1', 'Link Down', '2026-12-02 11:00:00', 'Cleared'],
    ],
  });
  const r = ingestExcelWorkbook(buf, 'events.xlsx');
  assert.equal(r.entries.length, 0);
  assert.equal(r.alarms.length, 1);
  assert.equal(r.alarms[0].active, false);
  assert.equal(r.alarms[0].service_affecting, true);
  assert.equal(r.alarms[0].severity, 'warning', 'no severity column: default severity');
  assert.ok(r.report.warnings.some((w) => /Aucun onglet de mesures/.test(w)));
});

test('severity normalisation covers French and English vendor wording', () => {
  assert.equal(normalizeSeverity('Critique'), 'critical');
  assert.equal(normalizeSeverity('MAJOR'), 'major');
  assert.equal(normalizeSeverity('Mineure'), 'minor');
  assert.equal(normalizeSeverity('Avertissement'), 'warning');
  assert.equal(normalizeSeverity('Indeterminate'), 'info');
  assert.equal(normalizeSeverity('???'), null);
});

test('equipment detection from measurements alone stays honest about weak clues', () => {
  const eq = detectEquipment([
    { node_id: 'FH-LEPIDA-70', tech_hint: 'microwave_18ghz', frequency_ghz: 25.6, measurement_rows: 3 },
    { node_id: 'SITE-42', measurement_rows: 1 },
    { node_id: 'X', sys_descr: 'Cisco IOS XR Software, ASR9K', measurement_rows: 0 },
  ]);
  const fh = eq.find((e) => e.node_id === 'FH-LEPIDA-70')!;
  assert.equal(fh.tech_type, 'microwave_18ghz');
  assert.equal(fh.tech_source, 'colonne');
  assert.equal(fh.vendor, null);
  const unknown = eq.find((e) => e.node_id === 'SITE-42')!;
  assert.equal(unknown.tech_type, null);
  assert.equal(unknown.confidence, 'faible');
  assert.equal(eq.find((e) => e.node_id === 'X')!.vendor, 'Cisco');

  const obs = observationsFromEntries(
    runLogTrainingAgent({}).nodes.map((n) => ({ ...n.latest_entry, missing_fields: [] }))
  );
  assert.ok(obs.length > 0 && obs.every((o) => o.tech_hint));
});

// Layout of the Zenodo 7003755 export (China Mobile / Huawei 5G core): Chinese headers,
// enumerations serialised as "{name=…, id=…}", alarm text as CDATA JSON, KPIs in long format.
test('Excel import reads Chinese operator exports (alarms, inventory, long-format KPIs)', () => {
  const cdata = (status: number) =>
    `<![CDATA[{"alarmType":"业务质量","addInfo":"告警源:pod-1","alarmStatus":${status}}]]>`;
  const alarmsBuf = buildWorkbook({
    Sheet1: [
      ['告警流水号', '告警标题', '网元名称', '告警发生时间', '告警级别', '告警正文', '设备厂家'],
      ['1', 'PFCP链路故障', 'APP-HDNNBOzjSMF006BHW-01AHW012', '2022-08-17 00:45:04', '{name=二级告警, id=2}', cdata(1), '华为'],
      ['2', '平均PDU会话数波动大于历史同期30%', 'APP-HDNNBOzjSMF006BHW-01AHW012', '2022-08-17 01:00:00', "{'name': '三级告警', 'id': 3}", cdata(0), '华为'],
    ],
  });
  const a = ingestExcelWorkbook(alarmsBuf, 'alarm information.xlsx');
  assert.equal(a.report.sheets[0].kind, 'alarms');
  assert.equal(a.alarms.length, 2);
  const [first, second] = a.alarms;
  assert.equal(first.severity, 'major');
  assert.equal(first.raised_at, '2022-08-17T00:45:04.000Z');
  assert.equal(first.code, 'PFCP链路故障');
  assert.equal(first.description, '业务质量 — 告警源:pod-1');
  assert.equal(first.service_affecting, true);
  assert.equal(first.active, true);
  assert.equal(second.severity, 'minor');
  assert.equal(second.active, false, 'alarmStatus 0 in the CDATA record means cleared');
  assert.equal(second.service_affecting, false);

  const invBuf = buildWorkbook({
    Sheet1: [
      ['网元名称', '网元型号', '网元类型', '设备IP', '设备厂家'],
      ['APP-HDNNBOzjSMF006BHW-01AHW012', '5G ToC', 'SMF', null, '华为'],
    ],
  });
  const inv = ingestExcelWorkbook(invBuf, 'network element information.xlsx');
  assert.equal(inv.report.sheets[0].kind, 'inventory');
  const smf = inv.equipment[0];
  assert.equal(smf.vendor, 'Huawei');
  assert.equal(smf.network_function, 'SMF');
  assert.equal(smf.tech_type, null, '"5G ToC" on an SMF must not be read as 5G radio');
  assert.equal(smf.confidence, 'élevé');

  const kpiBuf = buildWorkbook({
    Sheet0: [
      ['设备名称', '指标名称', '指标值', '时间戳'],
      ['APP-HDNNBOzjSMF006BHW-01AHW012', 'PDU会话建立成功次数', '5753', '1660714200000'],
      ['APP-HDNNBOzjSMF006BHW-01AHW012', 'PDU会话建立成功次数', '5801', '1660716000000'],
      ['APP-HDNNBOzjSMF006BHW-01AHW012', 'Function值', 'n/a', '1660716000000'],
    ],
  });
  const k = ingestExcelWorkbook(kpiBuf, 'performance metrics.xlsx');
  assert.equal(k.report.sheets[0].kind, 'kpi');
  assert.equal(k.entries.length, 0, 'session counters are not radio measurements and are never imputed');
  assert.equal(k.kpis.length, 2);
  assert.deepEqual(k.kpis[0], {
    node_id: 'APP-HDNNBOzjSMF006BHW-01AHW012',
    timestamp: '2022-08-17T05:30:00.000Z',
    name: 'PDU会话建立成功次数',
    value: 5753,
  });
  assert.ok(k.report.warnings.some((w) => w.includes('non numérique')));
  assert.ok(!k.report.warnings.some((w) => w.includes('fuseau')), 'epoch times are already UTC');
  assert.equal(k.equipment[0].network_function, 'SMF');
  assert.equal(k.equipment[0].kpi_samples, 2);
});

test('long-format sheets turn known radio indicators into measurements', () => {
  const rows: Cell[][] = [['NE', 'KPI', 'Value', 'Time']];
  for (let i = 0; i < 4; i++) {
    const ts = new Date(Date.UTC(2026, 11, 1, 8, i * 15)).toISOString();
    rows.push(['MW-ALGER-01', 'RSL', -45 - i, { date: ts }]);
    rows.push(['MW-ALGER-01', 'SNR', 30 - i, { date: ts }]);
    rows.push(['MW-ALGER-01', 'Alarm count', 2, { date: ts }]);
  }
  const r = ingestExcelWorkbook(buildWorkbook({ PM: rows }), 'pm-long.xlsx');
  assert.equal(r.report.sheets[0].kind, 'measurements');
  assert.equal(r.entries.length, 4, 'one wide row per node and time');
  assert.equal(r.entries[0].rx_power_dbm, -45);
  assert.equal(r.entries[0].snr_db, 30);
  assert.equal(r.kpis.length, 4, 'the non-radio indicator stays a raw KPI');
});

test('enumerations and Chinese severities are normalised', () => {
  assert.equal(normalizeSeverity('{name=一级告警, id=1}'), 'critical');
  assert.equal(normalizeSeverity("{'name': '四级告警', 'id': 4}"), 'warning');
  assert.equal(normalizeSeverity('紧急'), 'critical');
  assert.equal(normalizeSeverity('次要'), 'minor');
});
