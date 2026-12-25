export type Priority = 'critical' | 'high' | 'medium' | 'low';
export type HealthLevel = 'normal' | 'risk' | 'critique';
/** Radio technologies supervised: microwave links, TETRA and the 2G-5G radio access network. */
export type TechPresetId =
  | 'microwave_18ghz'
  | 'mmwave_60ghz'
  | 'tetra_400'
  | 'gsm_900'
  | 'umts_2100'
  | 'lte_1800'
  | 'nr_5g_3500';
/** Microwave transmission links, or base stations of the radio access network. */
export type RadioSystem = 'faisceau_hertzien' | 'acces_radio';
export type ModulationOrder = 4 | 16 | 64 | 256 | 1024;

export interface HealthResponse {
  status: string;
  timestamp: string;
  version: string;
  components: {
    log_training_agent: string;
    theoretical_agent: string;
    anomaly_agent: string;
    gemini_ai_agent: string;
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
  /** Site position (WGS84 degrees), when the source gives it; for a link, its A end. */
  site_lat?: number;
  site_lon?: number;
  /** Far end of a microwave link, when the source gives it. */
  peer_lat?: number;
  peer_lon?: number;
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

export type UsualMetric = 'rx_power_dbm' | 'tx_power_dbm' | 'snr_db' | 'throughput_mbps' | 'ber' | 'latency_ms';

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
  /** How the Rx forecast is made: learnt model, or straight line through the recent levels. */
  rx_forecast_basis: 'modele' | 'tendance';
  predicted_snr_db: number[];
  predicted_latency_ms: number[];
  latest_entry: EquipmentLogEntry;
  /** Usual value of each measured metric (median of the last 24 h); null when unmeasured or under 6 h of history. */
  usual: Record<UsualMetric, number | null>;
  mean_entry: EquipmentLogEntry;
  throughput_trend_mbps_per_h: number;
  rx_drift_db_per_h: number;
  snr_drift_db_per_h: number;
  /** False when none of SNR, BER, temperature, Rx or throughput is measured. */
  thresholds_checked: boolean;
  /** Operating thresholds exceeded on the latest measurement (fixed rule, not a prediction). */
  threshold_breaches: string[];
  time_to_critical_min: number | null;
}

export interface Agent1Result {
  source_name: string;
  detected_origin_label?: string;
  ingestion_method?: 'csv_upload' | 'excel_upload' | 'snmp_live' | 'equipment_logs' | 'startup';
  detected_format: 'csv' | 'json' | 'syslog' | 'sample' | 'excel' | 'snmp';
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
    /** Same error as a share of each equipment's capacity: comparable between a 0.03 Mbps TETRA site and a 400 Mbps link. */
    rmse_capacity_pct: number | null;
    mae_mbps: number | null;
    mape_pct: number | null;
    r2_score: number | null;
    rx_rmse_db: number | null;
    snr_rmse_db: number | null;
    /** Learnt Rx forecast, when it is used on at least one link. */
    rx_forecast: {
      links: number;
      /** Error at the forecast horizon, for the model and for "the level does not change". */
      rmse_db: number;
      rmse_persistence_db: number;
      /** Test days of the training month, or the loaded data itself. */
      measured_on: 'jours de test' | 'données chargées';
      note: string;
    } | null;
    threshold_note: string;
    limitations: string[];
    trained_at: string;
  };
  horizon_minutes: number;
  nodes: NodeForecastSeries[];
}

/** One measured metric of an equipment over its last 24 h. */
export interface MeasurementSeries {
  metric: UsualMetric;
  label: string;
  unit: string;
  usual: number | null;
  limits: { label: string; level: 'risk' | 'critique'; value: number }[];
  points: { t: string; v: number }[];
}

/** GET /api/measurements: only what the source measures; empty when it measures nothing. */
export interface MeasurementsResponse {
  node_id: string;
  series: MeasurementSeries[];
}

export type RxLevelState = 'normal' | 'mineure' | 'majeure' | 'critique';

/** Forecast of one horizon, with the range that held 80 % of the training errors. */
export interface RxForecastStep {
  minutes: number;
  rx_dbm: number;
  low_dbm: number;
  high_dbm: number;
}

export interface RxForecastLink {
  node_id: string;
  tech: TechPresetId;
  /** Learnt model, or straight line through the last 6 h where it was more accurate. */
  method: 'modele' | 'tendance';
  measured_at: string;
  measured_dbm: number;
  /** Median of the last 24 h (or of what is loaded). */
  reference_dbm: number;
  /** One step per listed horizon; null where the model is not trusted. */
  steps: (RxForecastStep | null)[];
  state_now: RxLevelState;
  /** State at the chosen horizon. */
  state_forecast: RxLevelState | null;
  /** Past forecasts at the chosen horizon, compared with what was then measured. */
  checks: number;
  rmse_model_db: number | null;
  rmse_persistence_db: number | null;
}

export interface RxForecastScore {
  minutes: number;
  accepted: boolean;
  /** On the loaded data; null when it is too short. */
  loaded: { n: number; rmse_model_db: number; rmse_persistence_db: number; coverage_pct: number } | null;
  /** On the test days of the training month. */
  test: { rmse_model_db: number; rmse_persistence_db: number; coverage_pct: number; coverage_fade_pct: number };
}

/** How the level of one technology is predicted, and how well, at the chosen horizon. */
export interface RxForecastSystem {
  tech: TechPresetId;
  /** Equipment predicted, out of those loaded. */
  predicted: number;
  equipment: number;
  /** « reel »: learnt offline on a month of real links; « charge »: learnt on the first part of the loaded data. */
  learnt_on: 'reel' | 'charge';
  loaded: RxForecastScore['loaded'];
}

/** GET /api/forecast: received-level forecasts of every radio system, and their check against measurements. */
export interface RxForecastResponse {
  source_name: string;
  horizon_min: number;
  horizons_min: number[];
  model: { source: string; links: number };
  /** Drops below the usual level that count as « à risque » and « critique ». */
  limits: { risk_db: number; critique_db: number };
  /** Offline microwave model, by horizon. */
  scores: RxForecastScore[];
  systems: RxForecastSystem[];
  /** All the systems together, at the chosen horizon. */
  overall: RxForecastScore['loaded'];
  /** Added on each side of the learnt error range now, from the forecasts verified in the last 2 h. */
  widening_db: number;
  links: RxForecastLink[];
  /** Links and radio equipment without a forecast, grouped by reason. */
  without_forecast: { reason: string; nodes: string[] }[];
  /** Curves of one link. */
  detail: {
    node_id: string;
    measured: { t: string; rx_dbm: number }[];
    /** Values predicted `horizon_min` before each time. */
    replay: { t: string; measured_dbm: number; predicted_dbm: number; low_dbm: number; high_dbm: number }[];
    forecast: (RxForecastStep & { t: string })[];
  } | null;
}

/** « alerte »: risk over the threshold; « en_baisse »: the level has already left its nominal value; « coupee »: under the outage level. */
export type FadeRiskState = 'calme' | 'alerte' | 'en_baisse' | 'coupee';

export interface FadeRiskLink {
  node_id: string;
  /** False for the other links of the same network, used as neighbours only. */
  loaded: boolean;
  site: [lat: number, lon: number];
  peer: [lat: number, lon: number] | null;
  rx_dbm: number;
  /** dB under the nominal level (median of the last 6 h). */
  below_db: number;
  state: FadeRiskState;
  /** Null when the level is already falling or lost: the model is learnt on calm links. */
  risk_pct: number | null;
  /** Same link, if its neighbours and the network were calm. */
  risk_if_calm_around_pct: number | null;
  /** Closest first. */
  neighbours: { node_id: string; km: number; below_db: number; fading: boolean; cut: boolean }[];
  /** Lowest level then measured within the horizon; null while it is still to come. */
  measured_after: { change_db: number; fell: boolean } | null;
}

export interface FadeRiskMetrics {
  auc: number;
  /** Right alerts when the setting finds 30 % of the drops. */
  precision_at_30_pct: number;
  /** At the alert threshold used by the application. */
  precision_pct: number;
  recall_pct: number;
}

/** Test days, for the graph and its references: network without neighbours, neighbours at random, link alone. */
export interface FadeRiskScore {
  minutes: number;
  rate_pct: number;
  gnn: FadeRiskMetrics;
  network: FadeRiskMetrics;
  random: FadeRiskMetrics;
  alone: FadeRiskMetrics;
  storm: { gnn: number; alone: number };
}

/** GET /api/fade-risk: risk that calm microwave links lose signal, from the links around them. */
export interface FadeRiskResponse {
  source_name: string;
  asked_min: number;
  /** Horizon used: the asked one, kept within the learnt ones. */
  horizon_min: number;
  limits_min: [number, number];
  /** Time shown; null when nothing can be computed. */
  at: string | null;
  model: { source: string; radius_km: number; drop_db: number; fade_db: number };
  threshold_pct: number;
  network_added: number;
  without_position: number;
  links: FadeRiskLink[];
  /** Every 5 min: alerts given, and drops then measured within the horizon. */
  past: { t: string; alerts: number; alerts_on_cut: number; right: number; drops: number; checked: number; verified: boolean }[];
  checked: { alerts: number; right: number; drops: number; cases: number } | null;
  scores: FadeRiskScore[];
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
  rain_loss_db: number;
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
  /** Null when the source does not measure it (an imputed default is never shown). */
  measured: number | null;
  /** Null when nothing forecasts this metric. */
  predicted: number | null;
  predicted_basis: 'modele' | 'tendance' | null;
  /** What the measurement is compared with; null when there is nothing reliable to compare with. */
  reference: number | null;
  /** The equipment's own usual value, or the link budget when every parameter is known (synthetic set). */
  reference_basis: 'habituel' | 'theorique' | null;
  measured_origin: DataOrigin;
  /** Measured minus reference. */
  delta: number | null;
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
    eta_before_failure_min: number | null;
  }[];
}

export interface FullPipelineResult {
  agent1: Agent1Result;
  agent2: Agent2Result;
  agent3: Agent3Result;
}

// ===========================================================================
// Excel import, alarms and automatic equipment detection
// ===========================================================================

export type AlarmSeverity = 'critical' | 'major' | 'minor' | 'warning' | 'info';

export interface AlarmEvent {
  id: string;
  node_id: string;
  raised_at: string;
  cleared_at: string | null;
  /** False once the alarm is cleared (clear time or a "cleared" state in the source). */
  active: boolean;
  code: string;
  description: string;
  severity: AlarmSeverity;
  /** Alarm that typically interrupts traffic (LOS, LOF, link down, equipment failure…). */
  service_affecting: boolean;
  source: string;
}

export interface DetectedEquipment {
  node_id: string;
  vendor: string | null;
  model: string | null;
  /** Microwave link or base station; known even when the generation is not (multi-RAT hardware). */
  system: RadioSystem | null;
  tech_type: TechPresetId | null;
  /** Which clue gave the technology; 'nom' (equipment name) is only a weak hint. */
  tech_source: 'colonne' | 'modèle' | 'fréquence' | 'nom' | null;
  /** Why the equipment is not a radio system (core network, optical transport, IP router), or null. */
  out_of_scope: string | null;
  ip_address: string | null;
  /** Each clue used, in plain words (e.g. "sysObjectID 1.3.6.1.4.1.2011 → Huawei"). */
  detection_basis: string[];
  confidence: 'élevé' | 'moyen' | 'faible';
  measurement_rows: number;
  /** Samples of other indicators (KPI counters) that are not radio/transport measurements. */
  kpi_samples: number;
  alarm_count: number;
  active_alarm_count: number;
}

/** One value of a named indicator, kept as imported (no unit conversion, no imputation). */
export interface KpiSample {
  node_id: string;
  timestamp: string;
  name: string;
  value: number;
}

export interface KpiSeriesSummary {
  node_id: string;
  name: string;
  samples: number;
  first_at: string;
  last_at: string;
  last_value: number;
  min: number;
  max: number;
}

export interface KpiResponse {
  source_name: string;
  total_samples: number;
  series: KpiSeriesSummary[];
  /** Raw samples, only when one node and one indicator are requested. */
  samples?: KpiSample[];
}

// ===========================================================================
// Failure prediction learned from the alarm history
// ===========================================================================

export type FailureFeatureId =
  | 'major_1h'
  | 'major_6h'
  | 'major_24h'
  | 'minor_1h'
  | 'minor_6h'
  | 'minor_24h'
  | 'minor_trend_6h'
  | 'service_affecting_6h'
  | 'distinct_codes_24h'
  | 'active_alarms'
  | 'hours_since_major'
  | 'network_major_1h'
  | 'network_major_6h'
  | 'network_minor_1h';

export interface FailureClassMetrics {
  samples: number;
  positives: number;
  /** Null when nothing was predicted positive (precision undefined). */
  precision: number | null;
  recall: number | null;
  f1: number | null;
  /** Area under the ROC curve; null when the set has only one class or no score. */
  auc: number | null;
}

export interface FailurePeriod {
  from: string;
  to: string;
  /** Equipment × time-step windows. */
  samples: number;
  /** Windows followed by a failure within the horizon. */
  positives: number;
  /** Distinct major/critical alarms behind those positive windows. */
  failures: number;
}

export interface FailureEvaluation {
  train: FailurePeriod;
  test: FailurePeriod;
  model: FailureClassMetrics;
  baseline: FailureClassMetrics;
  baseline_label: string;
  /** False when the test period has too few failures to trust the figures. */
  reliable: boolean;
}

export interface FailureFactor {
  feature: FailureFeatureId;
  label: string;
  /** Raw value at the time of prediction (count, or hours for hours_since_major). */
  value: number;
  /** Weight × standardized value: what this factor adds to the log-odds. */
  contribution: number;
}

export interface FailureRiskNode {
  node_id: string;
  /** Probability of a major/critical alarm within the horizon; null when the model is not trained. */
  probability: number | null;
  level: 'élevé' | 'moyen' | 'faible' | null;
  factors: FailureFactor[];
  /** Alarms received from this equipment over the whole history (0: the model has no clue about it). */
  alarm_count: number;
  alarms_24h: number;
  active_alarms: number;
  last_major_at: string | null;
}

export interface FailurePredictionResponse {
  status: 'trained' | 'insufficient_data' | 'no_alarms';
  message: string | null;
  method: string;
  failure_definition: string;
  horizon_h: number;
  step_min: number;
  /** Time the risks are computed for. */
  predicted_at: string;
  predicted_at_source: 'dernière alarme importée' | 'horloge (collecte SNMP en cours)';
  data: {
    alarms: number;
    nodes: number;
    first_at: string | null;
    last_at: string | null;
    snapshots: number;
    positives: number;
    failures: number;
  };
  evaluation: FailureEvaluation | null;
  /** Decision threshold on the probability, chosen on the training data (best F1). */
  threshold: number | null;
  /** Weights of the final model on standardized features, largest effect first. */
  coefficients: { feature: FailureFeatureId; label: string; weight: number }[];
  notes: string[];
  nodes: FailureRiskNode[];
}

// ===========================================================================
// Dashboard and maintenance report
// ===========================================================================

/** Alarms raised in one time bin, by severity (warning and info together as "other"). */
export interface AlarmTimelineBin {
  start: string;
  critical: number;
  major: number;
  minor: number;
  other: number;
}

export interface DashboardTopEquipment {
  node_id: string;
  alarms: number;
  active_alarms: number;
  major_alarms: number;
}

export interface DashboardResponse {
  generated_at: string;
  source_name: string;
  equipment: {
    total: number;
    identified: number;
    /** Count per radio technology, or "Hors périmètre radio (…)" / "non identifiée". */
    by_kind: { kind: string; count: number }[];
  };
  alarms: {
    /** Where the alarms come from when they are not an NMS export (e.g. derived from measurements). */
    source_note: string | null;
    total: number;
    active: number;
    active_service_affecting: number;
    by_severity: Record<AlarmSeverity, number>;
    active_by_severity: Record<AlarmSeverity, number>;
    timeline_bin: 'heure' | 'jour';
    /** The most recent bins of the history (at most 60). */
    timeline: AlarmTimelineBin[];
    top_equipment: DashboardTopEquipment[];
  };
  health: Agent3Result['counts'] & { global_status: HealthLevel };
  prediction: {
    status: FailurePredictionResponse['status'];
    horizon_h: number;
    predicted_at: string;
    high_risk: number;
    scored: number;
    f1: number | null;
    auc: number | null;
    baseline_f1: number | null;
    reliable: boolean | null;
    top_risk: FailureRiskNode[];
  };
}

/** A proposal or incident waiting for the team's decision, as listed on the dashboard. */
export interface OverviewPendingItem {
  id: string;
  node: string;
  title: string;
  detail: string;
  /** Security incidents only. */
  severity?: 'critique' | 'élevée' | 'moyenne' | 'faible';
}

/** What waits for a decision across energy and security, and the state of live collection. */
export interface OverviewResponse {
  generated_at: string;
  source_name: string;
  security: {
    incidents: number;
    pending: number;
    pending_by_severity: { critique: number; elevee: number; moyenne: number; faible: number };
    top: OverviewPendingItem[];
    log_synthetic: boolean;
  };
  energy: {
    proposals: number;
    pending: number;
    /** Estimated saving of the proposals still waiting for a decision (power model, not a meter). */
    pending_saving_w: number;
    top: OverviewPendingItem[];
  };
  live: {
    snmp: { configured: boolean; running: boolean; targets: number; traps_received: number; last_analysis_at: string | null };
    syslog: { configured: boolean; running: boolean; received: number; refused: number; security_events: number };
  };
}

// ===========================================================================
// SNMP collection (polling + trap receiver)
// ===========================================================================

/** Measurement fields that a vendor-specific OID can feed (value × scale + offset). */
export type SnmpCustomField =
  | 'rx_power_dbm'
  | 'tx_power_dbm'
  | 'snr_db'
  | 'ber'
  | 'temperature_c'
  | 'frequency_ghz'
  | 'bandwidth_mhz'
  | 'latency_ms'
  | 'packet_loss_pct'
  | 'capacity_mbps';

export interface SnmpTargetStatus {
  host: string;
  port: number;
  version: '1' | '2c' | '3';
  /** Configured node_id, else sysName, else the host. */
  node_id: string;
  sys_name: string | null;
  sys_descr: string | null;
  sys_object_id: string | null;
  last_poll_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  polls_ok: number;
  polls_failed: number;
  interfaces_counted: number;
  /** Last values sent to the agents, by field (only those really read). */
  last_values: Partial<Record<string, number>>;
  custom_fields: SnmpCustomField[];
}

export interface SnmpStatusResponse {
  /** A configuration file was found and is valid. */
  configured: boolean;
  config_path: string;
  config_error: string | null;
  running: boolean;
  poll_interval_sec: number;
  started_at: string | null;
  polls_done: number;
  measurements_collected: number;
  analysis_runs: number;
  last_analysis_at: string | null;
  targets: SnmpTargetStatus[];
  traps: {
    enabled: boolean;
    listening: boolean;
    port: number;
    received: number;
    rejected: number;
    last_error: string | null;
  };
}

export interface EquipmentInventoryResponse {
  detection_method: string;
  source_name: string;
  equipment: DetectedEquipment[];
}

export interface AlarmsResponse {
  source_name: string;
  /** Where the alarms come from when they are not an NMS export (e.g. derived from measurements). */
  source_note: string | null;
  total: number;
  active: number;
  by_severity: Record<AlarmSeverity, number>;
  alarms: AlarmEvent[];
}

/** 'kpi': long-format indicators (one row per node, indicator and time) that are not radio measurements. */
export type SheetKind = 'measurements' | 'alarms' | 'inventory' | 'kpi' | 'ignored';

export interface SheetDetection {
  sheet_name: string;
  kind: SheetKind;
  /** 1-based row of the header, as Excel numbers it. */
  header_row: number | null;
  data_rows: number;
  column_mapping: { column: string; field: string }[];
  unmapped_columns: string[];
  reason: string;
}

export interface ExcelImportReport {
  file_name: string;
  imported_at: string;
  sheets: SheetDetection[];
  measurement_rows: number;
  alarm_count: number;
  kpi_samples: number;
  equipment_count: number;
  warnings: string[];
}

export interface ExcelUploadResponse extends FullPipelineResult {
  import_report: ExcelImportReport;
  pipeline_updated: boolean;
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


// ===========================================================================
// Radio supervisor: degradations, congestion, interference, causes, actions, priorities
// ===========================================================================

export type SupervisionTeam =
  | 'Transmission (FH)'
  | 'Radio (RAN)'
  | 'Optimisation radio'
  | 'Planification fréquences'
  | 'Énergie & site'
  | 'NOC (supervision)';

export interface DegradationTrend {
  metric: 'rx_power_dbm' | 'snr_db';
  label: string;
  current: number;
  /** Change per hour from a least-squares fit over the recent window. */
  slope_per_h: number;
  /** Critical level (Rx sensitivity or SNR threshold) and hours left before reaching it. */
  critical_level: number;
  eta_h: number | null;
  /** Lowest level of the window when the measure has already risen again since, else null. */
  recovering_from: number | null;
  unit: string;
}

export interface SupervisionDegradation {
  /** `sans_signal`: no signal since the alarm history starts, so not a recent failure. */
  state: 'en_panne' | 'sans_signal' | 'degradation' | 'stable' | 'non_evalue';
  summary: string;
  /** Earliest time before a critical level is reached, in hours. */
  eta_h: number | null;
  trends: DegradationTrend[];
}

export interface SupervisionCongestion {
  state: 'congestionne' | 'risque' | 'normal' | 'non_mesure';
  summary: string;
  load_pct: number | null;
  /** Load forecast at the end of the measurement forecast horizon. */
  forecast_load_pct: number | null;
}

export interface SupervisionInterference {
  state: 'inter_sites' | 'suspecte' | 'aucune' | 'non_evaluable';
  summary: string;
  /** Neighbouring sites on the same band showing the same signature. */
  neighbours: string[];
}

export interface ProbableCause {
  id: string;
  label: string;
  confidence: 'élevée' | 'moyenne' | 'faible';
  evidence: string[];
}

export interface CorrectiveAction {
  id: string;
  cause_id: string;
  action: string;
  team: SupervisionTeam;
  urgency: 'immédiate' | 'sous 24 h' | 'planifiée' | 'surveillance';
}

export interface PriorityFactor {
  label: string;
  points: number;
}

export interface SupervisedNode {
  node_id: string;
  system: RadioSystem | null;
  tech_label: string | null;
  /** What the diagnosis rests on: measurements, alarms, or both. */
  data_basis: ('mesures' | 'alarmes')[];
  degradation: SupervisionDegradation;
  congestion: SupervisionCongestion;
  interference: SupervisionInterference;
  causes: ProbableCause[];
  actions: CorrectiveAction[];
  failure_probability: number | null;
  active_alarms: number;
  priority: {
    score: number;
    level: 'P1' | 'P2' | 'P3' | 'P4';
    rank: number;
    factors: PriorityFactor[];
  };
}

export interface InterferenceCluster {
  nodes: string[];
  band_ghz: number;
  max_distance_km: number;
  summary: string;
}

export interface SupervisionResponse {
  generated_at: string;
  source_name: string;
  horizon_h: number;
  /** How neighbouring sites are found: from site coordinates, or not at all. */
  neighbour_basis: 'coordonnées' | 'aucune';
  neighbour_radius_km: number;
  counts: {
    nodes: number;
    p1: number;
    p2: number;
    degrading: number;
    failed: number;
    /** Without signal since the start of the data. */
    silent: number;
    congested: number;
    congestion_risk: number;
    interference: number;
    interference_not_assessable: number;
  };
  clusters: InterferenceCluster[];
  notes: string[];
  nodes: SupervisedNode[];
}

// ===========================================================================
// Team decisions on energy and security proposals
// ===========================================================================

/** The team's decision on a recommendation; nothing is applied by the platform. */
export interface TeamDecision {
  status: 'validée' | 'rejetée';
  at: string;
  comment: string;
}

export interface DecisionHistoryItem {
  id: string;
  /** null: the decision was cancelled. */
  status: TeamDecision['status'] | null;
  at: string;
  comment: string;
}

export interface DecisionsResponse {
  /** Local file the decisions are kept in. */
  file: string;
  decisions: number;
  history_length: number;
  /** Set when the file could not be read or written. */
  last_error: string | null;
  /** Where an unreadable file was moved at start-up. */
  set_aside: string | null;
  history: DecisionHistoryItem[];
}

// ===========================================================================
// Energy saving: cell sleep and partial sleep during low activity
// ===========================================================================

export interface EnergyAction {
  /** Stable while the proposal is unchanged: node, kind and the absorbing cell. */
  id: string;
  node_id: string;
  kind: 'veille_cellule' | 'veille_partielle';
  action: string;
  /** Low-activity period the proposal rests on. */
  window: string;
  /** Estimated saving while the action is applied (power model, not a meter reading). */
  saving_w: number;
  /** Over the low-activity time observed in the history. */
  saving_kwh_observed: number;
  /** Per day, only when the history covers at least 24 h. */
  saving_kwh_day: number | null;
  absorbed_by: string | null;
  evidence: string[];
  precaution: string;
  wake_up: string;
  confidence: 'élevée' | 'moyenne' | 'faible';
  team: SupervisionTeam;
  decision: TeamDecision | null;
}

export interface EnergyNode {
  node_id: string;
  system: RadioSystem | null;
  tech_label: string | null;
  load_avg_pct: number | null;
  load_min_pct: number | null;
  /** Share of the observed time under the low-activity threshold. */
  low_share_pct: number | null;
  observed_h: number;
  /** Hours of the day with a low median load (history ≥ 24 h only). */
  low_hours: number[] | null;
  tx_w: number | null;
  /** Estimated input power at the average load. */
  power_w: number | null;
  action: EnergyAction | null;
  /** Why no action is proposed. */
  reason: string | null;
}

export interface EnergyResponse {
  generated_at: string;
  source_name: string;
  model: { name: string; reference: string; n_trx: number; p0_w: number; delta_p: number; p_sleep_w: number };
  low_load_pct: number;
  partial_load_pct: number;
  absorb_max_pct: number;
  overlap_km: number;
  min_window_min: number;
  counts: {
    cells: number;
    links: number;
    candidates: number;
    full_sleep: number;
    partial_sleep: number;
    not_measured: number;
    validated: number;
    rejected: number;
  };
  total_saving_w: number;
  total_saving_kwh_observed: number;
  notes: string[];
  nodes: EnergyNode[];
}

// ===========================================================================
// Security: intrusions, suspicious behaviour, jamming, graduated responses
// ===========================================================================

export type SecurityEventKind =
  | 'auth_failure'
  | 'auth_success'
  | 'snmp_auth_failure'
  | 'config_change'
  | 'restart'
  | 'physical_intrusion';

export interface SecurityEvent {
  timestamp: string;
  node_id: string;
  kind: SecurityEventKind;
  source_ip: string | null;
  user: string | null;
  /** A configuration change that touches radio parameters (power, frequency, tilt…). */
  radio_parameter: boolean;
  message: string;
  origin: 'journal' | 'alarme' | 'trap SNMP' | 'syslog';
}

export type SecurityCategory =
  | 'compromission'
  | 'force_brute'
  | 'echecs_auth'
  | 'snmp_auth'
  | 'changement_config'
  | 'redemarrages'
  | 'intrusion_physique'
  | 'brouillage_volontaire';

export interface SecurityResponse {
  /** 1 surveiller, 2 vérifier, 3 contenir, 4 isoler et escalader. */
  level: 1 | 2 | 3 | 4;
  label: 'Surveiller' | 'Vérifier' | 'Contenir' | 'Isoler et escalader';
  actions: string[];
  team: string;
  /** Effect on the radio service if the actions are applied. */
  service_impact: string;
}

export interface SecurityIncident {
  /** Stable while the incident is unchanged: category, nodes and first event. */
  id: string;
  category: SecurityCategory;
  title: string;
  nodes: string[];
  severity: 'critique' | 'élevée' | 'moyenne' | 'faible';
  confidence: 'élevée' | 'moyenne' | 'faible';
  first_seen: string;
  last_seen: string;
  event_count: number;
  evidence: string[];
  response: SecurityResponse;
  decision: TeamDecision | null;
}

export interface SecurityReport {
  generated_at: string;
  source_name: string;
  /** Where the events come from, and whether they are synthetic. */
  log_source: string | null;
  log_synthetic: boolean;
  counts: {
    events: number;
    incidents: number;
    critique: number;
    elevee: number;
    moyenne: number;
    faible: number;
    by_kind: Record<SecurityEventKind, number>;
    validated: number;
    rejected: number;
  };
  incidents: SecurityIncident[];
  /** Most recent events first (at most 300). */
  events: SecurityEvent[];
  /** Live syslog reception: whether it runs and how many security events it brought. */
  syslog: { running: boolean; events: number };
  notes: string[];
}

export interface SyslogTransportStatus {
  enabled: boolean;
  listening: boolean;
  port: number;
  last_error: string | null;
}

export interface SyslogRecentMessage {
  received_at: string;
  node_id: string;
  source_address: string;
  /** Syslog severity name (emerg … debug), or null without a <PRI> header. */
  severity: string | null;
  message: string;
  /** What the message became in the application. */
  kept_as: 'sécurité' | 'alarme' | null;
}

export interface SyslogStatusResponse {
  /** A configuration file was found and is valid. */
  configured: boolean;
  config_path: string;
  config_error: string | null;
  running: boolean;
  started_at: string | null;
  udp: SyslogTransportStatus;
  tcp: SyslogTransportStatus & { connections: number };
  sources: number;
  alarm_max_severity: number;
  received: number;
  /** Messages from addresses not listed in the configuration. */
  refused: number;
  last_refused_address: string | null;
  security_events: number;
  alarms: number;
  /** Most recent first. */
  recent: SyslogRecentMessage[];
}

export interface SecurityUploadResponse {
  accepted: number;
  skipped: number;
  log_source: string;
  warnings: string[];
}
