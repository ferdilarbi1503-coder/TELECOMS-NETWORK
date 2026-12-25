import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import type {
  Agent1Result,
  Agent2Result,
  Agent3Result,
  AlarmEvent,
  AlarmSeverity,
  AlarmsResponse,
  AnomalyThresholds,
  DashboardResponse,
  EquipmentInventoryResponse,
  KpiResponse,
  KpiSample,
  KpiSeriesSummary,
  EquipmentLogEntry,
  ExcelUploadResponse,
  FailurePredictionResponse,
  SupervisionResponse,
  DecisionsResponse,
  OverviewResponse,
  EnergyResponse,
  SecurityEvent,
  SecurityReport,
  SecurityUploadResponse,
  FullPipelineResult,
  HealthResponse,
  SnmpStatusResponse,
  SyslogRecentMessage,
  SyslogStatusResponse,
  TheoreticalParams,
} from './shared/types.js';
import { loadSnmpConfig } from './server/snmp/snmpConfig.js';
import { loadSyslogConfig } from './server/syslog/syslogConfig.js';
import { DecisionStore } from './server/decisionStore.js';
import { SyslogReceiver, type ReceivedSyslog } from './server/syslog/syslogReceiver.js';
import { SEVERITY_NAMES, syslogToEvents } from './server/syslog/syslogMessage.js';
import { SnmpCollector, applyClear, pushAlarm, type SnmpCycleResult } from './server/snmp/snmpCollector.js';
import { CONFIG } from './server/config.js';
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
import { loadEnv } from './server/loadEnv.js';
import { generateGeminiBrief, isGeminiConfigured } from './server/agents/geminiAgent.js';
import { runFailurePrediction } from './server/agents/failurePredictionAgent.js';
import { failureHorizonH } from './shared/horizon.js';
import { buildRxForecast } from './server/agents/rxForecastReport.js';
import { buildFadeRisk, type NetworkLevels } from './server/agents/fadeRisk.js';
import { runSupervisor } from './server/agents/supervisorAgent.js';
import { runEnergySaving } from './server/agents/energySaving.js';
import { runSecurityAnalysis } from './server/agents/securityAgent.js';
import { parseSecurityLog, sampleSecurityLog, securityEventsFromAlarms } from './server/agents/securityLog.js';
import { buildMeasurements } from './server/reports/measurements.js';
import { buildDashboard, buildMaintenanceWorkbook, type ReportState } from './server/reports/maintenanceReport.js';
import { buildOverview } from './server/reports/overview.js';
import {
  ExcelImportError,
  MAX_EXCEL_BYTES,
  ingestExcelWorkbook,
  isSpreadsheetFileName,
} from './server/agents/excelIngest.js';
import {
  DETECTION_METHOD,
  detectEquipment,
  nodeKey,
  observationsFromEntries,
  restrictToRadio,
  type NodeObservation,
} from './server/agents/equipmentDetection.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = __dirname.endsWith('dist-server') ? path.resolve(__dirname, '..') : __dirname;

// Before anything below reads process.env
loadEnv(PROJECT_ROOT);

// ---------------------------------------------------------------------------
// Multi-Agent Pipeline Initial State
// ---------------------------------------------------------------------------

// Loads the real European FH dataset (OpenRainER-CML / Lepida ScpA) by default
const EUROPEAN_FH_CSV_PATH = path.resolve(
  PROJECT_ROOT,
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
      'Source réelle européenne : OpenRainER-CML (Lepida S.c.p.A., Émilie-Romagne, Italie, DOI 10.5281/zenodo.10593848, du 2022-08-18 07:38 au 2022-08-19 07:13 UTC, dont la tempête du 19). Seuls Tx, Rx, fréquence et distance sont mesurés ; débit, SNR, BER et latence sont absents de la source.',
      ...parsed.warnings,
    ],
    skippedRows: parsed.skippedRows,
  };
}

// Levels of the other links of that network over the same hours: neighbours for the signal-drop risk
const NETWORK_LEVELS_PATH = path.resolve(
  PROJECT_ROOT,
  'data/openrainer_lepida_network.json'
);
let networkLevelsCache: NetworkLevels | null | undefined;

function loadNetworkLevels(): NetworkLevels | null {
  if (networkLevelsCache === undefined) {
    networkLevelsCache = null;
    try {
      if (fs.existsSync(NETWORK_LEVELS_PATH)) networkLevelsCache = JSON.parse(fs.readFileSync(NETWORK_LEVELS_PATH, 'utf8')) as NetworkLevels;
    } catch (err) {
      console.warn(`[fade-risk] Liaisons voisines illisibles : ${(err as Error).message}`);
    }
  }
  return networkLevelsCache;
}

// Alarms derived from the same links' measured RSL (August 2022), see scripts/derive_openrainer_alarms.py
const DEMO_ALARMS_PATH = path.resolve(
  PROJECT_ROOT,
  'data/openrainer_lepida_alarms_2022-08.xlsx'
);
const DEMO_ALARMS_NOTE =
  'Alarmes de démonstration dérivées des mesures RSL réelles OpenRainER (août 2022) par des seuils de type NMS : RSL dégradé ≥ 10 dB (mineure), évanouissement ≥ 20 dB (majeure), RSL ≤ −90 dBm (critique). Ce ne sont pas des alarmes exportées par le NMS de l’opérateur.';

let demoAlarmsCache: { alarms: AlarmEvent[]; observations: NodeObservation[] } | null | undefined;

/** Read once; each caller gets its own copy, since live alarm handling mutates the list. */
function loadDemoAlarms(): { alarms: AlarmEvent[]; observations: NodeObservation[] } | null {
  if (demoAlarmsCache === undefined) {
    demoAlarmsCache = null;
    if (fs.existsSync(DEMO_ALARMS_PATH)) {
      try {
        const r = ingestExcelWorkbook(fs.readFileSync(DEMO_ALARMS_PATH), path.basename(DEMO_ALARMS_PATH));
        if (r.alarms.length) demoAlarmsCache = { alarms: r.alarms, observations: r.observations };
      } catch (err) {
        console.warn(`[startup] Alarmes de démonstration illisibles : ${(err as Error).message}`);
      }
    }
  }
  return demoAlarmsCache
    ? { alarms: demoAlarmsCache.alarms.map((a) => ({ ...a })), observations: demoAlarmsCache.observations }
    : null;
}

const initialEuropeanFh = loadEuropeanFhEntries();
const initialDemoAlarms = initialEuropeanFh ? loadDemoAlarms() : null;
let rawLogEntries: EquipmentLogEntry[] =
  initialEuropeanFh?.entries ?? generateSampleEquipmentLogs(42, 48);
/** Changes with the measurements, alarms or KPIs: what was computed from the previous ones is then stale. */
let datasetVersion = 0;
let rawLogContentHint = initialEuropeanFh
  ? fs.readFileSync(EUROPEAN_FH_CSV_PATH, 'utf8').slice(0, 4096)
  : '';
// What is known about each equipment and its alarms, for the current dataset
let currentObservations: NodeObservation[] = [
  ...observationsFromEntries(rawLogEntries),
  ...(initialDemoAlarms?.observations ?? []),
];
let currentAlarms: AlarmEvent[] = initialDemoAlarms?.alarms ?? [];
// Shown with the alarms wherever they appear while they are the derived demo alarms
let alarmSourceNote: string | null = initialDemoAlarms ? DEMO_ALARMS_NOTE : null;
let currentKpis: KpiSample[] = [];
// Security events read from an injected log (the alarms and traps are read when analysed)
let securityEvents: SecurityEvent[] = [];
let securityLogSource: string | null = null;
let securityLogSynthetic = false;

/**
 * Replace the measurements; alarms, inventory and KPIs belong to the previous dataset unless given.
 * Loading another source stops the SNMP collection, whose data would otherwise mix with it.
 */
function replaceDataset(
  entries: EquipmentLogEntry[],
  extras?: { observations?: NodeObservation[]; alarms?: AlarmEvent[]; kpis?: KpiSample[]; fromSnmp?: boolean }
): string[] | null {
  const observations = extras?.observations ?? observationsFromEntries(entries);
  // Only radio equipment feeds the agents; the rest stays listed as out of scope
  const scoped = restrictToRadio(detectEquipment(observations, extras?.alarms ?? []), entries, extras?.alarms ?? []);
  // Nothing radio in it: keep the current dataset
  if (entries.length > 0 && scoped.entries.length === 0) return null;
  if (!extras?.fromSnmp && snmpCollector?.running) stopSnmp();
  datasetVersion++;
  rawLogContentHint = '';
  currentObservations = observations;
  rawLogEntries = scoped.entries;
  currentAlarms = scoped.alarms;
  alarmSourceNote = null;
  currentKpis = extras?.kpis ?? [];
  // The demonstration security log belongs to the built-in sample only
  if (securityLogSynthetic) {
    securityEvents = [];
    securityLogSource = null;
    securityLogSynthetic = false;
  }
  return scoped.warning ? [scoped.warning] : [];
}

const NOT_RADIO_ERROR =
  'Aucune mesure d’équipement radio dans ces données : tous les équipements reconnus sont hors périmètre (cœur de réseau, transport optique ou routage IP). L’application supervise les faisceaux hertziens et le réseau d’accès radio 2G/3G/4G/5G.';

/** OpenRainER measurements with the alarms derived from them. */
function loadOpenRainerDataset(entries: EquipmentLogEntry[]): string[] {
  const demo = loadDemoAlarms();
  replaceDataset(entries, {
    observations: [...observationsFromEntries(entries), ...(demo?.observations ?? [])],
    alarms: demo?.alarms ?? [],
  });
  rawLogContentHint = fs.readFileSync(EUROPEAN_FH_CSV_PATH, 'utf8').slice(0, 4096);
  if (demo) alarmSourceNote = DEMO_ALARMS_NOTE;
  return demo ? [DEMO_ALARMS_NOTE] : [];
}

/** Alarms of radio equipment only (SNMP traps can come from any device). */
function radioAlarms(): AlarmEvent[] {
  return restrictToRadio(detectEquipment(currentObservations, currentAlarms), [], currentAlarms).alarms;
}

let activeThresholds: AnomalyThresholds = { ...DEFAULT_ANOMALY_THRESHOLDS };
let agent1State: Agent1Result = runLogTrainingAgent({
  entries: rawLogEntries,
  sourceName: initialEuropeanFh
    ? EUROPEAN_FH_SOURCE_NAME
    : 'sample_telecom_logs_radio.csv (jeu intégré)',
  detectedOriginLabel: initialEuropeanFh
    ? 'Archive locale équipements FH — OpenRainER-CML (Lepida S.c.p.A., Italie)' +
      (initialDemoAlarms ? ` · ${initialDemoAlarms.alarms.length} alarme(s) dérivées des mesures` : '')
    : 'Jeu de données interne (non live) — FH, mmWave, TETRA, 2G, 3G, 4G, 5G NR',
  ingestionMethod: 'startup',
  detectedFormat: initialEuropeanFh ? 'csv' : 'sample',
  skippedRows: initialEuropeanFh?.skippedRows ?? 0,
  warnings: [...(initialEuropeanFh?.warnings ?? []), ...(initialDemoAlarms ? [DEMO_ALARMS_NOTE] : [])],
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

function getPipelineSnapshot(): FullPipelineResult {
  return {
    agent1: agent1State,
    agent2: agent2State,
    agent3: agent3State,
  };
}

// ---------------------------------------------------------------------------
// SNMP collection (real time)
// ---------------------------------------------------------------------------

// Holds communities and SNMPv3 keys: kept out of git (see config/snmp.example.json)
const SNMP_CONFIG_PATH = process.env.SNMP_CONFIG?.trim()
  ? path.resolve(process.env.SNMP_CONFIG.trim())
  : path.join(PROJECT_ROOT, 'config', 'snmp.json');

let snmpCollector: SnmpCollector | null = null;
let snmpEntries: EquipmentLogEntry[] = [];
const snmpObservations = new Map<string, NodeObservation>();
let snmpAnalysisRuns = 0;
let snmpLastAnalysisAt: number | null = null;

function stopSnmp(): void {
  snmpCollector?.stop();
}

function onSnmpCycle(result: SnmpCycleResult): void {
  const collector = snmpCollector;
  if (!collector) return;
  if (result.entries.length) {
    snmpEntries.push(...result.entries);
    const max = collector.config.max_measurements;
    if (snmpEntries.length > max) snmpEntries = snmpEntries.slice(-max);
  }
  for (const o of result.observations) snmpObservations.set(nodeKey(o.node_id), { ...o, measurement_rows: 0 });

  const minGap = collector.config.analysis_min_interval_sec * 1000;
  if (snmpEntries.length === 0) return;
  if (snmpLastAnalysisAt !== null && Date.now() - snmpLastAnalysisAt < minGap) return;
  runSnmpAnalysis(collector);
}

function runSnmpAnalysis(collector: SnmpCollector): void {
  const counts = new Map<string, number>();
  for (const e of snmpEntries) counts.set(nodeKey(e.node_id), (counts.get(nodeKey(e.node_id)) ?? 0) + 1);
  const observations = Array.from(snmpObservations.entries(), ([k, o]) => ({ ...o, measurement_rows: counts.get(k) ?? 0 }));

  // Trap alarms are kept: they belong to the same live source
  const scope = replaceDataset([...snmpEntries], { fromSnmp: true, observations, alarms: currentAlarms, kpis: [] });
  snmpLastAnalysisAt = Date.now();
  if (!scope) {
    console.warn(`[snmp] ${NOT_RADIO_ERROR}`);
    return;
  }
  rawLogContentHint = '';
  const cfg = collector.config;
  const versions = Array.from(new Set(cfg.targets.map((t) => `v${t.version}`))).join('/');
  agent1State = runLogTrainingAgent({
    entries: rawLogEntries,
    sourceName: `Collecte SNMP ${versions} — ${counts.size} équipement(s)`,
    detectedOriginLabel:
      `Interrogation SNMP toutes les ${cfg.poll_interval_sec} s` +
      (cfg.traps.enabled ? ` · traps sur UDP ${cfg.traps.port}` : ''),
    ingestionMethod: 'snmp_live',
    detectedFormat: 'snmp',
    skippedRows: 0,
    warnings: [
      'Mesures relevées par SNMP : débit (compteurs IF-MIB), CPU et température (MIB standard) ; niveaux radio uniquement pour les OID constructeur déclarés dans la configuration.',
      ...scope,
    ],
    horizonMinutes: agent1State.horizon_minutes,
    epochs: 28,
  });
  agent2State = runTheoreticalSimAgent(agent2State.active_params, agent1State);
  agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);
  snmpAnalysisRuns++;
  snmpLastAnalysisAt = Date.now();
}

function startSnmp(): { ok: true } | { ok: false; error: string } {
  const { config, error } = loadSnmpConfig(SNMP_CONFIG_PATH);
  if (!config) {
    return {
      ok: false,
      error:
        error ??
        `Aucune configuration SNMP : créez ${SNMP_CONFIG_PATH} à partir de config/snmp.example.json (équipements, communautés, OID constructeur).`,
    };
  }
  if (config.targets.length === 0 && !config.traps.enabled) {
    return { ok: false, error: 'La configuration SNMP ne contient aucun équipement et le récepteur de traps est désactivé.' };
  }
  stopSnmp();
  snmpEntries = [];
  snmpObservations.clear();
  snmpAnalysisRuns = 0;
  snmpLastAnalysisAt = null;
  // Alarms now come from the traps of this collection only
  currentAlarms = [];
  alarmSourceNote = null;
  snmpCollector = new SnmpCollector(config, {
    onCycle: onSnmpCycle,
    onAlarm: (a) => pushAlarm(currentAlarms, a),
    onClear: (c, at) => applyClear(currentAlarms, c, at),
  });
  snmpCollector.start();
  return { ok: true };
}

function snmpStatus(): SnmpStatusResponse {
  if (snmpCollector) {
    return {
      ...snmpCollector.status(SNMP_CONFIG_PATH),
      analysis_runs: snmpAnalysisRuns,
      last_analysis_at: snmpLastAnalysisAt ? new Date(snmpLastAnalysisAt).toISOString() : null,
    };
  }
  const { config, error } = loadSnmpConfig(SNMP_CONFIG_PATH);
  return {
    configured: config !== null,
    config_path: SNMP_CONFIG_PATH,
    config_error: error,
    running: false,
    poll_interval_sec: config?.poll_interval_sec ?? 60,
    started_at: null,
    polls_done: 0,
    measurements_collected: 0,
    analysis_runs: 0,
    last_analysis_at: null,
    targets: [],
    traps: {
      enabled: config?.traps.enabled ?? false,
      listening: false,
      port: config?.traps.port ?? 162,
      received: 0,
      rejected: 0,
      last_error: null,
    },
  };
}

// ---------------------------------------------------------------------------
// Syslog reception (real time)
// ---------------------------------------------------------------------------

// Lists the equipment addresses: kept out of git (see config/syslog.example.json)
const SYSLOG_CONFIG_PATH = process.env.SYSLOG_CONFIG?.trim()
  ? path.resolve(process.env.SYSLOG_CONFIG.trim())
  : path.join(PROJECT_ROOT, 'config', 'syslog.json');
const SYSLOG_RECENT = 50;

// The team's decisions on the proposals: local state, kept out of git
const DECISIONS_FILE = process.env.DECISIONS_FILE?.trim()
  ? path.resolve(process.env.DECISIONS_FILE.trim())
  : path.join(PROJECT_ROOT, 'data', 'decisions.json');

let syslogReceiver: SyslogReceiver | null = null;
// Security events received live; they are real, so they stay when another dataset is loaded
let syslogSecurityEvents: SecurityEvent[] = [];
let syslogRecent: SyslogRecentMessage[] = [];
let syslogAlarmCount = 0;
let syslogSeq = 0;

function onSyslogMessage(m: ReceivedSyslog): void {
  const receiver = syslogReceiver;
  if (!receiver) return;
  const { security, alarm } = syslogToEvents(m, m.node_id, m.source_address, receiver.config.alarm_max_severity, ++syslogSeq);
  if (security) {
    syslogSecurityEvents.push(security);
    if (syslogSecurityEvents.length > receiver.config.max_events) {
      syslogSecurityEvents = syslogSecurityEvents.slice(-receiver.config.max_events);
    }
  }
  // Alarms join the current alarm list, like SNMP traps
  if (alarm) {
    pushAlarm(currentAlarms, alarm);
    syslogAlarmCount++;
  }
  syslogRecent.unshift({
    received_at: new Date().toISOString(),
    node_id: m.node_id,
    source_address: m.source_address,
    severity: m.severity === null ? null : SEVERITY_NAMES[m.severity],
    message: m.message.slice(0, 300),
    kept_as: security ? 'sécurité' : alarm ? 'alarme' : null,
  });
  if (syslogRecent.length > SYSLOG_RECENT) syslogRecent.length = SYSLOG_RECENT;
}

function stopSyslog(): void {
  syslogReceiver?.stop();
}

async function startSyslog(): Promise<{ ok: true } | { ok: false; error: string }> {
  const { config, error } = loadSyslogConfig(SYSLOG_CONFIG_PATH);
  if (!config) {
    return {
      ok: false,
      error:
        error ??
        `Aucune configuration syslog : créez ${SYSLOG_CONFIG_PATH} à partir de config/syslog.example.json (port d’écoute, adresses des équipements autorisés).`,
    };
  }
  stopSyslog();
  syslogRecent = [];
  syslogAlarmCount = 0;
  syslogReceiver = new SyslogReceiver(config, { onMessage: onSyslogMessage });
  await syslogReceiver.start();
  const st = syslogReceiver.status();
  if (!st.udp.listening && !st.tcp.listening) {
    const err = [st.udp.last_error, st.tcp.last_error].filter(Boolean).join(' ');
    stopSyslog();
    return { ok: false, error: err || 'Réception syslog impossible.' };
  }
  return { ok: true };
}

function syslogStatus(): SyslogStatusResponse {
  const r = syslogReceiver;
  const { config, error } = r ? { config: r.config, error: null } : loadSyslogConfig(SYSLOG_CONFIG_PATH);
  const st = r?.status();
  const idle = (enabled: boolean, port: number) => ({ enabled, listening: false, port, last_error: null });
  return {
    configured: config !== null,
    config_path: SYSLOG_CONFIG_PATH,
    config_error: error,
    running: Boolean(r?.running),
    started_at: r?.startedAt ?? null,
    udp: st?.udp ?? idle(config?.udp.enabled ?? true, config?.udp.port ?? 5514),
    tcp: st?.tcp ?? { ...idle(config?.tcp.enabled ?? false, config?.tcp.port ?? 5514), connections: 0 },
    sources: config?.sources.length ?? 0,
    alarm_max_severity: config?.alarm_max_severity ?? 3,
    received: r?.received ?? 0,
    refused: r?.refused ?? 0,
    last_refused_address: r?.lastRefusedAddress ?? null,
    security_events: syslogSecurityEvents.length,
    alarms: syslogAlarmCount,
    recent: syslogRecent,
  };
}

// ---------------------------------------------------------------------------
// Express App
// ---------------------------------------------------------------------------

async function startServer() {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '8mb' }));

  app.get('/health', (_req, res) => {
    const payload: HealthResponse = {
      status: 'ok',
      timestamp: new Date().toISOString(),
      version: '3.0.0',
      components: {
        log_training_agent: 'ready',
        theoretical_agent: 'ready',
        anomaly_agent: 'ready',
        gemini_ai_agent: isGeminiConfigured() ? 'configured' : 'missing_api_key',
      },
    };
    res.json(payload);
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

    const uploadScope = replaceDataset(parsed.entries);
    if (!uploadScope) {
      res.status(422).json({ error: NOT_RADIO_ERROR, warnings: parsed.warnings });
      return;
    }
    rawLogContentHint = content.slice(0, 4096);
    // The same file may also carry security events (logins, configuration changes…)
    const securityInLog = parseSecurityLog(content).events;
    if (securityInLog.length > 0) {
      securityEvents = securityInLog;
      securityLogSource = rawFileName;
      securityLogSynthetic = false;
    }
    const detected = detectLogOrigin(content, rawFileName, parsed.format, rawLogEntries);
    agent1State = runLogTrainingAgent({
      entries: rawLogEntries,
      sourceName: detected.sourceName,
      detectedOriginLabel: detected.originLabel,
      ingestionMethod: isCsvMode ? 'csv_upload' : 'equipment_logs',
      detectedFormat: parsed.format,
      skippedRows: parsed.skippedRows,
      warnings: [...parsed.warnings, ...uploadScope],
      horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
      epochs: finiteOr(body?.epochs, 28),
    });
    agent2State = runTheoreticalSimAgent(agent2State.active_params, agent1State);
    agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);

    res.json(getPipelineSnapshot());
  });

  app.post('/api/agents/upload-excel', (req, res) => {
    const body = req.body as {
      fileName?: string;
      contentBase64?: string;
      horizonMinutes?: number;
      epochs?: number;
    };
    const fileName = String(body?.fileName || 'import.xlsx').trim();
    const b64 = typeof body?.contentBase64 === 'string' ? body.contentBase64 : '';

    if (!isSpreadsheetFileName(fileName)) {
      res.status(400).json({
        error: `Extension non prise en charge (« ${fileName} »). Formats acceptés : .xlsx, .xlsm, .xls, .ods.`,
      });
      return;
    }
    if (!b64) {
      res.status(400).json({ error: 'Le fichier Excel est vide.' });
      return;
    }
    if (b64.length > Math.ceil((MAX_EXCEL_BYTES * 4) / 3) + 4) {
      res.status(413).json({ error: `Fichier Excel trop volumineux (limite ${MAX_EXCEL_BYTES / 1024 / 1024} Mo).` });
      return;
    }

    let result: ReturnType<typeof ingestExcelWorkbook>;
    try {
      result = ingestExcelWorkbook(Buffer.from(b64, 'base64'), fileName);
    } catch (err) {
      if (err instanceof ExcelImportError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }

    const pipelineUpdated = result.entries.length > 0;
    if (pipelineUpdated) {
      replaceDataset(result.entries, {
        observations: result.observations,
        alarms: result.alarms,
        kpis: result.kpis,
      });
      rawLogContentHint = '';
      const detected = detectLogOrigin('', fileName, 'excel', rawLogEntries);
      const extra =
        result.alarms.length > 0 ? ` · ${result.alarms.length} alarme(s)` : '';
      agent1State = runLogTrainingAgent({
        entries: rawLogEntries,
        sourceName: detected.sourceName,
        detectedOriginLabel: `${detected.originLabel}${extra}`,
        ingestionMethod: 'excel_upload',
        detectedFormat: 'excel',
        skippedRows: result.skippedRows,
        warnings: result.report.warnings,
        horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
        epochs: finiteOr(body?.epochs, 28),
      });
      agent2State = runTheoreticalSimAgent(agent2State.active_params, agent1State);
      agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);
    } else {
      // Alarms, inventory or KPIs only: they complete what is already loaded, so that the
      // files of one export (alarms, inventory, KPIs) can be imported one after the other.
      // A new file of the same kind replaces the previous one.
      datasetVersion++;
      if (result.kpis.length > 0) {
        // KPI counts of the replaced KPI file must not add up with the new ones
        currentObservations = currentObservations.filter((o) => !o.kpi_samples);
        currentKpis = result.kpis;
      }
      currentObservations = [...currentObservations, ...result.observations];
      if (result.alarms.length > 0) {
        currentAlarms = result.alarms;
        alarmSourceNote = null;
      }
    }

    const payload: ExcelUploadResponse = {
      ...getPipelineSnapshot(),
      import_report: result.report,
      pipeline_updated: pipelineUpdated,
    };
    res.json(payload);
  });

  app.get('/api/equipment', (_req, res) => {
    const payload: EquipmentInventoryResponse = {
      detection_method: DETECTION_METHOD,
      source_name: agent1State.source_name,
      equipment: detectEquipment(currentObservations, currentAlarms),
    };
    res.json(payload);
  });

  // Last 24 h measured on one equipment, with its usual level and the alert limits
  app.get('/api/measurements', (req, res) => {
    const id = typeof req.query.node_id === 'string' ? req.query.node_id.trim() : '';
    if (!id) {
      res.status(400).json({ error: 'Paramètre « node_id » manquant.' });
      return;
    }
    res.json(buildMeasurements(id, rawLogEntries, agent1State, activeThresholds));
  });

  // SNMP targets and credentials come only from the configuration file, never from the request
  app.get('/api/snmp/status', (_req, res) => {
    res.json(snmpStatus());
  });

  app.post('/api/snmp/start', (_req, res) => {
    const r = startSnmp();
    if (!r.ok) {
      res.status(400).json({ error: r.error, status: snmpStatus() });
      return;
    }
    res.json(snmpStatus());
  });

  app.post('/api/snmp/stop', (_req, res) => {
    stopSnmp();
    res.json(snmpStatus());
  });

  // Port and allowed addresses come only from the configuration file, never from the request
  app.get('/api/syslog/status', (_req, res) => {
    res.json(syslogStatus());
  });

  app.post('/api/syslog/start', async (_req, res) => {
    const r = await startSyslog();
    if (!r.ok) {
      res.status(400).json({ error: r.error, status: syslogStatus() });
      return;
    }
    res.json(syslogStatus());
  });

  app.post('/api/syslog/stop', (_req, res) => {
    stopSyslog();
    res.json(syslogStatus());
  });

  app.get('/api/kpis', (req, res) => {
    const node = typeof req.query.node_id === 'string' ? req.query.node_id.trim().toUpperCase() : '';
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : '';
    const selected = currentKpis.filter(
      (k) => (!node || k.node_id.trim().toUpperCase() === node) && (!name || k.name === name)
    );
    const bySeries = new Map<string, KpiSeriesSummary>();
    for (const k of selected) {
      const key = `${k.node_id.trim().toUpperCase()}|${k.name}`;
      const s = bySeries.get(key);
      if (!s) {
        bySeries.set(key, {
          node_id: k.node_id,
          name: k.name,
          samples: 1,
          first_at: k.timestamp,
          last_at: k.timestamp,
          last_value: k.value,
          min: k.value,
          max: k.value,
        });
        continue;
      }
      s.samples++;
      s.min = Math.min(s.min, k.value);
      s.max = Math.max(s.max, k.value);
      if (k.timestamp < s.first_at) s.first_at = k.timestamp;
      if (k.timestamp >= s.last_at) {
        s.last_at = k.timestamp;
        s.last_value = k.value;
      }
    }
    const payload: KpiResponse = {
      source_name: agent1State.source_name,
      total_samples: currentKpis.length,
      series: Array.from(bySeries.values()).sort(
        (a, b) => a.node_id.localeCompare(b.node_id) || a.name.localeCompare(b.name)
      ),
      ...(node && name
        ? { samples: [...selected].sort((a, b) => a.timestamp.localeCompare(b.timestamp)).slice(-5000) }
        : {}),
    };
    res.json(payload);
  });

  // Imported data does not change between requests: reuse the last model for it
  let predictionCache: { key: string; result: FailurePredictionResponse } | null = null;

  function predictionFor(horizon: number): FailurePredictionResponse {
    const live = Boolean(snmpCollector?.running);
    const last = currentAlarms[currentAlarms.length - 1];
    const key = [
      horizon,
      datasetVersion,
      currentAlarms.length,
      currentAlarms.filter((a) => a.active).length,
      last?.id ?? '',
      currentObservations.length,
      alarmSourceNote ? 'derived' : '',
    ].join('|');
    if (!live && predictionCache?.key === key) return predictionCache.result;
    const computed = runFailurePrediction(live ? radioAlarms() : currentAlarms, {
      horizonHours: horizon,
      knownNodes: currentObservations.map((o) => o.node_id),
      now: live ? new Date() : undefined,
    });
    const result = alarmSourceNote ? { ...computed, notes: [alarmSourceNote, ...computed.notes] } : computed;
    if (!live) predictionCache = { key, result };
    return result;
  }

  // Without an explicit horizon, everything follows the one chosen in the application
  const horizonOf = (raw: unknown): number => {
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(72, Math.max(1, Math.round(n))) : failureHorizonH(agent1State.horizon_minutes);
  };

  app.get('/api/prediction', (req, res) => {
    res.json(predictionFor(horizonOf(req.query.horizon_h)));
  });

  // Received-level forecasts, with the past forecasts next to what was then measured
  app.get('/api/forecast', (req, res) => {
    const asked = Number(req.query.horizon_min);
    const horizon = req.query.horizon_min !== undefined && Number.isFinite(asked) ? asked : agent1State.horizon_minutes;
    const node = typeof req.query.node === 'string' ? req.query.node : undefined;
    res.json(
      buildRxForecast(agent1State.source_name, rawLogEntries, horizon, node, {
        risk_db: activeThresholds.rx_delta_risk_db,
        critique_db: activeThresholds.rx_delta_critique_db,
      })
    );
  });

  // Risk that a calm link loses signal, from the links around it; `at` replays a past time
  app.get('/api/fade-risk', (req, res) => {
    const asked = Number(req.query.horizon_min);
    const horizon = req.query.horizon_min !== undefined && Number.isFinite(asked) ? asked : agent1State.horizon_minutes;
    const at = typeof req.query.at === 'string' ? Date.parse(req.query.at) : NaN;
    res.json(buildFadeRisk(agent1State.source_name, rawLogEntries, horizon, loadNetworkLevels(), Number.isFinite(at) ? at : undefined));
  });

  const supervisionFor = (horizon: number): SupervisionResponse => {
    // Optional: distance under which two sites are neighbours (default 10 km)
    const radius = Number(process.env.NEIGHBOUR_RADIUS_KM);
    return runSupervisor({
      sourceName: agent1State.source_name,
      entries: rawLogEntries,
      agent1: agent1State,
      agent3: agent3State,
      alarms: radioAlarms(),
      prediction: predictionFor(horizon),
      equipment: detectEquipment(currentObservations, currentAlarms),
      neighbourRadiusKm: Number.isFinite(radius) && radius > 0 ? radius : undefined,
    });
  };

  app.get('/api/supervision', (req, res) => {
    res.json(supervisionFor(horizonOf(req.query.horizon_h)));
  });

  // Team decisions on energy and security proposals, kept in a local file: nothing is applied to the equipment
  const decisionStore = new DecisionStore(DECISIONS_FILE);
  decisionStore.load();
  if (decisionStore.lastError) console.warn(`[décisions] ${decisionStore.lastError}`);
  const teamDecisions = decisionStore.decisions;

  const energyFor = (horizon: number, sup: SupervisionResponse = supervisionFor(horizon)): EnergyResponse =>
    runEnergySaving({
      sourceName: agent1State.source_name,
      entries: rawLogEntries,
      supervision: sup,
      decisions: teamDecisions,
    });

  app.get('/api/energy', (req, res) => {
    res.json(energyFor(horizonOf(req.query.horizon_h)));
  });

  const securityReport = (horizon: number, sup: SupervisionResponse = supervisionFor(horizon)): SecurityReport =>
    runSecurityAnalysis({
      sourceName: agent1State.source_name,
      events: [...securityEvents, ...syslogSecurityEvents, ...securityEventsFromAlarms(radioAlarms())],
      logSource: securityLogSource,
      logSynthetic: securityLogSynthetic,
      syslogRunning: Boolean(syslogReceiver?.running),
      entries: rawLogEntries,
      supervision: sup,
      decisions: teamDecisions,
    });

  app.get('/api/security', (req, res) => {
    res.json(securityReport(horizonOf(req.query.horizon_h)));
  });

  // Inject a security log (syslog RFC 3164 / 5424, ISO-dated lines, or CSV time / host / message)
  app.post('/api/security/upload', (req, res) => {
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    const fileName = String(req.body?.fileName || 'journal.log').slice(0, 200);
    const append = req.body?.mode === 'append';
    if (!content.trim()) {
      res.status(400).json({ error: 'Journal vide.' });
      return;
    }
    if (content.length > 4_800_000) {
      res.status(413).json({ error: 'Fichier trop volumineux (limite 4,5 Mo).' });
      return;
    }
    const parsed = parseSecurityLog(content);
    if (parsed.events.length === 0) {
      res.status(400).json({
        error: 'Aucun événement de sécurité reconnu (connexions, changements de configuration, redémarrages, accès au site, SNMP refusé).',
        warnings: parsed.warnings,
      });
      return;
    }
    const keep = append && !securityLogSynthetic ? securityEvents : [];
    securityEvents = [...keep, ...parsed.events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    securityLogSource = append && keep.length > 0 && securityLogSource ? `${securityLogSource} + ${fileName}` : fileName;
    securityLogSynthetic = false;
    const payload: SecurityUploadResponse = {
      accepted: parsed.events.length,
      skipped: parsed.skipped,
      log_source: securityLogSource,
      warnings: parsed.warnings,
    };
    res.json(payload);
  });

  // One decision store for energy and security proposals (their ids never collide)
  app.post(['/api/energy/decision', '/api/security/decision'], (req, res) => {
    const id = typeof req.body?.id === 'string' ? req.body.id.trim().slice(0, 300) : '';
    const status = req.body?.status;
    const comment = typeof req.body?.comment === 'string' ? req.body.comment.trim().slice(0, 500) : '';
    if (!id) {
      res.status(400).json({ error: 'Identifiant de recommandation manquant.' });
      return;
    }
    if (status !== null && status !== 'validée' && status !== 'rejetée') {
      res.status(400).json({ error: 'Décision attendue : « validée », « rejetée » ou null pour annuler.' });
      return;
    }
    const decision = decisionStore.set(id, status, comment);
    // A write failure keeps the decision in memory; the warning tells the team it will not survive a restart
    res.json({ id, decision, saved: decisionStore.lastError === null, warning: decisionStore.lastError });
  });

  // Where the decisions are kept, and their history (most recent first)
  app.get('/api/decisions', (req, res) => {
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(10_000, Math.round(limitRaw))) : 200;
    const payload: DecisionsResponse = {
      file: decisionStore.filePath,
      decisions: decisionStore.decisions.size,
      history_length: decisionStore.historyLength,
      last_error: decisionStore.lastError,
      set_aside: decisionStore.setAside,
      history: decisionStore.recentHistory(limit),
    };
    res.json(payload);
  });

  const reportState = (horizon: number): ReportState => ({
    sourceName: agent1State.source_name,
    alarms: radioAlarms(),
    equipment: detectEquipment(currentObservations, currentAlarms),
    agent3: agent3State,
    prediction: predictionFor(horizon),
    alarmSourceNote,
  });

  // The Excel report also carries the energy and security results with the team's decisions
  const fullReportState = (horizon: number): ReportState => {
    const sup = supervisionFor(horizon);
    return {
      ...reportState(horizon),
      energy: energyFor(horizon, sup),
      security: securityReport(horizon, sup),
    };
  };

  // What waits for a decision in the energy and security modules, and the live collection state
  app.get('/api/overview', (req, res) => {
    const horizon = horizonOf(req.query.horizon_h);
    const sup = supervisionFor(horizon);
    const payload: OverviewResponse = buildOverview({
      sourceName: agent1State.source_name,
      energy: energyFor(horizon, sup),
      security: securityReport(horizon, sup),
      snmp: snmpStatus(),
      syslog: syslogStatus(),
    });
    res.json(payload);
  });

  app.get('/api/dashboard', (req, res) => {
    const payload: DashboardResponse = buildDashboard(reportState(horizonOf(req.query.horizon_h)));
    res.json(payload);
  });

  app.get('/api/report/maintenance.xlsx', (req, res) => {
    const horizon = horizonOf(req.query.horizon_h);
    const buffer = buildMaintenanceWorkbook(fullReportState(horizon));
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="rapport_maintenance_${stamp}.xlsx"`);
    res.send(buffer);
  });

  app.get('/api/alarms', (req, res) => {
    const node = typeof req.query.node_id === 'string' ? req.query.node_id.trim().toUpperCase() : '';
    const activeOnly = req.query.active === '1' || req.query.active === 'true';
    const limitRaw = Number(req.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(5000, Math.round(limitRaw))) : 500;

    const by_severity: Record<AlarmSeverity, number> = { critical: 0, major: 0, minor: 0, warning: 0, info: 0 };
    for (const a of currentAlarms) by_severity[a.severity]++;
    const filtered = currentAlarms.filter(
      (a) => (!node || a.node_id.trim().toUpperCase() === node) && (!activeOnly || a.active)
    );
    const payload: AlarmsResponse = {
      source_name: agent1State.source_name,
      source_note: alarmSourceNote,
      total: currentAlarms.length,
      active: currentAlarms.filter((a) => a.active).length,
      by_severity,
      // Most recent first
      alarms: filtered.slice(-limit).reverse(),
    };
    res.json(payload);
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

      const liveScope = replaceDataset(parsed.entries);
      if (!liveScope) {
        res.status(422).json({ error: NOT_RADIO_ERROR, warnings: parsed.warnings });
        return;
      }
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
        warnings: [...parsed.warnings, ...liveScope],
        horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
        epochs: finiteOr(body?.epochs, 28),
      });
      agent2State = runTheoreticalSimAgent(agent2State.active_params, agent1State);
      agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);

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
      const demoNotes = loadOpenRainerDataset(archive.entries);
      const notice =
        'Aucun connecteur temps réel NMS/SNMP/Syslog n’est configuré sur le serveur (EQUIPMENT_LOGS_API_URL absente). L’archive locale de logs équipements disponible a été réutilisée automatiquement.';

      agent1State = runLogTrainingAgent({
        entries: rawLogEntries,
        sourceName: EUROPEAN_FH_SOURCE_NAME,
        detectedOriginLabel: `${detected.originLabel} · Archive locale (flux temps réel non configuré)`,
        ingestionMethod: 'equipment_logs',
        detectedFormat: 'csv',
        skippedRows: archive.skippedRows,
        warnings: [notice, ...archive.warnings, ...demoNotes],
        horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
        epochs: finiteOr(body?.epochs, 28),
      });
      agent2State = runTheoreticalSimAgent(agent2State.active_params, agent1State);
      agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);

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

    const remoteScope = replaceDataset(remote.entries);
    if (!remoteScope) {
      res.status(422).json({ error: NOT_RADIO_ERROR, live_alarm_api_configured: true });
      return;
    }
    rawLogContentHint = '';
    agent1State = runLogTrainingAgent({
      entries: rawLogEntries,
      sourceName: remote.sourceName,
      detectedOriginLabel: remote.originLabel,
      ingestionMethod: 'equipment_logs',
      detectedFormat: remote.format,
      skippedRows: remote.skippedRows,
      warnings: [...remote.warnings, ...remoteScope],
      horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
      epochs: finiteOr(body?.epochs, 28),
    });
    agent2State = runTheoreticalSimAgent(agent2State.active_params, agent1State);
    agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);

    res.json({
      ...getPipelineSnapshot(),
      live_alarm_api_configured: true,
      notice: `Données récupérées depuis ${remote.displayHost}.`,
    });
  });

  const MAX_CHANNELS = 10_000;

  /** Known, numeric link parameters only. */
  function readTheoreticalParams(value: unknown): { params: Partial<TheoreticalParams> } | { error: string } {
    if (!value || typeof value !== 'object') return { error: 'Paramètres théoriques invalides.' };
    const raw = value as Partial<Record<keyof TheoreticalParams, unknown>>;
    const sanitized: Partial<TheoreticalParams> = {};
    if (typeof raw.tech_preset === 'string' && Object.hasOwn(TECH_PRESETS, raw.tech_preset)) {
      sanitized.tech_preset = raw.tech_preset as TheoreticalParams['tech_preset'];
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
          return { error: `Valeur numérique invalide pour « ${k} ».` };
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
    // Erlang-B is computed channel by channel: an unbounded count would block the server
    if (sanitized.num_channels !== undefined) sanitized.num_channels = Math.min(MAX_CHANNELS, Math.max(1, sanitized.num_channels));
    return { params: sanitized };
  }

  app.post('/api/agents/run-pipeline', (req, res) => {
    const body = req.body as {
      useSample?: boolean;
      useEuropeanFh?: boolean;
      horizonMinutes?: number;
      epochs?: number;
      theoreticalParams?: unknown;
    };
    const theoretical = body?.theoreticalParams === undefined ? null : readTheoreticalParams(body.theoreticalParams);
    if (theoretical && 'error' in theoretical) {
      res.status(400).json({ error: theoretical.error });
      return;
    }

    if (body?.useEuropeanFh) {
      const eu = loadEuropeanFhEntries();
      if (!eu) {
        res.status(404).json({ error: 'Jeu européen OpenRainER-CML introuvable sur le serveur.' });
        return;
      }
      const demoNotes = loadOpenRainerDataset(eu.entries);
      agent1State = runLogTrainingAgent({
        entries: rawLogEntries,
        sourceName: EUROPEAN_FH_SOURCE_NAME,
        detectedOriginLabel:
          'Archive locale équipements FH — OpenRainER-CML (Lepida S.c.p.A., Italie)' +
          (currentAlarms.length ? ` · ${currentAlarms.length} alarme(s) dérivées des mesures` : ''),
        ingestionMethod: 'equipment_logs',
        detectedFormat: 'csv',
        skippedRows: eu.skippedRows,
        warnings: [...eu.warnings, ...demoNotes],
        horizonMinutes: finiteOr(body?.horizonMinutes, agent1State.horizon_minutes),
        epochs: finiteOr(body?.epochs, 28),
      });
    } else if (body?.useSample) {
      replaceDataset(generateSampleEquipmentLogs(42, 48));
      securityEvents = parseSecurityLog(sampleSecurityLog(rawLogEntries[rawLogEntries.length - 1].timestamp)).events;
      securityLogSource = 'journal_securite_demo.log (généré)';
      securityLogSynthetic = true;
      agent1State = runLogTrainingAgent({
        entries: rawLogEntries,
        sourceName: 'sample_telecom_logs_radio.csv (jeu intégré)',
        detectedOriginLabel: 'Jeu de données interne (non live) — FH, mmWave, TETRA, 2G, 3G, 4G, 5G NR',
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
      theoretical?.params ?? agent2State.active_params,
      agent1State
    );
    agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);

    res.json(getPipelineSnapshot());
  });

  app.post('/api/agents/theoretical', (req, res) => {
    const read = readTheoreticalParams(req.body);
    if ('error' in read) {
      res.status(400).json({ error: read.error });
      return;
    }
    agent2State = runTheoreticalSimAgent(read.params, agent1State);
    agent3State = runAnomalyDetectionAgent(agent1State, agent2State, activeThresholds);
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
        error: e.message || 'Erreur lors de la synthèse IA.',
      });
    }
  });

  // Unknown API routes must fail loudly instead of falling through to the SPA page
  app.use('/api', (req, res) => {
    res.status(404).json({ error: `Route API inconnue : ${req.method} ${req.originalUrl}` });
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
    const distDir = path.join(PROJECT_ROOT, 'dist');
    app.use(express.static(distDir));
    // SPA fallback for page navigations only; any other method gets a JSON 404
    app.use((req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.status(404).json({ error: `Route inconnue : ${req.method} ${req.originalUrl}` });
        return;
      }
      // A missing file is an error, not the application page
      if (path.extname(req.path)) {
        res.status(404).type('text/plain').send('Fichier introuvable.');
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Errors as JSON: the application reads the « error » field of every answer
  app.use((err: Error & { status?: number }, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) console.error(`[api] ${req.method} ${req.path} :`, err);
    res.status(status).json({
      error:
        status === 413
          ? 'Données trop volumineuses (limite 8 Mo par envoi).'
          : status === 400
            ? 'Requête illisible : format JSON attendu.'
            : status > 400 && status < 500
              ? 'Requête refusée.'
              : 'Erreur interne du serveur.',
    });
  });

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
    if (process.env.SNMP_AUTOSTART === '1') {
      const r = startSnmp();
      console.log(r.ok ? `Collecte SNMP démarrée (${SNMP_CONFIG_PATH}).` : `Collecte SNMP non démarrée : ${r.error}`);
    }
    if (process.env.SYSLOG_AUTOSTART === '1') {
      void startSyslog().then((r) =>
        console.log(r.ok ? `Réception syslog démarrée (${SYSLOG_CONFIG_PATH}).` : `Réception syslog non démarrée : ${r.error}`)
      );
    }
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
