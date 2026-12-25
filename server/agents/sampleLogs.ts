import type { EquipmentLogEntry, ModulationOrder, TechPresetId } from '../../shared/types.js';
import { SeededRandom, clip } from '../rng.js';
import { TECH_PRESETS, computeTheoreticalLink } from './theoreticalSimAgent.js';

export interface SampleProfile {
  node_id: string;
  tech_type: TechPresetId;
  distance_km: number;
  frequency_ghz: number;
  bandwidth_mhz: number;
  tx_power_dbm: number;
  modulation: ModulationOrder;
  /** Synthetic site position (latitude, longitude). */
  site: [number, number];
  scenario:
    | 'normal'
    | 'rain_fade'
    | 'antenna_misalignment'
    | 'tx_degradation'
    | 'interference'
    | 'congestion'
    | 'low_traffic'
    | 'jamming';
}

export const DEFAULT_SAMPLE_PROFILES: SampleProfile[] = [
  { node_id: 'FH-RABAT-01', site: [34.0209, -6.8416], tech_type: 'microwave_18ghz', distance_km: 8.5, frequency_ghz: 18, bandwidth_mhz: 56, tx_power_dbm: 24, modulation: 256, scenario: 'normal' },
  { node_id: 'FH-CASA-02', site: [33.5731, -7.5898], tech_type: 'microwave_18ghz', distance_km: 12.0, frequency_ghz: 18, bandwidth_mhz: 56, tx_power_dbm: 24, modulation: 256, scenario: 'antenna_misalignment' },
  { node_id: 'FH-TANGER-03', site: [35.7595, -5.8340], tech_type: 'microwave_18ghz', distance_km: 11.0, frequency_ghz: 18, bandwidth_mhz: 56, tx_power_dbm: 24, modulation: 64, scenario: 'rain_fade' },
  { node_id: 'BTS-2G-01', site: [34.0331, -6.7985], tech_type: 'gsm_900', distance_km: 3.0, frequency_ghz: 0.9, bandwidth_mhz: 0.2, tx_power_dbm: 43, modulation: 4, scenario: 'normal' },
  // Access radio: downlink to a reference user, with a modulation the SNR supports
  { node_id: 'NODEB-3G-01', site: [33.9716, -6.8498], tech_type: 'umts_2100', distance_km: 1.0, frequency_ghz: 2.1, bandwidth_mhz: 5, tx_power_dbm: 43, modulation: 4, scenario: 'tx_degradation' },
  { node_id: 'ENB-4G-01', site: [33.5950, -7.6187], tech_type: 'lte_1800', distance_km: 0.8, frequency_ghz: 1.8, bandwidth_mhz: 20, tx_power_dbm: 46, modulation: 16, scenario: 'normal' },
  { node_id: 'GNB-5G-01', site: [33.5892, -7.6036], tech_type: 'nr_5g_3500', distance_km: 0.3, frequency_ghz: 3.5, bandwidth_mhz: 100, tx_power_dbm: 43, modulation: 16, scenario: 'normal' },
  { node_id: 'GNB-5G-02', site: [33.5869, -7.6110], tech_type: 'nr_5g_3500', distance_km: 0.3, frequency_ghz: 3.5, bandwidth_mhz: 100, tx_power_dbm: 43, modulation: 16, scenario: 'interference' },
  // Neighbour of GNB-5G-02 on the same band: the two cells interfere with each other
  { node_id: 'GNB-5G-04', site: [33.5841, -7.6075], tech_type: 'nr_5g_3500', distance_km: 0.3, frequency_ghz: 3.5, bandwidth_mhz: 100, tx_power_dbm: 43, modulation: 16, scenario: 'interference' },
  { node_id: 'GNB-5G-03', site: [33.5228, -7.6440], tech_type: 'nr_5g_3500', distance_km: 0.25, frequency_ghz: 3.5, bandwidth_mhz: 100, tx_power_dbm: 43, modulation: 16, scenario: 'congestion' },
  { node_id: 'MMW-LINK-01', site: [34.0150, -6.8300], tech_type: 'mmwave_60ghz', distance_km: 0.65, frequency_ghz: 60, bandwidth_mhz: 200, tx_power_dbm: 20, modulation: 64, scenario: 'normal' },
  { node_id: 'MMW-LINK-02', site: [35.7700, -5.8000], tech_type: 'mmwave_60ghz', distance_km: 0.85, frequency_ghz: 60, bandwidth_mhz: 200, tx_power_dbm: 20, modulation: 64, scenario: 'rain_fade' },
  // Low traffic: a capacity carrier next to ENB-4G-01, and an isolated rural 5G cell
  { node_id: 'ENB-4G-02', site: [33.5957, -7.6180], tech_type: 'lte_1800', distance_km: 0.8, frequency_ghz: 1.8, bandwidth_mhz: 20, tx_power_dbm: 46, modulation: 16, scenario: 'low_traffic' },
  { node_id: 'GNB-5G-05', site: [33.2600, -7.5800], tech_type: 'nr_5g_3500', distance_km: 0.3, frequency_ghz: 3.5, bandwidth_mhz: 100, tx_power_dbm: 43, modulation: 16, scenario: 'low_traffic' },
  // A jammer switched on near the cell: sudden SNR collapse, received level unchanged
  { node_id: 'ENB-4G-03', site: [34.0105, -6.8352], tech_type: 'lte_1800', distance_km: 0.8, frequency_ghz: 1.8, bandwidth_mhz: 20, tx_power_dbm: 46, modulation: 16, scenario: 'jamming' },
  { node_id: 'TETRA-01', site: [34.0402, -6.8105], tech_type: 'tetra_400', distance_km: 3.0, frequency_ghz: 0.39, bandwidth_mhz: 0.025, tx_power_dbm: 44, modulation: 4, scenario: 'normal' },
];

export function generateSampleEquipmentLogs(seed = 42, stepsPerNode = 48): EquipmentLogEntry[] {
  const rng = new SeededRandom(seed);
  const startMs = Date.now() - stepsPerNode * 5 * 60_000;
  const entries: EquipmentLogEntry[] = [];

  for (const profile of DEFAULT_SAMPLE_PROFILES) {
    const preset = TECH_PRESETS[profile.tech_type];
    const baseline = computeTheoreticalLink(profile.node_id, {
      ...preset,
      distance_km: profile.distance_km,
      frequency_ghz: profile.frequency_ghz,
      bandwidth_mhz: profile.bandwidth_mhz,
      tx_power_dbm: profile.tx_power_dbm,
      modulation: profile.modulation,
      utilization_rho: 0.54,
    });

    const baseRx = baseline.theoretical_rx_dbm;
    const baseSnr = Math.max(19, baseline.theoretical_snr_db);
    const narrowband = profile.tech_type === 'gsm_900' || profile.tech_type === 'tetra_400';
    const capacity = narrowband ? baseline.effective_capacity_mbps : Math.max(200, Math.round(baseline.effective_capacity_mbps));
    const floor = (mbps: number) => Math.min(mbps, capacity * 0.02);
    const digits = narrowband ? 5 : 2;
    const baseLat = Math.max(1.2, baseline.theoretical_latency_ms);

    for (let t = 0; t < stepsPerNode; t++) {
      const progress = t / Math.max(stepsPerNode - 1, 1);
      const ts = new Date(startMs + t * 5 * 60_000).toISOString();

      let txPower = profile.tx_power_dbm + rng.normal(0, 0.2);
      let rxPower = baseRx + rng.normal(0, 0.45);
      let snr = baseSnr + rng.normal(0, 0.5);
      let loadRatio = 0.50 + 0.08 * Math.sin((t / 12) * Math.PI) + rng.normal(0, 0.025);
      let latency = baseLat + rng.normal(0, 0.25);
      let temp = 41 + loadRatio * 12 + rng.normal(0, 0.8);
      let ber = Math.max(1e-11, baseline.theoretical_ber * Math.pow(10, rng.uniform(0, 0.6)));

      if (profile.scenario === 'antenna_misalignment') {
        // Severe pointing drift -> CRITIQUE
        rxPower -= 2.2 + 6.4 * progress;
        snr -= 2.0 + 6.2 * progress;
        ber = 1e-6 * Math.pow(10, 2.5 * progress);
        latency += 5 + 16 * progress;
        loadRatio = Math.min(0.84, loadRatio + 0.12 * progress);
      } else if (profile.scenario === 'rain_fade') {
        // Moderate storm attenuation -> RISK
        rxPower -= 1.8 + 2.5 * progress;
        snr -= 1.6 + 2.4 * progress;
        ber = 2e-6 * Math.pow(10, 0.9 * progress);
        latency += 2.5 * progress;
      } else if (profile.scenario === 'tx_degradation') {
        // Failing power amplifier (PA / RRU or ODU) -> CRITIQUE
        txPower -= 1.2 + 3.4 * progress;
        rxPower -= 1.4 + 3.8 * progress;
        snr -= 1.2 + 3.5 * progress;
        temp += 10 + 18 * progress;
        ber = 5e-6 * Math.pow(10, 1.8 * progress);
      } else if (profile.scenario === 'interference') {
        // Co-channel interference (Rx nominal, SNR down -4.2 dB) -> RISK
        snr -= 1.8 + 2.6 * progress;
        ber = 8e-6 * Math.pow(10, 0.4 * progress);
        latency += 3.2 * progress;
      } else if (profile.scenario === 'jamming') {
        if (t >= 34) {
          snr -= 12;
          ber = 2e-4;
          latency += 4;
        }
      } else if (profile.scenario === 'low_traffic') {
        // Few users: the cell carries a small share of its capacity
        loadRatio = (profile.tech_type === 'lte_1800' ? 0.04 : 0.12) + 0.02 * Math.sin((t / 12) * Math.PI) + rng.normal(0, 0.008);
      } else if (profile.scenario === 'congestion') {
        // RF healthy, load soaring past M/M/1 knee -> CRITIQUE
        loadRatio = 0.72 + 0.24 * progress + rng.normal(0, 0.015);
        latency = baseLat + (loadRatio / Math.max(0.05, 1 - loadRatio)) * 2.8;
        temp += 11 * progress;
      }

      loadRatio = clip(loadRatio, 0.02, 0.98);
      const throughput = clip(capacity * loadRatio, floor(5), capacity * 1.0);
      const txRate = clip(throughput * rng.uniform(0.99, 1.02), floor(5), capacity * 1.03);
      const packetLoss = clip(
        (ber > 1e-4 ? 2.8 : ber > 1e-5 ? 0.6 : 0.01) +
          (loadRatio > 0.85 ? (loadRatio - 0.85) * 20 : 0) +
          rng.exponential(0.02),
        0,
        12
      );
      const rxRate = clip(txRate * (1 - packetLoss / 100), floor(1), capacity * 1.03);
      const jitter = clip(latency * rng.uniform(0.06, 0.16), 0.1, 35);
      const cpu = clip(loadRatio * 0.86 + rng.uniform(0.02, 0.08), 0.05, 0.99);

      entries.push({
        timestamp: ts,
        node_id: profile.node_id,
        tech_type: profile.tech_type,
        tx_rate_mbps: Number(txRate.toFixed(digits)),
        rx_rate_mbps: Number(rxRate.toFixed(digits)),
        throughput_mbps: Number(throughput.toFixed(digits)),
        capacity_mbps: capacity,
        tx_power_dbm: Number(txPower.toFixed(2)),
        rx_power_dbm: Number(rxPower.toFixed(2)),
        snr_db: Number(snr.toFixed(2)),
        ber: Number(clip(ber, 1e-12, 1e-1).toExponential(2)),
        packet_loss_pct: Number(packetLoss.toFixed(4)),
        latency_ms: Number(clip(latency, 0.2, 450).toFixed(2)),
        jitter_ms: Number(jitter.toFixed(2)),
        temperature_c: Number(clip(temp, 15, 98).toFixed(1)),
        cpu_usage: Number(cpu.toFixed(3)),
        distance_km: profile.distance_km,
        frequency_ghz: profile.frequency_ghz,
        bandwidth_mhz: profile.bandwidth_mhz,
        modulation: profile.modulation,
        site_lat: profile.site[0],
        site_lon: profile.site[1],
      });
    }
  }

  return entries;
}

export function sampleEntriesToCsv(entries: EquipmentLogEntry[]): string {
  const header = [
    'timestamp',
    'node_id',
    'tech_type',
    'tx_rate_mbps',
    'rx_rate_mbps',
    'throughput_mbps',
    'capacity_mbps',
    'tx_power_dbm',
    'rx_power_dbm',
    'snr_db',
    'ber',
    'packet_loss_pct',
    'latency_ms',
    'jitter_ms',
    'temperature_c',
    'cpu_usage',
    'distance_km',
    'frequency_ghz',
    'bandwidth_mhz',
    'modulation',
    'site_lat',
    'site_lon',
  ].join(',');

  const lines = entries.map((e) =>
    [
      e.timestamp,
      e.node_id,
      e.tech_type ?? 'microwave_18ghz',
      e.tx_rate_mbps,
      e.rx_rate_mbps,
      e.throughput_mbps,
      e.capacity_mbps,
      e.tx_power_dbm,
      e.rx_power_dbm,
      e.snr_db,
      e.ber.toExponential(2),
      e.packet_loss_pct,
      e.latency_ms,
      e.jitter_ms,
      e.temperature_c,
      e.cpu_usage,
      e.distance_km ?? '',
      e.frequency_ghz ?? '',
      e.bandwidth_mhz ?? '',
      e.modulation ?? 64,
      e.site_lat ?? '',
      e.site_lon ?? '',
    ].join(',')
  );

  return [header, ...lines].join('\n');
}
