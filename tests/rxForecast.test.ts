import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { EquipmentLogEntry } from '../shared/types.js';
import { checkRxModel, predictRxChange, rxFeatures, type RxSample } from '../server/agents/rxForecast.js';
import { RX_FORECAST } from '../server/agents/rxForecastWeights.js';
import { parseEquipmentLogContent, runLogTrainingAgent } from '../server/agents/logTrainingAgent.js';
import { runTheoreticalSimAgent, TECH_PRESETS } from '../server/agents/theoreticalSimAgent.js';
import { runAnomalyDetectionAgent } from '../server/agents/anomalyDetectionAgent.js';

const T0 = Date.parse('2026-12-01T00:00:00Z');
const series = (n: number, rx: (i: number) => number, stepMin = 5): RxSample[] =>
  Array.from({ length: n }, (_, i) => ({ t: T0 + i * stepMin * 60_000, rx: rx(i) }));
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);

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
  assert.equal(RX_FORECAST.horizons.length, 36);
  for (const h of RX_FORECAST.horizons) {
    assert.ok(h.rmse_test < h.rmse_persistence, `${h.minutes} min`);
    assert.ok(h.rmse_fade_test < h.rmse_fade_persistence, `${h.minutes} min, fades`);
  }
  // Real fades of 9 to 15 dB vary: over the test days they come back by 9 dB on average in 60 min
  assert.ok(predictRxChange([-12, -2, -6, -9, 4], 60)! > 2, 'a fade is expected to recover in part');
  assert.ok(Math.abs(predictRxChange([0, 0, 0, 0, 0], 60)!) < 0.3, 'a calm link hardly moves');
  assert.equal(predictRxChange([0, 0, 0, 0, 0], 61), null);
});

test('Rx model on the real links: used, and nothing shown for unmeasured metrics', () => {
  const { entries } = parseEquipmentLogContent(fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8'), 'openrainer.csv');
  const a1 = runLogTrainingAgent({ entries, detectedFormat: 'csv' });
  assert.equal(a1.training.rx_forecast?.links, 12);
  assert.equal(a1.training.rx_forecast?.measured_on, 'jours de test');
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
