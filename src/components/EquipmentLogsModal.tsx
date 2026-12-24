import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Pause,
  Play,
  Printer,
  RefreshCw,
  ScrollText,
  WifiOff,
  X,
  XCircle,
} from 'lucide-react';
import type {
  EquipmentLogConnector,
  EquipmentLogsFeedResponse,
  LogSeverity,
} from '../../shared/types';
import { errorText } from '../utils/errors';

const ALL_CONNECTORS: { id: EquipmentLogConnector; label: string }[] = [
  { id: 'nms', label: 'NMS' },
  { id: 'snmp', label: 'SNMP' },
  { id: 'syslog', label: 'Syslog' },
  { id: 'local_archive', label: 'Archive locale' },
];

const CONNECTOR_LABELS: Record<EquipmentLogConnector, string> = {
  nms: 'NMS',
  snmp: 'SNMP',
  syslog: 'Syslog',
  local_archive: 'Archive locale',
};

const SEVERITY_META: Record<LogSeverity, { label: string; className: string }> = {
  critical: { label: 'Critique', className: 'text-red-700 font-semibold' },
  major: { label: 'Majeure', className: 'text-orange-700 font-semibold' },
  warning: { label: 'Avert.', className: 'text-amber-700 font-medium' },
  info: { label: 'Info', className: 'text-slate-600' },
};

const WINDOW_OPTIONS: { value: number; label: string }[] = [
  { value: 0, label: 'Toute la période' },
  { value: 15, label: '15 dernières min' },
  { value: 60, label: '1 dernière heure' },
  { value: 360, label: '6 dernières heures' },
  { value: 1440, label: '24 dernières heures' },
];

const INTERVAL_OPTIONS: { value: number; label: string }[] = [
  { value: 3, label: '3 s' },
  { value: 5, label: '5 s' },
  { value: 10, label: '10 s' },
  { value: 30, label: '30 s' },
];

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

export function EquipmentLogsModal({ onClose }: { onClose: () => void }) {
  const [selectedNode, setSelectedNode] = useState<string>('');
  const [selectedConnectors, setSelectedConnectors] = useState<EquipmentLogConnector[]>([]);
  const [severity, setSeverity] = useState<'' | LogSeverity>('');
  const [windowMinutes, setWindowMinutes] = useState<number>(0);
  const [searchInput, setSearchInput] = useState<string>('');
  const [debouncedSearch, setDebouncedSearch] = useState<string>('');
  const [intervalSec, setIntervalSec] = useState<number>(5);
  const [streaming, setStreaming] = useState<boolean>(true);

  const [feed, setFeed] = useState<EquipmentLogsFeedResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [connectionPhase, setConnectionPhase] = useState<
    'connecting' | 'open' | 'paused' | 'error'
  >('connecting');
  const [networkError, setNetworkError] = useState<string | null>(null);

  const manualAbortRef = useRef<AbortController | null>(null);

  // Escape key closes modal cleanly
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // Debounce search input to prevent unnecessary reconnect churn
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const queryString = useMemo(() => {
    const params = new URLSearchParams();
    if (selectedNode) params.set('node_id', selectedNode);
    if (selectedConnectors.length > 0) params.set('connectors', selectedConnectors.join(','));
    if (severity) params.set('severity', severity);
    if (windowMinutes > 0) params.set('window_minutes', String(windowMinutes));
    if (debouncedSearch) params.set('search', debouncedSearch);
    params.set('limit', '150');
    return params.toString();
  }, [selectedNode, selectedConnectors, severity, windowMinutes, debouncedSearch]);

  // Single SSE subscription when streaming is active; properly closed on filter change / pause / unmount
  useEffect(() => {
    if (!streaming) {
      setConnectionPhase('paused');
      return;
    }

    let disposed = false;
    setConnectionPhase('connecting');
    setNetworkError(null);

    const streamParams = new URLSearchParams(queryString);
    streamParams.set('interval_sec', String(intervalSec));
    const source = new EventSource(`/api/equipment-logs/stream?${streamParams.toString()}`);

    source.addEventListener('logs', (event) => {
      if (disposed) return;
      try {
        const data = JSON.parse((event as MessageEvent).data) as EquipmentLogsFeedResponse;
        setFeed(data);
        setLoading(false);
        setNetworkError(null);
        setConnectionPhase(data.status.state === 'error' ? 'error' : 'open');
      } catch {
        setNetworkError('Format de message temps réel invalide reçu du serveur.');
        setConnectionPhase('error');
        setLoading(false);
      }
    });

    source.addEventListener('feed-error', (event) => {
      if (disposed) return;
      try {
        const data = JSON.parse((event as MessageEvent).data) as { error?: string };
        setNetworkError(data.error || 'Erreur sur le flux temps réel des journaux.');
      } catch {
        setNetworkError('Erreur sur le flux temps réel des journaux.');
      }
      setConnectionPhase('error');
      setLoading(false);
    });

    source.onerror = () => {
      if (disposed) return;
      setConnectionPhase('error');
      setNetworkError('Connexion temps réel interrompue. Nouvelle tentative automatique ou actualisation manuelle possible.');
      setLoading(false);
    };

    return () => {
      disposed = true;
      source.close();
    };
  }, [queryString, intervalSec, streaming]);

  // Abort any in-flight manual fetch on unmount
  useEffect(() => {
    return () => {
      manualAbortRef.current?.abort();
    };
  }, []);

  const handleManualRefresh = useCallback(async () => {
    manualAbortRef.current?.abort();
    const controller = new AbortController();
    manualAbortRef.current = controller;
    setRefreshing(true);
    setNetworkError(null);

    try {
      const res = await fetch(`/api/equipment-logs?${queryString}`, {
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Statut HTTP ${res.status} lors de l’actualisation des journaux.`);
      }
      const data = (await res.json()) as EquipmentLogsFeedResponse;
      setFeed(data);
      setLoading(false);
      if (data.status.state === 'error') {
        setConnectionPhase('error');
      } else if (!streaming) {
        setConnectionPhase('paused');
      } else {
        setConnectionPhase('open');
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setNetworkError(
        errorText(err, 'Erreur réseau lors de l’actualisation.')
      );
      setConnectionPhase('error');
      setLoading(false);
    } finally {
      if (manualAbortRef.current === controller) {
        manualAbortRef.current = null;
      }
      setRefreshing(false);
    }
  }, [queryString, streaming]);

  const toggleConnector = (connector: EquipmentLogConnector) => {
    setSelectedConnectors((prev) =>
      prev.includes(connector) ? prev.filter((c) => c !== connector) : [...prev, connector]
    );
  };

  const resetFilters = () => {
    setSelectedNode('');
    setSelectedConnectors([]);
    setSeverity('');
    setWindowMinutes(0);
    setSearchInput('');
    setDebouncedSearch('');
  };

  const statusBadge = useMemo(() => {
    if (connectionPhase === 'connecting' && loading) {
      return {
        label: 'Connexion au flux…',
        className: 'bg-blue-50 text-blue-800 border-blue-200',
        icon: <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />,
      };
    }
    if (connectionPhase === 'error' || feed?.status.state === 'error') {
      return {
        label: 'Erreur de connexion / API',
        className: 'bg-red-50 text-red-800 border-red-200',
        icon: <XCircle className="w-3.5 h-3.5 shrink-0" />,
      };
    }
    if (!streaming) {
      return {
        label: 'Flux en pause (déconnecté)',
        className: 'bg-slate-100 text-slate-700 border-slate-300',
        icon: <WifiOff className="w-3.5 h-3.5 shrink-0" />,
      };
    }
    if (feed?.status.state === 'connected') {
      return {
        label: 'Connecté en temps réel (API distante)',
        className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
        icon: <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />,
      };
    }
    if (feed?.status.state === 'empty') {
      return {
        label: 'Connecté (aucun journal)',
        className: 'bg-slate-100 text-slate-700 border-slate-300',
        icon: <AlertTriangle className="w-3.5 h-3.5 shrink-0" />,
      };
    }
    return {
      label: 'Archive locale (API distante non configurée)',
      className: 'bg-amber-50 text-amber-800 border-amber-200',
      icon: <AlertTriangle className="w-3.5 h-3.5 shrink-0" />,
    };
  }, [connectionPhase, loading, streaming, feed]);

  const activeError = networkError || feed?.status.error || null;
  const availableNodes = feed?.status.available_nodes ?? [];
  const counts = feed?.status.connector_counts ?? {
    nms: 0,
    snmp: 0,
    syslog: 0,
    local_archive: 0,
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4 print-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="equipment-logs-modal-title"
    >
      <div className="bg-white border border-slate-200 rounded-lg w-full max-w-6xl max-h-[90vh] flex flex-col overflow-y-auto sm:overflow-hidden print-modal-panel">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50">
          <div className="flex items-center gap-2.5 min-w-0">
            <ScrollText className="w-5 h-5 text-blue-700 shrink-0" />
            <div className="min-w-0">
              <h2
                id="equipment-logs-modal-title"
                className="text-base font-semibold text-slate-900 truncate"
              >
                Journaux d’équipements — Consultation temps réel
              </h2>
              <p className="text-[11px] text-slate-600 truncate">
                {feed
                  ? `${feed.status.active_origin_label}${feed.status.api_host ? ` · ${feed.status.api_host}` : ''}`
                  : 'Initialisation du flux serveur…'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 print-hide">
            <button
              type="button"
              disabled={!feed || feed.entries.length === 0}
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <Printer className="w-3.5 h-3.5 text-blue-700" />
              Imprimer
            </button>
            <button
              type="button"
              onClick={() => setStreaming((prev) => !prev)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 cursor-pointer whitespace-nowrap"
            >
              {streaming ? (
                <>
                  <Pause className="w-3.5 h-3.5" />
                  Mettre en pause
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 text-blue-700" />
                  Reprendre le flux
                </>
              )}
            </button>
            <button
              type="button"
              disabled={refreshing}
              onClick={handleManualRefresh}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              Actualiser
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Fermer la fenêtre des journaux"
              className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 rounded-md cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Status & Notice Strip */}
        <div className="px-6 py-2.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 border rounded-md text-[11px] font-medium ${statusBadge.className}`}
            >
              {statusBadge.icon}
              {statusBadge.label}
            </span>
            {feed && (
              <span className="text-[11px] font-mono text-slate-600">
                {feed.status.filtered_count} / {feed.status.total_available} entrées
                {feed.status.reference_timestamp
                  ? ` · Dernier relevé : ${formatTimestamp(feed.status.reference_timestamp)} UTC`
                  : ''}
              </span>
            )}
          </div>
          {feed && (
            <span className="text-[11px] font-mono text-slate-500">
              Mis à jour : {formatTimestamp(feed.status.last_updated_at)} UTC
            </span>
          )}
        </div>

        {/* Error / Notice Banners */}
        {activeError && (
          <div className="mx-6 mt-3 px-3.5 py-2.5 text-xs bg-red-50 border border-red-200 text-red-800 rounded-md flex items-start gap-2">
            <XCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-700" />
            <div>{activeError}</div>
          </div>
        )}
        {!activeError && feed?.status.notice && (
          <div className="mx-6 mt-3 px-3.5 py-2 text-[11px] bg-amber-50 border border-amber-200 text-amber-900 rounded-md flex items-start gap-2">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-700" />
            <div>{feed.status.notice}</div>
          </div>
        )}

        {/* Configuration / Filters Bar */}
        <div className="px-6 py-3.5 border-b border-slate-200 bg-slate-50/70 space-y-3 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600 block">Équipement</span>
              <select
                value={selectedNode}
                onChange={(e) => setSelectedNode(e.target.value)}
                className="w-full px-2.5 py-1.5 font-mono text-xs border border-slate-300 rounded-md bg-white text-slate-900"
              >
                <option value="">Tous ({availableNodes.length})</option>
                {availableNodes.map((nid) => (
                  <option key={nid} value={nid}>
                    {nid}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600 block">Période</span>
              <select
                value={windowMinutes}
                onChange={(e) => setWindowMinutes(Number(e.target.value) || 0)}
                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white text-slate-900"
              >
                {WINDOW_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600 block">Sévérité</span>
              <select
                value={severity}
                onChange={(e) => setSeverity(e.target.value as '' | LogSeverity)}
                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white text-slate-900"
              >
                <option value="">Toutes</option>
                <option value="critical">Critique</option>
                <option value="major">Majeure</option>
                <option value="warning">Avertissement</option>
                <option value="info">Info</option>
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600 block">Actualisation</span>
              <select
                value={intervalSec}
                onChange={(e) => setIntervalSec(Number(e.target.value) || 5)}
                className="w-full px-2.5 py-1.5 font-mono text-xs border border-slate-300 rounded-md bg-white text-slate-900"
              >
                {INTERVAL_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    Toutes les {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-slate-600 block">Recherche</span>
              <input
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Équipement, métrique, mot-clé…"
                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md bg-white text-slate-900"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-[11px] font-medium text-slate-600">Sources :</span>
              {ALL_CONNECTORS.map((conn) => {
                const count = counts[conn.id] ?? 0;
                const checked = selectedConnectors.includes(conn.id);
                const unavailable = count === 0 && !checked;
                return (
                  <label
                    key={conn.id}
                    className={`inline-flex items-center gap-1.5 text-[11px] cursor-pointer ${
                      unavailable ? 'text-slate-400' : 'text-slate-800'
                    }`}
                    title={
                      count > 0
                        ? `${count} entrée(s) disponible(s)`
                        : 'Aucune entrée disponible pour cette source dans le flux actuel'
                    }
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={unavailable}
                      onChange={() => toggleConnector(conn.id)}
                      className="rounded border-slate-300"
                    />
                    <span>{conn.label}</span>
                    <span className="font-mono text-[10px] text-slate-500">({count})</span>
                  </label>
                );
              })}
            </div>

            <button
              type="button"
              onClick={resetFilters}
              className="text-[11px] text-blue-700 hover:underline cursor-pointer"
            >
              Réinitialiser les filtres
            </button>
          </div>
        </div>

        {/* Log Entries Viewport */}
        <div className="flex-none sm:flex-1 overflow-auto bg-white print-expand">
          {loading && !feed ? (
            <div className="p-6 space-y-2.5">
              {[1, 2, 3, 4, 5].map((k) => (
                <div key={k} className="h-8 bg-slate-100 rounded animate-pulse" />
              ))}
            </div>
          ) : !feed || feed.entries.length === 0 ? (
            <div className="p-10 text-center space-y-1.5">
              <div className="text-sm font-medium text-slate-800">
                {feed?.status.state === 'error'
                  ? 'Impossible de récupérer les journaux depuis l’API distante.'
                  : feed?.status.total_available === 0
                    ? 'Aucun journal d’équipement disponible.'
                    : 'Aucun journal ne correspond aux filtres sélectionnés.'}
              </div>
              <p className="text-xs text-slate-500">
                {feed?.status.state === 'error'
                  ? 'Vérifiez la disponibilité du service configuré dans EQUIPMENT_LOGS_API_URL puis cliquez sur Actualiser.'
                  : 'Élargissez la période, changez d’équipement ou réinitialisez les filtres.'}
              </p>
            </div>
          ) : (
            <table className="w-full text-xs border-collapse">
              <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-600 z-10">
                <tr>
                  <th className="text-left px-4 py-2 font-medium whitespace-nowrap">Horodatage (UTC)</th>
                  <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Source</th>
                  <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Sévérité</th>
                  <th className="text-left px-3 py-2 font-medium whitespace-nowrap">Équipement</th>
                  <th className="text-left px-4 py-2 font-medium">Détail / Mesures reçues</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono text-[11px]">
                {feed.entries.map((entry) => {
                  const sev = SEVERITY_META[entry.severity];
                  return (
                    <tr key={entry.id} className="hover:bg-slate-50">
                      <td className="px-4 py-2 text-slate-600 whitespace-nowrap">
                        {formatTimestamp(entry.timestamp)}
                      </td>
                      <td className="px-3 py-2 font-sans font-medium text-slate-700 whitespace-nowrap">
                        {CONNECTOR_LABELS[entry.connector]}
                      </td>
                      <td className={`px-3 py-2 font-sans whitespace-nowrap ${sev.className}`}>
                        {sev.label}
                      </td>
                      <td className="px-3 py-2 font-semibold text-slate-900 whitespace-nowrap">
                        {entry.node_id}
                      </td>
                      <td className="px-4 py-2 text-slate-700 break-words">
                        {entry.message}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-2.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
          <span>
            La fenêtre de période est ancrée sur l’horodatage le plus récent du flux afin de permettre l’inspection des archives historiques.
          </span>
          <span className="font-mono">
            Affichage max : 150 entrées · Mode : {streaming ? `SSE (${intervalSec} s)` : 'Pause'}
          </span>
        </div>
      </div>
    </div>
  );
}
