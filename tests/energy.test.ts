import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { EquipmentLogEntry, TeamDecision } from '../shared/types.js';
import { generateSampleEquipmentLogs } from '../server/agents/sampleLogs.js';
import { parseEquipmentLogContent, runLogTrainingAgent } from '../server/agents/logTrainingAgent.js';
import { runTheoreticalSimAgent, TECH_PRESETS } from '../server/agents/theoreticalSimAgent.js';
import { runAnomalyDetectionAgent } from '../server/agents/anomalyDetectionAgent.js';
import { runSupervisor } from '../server/agents/supervisorAgent.js';
import { runEnergySaving } from '../server/agents/energySaving.js';

function energy(entries: EquipmentLogEntry[], decisions?: Map<string, TeamDecision>) {
  const agent1 = runLogTrainingAgent({ entries, detectedFormat: 'sample' });
  const agent3 = runAnomalyDetectionAgent(agent1, runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, agent1));
  const supervision = runSupervisor({ sourceName: 'test', entries, agent1, agent3, alarms: [], prediction: null, equipment: [] });
  return runEnergySaving({ sourceName: 'test', entries, supervision, decisions });
}

/** A healthy LTE cell over 2 days, sampled every 15 min, with the given load per UTC hour. */
function cell(id: string, site: [number, number], capacity: number, txDbm: number, loadAt: (h: number) => number): EquipmentLogEntry[] {
  const out: EquipmentLogEntry[] = [];
  const start = Date.parse('2026-03-02T00:00:00Z');
  for (let i = 0; i < 2 * 24 * 4; i++) {
    const t = start + i * 15 * 60_000;
    const load = loadAt(new Date(t).getUTCHours());
    out.push({
      timestamp: new Date(t).toISOString(),
      node_id: id,
      tech_type: 'lte_1800',
      tx_rate_mbps: capacity * load,
      rx_rate_mbps: capacity * load,
      throughput_mbps: capacity * load,
      capacity_mbps: capacity,
      tx_power_dbm: txDbm,
      rx_power_dbm: -73,
      snr_db: 21,
      ber: 1e-9,
      packet_loss_pct: 0.01,
      latency_ms: 1.3,
      jitter_ms: 0.2,
      temperature_c: 42,
      cpu_usage: 0.3,
      distance_km: 0.8,
      frequency_ghz: 1.8,
      bandwidth_mhz: 20,
      modulation: 16,
      site_lat: site[0],
      site_lon: site[1],
    });
  }
  return out;
}

test('Energy on the sample: low-traffic cells only, links never put to sleep', () => {
  const r = energy(generateSampleEquipmentLogs());
  const node = (id: string) => r.nodes.find((n) => n.node_id === id)!;

  // Capacity carrier next to ENB-4G-01, and an isolated rural cell
  assert.ok(node('ENB-4G-02').action);
  assert.ok(node('ENB-4G-02').action!.evidence.some((e) => e.includes('ENB-4G-01')), 'the co-located cell is considered');
  const rural = node('GNB-5G-05').action!;
  assert.equal(rural.kind, 'veille_partielle');
  assert.ok(rural.evidence.some((e) => e.includes('Aucune cellule mesurée à moins de 1 km')));

  // Busy cells stay on, links have no sleep mode, failed equipment is left to the supervisor
  for (const id of ['ENB-4G-01', 'GNB-5G-01', 'GNB-5G-03', 'BTS-2G-01']) assert.equal(node(id).action, null, id);
  for (const n of r.nodes.filter((x) => x.system === 'faisceau_hertzien')) assert.equal(n.action, null);
  assert.match(node('NODEB-3G-01').reason ?? '', /panne/);

  assert.equal(r.counts.candidates, 2);
  assert.equal(r.total_saving_w, r.nodes.reduce((s, n) => s + (n.action?.saving_w ?? 0), 0));
  // Under 24 h of history: no daily figure
  assert.ok(r.nodes.every((n) => n.action === null || n.action.saving_kwh_day === null));
});

test('Energy: a cell sleeps at night when a large co-located cell carries its traffic', () => {
  const night = (h: number) => (h >= 1 && h < 6 ? 0.15 : 0.55);
  const entries = [
    ...cell('ENB-CAP-01', [34.0, -6.8], 150, 46, night),
    ...cell('ENB-COV-01', [34.0005, -6.8004], 1500, 46, (h) => (h >= 1 && h < 6 ? 0.1 : 0.4)),
  ];
  const r = energy(entries);
  const a = r.nodes.find((n) => n.node_id === 'ENB-CAP-01')!.action!;
  assert.equal(a.kind, 'veille_cellule');
  assert.equal(a.absorbed_by, 'ENB-COV-01');
  assert.ok(a.saving_w > 130, 'more than the partial sleep');
  assert.ok(a.evidence.some((e) => e.startsWith('Alternative : veille partielle')));
  // Two days of history: the usual quiet hours and a daily saving
  assert.deepEqual(r.nodes.find((n) => n.node_id === 'ENB-CAP-01')!.low_hours, [1, 2, 3, 4, 5]);
  assert.ok(a.saving_kwh_day !== null && a.saving_kwh_day > 0);

  // The covering cell can only absorb up to the limit: a busy one keeps the cell awake
  const busy = energy([
    ...cell('ENB-CAP-01', [34.0, -6.8], 150, 46, night),
    ...cell('ENB-COV-01', [34.0005, -6.8004], 150, 46, () => 0.68),
  ]);
  assert.equal(busy.nodes.find((n) => n.node_id === 'ENB-CAP-01')!.action!.kind, 'veille_partielle');
});

test('Energy: real microwave links get no sleep proposal; decisions attach to stable ids', () => {
  const csv = fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8');
  const real = energy(parseEquipmentLogContent(csv, 'openrainer.csv').entries);
  assert.equal(real.counts.cells, 0);
  assert.equal(real.counts.candidates, 0);
  assert.ok(real.counts.links > 0);

  const first = energy(generateSampleEquipmentLogs());
  const id = first.nodes.find((n) => n.node_id === 'GNB-5G-05')!.action!.id;
  const again = energy(generateSampleEquipmentLogs(), new Map([[id, { status: 'rejetée', at: '2026-01-01T00:00:00Z', comment: '' }]]));
  assert.equal(again.nodes.find((n) => n.node_id === 'GNB-5G-05')!.action!.decision?.status, 'rejetée');
  assert.equal(again.counts.rejected, 1);
});
