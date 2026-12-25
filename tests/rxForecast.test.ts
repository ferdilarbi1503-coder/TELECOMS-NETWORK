import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { EquipmentLogEntry } from '../shared/types.js';
import { checkRxModel, predictRxChange, recentMisses, replayRx, rxFeatures, rxWidening, widenReplays, type RxSample } from '../server/agents/rxForecast.js';
import { RX_FORECAST } from '../server/agents/rxForecastWeights.js';
import { buildRxForecast, rxLevelState } from '../server/agents/rxForecastReport.js';
import { buildFadeRisk, fadeRisk, gather, messageOf, type NetworkLevels } from '../server/agents/fadeRisk.js';
import { FADE_GNN } from '../server/agents/fadeRiskWeights.js';
import { inferTechFromNodeId, parseEquipmentLogContent, runLogTrainingAgent } from '../server/agents/logTrainingAgent.js';
import { SeededRandom } from '../server/rng.js';
import { runTheoreticalSimAgent, TECH_PRESETS } from '../server/agents/theoreticalSimAgent.js';
import { DEFAULT_ANOMALY_THRESHOLDS, runAnomalyDetectionAgent } from '../server/agents/anomalyDetectionAgent.js';
import { buildMeasurements } from '../server/reports/measurements.js';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const series = (n: number, rx: (i: number) => number, stepMin = 5): RxSample[] =>
  Array.from({ length: n }, (_, i) => ({ t: T0 + i * stepMin * 60_000, rx: rx(i) }));
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

test('Rx features: gap to nominal, recent moves and spread, as in training', () => {
  // 66 levels at -40, then a fade: -42, -44, -46, -48, -50, -52
  const f = rxFeatures(series(72, (i) => (i < 66 ? -40 : -42 - 2 * (i - 66))), 71)!;
  near(f[0], -12);
  near(f[1], -2);
  near(f[2], -12);
  near(f[3], -7);
  near(f[4], Math.sqrt(35 / 3)); // levels 2 dB apart

  // 1-min polling gives the same features as 5-min data
  const fine = rxFeatures(series(356, (i) => (i < 330 ? -40 : -42 - 2 * Math.floor((i - 330) / 5)), 1), 355)!;
  fine.forEach((v, i) => near(v, f[i]));

  assert.equal(rxFeatures(series(71, () => -40), 70), null, 'less than 6 h');
  assert.equal(rxFeatures(series(72, () => -40, 15), 71), null, '15-min data leaves gaps');
});

test('Rx model: kept horizons beat persistence on the held-out days', () => {
  assert.equal(RX_FORECAST.horizons.at(-1)!.minutes, 1440);
  for (const h of RX_FORECAST.horizons) {
    assert.ok(h.rmse_test < h.rmse_persistence, `${h.minutes} min`);
    assert.ok(h.rmse_fade_test < h.rmse_fade_persistence, `${h.minutes} min, fades`);
  }
  // Real fades of 9 to 15 dB vary: over the test days they come back by 9 dB on average in 60 min
  assert.ok(predictRxChange([-12, -2, -6, -9, 4], 60)! > 2, 'a fade is expected to recover in part');
  assert.ok(Math.abs(predictRxChange([0, 0, 0, 0, 0], 60)!) < 0.3, 'a calm link hardly moves');
  assert.equal(predictRxChange([0, 0, 0, 0, 0], 1441), null, 'not learnt past 24 h');
});

test('Rx model on the real links: used, and nothing shown for unmeasured metrics', () => {
  const { entries } = parseEquipmentLogContent(fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8'), 'openrainer.csv');
  const a1 = runLogTrainingAgent({ entries, detectedFormat: 'csv' });
  assert.equal(a1.training.rx_forecast?.links, 12);
  assert.equal(a1.training.rx_forecast?.measured_on, 'données chargées', '24 h are enough to check the model');
  assert.equal(a1.training.trained, false, 'the throughput model stays untrained');

  const a3 = runAnomalyDetectionAgent(a1, runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, a1));
  for (const a of a3.assessments) {
    const d = (m: string) => a.deltas.find((x) => x.metric === m)!;
    assert.equal(d('rx_power_dbm').predicted_basis, 'modele');
    assert.notEqual(d('tx_power_dbm').measured, null);
    assert.equal(d('tx_power_dbm').predicted, null, 'a copy of the measurement is not a forecast');
    for (const m of ['snr_db', 'throughput_mbps', 'ber', 'latency_ms']) {
      assert.deepEqual([d(m).measured, d(m).predicted, d(m).delta], [null, null, null], m);
    }
  }
});

test('Rx model outside its band: used only if it beats persistence on the loaded data', () => {
  const link = (n: number, rx: (i: number) => number): EquipmentLogEntry[] =>
    parseEquipmentLogContent(
      ['timestamp,node_id,tech_type,tx_power_dbm,rx_power_dbm,distance_km,frequency_ghz']
        .concat(series(n, rx).map((s) => `${new Date(s.t).toISOString()},FH-X-01,microwave_18ghz,20,${s.rx.toFixed(1)},8,18`))
        .join('\n'),
      'x.csv'
    ).entries;
  const run = (n: number, rx: (i: number) => number) => runLogTrainingAgent({ entries: link(n, rx), detectedFormat: 'csv' });

  assert.equal(run(80, () => -40).training.rx_forecast, null, '18 GHz, too short to check');
  const fades = (i: number) => (i % 40 < 6 ? -60 : -40); // short fades that recover
  const ok = run(400, fades);
  assert.equal(ok.training.rx_forecast?.measured_on, 'données chargées');
  const steps = (i: number) => -30 - Math.floor(i / 50) * 6; // drops that never recover
  assert.ok(checkRxModel([series(400, steps)], 60)!.rmse_model > checkRxModel([series(400, steps)], 60)!.rmse_persistence);
  const kept = run(400, steps);
  assert.equal(kept.training.rx_forecast, null);
  assert.equal(kept.nodes[0].rx_forecast_basis, 'tendance');
});

test('Replay: a past forecast uses earlier samples only', () => {
  const wave = (i: number) => -40 - 5 * Math.sin(i / 7);
  const full = replayRx(series(200, wave), 60);
  // Same past, different future: forecasts made before the change must not move
  const changed = replayRx(series(200, (i) => (i < 150 ? wave(i) : -80)), 60);
  const cut = T0 + 149 * 5 * 60_000;
  const before = full.filter((p) => p.t <= cut + 60 * 60_000);
  assert.ok(before.length > 50);
  before.forEach((p, i) => assert.equal(changed[i].predicted, p.predicted));
  assert.equal(full[0].t, T0 + (71 + 12) * 5 * 60_000, 'first forecast after 6 h, for one hour later');
});

test('Error range: opens after recent misses, stays as learnt on calm links', () => {
  const calm = [replayRx(series(300, (i) => -40 + (i % 2) * 0.1), 60)];
  assert.deepEqual(widenReplays(calm), calm, 'nothing to add');

  // Calm for 16 h, then swings of 25 dB
  const storm = (i: number) => (i < 200 ? -40 : -40 - 25 * Math.abs(Math.sin(i / 5)));
  const learnt = [replayRx(series(300, storm), 60)];
  const wide = widenReplays(learnt);
  const inside = (r: typeof wide) => r[0].filter((p) => p.made > T0 + 224 * 300_000).map((p) => p.measured >= p.low && p.measured <= p.high);
  const share = (r: typeof wide) => inside(r).filter(Boolean).length / inside(r).length;
  assert.ok(share(wide) > share(learnt) + 0.2, `${share(learnt)} -> ${share(wide)}`);
  wide[0].forEach((p, i) => assert.equal(p.predicted, learnt[0][i].predicted, 'the forecast itself does not move'));

  // Only what was measured when the forecast was made may count
  const now = T0 + 220 * 300_000;
  const misses = recentMisses(learnt);
  assert.equal(rxWidening(misses, now), rxWidening(misses.filter((m) => m.t <= now), now));
  assert.equal(rxWidening(misses.slice(0, 5), now), null, 'too few to tell');
});

test('Forecast report on the real links: predicted values next to measured ones', () => {
  const { entries } = parseEquipmentLogContent(fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8'), 'openrainer.csv');
  const r = buildRxForecast('openrainer', entries, 60, 'FH-LEPIDA-275');
  assert.equal(r.links.length, 12);
  assert.deepEqual(r.without_forecast, []);
  const s = r.scores[r.horizons_min.indexOf(60)];
  // Same figures as an independent numpy replay of the source file
  assert.deepEqual([s.loaded?.n, s.loaded?.rmse_model_db, s.loaded?.rmse_persistence_db], [2412, 8.55, 9.62]);
  assert.ok(s.loaded!.coverage_pct >= 74, `range holds ${s.loaded!.coverage_pct} % in the storm`);
  const day = buildRxForecast('openrainer', entries, 1440);
  assert.ok(day.widening_db > 5, 'a horizon too long to verify keeps the widening of the shorter ones');
  assert.ok(r.links.every((l) => l.steps.every((x) => x !== null && x.low_dbm <= x.rx_dbm + 0.5 && x.high_dbm >= x.rx_dbm - 0.5)));

  assert.equal(r.detail?.node_id, 'FH-LEPIDA-275');
  const measured = new Map(r.detail!.measured.map((m) => [m.t, m.rx_dbm]));
  assert.ok(r.detail!.replay.length > 150);
  for (const p of r.detail!.replay) assert.equal(measured.get(p.t), p.measured_dbm);
  assert.ok(r.detail!.replay.some((p) => Math.abs(p.predicted_dbm - p.measured_dbm) > 1), 'predictions are not copies');
  assert.ok(r.detail!.forecast.every((f) => f.t > r.links[0].measured_at));
});

test('Forecast report: equipment without a forecast is listed with the reason', () => {
  const rows = series(80, () => -70).map((s) => `${new Date(s.t).toISOString()},GNB-01,nr_3500mhz,40,${s.rx}`);
  const short = series(10, () => -40).map((s) => `${new Date(s.t).toISOString()},FH-Y-01,microwave_18ghz,20,${s.rx}`);
  const { entries } = parseEquipmentLogContent(['timestamp,node_id,tech_type,tx_power_dbm,rx_power_dbm', ...rows, ...short].join('\n'), 'x.csv');
  const r = buildRxForecast('x', entries);
  assert.deepEqual([r.links.length, r.detail], [0, null]);
  assert.deepEqual(r.without_forecast.flatMap((w) => w.nodes).sort(), ['FH-Y-01', 'GNB-01']);
  assert.deepEqual([-95, -65, -52, -45].map((v) => rxLevelState(v, -40, -90, { risk_db: -10, critique_db: -20 })), ['critique', 'majeure', 'mineure', 'normal']);
});

test('Free horizon: any minute up to 24 h gives its own value', () => {
  const f = [-12, -2, -6, -9, 4];
  const at = (m: number) => predictRxChange(f, m)!;
  near(at(62), at(60) + 0.4 * (at(65) - at(60)));
  near(at(2), 0.4 * at(5));
  assert.equal(new Set([1, 7, 45, 60, 100, 360, 1000, 1440].map((m) => at(m).toFixed(4))).size, 8);

  const { entries } = parseEquipmentLogContent(fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8'), 'openrainer.csv');
  const link = (m: number) => runLogTrainingAgent({ entries, detectedFormat: 'csv', horizonMinutes: m }).nodes.find((n) => n.node_id === 'FH-LEPIDA-275')!;
  const values = [7, 60, 100, 360, 1440].map((m) => {
    const n = link(m);
    assert.equal(n.forecast_minutes.at(-1), m, 'ends exactly at the chosen horizon');
    assert.equal(n.rx_forecast_basis, 'modele', `${m} min`);
    const r = buildRxForecast('x', entries, m, 'FH-LEPIDA-275');
    assert.equal(r.horizons_min.at(-1), m);
    const shown = r.links.find((l) => l.node_id === 'FH-LEPIDA-275')!.steps.at(-1)!;
    assert.equal(shown.rx_dbm, n.predicted_rx_dbm.at(-1), 'same value on every screen');
    assert.equal(r.detail!.forecast.at(-1)!.rx_dbm, shown.rx_dbm);
    return shown.rx_dbm;
  });
  assert.equal(new Set(values).size, values.length, values.join(' '));
});

test('Verdicts use the usual level of each link, never the preset power or sensitivity', () => {
  const run = (n: number, value: (i: number) => [number, number]) => {
    const rows = Array.from({ length: n }, (_, i) => `${new Date(T0 + i * 300_000).toISOString()},FH-Z-01,microwave_18ghz,${value(i).join(',')}`);
    const { entries } = parseEquipmentLogContent(['timestamp,node_id,tech_type,tx_power_dbm,rx_power_dbm', ...rows].join('\n'), 'z.csv');
    const a1 = runLogTrainingAgent({ entries, detectedFormat: 'csv' });
    const a3 = runAnomalyDetectionAgent(a1, runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, a1));
    return { entries, a1, a: a3.assessments[0] };
  };
  // 12 dBm and -70 dBm are far from the preset (24 dBm, -64 dBm), but constant: a healthy link
  assert.equal(run(100, () => [12, -70]).a.status, 'normal');
  // Power lowered at an unchanged level is an adjustment; with a falling level it is a fault
  assert.equal(run(100, (i) => (i < 90 ? [20, -45] : [15, -45])).a.status, 'normal');
  assert.equal(run(100, (i) => (i < 90 ? [20, -45] : [15, -50])).a.status, 'critique');
  assert.equal(run(100, (i) => [20, i < 98 ? -45 : -57]).a.status, 'risk');
  // Too short to know the usual level: only the outage level counts
  const short = run(10, () => [12, -70]).a;
  assert.deepEqual([short.status, short.uncertainty_status], ['normal', 'insuffisant']);
  assert.equal(run(10, () => [12, -95]).a.status, 'critique');

  const { entries, a1 } = run(400, () => [12, -70]);
  const m = buildMeasurements('fh-z-01', entries, a1, DEFAULT_ANOMALY_THRESHOLDS);
  assert.deepEqual(m.series.map((s) => s.metric), ['rx_power_dbm', 'tx_power_dbm'], 'only what is measured');
  assert.equal(m.series[0].points.length, 289, 'last 24 h');
  assert.deepEqual(m.series[0].limits.map((l) => l.value), [-80, -90, -90]);
  assert.deepEqual(buildMeasurements('unknown', entries, a1, DEFAULT_ANOMALY_THRESHOLDS).series, []);
});

const network = JSON.parse(fs.readFileSync('data/openrainer_lepida_network.json', 'utf8')) as NetworkLevels;
const realEntries = () => parseEquipmentLogContent(fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8'), 'openrainer.csv').entries;

test('Signal-drop risk: real neighbours beat every reference on the held-out days', () => {
  for (const h of FADE_GNN.horizons) {
    for (const ref of [h.alone, h.network, h.random]) assert.ok(h.gnn.test.ap > ref.test.ap, `${h.minutes} min`);
  }
});

test('Signal-drop risk: falling neighbours raise it, and it stays between the learnt horizons', () => {
  const calm = [0, 0, 0, 0, 0.2];
  const quiet = fadeRisk([...calm, 0, 0, 0.2, 0, 0, 0.2], 60).risk;
  const storm = fadeRisk([...calm, 0.6, -6, 2, 0.4, -4, 1.5], 60).risk;
  assert.ok(quiet < 0.02 && storm > quiet * 5, `${quiet} then ${storm}`);
  const [a, m, b] = [30, 45, 60].map((min) => fadeRisk([...calm, 0.6, -6, 2, 0.4, -4, 1.5], min).risk);
  near(m, (a + b) / 2);
  // The message is a mean weighted by closeness
  gather([{ w: 3, m: messageOf([-8, 0, 0, 0, 1]) }, { w: 1, m: messageOf([2, 0, 0, 0, 5]) }]).forEach((v, i) => near(v, [0.75, -6, 2][i]));
});

test('Signal-drop risk on the real network: neighbours added, no look ahead, checked against measurements', () => {
  const entries = realEntries();
  const at = Date.parse('2022-08-19T04:33:00Z');
  const r = buildFadeRisk('x', entries, 60, network, at);
  assert.equal(r.at, '2022-08-19T04:33:00.000Z');
  assert.equal(r.network_added, 129);
  assert.ok(r.links.filter((l) => l.loaded).length > 0);
  assert.ok(r.links.every((l) => (l.risk_pct === null) === (l.state === 'en_baisse' || l.state === 'coupee')));
  assert.ok(r.links.every((l) => l.neighbours.every((n) => n.km <= 40 && n.node_id !== l.node_id)));
  const c = r.checked!;
  assert.ok(c.right / c.alerts > 1.5 * (c.drops / c.cases), 'alerts are right more often than chance');

  // Same risks when everything after that time is unknown
  const cut = buildFadeRisk('x', entries.filter((e) => Date.parse(e.timestamp) <= at), 60, network, at);
  assert.deepEqual(cut.links.map((l) => [l.node_id, l.risk_pct]), r.links.map((l) => [l.node_id, l.risk_pct]));

  // Horizons outside the learnt ones are brought back, and said so
  assert.deepEqual([buildFadeRisk('x', entries, 1440, network).horizon_min, buildFadeRisk('x', entries, 5, network).horizon_min], [360, 15]);
});

test('Signal-drop risk: a link cut for hours is « coupee », never calm', () => {
  const r = buildFadeRisk('x', realEntries(), 60, network);
  const link = r.links.find((l) => l.node_id === 'FH-LEPIDA-70')!;
  // Its 6 h median is the bottom too: nothing under the nominal level, yet no signal
  assert.deepEqual([link.rx_dbm, link.below_db, link.state, link.risk_pct, link.measured_after], [-100, 0, 'coupee', null, null]);
  assert.ok(r.links.every((l) => (l.state === 'coupee') === (l.rx_dbm <= -90)));
  assert.ok(r.links.flatMap((l) => l.neighbours).some((n) => n.node_id === 'FH-LEPIDA-70' && n.cut));
  const now = r.past[r.past.length - 1];
  assert.equal(r.links.filter((l) => l.state === 'alerte').length, now.alerts - now.alerts_on_cut);
});

test('Signal-drop risk: another operator gets no OpenRainER neighbour, and links without position are left out', () => {
  const other = realEntries().map((e) => ({ ...e, node_id: e.node_id.replace('LEPIDA', 'AUTRE') }));
  assert.equal(buildFadeRisk('x', other, 60, network).network_added, 0);
  const lost = other.map((e) => ({ ...e, site_lat: undefined, site_lon: undefined }));
  const r = buildFadeRisk('x', lost, 60, network);
  assert.equal(r.links.length, 0);
  assert.equal(r.without_position, 12);
  assert.equal(r.at, null);
});

/** 48 h every 15 min; levels wander around their usual value. The last site loses 1.5 dB per hour at the end. */
function accessNetwork(): string {
  const rng = new SeededRandom(7);
  const rows: string[] = [];
  const sites = [
    ['BTS-A', 'GSM', 0.9, 0.2], ['BTS-B', 'GSM', 0.9, 0.2], ['BTS-C', 'GSM', 0.9, 0.2],
    ['TETRA-A', 'TETRA', 0.39, 0.0288], ['TETRA-B', 'TETRA', 0.39, 0.0288], ['TETRA-C', 'TETRA', 0.39, 0.0288],
  ] as const;
  for (const [id, tech, ghz, cap] of sites) {
    let slow = 0;
    for (let i = 0; i < 192; i++) {
      slow = 0.94 * slow + rng.normal(0, 0.4);
      const fall = id === 'TETRA-C' ? Math.max(0, i - 144) * 0.375 : 0;
      rows.push(`${new Date(T0 + i * 900_000).toISOString()},${id},${tech},44,${(-78 + slow + rng.normal(0, 0.7) - fall).toFixed(1)},${(cap * 0.4).toFixed(5)},${cap},${ghz}`);
    }
  }
  return ['timestamp,node_id,tech_type,tx_power_dbm,rx_power_dbm,throughput_mbps,capacity_mbps,frequency_ghz', ...rows].join('\n');
}

test('TETRA is recognised as a radio system, and kbit/s are kept', () => {
  const { entries } = parseEquipmentLogContent(accessNetwork(), 'x.csv');
  const e = entries.find((x) => x.node_id === 'TETRA-A')!;
  assert.deepEqual([e.tech_type, e.capacity_mbps, e.throughput_mbps], ['tetra_400', 0.0288, 0.01152]);
  assert.equal(inferTechFromNodeId('TBS-HMD-01'), 'tetra_400');
  assert.equal(inferTechFromNodeId('BTS-HMD-01'), 'gsm_900');
  const link = runTheoreticalSimAgent(TECH_PRESETS.tetra_400).active_simulation;
  assert.ok(link.fade_margin_db > 0 && link.effective_capacity_mbps > 0.02 && link.effective_capacity_mbps < 0.036);
});

test('GSM and TETRA levels are predicted by a model learnt on the loaded data', () => {
  const { entries } = parseEquipmentLogContent(accessNetwork(), 'x.csv');
  const r = buildRxForecast('x', entries, 60);
  assert.deepEqual(r.systems.map((s) => [s.tech, s.learnt_on, s.equipment]).sort(), [['gsm_900', 'charge', 3], ['tetra_400', 'charge', 3]]);
  for (const s of r.systems) assert.ok(s.loaded!.rmse_model_db < s.loaded!.rmse_persistence_db, s.tech);
  assert.equal(r.links.length, 6, JSON.stringify(r.without_forecast));
  for (const l of r.links) assert.ok(l.rmse_model_db! < l.rmse_persistence_db!, l.node_id);

  // A steady fall goes on; it does not take the model away from the healthy sites
  const falling = r.links.find((l) => l.node_id === 'TETRA-C')!;
  assert.equal(falling.method, 'tendance');
  near(falling.steps.at(-1)!.rx_dbm - falling.measured_dbm, -1.5, 0.4);
  assert.equal(r.links.find((l) => l.node_id === 'TETRA-A')!.method, 'modele');

  // Same value on every screen
  const a1 = runLogTrainingAgent({ entries, detectedFormat: 'csv', horizonMinutes: 60 });
  for (const l of r.links) {
    const n = a1.nodes.find((x) => x.node_id === l.node_id)!;
    near(n.predicted_rx_dbm.at(-1)!, l.steps.at(-1)!.rx_dbm, 0.011);
    assert.equal(n.rx_forecast_basis, l.method);
  }

  // Checked forecasts are made after everything the checked model learnt from
  const detail = buildRxForecast('x', entries, 60, 'BTS-A').detail!;
  assert.equal(detail.node_id, 'BTS-A');
  assert.ok(detail.replay.length >= 12 && detail.forecast.length > 0);
  assert.ok(Date.parse(detail.replay[0].t) - 3_600_000 >= T0 + 0.7 * 40 * 3_600_000);

  // Too short to learn and check: no value, and the reason
  const short = buildRxForecast('x', entries.filter((e) => Date.parse(e.timestamp) < T0 + 8 * 3_600_000), 60);
  assert.equal(short.links.length, 0);
  assert.ok(short.without_forecast.every((w) => /trop courtes/.test(w.reason)));
});
