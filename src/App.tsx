import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Antenna,
  Database,
  FileText,
  LayoutDashboard,
  LineChart,
  Leaf,
  Radar,
  RadioTower,
  RefreshCw,
  ScrollText,
  ShieldAlert,
  ShieldCheck,
  TrendingUp,
  Upload,
  type LucideIcon,
} from 'lucide-react';
import type {
  Agent1Result,
  AlarmsResponse,
  AnomalyThresholds,
  FullPipelineResult,
  GeminiAgentBrief,
  TheoreticalParams,
} from '../shared/types';
import {
  SourcesView,
  buildCsvInjectionFeedback,
  type InjectionFeedback,
} from './components/SourcesView';
import { EquipmentView } from './components/EquipmentView';
import { HEALTH_META, dateTime } from './utils/labels';
import { Agent2TheoreticalView } from './components/Agent2TheoreticalView';
import { Agent3AnomaliesView } from './components/Agent3AnomaliesView';
import { DashboardPanel } from './components/DashboardPanel';
import { PendingDecisionsPanel } from './components/PendingDecisionsPanel';
import { ForecastSummary, ForecastView } from './components/ForecastView';
import { FailurePredictionView } from './components/FailurePredictionView';
import { FinalReportModal } from './components/FinalReportModal';
import { SupervisionView, TopInterventions } from './components/SupervisionView';
import { EnergyView } from './components/EnergyView';
import { HorizonControl } from './components/HorizonControl';
import { SecurityView } from './components/SecurityView';
import { EquipmentLogsModal } from './components/EquipmentLogsModal';
import { stripBom, validateCsvClient } from './utils/csvValidation';
import {
  SPREADSHEET_ACCEPT,
  buildExcelInjectionFeedback,
  isExcelFile,
  postExcelUpload,
} from './utils/excelUpload';

type TabId = 'overview' | 'supervision' | 'energy' | 'security' | 'equipment' | 'agent2' | 'sources' | 'agent3' | 'forecast' | 'prediction';

interface NavItem {
  id: TabId;
  label: string;
  icon: LucideIcon;
}

/** Main tabs. A tab with views opens on the first one and shows them as sub-tabs. */
const NAV_ITEMS: (NavItem & { views?: NavItem[] })[] = [
  { id: 'overview', label: 'Tableau de bord', icon: LayoutDashboard },
  {
    id: 'equipment',
    label: 'Équipements & mesures',
    icon: RadioTower,
    views: [
      { id: 'equipment', label: 'Équipements', icon: RadioTower },
      { id: 'agent2', label: 'Bilan de liaison', icon: Antenna },
      { id: 'sources', label: 'Sources de données', icon: Database },
    ],
  },
  {
    id: 'forecast',
    label: 'Prédiction',
    icon: LineChart,
    views: [
      { id: 'forecast', label: 'Niveau reçu (Rx)', icon: LineChart },
      { id: 'prediction', label: 'Pannes', icon: TrendingUp },
    ],
  },
  {
    id: 'supervision',
    label: 'Superviseur',
    icon: Radar,
    views: [
      { id: 'supervision', label: 'Diagnostic', icon: Radar },
      { id: 'energy', label: 'Énergie', icon: Leaf },
      { id: 'security', label: 'Sécurité', icon: ShieldCheck },
    ],
  },
  { id: 'agent3', label: 'Anomalies & alertes', icon: ShieldAlert },
];

const isInTab = (item: (typeof NAV_ITEMS)[number], tab: TabId) =>
  item.id === tab || (item.views?.some((v) => v.id === tab) ?? false);

/** Date of the latest measurement and of the latest alarm: they can be days apart. */
function DataDates({ agent1, refreshKey }: { agent1: Agent1Result; refreshKey: string }) {
  const [alarm, setAlarm] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/alarms?limit=1', { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: AlarmsResponse | null) => setAlarm(d?.alarms[0]?.raised_at ?? null))
      .catch(() => {
        /* the date is simply left out */
      });
    return () => controller.abort();
  }, [refreshKey]);
  const measure = agent1.nodes.reduce((m, n) => (n.latest_entry.timestamp > m ? n.latest_entry.timestamp : m), '');
  return (
    <p className="text-xs text-slate-500 mt-1">
      {measure && <>Dernière mesure : <span className="font-mono text-slate-700">{dateTime(measure)} UTC</span></>}
      {measure && alarm && ' · '}
      {alarm && <>dernière alarme : <span className="font-mono text-slate-700">{dateTime(alarm)} UTC</span></>}
    </p>
  );
}

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('overview');
  const activeViews = NAV_ITEMS.find((item) => isInTab(item, activeTab))?.views;
  /** Equipment open in « Équipements » and « Bilan de liaison ». */
  const [equipment, setEquipment] = useState<string | null>(null);
  const [forecastNode, setForecastNode] = useState<string | null>(null);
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
      if (!pipeRes.ok) throw new Error('Impossible de charger l’analyse du réseau radio');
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
    setActiveTab('sources');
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
      if (!res.ok) throw new Error('Échec du calcul des prédictions');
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
      setAiError(err instanceof Error ? err.message : 'Erreur de la synthèse IA');
    } finally {
      setAiLoading(false);
    }
  };

  const openForecast = (node: string | null) => {
    setForecastNode(node);
    setActiveTab('forecast');
  };

  /** Link budget of one equipment: its own parameters, and its usual transmit power when measured. */
  const openBudget = (node: string) => {
    if (!pipeline) return;
    setEquipment(node);
    setActiveTab('agent2');
    const theo = pipeline.agent2.per_node.find((n) => n.node_id === node);
    const tx = pipeline.agent1.nodes.find((n) => n.node_id === node)?.usual.tx_power_dbm;
    // Clear sky, to compare with the usual level
    if (theo) void handleSimulateTheoretical({ ...theo.params, rain_rate_mmh: 0, ...(tx != null ? { tx_power_dbm: tx } : {}) });
  };

  const isModalOpen = Boolean((showReport && pipeline) || showLogsModal);
  // The supervisor depends on measurements, alarms and anomaly thresholds: reload when any changes
  const supervisionKey = pipeline
    ? `${pipeline.agent1.source_name}|${pipeline.agent1.training.trained_at}|${pipeline.agent3.evaluated_at}|${excelImportCount}`
    : '';

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      {/* Top bar: title and actions, then the tabs on their own row */}
      <header
        className={`bg-white border-b border-slate-200 sticky top-0 z-20 ${
          isModalOpen ? 'print-hide' : ''
        }`}
      >
       <div className="px-6 pt-3 pb-2 flex items-center justify-between gap-6">
        <button
          type="button"
          onClick={() => setActiveTab('overview')}
          className="inline-flex items-center gap-2 min-w-0 text-base sm:text-lg font-bold tracking-tight text-slate-900 cursor-pointer"
        >
          <RadioTower className="w-5 h-5 shrink-0 text-blue-700" aria-hidden />
          <span className="truncate">Supervision Intelligente du Réseau Radio</span>
        </button>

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
            <span className="hidden lg:inline">Importer CSV / Excel</span>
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
            title="Rapport de synthèse (mesures, bilan de liaison, anomalies)"
            aria-label="Rapport de synthèse"
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 hover:text-slate-900 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            <FileText className="w-3.5 h-3.5 text-blue-700" />
            <span className="hidden lg:inline">Rapport</span>
          </button>
          <button
            type="button"
            disabled={isBusy || loading}
            onClick={handleRunFullPipeline}
            title="Relancer l’analyse sur les données actuelles"
            aria-label="Actualiser l’analyse"
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isBusy ? 'animate-spin' : ''}`} />
            <span className="hidden md:inline">Actualiser l’analyse</span>
          </button>
        </div>
       </div>

       <div className="px-6 flex flex-wrap items-center justify-between gap-x-6">
        <nav className="flex items-center gap-6 overflow-x-auto text-sm font-medium text-slate-600">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              aria-current={isInTab(item, activeTab) ? 'page' : undefined}
              className={`inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer py-2 ${
                isInTab(item, activeTab)
                  ? 'text-slate-900 border-b-2 border-blue-700'
                  : 'hover:text-slate-900 border-b-2 border-transparent'
              }`}
            >
              <item.icon
                className={`w-4 h-4 ${isInTab(item, activeTab) ? 'text-blue-700' : 'text-slate-400'}`}
                aria-hidden
              />
              {item.label}
            </button>
          ))}
        </nav>
        {pipeline && (
          <HorizonControl
            minutes={pipeline.agent1.horizon_minutes}
            busy={isBusy}
            onChange={(m) => handleRetrain(m, pipeline.agent1.training.epochs.length || 28)}
          />
        )}
       </div>
      </header>

      {/* Main Content */}
      <main
        className={`flex-1 max-w-[1360px] w-full mx-auto px-6 py-6 space-y-6 ${
          isModalOpen ? 'print-hide' : ''
        }`}
      >
        {pipeline && activeViews && (
          <nav aria-label="Vues de l’onglet" className="flex flex-wrap gap-1 text-sm font-medium">
            {activeViews.map((view) => (
              <button
                key={view.id}
                type="button"
                onClick={() => setActiveTab(view.id)}
                aria-current={activeTab === view.id ? 'page' : undefined}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border whitespace-nowrap transition-colors cursor-pointer ${
                  activeTab === view.id
                    ? 'bg-white border-blue-700 text-slate-900'
                    : 'border-transparent text-slate-600 hover:text-slate-900 hover:bg-white'
                }`}
              >
                <view.icon
                  className={`w-4 h-4 ${activeTab === view.id ? 'text-blue-700' : 'text-slate-400'}`}
                  aria-hidden
                />
                {view.label}
              </button>
            ))}
          </nav>
        )}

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
                  Supervision &amp; Optimisation Intelligente du Réseau Radio
                </h1>
                <p className="text-sm text-slate-600 mt-1">
                  Faisceaux hertziens (FH, mmWave / E-band) et réseau d’accès radio 2G, 3G, 4G et 5G.
                </p>
                <DataDates agent1={pipeline.agent1} refreshKey={supervisionKey} />
              </div>
              <div className="text-right">
                <div className="text-xs text-slate-500">État global du réseau</div>
                <div className={`text-lg ${HEALTH_META[pipeline.agent3.global_status].textClass}`}>
                  {HEALTH_META[pipeline.agent3.global_status].glyph}{' '}
                  {HEALTH_META[pipeline.agent3.global_status].label}
                </div>
              </div>
            </div>

            <DashboardPanel refreshKey={supervisionKey} onOpenPrediction={() => setActiveTab('prediction')}>
              <TopInterventions refreshKey={supervisionKey} onOpen={() => setActiveTab('supervision')} />
              <ForecastSummary refreshKey={supervisionKey} onOpen={() => openForecast(null)} />
              <PendingDecisionsPanel refreshKey={supervisionKey} onOpen={(tab) => setActiveTab(tab)} />
            </DashboardPanel>
          </div>
        )}

        {pipeline && activeTab === 'supervision' && <SupervisionView refreshKey={supervisionKey} />}


        {pipeline && activeTab === 'energy' && <EnergyView refreshKey={supervisionKey} />}

        {pipeline && activeTab === 'security' && <SecurityView refreshKey={supervisionKey} />}

        {pipeline && activeTab === 'equipment' && (
          <EquipmentView
            agent1={pipeline.agent1}
            agent3={pipeline.agent3}
            refreshKey={supervisionKey}
            selected={equipment}
            onSelect={setEquipment}
            onOpenForecast={openForecast}
            onOpenBudget={openBudget}
            onOpenSources={() => setActiveTab('sources')}
          />
        )}

        {pipeline && activeTab === 'sources' && (
          <SourcesView
            agent1={pipeline.agent1}
            isBusy={isBusy}
            externalFeedback={headerCsvFeedback}
            onUploadCsv={handleUploadCsv}
            onUploadExcel={handleUploadExcel}
            onSnmpAnalysis={refreshPipeline}
            onIngestEquipmentLogs={handleIngestEquipmentLogs}
          />
        )}

        {pipeline && activeTab === 'agent2' && (
          <Agent2TheoreticalView
            agent2={pipeline.agent2}
            nodes={pipeline.agent1.nodes}
            selected={equipment}
            onSelectNode={(node) => (node ? openBudget(node) : setEquipment(null))}
            isBusy={isBusy}
            onSimulate={handleSimulateTheoretical}
          />
        )}

        {pipeline && activeTab === 'agent3' && (
          <Agent3AnomaliesView
            agent3={pipeline.agent3}
            horizonMinutes={pipeline.agent1.horizon_minutes}
            refreshKey={supervisionKey}
            onOpenForecast={openForecast}
            aiBrief={aiBrief}
            aiError={aiError}
            aiLoading={aiLoading}
            onGenerateAiBrief={handleGenerateAiBrief}
            onUpdateThresholds={handleUpdateThresholds}
          />
        )}

        {pipeline && activeTab === 'forecast' && <ForecastView refreshKey={supervisionKey} agent1={pipeline.agent1} initialNode={forecastNode} />}

        {pipeline && activeTab === 'prediction' && (
          <FailurePredictionView
            horizonMinutes={pipeline.agent1.horizon_minutes}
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
