import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, FileText, RefreshCw, ScrollText, Upload } from 'lucide-react';
import type {
  AnomalyThresholds,
  FailureSimResponse,
  FullPipelineResult,
  GeminiAgentBrief,
  HealthLevel,
  TheoreticalParams,
  TopologyResponse,
  TrafficSimResponse,
} from '../shared/types';
import {
  Agent1LogsView,
  buildCsvInjectionFeedback,
  type InjectionFeedback,
} from './components/Agent1LogsView';
import { Agent2TheoreticalView } from './components/Agent2TheoreticalView';
import { Agent3AnomaliesView } from './components/Agent3AnomaliesView';
import { TopologySvgGraph } from './components/Charts';
import { FinalReportModal } from './components/FinalReportModal';
import { EquipmentLogsModal } from './components/EquipmentLogsModal';
import { stripBom, validateCsvClient } from './utils/csvValidation';

type TabId = 'overview' | 'agent1' | 'agent2' | 'agent3' | 'topology';

const NAV_ITEMS: { id: TabId; label: string }[] = [
  { id: 'overview', label: "Vue d'ensemble" },
  { id: 'agent1', label: 'Agent Logs & IA' },
  { id: 'agent2', label: 'Simulation Théorique' },
  { id: 'agent3', label: 'Détection & Alertes' },
  { id: 'topology', label: 'Topologie' },
];

function statusStyle(level: HealthLevel): { label: string; glyph: string; textClass: string } {
  if (level === 'critique') {
    return { label: 'Critique', glyph: '■', textClass: 'text-red-700 font-semibold' };
  }
  if (level === 'risk') {
    return { label: 'Risk', glyph: '▲', textClass: 'text-amber-700 font-semibold' };
  }
  return { label: 'Normal', glyph: '●', textClass: 'text-emerald-700 font-medium' };
}

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('overview');
  const [pipeline, setPipeline] = useState<FullPipelineResult | null>(null);
  const [topology, setTopology] = useState<TopologyResponse | null>(null);
  const [selectedTopoNode, setSelectedTopoNode] = useState<string>('');
  const [failureSim, setFailureSim] = useState<FailureSimResponse | null>(null);
  const [trafficSim, setTrafficSim] = useState<TrafficSimResponse | null>(null);
  const [trafficMult, setTrafficMult] = useState<number>(1.3);
  const [aiBrief, setAiBrief] = useState<GeminiAgentBrief | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState<boolean>(false);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [showReport, setShowReport] = useState<boolean>(false);
  const [showLogsModal, setShowLogsModal] = useState<boolean>(false);
  const [headerCsvFeedback, setHeaderCsvFeedback] = useState<InjectionFeedback | null>(null);
  const headerFileRef = useRef<HTMLInputElement>(null);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    try {
      const [pipeRes, topoRes] = await Promise.all([
        fetch('/api/agents/pipeline'),
        fetch('/topology'),
      ]);
      if (!pipeRes.ok) throw new Error('Impossible de charger le pipeline multi-agents');
      const pipeData: FullPipelineResult = await pipeRes.json();
      setPipeline(pipeData);
      if (topoRes.ok) {
        const topoData: TopologyResponse = await topoRes.json();
        setTopology(topoData);
        setSelectedTopoNode((prev) => prev || topoData.nodes[0]?.node_id || '');
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur réseau');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadInitial();
  }, [loadInitial]);

  const handleRunFullPipeline = async () => {
    setIsBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/agents/run-pipeline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!res.ok) throw new Error('Échec de l’exécution du pipeline');
      const data: FullPipelineResult = await res.json();
      setPipeline(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur pipeline');
    } finally {
      setIsBusy(false);
    }
  };

  const handleUploadCsv = async (payload: {
    content: string;
    fileName: string;
    horizonMinutes: number;
    epochs: number;
  }): Promise<{ ok: true; data: FullPipelineResult } | { ok: false; error: string }> => {
    setIsBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/agents/upload-logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, mode: 'csv' }),
      });
      const data = await res.json();
      if (!res.ok) {
        const msg = data.error || 'Échec de validation du fichier CSV.';
        return { ok: false, error: msg };
      }
      setPipeline(data as FullPipelineResult);
      return { ok: true, data: data as FullPipelineResult };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erreur import CSV.';
      return { ok: false, error: msg };
    } finally {
      setIsBusy(false);
    }
  };

  const handleHeaderCsvPick = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setActiveTab('agent1');
    try {
      const content = stripBom(await file.text());
      const validation = validateCsvClient(file, content);
      if (!validation.ok) {
        setHeaderCsvFeedback({
          type: 'error',
          title: 'Import CSV refusé',
          details: [validation.error],
        });
        return;
      }
      const res = await handleUploadCsv({
        content,
        fileName: file.name,
        horizonMinutes: pipeline?.agent1.horizon_minutes ?? 60,
        epochs: Math.max(20, pipeline?.agent1.training.epochs.length ?? 28),
      });
      if (!res.ok) {
        setHeaderCsvFeedback({
          type: 'error',
          title: 'Échec de l’import CSV',
          details: [res.error],
        });
        return;
      }
      setHeaderCsvFeedback(buildCsvInjectionFeedback(res.data.agent1));
    } catch {
      setHeaderCsvFeedback({
        type: 'error',
        title: 'Erreur de lecture du fichier',
        details: [`Impossible de lire « ${file.name} ». Vérifiez que le fichier est un CSV UTF-8 valide.`],
      });
    } finally {
      if (headerFileRef.current) headerFileRef.current.value = '';
    }
  };

  const handleIngestEquipmentLogs = async (payload: {
    content?: string;
    horizonMinutes: number;
    epochs: number;
  }): Promise<
    | {
        ok: true;
        data: FullPipelineResult;
        notice: string | null;
        liveAlarmApiConfigured: boolean;
      }
    | { ok: false; error: string }
  > => {
    setIsBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/agents/ingest-equipment-logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        const msg = data.error || 'Échec de l’injection des alarmes et logs d’équipements.';
        return { ok: false, error: msg };
      }
      const nextPipeline: FullPipelineResult = {
        agent1: data.agent1,
        agent2: data.agent2,
        agent3: data.agent3,
      };
      setPipeline(nextPipeline);
      return {
        ok: true,
        data: nextPipeline,
        notice: typeof data.notice === 'string' ? data.notice : null,
        liveAlarmApiConfigured: Boolean(data.live_alarm_api_configured),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erreur injection logs d’équipements.';
      return { ok: false, error: msg };
    } finally {
      setIsBusy(false);
    }
  };

  const handleRetrain = async (horizonMinutes: number, epochs: number) => {
    setIsBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/agents/run-pipeline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ horizonMinutes, epochs }),
      });
      if (!res.ok) throw new Error('Échec du ré-entraînement');
      setPipeline(await res.json());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur ré-entraînement');
    } finally {
      setIsBusy(false);
    }
  };

  const handleSimulateTheoretical = async (params: TheoreticalParams) => {
    setIsBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/agents/theoretical', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
      if (!res.ok) throw new Error('Échec de la simulation théorique');
      const data: Pick<FullPipelineResult, 'agent2' | 'agent3'> = await res.json();
      setPipeline((prev) => (prev ? { ...prev, ...data } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur simulation théorique');
    } finally {
      setIsBusy(false);
    }
  };

  const handleUpdateThresholds = async (thresholds: Partial<AnomalyThresholds>) => {
    setIsBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/agents/thresholds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(thresholds),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Échec de la mise à jour des seuils');
      setPipeline((prev) => (prev ? { ...prev, agent3: data.agent3 } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur seuils');
    } finally {
      setIsBusy(false);
    }
  };

  const handleGenerateAiBrief = async () => {
    setAiLoading(true);
    setAiError(null);
    try {
      const res = await fetch('/api/agents/ai-brief', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Synthèse IA indisponible');
      }
      setAiBrief(data as GeminiAgentBrief);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Erreur Gemini IA');
    } finally {
      setAiLoading(false);
    }
  };

  const runTopologyFailureSim = async () => {
    if (!selectedTopoNode) return;
    setError(null);
    try {
      const res = await fetch('/simulate/failure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          failed_nodes: [selectedTopoNode],
          scenario_name: `cascade_${selectedTopoNode}`,
        }),
      });
      if (!res.ok) throw new Error('Simulation de panne impossible');
      setFailureSim(await res.json());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur simulation');
    }
  };

  const runTopologyTrafficSim = async () => {
    setError(null);
    try {
      const res = await fetch('/simulate/traffic', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scenario_name: `charge_${trafficMult.toFixed(1)}x`,
          horizon_minutes: 30,
          traffic_multiplier: trafficMult,
        }),
      });
      if (!res.ok) throw new Error('Simulation trafic impossible');
      setTrafficSim(await res.json());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur simulation');
    }
  };

  const topoStatusMap = useMemo(() => {
    const map: Record<string, HealthLevel> = {};
    if (topology && pipeline) {
      topology.nodes.forEach((n, idx) => {
        const mapped = pipeline.agent3.assessments[idx % pipeline.agent3.assessments.length];
        map[n.node_id] = mapped?.status ?? 'normal';
      });
    }
    return map;
  }, [topology, pipeline]);

  const isModalOpen = Boolean((showReport && pipeline) || showLogsModal);

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Strict 3-zone Top Bar Contract */}
      <header
        className={`bg-white border-b border-slate-200 px-6 py-3.5 flex items-center justify-between gap-8 sticky top-0 z-20 ${
          isModalOpen ? 'print-hide' : ''
        }`}
      >
        <button
          type="button"
          onClick={() => setActiveTab('overview')}
          className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 cursor-pointer"
        >
          TelecomSim IA
        </button>

        <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer pb-0.5 ${
                activeTab === item.id
                  ? 'text-slate-900 border-b-2 border-blue-700'
                  : 'hover:text-slate-900 border-b-2 border-transparent'
              }`}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="shrink-0 flex items-center gap-2">
          <label
            htmlFor="header-csv-file-input"
            title="Choisir un fichier CSV et injecter pour la prédiction"
            aria-label="Choisir un fichier CSV et injecter pour la prédiction"
            className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap shrink-0 transition-colors select-none ${
              isBusy || loading ? 'opacity-50 pointer-events-none' : 'cursor-pointer'
            }`}
          >
            <input
              id="header-csv-file-input"
              ref={headerFileRef}
              type="file"
              accept=".csv,text/csv,application/vnd.ms-excel"
              disabled={isBusy || loading}
              onChange={(e) => handleHeaderCsvPick(e.target.files?.[0])}
              className="sr-only"
            />
            <Upload className="w-3.5 h-3.5 text-blue-700" />
            <span className="hidden xl:inline">Importer CSV</span>
          </label>
          <button
            type="button"
            onClick={() => setShowLogsModal(true)}
            title="Journaux d’équipements en temps réel"
            aria-label="Journaux d’équipements en temps réel"
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            <ScrollText className="w-3.5 h-3.5 text-blue-700" />
            <span className="hidden lg:inline">Journaux</span>
          </button>
          <button
            type="button"
            disabled={!pipeline}
            onClick={() => setShowReport(true)}
            title="Générer le rapport final"
            aria-label="Générer le rapport final"
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            <FileText className="w-3.5 h-3.5 text-blue-700" />
            <span className="hidden sm:inline">Rapport final</span>
          </button>
          <button
            type="button"
            disabled={isBusy || loading}
            onClick={handleRunFullPipeline}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
            Exécuter le pipeline
          </button>
        </div>
      </header>

      {/* Mobile Tab Row */}
      <div
        className={`md:hidden bg-white border-b border-slate-200 px-4 py-2 overflow-x-auto flex items-center gap-4 text-xs font-medium ${
          isModalOpen ? 'print-hide' : ''
        }`}
      >
        {NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setActiveTab(item.id)}
            className={`whitespace-nowrap shrink-0 pb-1 ${
              activeTab === item.id
                ? 'text-blue-700 border-b-2 border-blue-700'
                : 'text-slate-600'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Main Content */}
      <main
        className={`flex-1 max-w-[1360px] w-full mx-auto px-6 py-6 space-y-6 ${
          isModalOpen ? 'print-hide' : ''
        }`}
      >
        {error && (
          <div className="bg-red-50 border border-red-200 text-red-800 rounded-md px-4 py-2.5 text-xs">
            {error}
          </div>
        )}

        {loading && !pipeline && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[1, 2, 3].map((k) => (
              <div
                key={k}
                className="h-36 bg-white border border-slate-200 rounded-lg animate-pulse"
              />
            ))}
          </div>
        )}

        {pipeline && activeTab === 'overview' && (
          <div className="space-y-6">
            {/* Hero Title */}
            <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-4">
              <div className="max-w-4xl">
                <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
                  PREDICTION &amp; DETECTION D&apos;ANOMALIE DES RESEAUX TELECOMS
                </h1>
              </div>
              <div className="text-right">
                <div className="text-xs text-slate-500">État global du réseau</div>
                <div className={`text-lg ${statusStyle(pipeline.agent3.global_status).textClass}`}>
                  {statusStyle(pipeline.agent3.global_status).glyph}{' '}
                  {statusStyle(pipeline.agent3.global_status).label}
                </div>
              </div>
            </div>

            {/* 3-Agent Pipeline Architecture Cards */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
              <button
                type="button"
                onClick={() => setActiveTab('agent1')}
                className="text-left bg-white border border-slate-200 rounded-lg p-5 hover:border-slate-300 transition-colors cursor-pointer space-y-3"
              >
                <div className="flex items-center justify-between text-xs text-slate-500">
                  <span>01. Agent Logs & Prédiction IA</span>
                  <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                </div>
                <div className="text-2xl font-mono font-semibold text-slate-900">
                  {pipeline.agent1.total_rows_parsed}{' '}
                  <span className="text-xs font-normal text-slate-500">lignes parsées</span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {pipeline.agent1.node_count} équipements analysés · Qualité{' '}
                  <span className="font-mono">
                    {pipeline.agent1.data_quality.overall_score_pct.toFixed(0)}%
                  </span>{' '}
                  · RMSE{' '}
                  <span className="font-mono">
                    {pipeline.agent1.training.rmse_mbps !== null
                      ? `${pipeline.agent1.training.rmse_mbps} Mbps`
                      : 'N/D'}
                  </span>{' '}
                  · R²{' '}
                  <span className="font-mono">
                    {pipeline.agent1.training.r2_score !== null
                      ? pipeline.agent1.training.r2_score
                      : 'N/D'}
                  </span>
                  .
                </p>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('agent2')}
                className="text-left bg-white border border-slate-200 rounded-lg p-5 hover:border-slate-300 transition-colors cursor-pointer space-y-3"
              >
                <div className="flex items-center justify-between text-xs text-slate-500">
                  <span>02. Agent Simulation Théorique</span>
                  <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                </div>
                <div className="text-2xl font-mono font-semibold text-slate-900">
                  {pipeline.agent2.active_simulation.shannon_capacity_mbps.toFixed(0)}{' '}
                  <span className="text-xs font-normal text-slate-500">Mbps Shannon</span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Rx théo{' '}
                  <span className="font-mono">
                    {pipeline.agent2.active_simulation.theoretical_rx_dbm.toFixed(1)} dBm
                  </span>{' '}
                  · SNR{' '}
                  <span className="font-mono">
                    {pipeline.agent2.active_simulation.theoretical_snr_db.toFixed(1)} dB
                  </span>{' '}
                  · Latence M/M/1{' '}
                  <span className="font-mono">
                    {pipeline.agent2.active_simulation.theoretical_latency_ms.toFixed(2)} ms
                  </span>
                  .
                </p>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('agent3')}
                className="text-left bg-white border border-slate-200 rounded-lg p-5 hover:border-slate-300 transition-colors cursor-pointer space-y-3"
              >
                <div className="flex items-center justify-between text-xs text-slate-500">
                  <span>03. Agent Comparaison & Anomalies</span>
                  <ArrowRight className="w-3.5 h-3.5 text-slate-400" />
                </div>
                <div className="text-2xl font-mono font-semibold text-slate-900">
                  {pipeline.agent3.counts.critique}{' '}
                  <span className="text-xs font-normal text-red-700">critiques</span> ·{' '}
                  {pipeline.agent3.counts.risk}{' '}
                  <span className="text-xs font-normal text-amber-700">risk</span>
                </div>
                <p className="text-xs text-slate-600 leading-relaxed">
                  {pipeline.agent3.counts.normal} équipements normaux ·{' '}
                  {pipeline.agent3.active_anomalies_count} anomalies détectées avant panne.
                </p>
              </button>
            </div>

            {/* Split: Priority Action Table + Network Topology Snapshot */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-slate-900">
                    Interventions préventives prioritaires
                  </h2>
                  <button
                    type="button"
                    onClick={() => setActiveTab('agent3')}
                    className="text-xs text-blue-700 hover:underline cursor-pointer"
                  >
                    Voir la comparaison complète
                  </button>
                </div>
                <div className="divide-y divide-slate-100">
                  {pipeline.agent3.assessments.slice(0, 6).map((a) => {
                    const meta = statusStyle(a.status);
                    return (
                      <div
                        key={a.node_id}
                        className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-semibold text-slate-900">
                              {a.node_id}
                            </span>
                            <span aria-hidden="true" className="text-slate-300">
                              ·
                            </span>
                            <span className={meta.textClass}>
                              {meta.glyph} {meta.label}
                            </span>
                            <span aria-hidden="true" className="text-slate-300">
                              ·
                            </span>
                            <span className="text-slate-500 font-mono">
                              Score {a.severity_score.toFixed(0)}/100
                            </span>
                          </div>
                          <div className="text-slate-600">{a.root_causes[0]}</div>
                        </div>
                        <div className="text-right shrink-0 font-mono text-[11px] text-slate-500">
                          {a.time_to_critical_min !== null
                            ? `ETA seuil : ${a.time_to_critical_min} min`
                            : 'Pas de dérive critique'}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-slate-900">
                    Topologie & propagation
                  </h2>
                  <button
                    type="button"
                    onClick={() => setActiveTab('topology')}
                    className="text-xs text-blue-700 hover:underline cursor-pointer"
                  >
                    Simuler une panne
                  </button>
                </div>
                <TopologySvgGraph
                  topology={topology}
                  statusByNode={topoStatusMap}
                  selectedNode={selectedTopoNode}
                  onSelectNode={setSelectedTopoNode}
                />
                <div className="flex items-center gap-4 text-[11px] text-slate-600">
                  <span className="text-emerald-700">● Normal</span>
                  <span className="text-amber-700">▲ Risk</span>
                  <span className="text-red-700">■ Critique</span>
                </div>
              </div>
            </div>
          </div>
        )}

        {pipeline && activeTab === 'agent1' && (
          <Agent1LogsView
            agent1={pipeline.agent1}
            isBusy={isBusy}
            externalFeedback={headerCsvFeedback}
            onUploadCsv={handleUploadCsv}
            onIngestEquipmentLogs={handleIngestEquipmentLogs}
            onRetrain={handleRetrain}
          />
        )}

        {pipeline && activeTab === 'agent2' && (
          <Agent2TheoreticalView
            agent2={pipeline.agent2}
            isBusy={isBusy}
            onSimulate={handleSimulateTheoretical}
          />
        )}

        {pipeline && activeTab === 'agent3' && (
          <Agent3AnomaliesView
            agent3={pipeline.agent3}
            aiBrief={aiBrief}
            aiError={aiError}
            aiLoading={aiLoading}
            onGenerateAiBrief={handleGenerateAiBrief}
            onUpdateThresholds={handleUpdateThresholds}
          />
        )}

        {activeTab === 'topology' && (
          <div className="space-y-6">
            <div className="border-b border-slate-200 pb-4">
              <h1 className="text-xl font-semibold text-slate-900">
                Topologie réseau & simulation de cascade
              </h1>
              <p className="text-sm text-slate-600 mt-1">
                Testez la propagation d’une panne nœud par nœud et l’impact d’une hausse de charge
                sur la connectivité globale.
              </p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              <div className="lg:col-span-7 bg-white border border-slate-200 rounded-lg p-5 space-y-3">
                <TopologySvgGraph
                  topology={topology}
                  statusByNode={topoStatusMap}
                  selectedNode={selectedTopoNode}
                  onSelectNode={setSelectedTopoNode}
                />
                <div className="text-xs text-slate-500">
                  {topology
                    ? `${topology.num_nodes} nœuds · ${topology.num_edges} liaisons · Nœud sélectionné : ${selectedTopoNode}`
                    : 'Chargement topologie...'}
                </div>
              </div>

              <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5 space-y-5">
                <div className="space-y-2.5 text-xs">
                  <div className="font-semibold text-slate-900">
                    Simulation de propagation de panne (/simulate/failure)
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      value={selectedTopoNode}
                      onChange={(e) => setSelectedTopoNode(e.target.value)}
                      className="flex-1 px-2.5 py-1.5 font-mono border border-slate-300 rounded-md bg-white"
                    >
                      {(topology?.nodes ?? []).map((n) => (
                        <option key={n.node_id} value={n.node_id}>
                          {n.node_id} ({n.node_type})
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      onClick={runTopologyFailureSim}
                      className="px-3.5 py-1.5 font-medium text-white bg-red-700 rounded-md hover:bg-red-800 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Simuler la panne
                    </button>
                  </div>
                  {failureSim && (
                    <div className="bg-slate-50 border border-slate-200 rounded-md p-3 space-y-1 font-mono text-[11px]">
                      <div>Scénario : {failureSim.scenario_name}</div>
                      <div>
                        Pannes initiales : {failureSim.initial_failures} · Cascade :{' '}
                        {failureSim.cascade_failures} · Total affecté :{' '}
                        {failureSim.total_affected_nodes}
                      </div>
                      <div>
                        Connectivité :{' '}
                        {failureSim.connectivity_impact.is_connected ? 'Connecté' : 'Fragmenté'} (
                        {failureSim.connectivity_impact.num_components} composantes,{' '}
                        {failureSim.connectivity_impact.isolated_nodes} isolés)
                      </div>
                      <div>
                        Hausse latence estimée : +{failureSim.estimated_latency_increase_pct}%
                      </div>
                    </div>
                  )}
                </div>

                <div className="border-t border-slate-200 pt-4 space-y-2.5 text-xs">
                  <div className="font-semibold text-slate-900">
                    Simulation d’évolution de charge (/simulate/traffic)
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="text-slate-600" htmlFor="mult">
                      Multiplicateur :
                    </label>
                    <input
                      id="mult"
                      type="number"
                      min={0.2}
                      max={4}
                      step={0.1}
                      value={trafficMult}
                      onChange={(e) => setTrafficMult(Number(e.target.value) || 1.0)}
                      className="w-20 px-2 py-1.5 font-mono border border-slate-300 rounded-md"
                    />
                    <button
                      type="button"
                      onClick={runTopologyTrafficSim}
                      className="px-3.5 py-1.5 font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Simuler le trafic
                    </button>
                  </div>
                  {trafficSim && (
                    <div className="bg-slate-50 border border-slate-200 rounded-md p-3 space-y-1 font-mono text-[11px]">
                      <div>Scénario : {trafficSim.scenario_name}</div>
                      <div>
                        Trafic pic : {trafficSim.peak_traffic_mbps.toFixed(0)} Mbps · Congestion
                        max : {(trafficSim.max_congestion_ratio * 100).toFixed(1)}%
                      </div>
                      <div>Étapes simulées : {trafficSim.steps_simulated}</div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {showReport && pipeline && (
        <FinalReportModal
          pipeline={pipeline}
          failureSim={failureSim}
          trafficSim={trafficSim}
          aiBrief={aiBrief}
          onClose={() => setShowReport(false)}
        />
      )}

      {showLogsModal && (
        <EquipmentLogsModal onClose={() => setShowLogsModal(false)} />
      )}
    </div>
  );
}
