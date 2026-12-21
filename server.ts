import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import type {
  Agent1Result,
  Agent2Result,
  Agent3Result,
  AnomalyThresholds,
  EquipmentLogEntry,
  FailureSimRequest,
  FullPipelineResult,
  HealthResponse,
  LiveTickResponse,
  NodeState,
  RecommendResponse,
  TheoreticalParams,
  TopologyResponse,
  TrafficPredictionRequest,
  TrafficPredictionResponse,
  TrafficSimRequest,
} from './shared/types.js';
import { CONFIG } from './server/config.js';
import {
  SyntheticDataGenerator,
  prepareGraphFeatures,
  type TopologyGraph,
} from './server/generator.js';
import { GNNFailurePredictor } from './server/gnnModel.js';
import {
  FailurePropagationSimulator,
  TrafficEvolutionSimulator,
  type SimulationResult,
} from './server/simulation.js';
import { DecisionRecommender } from './server/recommender.js';
import { SeededRandom, clip } from './server/rng.js';
import {
  generateSampleEquipmentLogs,
  sampleEntriesToCsv,
} from './server/agents/sampleLogs.js';
import {
  detectLogOrigin,
  parseEquipmentLogContent,
  runLogTrainingAgent,
} from './server/agents/logTrainingAgent.js';
import {
  buildStreamEntriesFromLogs,
  fetchRemoteEquipmentLogs,
  filterAndBuildFeedResponse,
  parseEquipmentLogsQuery,
  type EquipmentLogsQuery,
} from './server/agents/equipmentLogsService.js';
import { runTheoreticalSimAgent, TECH_PRESETS } from './server/agents/theoreticalSimAgent.js';
import {
  DEFAULT_ANOMALY_THRESHOLDS,
  runAnomalyDetectionAgent,
} from './server/agents/anomalyDetectionAgent.js';
import { generateGeminiBrief, isGeminiConfigured } from './server/agents/geminiAgent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Initialize Legacy Topology / Simulation Engine + Multi-Agent Pipeline
// ---------------------------------------------------------------------------

const gen = new SyntheticDataGenerator(CONFIG.seed);
const trafficRecords = gen.generateTrafficData();
const topology: TopologyGraph = gen.generateTopology();
const { nodeFeatures, edgeIndex, nodeOrder } = prepareGraphFeatures(trafficRecords, topology);

const gnn = new GNNFailurePredictor(
  CONFIG.model.num_features,
  CONFIG.model.gnn_hidden_channels,
  CONFIG.model.gnn_num_layers,
  CONFIG.seed
);

const yFailure = nodeFeatures.map((row) => (row[6] > 60 ? 1 : 0));
const yCong = nodeFeatures.map((row) =>
  row[0] / CONFIG.network.max_capacity_mbps > 0.85 ? 1 : 0
);
gnn.fit(nodeFeatures, edgeIndex, yFailure, yCong, { epochs: 200, learningRate: 0.01 });

const { failureRisk, congestionRisk } = gnn.predict(nodeFeatures, edgeIndex);
const cap = CONFIG.network.max_capacity_mbps;

const latestByNode = new Map<string, number>();
for (const r of trafficRecords) latestByNode.set(r.node_id, r.traffic_mbps);

const currentStates: Record<string, NodeState> = {};
const failureRisks: Record<string, number> = {};
const congestionRisks: Record<string, number> = {};

nodeOrder.forEach((nid, i) => {
  const traf = latestByNode.get(nid) ?? 300.0;
  const util = traf / cap;
  const fRisk = failureRisk[i % failureRisk.length] ?? 0;
  const cRisk = congestionRisk[i % congestionRisk.length] ?? 0;
  currentStates[nid] = {
    node_id: nid,
    traffic_mbps: Number(traf.toFixed(2)),
    capacity_mbps: cap,
    utilization: Number(util.toFixed(4)),
    is_congested: util > CONFIG.traffic.congestion_threshold,
    is_overloaded: util > CONFIG.traffic.overload_threshold,
    is_failed: false,
    failure_risk: fRisk,
    congestion_risk: cRisk,
  };
  failureRisks[nid] = fRisk;
  congestionRisks[nid] = cRisk;
});

const liveRng = new SeededRandom(CONFIG.seed);
const recommender = new DecisionRecommender();

// Multi-Agent Initial State (load real European FH dataset OpenRainER-CML / Lepida ScpA by default)
const EUROPEAN_FH_CSV_PATH = path.resolve(
  __dirname.endsWith('dist-server') ? path.resolve(__dirname, '..') : __dirname,
  'data/openrainer_lepida_fh_real.csv'
);
const EUROPEAN_FH_SOURCE_NAME =
  'openrainer_lepida_fh_real.csv (Lepida S.c.p.A., Italie — OpenRainER-CML, CC BY 4.0)';

function loadEuropeanFhEntries(): {
  entries: EquipmentLogEntry[];
  warnings: string[];
  skippedRows: number;
} | null {
  if (!fs.existsSync(EUROPEAN_FH_CSV_PATH)) return null;
  const content = fs.readFileSync(EUROPEAN_FH_CSV_PATH, 'utf8');
  const parsed = parseEquipmentLogContent(content, 'openrainer_lepida_fh_real.csv');
  if (parsed.entries.length === 0) return null;
  return {
    entries: parsed.entries,
    warnings: [
      'Source réelle européenne : OpenRainER-CML (Lepida S.c.p.A., Émilie-Romagne, Italie, DOI 10.5281/zenodo.10593848, fenêtre tempête 2022-08-19 01:18→07:13 UTC). Seuls Tx, Rx, fréquence et distance sont mesurés ; débit, SNR, BER et latence sont absents de la source.',
      ...parsed.warnings,
    ],
    skippedRows: parsed.skippedRows,
  };
}

const initialEuropeanFh = loadEuropeanFhEntries();
let rawLogEntries: EquipmentLogEntry[] =
  initialEuropeanFh?.entries ?? generateSampleEquipmentLogs(42, 48);
let rawLogContentHint = initialEuropeanFh
  ? fs.readFileSync(EUROPEAN_FH_CSV_PATH, 'utf8').slice(0, 4096)
  : '';
let activeThresholds: AnomalyThresholds = { ...DEFAULT_ANOMALY_THRESHOLDS };
let agent1State: Agent1Result = runLogTrainingAgent({
  entries: rawLogEntries,
  sourceName: initialEuropeanFh
    ? EUROPEAN_FH_SOURCE_NAME
    : 'sample_telecom_logs_fh_dwdm_5g.csv (jeu intégré)',
  detectedOriginLabel: initialEuropeanFh
    ? 'Archive locale équipements FH — OpenRainER-CML (Lepida S.c.p.A., Italie)'
    : 'Jeu de données interne (non live) — FH, DWDM, 5G NR, mmWave',
  ingestionMethod: 'startup',
  detectedFormat: initialEuropeanFh ? 'csv' : 'sample',
  skippedRows: initialEuropeanFh?.skippedRows ?? 0,
  warnings: initialEuropeanFh?.warnings ?? [],
  horizonMinutes: 60,
  epochs: 28,
});
let agent2State: Agent2Result = runTheoreticalSimAgent(
  TECH_PRESETS[CONFIG.default_tech],
  agent1State
);
let agent3State: Agent3Result = runAnomalyDetectionAgent(
  agent1State,
  agent2State,
  activeThresholds
);

let lastSimResult: SimulationResult | null = null;
const initTarget = Object.entries(failureRisks).sort((a, b) => b[1] - a[1])[0]?.[0];
if (initTarget) {
  const initTraffic = Object.fromEntries(
    Object.entries(currentStates).map(([nid, ns]) => [nid, ns.traffic_mbps])
  );
  lastSimResult = new FailurePropagationSimulator(topology).run(
    initTraffic,
    [initTarget],
    failureRisks,
    'initial_risk_sim'
  );
}

function getPipelineSnapshot(): FullPipelineResult {
  return {
    agent1: agent1State,
    agent2: agent2State,
    agent3: agent3State,
  };
}

function syncNodeStatesFromPipeline() {
  for (const n of agent1State.nodes) {
    const assessment = agent3State.assessments.find((a) => a.node_id === n.node_id);
    const util = n.latest_entry.throughput_mbps / Math.max(n.latest_entry.capacity_mbps, 1);
    currentStates[n.node_id] = {
      node_id: n.node_id,
      traffic_mbps: n.latest_entry.throughput_mbps,
      capacity_mbps: n.latest_entry.capacity_mbps,
      utilization: Number(util.toFixed(4)),
      is_congested: util > CONFIG.traffic.congestion_threshold,
      is_overloaded: util > CONFIG.traffic.overload_threshold,
      is_failed: assessment?.status === 'critique' && n.latest_entry.ber >= 1e-3,
      failure_risk: n.gnn_failure_risk,
      congestion_risk: n.gnn_congestion_risk,
    };
    failureRisks[n.node_id] = n.gnn_failure_risk;
    congestionRisks[n.node_id] = n.gnn_congestion_risk;
  }
}

syncNodeStatesFromPipeline();

const SIMULATED_TICK_SCENARIO = 'simulated_live_tick';
const LIVE_TICK_NOTICE =
  'Données simulées : utilisation, pannes et trafic sont tirés au hasard sur la topologie synthétique (12 nœuds NODE_*). Aucune mesure réelle d’équipement.';

const PREDICT_TRAFFIC_NOTICE =
  'Prévision simulée : courbe sinusoïdale avec marche aléatoire et bruit autour du trafic actuel du nœud, sans modèle de prévision. Les bornes « confidence_interval » sont une marge fixe de ±10 %, pas un intervalle statistique. Résultat différent à chaque appel.';

/**
 * Draws one random tick on the synthetic topology. Despite the endpoint name,
 * nothing here is live or measured: utilisation and failures are random draws.
 *
 * Read-only on shared state: the result is computed on local copies and is never
 * written to currentStates, failureRisks, congestionRisks or lastSimResult, so it
 * cannot leak into /nodes, /recommend or /api/simulation/latest.
 */
function advanceLiveTick(): LiveTickResponse {
  const preds = gnn.predict(nodeFeatures, edgeIndex);
  const nextStates: Record<string, NodeState> = {};
  const tickFailureRisks: Record<string, number> = {};

  nodeOrder.forEach((nid, i) => {
    const utilRaw = clip(liveRng.uniform(0.15, 0.98), 0, 1.05);
    const traf = utilRaw * cap;
    const fRisk = preds.failureRisk[i % preds.failureRisk.length] ?? 0;
    const cRisk = preds.congestionRisk[i % preds.congestionRisk.length] ?? 0;
    const ns: NodeState = {
      node_id: nid,
      traffic_mbps: Number(traf.toFixed(2)),
      capacity_mbps: cap,
      utilization: Number(Math.min(utilRaw, 1.0).toFixed(4)),
      is_congested: utilRaw > CONFIG.traffic.congestion_threshold,
      is_overloaded: utilRaw > CONFIG.traffic.overload_threshold,
      is_failed: liveRng.random() < 0.04,
      failure_risk: fRisk,
      congestion_risk: cRisk,
    };
    nextStates[nid] = ns;
    tickFailureRisks[nid] = fRisk;
  });

  // Target is chosen among the synthetic topology nodes of this tick only
  let tickSim: SimulationResult | null = null;
  const target = Object.entries(tickFailureRisks).sort((a, b) => b[1] - a[1])[0]?.[0];
  if (target) {
    const initTraffic = Object.fromEntries(
      Object.entries(nextStates).map(([nid, ns]) => [nid, ns.traffic_mbps])
    );
    tickSim = new FailurePropagationSimulator(topology).run(
      initTraffic,
      [target],
      tickFailureRisks,
      SIMULATED_TICK_SCENARIO
    );
  }

  const report = recommender.analyze(nextStates, tickFailureRisks, tickSim);
  return {
    data_origin: 'simulated',
    notice: LIVE_TICK_NOTICE,
    nodes: Object.values(nextStates),
    recommend: {
      timestamp: new Date().toISOString(),
      num_nodes: report.num_nodes,
      recommendations: report.sorted_recommendations,
      risk_summary: report.risk_summary,
      critical_count: report.critical_actions.length,
    },
    simulation: {
      scenario_name: tickSim?.scenario_name ?? 'N/A',
      horizon_minutes: tickSim?.horizon_minutes ?? 0,
      steps_simulated: tickSim?.summary.steps_simulated ?? 0,
      peak_failure_ratio: tickSim?.peak_failure_ratio ?? 0,
      cascade_failures: tickSim?.summary.total_cascade_failures ?? 0,
      peak_congestion_ratio: tickSim?.summary.peak_congestion_ratio ?? 0,
      estimated_latency_increase_pct: tickSim?.summary.estimated_latency_increase_pct ?? 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Express App
// ---------------------------------------------------------------------------

async function startServer() {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '8mb' }));

  // Health & Legacy FastAPI Endpoints
  app.get('/health', (_req, res) => {
    const payload: HealthResponse = {
      status: 'ok',
      timestamp: new Date().toISOString(),
      version: '2.0.0',
      components: {
        prediction_model: 'ready',
        simulation_engine: 'ready',
        decision_layer: 'ready',
        gemini_ai_agent: isGeminiConfigured() ? 'configured' : 'missing_api_key',
      },
    };
    res.json(payload);
  });

  app.get('/nodes', (_req, res) => {
    res.json(
      Object.values(currentStates).map((ns) => ({
        ...ns,
        failure_risk: failureRisks[ns.node_id] ?? 0,
        congestion_risk: congestionRisks[ns.node_id] ?? 0,
      }))
    );
  });

  app.post('/predict/traffic', (req, res) => {
    const body = req.body as Partial<TrafficPredictionRequest>;
    const nodeId = typeof body?.node_id === 'string' ? body.node_id : '';
    if (!nodeId || !(nodeId in currentStates)) {
      res.status(404).json({ detail: `Node ${nodeId} not found` });
      return;
    }

    const horizonRaw = Number(body?.horizon_minutes ?? 60);
    const H = Math.max(1, Math.min(1440, Number.isFinite(horizonRaw) ? Math.floor(horizonRaw) : 60));
    const ns = currentStates[nodeId];
    const rng = new SeededRandom(Date.now() & 0xfffffff);

    let cum = 0;
    const predicted: number[] = [];
    const ciLow: number[] = [];
    const ciHigh: number[] = [];
    const threshold = ns.capacity_mbps * CONFIG.traffic.congestion_threshold;
    let congestAt: number | null = null;

    for (let i = 0; i < H; i++) {
      const t = H > 1 ? (2 * Math.PI * i) / (H - 1) : 0;
      cum += rng.normal(0, 10);
      const val = clip(
        ns.traffic_mbps + cum * 0.1 + 50 * Math.sin(t + Math.PI / 4) + rng.normal(0, 15),
        0,
        ns.capacity_mbps * 1.2
      );
      const rounded = Number(val.toFixed(2));
      const width = val * 0.1;
      predicted.push(rounded);
      ciLow.push(Number((val - width).toFixed(2)));
      ciHigh.push(Number((val + width).toFixed(2)));
      if (congestAt === null && val > threshold) congestAt = i + 1;
    }

    // Not a forecast model: sinusoid + random walk + noise around the node's current traffic
    const response: TrafficPredictionResponse = {
      data_origin: 'simulated',
      notice: PREDICT_TRAFFIC_NOTICE,
      node_id: nodeId,
      horizon_minutes: H,
      predicted_traffic_mbps: predicted,
      confidence_interval_low: ciLow,
      confidence_interval_high: ciHigh,
      peak_predicted_mbps: Math.max(...predicted),
      will_congest: congestAt !== null,
      congest_at_minute: congestAt,
    };
    res.setHeader('X-Data-Origin', 'simulated');
    res.json(response);
  });

  app.post('/simulate/failure', (req, res) => {
    const body = req.body as Partial<FailureSimRequest>;
    const rawFailed = Array.isArray(body?.failed_nodes) ? body.failed_nodes : [];
    const validNodes = rawFailed.filter(
      (n): n is string => typeof n === 'string' && topology.nodes.has(n)
    );

    if (validNodes.length === 0) {
      res.status(400).json({ detail: `No valid nodes in: ${JSON.stringify(rawFailed)}` });
      return;
    }

    const scenarioName =
      typeof body?.scenario_name === 'string' && body.scenario_name.trim()
        ? body.scenario_name.trim()
        : 'api_failure_scenario';

    const initialTraffic = Object.fromEntries(
      Object.entries(currentStates)
        .filter(([nid]) => topology.nodes.has(nid))
        .map(([nid, ns]) => [nid, ns.traffic_mbps])
    );

    const sim = new FailurePropagationSimulator(topology);
    const result = sim.run(initialTraffic, validNodes, failureRisks, scenarioName);
    lastSimResult = result;
    const connectivity = sim.analyzeConnectivity(validNodes);

    res.json({
      scenario_name: result.scenario_name,
      initial_failures: result.summary.initial_failures ?? 0,
      cascade_failures: result.summary.total_cascade_failures ?? 0,
      total_affected_nodes: result.summary.total_affected_nodes ?? 0,
      peak_failure_ratio: result.peak_failure_ratio,
      estimated_latency_increase_pct: result.summary.estimated_latency_increase_pct ?? 0,
      steps: result.steps.map((s) => ({
        step: s.step,
        time_minutes: s.time_minutes,
        failure_ratio: s.failure_ratio,
        congestion_ratio: s.congestion_ratio,
        newly_failed: s.newly_failed,
        total_traffic_mbps: s.total_traffic_mbps,
      })),
      connectivity_impact: connectivity,
    });
  });

  app.post('/simulate/traffic', (req, res) => {
    const body = req.body as Partial<TrafficSimRequest>;
    const scenarioName =
      typeof body?.scenario_name === 'string' && body.scenario_name.trim()
        ? body.scenario_name.trim()
        : 'api_traffic_scenario';
    const H = Math.max(1, Math.min(120, Number(body?.horizon_minutes ?? 30) || 30));
    const multiplier = clip(Number(body?.traffic_multiplier ?? 1.0) || 1.0, 0.1, 5.0);

    const rng = new SeededRandom(Date.now() & 0xfffffff);
    const initialTraffic = Object.fromEntries(
      Object.entries(currentStates)
        .filter(([nid]) => topology.nodes.has(nid))
        .map(([nid, ns]) => [nid, ns.traffic_mbps])
    );
    const predictedTraffic: Record<string, number[]> = {};

    for (const [nid, traf] of Object.entries(initialTraffic)) {
      const base = traf * multiplier;
      predictedTraffic[nid] = Array.from({ length: H }, () =>
        clip(base + rng.normal(0, 20), 0)
      );
    }

    const sim = new TrafficEvolutionSimulator(topology);
    const result = sim.run(initialTraffic, predictedTraffic, scenarioName);

    res.json({
      scenario_name: result.scenario_name,
      horizon_minutes: result.horizon_minutes,
      max_congestion_ratio: result.summary.max_congestion_ratio ?? 0,
      peak_traffic_mbps: result.summary.peak_total_traffic_mbps ?? 0,
      steps_simulated: result.summary.steps_simulated,
    });
  });

  app.get('/recommend', (_req, res) => {
    const report = recommender.analyze(currentStates, failureRisks, lastSimResult);
    const payload: RecommendResponse = {
      timestamp: new Date().toISOString(),
      num_nodes: report.num_nodes,
      recommendations: report.sorted_recommendations,
      risk_summary: report.risk_summary,
      critical_count: report.critical_actions.length,
    };
    res.json(payload);
  });

  app.get('/topology', (_req, res) => {
    const payload: TopologyResponse = {
      num_nodes: topology.nodes.size,
      num_edges: topology.edges.length,
      nodes: Array.from(topology.nodes.values()),
      edges: topology.edges,
    };
    res.json(payload);
  });

  app.post('/api/live-tick', (_req, res) => {
    res.setHeader('X-Data-Origin', 'simulated');
    res.json(advanceLiveTick());
  });

  app.get('/api/simulation/latest', (_req, res) => {
    if (!lastSimResult) {
      res.json(null);
      return;
    }
    res.json({
      scenario_name: lastSimResult.scenario_name,
      horizon_minutes: lastSimResult.horizon_minutes,
      steps_simulated: lastSimResult.summary.steps_simulated,
      peak_failure_ratio: lastSimResult.peak_failure_ratio,
      cascade_failures: lastSimResult.summary.total_cascade_failures ?? 0,
      peak_congestion_ratio: lastSimResult.summary.peak_congestion_ratio ?? 0,
      estimated_latency_increase_pct:
        lastSimResult.summary.estimated_latency_increase_pct ?? 0,
    });
  });

  // -------------------------------------------------------------------------
  // Multi-Agent AI Endpoints
  // -------------------------------------------------------------------------

  app.get('/api/agents/pipeline', (_req, res) => {
    res.json(getPipelineSnapshot());
  });

  app.get('/api/agents/presets', (_req, res) => {
    res.json(TECH_PRESETS);
  });

  app.get('/api/agents/sample-logs.csv', (_req, res) => {
    const csv = sampleEntriesToCsv(generateSampleEquipmentLogs(42, 48));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="telecom_equipment_logs_sample.csv"');
    res.send(csv);
  });

  app.get('/api/agents/openrainer-fh.csv', (_req, res) => {
    if (!fs.existsSync(EUROPEAN_FH_CSV_PATH)) {
      res.status(404).json({ error: 'Fichier OpenRainER FH introuvable sur le serveur.' });
      return;
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="openrainer_lepida_fh_real.csv"');
    res.send(fs.readFileSync(EUROPEAN_FH_CSV_PATH, 'utf8'));
  });

  const finiteOr = (val: unknown, fallback: number): number => {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  };

  app.get('/api/agents/thresholds', (_req, res) => {
    res.json(activeThresholds);
  });

  app.post('/api/agents/thresholds', (req, res) => {
    const body = req.body as Partial<Record<keyof AnomalyThresholds, unknown>>;
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: 'Objet de seuils invalide.' });
      return;
    }
    const nextPartial: Partial<AnomalyThresholds> = {};
    const keys: (keyof AnomalyThresholds)[] = [
      'rx_delta_risk_db',
      'rx_delta_critique_db',
      'tx_delta_risk_db',
      'tx_delta_critique_db',
      'snr_delta_risk_db',
      'snr_delta_critique_db',
      'snr_abs_risk_db',
      'snr_abs_critique_db',
      'util_risk',
      'util_critique',
      'ber_risk',
      'ber_critique',
      'latency_risk_ms',
      'latency_critique_ms',
      'min_samples_for_categorical',
    ];
    for (const k of keys) {
      if (body[k] !== undefined) {
        const parsed = Number(body[k]);
        if (!Number.isFinite(parsed)) {
          res.status(400).json({ error: `Valeur numérique invalide pour le seuil « ${k} ».` });
          return;
        }
        nextPartial[k] = parsed;
      }
    }
    agent3State = runAnomalyDetectionAgent(agent1State, agent2State, {
      ...activeThresholds,
      ...nextPartial,
    });
    activeThresholds = agent3State.thresholds_used;
    syncNodeStatesFromPipeline();
    res.json({ agent3: agent3State });
  });

  app.post('/api/agents/upload-logs', (req, res) => {
    const body = req.body as {
      content?: string;
      fileName?: string;
      mode?: 'csv' | 'auto';
      horizonMinutes?: number;
      epochs?: number;
    };
    const isCsvMode = body?.mode === 'csv';
    const rawFileName = String(body?.fileName || (isCsvMode ? 'import.csv' : 'upload.log'));
    const content = typeof body?.content === 'string' ? body.content : '';

    if (isCsvMode && !/\.csv$/i.test(rawFileName.trim())) {
      res.status(400).json({
        error: `Extension de fichier non prise en charge (« ${rawFileName} »). Importez un fichier au format .csv.`,
      });
      return;
    }
    if (!content.trim()) {
      res.status(400).json({
        error: isCsvMode ? 'Le fichier CSV est vide.' : 'Contenu du fichier log vide.',
      });
      return;
    }
    if (content.length > 4_800_000) {
      res.status(413).json({ error: 'Fichier trop volumineux (limite 4,5 Mo).' });
      return;
    }

    const parsed = parseEquipmentLogContent(content, rawFileName, { requireCsv: isCsvMode });
    if (parsed.entries.length === 0) {
      res.status(400).json({
        error:
          parsed.warnings[0] ||
          'Aucune entrée valide trouvée. Vérifiez les colonnes (node_id, tx_power_dbm, rx_power_dbm, snr_db, throughput_mbps, ber, latency_ms).',
        warnings: parsed.warnings,
      });
      return;
    }

    rawLogEntries = parsed.entries;
    rawLogContentHint = content.slice(0, 4096);
    const detected = detectLogOrigin(content, rawFileName, parsed.format, rawLogEntries);
    agent1State = runLogTrainingAgent({
      entries: rawLogEntries,
      sourceName: detected.sourceName,
      detectedOriginLabel: detected.originLabel,
      ingestionMethod: isCsvMode ? 'csv_upload' : 'equipment_logs',
      detectedFormat: parsed.format,
      skippedRows: parsed.skippedRows,
      warnings: parsed.warnings,
      horizonMinutes: finiteOr(body?.horizonMinutes, 60),
      epochs: finiteOr(body?.epochs, 28),
    });
    agent2State = runTheoreticalSimAgent(agent2State.active_params, agent1State);
    agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);
    syncNodeStatesFromPipeline();

    res.json(getPipelineSnapshot());
  });

  async function getEquipmentLogsFeedSnapshot(
    query: EquipmentLogsQuery,
    parentSignal?: AbortSignal
  ) {
    const rawApiUrl = process.env.EQUIPMENT_LOGS_API_URL?.trim();
    if (rawApiUrl) {
      const remote = await fetchRemoteEquipmentLogs(rawApiUrl, {
        parentSignal,
        timeoutMs: 5_000,
      });
      if (remote.ok) {
        return filterAndBuildFeedResponse(
          remote.streamEntries,
          {
            state: 'connected',
            live_api_configured: true,
            api_host: remote.displayHost,
            active_source_name: remote.sourceName,
            active_origin_label: remote.originLabel,
            notice:
              remote.warnings.length > 0 ? remote.warnings.join(' · ') : null,
            error: null,
          },
          query
        );
      }
      return filterAndBuildFeedResponse(
        [],
        {
          state: 'error',
          live_api_configured: true,
          api_host: remote.displayHost,
          active_source_name: agent1State.source_name,
          active_origin_label: agent1State.detected_origin_label ?? agent1State.source_name,
          notice: null,
          error: remote.error,
        },
        query
      );
    }

    const localStream = buildStreamEntriesFromLogs(rawLogEntries, {
      sourceName: agent1State.source_name,
      originLabel: agent1State.detected_origin_label ?? agent1State.source_name,
      detectedFormat: agent1State.detected_format,
      rawContentHint: rawLogContentHint,
      fromRemoteApi: false,
    });

    return filterAndBuildFeedResponse(
      localStream,
      {
        state: localStream.length > 0 ? 'local_fallback' : 'empty',
        live_api_configured: false,
        api_host: null,
        active_source_name: agent1State.source_name,
        active_origin_label: agent1State.detected_origin_label ?? agent1State.source_name,
        notice:
          'EQUIPMENT_LOGS_API_URL non configurée : réutilisation automatique des journaux déjà chargés dans l’application (aucun flux NMS/SNMP/Syslog temps réel distant actif).',
        error: null,
      },
      query
    );
  }

  app.get('/api/equipment-logs', async (req, res) => {
    const controller = new AbortController();
    req.on('close', () => controller.abort());
    const query = parseEquipmentLogsQuery(req.query as Record<string, unknown>);
    const snapshot = await getEquipmentLogsFeedSnapshot(query, controller.signal);
    if (res.headersSent) return;
    res.json(snapshot);
  });

  app.get('/api/equipment-logs/stream', async (req, res) => {
    const query = parseEquipmentLogsQuery(req.query as Record<string, unknown>);
    const intervalRaw = Number(req.query.interval_sec);
    const intervalMs =
      (Number.isFinite(intervalRaw) ? Math.max(2, Math.min(60, Math.round(intervalRaw))) : 5) *
      1000;

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    let inFlight = false;
    let activeController: AbortController | null = null;

    const sendSnapshot = async () => {
      if (closed || inFlight) return;
      inFlight = true;
      activeController = new AbortController();
      try {
        const snapshot = await getEquipmentLogsFeedSnapshot(query, activeController.signal);
        if (!closed) {
          res.write(`event: logs\ndata: ${JSON.stringify(snapshot)}\n\n`);
        }
      } catch {
        if (!closed) {
          res.write(
            `event: feed-error\ndata: ${JSON.stringify({ error: 'Erreur interne lors de la lecture des journaux.' })}\n\n`
          );
        }
      } finally {
        activeController = null;
        inFlight = false;
      }
    };

    const timer = setInterval(() => {
      void sendSnapshot();
    }, intervalMs);

    req.on('close', () => {
      closed = true;
      clearInterval(timer);
      activeController?.abort();
    });

    await sendSnapshot();
  });

  app.post('/api/agents/ingest-equipment-logs', async (req, res) => {
    const body = req.body as {
      content?: string;
      horizonMinutes?: number;
      epochs?: number;
    };
    const content = typeof body?.content === 'string' ? body.content : '';
    const rawApiUrl = process.env.EQUIPMENT_LOGS_API_URL?.trim();
    const liveApiConfigured = Boolean(rawApiUrl);

    // Cas 1 : alarmes / logs bruts fournis (syslog, JSON ou CSV)
    if (content.trim()) {
      if (content.length > 4_800_000) {
        res.status(413).json({ error: 'Flux de logs trop volumineux (limite 4,5 Mo).' });
        return;
      }
      const parsed = parseEquipmentLogContent(content, 'flux_alarmes_equipements.log');
      if (parsed.entries.length === 0) {
        res.status(400).json({
          error:
            parsed.warnings[0] ||
            'Aucune alarme ou mesure reconnue dans les logs fournis. Vérifiez la présence d’un identifiant équipement (node_id) et d’au moins une métrique.',
          warnings: parsed.warnings,
        });
        return;
      }

      rawLogEntries = parsed.entries;
      rawLogContentHint = content.slice(0, 4096);
      const detected = detectLogOrigin(
        content,
        'flux_alarmes_equipements',
        parsed.format,
        rawLogEntries
      );
      agent1State = runLogTrainingAgent({
        entries: rawLogEntries,
        sourceName: detected.sourceName,
        detectedOriginLabel: detected.originLabel,
        ingestionMethod: 'equipment_logs',
        detectedFormat: parsed.format,
        skippedRows: parsed.skippedRows,
        warnings: parsed.warnings,
        horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
        epochs: finiteOr(body?.epochs, 28),
      });
      agent2State = runTheoreticalSimAgent(agent2State.active_params, agent1State);
      agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);
      syncNodeStatesFromPipeline();

      res.json({
        ...getPipelineSnapshot(),
        live_alarm_api_configured: liveApiConfigured,
        notice: null,
      });
      return;
    }

    // Cas 2 : aucune saisie manuelle & API distante absente -> réutilisation de l'archive locale
    if (!liveApiConfigured) {
      const archive = loadEuropeanFhEntries();
      if (!archive) {
        res.status(503).json({
          error:
            'Aucune API temps réel d’alarmes/logs d’équipements n’est configurée (variable EQUIPMENT_LOGS_API_URL absente) et aucun fichier local de logs équipements n’a été trouvé sur le serveur.',
          live_alarm_api_configured: false,
        });
        return;
      }

      const rawArchive = fs.readFileSync(EUROPEAN_FH_CSV_PATH, 'utf8');
      const detected = detectLogOrigin(
        rawArchive,
        'openrainer_lepida_fh_real.csv',
        'csv',
        archive.entries
      );
      rawLogEntries = archive.entries;
      rawLogContentHint = rawArchive.slice(0, 4096);
      const notice =
        'Aucun connecteur temps réel NMS/SNMP/Syslog n’est configuré sur le serveur (EQUIPMENT_LOGS_API_URL absente). L’archive locale de logs équipements disponible a été réutilisée automatiquement.';

      agent1State = runLogTrainingAgent({
        entries: rawLogEntries,
        sourceName: EUROPEAN_FH_SOURCE_NAME,
        detectedOriginLabel: `${detected.originLabel} · Archive locale (flux temps réel non configuré)`,
        ingestionMethod: 'equipment_logs',
        detectedFormat: 'csv',
        skippedRows: archive.skippedRows,
        warnings: [notice, ...archive.warnings],
        horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
        epochs: finiteOr(body?.epochs, 28),
      });
      agent2State = runTheoreticalSimAgent(agent2State.active_params, agent1State);
      agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);
      syncNodeStatesFromPipeline();

      res.json({
        ...getPipelineSnapshot(),
        live_alarm_api_configured: false,
        notice,
      });
      return;
    }

    // Cas 3 : EQUIPMENT_LOGS_API_URL configurée -> lecture directe via le service partagé
    const remote = await fetchRemoteEquipmentLogs(rawApiUrl, { timeoutMs: 6_000 });
    if (!remote.ok) {
      res.status(502).json({
        error: remote.error,
        live_alarm_api_configured: true,
      });
      return;
    }

    rawLogEntries = remote.entries;
    rawLogContentHint = '';
    agent1State = runLogTrainingAgent({
      entries: rawLogEntries,
      sourceName: remote.sourceName,
      detectedOriginLabel: remote.originLabel,
      ingestionMethod: 'equipment_logs',
      detectedFormat: remote.format,
      skippedRows: remote.skippedRows,
      warnings: remote.warnings,
      horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
      epochs: finiteOr(body?.epochs, 28),
    });
    agent2State = runTheoreticalSimAgent(agent2State.active_params, agent1State);
    agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);
    syncNodeStatesFromPipeline();

    res.json({
      ...getPipelineSnapshot(),
      live_alarm_api_configured: true,
      notice: `Données récupérées depuis ${remote.displayHost}.`,
    });
  });

  app.post('/api/agents/run-pipeline', (req, res) => {
    const body = req.body as {
      useSample?: boolean;
      useEuropeanFh?: boolean;
      horizonMinutes?: number;
      epochs?: number;
      theoreticalParams?: Partial<TheoreticalParams>;
    };

    if (body?.useEuropeanFh) {
      const eu = loadEuropeanFhEntries();
      if (!eu) {
        res.status(404).json({ error: 'Jeu européen OpenRainER-CML introuvable sur le serveur.' });
        return;
      }
      rawLogEntries = eu.entries;
      agent1State = runLogTrainingAgent({
        entries: rawLogEntries,
        sourceName: EUROPEAN_FH_SOURCE_NAME,
        detectedOriginLabel: 'Archive locale équipements FH — OpenRainER-CML (Lepida S.c.p.A., Italie)',
        ingestionMethod: 'equipment_logs',
        detectedFormat: 'csv',
        skippedRows: eu.skippedRows,
        warnings: eu.warnings,
        horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
        epochs: finiteOr(body?.epochs, 28),
      });
    } else if (body?.useSample) {
      rawLogEntries = generateSampleEquipmentLogs(42, 48);
      agent1State = runLogTrainingAgent({
        entries: rawLogEntries,
        sourceName: 'sample_telecom_logs_fh_dwdm_5g.csv (jeu intégré)',
        detectedOriginLabel: 'Jeu de données interne (non live) — FH, DWDM, 5G NR, mmWave',
        ingestionMethod: 'startup',
        detectedFormat: 'sample',
        horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
        epochs: finiteOr(body?.epochs, 28),
      });
    } else {
      agent1State = runLogTrainingAgent({
        entries: rawLogEntries,
        sourceName: agent1State.source_name,
        detectedOriginLabel: agent1State.detected_origin_label,
        ingestionMethod: agent1State.ingestion_method,
        detectedFormat: agent1State.detected_format,
        skippedRows: agent1State.skipped_rows,
        warnings: agent1State.parse_warnings.filter(
          (w) => !w.startsWith('Score qualité des données :')
        ),
        horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
        epochs: finiteOr(body?.epochs, 28),
      });
    }

    agent2State = runTheoreticalSimAgent(
      body?.theoreticalParams ?? agent2State.active_params,
      agent1State
    );
    agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);
    syncNodeStatesFromPipeline();

    res.json(getPipelineSnapshot());
  });

  app.post('/api/agents/theoretical', (req, res) => {
    const raw = req.body as Partial<Record<keyof TheoreticalParams, unknown>>;
    if (!raw || typeof raw !== 'object') {
      res.status(400).json({ error: 'Paramètres théoriques invalides.' });
      return;
    }
    const sanitized: Partial<TheoreticalParams> = {};
    if (
      raw.tech_preset === 'microwave_18ghz' ||
      raw.tech_preset === 'fiber_dwdm' ||
      raw.tech_preset === 'nr_5g_3500' ||
      raw.tech_preset === 'mmwave_60ghz'
    ) {
      sanitized.tech_preset = raw.tech_preset;
    }
    const numKeys: Exclude<keyof TheoreticalParams, 'tech_preset' | 'modulation'>[] = [
      'frequency_ghz',
      'distance_km',
      'bandwidth_mhz',
      'tx_power_dbm',
      'tx_gain_dbi',
      'rx_gain_dbi',
      'tx_loss_db',
      'rx_loss_db',
      'misc_loss_db',
      'noise_figure_db',
      'rain_rate_mmh',
      'fiber_attenuation_db_per_km',
      'rx_sensitivity_dbm',
      'spectral_efficiency_overhead',
      'utilization_rho',
      'packet_size_bytes',
      'num_channels',
    ];
    for (const k of numKeys) {
      if (raw[k] !== undefined) {
        const val = Number(raw[k]);
        if (!Number.isFinite(val)) {
          res.status(400).json({ error: `Valeur numérique invalide pour « ${k} ».` });
          return;
        }
        sanitized[k] = val;
      }
    }
    if (raw.modulation !== undefined) {
      const mod = Number(raw.modulation);
      if (mod === 4 || mod === 16 || mod === 64 || mod === 256 || mod === 1024) {
        sanitized.modulation = mod;
      }
    }
    agent2State = runTheoreticalSimAgent(sanitized, agent1State);
    agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);
    syncNodeStatesFromPipeline();
    res.json({ agent2: agent2State, agent3: agent3State });
  });

  app.post('/api/agents/ai-brief', async (_req, res) => {
    try {
      const brief = await generateGeminiBrief(agent1State, agent2State, agent3State);
      res.json(brief);
    } catch (err) {
      const e = err as Error & { statusCode?: number };
      const status = e.statusCode ?? 500;
      res.status(status).json({
        error: e.message || 'Erreur lors de la synthèse IA Gemini.',
      });
    }
  });

  // Serve Vite dev middleware in dev (with HMR disabled) or built static dist in prod
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = __dirname.endsWith('dist-server')
      ? path.resolve(__dirname, '../dist')
      : path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Express 5 calls this callback on listen errors too (e.g. EADDRINUSE)
  app.listen(CONFIG.api.port, CONFIG.api.host, (err?: Error) => {
    if (err) {
      const code = (err as NodeJS.ErrnoException).code;
      console.error(
        code === 'EADDRINUSE'
          ? `Port ${CONFIG.api.port} déjà utilisé sur ${CONFIG.api.host} : un autre processus écoute déjà. Arrêtez-le avant de relancer le serveur.`
          : `Impossible d'écouter sur ${CONFIG.api.host}:${CONFIG.api.port} :`,
        code === 'EADDRINUSE' ? '' : err
      );
      process.exit(1);
    }
    console.log(
      `Telecom Predictive Simulation System running at http://${CONFIG.api.host}:${CONFIG.api.port}`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
