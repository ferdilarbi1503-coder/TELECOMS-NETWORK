import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AlarmEvent } from '../shared/types.js';
import { generateSampleEquipmentLogs } from '../server/agents/sampleLogs.js';
import { parseEquipmentLogContent, runLogTrainingAgent } from '../server/agents/logTrainingAgent.js';
import { runTheoreticalSimAgent, TECH_PRESETS } from '../server/agents/theoreticalSimAgent.js';
import { runAnomalyDetectionAgent } from '../server/agents/anomalyDetectionAgent.js';
import { runSupervisor } from '../server/agents/supervisorAgent.js';

function supervise(entries: ReturnType<typeof generateSampleEquipmentLogs>, alarms: AlarmEvent[] = []) {
  const agent1 = runLogTrainingAgent({ entries, detectedFormat: 'sample' });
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
  const r = supervise(real);
  assert.equal(r.neighbour_basis, 'coordonnées');
  assert.ok(r.nodes.every((n) => n.interference.state === 'non_evaluable'));
  assert.ok(r.nodes.every((n) => n.congestion.state === 'non_mesure'));
  const outage = r.nodes.find((n) => n.node_id === 'FH-LEPIDA-70')!; // RSL -100 dBm
  assert.equal(outage.degradation.state, 'en_panne');
  assert.equal(outage.priority.level, 'P1');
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
