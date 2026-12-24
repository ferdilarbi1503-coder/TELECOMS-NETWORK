import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectLogOrigin,
  parseEquipmentLogContent,
  parseValueWithUnit,
  runLogTrainingAgent,
} from '../server/agents/logTrainingAgent.js';
import {
  TECH_PRESETS,
  computeTheoreticalLink,
  multipathOccurrence,
  rainCoefficients,
  runTheoreticalSimAgent,
} from '../server/agents/theoreticalSimAgent.js';
import {
  DEFAULT_ANOMALY_THRESHOLDS,
  runAnomalyDetectionAgent,
} from '../server/agents/anomalyDetectionAgent.js';
import { buildRxForecast } from '../server/agents/rxForecastReport.js';
import { DEFAULT_SAMPLE_PROFILES, generateSampleEquipmentLogs } from '../server/agents/sampleLogs.js';
import {
  buildStreamEntriesFromLogs,
  classifyConnector,
  fetchRemoteEquipmentLogs,
  filterAndBuildFeedResponse,
  parseEquipmentLogsQuery,
  validateEquipmentLogsUrl,
} from '../server/agents/equipmentLogsService.js';
test('Agent 1 checks thresholds on measured values only and flags the real OpenRainER outage', async () => {
  const fs = await import('node:fs');
  const csv = fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8');
  const parsed = parseEquipmentLogContent(csv, 'openrainer_lepida_fh_real.csv');
  const a1 = runLogTrainingAgent({ entries: parsed.entries, detectedFormat: 'csv' });

  const link70 = a1.nodes.find((n) => n.node_id === 'FH-LEPIDA-70')!; // Rx -100 dBm
  const healthy = a1.nodes.find((n) => n.node_id === 'FH-LEPIDA-366')!; // Rx -32 dBm
  assert.ok(link70.thresholds_checked && healthy.thresholds_checked);
  assert.ok(link70.threshold_breaches.some((b) => b.startsWith('Rx')));
  assert.deepEqual(healthy.threshold_breaches, []);
  // Throughput is never measured: no load threshold may be reported
  assert.ok(a1.nodes.every((n) => n.threshold_breaches.every((b) => !b.startsWith('Charge'))));
  assert.ok(a1.training.threshold_note.includes('pas une prédiction'));
});

test('parseValueWithUnit converts Gbps, W, s, m, and GHz accurately', () => {
  const gbps = parseValueWithUnit('1.2 Gbps', 'rate_mbps');
  assert.ok(gbps);
  assert.equal(gbps.value, 1200);
  assert.ok(gbps.converted);

  const watts = parseValueWithUnit('10W', 'power_dbm');
  assert.ok(watts);
  assert.ok(Math.abs(watts.value - 40) < 0.05);

  const seconds = parseValueWithUnit('0.05 s', 'time_ms');
  assert.ok(seconds);
  assert.equal(seconds.value, 50);

  const meters = parseValueWithUnit('500 m', 'dist_km');
  assert.ok(meters);
  assert.equal(meters.value, 0.5);

  const mhz = parseValueWithUnit('25000 kHz', 'bw_mhz');
  assert.ok(mhz);
  assert.equal(mhz.value, 25);
});

test('parseEquipmentLogContent tracks missing fields, range violations, and avoids ISO date node_id bug', () => {
  const syslog = [
    '2026-12-18T10:00:00Z FH-TEST-01 throughput=1.5Gbps rx_power_dbm=-48dBm latency_ms=0.05s',
    '2026-12-18T10:05:00Z FH-TEST-01 throughput=300Mbps rx_power_dbm=-200dBm snr_db=22dB',
  ].join('\n');

  const parsed = parseEquipmentLogContent(syslog, 'test.log');
  assert.equal(parsed.format, 'syslog');
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.entries[0].node_id, 'FH-TEST-01');
  assert.equal(parsed.entries[0].throughput_mbps, 1500);
  assert.equal(parsed.entries[0].latency_ms, 50);
  assert.ok(parsed.entries[0].missing_fields?.includes('tx_power_dbm'));
  assert.ok(parsed.entries[0].missing_fields?.includes('ber'));
  assert.ok(parsed.entries[1].outlier_flags?.some((f) => f.includes('rx_power_dbm')));
});

test('Agent 1 refuses to claim trained/validated on sparse logs and never fakes R²=0.9', () => {
  const csv = [
    'timestamp,node_id,throughput_mbps,rx_power_dbm,tx_power_dbm,snr_db,ber,latency_ms',
    '2026-12-18T10:00:00Z,FH-SPARSE-01,200,-42,24,24,1e-7,4.2',
    '2026-12-18T10:05:00Z,FH-SPARSE-01,210,-42.5,24,23.5,1e-7,4.4',
  ].join('\n');

  const parsed = parseEquipmentLogContent(csv, 'sparse.csv');
  const agent1 = runLogTrainingAgent({
    entries: parsed.entries,
    detectedFormat: parsed.format,
    sourceName: 'sparse.csv',
  });

  assert.equal(agent1.training.trained, false);
  assert.equal(agent1.training.validation_status, 'insufficient_data');
  assert.equal(agent1.training.r2_score, null);
  assert.equal(agent1.training.rmse_mbps, null);
  assert.equal(agent1.training.confidence_level, 'insuffisant');
  assert.equal(agent1.origin, 'measured_log');
});

test('Agent 2 theoretical link formulas are dimensionally consistent and flag saturation/inferred params', () => {
  const mw = computeTheoreticalLink('MW-REF', TECH_PRESETS.microwave_18ghz);
  // FSPL at 10 km, 18 GHz = 92.45 + 20*log10(10) + 20*log10(18) = 137.56 dB
  assert.ok(Math.abs(mw.fspl_db - 137.56) < 0.15);
  assert.equal(mw.origin, 'theoretical_simulation');
  assert.equal(mw.saturation_warning, false);
  assert.ok(mw.assumptions.length >= 4);
  assert.ok(mw.dimensional_checks.length >= 4);

  const sat = computeTheoreticalLink('SAT-REF', {
    ...TECH_PRESETS.microwave_18ghz,
    utilization_rho: 0.995,
  });
  assert.equal(sat.saturation_warning, true);
  assert.ok(sat.dimensional_checks.some((c) => c.status === 'warning'));

  // Radio access: 3GPP TR 38.901 UMa NLOS, 1.5 km at 1.8 GHz
  // PL = 13.54 + 39.08*log10(1500) + 20*log10(1.8) = 142.77 dB
  const lte = computeTheoreticalLink('ENB-REF', { ...TECH_PRESETS.lte_1800, distance_km: 1.5 });
  assert.ok(Math.abs(lte.fspl_db - 142.77) < 0.1, `PL ${lte.fspl_db}`);
  assert.ok(lte.formulas.some((f) => f.id === 'path_loss'));
  assert.ok(lte.assumptions.some((a) => a.includes('38.901')));

  // Beyond the UMa validity range the result is flagged as extrapolated
  const far = computeTheoreticalLink('ENB-FAR', { ...TECH_PRESETS.lte_1800, distance_km: 8 });
  assert.ok(far.dimensional_checks.some((c) => c.status === 'warning' && c.detail.includes('5 km')));

  // Every radio preset is a working link: its modulation is supported by its SNR
  for (const [id, preset] of Object.entries(TECH_PRESETS)) {
    const r = computeTheoreticalLink(id, preset);
    assert.ok(Number.isFinite(r.theoretical_rx_dbm) && r.fade_margin_db > 0, `${id} margin ${r.fade_margin_db}`);
    assert.ok(r.theoretical_ber < 1e-6, `${id} BER ${r.theoretical_ber}`);
  }
  // GSM keeps its 200 kHz carrier
  const gsm = computeTheoreticalLink('BTS-REF', TECH_PRESETS.gsm_900);
  const umts = computeTheoreticalLink('NODEB-REF', TECH_PRESETS.umts_2100);
  assert.ok(gsm.effective_capacity_mbps < umts.effective_capacity_mbps);
});

test('Microwave rain and multipath models match their published values', () => {
  // ITU-R P.838-3, table 5 (horizontal polarization)
  for (const [f, k, alpha] of [[6, 0.0007056, 1.59], [18, 0.07078, 1.0818], [38, 0.4001, 0.8816], [60, 0.8606, 0.7656], [80, 1.1704, 0.7115]]) {
    const r = rainCoefficients(f);
    assert.ok(Math.abs(r.k / k - 1) < 0.002, `k(${f}) = ${r.k}`);
    assert.ok(Math.abs(r.alpha - alpha) < 0.001, `alpha(${f}) = ${r.alpha}`);
  }
  // Vigants (1975): 26 miles, c = 1, 40 dB fade: 47 s at 4 GHz and 71 s at 6 GHz in a 31-day month
  const seconds = (f: number) => multipathOccurrence(f, 26 * 1.609344) * 1e-4 * 2.68e6;
  assert.equal(Math.round(seconds(4)), 47);
  assert.equal(Math.round(seconds(6)), 71);

  // Outage grows with the cube of the distance; rain does not reduce the clear-air margin used
  const p = { ...TECH_PRESETS.microwave_18ghz, tx_power_dbm: 34 };
  const dry = computeTheoreticalLink('A', { ...p, rain_rate_mmh: 0 });
  const wet = computeTheoreticalLink('A', { ...p, rain_rate_mmh: 30 });
  assert.equal(dry.estimated_availability_pct, wet.estimated_availability_pct);
  assert.ok(wet.theoretical_rx_dbm < dry.theoretical_rx_dbm);
  // A link without margin is down
  assert.equal(computeTheoreticalLink('B', { ...p, tx_power_dbm: -40 }).estimated_availability_pct, 0);
});

test('Agent 3 supports configurable thresholds, aligned delta references, standalone BER action, and uncertainty', () => {
  const sample = generateSampleEquipmentLogs(42, 48);
  const a1 = runLogTrainingAgent({ entries: sample, detectedFormat: 'sample' });
  const a2 = runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, a1);
  const a3Default = runAnomalyDetectionAgent(a1, a2, DEFAULT_ANOMALY_THRESHOLDS);

  assert.ok(a3Default.counts.normal > 0);
  assert.ok(a3Default.counts.risk > 0);
  assert.ok(a3Default.counts.critique > 0);

  // Latency display string must match active thresholds (no stale 20/35 ms strings)
  const firstLat = a3Default.assessments[0].deltas.find((d) => d.metric === 'latency_ms');
  assert.ok(firstLat);
  assert.ok(firstLat.threshold_risk.includes(String(DEFAULT_ANOMALY_THRESHOLDS.latency_risk_ms)));
  assert.ok(firstLat.threshold_critique.includes(String(DEFAULT_ANOMALY_THRESHOLDS.latency_critique_ms)));

  // Throughput delta & delta_pct must reference the same theoretical value
  const firstThr = a3Default.assessments[0].deltas.find((d) => d.metric === 'throughput_mbps');
  assert.ok(firstThr && firstThr.delta_pct !== null);
  const expectedPct = ((firstThr.measured! - firstThr.reference!) / Math.max(firstThr.reference!, 1)) * 100;
  assert.ok(Math.abs(firstThr.delta_pct - expectedPct) < 0.25);

  // Custom stricter latency threshold changes classification
  const a3Strict = runAnomalyDetectionAgent(a1, a2, {
    ...DEFAULT_ANOMALY_THRESHOLDS,
    latency_risk_ms: 2,
    latency_critique_ms: 4,
  });
  assert.equal(a3Strict.thresholds_used.latency_risk_ms, 2);
  assert.equal(a3Strict.thresholds_used.latency_critique_ms, 4);

  // Sparse log triggers uncertainty status & standalone BER action when Tx/Rx/SNR are nominal
  const refMw = computeTheoreticalLink('FH-ONLY-BER', TECH_PRESETS.microwave_18ghz);
  const sparseCsv = [
    'timestamp,node_id,throughput_mbps,tx_power_dbm,rx_power_dbm,snr_db,ber,latency_ms',
    `2026-12-18T10:00:00Z,FH-ONLY-BER,200,${refMw.expected_tx_dbm},${refMw.theoretical_rx_dbm},${refMw.theoretical_snr_db},5e-4,3.0`,
  ].join('\n');
  const spParsed = parseEquipmentLogContent(sparseCsv, 'ber.csv');
  const spA1 = runLogTrainingAgent({ entries: spParsed.entries, detectedFormat: 'csv' });
  const spA2 = runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, spA1);
  const spA3 = runAnomalyDetectionAgent(spA1, spA2, DEFAULT_ANOMALY_THRESHOLDS);
  assert.equal(spA3.counts.uncertain, 1);
  assert.equal(spA3.assessments[0].uncertainty_status, 'insuffisant');
  assert.ok(
    spA3.assessments[0].preventive_actions.some((act) => act.action.includes('FEC/CRC'))
  );
});

test('Real European OpenRainER-CML FH CSV parses cleanly and flags absent KPIs honestly', async () => {
  const fs = await import('node:fs');
  const csv = fs.readFileSync('data/openrainer_lepida_fh_real.csv', 'utf8');
  const parsed = parseEquipmentLogContent(csv, 'openrainer_lepida_fh_real.csv');
  assert.equal(parsed.format, 'csv');
  assert.equal(parsed.entries.length, 3408);
  assert.equal(parsed.skippedRows, 0);

  const a1 = runLogTrainingAgent({
    entries: parsed.entries,
    detectedFormat: parsed.format,
    sourceName: 'openrainer_lepida_fh_real.csv',
  });
  assert.equal(a1.origin, 'measured_log');
  assert.equal(a1.node_count, 12);
  assert.ok(a1.nodes.every((n) => n.missing_critical_fields.includes('snr_db')));
  assert.ok(a1.nodes.every((n) => n.missing_critical_fields.includes('ber')));
  assert.ok(a1.nodes.every((n) => n.missing_critical_fields.includes('throughput_mbps')));
  assert.ok(a1.nodes.every((n) => !n.missing_critical_fields.includes('rx_power_dbm')));
  assert.ok(a1.nodes.every((n) => !n.missing_critical_fields.includes('tx_power_dbm')));

  // Throughput/SNR are imputed defaults here: no training, no fake metrics on them
  assert.equal(a1.training.trained, false);
  assert.equal(a1.training.validation_status, 'insufficient_data');
  assert.equal(a1.training.train_samples, 0);
  assert.equal(a1.training.rmse_mbps, null);
  assert.equal(a1.training.mape_pct, null);
  assert.equal(a1.training.snr_rmse_db, null);
  assert.notEqual(a1.training.rx_rmse_db, null); // Rx is really measured
  assert.ok(a1.training.limitations.some((l) => l.includes('débit (throughput_mbps) est absent')));

  const a2 =runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, a1);
  const a3 = runAnomalyDetectionAgent(a1, a2, DEFAULT_ANOMALY_THRESHOLDS);
  assert.equal(a3.counts.uncertain, 0, '24 h of levels give every link its usual level');
  // Compared with their own usual level, not with a 24 dBm preset: only real drops are flagged
  const flagged = (s: string) => a3.assessments.filter((a) => a.status === s).map((a) => a.node_id).sort();
  assert.deepEqual(flagged('critique'), ['FH-LEPIDA-275', 'FH-LEPIDA-70']);
  assert.deepEqual(flagged('risk'), ['FH-LEPIDA-433']);
  // The forecast page gives every link the same state
  const forecast = buildRxForecast('x', parsed.entries, 60);
  assert.equal(forecast.links.length, 12);
  for (const l of forecast.links) {
    const now = l.state_now === 'normal' ? 'normal' : l.state_now === 'mineure' ? 'risk' : 'critique';
    assert.equal(a3.assessments.find((a) => a.node_id === l.node_id)!.status, now, l.node_id);
  }
  // Real outage link FH-LEPIDA-70 (-100 dBm Rx) must be flagged critique
  const link70 = a3.assessments.find((a) => a.node_id === 'FH-LEPIDA-70');
  assert.ok(link70);
  assert.equal(link70.status, 'critique');
});

test('Strict CSV validation rejects invalid files and detectLogOrigin identifies source automatically', () => {
  const noHeader = parseEquipmentLogContent('not a csv line\nanother line', 'bad.csv', {
    requireCsv: true,
  });
  assert.equal(noHeader.entries.length, 0);
  assert.ok(noHeader.warnings[0]?.includes('en-tête non reconnu'));

  const noNodeCol = parseEquipmentLogContent(
    'timestamp,throughput_mbps,rx_power_dbm\n2026-12-19T08:00:00Z,200,-45',
    'nonode.csv',
    { requireCsv: true }
  );
  assert.equal(noNodeCol.entries.length, 0);
  assert.ok(noNodeCol.warnings[0]?.includes('identifiant équipement'));

  const noMetricCol = parseEquipmentLogContent(
    'timestamp,node_id,city\n2026-12-19T08:00:00Z,FH-01,Paris',
    'nometric.csv',
    { requireCsv: true }
  );
  assert.equal(noMetricCol.entries.length, 0);
  assert.ok(noMetricCol.warnings[0]?.includes('mesure télécoms'));

  const headerOnly = parseEquipmentLogContent(
    'timestamp,node_id,rx_power_dbm,tx_power_dbm',
    'emptyrows.csv',
    { requireCsv: true }
  );
  assert.equal(headerOnly.entries.length, 0);
  assert.ok(headerOnly.warnings[0]?.includes('aucune ligne de données'));

  const jsonRejectedInCsv = parseEquipmentLogContent(
    '[{"node_id":"FH-01","rx_power_dbm":-45}]',
    'fake.csv',
    { requireCsv: true }
  );
  assert.equal(jsonRejectedInCsv.entries.length, 0);

  // Automatic origin detection
  const alarmSyslog =
    '2026-12-19T08:00:00Z CRITICAL ALARM FH-CORE-01 rx_power_dbm=-75dBm snr_db=9dB';
  const parsedAlarm = parseEquipmentLogContent(alarmSyslog, 'alarms.log');
  assert.equal(parsedAlarm.entries.length, 1);
  const originAlarm = detectLogOrigin(alarmSyslog, 'alarms.log', parsedAlarm.format, parsedAlarm.entries);
  assert.ok(originAlarm.originLabel.includes('Alarmes'));

  const commentCsv =
    '# Source: NMS Regional FH Nord\ntimestamp,node_id,rx_power_dbm,tx_power_dbm\n2026-12-19T08:00:00Z,FH-02,-46,20';
  const parsedComment = parseEquipmentLogContent(commentCsv, 'nord.csv', { requireCsv: true });
  assert.equal(parsedComment.entries.length, 1);
  const originComment = detectLogOrigin(commentCsv, 'nord.csv', parsedComment.format, parsedComment.entries);
  assert.ok(originComment.originLabel.includes('NMS Regional FH Nord'));
});

test('equipmentLogsService validates URLs safely and never leaks credentials or query tokens', () => {
  const ok = validateEquipmentLogsUrl('https://user:secret@nms.example.com:8443/logs?token=abc');
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.displayHost, 'https://nms.example.com:8443/logs');
    assert.ok(!ok.displayHost.includes('secret'));
    assert.ok(!ok.displayHost.includes('token'));
  }

  const badScheme = validateEquipmentLogsUrl('file:///etc/passwd');
  assert.equal(badScheme.ok, false);

  const meta = validateEquipmentLogsUrl('http://169.254.169.254/latest/meta-data');
  assert.equal(meta.ok, false);
});

test('equipmentLogsService reuses existing logs honestly, classifies connectors, and filters properly', () => {
  const csv = [
    'timestamp,node_id,tx_power_dbm,rx_power_dbm',
    '2026-12-19T08:00:00Z,FH-A,18,-45',
    '2026-12-19T08:30:00Z,FH-A,18,-79',
    '2026-12-19T08:35:00Z,FH-B,20,-47',
  ].join('\n');
  const parsed = parseEquipmentLogContent(csv, 'archive.csv', { requireCsv: true });
  const stream = buildStreamEntriesFromLogs(parsed.entries, {
    sourceName: 'archive.csv',
    originLabel: 'Archive locale FH',
    detectedFormat: parsed.format,
    rawContentHint: csv,
  });

  // Missing SNR/throughput/BER must NOT be exposed as measured metrics
  assert.equal(stream[0].metrics?.snr_db, undefined);
  assert.equal(stream[0].metrics?.throughput_mbps, undefined);
  assert.equal(stream[0].metrics?.ber, undefined);
  assert.equal(stream[0].connector, 'local_archive');

  // Severity reflects real Rx degradation (-79 dBm -> critical)
  const critRow = stream.find((e) => e.node_id === 'FH-A' && e.metrics?.rx_power_dbm === -79);
  assert.ok(critRow);
  assert.equal(critRow.severity, 'critical');

  // Connector classification from real indicators
  assert.equal(classifyConnector('SNMP trap OID 1.3.6.1 ifOperStatus down', 'syslog'), 'snmp');
  assert.equal(classifyConnector('RFC5424 daemon FH-01', 'syslog'), 'syslog');
  assert.equal(classifyConnector('NMS alarm critical FH-01', 'json', true), 'nms');

  // Filtering (window anchored to latest timestamp 08:35Z)
  const q = parseEquipmentLogsQuery({
    node_id: 'FH-A',
    window_minutes: '15',
    severity: 'critical',
  });
  const res = filterAndBuildFeedResponse(
    stream,
    {
      state: 'local_fallback',
      live_api_configured: false,
      api_host: null,
      active_source_name: 'archive.csv',
      active_origin_label: 'Archive locale FH',
      notice: null,
      error: null,
    },
    q
  );
  assert.equal(res.status.filtered_count, 1);
  assert.equal(res.entries[0].node_id, 'FH-A');
  assert.equal(res.status.connector_counts.local_archive, 3);
  assert.equal(res.status.connector_counts.snmp, 0);
});

test('fetchRemoteEquipmentLogs handles success, HTTP errors, and network failures cleanly', async () => {
  const okRes = await fetchRemoteEquipmentLogs('https://logs.example.org/api/events', {
    fetchFn: (async () =>
      new Response(
        '2026-12-19T09:00:00Z SNMP TRAP FH-EDGE-01 rx_power_dbm=-68dBm snr_db=14dB',
        { status: 200 }
      )) as typeof fetch,
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.streamEntries.length, 1);
    assert.equal(okRes.streamEntries[0].connector, 'snmp');
    assert.equal(okRes.streamEntries[0].node_id, 'FH-EDGE-01');
  }

  const httpErr = await fetchRemoteEquipmentLogs('https://logs.example.org/api/events', {
    fetchFn: (async () => new Response('down', { status: 503 })) as typeof fetch,
  });
  assert.equal(httpErr.ok, false);
  if (!httpErr.ok) assert.ok(httpErr.error.includes('503'));

  const netErr = await fetchRemoteEquipmentLogs('https://logs.example.org/api/events', {
    fetchFn: (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch,
  });
  assert.equal(netErr.ok, false);
  if (!netErr.ok) assert.ok(netErr.error.includes('Erreur réseau'));
});

test('CSV parser accepts UTF-8 BOM, semicolon delimiter, quoted fields, and accented French headers', () => {
  const csv = [
    '\uFEFFéquipement;timestamp;débit;rx_power_dbm;tx_power_dbm;notes',
    '"FH-NORD-01";2026-12-20T08:00:00Z;250;-45;20;"site A; nord"',
    '"FH-NORD-01";2026-12-20T08:05:00Z;245;-45.5;20;"site A; nord"',
  ].join('\n');

  const parsed = parseEquipmentLogContent(csv, 'excel_fr.csv', { requireCsv: true });
  assert.equal(parsed.format, 'csv');
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.skippedRows, 0);
  assert.equal(parsed.entries[0].node_id, 'FH-NORD-01');
  assert.equal(parsed.entries[0].throughput_mbps, 250);
  assert.equal(parsed.entries[0].rx_power_dbm, -45);
  assert.equal(parsed.entries[0].tx_power_dbm, 20);
});



test('sample radio network: healthy FH and base stations of every generation are normal, faults are not', () => {
  const a1 = runLogTrainingAgent({ entries: generateSampleEquipmentLogs(42, 48), detectedFormat: 'sample' });
  const a3 = runAnomalyDetectionAgent(a1, runTheoreticalSimAgent(TECH_PRESETS.microwave_18ghz, a1), DEFAULT_ANOMALY_THRESHOLDS);
  for (const p of DEFAULT_SAMPLE_PROFILES) {
    const status = a3.assessments.find((a) => a.node_id === p.node_id)!.status;
    if (p.scenario === 'normal' || p.scenario === 'low_traffic') assert.equal(status, 'normal', `${p.node_id} (${p.tech_type})`);
    else assert.notEqual(status, 'normal', `${p.node_id} (${p.scenario})`);
  }
  const techs = new Set(DEFAULT_SAMPLE_PROFILES.map((p) => p.tech_type));
  assert.equal(techs.size, Object.keys(TECH_PRESETS).length, 'every radio technology is represented');
});
