import type {
  EquipmentLogConnector,
  EquipmentLogEntry,
  EquipmentLogStreamEntry,
  EquipmentLogsFeedResponse,
  LogSeverity,
} from '../../shared/types.js';
import { detectLogOrigin, parseEquipmentLogContent } from './logTrainingAgent.js';

const MAX_REMOTE_BYTES = 4_500_000;
const DEFAULT_REMOTE_TIMEOUT_MS = 5_000;

export interface EquipmentLogsQuery {
  nodeId?: string;
  connectors?: EquipmentLogConnector[];
  severity?: LogSeverity;
  windowMinutes?: number;
  search?: string;
  limit?: number;
}

export interface UrlValidationResult {
  ok: true;
  url: string;
  displayHost: string;
}

export interface UrlValidationError {
  ok: false;
  error: string;
}

export function validateEquipmentLogsUrl(
  rawUrl: string | undefined
): UrlValidationResult | UrlValidationError {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Variable EQUIPMENT_LOGS_API_URL non configurée.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: 'URL EQUIPMENT_LOGS_API_URL invalide (format http:// ou https:// attendu).',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: `Protocole non autorisé pour EQUIPMENT_LOGS_API_URL (${parsed.protocol}). Utilisez http:// ou https://.`,
    };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    return {
      ok: false,
      error: 'Adresse de métadonnées non autorisée pour EQUIPMENT_LOGS_API_URL.',
    };
  }
  // Never expose embedded credentials or query strings/tokens to the browser client
  const displayHost = `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  return { ok: true, url: parsed.toString(), displayHost };
}

export function classifyConnector(
  sourceText: string,
  detectedFormat: 'csv' | 'json' | 'syslog' | 'sample' | 'excel' | 'snmp',
  fromRemoteApi = false
): EquipmentLogConnector {
  if (/\b(snmp|trap|oid|mib|v2c|v3|ifoperstatus|ifadminstatus)\b/i.test(sourceText)) {
    return 'snmp';
  }
  if (
    detectedFormat === 'syslog' ||
    /\b(syslog|rfc\s?3164|rfc\s?5424|journald|daemon)\b/i.test(sourceText)
  ) {
    return 'syslog';
  }
  if (
    /\b(nms|oss|netconf|restconf|corba|alarme?|critical|major|minor|los|lof|ais|rdi)\b/i.test(
      sourceText
    )
  ) {
    return 'nms';
  }
  if (fromRemoteApi) return 'nms';
  return 'local_archive';
}

export function deriveEntrySeverity(
  entry: EquipmentLogEntry,
  rawContext = ''
): LogSeverity {
  if (/\b(critical|critique|emerg|emergency|alert|fatal|link_down|los|lof)\b/i.test(rawContext)) {
    return 'critical';
  }
  if (/\b(major|majeur|error|err|fec_fail|ais)\b/i.test(rawContext)) {
    return 'major';
  }
  if (/\b(warn|warning|minor|mineur|degrad|rdi)\b/i.test(rawContext)) {
    return 'warning';
  }

  const missing = new Set(entry.missing_fields ?? []);
  if (!missing.has('rx_power_dbm') && entry.rx_power_dbm <= -75) {
    return 'critical';
  }
  if (!missing.has('ber') && entry.ber >= 1e-4) {
    return 'critical';
  }
  if (!missing.has('snr_db') && entry.snr_db <= 15) {
    return 'critical';
  }
  if (!missing.has('rx_power_dbm') && entry.rx_power_dbm <= -65) {
    return 'major';
  }
  if (!missing.has('ber') && entry.ber >= 1e-5) {
    return 'warning';
  }
  if (!missing.has('latency_ms') && entry.latency_ms >= 32) {
    return 'warning';
  }
  if (entry.outlier_flags && entry.outlier_flags.length > 0) {
    return 'warning';
  }
  return 'info';
}

function buildMeasuredMetrics(entry: EquipmentLogEntry): EquipmentLogStreamEntry['metrics'] {
  const missing = new Set(entry.missing_fields ?? []);
  const metrics: NonNullable<EquipmentLogStreamEntry['metrics']> = {};
  if (!missing.has('tx_power_dbm')) metrics.tx_power_dbm = entry.tx_power_dbm;
  if (!missing.has('rx_power_dbm')) metrics.rx_power_dbm = entry.rx_power_dbm;
  if (!missing.has('snr_db')) metrics.snr_db = entry.snr_db;
  if (!missing.has('throughput_mbps')) metrics.throughput_mbps = entry.throughput_mbps;
  if (!missing.has('ber')) metrics.ber = entry.ber;
  if (!missing.has('latency_ms')) metrics.latency_ms = entry.latency_ms;
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

function buildMetricSummary(
  entry: EquipmentLogEntry,
  metrics: EquipmentLogStreamEntry['metrics']
): string {
  const parts: string[] = [];
  if (metrics?.tx_power_dbm !== undefined) parts.push(`Tx ${metrics.tx_power_dbm.toFixed(1)} dBm`);
  if (metrics?.rx_power_dbm !== undefined) parts.push(`Rx ${metrics.rx_power_dbm.toFixed(1)} dBm`);
  if (metrics?.snr_db !== undefined) parts.push(`SNR ${metrics.snr_db.toFixed(1)} dB`);
  if (metrics?.throughput_mbps !== undefined) {
    parts.push(`Débit ${metrics.throughput_mbps.toFixed(1)} Mbps`);
  }
  if (metrics?.ber !== undefined) parts.push(`BER ${metrics.ber.toExponential(1)}`);
  if (metrics?.latency_ms !== undefined) parts.push(`Latence ${metrics.latency_ms.toFixed(1)} ms`);
  if (entry.outlier_flags && entry.outlier_flags.length > 0) {
    parts.push(`Hors plage : ${entry.outlier_flags[0]}`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'Relevé équipement reçu (métriques partielles)';
}

export function buildStreamEntriesFromLogs(
  entries: EquipmentLogEntry[],
  options: {
    sourceName: string;
    originLabel: string;
    detectedFormat: 'csv' | 'json' | 'syslog' | 'sample' | 'excel' | 'snmp';
    rawContentHint?: string;
    fromRemoteApi?: boolean;
  }
): EquipmentLogStreamEntry[] {
  const connector = classifyConnector(
    options.rawContentHint || `${options.sourceName} ${options.originLabel}`,
    options.detectedFormat,
    options.fromRemoteApi
  );

  // Sort most recent first so the live viewer always shows latest events at the top
  const sorted = [...entries].sort(
    (a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)
  );

  return sorted.map((entry, idx) => {
    const metrics = buildMeasuredMetrics(entry);
    const severity = deriveEntrySeverity(entry, options.rawContentHint ? '' : options.sourceName);
    return {
      id: `${connector}-${entry.node_id}-${entry.timestamp}-${idx}`,
      timestamp: entry.timestamp,
      node_id: entry.node_id,
      connector,
      severity,
      origin_label: options.originLabel,
      message: buildMetricSummary(entry, metrics),
      metrics,
    };
  });
}

function emptyConnectorCounts(): Record<EquipmentLogConnector, number> {
  return {
    nms: 0,
    snmp: 0,
    syslog: 0,
    local_archive: 0,
  };
}

export function filterAndBuildFeedResponse(
  allEntries: EquipmentLogStreamEntry[],
  statusBase: {
    state: EquipmentLogsFeedResponse['status']['state'];
    live_api_configured: boolean;
    api_host: string | null;
    active_source_name: string;
    active_origin_label: string;
    notice: string | null;
    error: string | null;
  },
  query: EquipmentLogsQuery = {}
): EquipmentLogsFeedResponse {
  const counts = emptyConnectorCounts();
  const nodeSet = new Set<string>();
  let latestMs = -Infinity;

  for (const e of allEntries) {
    counts[e.connector] += 1;
    nodeSet.add(e.node_id);
    const ms = Date.parse(e.timestamp);
    if (Number.isFinite(ms) && ms > latestMs) latestMs = ms;
  }

  const supportedConnectors = (Object.keys(counts) as EquipmentLogConnector[]).filter(
    (c) => counts[c] > 0
  );
  const availableNodes = Array.from(nodeSet).sort();
  const referenceTimestamp = Number.isFinite(latestMs)
    ? new Date(latestMs).toISOString()
    : null;

  let filtered = allEntries;

  if (query.nodeId && query.nodeId.trim()) {
    const target = query.nodeId.trim();
    filtered = filtered.filter((e) => e.node_id === target);
  }

  if (query.connectors && query.connectors.length > 0) {
    const allowed = new Set(query.connectors);
    filtered = filtered.filter((e) => allowed.has(e.connector));
  }

  if (query.severity) {
    filtered = filtered.filter((e) => e.severity === query.severity);
  }

  if (query.windowMinutes && query.windowMinutes > 0 && Number.isFinite(latestMs)) {
    // Anchor window to the latest timestamp in the feed so historical archives (e.g. OpenRainER 2022) remain inspectable
    const cutoffMs = latestMs - query.windowMinutes * 60_000;
    filtered = filtered.filter((e) => {
      const ms = Date.parse(e.timestamp);
      return Number.isFinite(ms) && ms >= cutoffMs;
    });
  }

  if (query.search && query.search.trim()) {
    const q = query.search.trim().toLowerCase();
    filtered = filtered.filter(
      (e) =>
        e.node_id.toLowerCase().includes(q) ||
        e.message.toLowerCase().includes(q) ||
        e.origin_label.toLowerCase().includes(q) ||
        e.connector.toLowerCase().includes(q)
    );
  }

  const limit = Math.max(1, Math.min(500, Math.round(query.limit ?? 150)));
  const sliced = filtered.slice(0, limit);

  return {
    status: {
      ...statusBase,
      state:
        statusBase.state === 'error'
          ? 'error'
          : allEntries.length === 0
            ? 'empty'
            : statusBase.state,
      supported_connectors: supportedConnectors,
      connector_counts: counts,
      available_nodes: availableNodes,
      last_updated_at: new Date().toISOString(),
      reference_timestamp: referenceTimestamp,
      total_available: allEntries.length,
      filtered_count: filtered.length,
    },
    entries: sliced,
  };
}

export async function fetchRemoteEquipmentLogs(
  rawUrl: string | undefined,
  options?: {
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    parentSignal?: AbortSignal;
  }
): Promise<
  | {
      ok: true;
      displayHost: string;
      entries: EquipmentLogEntry[];
      streamEntries: EquipmentLogStreamEntry[];
      format: 'csv' | 'json' | 'syslog';
      sourceName: string;
      originLabel: string;
      skippedRows: number;
      warnings: string[];
    }
  | {
      ok: false;
      displayHost: string | null;
      error: string;
    }
> {
  const validation = validateEquipmentLogsUrl(rawUrl);
  if (!validation.ok) {
    return { ok: false, displayHost: null, error: validation.error };
  }

  const fetchImpl = options?.fetchFn ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort();
  options?.parentSignal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const res = await fetchImpl(validation.url, {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/plain, text/csv',
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        ok: false,
        displayHost: validation.displayHost,
        error: `L’API distante (${validation.displayHost}) a répondu avec le statut HTTP ${res.status}.`,
      };
    }

    const text = await res.text();
    if (text.length > MAX_REMOTE_BYTES) {
      return {
        ok: false,
        displayHost: validation.displayHost,
        error: `Réponse de l’API distante trop volumineuse (limite 4,5 Mo).`,
      };
    }

    const parsed = parseEquipmentLogContent(text, validation.displayHost);
    if (parsed.entries.length === 0) {
      return {
        ok: false,
        displayHost: validation.displayHost,
        error:
          parsed.warnings[0] ||
          `Aucune entrée exploitable reçue depuis ${validation.displayHost} (formats acceptés : JSON, CSV ou Syslog).`,
      };
    }

    const detected = detectLogOrigin(
      text,
      validation.displayHost,
      parsed.format,
      parsed.entries
    );

    const streamEntries = buildStreamEntriesFromLogs(parsed.entries, {
      sourceName: validation.displayHost,
      originLabel: detected.originLabel,
      detectedFormat: parsed.format,
      rawContentHint: text.slice(0, 4096),
      fromRemoteApi: true,
    });

    return {
      ok: true,
      displayHost: validation.displayHost,
      entries: parsed.entries,
      streamEntries,
      format: parsed.format,
      sourceName: detected.sourceName,
      originLabel: detected.originLabel,
      skippedRows: parsed.skippedRows,
      warnings: parsed.warnings,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      displayHost: validation.displayHost,
      error: isAbort
        ? `Délai d’attente dépassé (${Math.round(timeoutMs / 1000)} s) lors de la connexion à ${validation.displayHost}.`
        : `Erreur réseau lors de la lecture de ${validation.displayHost}.`,
    };
  } finally {
    clearTimeout(timer);
    options?.parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

export function parseEquipmentLogsQuery(rawQuery: Record<string, unknown>): EquipmentLogsQuery {
  const validConnectors: EquipmentLogConnector[] = ['nms', 'snmp', 'syslog', 'local_archive'];
  const validSeverities: LogSeverity[] = ['info', 'warning', 'major', 'critical'];

  const nodeId = typeof rawQuery.node_id === 'string' && rawQuery.node_id.trim()
    ? rawQuery.node_id.trim()
    : undefined;

  let connectors: EquipmentLogConnector[] | undefined;
  if (typeof rawQuery.connectors === 'string' && rawQuery.connectors.trim()) {
    const list = rawQuery.connectors
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s): s is EquipmentLogConnector =>
        validConnectors.includes(s as EquipmentLogConnector)
      );
    if (list.length > 0) connectors = Array.from(new Set(list));
  }

  let severity: LogSeverity | undefined;
  if (typeof rawQuery.severity === 'string') {
    const s = rawQuery.severity.trim().toLowerCase();
    if (validSeverities.includes(s as LogSeverity)) {
      severity = s as LogSeverity;
    }
  }

  const winRaw = Number(rawQuery.window_minutes);
  const windowMinutes =
    Number.isFinite(winRaw) && winRaw > 0 ? Math.min(10080, Math.round(winRaw)) : undefined;

  const limitRaw = Number(rawQuery.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(500, Math.round(limitRaw)) : 150;

  const search = typeof rawQuery.search === 'string' && rawQuery.search.trim()
    ? rawQuery.search.trim().slice(0, 120)
    : undefined;

  return { nodeId, connectors, severity, windowMinutes, search, limit };
}
