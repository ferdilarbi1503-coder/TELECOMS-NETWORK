import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, FileText, RefreshCw, ScrollText, Upload } from 'lucide-react';
import type {
  AnomalyThresholds,
  FullPipelineResult,
  GeminiAgentBrief,
  HealthLevel,
  TheoreticalParams,
} from '../shared/types';
import {
  Agent1LogsView,
  buildCsvInjectionFeedback,
  type InjectionFeedback,
} from './components/Agent1LogsView';
import { Agent2TheoreticalView } from './components/Agent2TheoreticalView';
import { Agent3AnomaliesView } from './components/Agent3AnomaliesView';
import { DashboardPanel } from './components/DashboardPanel';
import { FailurePredictionView } from './components/FailurePredictionView';
import { FinalReportModal } from './components/FinalReportModal';
import { EquipmentLogsModal } from './components/EquipmentLogsModal';
import { stripBom, validateCsvClient } from './utils/csvValidation';
import {
  SPREADSHEET_ACCEPT,
  buildExcelInjectionFeedback,
  isExcelFile,
  postExcelUpload,
} from './utils/excelUpload';

type TabId = 'overview' | 'agent1' | 'agent2' | 'agent3' | 'prediction';

const NAV_ITEMS: { id: TabId; label: string }[] = [
  { id: 'overview', label: "Vue d'ensemble" },
  { id: 'agent1', label: 'Agent Logs & IA' },
  { id: 'agent2', label: 'Simulation Théorique' },
  { id: 'agent3', label: 'Détection & Alertes' },
  { id: 'prediction', label: 'Prédiction de pannes' },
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
  const [aiBrief, setAiBrief] = useState<GeminiAgentBrief | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState<boolean>(false);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [excelImportCount, setExcelImportCount] = useState(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [showReport, setShowReport] = useState<boolean>(false);
  const [showLogsModal, setShowLogsModal] = useState<boolean>(false);
  const [headerCsvFeedback, setHeaderCsvFeedback] = useState<InjectionFeedback | null>(null);
  const headerFileRef = useRef<HTMLInputElement>(null);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    try {
      const pipeRes = await fetch('/api/agents/pipeline');
      if (!pipeRes.ok) throw new Error('Impossible de charger le pipeline multi-agents');
      const pipeData: FullPipelineResult = await pipeRes.json();
      setPipeline(pipeData);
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

  // Silent reload after the server analysed new SNMP data (no loading screen)
  const refreshPipeline = useCallback(async () => {
    try {
      const res = await fetch('/api/agents/pipeline');
      if (res.ok) setPipeline((await res.json()) as FullPipelineResult);
    } catch {
      // the next SNMP analysis will try again
    }
  }, []);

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

  const handleUploadExcel = async (payload: {
    file: File;
    horizonMinutes: number;
    epochs: number;
  }): ReturnType<typeof postExcelUpload> => {
    setIsBusy(true);
    setError(null);
    try {
      const res = await postExcelUpload(payload);
      if (res.ok) {
        const { import_report: _r, pipeline_updated: _u, ...snapshot } = res.data;
        setPipeline(snapshot);
        setExcelImportCount((n) => n + 1);
      }
      return res;
    } finally {
      setIsBusy(false);
    }
  };

  const handleHeaderCsvPick = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setActiveTab('agent1');
    if (isExcelFile(file)) {
      const res = await handleUploadExcel({
        file,
        horizonMinutes: pipeline?.agent1.horizon_minutes ?? 60,
        epochs: Math.max(20, pipeline?.agent1.training.epochs.length ?? 28),
      });
      setHeaderCsvFeedback(
        res.ok
          ? buildExcelInjectionFeedback(res.data)
          : { type: 'error', title: 'Échec de l’import Excel', details: [res.error] }
      );
      if (headerFileRef.current) headerFileRef.current.value = '';
      return;
    }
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
            title="Choisir un fichier CSV ou Excel et injecter pour la prédiction"
            aria-label="Choisir un fichier CSV ou Excel et injecter pour la prédiction"
            className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 hover:text-slate-900 whitespace-nowrap shrink-0 transition-colors select-none ${
              isBusy || loading ? 'opacity-50 pointer-events-none' : 'cursor-pointer'
            }`}
          >
            <input
              id="header-csv-file-input"
              ref={headerFileRef}
              type="file"
              accept={`.csv,text/csv,${SPREADSHEET_ACCEPT}`}
              disabled={isBusy || loading}
              onChange={(e) => handleHeaderCsvPick(e.target.files?.[0])}
              className="sr-only"
            />
            <Upload className="w-3.5 h-3.5 text-blue-700" />
            <span className="hidden xl:inline">Importer CSV / Excel</span>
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
                  PREDICTION &amp; DETECTION D&apos;ANOMALIE DES SYSTEMES RADIO
                </h1>
                <p className="text-sm text-slate-600 mt-1">
                  Faisceaux hertziens (FH, mmWave / E-band) et réseau d’accès radio 2G, 3G, 4G et 5G.
                </p>
              </div>
              <div className="text-right">
                <div className="text-xs text-slate-500">État global du réseau</div>
                <div className={`text-lg ${statusStyle(pipeline.agent3.global_status).textClass}`}>
                  {statusStyle(pipeline.agent3.global_status).glyph}{' '}
                  {statusStyle(pipeline.agent3.global_status).label}
                </div>
              </div>
            </div>

            <DashboardPanel
              refreshKey={`${pipeline.agent1.source_name}|${pipeline.agent1.training.trained_at}|${pipeline.agent3.evaluated_at}|${excelImportCount}`}
              onOpenPrediction={() => setActiveTab('prediction')}
            />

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

            {/* Priority Action Table */}
            <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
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

          </div>
        )}

        {pipeline && activeTab === 'agent1' && (
          <Agent1LogsView
            agent1={pipeline.agent1}
            isBusy={isBusy}
            externalFeedback={headerCsvFeedback}
            onUploadCsv={handleUploadCsv}
            onUploadExcel={handleUploadExcel}
            importCount={excelImportCount}
            onSnmpAnalysis={refreshPipeline}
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

        {pipeline && activeTab === 'prediction' && (
          <FailurePredictionView
            refreshKey={`${pipeline.agent1.source_name}|${pipeline.agent1.training.trained_at}|${excelImportCount}`}
          />
        )}

      </main>

      {showReport && pipeline && (
        <FinalReportModal
          pipeline={pipeline}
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
