import type {
  Agent1Result,
  AnomalyThresholds,
  EquipmentLogEntry,
  MeasurementSeries,
  MeasurementsResponse,
  UsualMetric,
} from '../../shared/types.js';
import { rxFloorDbm } from '../agents/theoreticalSimAgent.js';

const DAY_MS = 24 * 3_600_000;
const MAX_POINTS = 1000;

const METRICS: { metric: UsualMetric; label: string; unit: string }[] = [
  { metric: 'rx_power_dbm', label: 'Niveau reçu (Rx)', unit: 'dBm' },
  { metric: 'tx_power_dbm', label: 'Puissance émise (Tx)', unit: 'dBm' },
  { metric: 'snr_db', label: 'SNR', unit: 'dB' },
  { metric: 'throughput_mbps', label: 'Débit', unit: 'Mbps' },
  { metric: 'ber', label: 'BER', unit: '' },
  { metric: 'latency_ms', label: 'Latence', unit: 'ms' },
];

/** At most MAX_POINTS points: of each group, the one farthest from the usual value, so that no dip is hidden. */
function thin<T extends { v: number }>(points: T[], centre: number): T[] {
  if (points.length <= MAX_POINTS) return points;
  const size = Math.ceil(points.length / MAX_POINTS);
  const out: T[] = [];
  for (let i = 0; i < points.length; i += size) {
    out.push(points.slice(i, i + size).reduce((a, b) => (Math.abs(b.v - centre) > Math.abs(a.v - centre) ? b : a)));
  }
  return out;
}

/** Measured series of one equipment over its last 24 h. Values the source does not measure are left out. */
export function buildMeasurements(
  nodeId: string,
  entries: EquipmentLogEntry[],
  agent1: Agent1Result,
  th: AnomalyThresholds
): MeasurementsResponse {
  const key = nodeId.trim().toUpperCase();
  const node = agent1.nodes.find((n) => n.node_id.trim().toUpperCase() === key);
  const rows = entries
    .filter((e) => e.node_id.trim().toUpperCase() === key)
    .map((e) => ({ e, t: Date.parse(e.timestamp) }))
    .filter((r) => Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t);
  if (!node || rows.length === 0) return { node_id: nodeId, series: [] };
  const from = rows[rows.length - 1].t - DAY_MS;

  const limitsOf = (metric: UsualMetric): MeasurementSeries['limits'] => {
    const usual = node.usual[metric];
    if (metric === 'rx_power_dbm') {
      const floor = rxFloorDbm(node.tech_type, node.latest_entry.modulation);
      return [
        ...(usual === null
          ? []
          : [
              { label: 'À risque', level: 'risk' as const, value: usual + th.rx_delta_risk_db },
              { label: 'Critique', level: 'critique' as const, value: usual + th.rx_delta_critique_db },
            ]),
        { label: 'Coupure', level: 'critique', value: floor },
      ];
    }
    if (metric === 'snr_db') return [{ label: 'Critique', level: 'critique', value: th.snr_abs_critique_db }];
    if (metric === 'ber') {
      return [
        { label: 'À risque', level: 'risk', value: th.ber_risk },
        { label: 'Critique', level: 'critique', value: th.ber_critique },
      ];
    }
    return [];
  };

  const series = METRICS.flatMap(({ metric, label, unit }): MeasurementSeries[] => {
    const points = rows
      .filter((r) => r.t >= from && !(r.e.missing_fields ?? []).includes(metric))
      .map((r) => ({ t: r.e.timestamp, v: r.e[metric] }));
    if (points.length === 0) return [];
    const usual = node.usual[metric];
    return [{ metric, label, unit, usual, limits: limitsOf(metric), points: thin(points, usual ?? points[0].v) }];
  });
  return { node_id: node.node_id, series };
}
