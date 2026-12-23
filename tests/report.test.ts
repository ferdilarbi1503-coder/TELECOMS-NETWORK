import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import type { Agent3Result, AlarmEvent, AlarmSeverity, QosDecision, SnmpStatusResponse, SyslogStatusResponse } from '../shared/types.js';
import { buildOverview } from '../server/reports/overview.js';
import { runFailurePrediction } from '../server/agents/failurePredictionAgent.js';
import { alarmTimeline, buildDashboard, buildMaintenanceWorkbook, type ReportState } from '../server/reports/maintenanceReport.js';
import { DEFAULT_ANOMALY_THRESHOLDS, runAnomalyDetectionAgent } from '../server/agents/anomalyDetectionAgent.js';
import { generateSampleEquipmentLogs } from '../server/agents/sampleLogs.js';
import { runLogTrainingAgent } from '../server/agents/logTrainingAgent.js';
import { runTheoreticalSimAgent, TECH_PRESETS } from '../server/agents/theoreticalSimAgent.js';
import { runSupervisor } from '../server/agents/supervisorAgent.js';
import { runQosOptimizer } from '../server/agents/qosOptimizer.js';
import { runEnergySaving } from '../server/agents/energySaving.js';
import { runSecurityAnalysis } from '../server/agents/securityAgent.js';
import { parseSecurityLog, sampleSecurityLog } from '../server/agents/securityLog.js';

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

test('full report: QoS, energy and security sheets with the team decisions', () => {
  const entries = generateSampleEquipmentLogs();
  const agent1 = runLogTrainingAgent({ entries, detectedFormat: 'sample' });
  const a3 = runAnomalyDetectionAgent(agent1, runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, agent1));
  const supervision = runSupervisor({ sourceName: 'test', entries, agent1, agent3: a3, alarms: [], prediction: null, equipment: [] });
  const events = parseSecurityLog(sampleSecurityLog(entries[entries.length - 1].timestamp)).events;
  const decisions = new Map<string, QosDecision>();
  const run = () => ({
    qos: runQosOptimizer({ sourceName: 'test', entries, supervision, thresholds: a3.thresholds_used, decisions }),
    energy: runEnergySaving({ sourceName: 'test', entries, supervision, decisions }),
    security: runSecurityAnalysis({ sourceName: 'test', events, logSource: 'demo.log', logSynthetic: true, entries, supervision, decisions }),
  });

  const first = run();
  const incident = first.security.incidents[0];
  const sleep = first.energy.nodes.find((n) => n.action)?.action;
  assert.ok(incident && sleep);
  decisions.set(incident.id, { status: 'validée', at: '2026-12-23T08:00:00.000Z', comment: 'compte désactivé' });
  decisions.set(sleep.id, { status: 'rejetée', at: '2026-12-23T08:05:00.000Z', comment: 'site en travaux' });
  const r = run();

  const wb = XLSX.read(buildMaintenanceWorkbook({ ...state([]), agent3: a3, ...r }), { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, [
    'Synthèse',
    'Équipements',
    'Actions préventives',
    'Alarmes',
    'Prédiction de pannes',
    'Optimisation QoS',
    'Énergie',
    'Sécurité',
  ]);

  const qos = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets['Optimisation QoS']);
  assert.equal(qos.length, r.qos.counts.recommendations);
  assert.ok(qos.every((row) => row['Décision de l’équipe'] === 'en attente'));

  const energy = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets['Énergie']);
  const rejected = energy.find((row) => row['Équipement'] === sleep.node_id);
  assert.equal(rejected?.['Décision de l’équipe'], 'rejetée');
  assert.equal(rejected?.['Commentaire'], 'site en travaux');
  assert.equal(rejected?.['Date de la décision'], '2026-12-23 08:05 UTC');

  const sec = XLSX.utils.sheet_to_json<Record<string, string>>(wb.Sheets['Sécurité']);
  const first_row = sec[0];
  assert.equal(first_row['Incident'], incident.title);
  assert.equal(first_row['Décision de l’équipe'], 'validée');
  assert.match(first_row['Réponse proposée'], /^Niveau 4 · Isoler et escalader$/);
  assert.match(first_row['Actions'], /^1\. /);

  const summary = XLSX.utils.sheet_to_json<string[]>(wb.Sheets['Synthèse'], { header: 1 });
  const line = (label: string) => summary.find((row) => row[0] === label);
  assert.match(String(line('Sécurité')?.[1]), new RegExp(`^${r.security.counts.incidents} incident`));
  assert.match(String(line('  Journal de sécurité')?.[1]), /démonstration, généré/);
  assert.ok(summary.some((row) => row[0] === '  Décisions de l’équipe' && row[1] === '0 validée(s) / 1 rejetée(s)'), 'energy');
  assert.ok(summary.some((row) => row[0] === '  Décisions de l’équipe' && row[1] === '1 validée(s) / 0 rejetée(s)'), 'security');

  // Dashboard summary: decided items leave the pending lists
  const snmp = { configured: false, running: false, targets: [], traps: { received: 0 }, last_analysis_at: null } as unknown as SnmpStatusResponse;
  const syslog = { configured: true, running: true, received: 12, refused: 1, security_events: 3 } as unknown as SyslogStatusResponse;
  const o = buildOverview({ sourceName: 'test', ...r, snmp, syslog });
  assert.equal(o.security.incidents, r.security.incidents.length);
  assert.equal(o.security.pending, r.security.incidents.length - 1);
  assert.ok(!o.security.top.some((i) => i.id === incident.id), 'the validated incident is no longer pending');
  assert.equal(o.security.top.length, Math.min(4, o.security.pending));
  const sevOrder = ['critique', 'élevée', 'moyenne', 'faible'];
  assert.deepEqual(
    o.security.top.map((i) => sevOrder.indexOf(i.severity ?? '')),
    [...o.security.top.map((i) => sevOrder.indexOf(i.severity ?? ''))].sort((a, b) => a - b),
    'most severe first'
  );
  assert.equal(o.security.log_synthetic, true);
  assert.equal(o.energy.pending, o.energy.proposals - 1);
  assert.ok(!o.energy.top.some((a) => a.id === sleep.id));
  const pendingSaving = r.energy.nodes.flatMap((n) => (n.action && !n.action.decision ? [n.action.saving_w] : [])).reduce((a, b) => a + b, 0);
  assert.equal(o.energy.pending_saving_w, Math.round(pendingSaving));
  assert.equal(o.qos.pending, r.qos.counts.recommendations);
  assert.ok(o.qos.top.length > 0 && o.qos.top.length <= 4);
  const goals = o.qos.top.map((q) => q.detail.split(' · ')[0]);
  const goalOrder = ['Rétablir la qualité', 'Réduire le brouillage', 'Augmenter la capacité', 'Réduire la puissance émise'];
  assert.deepEqual(goals.map((g) => goalOrder.indexOf(g)), [...goals.map((g) => goalOrder.indexOf(g))].sort((a, b) => a - b));
  assert.deepEqual(o.live.syslog, { configured: true, running: true, received: 12, refused: 1, security_events: 3 });
  assert.equal(o.live.snmp.running, false);

  // Without these results (dashboard), the workbook keeps its 5 sheets
  assert.equal(XLSX.read(buildMaintenanceWorkbook(state([])), { type: 'buffer' }).SheetNames.length, 5);
});
