import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { ExcelImportError, ingestExcelWorkbook, normalizeSeverity } from '../server/agents/excelIngest.js';
import { detectEquipment, observationsFromEntries, restrictToRadio } from '../server/agents/equipmentDetection.js';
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

test('radio scope: generations from bands and element types, the rest out of scope', () => {
  const eq = detectEquipment([
    { node_id: 'S1', frequency_ghz: 0.935 },
    { node_id: 'S2', frequency_ghz: 2.14 },
    { node_id: 'S3', frequency_ghz: 3.6 },
    { node_id: 'S4', frequency_ghz: 80 },
    { node_id: 'S5', ne_type: 'NodeB' },
    { node_id: 'S6', model: 'Flexi Multiradio 10' },
    { node_id: 'S7', frequency_ghz: 193_100 },
    { node_id: 'X', sys_descr: 'Cisco IOS XR Software, ASR9K' },
  ]);
  const by = (id: string) => eq.find((e) => e.node_id === id)!;
  assert.equal(by('S1').tech_type, 'gsm_900');
  assert.equal(by('S2').tech_type, 'umts_2100');
  assert.equal(by('S3').tech_type, 'nr_5g_3500');
  assert.equal(by('S4').tech_type, 'mmwave_60ghz');
  assert.equal(by('S4').system, 'faisceau_hertzien');
  assert.equal(by('S5').tech_type, 'umts_2100', 'NodeB without e/g is 3G');
  assert.deepEqual([by('S6').system, by('S6').tech_type, by('S6').vendor], ['acces_radio', null, 'Nokia (Alcatel-Lucent)']);
  assert.match(by('S7').out_of_scope ?? '', /optique/);
  assert.equal(by('X').out_of_scope, 'routeur ou commutateur IP');

  const entries = [{ node_id: 'S1' }, { node_id: 'x' }, { node_id: 'S7' }];
  const scoped = restrictToRadio(eq, entries, [{ node_id: 'X ' }, { node_id: 'S3' }]);
  assert.deepEqual(scoped.entries, [{ node_id: 'S1' }]);
  assert.deepEqual(scoped.alarms, [{ node_id: 'S3' }]);
  assert.match(scoped.warning ?? '', /2 équipement\(s\) hors périmètre radio/);
});

// Layout of a Huawei northbound (U2000/U2020) radio export: Chinese headers, enumerations
// serialised as "{name=…, id=…}", alarm text as CDATA JSON, KPIs in long format. A core
// network element in the same export is listed as out of scope and left out of the analysis.
const SMF = 'APP-HDNNBOzjSMF006BHW-01AHW012';

test('Excel import reads Chinese radio exports (alarms, inventory, long-format KPIs)', () => {
  const cdata = (status: number) =>
    `<![CDATA[{"alarmType":"设备告警","addInfo":"告警源:RRU-1","alarmStatus":${status}}]]>`;
  const alarmsBuf = buildWorkbook({
    Sheet1: [
      ['告警流水号', '告警标题', '网元名称', '告警发生时间', '告警级别', '告警正文', '设备厂家'],
      ['1', '小区退服告警', 'eNodeB-ORAN-0101', '2022-08-17 00:45:04', '{name=二级告警, id=2}', cdata(1), '华为'],
      ['2', '射频单元驻波告警', 'gNodeB-ORAN-0207', '2022-08-17 01:00:00', "{'name': '三级告警', 'id': 3}", cdata(0), '华为'],
      ['3', 'PFCP链路故障', SMF, '2022-08-17 01:10:00', '{name=二级告警, id=2}', cdata(1), '华为'],
    ],
  });
  const a = ingestExcelWorkbook(alarmsBuf, 'alarm information.xlsx');
  assert.equal(a.report.sheets[0].kind, 'alarms');
  assert.equal(a.alarms.length, 2, 'the core element’s alarm is not analysed');
  assert.ok(a.report.warnings.some((w) => w.includes('hors périmètre radio') && w.includes(SMF)));
  const [first, second] = a.alarms;
  assert.equal(first.severity, 'major');
  assert.equal(first.raised_at, '2022-08-17T00:45:04.000Z');
  assert.equal(first.code, '小区退服告警');
  assert.equal(first.description, '设备告警 — 告警源:RRU-1');
  assert.equal(first.service_affecting, true, '退服 = cell out of service');
  assert.equal(first.active, true);
  assert.equal(second.severity, 'minor');
  assert.equal(second.active, false, 'alarmStatus 0 in the CDATA record means cleared');
  assert.equal(second.service_affecting, false);
  assert.equal(a.equipment.find((e) => e.node_id === 'gNodeB-ORAN-0207')!.tech_type, 'nr_5g_3500');

  const invBuf = buildWorkbook({
    Sheet1: [
      ['网元名称', '网元型号', '网元类型', '设备IP', '设备厂家'],
      ['eNodeB-ORAN-0101', 'BTS3900', 'eNodeB', null, '华为'],
      ['SITE-ORAN-0300', 'BBU5900', null, null, '华为'],
      [SMF, '5G ToC', 'SMF', null, '华为'],
    ],
  });
  const inv = ingestExcelWorkbook(invBuf, 'network element information.xlsx');
  assert.equal(inv.report.sheets[0].kind, 'inventory');
  const enb = inv.equipment.find((e) => e.node_id === 'eNodeB-ORAN-0101')!;
  assert.equal(enb.vendor, 'Huawei');
  assert.equal(enb.tech_type, 'lte_1800');
  assert.equal(enb.system, 'acces_radio');
  assert.equal(enb.confidence, 'élevé');
  const bbu = inv.equipment.find((e) => e.node_id === 'SITE-ORAN-0300')!;
  assert.equal(bbu.system, 'acces_radio', 'a BBU serves several generations');
  assert.equal(bbu.tech_type, null);
  const smf = inv.equipment.find((e) => e.node_id === SMF)!;
  assert.equal(smf.out_of_scope, 'cœur de réseau (SMF)');
  assert.equal(smf.tech_type, null, '"5G ToC" on an SMF must not be read as 5G radio');
  assert.equal(inv.equipment[inv.equipment.length - 1].node_id, SMF, 'out-of-scope equipment is listed last');

  const kpiBuf = buildWorkbook({
    Sheet0: [
      ['设备名称', '指标名称', '指标值', '时间戳'],
      ['eNodeB-ORAN-0101', 'RRC连接建立成功率', '99.2', '1660714200000'],
      ['eNodeB-ORAN-0101', 'RRC连接建立成功率', '98.7', '1660716000000'],
      ['eNodeB-ORAN-0101', 'Function值', 'n/a', '1660716000000'],
      [SMF, 'PDU会话建立成功次数', '5753', '1660714200000'],
    ],
  });
  const k = ingestExcelWorkbook(kpiBuf, 'performance metrics.xlsx');
  assert.equal(k.report.sheets[0].kind, 'kpi');
  assert.equal(k.entries.length, 0, 'success rates are not radio measurements and are never imputed');
  assert.equal(k.kpis.length, 2, 'the core element’s KPI is dropped');
  assert.deepEqual(k.kpis[0], {
    node_id: 'eNodeB-ORAN-0101',
    timestamp: '2022-08-17T05:30:00.000Z',
    name: 'RRC连接建立成功率',
    value: 99.2,
  });
  assert.ok(k.report.warnings.some((w) => w.includes('non numérique')));
  assert.ok(!k.report.warnings.some((w) => w.includes('fuseau')), 'epoch times are already UTC');
  assert.equal(k.equipment.find((e) => e.node_id === 'eNodeB-ORAN-0101')!.kpi_samples, 2);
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
