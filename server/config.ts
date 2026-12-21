import type { NodeType, TechPresetId } from '../shared/types.js';

export const CONFIG = {
  network: {
    num_nodes: 12,
    num_edges_factor: 2.2,
    max_capacity_mbps: 1000.0,
    min_capacity_mbps: 250.0,
    node_types: ['base_station', 'router', 'gateway', 'edge_server'] as NodeType[],
  },
  traffic: {
    time_steps: 300,
    prediction_horizon: 60,
    lookback_window: 120,
    congestion_threshold: 0.80,
    overload_threshold: 0.92,
    base_traffic_mean: 420.0,
    base_traffic_std: 85.0,
    peak_hour_morning: 9,
    peak_hour_evening: 18,
    peak_multiplier: 2.1,
  },
  failure: {
    base_failure_rate: 0.02,
    cascade_factor: 0.35,
    propagation_depth: 3,
    recovery_time_min: 5,
    recovery_time_max: 60,
    failure_types: [
      'hardware_failure',
      'congestion',
      'link_failure',
      'power_outage',
      'software_crash',
    ],
  },
  model: {
    gnn_hidden_channels: 32,
    gnn_num_layers: 2,
    num_features: 9,
  },
  simulation: {
    num_scenarios: 5,
    scenario_horizon_minutes: 30,
    monte_carlo_runs: 100,
    load_redistribution_factor: 0.7,
  },
  api: {
    host: '0.0.0.0',
    // Always bind to port 3000 so the platform proxy can reach the dev server.
    port: 3000,
  },
  default_tech: 'microwave_18ghz' as TechPresetId,
  seed: 42,
};
