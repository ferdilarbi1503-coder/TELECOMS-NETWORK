import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import type { Agent3Result, AlarmEvent, AlarmSeverity } from '../shared/types.js';
import { runFailurePrediction } from '../server/agents/failurePredictionAgent.js';
import { alarmTimeline, buildDashboard, buildMaintenanceWorkbook, type ReportState } from '../server/reports/maintenanceReport.js';
import { DEFAULT_ANOMALY_THRESHOLDS } from '../server/agents/anomalyDetectionAgent.js';

let seq = 0;
function alarm(node: string, iso: string, severity: AlarmSeverity, active = false, description = 'desc'): AlarmEvent {
  return {
    id: `R${++seq}`,
    node_id: node,
    raised_at: iso,
    cleared_at: active ? null : iso,
    active,
    code: 'C',
    description,
    severity,
    service_affecting: severity === 'critical',
    source: 'test',
  };
}

const agent3: Agent3Result = {
  evaluated_at: '2024-01-01T00:00:00.000Z',
  global_status: 'risk',
  thresholds_used: DEFAULT_ANOMALY_THRESHOLDS,
  counts: { normal: 1, risk: 1, critique: 0, uncertain: 0, total: 2 },
  avg_severity_score: 10,
  active_anomalies_count: 1,
  assessments: [],
  top_actions: [
    { node_id: 'FH-1', status: 'risk', priority: 'high', action: 'Vérifier le pointage', command: 'NMS> check', eta_before_failure_min: 30 },
  ],
};

function state(alarms: AlarmEvent[]): ReportState {
  return { sourceName: 'test', alarms, equipment: [], agent3, prediction: runFailurePrediction(alarms), now: new Date('2024-01-05T00:00:00Z') };
}

test('alarm timeline: hourly bins for a short history, daily beyond 3 days, 60 bins at most', () => {
  const short = alarmTimeline([
    alarm('A', '2024-01-01T10:15:00Z', 'critical'),
    alarm('A', '2024-01-01T10:45:00Z', 'warning'),
    alarm('B', '2024-01-01T12:00:00Z', 'minor'),
  ]);
  assert.equal(short.bin, 'heure');
  assert.deepEqual(
    short.bins.map((b) => [b.start.slice(11, 13), b.critical, b.major, b.minor, b.other]),
    [
      ['10', 1, 0, 0, 1],
      ['11', 0, 0, 0, 0],
      ['12', 0, 0, 1, 0],
    ]
  );

  const long = alarmTimeline([alarm('A', '2023-01-01T00:00:00Z', 'major'), alarm('A', '2024-01-01T00:00:00Z', 'major')]);
  assert.equal(long.bin, 'jour');
  assert.equal(long.bins.length, 60);
  assert.equal(long.bins.at(-1)?.major, 1, 'the most recent bins are kept');
  assert.equal(alarmTimeline([]).bins.length, 0);
});

test('dashboard counts active alarms by severity and ranks equipment', () => {
  const d = buildDashboard(
    state([
      alarm('A', '2024-01-01T10:00:00Z', 'critical', true),
      alarm('A', '2024-01-01T11:00:00Z', 'major'),
      alarm('b', '2024-01-01T12:00:00Z', 'minor', true),
      alarm('B', '2024-01-01T13:00:00Z', 'minor'),
      alarm('B', '2024-01-01T14:00:00Z', 'minor'),
    ])
  );
  assert.equal(d.alarms.total, 5);
  assert.equal(d.alarms.active, 2);
  assert.equal(d.alarms.active_service_affecting, 1);
  assert.equal(d.alarms.active_by_severity.critical, 1);
  assert.equal(d.alarms.by_severity.minor, 3);
  assert.deepEqual(
    d.alarms.top_equipment.map((e) => [e.node_id, e.active_alarms, e.major_alarms, e.alarms]),
    [
      ['A', 1, 2, 2],
      ['b', 1, 0, 3],
    ],
    'same equipment whatever the case of its name'
  );
  assert.equal(d.prediction.status, 'insufficient_data');
  assert.equal(d.health.global_status, 'risk');
});

test('maintenance workbook: 5 sheets, every alarm, text never turned into a formula', () => {
  const alarms = [
    alarm('A', '2024-01-01T10:00:00Z', 'critical', true, '=HYPERLINK("http://x","clic")'),
    alarm('B', '2024-01-02T10:00:00Z', 'minor'),
  ];
  const wb = XLSX.read(buildMaintenanceWorkbook(state(alarms)), { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['Synthèse', 'Équipements', 'Actions préventives', 'Alarmes', 'Prédiction de pannes']);

  const rows = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets['Alarmes']);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]['Équipement'], 'B', 'most recent first');
  assert.equal(rows[1]['Sévérité'], 'Critique');
  assert.equal(rows[1]['État'], 'active');

  const ws = wb.Sheets['Alarmes'];
  const injected = Object.keys(ws).find((k) => !k.startsWith('!') && String(ws[k].v).startsWith('=HYPERLINK'));
  assert.ok(injected);
  assert.equal(ws[injected].f, undefined, 'no formula');
  assert.equal(ws[injected].t, 's');

  const actions = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets['Actions préventives']);
  assert.ok(actions.some((a) => a['Équipement'] === 'FH-1' && a['Priorité'] === 'Haute'));

  const summary = XLSX.utils.sheet_to_json<string[]>(wb.Sheets['Synthèse'], { header: 1 });
  assert.ok(summary.some((r) => r[0] === 'Alarmes actives' && Number(r[1]) === 1));
});
