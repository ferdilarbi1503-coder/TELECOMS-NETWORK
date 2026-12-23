import { useEffect, useRef, useState, type DragEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileSpreadsheet,
  Loader2,
  Play,
  Radio,
  Upload,
  XCircle,
} from 'lucide-react';
import type {
  Agent1Result,
  ExcelUploadResponse,
  FailurePredictionResponse,
  FailureRiskNode,
  FullPipelineResult,
} from '../../shared/types';
import { stripBom, validateCsvClient } from '../utils/csvValidation';
import { SPREADSHEET_ACCEPT, buildExcelInjectionFeedback, isExcelFile } from '../utils/excelUpload';
import { ScientificLineChart } from './Charts';
import { DetectionPanel } from './DetectionPanel';
import { SnmpPanel } from './SnmpPanel';
import { SyslogPanel } from './SyslogPanel';

const noop = () => {};

/** Horizon of the failure risk shown on the equipment card (the prediction tab's default). */
const PREDICTION_HORIZON_H = 6;

function formatRisk(node: FailureRiskNode | undefined): string {
  if (!node || node.probability === null) return 'N/D';
  if (node.alarm_count === 0) return 'N/D (aucune alarme)';
  return `${(node.probability * 100).toFixed(0)} %${node.level ? ` (${node.level})` : ''}`;
}

const FORMAT_LABELS: Record<Agent1Result['detected_format'], string> = {
  csv: 'CSV structuré',
  json: 'JSON structuré',
  syslog: 'Syslog / texte libre',
  sample: 'Jeu interne (non live)',
  excel: 'Classeur Excel',
  snmp: 'SNMP (interrogation des équipements)',
};

const INGESTION_METHOD_LABELS: Record<NonNullable<Agent1Result['ingestion_method']>, string> = {
  csv_upload: 'Import fichier CSV',
  excel_upload: 'Import classeur Excel',
  snmp_live: 'Collecte SNMP en temps réel',
  equipment_logs: 'Alarmes & logs d’équipements',
  startup: 'Chargement initial serveur',
};

export interface InjectionFeedback {
  type: 'success' | 'warning' | 'error';
  title: string;
  details: string[];
}

export function buildCsvInjectionFeedback(a1: Agent1Result): InjectionFeedback {
  const missing = a1.data_quality.missing_by_field
    .filter((f) => f.missing_pct >= 50)
    .map((f) => f.label);
  const details: string[] = [
    `Origine détectée : ${a1.detected_origin_label || a1.source_name}`,
    `Format : ${FORMAT_LABELS[a1.detected_format]} · ${a1.total_rows_parsed} lignes valides · ${a1.node_count} équipements${a1.skipped_rows > 0 ? ` · ${a1.skipped_rows} ligne(s) ignorée(s)` : ''}`,
  ];
  if (a1.training.trained) {
    const metrics: string[] = [];
    if (a1.training.rmse_mbps !== null) metrics.push(`RMSE débit ${a1.training.rmse_mbps.toFixed(1)} Mbps`);
    if (a1.training.r2_score !== null) metrics.push(`R² ${a1.training.r2_score.toFixed(3)}`);
    if (a1.training.rx_rmse_db !== null) metrics.push(`RMSE Rx ${a1.training.rx_rmse_db.toFixed(2)} dB`);
    details.push(
      `Prédiction active (${a1.training.train_samples} train / ${a1.training.val_samples} val)${metrics.length > 0 ? ` · ${metrics.join(' · ')}` : ''}`
    );
  } else {
    details.push(
      a1.training.rx_forecast
        ? `Prévision du niveau reçu (Rx) active sur ${a1.training.rx_forecast.links} liaison(s). ${a1.training.limitations[0]}`
        : (a1.training.limitations[0] ?? 'Modèle non entraîné.')
    );
  }
  if (missing.length > 0) {
    details.push(`Données manquantes détectées (≥ 50 %) : ${missing.join(', ')}.`);
  }
  const hasWarnings = a1.skipped_rows > 0 || a1.data_quality.overall_score_pct < 85 || !a1.training.trained;
  return {
    type: hasWarnings ? 'warning' : 'success',
    title: hasWarnings
      ? 'Fichier CSV injecté avec avertissements'
      : 'Fichier CSV injecté et prédiction mise à jour',
    details,
  };
}

interface SelectedCsvMeta {
  name: string;
  sizeBytes: number;
  content: string;
  rowCount: number;
  colCount: number;
  separator: ',' | ';' | '\t';
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Ko`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} Mo`;
}

export function Agent1LogsView({
  agent1,
  isBusy,
  externalFeedback,
  onUploadCsv,
  onUploadExcel,
  onIngestEquipmentLogs,
  onRetrain,
  importCount = 0,
  onSnmpAnalysis,
}: {
  /** Incremented after each Excel import, also those that leave the measurements unchanged. */
  importCount?: number;
  /** The server ran the agents on new SNMP data: the pipeline must be reloaded. */
  onSnmpAnalysis?: () => void;
  onUploadExcel: (payload: {
    file: File;
    horizonMinutes: number;
    epochs: number;
  }) => Promise<{ ok: true; data: ExcelUploadResponse } | { ok: false; error: string }>;
  agent1: Agent1Result;
  isBusy: boolean;
  externalFeedback?: InjectionFeedback | null;
  onUploadCsv: (payload: {
    content: string;
    fileName: string;
    horizonMinutes: number;
    epochs: number;
  }) => Promise<{ ok: true; data: FullPipelineResult } | { ok: false; error: string }>;
  onIngestEquipmentLogs: (payload: {
    content?: string;
    horizonMinutes: number;
    epochs: number;
  }) => Promise<
    | {
        ok: true;
        data: FullPipelineResult;
        notice: string | null;
        liveAlarmApiConfigured: boolean;
      }
    | { ok: false; error: string }
  >;
  onRetrain: (horizonMinutes: number, epochs: number) => Promise<void>;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    agent1.nodes[0]?.node_id ?? ''
  );
  const [horizonMinutes, setHorizonMinutes] = useState<number>(agent1.horizon_minutes);
  const [epochs, setEpochs] = useState<number>(Math.max(20, agent1.training.epochs.length));
  const [equipmentLogText, setEquipmentLogText] = useState<string>('');
  const [selectedCsv, setSelectedCsv] = useState<SelectedCsvMeta | null>(null);
  const [isDraggingCsv, setIsDraggingCsv] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<InjectionFeedback | null>(null);
  const [snmpActivity, setSnmpActivity] = useState('');
  const [syslogActivity, setSyslogActivity] = useState('');
  const [riskByNode, setRiskByNode] = useState<Map<string, FailureRiskNode>>(new Map());

  // Failure risk learnt from the alarm history, reloaded with each new dataset
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/prediction?horizon_h=${PREDICTION_HORIZON_H}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error();
        const data: FailurePredictionResponse = await res.json();
        setRiskByNode(new Map(data.nodes.map((n) => [n.node_id.toUpperCase(), n])));
      } catch {
        if (!controller.signal.aborted) setRiskByNode(new Map());
      }
    })();
    return () => controller.abort();
  }, [agent1.training.trained_at, importCount]);

  useEffect(() => {
    if (externalFeedback) {
      setFeedback(externalFeedback);
      setSelectedNodeId(agent1.nodes[0]?.node_id ?? '');
    }
  }, [externalFeedback, agent1.nodes]);

  const activeNode =
    agent1.nodes.find((n) => n.node_id === selectedNodeId) ?? agent1.nodes[0];

  const buildMissingDetails = (a1: Agent1Result): string[] => {
    const missing = a1.data_quality.missing_by_field
      .filter((f) => f.missing_pct >= 50)
      .map((f) => f.label);
    const details: string[] = [
      `Origine détectée : ${a1.detected_origin_label || a1.source_name}`,
      `Format : ${FORMAT_LABELS[a1.detected_format]} · ${a1.total_rows_parsed} lignes valides · ${a1.node_count} équipements${a1.skipped_rows > 0 ? ` · ${a1.skipped_rows} ligne(s) ignorée(s)` : ''}`,
    ];
    if (missing.length > 0) {
      details.push(`Données manquantes détectées (≥ 50 %) : ${missing.join(', ')}.`);
    }
    return details;
  };

  const injectSelectedCsv = async (meta: SelectedCsvMeta) => {
    setFeedback(null);
    const result = await onUploadCsv({
      content: meta.content,
      fileName: meta.name,
      horizonMinutes,
      epochs,
    });

    if (!result.ok) {
      setFeedback({
        type: 'error',
        title: 'Échec de l’import CSV',
        details: [result.error],
      });
      return;
    }

    const a1 = result.data.agent1;
    setFeedback(buildCsvInjectionFeedback(a1));
    setSelectedNodeId(a1.nodes[0]?.node_id ?? '');
  };

  const handleCsvChange = async (file: File | undefined) => {
    if (!file) return;
    setFeedback(null);
    if (isExcelFile(file)) {
      setSelectedCsv(null);
      const res = await onUploadExcel({ file, horizonMinutes, epochs });
      setFeedback(
        res.ok
          ? buildExcelInjectionFeedback(res.data)
          : { type: 'error', title: 'Échec de l’import Excel', details: [res.error] }
      );
      if (res.ok) setSelectedNodeId(res.data.agent1.nodes[0]?.node_id ?? '');
      if (fileRef.current) fileRef.current.value = '';
      return;
    }
    try {
      const rawContent = await file.text();
      const content = stripBom(rawContent);
      const validation = validateCsvClient(file, content);
      if (!validation.ok) {
        setSelectedCsv(null);
        setFeedback({
          type: 'error',
          title: 'Import CSV refusé',
          details: [validation.error],
        });
        return;
      }

      const meta: SelectedCsvMeta = {
        name: file.name,
        sizeBytes: file.size,
        content,
        rowCount: validation.rowCount,
        colCount: validation.colCount,
        separator: validation.separator,
      };
      setSelectedCsv(meta);
      await injectSelectedCsv(meta);
    } catch {
      setSelectedCsv(null);
      setFeedback({
        type: 'error',
        title: 'Erreur de lecture du fichier',
        details: [`Impossible de lire « ${file.name} ». Vérifiez que le fichier est un CSV UTF-8 valide.`],
      });
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleDropCsv = async (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingCsv(false);
    if (isBusy) return;
    const file = e.dataTransfer.files?.[0];
    await handleCsvChange(file);
  };

  const handleEquipmentIngest = async () => {
    setFeedback(null);
    if (equipmentLogText.length > 4_500_000) {
      setFeedback({
        type: 'error',
        title: 'Flux trop volumineux',
        details: ['Les logs collés dépassent la limite de 4,5 Mo.'],
      });
      return;
    }

    const result = await onIngestEquipmentLogs({
      content: equipmentLogText.trim() ? equipmentLogText : undefined,
      horizonMinutes,
      epochs,
    });

    if (!result.ok) {
      setFeedback({
        type: 'error',
        title: 'Échec de l’injection des alarmes / logs',
        details: [result.error],
      });
      return;
    }

    const a1 = result.data.agent1;
    const details = buildMissingDetails(a1);
    if (result.notice) {
      details.unshift(result.notice);
    }
    const isPartial = Boolean(result.notice) || a1.skipped_rows > 0 || a1.data_quality.overall_score_pct < 85;
    setFeedback({
      type: isPartial ? 'warning' : 'success',
      title: result.notice
        ? 'Injection effectuée via l’archive locale (API temps réel non configurée)'
        : 'Alarmes et logs d’équipements injectés avec succès',
      details,
    });
    setSelectedNodeId(a1.nodes[0]?.node_id ?? '');
  };

  // An imputed default is not a measurement: it is shown as "not measured"
  const isMeasured = (n: { missing_critical_fields: string[] }, field: string) => !n.missing_critical_fields.includes(field);
  const rxForecast = agent1.training.rx_forecast;

  // Build combined history + forecast arrays for selected node
  const thrLabels = activeNode
    ? [
        ...activeNode.history_timestamps.map((ts) =>
          ts.slice(11, 16)
        ),
        ...activeNode.forecast_minutes.map((m) => `+${m}m`),
      ]
    : [];
  const histLen = activeNode?.history_throughput_mbps.length ?? 0;
  const padNull = (arr: number[]) => arr;

  const fullThrHist = activeNode
    ? [...activeNode.history_throughput_mbps]
    : [];
  const fullThrPred = activeNode
    ? [
        ...Array(Math.max(0, histLen - 1)).fill(NaN),
        activeNode.history_throughput_mbps[histLen - 1] ?? 0,
        ...activeNode.predicted_throughput_mbps,
      ]
    : [];
  const ciLow = activeNode
    ? [
        ...Array(Math.max(0, histLen - 1)).fill(NaN),
        activeNode.history_throughput_mbps[histLen - 1] ?? 0,
        ...activeNode.throughput_ci_low,
      ]
    : [];
  const ciHigh = activeNode
    ? [
        ...Array(Math.max(0, histLen - 1)).fill(NaN),
        activeNode.history_throughput_mbps[histLen - 1] ?? 0,
        ...activeNode.throughput_ci_high,
      ]
    : [];

  return (
    <div className="space-y-6">
      {/* Header & Auto-Detected Source */}
      <div className="border-b border-slate-200 pb-4 space-y-2">
        <h1 className="text-xl font-semibold text-slate-900">
          Équipements &amp; mesures
        </h1>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
          <span>
            Origine détectée :{' '}
            <span className="font-medium text-slate-900">
              {agent1.detected_origin_label ||
                (agent1.origin === 'sample_synthetic'
                  ? 'Jeu de données interne (non live)'
                  : 'Logs d’équipements mesurés')}
            </span>
          </span>
          <span aria-hidden="true" className="text-slate-300">
            ·
          </span>
          <span>
            Source : <span className="font-mono text-slate-800">{agent1.source_name}</span>
          </span>
          <span aria-hidden="true" className="text-slate-300">
            ·
          </span>
          <span>
            Format : <span className="font-medium text-slate-800">{FORMAT_LABELS[agent1.detected_format]}</span>
          </span>
          {agent1.ingestion_method && (
            <>
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <span>Mode : {INGESTION_METHOD_LABELS[agent1.ingestion_method]}</span>
            </>
          )}
          <span aria-hidden="true" className="text-slate-300">
            ·
          </span>
          <span>
            <span className="font-mono">{agent1.total_rows_parsed}</span> lignes ·{' '}
            <span className="font-mono">{agent1.node_count}</span> équipements
          </span>
        </div>
      </div>

      {/* Training Performance KPI Row */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 bg-white border border-slate-200 rounded-lg p-4">
        <div>
          <div className="text-xs text-slate-500">Échantillons (Train / Val)</div>
          <div className="text-lg font-mono font-semibold text-slate-900 mt-0.5">
            {agent1.training.train_samples} / {agent1.training.val_samples}
          </div>
          <div className="text-[10px] text-slate-500">
            {agent1.training.validation_status === 'validated'
              ? 'Validé hors-échantillon'
              : agent1.training.validation_status === 'in_sample_only'
                ? 'In-sample uniquement'
                : 'Données insuffisantes'}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-500">RMSE Débit</div>
          <div className="text-lg font-mono font-semibold text-slate-900 mt-0.5">
            {agent1.training.rmse_mbps !== null ? (
              <>
                {agent1.training.rmse_mbps.toFixed(1)}{' '}
                <span className="text-xs font-normal text-slate-500">Mbps</span>
              </>
            ) : (
              'N/D'
            )}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-500">Score R²</div>
          <div className="text-lg font-mono font-semibold text-slate-900 mt-0.5">
            {agent1.training.r2_score !== null ? agent1.training.r2_score.toFixed(3) : 'N/D'}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-500">{rxForecast ? `Erreur Rx à +${agent1.horizon_minutes} min` : 'RMSE Signal Rx'}</div>
          <div className="text-lg font-mono font-semibold text-slate-900 mt-0.5" title={rxForecast?.note}>
            {rxForecast ? (
              <>
                {rxForecast.rmse_db.toFixed(2)} <span className="text-xs font-normal text-slate-500">dB</span>
                <div className="text-[10px] font-sans font-normal text-slate-500">
                  {rxForecast.rmse_persistence_db.toFixed(2)} dB sans modèle ({rxForecast.measured_on})
                </div>
              </>
            ) : agent1.training.rx_rmse_db !== null ? (
              <>
                {agent1.training.rx_rmse_db.toFixed(2)}{' '}
                <span className="text-xs font-normal text-slate-500">dB</span>
              </>
            ) : (
              'N/D'
            )}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-500">Qualité données</div>
          <div className="text-lg font-mono font-semibold text-slate-900 mt-0.5">
            {agent1.data_quality.overall_score_pct.toFixed(0)}
            <span className="text-xs font-normal text-slate-500">%</span>
          </div>
          <div className="text-[10px] text-slate-500">
            Confiance : {agent1.training.confidence_level}
          </div>
        </div>
        <div title={agent1.training.threshold_note}>
          <div className="text-xs text-slate-500">Hors seuils (dernière mesure)</div>
          <div className="text-lg font-mono font-semibold text-slate-900 mt-0.5">
            {agent1.nodes.some((n) => n.thresholds_checked) ? (
              <>
                {agent1.nodes.filter((n) => n.threshold_breaches.length > 0).length}
                <span className="text-xs font-normal text-slate-500">
                  {' '}/ {agent1.nodes.filter((n) => n.thresholds_checked).length}
                </span>
              </>
            ) : (
              'N/D'
            )}
          </div>
        </div>
      </div>

      {/* Data Quality & Limitations Panel */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
        <div className="space-y-2">
          <div className="font-semibold text-slate-900">
            Contrôle qualité des logs ({agent1.origin === 'sample_synthetic' ? 'Jeu synthétique' : 'Logs mesurés'})
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px] text-slate-700">
            <div>Doublons : {agent1.data_quality.duplicate_timestamps}</div>
            <div>Hors plage : {agent1.data_quality.range_violations}</div>
            <div>IQR aberrants : {agent1.data_quality.iqr_outliers}</div>
            <div>Conv. unités : {agent1.data_quality.unit_conversions_applied}</div>
          </div>
          {agent1.data_quality.issues.length > 0 ? (
            <ul className="list-disc list-inside text-[11px] text-amber-800 space-y-0.5">
              {agent1.data_quality.issues.map((issue, idx) => (
                <li key={idx}>{issue}</li>
              ))}
            </ul>
          ) : (
            <div className="text-[11px] text-emerald-700">
              Aucune anomalie de format, doublon ou valeur aberrante majeure détectée.
            </div>
          )}
        </div>
        <div className="space-y-2 border-t lg:border-t-0 lg:border-l border-slate-200 pt-3 lg:pt-0 lg:pl-4">
          <div className="font-semibold text-slate-900">
            Statut & limites du modèle de débit ({agent1.training.trained ? 'Entraîné' : 'Non entraîné'})
          </div>
          <ul className="list-disc list-inside text-[11px] text-slate-600 space-y-0.5">
            {agent1.training.limitations.map((lim, idx) => (
              <li key={idx}>{lim}</li>
            ))}
          </ul>
        </div>
      </div>

      <SnmpPanel onAnalysis={onSnmpAnalysis ?? noop} onActivity={setSnmpActivity} />

      <SyslogPanel onActivity={setSyslogActivity} />

      <DetectionPanel
        refreshKey={`${agent1.source_name}|${agent1.training.trained_at}|${importCount}|${snmpActivity}|${syslogActivity}`}
      />

      {/* Upload + Controls Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-slate-900">
              Injection des données
            </h2>
            <p className="text-xs text-slate-600 leading-relaxed">
              La source et l’origine sont détectées automatiquement à l’injection.
            </p>
          </div>

          {/* Voie 1 : Import CSV */}
          <div className="space-y-2.5">
            <div className="text-xs font-medium text-slate-800">
              1. Importer un fichier CSV ou un classeur Excel
            </div>
            <label
              htmlFor="agent1-csv-file-input"
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!isBusy) setIsDraggingCsv(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setIsDraggingCsv(false);
              }}
              onDrop={handleDropCsv}
              className={`relative w-full py-4 px-3 border border-dashed rounded-md text-xs font-medium flex flex-col items-center gap-1 transition-colors select-none ${
                isBusy
                  ? 'border-slate-200 bg-slate-100 text-slate-400 cursor-not-allowed'
                  : isDraggingCsv
                    ? 'border-blue-600 bg-blue-50 text-blue-800 cursor-copy'
                    : 'border-slate-300 bg-slate-50 hover:bg-slate-100 hover:border-blue-400 text-slate-700 cursor-pointer'
              }`}
            >
              <input
                id="agent1-csv-file-input"
                ref={fileRef}
                type="file"
                accept={`.csv,text/csv,${SPREADSHEET_ACCEPT}`}
                disabled={isBusy}
                aria-label="Choisir un fichier .csv ou .xlsx pour l’injection et la prédiction"
                onChange={(e) => handleCsvChange(e.target.files?.[0])}
                className="sr-only"
              />
              {isBusy ? (
                <Loader2 className="w-4 h-4 text-blue-700 animate-spin" />
              ) : (
                <Upload className="w-4 h-4 text-blue-700" />
              )}
              <span>
                {isBusy
                  ? 'Injection et prédiction en cours…'
                  : isDraggingCsv
                    ? 'Déposez le fichier ici'
                    : 'Choisir un fichier .csv ou .xlsx'}
              </span>
              <span className="text-[11px] font-normal text-slate-500 text-center">
                CSV (séparateur , ; ou tabulation) ou classeur Excel : les onglets de mesures, d’alarmes et d’inventaire sont reconnus automatiquement
              </span>
            </label>

            {selectedCsv && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-700">
                <div className="flex items-center gap-2 min-w-0">
                  <FileSpreadsheet className="w-3.5 h-3.5 text-blue-700 shrink-0" />
                  <div className="min-w-0">
                    <div className="font-mono font-medium text-slate-900 truncate">
                      {selectedCsv.name}
                    </div>
                    <div className="text-slate-500">
                      {formatFileSize(selectedCsv.sizeBytes)} · {selectedCsv.rowCount} lignes ·{' '}
                      {selectedCsv.colCount} colonnes
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => injectSelectedCsv(selectedCsv)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-50 cursor-pointer shrink-0"
                >
                  <Play className="w-3 h-3" />
                  Injecter pour la prédiction
                </button>
              </div>
            )}
          </div>

          {/* Voie 2 : Injection automatique depuis alarmes & logs d’équipements */}
          <div className="border-t border-slate-200 pt-4 space-y-2">
            <div className="text-xs font-medium text-slate-800">
              2. Injection automatique (alarmes &amp; logs d’équipements)
            </div>
            <textarea
              id="equipment-logs-input"
              rows={4}
              value={equipmentLogText}
              onChange={(e) => setEquipmentLogText(e.target.value)}
              placeholder="Optionnel : coller un flux d’alarmes/logs brut (syslog, JSON ou CSV). Laissez vide pour réutiliser automatiquement la source locale disponible."
              className="w-full font-mono text-[11px] p-2.5 border border-slate-300 rounded-md bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600/20 focus:border-blue-600"
            />
            <button
              type="button"
              disabled={isBusy}
              onClick={handleEquipmentIngest}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
            >
              <Radio className="w-3.5 h-3.5" />
              Injecter depuis alarmes &amp; logs
            </button>
            <p className="text-[11px] text-slate-500 leading-relaxed">
              Aucune API de NMS distante n’est configurée (<span className="font-mono">EQUIPMENT_LOGS_API_URL</span> absente) ; la collecte SNMP et la réception syslog en direct se règlent dans les panneaux ci-dessus. Sans flux collé, le serveur réutilise l’archive locale de logs équipements disponible.
            </p>
          </div>

          {feedback && (
            <div
              role="status"
              className={`rounded-md border p-3 text-xs space-y-1 ${
                feedback.type === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : feedback.type === 'warning'
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : 'bg-red-50 border-red-200 text-red-900'
              }`}
            >
              <div className="flex items-center gap-1.5 font-semibold">
                {feedback.type === 'success' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0 text-emerald-700" />
                ) : feedback.type === 'warning' ? (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-amber-700" />
                ) : (
                  <XCircle className="w-3.5 h-3.5 shrink-0 text-red-700" />
                )}
                <span>{feedback.title}</span>
              </div>
              <ul className="space-y-0.5 text-[11px] pl-5 list-disc">
                {feedback.details.map((d, idx) => (
                  <li key={idx}>{d}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="border-t border-slate-200 pt-4 space-y-3">
            <div className="grid grid-cols-2 gap-3 text-xs">
              <label className="space-y-1">
                <span className="text-slate-600 block">Horizon de prédiction (min)</span>
                <input
                  type="number"
                  min={15}
                  max={180}
                  step={5}
                  value={horizonMinutes}
                  onChange={(e) => setHorizonMinutes(Number(e.target.value) || 60)}
                  className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md bg-white"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-600 block">Époques d’entraînement</span>
                <input
                  type="number"
                  min={8}
                  max={80}
                  step={4}
                  value={epochs}
                  onChange={(e) => setEpochs(Number(e.target.value) || 28)}
                  className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md bg-white"
                />
              </label>
            </div>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => onRetrain(horizonMinutes, epochs)}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-900 bg-slate-100 border border-slate-300 rounded-md hover:bg-slate-200 disabled:opacity-50 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" />
              Ré-entraîner le modèle
            </button>
          </div>

          {agent1.parse_warnings.length > 0 && (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md p-2.5">
              {agent1.parse_warnings.join(' · ')}
            </p>
          )}
        </div>

        {/* Loss Curve + Node Forecast Charts */}
        <div className="lg:col-span-7 space-y-6">
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            {agent1.training.trained && agent1.training.epochs.length > 0 ? (
              <ScientificLineChart
                title="Courbe de convergence de l’entraînement (MSE normalisée)"
                unit="perte"
                height={175}
                series={[
                  {
                    label: 'Perte entraînement',
                    values: agent1.training.epochs.map((e) => e.train_loss),
                    color: '#1d4ed8',
                  },
                  {
                    label: 'Perte validation',
                    values: agent1.training.epochs.map((e) => e.val_loss),
                    color: '#b45309',
                    dashed: true,
                  },
                ]}
                xLabels={agent1.training.epochs.map((e) => `E${e.epoch}`)}
              />
            ) : (
              <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md p-4">
                {agent1.training.limitations[0] ?? 'Modèle de débit non entraîné.'}
                {rxForecast && <p className="mt-2 text-slate-700">Niveau reçu (Rx) : {rxForecast.note}</p>}
              </div>
            )}
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-sm font-semibold text-slate-900">
                Prédiction par équipement
              </div>
              <select
                value={activeNode?.node_id ?? ''}
                onChange={(e) => setSelectedNodeId(e.target.value)}
                className="font-mono text-xs px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
              >
                {agent1.nodes.map((n) => (
                  <option key={n.node_id} value={n.node_id}>
                    {n.node_id} ({n.tech_type})
                  </option>
                ))}
              </select>
            </div>

            {activeNode && (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs border-y border-slate-200 py-3">
                  <div>
                    <div className="text-slate-500">Débit actuel / Tendance</div>
                    <div className="font-mono font-semibold text-slate-900 mt-0.5">
                      {isMeasured(activeNode, 'throughput_mbps')
                        ? `${activeNode.latest_entry.throughput_mbps.toFixed(0)} Mbps · ${activeNode.throughput_trend_mbps_per_h >= 0 ? '+' : ''}${activeNode.throughput_trend_mbps_per_h.toFixed(0)}/h`
                        : 'non mesuré'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Tx / Rx mesurés</div>
                    <div className="font-mono font-semibold text-slate-900 mt-0.5">
                      {isMeasured(activeNode, 'tx_power_dbm') ? activeNode.latest_entry.tx_power_dbm : '—'} /{' '}
                      {isMeasured(activeNode, 'rx_power_dbm') ? activeNode.latest_entry.rx_power_dbm : '—'} dBm
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">SNR / Dérive</div>
                    <div className="font-mono font-semibold text-slate-900 mt-0.5">
                      {isMeasured(activeNode, 'snr_db')
                        ? `${activeNode.latest_entry.snr_db} dB · ${activeNode.snr_drift_db_per_h.toFixed(2)}/h`
                        : 'non mesuré'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Risque de panne ({PREDICTION_HORIZON_H} h) / ETA seuil</div>
                    <div className="font-mono font-semibold text-slate-900 mt-0.5">
                      {formatRisk(riskByNode.get(activeNode.node_id.toUpperCase()))} ·{' '}
                      {activeNode.time_to_critical_min !== null
                        ? `${activeNode.time_to_critical_min} min`
                        : 'Stable'}
                    </div>
                  </div>
                </div>
                <div className="text-[11px] text-slate-600 -mt-1">
                  {!activeNode.thresholds_checked ? (
                    <span>Seuils non vérifiés : aucune mesure SNR, BER, température, Rx ou débit.</span>
                  ) : activeNode.threshold_breaches.length === 0 ? (
                    <span className="inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" aria-hidden />
                      Dernière mesure dans les seuils d’exploitation.
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600" aria-hidden />
                      Hors seuil : {activeNode.threshold_breaches.join(' · ')}
                    </span>
                  )}
                  <span className="text-slate-400">
                    {' '}— le risque de panne vient du modèle appris sur l’historique des alarmes.
                  </span>
                </div>

                {isMeasured(activeNode, 'throughput_mbps') && (
                  <ScientificLineChart
                    title={`Débit mesuré & prévu (${activeNode.node_id})`}
                    unit="Mbps"
                    height={195}
                    splitIndex={histLen - 1}
                    xLabels={thrLabels}
                    series={[
                      { label: 'Mesuré', values: padNull(fullThrHist), color: '#0f172a' },
                      {
                        label: `Prédit (+${agent1.horizon_minutes} min)`,
                        values: fullThrPred,
                        color: '#1d4ed8',
                        dashed: true,
                      },
                    ]}
                    band={{
                      low: ciLow,
                      high: ciHigh,
                      color: '#1d4ed8',
                    }}
                  />
                )}

                {(!isMeasured(activeNode, 'throughput_mbps') || !isMeasured(activeNode, 'snr_db')) && (
                  <p className="text-[11px] text-slate-500">
                    Courbes non affichées, car la source ne mesure pas{' '}
                    {[!isMeasured(activeNode, 'throughput_mbps') && 'le débit', !isMeasured(activeNode, 'snr_db') && 'le SNR']
                      .filter(Boolean)
                      .join(' et ')}
                    .
                  </p>
                )}

                <div className={`grid grid-cols-1 gap-4 ${isMeasured(activeNode, 'snr_db') ? 'md:grid-cols-2' : ''}`}>
                  {isMeasured(activeNode, 'rx_power_dbm') && (
                    <ScientificLineChart
                      title={`Puissance Rx (historique et ${activeNode.rx_forecast_basis === 'modele' ? 'prévision du modèle' : 'tendance'} +${agent1.horizon_minutes} min)`}
                      unit="dBm"
                      minSpan={10}
                      splitLabel={activeNode.rx_forecast_basis === 'modele' ? 'Modèle IA' : 'Tendance'}
                      height={165}
                      splitIndex={histLen - 1}
                      xLabels={thrLabels}
                      series={[
                        {
                          label: 'Rx dBm',
                          values: [...activeNode.history_rx_dbm, ...activeNode.predicted_rx_dbm],
                          color: '#b45309',
                        },
                      ]}
                    />
                  )}
                  {isMeasured(activeNode, 'snr_db') && (
                    <ScientificLineChart
                      title="Qualité signal SNR / SINR"
                      unit="dB"
                      height={165}
                      splitIndex={histLen - 1}
                      xLabels={thrLabels}
                      series={[
                        {
                          label: 'SNR dB',
                          values: [...activeNode.history_snr_db, ...activeNode.predicted_snr_db],
                          color: '#15803d',
                        },
                      ]}
                    />
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Equipment Summary Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-200 text-sm font-semibold text-slate-900">
          Synthèse des logs parsés par équipement
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="text-left px-4 py-2.5 font-medium">Équipement</th>
                <th className="text-left px-3 py-2.5 font-medium">Technologie</th>
                <th className="text-right px-3 py-2.5 font-medium">Débit (Mbps)</th>
                <th className="text-right px-3 py-2.5 font-medium">Tx (dBm)</th>
                <th className="text-right px-3 py-2.5 font-medium">Rx (dBm)</th>
                <th className="text-right px-3 py-2.5 font-medium">SNR (dB)</th>
                <th className="text-right px-3 py-2.5 font-medium">BER</th>
                <th className="text-right px-3 py-2.5 font-medium">Latence</th>
                <th className="text-right px-4 py-2.5 font-medium">Dérive Rx/h</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {agent1.nodes.map((n) => (
                <tr
                  key={n.node_id}
                  onClick={() => setSelectedNodeId(n.node_id)}
                  className={`cursor-pointer hover:bg-slate-50 ${
                    activeNode?.node_id === n.node_id ? 'bg-blue-50/50' : ''
                  }`}
                >
                  <td className="px-4 py-2 font-mono font-medium text-slate-900">
                    {n.node_id}
                  </td>
                  <td className="px-3 py-2 text-slate-600">{n.tech_type}</td>
                  <td className="px-3 py-2 text-right font-mono">
                    {isMeasured(n, 'throughput_mbps') ? n.latest_entry.throughput_mbps.toFixed(1) : '—'}
                  </td>
                  <td className="px-3 py-2 text-right font-mono">
                    {isMeasured(n, 'tx_power_dbm') ? n.latest_entry.tx_power_dbm.toFixed(1) : '—'}
                  </td>
                  <td className="px-3 py-2 text-right font-mono">
                    {isMeasured(n, 'rx_power_dbm') ? n.latest_entry.rx_power_dbm.toFixed(1) : '—'}
                  </td>
                  <td className="px-3 py-2 text-right font-mono">
                    {isMeasured(n, 'snr_db') ? n.latest_entry.snr_db.toFixed(1) : '—'}
                  </td>
                  <td className="px-3 py-2 text-right font-mono">
                    {isMeasured(n, 'ber') ? n.latest_entry.ber.toExponential(1) : '—'}
                  </td>
                  <td className="px-3 py-2 text-right font-mono">
                    {isMeasured(n, 'latency_ms') ? `${n.latest_entry.latency_ms.toFixed(1)} ms` : '—'}
                  </td>
                  <td className="px-4 py-2 text-right font-mono">
                    {n.rx_drift_db_per_h >= 0 ? '+' : ''}
                    {n.rx_drift_db_per_h.toFixed(2)} dB/h
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
