import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AlarmEvent } from '../shared/types.js';
import { generateSampleEquipmentLogs } from '../server/agents/sampleLogs.js';
import { parseEquipmentLogContent, runLogTrainingAgent } from '../server/agents/logTrainingAgent.js';
import { runTheoreticalSimAgent, TECH_PRESETS } from '../server/agents/theoreticalSimAgent.js';
import { runAnomalyDetectionAgent } from '../server/agents/anomalyDetectionAgent.js';
import { runSupervisor } from '../server/agents/supervisorAgent.js';

function supervise(entries: ReturnType<typeof generateSampleEquipmentLogs>, alarms: AlarmEvent[] = [], detectedFormat: 'sample' | 'csv' = 'sample') {
  const agent1 = runLogTrainingAgent({ entries, detectedFormat });
  const agent3 = runAnomalyDetectionAgent(agent1, runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, agent1));
  return runSupervisor({ sourceName: 'test', entries, agent1, agent3, alarms, prediction: null, equipment: [] });
}

test('Supervisor finds each sample scenario and its cause', () => {
  const s = supervise(generateSampleEquipmentLogs());
  const node = (id: string) => s.nodes.find((n) => n.node_id === id)!;
  const causeIds = (id: string) => node(id).causes.map((c) => c.id);

  // Interference between the two neighbouring 5G cells on 3.5 GHz
  assert.equal(s.clusters.length, 1);
  assert.deepEqual([...s.clusters[0].nodes].sort(), ['GNB-5G-02', 'GNB-5G-04']);
  assert.equal(node('GNB-5G-02').interference.state, 'inter_sites');
  assert.ok(causeIds('GNB-5G-02').includes('brouillage_inter_sites'));
  assert.ok(node('GNB-5G-02').actions.some((a) => a.team === 'Planification fréquences'));

  // Failing transmitter, congestion, rain shared by neighbouring links
  assert.ok(causeIds('NODEB-3G-01').includes('emetteur'));
  assert.equal(node('GNB-5G-03').congestion.state, 'congestionne');
  assert.ok(causeIds('FH-TANGER-03').includes('pluie'));
  assert.ok(causeIds('MMW-LINK-02').includes('pluie'));

  // Healthy equipment: no cause, lowest priority
  for (const id of ['FH-RABAT-01', 'BTS-2G-01', 'ENB-4G-01', 'GNB-5G-01', 'MMW-LINK-01']) {
    assert.equal(node(id).causes.length, 0, id);
    assert.equal(node(id).priority.level, 'P4', id);
  }

  // Ranking: scores never increase down the list, ranks are 1..n
  s.nodes.forEach((n, i) => {
    assert.equal(n.priority.rank, i + 1);
    if (i > 0) assert.ok(s.nodes[i - 1].priority.score >= n.priority.score);
  });
  // A failed link outranks a degrading one, which outranks a healthy one
  assert.equal(node('FH-CASA-02').priority.level, 'P1');
  assert.ok(node('FH-TANGER-03').priority.score > node('FH-RABAT-01').priority.score);
});

test('Supervisor never invents neighbours, SNR or load', () => {
  const entries = generateSampleEquipmentLogs().map((e) => {
    const { site_lat: _a, site_lon: _b, ...rest } = e;
    return rest;
  });
  const s = supervise(entries);
  assert.equal(s.neighbour_basis, 'aucune');
  assert.equal(s.clusters.length, 0);
  // Still a suspected interference, from the signature alone
  assert.equal(s.nodes.find((n) => n.node_id === 'GNB-5G-02')!.interference.state, 'suspecte');

  // Real microwave links: RSL only, no SNR, no throughput
  const csv = fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8');
  const real = parseEquipmentLogContent(csv, 'openrainer.csv').entries;
  assert.ok(real.every((e) => e.site_lat !== undefined && e.peer_lat !== undefined));
  const r = supervise(real, [], 'csv');
  assert.equal(r.neighbour_basis, 'coordonnées');
  assert.ok(r.nodes.every((n) => n.interference.state === 'non_evaluable'));
  assert.ok(r.nodes.every((n) => n.congestion.state === 'non_mesure'));
  const outage = r.nodes.find((n) => n.node_id === 'FH-LEPIDA-70')!; // RSL -100 dBm
  assert.equal(outage.degradation.state, 'en_panne');
  assert.equal(outage.priority.level, 'P1');

  // A fade already rising again (−97 dBm, back at −76): degraded, but no time left is announced
  const rising = r.nodes.find((n) => n.node_id === 'FH-LEPIDA-275')!;
  assert.equal(rising.degradation.state, 'degradation');
  assert.equal(rising.degradation.eta_h, null);
  assert.match(rising.degradation.summary, /Il remonte/);
});

test('Supervisor announces the time left only while the level is still falling', () => {
  const link = generateSampleEquipmentLogs().filter((e) => e.node_id === 'FH-RABAT-01').slice(-24);
  const start = Date.parse(link[0].timestamp);
  const withRx = (rx: (i: number) => number) =>
    supervise(link.map((e, i) => ({ ...e, timestamp: new Date(start + i * 5 * 60_000).toISOString(), rx_power_dbm: rx(i) }))).nodes[0].degradation;
  const falling = withRx((i) => -42 - i * 0.5);
  assert.equal(falling.state, 'degradation');
  assert.ok(falling.eta_h !== null && falling.eta_h > 0);
  // Same fall, then 6 dB regained over the last samples
  const regained = withRx((i) => (i < 20 ? -42 - i * 0.5 : -51.5 + (i - 19) * 1.5));
  assert.equal(regained.trends.find((t) => t.metric === 'rx_power_dbm')!.eta_h, null);
});

test('A link without signal since the start of the history is set apart from recent failures', () => {
  const alarm = (id: string, node: string, raised_at: string, cleared_at: string | null, description: string): AlarmEvent => ({
    id, node_id: node, raised_at, cleared_at, active: cleared_at === null, code: 'RX_SIGNAL_LOSS', description,
    severity: 'critical', service_affecting: true, source: 'test',
  });
  const start = '2026-01-01T00:00:00Z';
  const history = [
    alarm('A1', 'FH-OLD', start, null, 'Perte du signal reçu'),
    alarm('A2', 'FH-NEW', '2026-01-03T10:00:00Z', null, 'Perte du signal reçu'),
    // Cut at the start too, but it worked in between: a real failure
    alarm('A3', 'FH-BACK', start, '2026-01-01T02:00:00Z', 'Perte du signal reçu'),
    alarm('A4', 'FH-BACK', '2026-01-03T09:00:00Z', null, 'Perte du signal reçu'),
  ];
  const s = supervise(generateSampleEquipmentLogs(), history);
  const node = (id: string) => s.nodes.find((n) => n.node_id === id)!;
  assert.equal(node('FH-OLD').degradation.state, 'sans_signal');
  assert.equal(node('FH-OLD').priority.level, 'P4');
  assert.equal(s.counts.silent, 1);
  for (const id of ['FH-NEW', 'FH-BACK']) {
    assert.equal(node(id).degradation.state, 'en_panne', id);
    assert.equal(node(id).priority.level, 'P1', id);
  }
  // A history shorter than a day cannot tell
  const short = supervise(generateSampleEquipmentLogs(), history.slice(0, 1));
  assert.equal(short.nodes.find((n) => n.node_id === 'FH-OLD')!.degradation.state, 'en_panne');
});

test('Supervisor reads causes from alarm text', () => {
  const alarm = (id: string, node: string, description: string, active: boolean): AlarmEvent => ({
    id,
    node_id: node,
    raised_at: '2026-01-01T10:00:00Z',
    cleared_at: active ? null : '2026-01-01T11:00:00Z',
    active,
    code: id,
    description,
    severity: 'major',
    service_affecting: false,
    source: 'test',
  });
  const s = supervise(generateSampleEquipmentLogs(), [
    alarm('A1', 'ENB-4G-01', 'Uplink interference detected', true),
    alarm('A2', 'BTS-2G-01', 'Mains power failure', true),
    alarm('A3', 'FH-RABAT-01', 'High temperature', false),
  ]);
  const node = (id: string) => s.nodes.find((n) => n.node_id === id)!;
  assert.equal(node('ENB-4G-01').interference.state, 'suspecte');
  assert.ok(node('BTS-2G-01').causes.some((c) => c.id === 'energie' && c.confidence === 'élevée'));
  assert.ok(node('BTS-2G-01').actions.some((a) => a.team === 'Énergie & site' && a.urgency === 'immédiate'));
  assert.ok(node('FH-RABAT-01').causes.some((c) => c.id === 'thermique' && c.confidence === 'faible'));
});
