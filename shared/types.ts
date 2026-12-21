export type NodeType = 'base_station' | 'router' | 'gateway' | 'edge_server';
export type Priority = 'critical' | 'high' | 'medium' | 'low';
export type HealthLevel = 'normal' | 'risk' | 'critique';
export type TechPresetId =
  | 'microwave_18ghz'
  | 'fiber_dwdm'
  | 'nr_5g_3500'
  | 'mmwave_60ghz';
export type ModulationOrder = 4 | 16 | 64 | 256 | 1024;

export interface NodeState {
  node_id: string;
  traffic_mbps: number;
  capacity_mbps: number;
  utilization: number;
  is_congested: boolean;
  is_overloaded: boolean;
  is_failed: boolean;
  failure_risk: number;
  congestion_risk: number;
}

export interface TopologyNode {
  node_id: string;
  node_type: NodeType;
  capacity_mbps: number;
  latitude: number;
  longitude: number;
  region: string;
}

export interface TopologyEdge {
  source: string;
  target: string;
  bandwidth_mbps: number;
  latency_ms: number;
  reliability: number;
}

export interface TopologyResponse {
  num_nodes: number;
  num_edges: number;
  nodes: TopologyNode[];
  edges: TopologyEdge[];
}

export interface TrafficPredictionRequest {
  node_id: string;
  horizon_minutes?: number;
}

export interface TrafficPredictionResponse {
  /** Always 'simulated': sinusoid + random noise, no forecasting model. */
  data_origin: 'simulated';
  notice: string;
  node_id: string;
  horizon_minutes: number;
  predicted_traffic_mbps: number[];
  confidence_interval_low: number[];
  confidence_interval_high: number[];
  peak_predicted_mbps: number;
  will_congest: boolean;
  congest_at_minute: number | null;
}

export interface SimulationStepSummary {
  step: number;
  time_minutes: number;
  failure_ratio: number;
  congestion_ratio: number;
  newly_failed: string[];
  total_traffic_mbps: number;
}

export interface ConnectivityImpact {
  is_connected: boolean;
  num_components: number;
  largest_component_size: number;
  isolated_nodes: number;
}

export interface FailureSimRequest {
  failed_nodes: string[];
  scenario_name?: string;
}

export interface FailureSimResponse {
  scenario_name: string;
  initial_failures: number;
  cascade_failures: number;
  total_affected_nodes: number;
  peak_failure_ratio: number;
  estimated_latency_increase_pct: number;
  steps: SimulationStepSummary[];
  connectivity_impact: ConnectivityImpact;
}

export interface TrafficSimRequest {
  scenario_name?: string;
  horizon_minutes?: number;
  traffic_multiplier?: number;
}

export interface TrafficSimResponse {
  scenario_name: string;
  horizon_minutes: number;
  max_congestion_ratio: number;
  peak_traffic_mbps: number;
  steps_simulated: number;
}

export interface Recommendation {
  action_type: string;
  priority: Priority;
  target_nodes: string[];
  description: string;
  benefit_estimate: string;
  execution_command: string;
}

export interface RiskSummary {
  total_nodes: number;
  failed_nodes: number;
  overloaded_nodes: number;
  congested_nodes: number;
  avg_utilization: number;
  high_risk_nodes: number;
  network_health_score: number;
}

export interface RecommendResponse {
  timestamp: string;
  num_nodes: number;
  recommendations: Recommendation[];
  risk_summary: RiskSummary;
  critical_count: number;
}

export interface LiveTickResponse {
  /** Always 'simulated': values are drawn at random, never measured on equipment. */
  data_origin: 'simulated';
  notice: string;
  nodes: NodeState[];
  recommend: RecommendResponse;
  simulation: {
    scenario_name: string;
    horizon_minutes: number;
    steps_simulated: number;
    peak_failure_ratio: number;
    cascade_failures: number;
    peak_congestion_ratio: number;
    estimated_latency_increase_pct: number;
  };
}

export interface HealthResponse {
  status: string;
  timestamp: string;
  version: string;
  components: {
    prediction_model: string;
    simulation_engine: string;
    decision_layer: string;
    gemini_ai_agent?: string;
  };
}

// ===========================================================================
// Multi-Agent Telecom Platform Types
// ===========================================================================

export type DataOrigin = 'measured_log' | 'imputed_default' | 'ml_prediction' | 'theoretical_simulation';
export type ValidationStatus = 'validated' | 'in_sample_only' | 'insufficient_data';
export type ConfidenceLevel = 'élevé' | 'moyen' | 'faible' | 'insuffisant';
export type UncertaintyStatus = 'suffisant' | 'partiel' | 'insuffisant';

export interface EquipmentLogEntry {
  timestamp: string;
  node_id: string;
  tech_type?: TechPresetId;
  tx_rate_mbps: number;
  rx_rate_mbps: number;
  throughput_mbps: number;
  capacity_mbps: number;
  tx_power_dbm: number;
  rx_power_dbm: number;
  snr_db: number;
  ber: number;
  packet_loss_pct: number;
  latency_ms: number;
  jitter_ms: number;
  temperature_c: number;
  cpu_usage: number;
  distance_km?: number;
  frequency_ghz?: number;
  bandwidth_mhz?: number;
  modulation?: ModulationOrder;
  missing_fields?: string[];
  outlier_flags?: string[];
  unit_conversions?: string[];
  timestamp_estimated?: boolean;
}

export interface DataQualityFieldStat {
  field: string;
  label: string;
  missing_count: number;
  missing_pct: number;
  outlier_count: number;
}

export interface DataQualityReport {
  overall_score_pct: number;
  total_entries: number;
  duplicate_timestamps: number;
  estimated_timestamps: number;
  unit_conversions_applied: number;
  unit_conversion_examples: string[];
  range_violations: number;
  iqr_outliers: number;
  missing_by_field: DataQualityFieldStat[];
  issues: string[];
}

export interface TrainingEpochMetric {
  epoch: number;
  train_loss: number;
  val_loss: number;
}

export interface NodeForecastSeries {
  node_id: string;
  tech_type: TechPresetId;
  sample_count: number;
  data_completeness_pct: number;
  missing_critical_fields: string[];
  outlier_count: number;
  confidence_level: ConfidenceLevel;
  history_timestamps: string[];
  history_throughput_mbps: number[];
  history_rx_dbm: number[];
  history_tx_dbm: number[];
  history_snr_db: number[];
  history_latency_ms: number[];
  history_ber: number[];
  forecast_minutes: number[];
  predicted_throughput_mbps: number[];
  throughput_ci_low: number[];
  throughput_ci_high: number[];
  predicted_rx_dbm: number[];
  predicted_snr_db: number[];
  predicted_latency_ms: number[];
  latest_entry: EquipmentLogEntry;
  mean_entry: EquipmentLogEntry;
  throughput_trend_mbps_per_h: number;
  rx_drift_db_per_h: number;
  snr_drift_db_per_h: number;
  gnn_failure_risk: number;
  gnn_congestion_risk: number;
  time_to_critical_min: number | null;
}

export interface Agent1Result {
  source_name: string;
  detected_origin_label?: string;
  ingestion_method?: 'csv_upload' | 'equipment_logs' | 'startup';
  detected_format: 'csv' | 'json' | 'syslog' | 'sample';
  origin: 'measured_log' | 'sample_synthetic';
  total_rows_parsed: number;
  skipped_rows: number;
  node_count: number;
  parse_warnings: string[];
  data_quality: DataQualityReport;
  training: {
    model_name: string;
    trained: boolean;
    validation_status: ValidationStatus;
    confidence_level: ConfidenceLevel;
    train_samples: number;
    val_samples: number;
    epochs: TrainingEpochMetric[];
    rmse_mbps: number | null;
    mae_mbps: number | null;
    mape_pct: number | null;
    r2_score: number | null;
    rx_rmse_db: number | null;
    snr_rmse_db: number | null;
    gnn_final_loss: number | null;
    gnn_validation_note: string;
    limitations: string[];
    trained_at: string;
  };
  horizon_minutes: number;
  nodes: NodeForecastSeries[];
}

export interface TheoreticalParams {
  tech_preset: TechPresetId;
  frequency_ghz: number;
  distance_km: number;
  bandwidth_mhz: number;
  tx_power_dbm: number;
  tx_gain_dbi: number;
  rx_gain_dbi: number;
  tx_loss_db: number;
  rx_loss_db: number;
  misc_loss_db: number;
  noise_figure_db: number;
  rain_rate_mmh: number;
  fiber_attenuation_db_per_km: number;
  modulation: ModulationOrder;
  rx_sensitivity_dbm: number;
  spectral_efficiency_overhead: number; // 0..1 practical MCS factor
  utilization_rho: number; // 0..0.99
  packet_size_bytes: number;
  num_channels: number;
}

export interface FormulaDerivation {
  id: string;
  label: string;
  formula: string;
  substitution: string;
  result: string;
  unit: string;
  note: string;
}

export interface DimensionalCheck {
  name: string;
  status: 'ok' | 'warning';
  detail: string;
}

export interface TheoreticalNodeResult {
  node_id: string;
  origin: 'theoretical_simulation';
  tech_preset: TechPresetId;
  params: TheoreticalParams;
  fspl_db: number;
  rain_or_fiber_loss_db: number;
  total_path_loss_db: number;
  expected_tx_dbm: number;
  theoretical_rx_dbm: number;
  fade_margin_db: number;
  noise_floor_dbm: number;
  theoretical_snr_db: number;
  eb_n0_db: number;
  shannon_capacity_mbps: number;
  effective_capacity_mbps: number;
  modulation_max_mbps: number;
  theoretical_ber: number;
  propagation_delay_ms: number;
  queuing_delay_ms: number;
  theoretical_latency_ms: number;
  erlang_blocking_prob: number;
  estimated_availability_pct: number;
  saturation_warning: boolean;
  missing_parameters: string[];
  inferred_parameters: string[];
  assumptions: string[];
  dimensional_checks: DimensionalCheck[];
  formulas: FormulaDerivation[];
}

export interface Agent2Result {
  origin: 'theoretical_simulation';
  generated_at: string;
  active_params: TheoreticalParams;
  active_simulation: TheoreticalNodeResult;
  curves: {
    shannon_vs_snr: { snr_db: number; shannon_mbps: number; effective_mbps: number }[];
    ber_vs_ebn0: { eb_n0_db: number; log10_ber: number; ber: number }[];
    latency_vs_rho: { rho: number; latency_ms: number }[];
    rx_vs_distance: { distance_km: number; rx_dbm: number; sensitivity_dbm: number }[];
  };
  per_node: TheoreticalNodeResult[];
}

export interface AnomalyThresholds {
  rx_delta_risk_db: number; // e.g. -3
  rx_delta_critique_db: number; // e.g. -6
  tx_delta_risk_db: number; // e.g. -1.5
  tx_delta_critique_db: number; // e.g. -3.5
  snr_delta_risk_db: number; // e.g. -3
  snr_delta_critique_db: number; // e.g. -6
  snr_abs_risk_db: number; // e.g. 18
  snr_abs_critique_db: number; // e.g. 15
  util_risk: number; // e.g. 0.78
  util_critique: number; // e.g. 0.92
  ber_risk: number; // e.g. 1e-5
  ber_critique: number; // e.g. 1e-4
  latency_risk_ms: number; // e.g. 18
  latency_critique_ms: number; // e.g. 32
  min_samples_for_categorical: number; // e.g. 5
}

export interface MetricDelta {
  metric: string;
  label: string;
  measured: number;
  predicted: number;
  theoretical: number;
  measured_origin: DataOrigin;
  delta: number;
  delta_pct: number | null;
  unit: string;
  status: HealthLevel;
  threshold_risk: string;
  threshold_critique: string;
  rule_id: string;
  insufficient_data?: boolean;
}

export interface NodeAnomalyAssessment {
  node_id: string;
  link_id: string;
  tech_preset: TechPresetId;
  status: HealthLevel;
  uncertainty_status: UncertaintyStatus;
  uncertainty_reasons: string[];
  severity_score: number; // 0..100 physical deviation index
  deltas: MetricDelta[];
  root_causes: string[];
  anomalies: {
    rule_id: string;
    code: string;
    metric: string;
    level: HealthLevel;
    data_basis: 'measured' | 'predicted' | 'theoretical' | 'mixed';
    summary: string;
    evidence: string;
  }[];
  preventive_actions: {
    priority: Priority;
    action: string;
    command: string;
    eta_before_failure_min: number | null;
    expected_impact: string;
  }[];
  time_to_critical_min: number | null;
}

export interface Agent3Result {
  evaluated_at: string;
  global_status: HealthLevel;
  thresholds_used: AnomalyThresholds;
  counts: {
    normal: number;
    risk: number;
    critique: number;
    uncertain: number;
    total: number;
  };
  avg_severity_score: number;
  active_anomalies_count: number;
  assessments: NodeAnomalyAssessment[];
  top_actions: {
    node_id: string;
    status: HealthLevel;
    priority: Priority;
    action: string;
    command: string;
    eta_before_failure_min: number | null;
  }[];
}

export interface FullPipelineResult {
  agent1: Agent1Result;
  agent2: Agent2Result;
  agent3: Agent3Result;
}

export interface GeminiAgentBrief {
  model: string;
  generated_at: string;
  synthese_executive: string;
  diagnostic_global: string;
  statut_recommande: HealthLevel;
  anomalies_prioritaires: {
    node_id: string;
    severite: HealthLevel;
    cause_probable: string;
    action_preventive: string;
    delai_intervention: string;
  }[];
  plan_intervention: string[];
  validation_theorique: string;
}

// ===========================================================================
// Equipment Logs Real-Time Viewer Types (NMS / SNMP / Syslog / Local Archive)
// ===========================================================================

export type EquipmentLogConnector = 'nms' | 'snmp' | 'syslog' | 'local_archive';
export type LogSeverity = 'info' | 'warning' | 'major' | 'critical';

export interface EquipmentLogStreamEntry {
  id: string;
  timestamp: string;
  node_id: string;
  connector: EquipmentLogConnector;
  severity: LogSeverity;
  origin_label: string;
  message: string;
  metrics?: {
    tx_power_dbm?: number;
    rx_power_dbm?: number;
    snr_db?: number;
    throughput_mbps?: number;
    ber?: number;
    latency_ms?: number;
  };
}

export interface EquipmentLogsFeedStatus {
  state: 'connected' | 'local_fallback' | 'empty' | 'error';
  live_api_configured: boolean;
  api_host: string | null;
  supported_connectors: EquipmentLogConnector[];
  connector_counts: Record<EquipmentLogConnector, number>;
  available_nodes: string[];
  active_source_name: string;
  active_origin_label: string;
  last_updated_at: string;
  reference_timestamp: string | null;
  total_available: number;
  filtered_count: number;
  notice: string | null;
  error: string | null;
}

export interface EquipmentLogsFeedResponse {
  status: EquipmentLogsFeedStatus;
  entries: EquipmentLogStreamEntry[];
}

