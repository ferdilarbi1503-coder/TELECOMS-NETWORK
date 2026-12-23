import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { EquipmentLogEntry, QosDecision } from '../shared/types.js';
import { generateSampleEquipmentLogs } from '../server/agents/sampleLogs.js';
import { parseEquipmentLogContent, runLogTrainingAgent } from '../server/agents/logTrainingAgent.js';
import { computeMQamBer, runTheoreticalSimAgent, TECH_PRESETS } from '../server/agents/theoreticalSimAgent.js';
import { runAnomalyDetectionAgent } from '../server/agents/anomalyDetectionAgent.js';
import { runSupervisor } from '../server/agents/supervisorAgent.js';
import { runQosOptimizer } from '../server/agents/qosOptimizer.js';

function optimise(entries: EquipmentLogEntry[], decisions?: Map<string, QosDecision>) {
  const agent1 = runLogTrainingAgent({ entries, detectedFormat: 'sample' });
  const agent3 = runAnomalyDetectionAgent(agent1, runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, agent1));
  const supervision = runSupervisor({ sourceName: 'test', entries, agent1, agent3, alarms: [], prediction: null, equipment: [] });
  return runQosOptimizer({ sourceName: 'test', entries, supervision, thresholds: agent3.thresholds_used, decisions });
}

test('QoS thresholds: each modulation meets the target BER at its required SNR', () => {
  const q = optimise(generateSampleEquipmentLogs());
  let previous = -Infinity;
  for (const t of q.modulation_thresholds) {
    assert.ok(t.snr_db > previous, 'a higher order needs more SNR');
    previous = t.snr_db;
    const ber = computeMQamBer(t.snr_db - 10 * Math.log10(Math.log2(t.modulation)), t.modulation);
    assert.ok(ber <= q.target_ber * 1.01, `${t.modulation}: ${ber}`);
  }
});

test('QoS proposals on the sample scenarios', () => {
  const q = optimise(generateSampleEquipmentLogs());
  const node = (id: string) => q.nodes.find((n) => n.node_id === id);
  const kinds = (id: string) => node(id)!.recommendations.map((r) => r.id.split(':')[1]);

  // Clean 60 GHz link with a high SNR: more capacity, then less power with the margin left
  const mmw = node('MMW-LINK-01')!;
  const up = mmw.recommendations.find((r) => r.lever === 'modulation')!;
  assert.equal(up.current, '64-QAM');
  assert.equal(up.proposed, '256-QAM');
  assert.ok(kinds('MMW-LINK-01').includes('atpc'));

  // Congested cell: offload to measured neighbours with room
  const offload = node('GNB-5G-03')!.recommendations.find((r) => r.lever === 'ressources')!;
  assert.match(offload.action, /GNB-5G-01/);
  assert.ok(!/GNB-5G-02|GNB-5G-04/.test(offload.action), 'interfered cells do not take traffic');
  assert.ok(kinds('GNB-5G-03').includes('mu-mimo'));

  // Interfering neighbours: power, beams and channel, all aimed at the other cell
  for (const [a, b] of [['GNB-5G-02', 'GNB-5G-04'], ['GNB-5G-04', 'GNB-5G-02']]) {
    const recs = node(a)!.recommendations;
    assert.deepEqual([...new Set(recs.map((r) => r.lever))].sort(), ['beamforming', 'puissance', 'ressources']);
    assert.ok(recs.every((r) => r.goal === 'Réduire le brouillage'));
    assert.ok(recs.some((r) => r.action.includes(b)));
    // A cell's modulation follows link adaptation: reported as an issue, not a setting
    assert.ok(!recs.some((r) => r.lever === 'modulation'));
    assert.ok(node(a)!.issues.some((i) => i.includes('adaptation de lien')));
  }

  // Healthy equipment: nothing to change
  for (const id of ['FH-RABAT-01', 'GNB-5G-01', 'ENB-4G-01']) assert.equal(node(id)!.recommendations.length, 0, id);
  // Failed equipment is left to the supervisor
  assert.equal(node('FH-CASA-02'), undefined);
  assert.ok(q.counts.skipped_failed >= 1);
  assert.equal(q.counts.recommendations, q.nodes.reduce((s, n) => s + n.recommendations.length, 0));
});

test('QoS on real links without SNR: received level only, nothing invented', () => {
  const csv = fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8');
  const q = optimise(parseEquipmentLogContent(csv, 'openrainer.csv').entries);
  assert.ok(q.nodes.length > 0);
  for (const n of q.nodes) {
    assert.notEqual(n.modulation_basis, 'SNR mesuré');
    assert.equal(n.kpis.snr_low_db, null);
    assert.equal(n.kpis.load_pct, null);
    assert.ok(!n.recommendations.some((r) => r.lever === 'beamforming' || r.lever === 'ressources'));
  }
  const kinds = q.nodes.flatMap((n) => n.recommendations.map((r) => r.id.split(':')[1]));
  assert.ok(kinds.includes('atpc'));
  assert.ok(kinds.includes('marge-bond'), 'storm fades below the QPSK threshold');
  // A hop that needs more margin is not also told to lower its power
  for (const n of q.nodes) {
    const k = n.recommendations.map((r) => r.id.split(':')[1]);
    assert.ok(!(k.includes('marge-bond') && k.includes('atpc')), n.node_id);
  }
});

test('QoS decisions attach to stable proposal ids', () => {
  const first = optimise(generateSampleEquipmentLogs());
  const rec = first.nodes.find((n) => n.node_id === 'MMW-LINK-01')!.recommendations[0];
  const decisions = new Map<string, QosDecision>([[rec.id, { status: 'validée', at: '2026-01-01T00:00:00Z', comment: '' }]]);
  const second = optimise(generateSampleEquipmentLogs(), decisions);
  const again = second.nodes.flatMap((n) => n.recommendations).find((r) => r.id === rec.id)!;
  assert.equal(again.decision?.status, 'validée');
  assert.equal(second.counts.validated, 1);
});
