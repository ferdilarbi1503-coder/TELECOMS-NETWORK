import type {
  Agent1Result,
  ConfidenceLevel,
  DataQualityFieldStat,
  DataQualityReport,
  EquipmentLogEntry,
  ModulationOrder,
  NodeForecastSeries,
  TechPresetId,
  TrainingEpochMetric,
  UsualMetric,
  ValidationStatus,
} from '../../shared/types.js';
import { clip } from '../rng.js';
import { generateSampleEquipmentLogs } from './sampleLogs.js';
import { rxFloorDbm } from './theoreticalSimAgent.js';
import { clampHorizon, formatHorizon } from '../../shared/horizon.js';
import { checkRxModel, inTrainedBand, predictRxChange, rxFeatures, rxHorizon, rxModelAccepted, rxSamples, usualValue } from './rxForecast.js';
import { RX_FORECAST } from './rxForecastWeights.js';

/** Operating thresholds checked on each equipment's latest measurement. */
const SNR_MIN_DB = 18;
const BER_MAX = 1e-5;
const TEMP_MAX_C = 62;
const LOAD_MAX = 0.8;

const MIN_TRAIN_SAMPLES = 10;
const MIN_VAL_SAMPLES = 4;

type MetricKind = 'rate_mbps' | 'power_dbm' | 'time_ms' | 'freq_ghz' | 'bw_mhz' | 'dist_km' | 'plain';

interface ParsedUnitValue {
  value: number;
  converted?: string;
}

/**
 * Parse a raw numeric value while honoring common telecommunications unit suffixes.
 * Returns null when the field is absent or cannot be parsed.
 */
export function parseValueWithUnit(raw: unknown, kind: MetricKind = 'plain'): ParsedUnitValue | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { value: raw } : null;
  }
  if (typeof raw !== 'string') return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  const match = trimmed.match(/^([-+]?\d+(?:[.,]\d+)?(?:[eE][-+]?\d+)?)\s*([a-zA-Z%°µ/]+)?$/);
  if (!match) return null;

  const num = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(num)) return null;

  const unit = (match[2] ?? '').toLowerCase();
  if (!unit) return { value: num };

  if (kind === 'rate_mbps') {
    if (unit === 'gbps' || unit === 'gb/s' || unit === 'gbit/s') {
      return { value: num * 1000, converted: `${trimmed} → ${(num * 1000).toFixed(2)} Mbps` };
    }
    if (unit === 'kbps' || unit === 'kb/s' || unit === 'kbit/s') {
      return { value: num / 1000, converted: `${trimmed} → ${(num / 1000).toFixed(4)} Mbps` };
    }
    if (unit === 'bps' || unit === 'b/s' || unit === 'bit/s') {
      return { value: num / 1e6, converted: `${trimmed} → ${(num / 1e6).toFixed(6)} Mbps` };
    }
    if (unit === 'mbps' || unit === 'mb/s' || unit === 'mbit/s') {
      return { value: num };
    }
    return null;
  }

  if (kind === 'power_dbm') {
    if (unit === 'w' || unit === 'watt' || unit === 'watts') {
      if (num <= 0) return null;
      const dbm = 10 * Math.log10(num * 1000);
      return { value: dbm, converted: `${trimmed} → ${dbm.toFixed(2)} dBm` };
    }
    if (unit === 'mw') {
      if (num <= 0) return null;
      const dbm = 10 * Math.log10(num);
      return { value: dbm, converted: `${trimmed} → ${dbm.toFixed(2)} dBm` };
    }
    if (unit === 'dbm') {
      return { value: num };
    }
    return null;
  }

  if (kind === 'time_ms') {
    if (unit === 's' || unit === 'sec' || unit === 'second' || unit === 'seconds') {
      return { value: num * 1000, converted: `${trimmed} → ${(num * 1000).toFixed(2)} ms` };
    }
    if (unit === 'us' || unit === 'µs') {
      return { value: num / 1000, converted: `${trimmed} → ${(num / 1000).toFixed(4)} ms` };
    }
    if (unit === 'ms') {
      return { value: num };
    }
    return null;
  }

  if (kind === 'freq_ghz') {
    if (unit === 'mhz') {
      return { value: num / 1000, converted: `${trimmed} → ${(num / 1000).toFixed(4)} GHz` };
    }
    if (unit === 'thz') {
      return { value: num * 1000, converted: `${trimmed} → ${(num * 1000).toFixed(1)} GHz` };
    }
    if (unit === 'ghz') {
      return { value: num };
    }
    return null;
  }

  if (kind === 'bw_mhz') {
    if (unit === 'ghz') {
      return { value: num * 1000, converted: `${trimmed} → ${(num * 1000).toFixed(2)} MHz` };
    }
    if (unit === 'khz') {
      return { value: num / 1000, converted: `${trimmed} → ${(num / 1000).toFixed(4)} MHz` };
    }
    if (unit === 'hz') {
      return { value: num / 1e6, converted: `${trimmed} → ${(num / 1e6).toFixed(6)} MHz` };
    }
    if (unit === 'mhz') {
      return { value: num };
    }
    return null;
  }

  if (kind === 'dist_km') {
    if (unit === 'm' || unit === 'meter' || unit === 'meters') {
      return { value: num / 1000, converted: `${trimmed} → ${(num / 1000).toFixed(3)} km` };
    }
    if (unit === 'km') {
      return { value: num };
    }
    return null;
  }

  // Plain numeric (allows %, dB, °C, bit/bit)
  if (unit === '%' || unit === 'db' || unit === 'c' || unit === '°c' || unit === 'bit/bit') {
    return { value: num };
  }
  return null;
}

function normalizeTech(raw: unknown): TechPresetId | undefined {
  const s = String(raw ?? '').toLowerCase();
  if (s.includes('mmw') || s.includes('60g') || /\be-?band\b/.test(s)) return 'mmwave_60ghz';
  if (s.includes('5g') || /\bnr\b/.test(s) || s.includes('gnb') || s.includes('gnodeb')) return 'nr_5g_3500';
  if (s.includes('4g') || s.includes('lte') || s.includes('enodeb') || s.includes('enb')) return 'lte_1800';
  if (s.includes('3g') || s.includes('umts') || s.includes('wcdma') || s.includes('nodeb')) return 'umts_2100';
  if (s.includes('2g') || s.includes('gsm') || s.includes('bts')) return 'gsm_900';
  if (s.includes('fh') || s.includes('micro') || s.includes('faisceau') || s.includes('18')) return 'microwave_18ghz';
  return undefined;
}

/** A recent slope says little hours ahead: past 1 h it weighs less and less. */
const trendMinutes = (minutes: number) => (minutes <= 60 ? minutes : 60 * (1 + Math.log(minutes / 60)));

export function inferTechFromNodeId(nodeId: string): TechPresetId {
  const s = nodeId.toUpperCase();
  if (s.includes('MMW') || s.includes('60G') || /(^|[^A-Z])E-?BAND/.test(s)) return 'mmwave_60ghz';
  if (s.includes('GNB') || s.includes('GNODEB') || s.includes('5G') || /(^|[^A-Z])NR([^A-Z]|$)/.test(s)) return 'nr_5g_3500';
  if (s.includes('ENB') || s.includes('LTE') || s.includes('4G')) return 'lte_1800';
  if (s.includes('NODEB') || s.includes('UMTS') || s.includes('3G')) return 'umts_2100';
  if (s.includes('BTS') || s.includes('GSM') || s.includes('2G')) return 'gsm_900';
  return 'microwave_18ghz';
}

function normalizeModulation(raw: unknown): ModulationOrder | undefined {
  const parsed = parseValueWithUnit(raw, 'plain');
  if (parsed) {
    const v = parsed.value;
    if (v >= 512) return 1024;
    if (v >= 128) return 256;
    if (v >= 32) return 64;
    if (v >= 8) return 16;
    return 4;
  }
  const s = String(raw ?? '').toUpperCase();
  if (s.includes('QPSK')) return 4;
  const m = s.match(/(\d+)\s*-?\s*QAM/);
  if (m) return normalizeModulation(Number(m[1]));
  return undefined;
}

/** Column-name normalisation shared by every importer (BOM, accents, case, punctuation). */
export function normalizeColumnKey(key: string): string {
  return key
    .replace(/^\uFEFF/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    // CJK ideographs are kept: operator exports (e.g. China Mobile, Huawei U2000/NCE) use Chinese headers
    .replace(/[^a-z0-9\u3400-\u4dbf\u4e00-\u9fff]/g, '');
}

export function pickField(obj: Record<string, unknown>, aliases: readonly string[]): unknown {
  for (const key of Object.keys(obj)) {
    const k = normalizeColumnKey(key);
    for (const a of aliases) {
      if (k === a) return obj[key];
    }
  }
  return undefined;
}

/** Aliases (already normalised) recognised for each measurement column. */
export const MEASUREMENT_ALIASES = {
  node_id: [
    'nodeid', 'node', 'equipmentid', 'equipment', 'equipementid', 'equipement', 'noeud',
    'host', 'hostname', 'site', 'link', 'linkid', 'liaison', 'ne', 'nename', 'neid',
    'networkelement', 'elementreseau', 'device', 'devicename',
    // Chinese: NE name, device name, NE
    '网元名称', '设备名称', '网元', '网元名',
  ],
  timestamp: [
    'timestamp', 'time', 'date', 'datetime', 'ts', 'horodatage', 'dateheure', 'heure',
    // Chinese: timestamp, time, collection time, start time
    '时间戳', '时间', '采集时间', '开始时间', '统计时间',
  ],
  tech_type: ['techtype', 'tech', 'technology', 'technologie', 'type'],
  throughput_mbps: ['throughputmbps', 'throughput', 'trafficmbps', 'traffic', 'debit', 'bitrate', 'ratembps'],
  tx_rate_mbps: ['txratembps', 'txrate', 'txmbps', 'debittransmis'],
  rx_rate_mbps: ['rxratembps', 'rxrate', 'rxmbps', 'debitrecu'],
  capacity_mbps: ['capacitymbps', 'capacity', 'maxcapacity', 'capacite'],
  tx_power_dbm: ['txpowerdbm', 'txpower', 'txdbm', 'ptx', 'eirp', 'tx', 'puissanceemise', 'txlevel'],
  rx_power_dbm: ['rxpowerdbm', 'rxpower', 'rxdbm', 'rsldbm', 'rsl', 'prx', 'rsrp', 'rx', 'puissancerecue', 'rxlevel'],
  snr_db: ['snrdb', 'snr', 'sinrdb', 'sinr', 'osnr', 'cnr'],
  ber: ['ber', 'biterrorrate', 'tauxerreur', 'prefecber', 'tebe'],
  packet_loss_pct: ['packetlosspct', 'packetloss', 'plr', 'pertepaquets'],
  latency_ms: ['latencyms', 'latency', 'latence', 'rtt', 'delay'],
  jitter_ms: ['jitterms', 'jitter', 'gigue'],
  temperature_c: ['temperaturec', 'temperature', 'temp'],
  cpu_usage: ['cpuusage', 'cpu', 'cpuload'],
  distance_km: ['distancekm', 'distance', 'dist', 'longueur'],
  frequency_ghz: ['frequencyghz', 'frequency', 'freq', 'freqghz', 'frequence'],
  bandwidth_mhz: ['bandwidthmhz', 'bandwidth', 'bw', 'bande', 'channelwidth'],
  modulation: ['modulation', 'mod', 'qam', 'acm'],
  site_lat: ['sitelat', 'lat', 'latitude', 'site0lat', 'sitealat', 'lata', 'nelat', 'gpslat'],
  site_lon: ['sitelon', 'lon', 'lng', 'longitude', 'site0lon', 'sitealon', 'lona', 'nelon', 'gpslon'],
  peer_lat: ['site1lat', 'siteblat', 'latb', 'farendlat', 'remotelat'],
  peer_lon: ['site1lon', 'siteblon', 'lonb', 'farendlon', 'remotelon'],
} as const satisfies Record<string, readonly string[]>;

const A: Record<keyof typeof MEASUREMENT_ALIASES, readonly string[]> = MEASUREMENT_ALIASES;

function defaultNominalForTech(tech: TechPresetId) {
  if (tech === 'gsm_900') return { tx: 43, rx: -75, cap: 1 };
  if (tech === 'umts_2100') return { tx: 43, rx: -80, cap: 42 };
  if (tech === 'lte_1800') return { tx: 46, rx: -80, cap: 150 };
  if (tech === 'nr_5g_3500') return { tx: 43, rx: -72, cap: 1000 };
  if (tech === 'mmwave_60ghz') return { tx: 20, rx: -52, cap: 1000 };
  return { tx: 24, rx: -41, cap: 420 };
}

/** Site coordinates in decimal degrees; a pair is kept only when both values are valid. */
function coordinates(
  obj: Record<string, unknown>
): Pick<EquipmentLogEntry, 'site_lat' | 'site_lon' | 'peer_lat' | 'peer_lon'> {
  const num = (aliases: readonly string[]) => {
    const raw = pickField(obj, aliases);
    const v = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim().replace(',', '.')) : NaN;
    return raw === '' || raw === null || raw === undefined ? NaN : v;
  };
  const pair = (latAliases: readonly string[], lonAliases: readonly string[]) => {
    const lat = num(latAliases);
    const lon = num(lonAliases);
    return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0)
      ? { lat, lon }
      : null;
  };
  const a = pair(A.site_lat, A.site_lon);
  const b = pair(A.peer_lat, A.peer_lon);
  return {
    ...(a ? { site_lat: a.lat, site_lon: a.lon } : {}),
    ...(b ? { peer_lat: b.lat, peer_lon: b.lon } : {}),
  };
}

export function mapRawObjectToEntry(obj: Record<string, unknown>, idx: number): EquipmentLogEntry | null {
  const nodeRaw = pickField(obj, A.node_id);
  const nodeId = String(nodeRaw ?? '').trim();
  if (!nodeId) return null;

  const missingFields: string[] = [];
  const outlierFlags: string[] = [];
  const unitConversions: string[] = [];

  const tsRaw = pickField(obj, A.timestamp);
  let timestampEstimated = false;
  let ts: string;
  if (tsRaw instanceof Date && !Number.isNaN(tsRaw.getTime())) {
    ts = tsRaw.toISOString();
  } else if (typeof tsRaw === 'string' && tsRaw.trim() && !Number.isNaN(Date.parse(tsRaw))) {
    ts = new Date(tsRaw).toISOString();
  } else {
    ts = new Date(Date.now() - Math.max(0, 50 - idx) * 60_000).toISOString();
    timestampEstimated = true;
    missingFields.push('timestamp');
  }

  const techExplicit = normalizeTech(pickField(obj, A.tech_type));
  const tech = techExplicit ?? inferTechFromNodeId(nodeId);
  if (!techExplicit) missingFields.push('tech_type');
  const defaults = defaultNominalForTech(tech);

  const track = (field: string, res: ParsedUnitValue | null): number | null => {
    if (!res) {
      missingFields.push(field);
      return null;
    }
    if (res.converted) unitConversions.push(`${field}: ${res.converted}`);
    return res.value;
  };

  const thrParsed = parseValueWithUnit(pickField(obj, A.throughput_mbps), 'rate_mbps');
  const txRateParsed = parseValueWithUnit(pickField(obj, A.tx_rate_mbps), 'rate_mbps');
  const rxRateParsed = parseValueWithUnit(pickField(obj, A.rx_rate_mbps), 'rate_mbps');

  const thrRaw = thrParsed ? thrParsed.value : null;
  if (thrParsed?.converted) unitConversions.push(`throughput_mbps: ${thrParsed.converted}`);
  const txRateRaw = txRateParsed ? txRateParsed.value : null;
  if (txRateParsed?.converted) unitConversions.push(`tx_rate_mbps: ${txRateParsed.converted}`);
  const rxRateRaw = rxRateParsed ? rxRateParsed.value : null;
  if (rxRateParsed?.converted) unitConversions.push(`rx_rate_mbps: ${rxRateParsed.converted}`);

  if (thrRaw === null && txRateRaw === null && rxRateRaw === null) {
    missingFields.push('throughput_mbps');
  }
  const finalThroughputRaw =
    thrRaw !== null
      ? thrRaw
      : rxRateRaw !== null || txRateRaw !== null
        ? Math.max(rxRateRaw ?? 0, (txRateRaw ?? 0) * 0.98)
        : defaults.cap * 0.5;

  if (finalThroughputRaw < 0 || finalThroughputRaw > 100_000) {
    outlierFlags.push(`throughput_mbps hors plage physique (${finalThroughputRaw})`);
  }
  const finalThroughput = clip(finalThroughputRaw, 0, 100_000);
  const txRate = clip(txRateRaw ?? finalThroughput * 1.01, 0, 100_000);
  const rxRate = clip(rxRateRaw ?? finalThroughput, 0, 100_000);

  const capVal = track('capacity_mbps', parseValueWithUnit(pickField(obj, A.capacity_mbps), 'rate_mbps'));
  const capacity = Math.max(finalThroughput, capVal !== null && capVal > 0 ? capVal : defaults.cap);

  const txPwrVal = track('tx_power_dbm', parseValueWithUnit(pickField(obj, A.tx_power_dbm), 'power_dbm'));
  const rxPwrVal = track('rx_power_dbm', parseValueWithUnit(pickField(obj, A.rx_power_dbm), 'power_dbm'));
  const snrVal = track('snr_db', parseValueWithUnit(pickField(obj, A.snr_db), 'plain'));
  const berVal = track('ber', parseValueWithUnit(pickField(obj, A.ber), 'plain'));
  const pktLossVal = track('packet_loss_pct', parseValueWithUnit(pickField(obj, A.packet_loss_pct), 'plain'));
  const latVal = track('latency_ms', parseValueWithUnit(pickField(obj, A.latency_ms), 'time_ms'));
  const jitterVal = track('jitter_ms', parseValueWithUnit(pickField(obj, A.jitter_ms), 'time_ms'));
  const tempVal = track('temperature_c', parseValueWithUnit(pickField(obj, A.temperature_c), 'plain'));
  const cpuVal = track('cpu_usage', parseValueWithUnit(pickField(obj, A.cpu_usage), 'plain'));

  // Physical range checks recorded BEFORE clipping
  if (txPwrVal !== null && (txPwrVal < -30 || txPwrVal > 65)) {
    outlierFlags.push(`tx_power_dbm hors plage (${txPwrVal.toFixed(1)} dBm)`);
  }
  if (rxPwrVal !== null && (rxPwrVal < -130 || rxPwrVal > 20)) {
    outlierFlags.push(`rx_power_dbm hors plage (${rxPwrVal.toFixed(1)} dBm)`);
  }
  if (snrVal !== null && (snrVal < -20 || snrVal > 65)) {
    outlierFlags.push(`snr_db hors plage (${snrVal.toFixed(1)} dB)`);
  }
  if (berVal !== null && (berVal < 0 || berVal > 0.5)) {
    outlierFlags.push(`ber hors plage (${berVal})`);
  }
  if (pktLossVal !== null && (pktLossVal < 0 || pktLossVal > 100)) {
    outlierFlags.push(`packet_loss_pct hors plage (${pktLossVal}%)`);
  }
  if (latVal !== null && (latVal < 0 || latVal > 5000)) {
    outlierFlags.push(`latency_ms hors plage (${latVal} ms)`);
  }
  if (tempVal !== null && (tempVal < -40 || tempVal > 125)) {
    outlierFlags.push(`temperature_c hors plage (${tempVal} °C)`);
  }

  let normalizedCpu = cpuVal;
  if (cpuVal !== null && cpuVal > 1 && cpuVal <= 100) {
    normalizedCpu = cpuVal / 100;
    unitConversions.push(`cpu_usage: ${cpuVal}% → ${normalizedCpu.toFixed(3)}`);
  } else if (cpuVal !== null && (cpuVal < 0 || cpuVal > 100)) {
    outlierFlags.push(`cpu_usage hors plage (${cpuVal})`);
  }

  const distParsed = parseValueWithUnit(pickField(obj, A.distance_km), 'dist_km');
  if (distParsed?.converted) unitConversions.push(`distance_km: ${distParsed.converted}`);
  const freqParsed = parseValueWithUnit(pickField(obj, A.frequency_ghz), 'freq_ghz');
  if (freqParsed?.converted) unitConversions.push(`frequency_ghz: ${freqParsed.converted}`);
  const bwParsed = parseValueWithUnit(pickField(obj, A.bandwidth_mhz), 'bw_mhz');
  if (bwParsed?.converted) unitConversions.push(`bandwidth_mhz: ${bwParsed.converted}`);
  const modRaw = pickField(obj, A.modulation);

  const txPower = clip(txPwrVal ?? defaults.tx, -30, 65);
  const rxPower = clip(rxPwrVal ?? defaults.rx, -130, 20);
  const snr = clip(snrVal ?? 22, -20, 65);
  const ber = clip(berVal ?? 1e-7, 1e-12, 0.5);
  const packetLoss = clip(pktLossVal ?? 0.05, 0, 100);
  const latency = clip(latVal ?? 8, 0.1, 5000);
  const jitter = clip(jitterVal ?? latency * 0.15, 0, 500);
  const temp = clip(tempVal ?? 45, -40, 125);
  const cpu = clip(normalizedCpu ?? finalThroughput / Math.max(capacity, 1), 0, 1);

  return {
    timestamp: ts,
    node_id: nodeId,
    tech_type: tech,
    tx_rate_mbps: Number(txRate.toFixed(2)),
    rx_rate_mbps: Number(rxRate.toFixed(2)),
    throughput_mbps: Number(finalThroughput.toFixed(2)),
    capacity_mbps: Number(Math.max(10, capacity).toFixed(2)),
    tx_power_dbm: Number(txPower.toFixed(2)),
    rx_power_dbm: Number(rxPower.toFixed(2)),
    snr_db: Number(snr.toFixed(2)),
    ber: Number(ber.toExponential(2)),
    packet_loss_pct: Number(packetLoss.toFixed(4)),
    latency_ms: Number(latency.toFixed(2)),
    jitter_ms: Number(jitter.toFixed(2)),
    temperature_c: Number(temp.toFixed(1)),
    cpu_usage: Number(cpu.toFixed(3)),
    distance_km: distParsed ? Number(Math.max(0.01, distParsed.value).toFixed(3)) : undefined,
    frequency_ghz: freqParsed ? Number(Math.max(0.1, freqParsed.value).toFixed(4)) : undefined,
    bandwidth_mhz: bwParsed ? Number(Math.max(0.1, bwParsed.value).toFixed(3)) : undefined,
    modulation: modRaw !== undefined ? normalizeModulation(modRaw) : undefined,
    ...coordinates(obj),
    missing_fields: missingFields,
    outlier_flags: outlierFlags,
    unit_conversions: unitConversions,
    timestamp_estimated: timestampEstimated,
  };
}

function parseSyslogLine(line: string, idx: number): EquipmentLogEntry | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  const kv: Record<string, string> = {};

  // Extract ISO timestamp first and strip it so date tokens are never confused with node_id
  let remainder = trimmed;
  const tsMatch = trimmed.match(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?/);
  if (tsMatch) {
    kv.timestamp = tsMatch[0].replace(' ', 'T');
    remainder = remainder.replace(tsMatch[0], ' ');
  }

  // Extract key=value pairs (allowing unit suffixes like 1.2Gbps, -48.5dBm, 0.05s)
  const pairs = remainder.matchAll(
    /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*[=:]\s*([-+]?\d+(?:[.,]\d+)?(?:[eE][-+]?\d+)?(?:[a-zA-Z%µ/]+)?|[A-Za-z0-9_-]+)/g
  );
  for (const m of pairs) {
    kv[m[1]] = m[2];
  }

  // Extract node_id excluding key=value tokens and common non-node words
  if (!kv.node_id && !kv.node && !kv.host && !kv.equipment) {
    const cleaned = remainder.replace(/\b[a-zA-Z_][a-zA-Z0-9_]*\s*[=:]\s*\S+/g, ' ');
    const nodeMatch = cleaned.match(
      /\b((?:FH|MW|GNB|ENB|NODEB|BTS|MMW|RTR|SW|BS|LTE|UMTS|GSM|NR|NODE|SITE|LINK|CELL)[-_][A-Z0-9]+(?:[-_][A-Z0-9]+)*|NODE_\d+)\b/i
    ) ?? cleaned.match(/\b([A-Z]{2,6}-\d{2,}[A-Z0-9-]*|[A-Z]{2,6}-[A-Z]{2,}-\d+)\b/);
    if (nodeMatch) kv.node_id = nodeMatch[1];
  }

  // Shorthand patterns preserving units so parseValueWithUnit converts properly
  if (!kv.rx_power_dbm && !kv.rx_power) {
    const m = remainder.match(/\b(?:rx|rsl|rsrp)(?:_power)?[^0-9-]{0,6}(-?\d+(?:[.,]\d+)?\s*(?:dbm|mw|w))\b/i);
    if (m) kv.rx_power_dbm = m[1];
  }
  if (!kv.tx_power_dbm && !kv.tx_power) {
    const m = remainder.match(/\b(?:tx|ptx|eirp)(?:_power)?[^0-9-]{0,6}(-?\d+(?:[.,]\d+)?\s*(?:dbm|mw|w))\b/i);
    if (m) kv.tx_power_dbm = m[1];
  }
  if (!kv.snr_db && !kv.snr) {
    const m = remainder.match(/\b(?:snr|sinr|osnr)[^0-9-]{0,6}(-?\d+(?:[.,]\d+)?\s*db)\b/i);
    if (m) kv.snr_db = m[1];
  }
  if (!kv.throughput_mbps && !kv.throughput) {
    const m = remainder.match(/\b(?:throughput|debit|rate|traffic|bw)[^0-9]{0,6}(\d+(?:[.,]\d+)?\s*(?:gbps|mbps|kbps))\b/i);
    if (m) kv.throughput_mbps = m[1];
  }
  if (!kv.ber) {
    const m = remainder.match(/\bber[^0-9]{0,6}(\d+(?:[.,]\d+)?e[-+]?\d+)/i);
    if (m) kv.ber = m[1];
  }

  if (!kv.node_id && !kv.node && !kv.host && !kv.equipment) return null;
  if (
    kv.throughput_mbps === undefined &&
    kv.throughput === undefined &&
    kv.rx_power_dbm === undefined &&
    kv.rx_power === undefined &&
    kv.snr_db === undefined &&
    kv.snr === undefined &&
    kv.tx_power_dbm === undefined &&
    kv.tx_power === undefined
  ) {
    return null;
  }

  return mapRawObjectToEntry(kv, idx);
}

export function detectLogOrigin(
  content: string,
  fileName: string,
  format: 'csv' | 'json' | 'syslog' | 'sample' | 'excel' | 'snmp',
  entries: EquipmentLogEntry[]
): { sourceName: string; originLabel: string } {
  const safeName = fileName.replace(/[^\w.\-() ]+/g, '_').slice(0, 100);
  const rawLines = content.split(/\r?\n/).slice(0, 8);
  const sourceComment = rawLines
    .map((l) => l.trim())
    .find((l) => /^#\s*source\s*:/i.test(l));

  if (sourceComment) {
    const extracted = sourceComment.replace(/^#\s*source\s*:\s*/i, '').trim().slice(0, 140);
    return {
      sourceName: `${safeName} (${extracted})`,
      originLabel: `Source déclarée dans l’en-tête : ${extracted}`,
    };
  }

  const hasAlarmKeywords =
    /\b(alarm|alarme|severity|critique|critical|major|minor|warning|trap|los|lof|ais|rdi|link_down|fec_fail|snmp)\b/i.test(
      content
    );
  const nodeIds = Array.from(new Set(entries.map((e) => e.node_id)));
  const hasLepida = nodeIds.some((n) => n.toUpperCase().includes('LEPIDA'));
  const techs = new Set(entries.map((e) => e.tech_type).filter(Boolean));
  const techLabels: string[] = [];
  if (techs.has('microwave_18ghz')) techLabels.push('FH');
  if (techs.has('mmwave_60ghz')) techLabels.push('mmWave');
  if (techs.has('gsm_900')) techLabels.push('2G GSM');
  if (techs.has('umts_2100')) techLabels.push('3G UMTS');
  if (techs.has('lte_1800')) techLabels.push('4G LTE');
  if (techs.has('nr_5g_3500')) techLabels.push('5G NR');
  const techSuffix = techLabels.length > 0 ? ` — ${techLabels.join(', ')}` : '';

  if (hasLepida) {
    return {
      sourceName: safeName,
      originLabel: `Logs équipements FH (Lepida / OpenRainER-CML)${techSuffix}`,
    };
  }
  if (hasAlarmKeywords) {
    const kind =
      format === 'json' ? 'JSON' : format === 'csv' ? 'CSV' : format === 'excel' ? 'Excel' : 'Syslog';
    return {
      sourceName: safeName,
      originLabel: `Alarmes et logs d’équipements (${kind})${techSuffix}`,
    };
  }
  if (format === 'csv') {
    return {
      sourceName: safeName,
      originLabel: `Fichier CSV équipements${techSuffix}`,
    };
  }
  if (format === 'json') {
    return {
      sourceName: safeName,
      originLabel: `Logs équipements JSON${techSuffix}`,
    };
  }
  if (format === 'excel') {
    return {
      sourceName: safeName,
      originLabel: `Classeur Excel équipements${techSuffix}`,
    };
  }
  if (format === 'sample') {
    return {
      sourceName: safeName,
      originLabel: `Jeu de données interne (non live)${techSuffix}`,
    };
  }
  return {
    sourceName: safeName,
    originLabel: `Logs équipements Syslog${techSuffix}`,
  };
}

export function parseEquipmentLogContent(
  content: string,
  fileName = 'upload.log',
  options?: { requireCsv?: boolean }
): {
  entries: EquipmentLogEntry[];
  format: 'csv' | 'json' | 'syslog';
  skippedRows: number;
  warnings: string[];
} {
  const requireCsv = options?.requireCsv === true;
  const trimmed = content.trim();
  const warnings: string[] = [];

  if (!trimmed) {
    return {
      entries: [],
      format: requireCsv ? 'csv' : 'syslog',
      skippedRows: 0,
      warnings: [requireCsv ? 'Le fichier CSV est vide.' : 'Contenu vide.'],
    };
  }

  // 1. JSON (skip when strict CSV import is requested)
  if (!requireCsv && (trimmed.startsWith('[') || trimmed.startsWith('{'))) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { logs?: unknown[] }).logs)
          ? (parsed as { logs: unknown[] }).logs
          : Array.isArray((parsed as { data?: unknown[] }).data)
            ? (parsed as { data: unknown[] }).data
            : [parsed];
      const entries: EquipmentLogEntry[] = [];
      let skipped = 0;
      arr.forEach((item, i) => {
        if (item && typeof item === 'object') {
          const entry = mapRawObjectToEntry(item as Record<string, unknown>, i);
          if (entry) entries.push(entry);
          else skipped++;
        } else {
          skipped++;
        }
      });
      if (entries.length > 0) {
        return { entries, format: 'json', skippedRows: skipped, warnings };
      }
      warnings.push('Le JSON ne contient aucune entrée équipée d’un identifiant nœud valide.');
    } catch {
      warnings.push('Format JSON invalide détecté ; tentative d’analyse texte/syslog.');
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  if (lines.length === 0) {
    return {
      entries: [],
      format: requireCsv ? 'csv' : 'syslog',
      skippedRows: 0,
      warnings: [
        requireCsv
          ? 'Le fichier CSV ne contient que des commentaires ou des lignes vides.'
          : 'Fichier log vide.',
      ],
    };
  }

  // 2. CSV / TSV / semicolon CSV
  const normalizeHeader = (h: string) =>
    h
      .replace(/^\uFEFF/, '')
      .trim()
      .replace(/^["']|["']$/g, '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

  const splitCsvRow = (line: string, sepChar: string): string[] => {
    const out: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === sepChar && !inQuotes) {
        out.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    out.push(current.trim());
    return out.map((v) => v.replace(/^["']|["']$/g, '').trim());
  };

  const firstLine = lines[0].replace(/^\uFEFF/, '');
  const sep = firstLine.includes('\t')
    ? '\t'
    : firstLine.split(';').length > firstLine.split(',').length
      ? ';'
      : ',';
  const headerCols = splitCsvRow(firstLine, sep).map((c) => c.trim().replace(/^["']|["']$/g, ''));
  const normalizedHeaders = headerCols.map(normalizeHeader);
  const hasNodeCol = normalizedHeaders.some((c) =>
    /^(node|node_?id|equipment|equipment_?id|equipement|equipement_?id|noeud|site|host|link|link_?id|liaison)$/.test(
      c
    )
  );
  const hasMetricCol = normalizedHeaders.some((c) =>
    /rx|tx|rsl|rsrp|rsrq|rssi|snr|sinr|osnr|throughput|debit|traffic|bitrate|ber|latency|latence/.test(
      c
    )
  );
  const looksLikeCsv =
    headerCols.length >= 3 &&
    normalizedHeaders.some((c) =>
      /node|equip|noeud|site|host|link|liaison|rx|tx|rsl|rsrp|rsrq|rssi|snr|sinr|osnr|throughput|debit|traffic|bitrate|ber|latency|latence/.test(
        c
      )
    ) &&
    !firstLine.includes('=');

  if (requireCsv) {
    if (!looksLikeCsv) {
      return {
        entries: [],
        format: 'csv',
        skippedRows: 0,
        warnings: [
          `Fichier CSV invalide (${fileName}) : en-tête non reconnu. Attendu : séparateur virgule, point-virgule ou tabulation, au moins 3 colonnes incluant un identifiant équipement et des métriques réseau.`,
        ],
      };
    }
    if (!hasNodeCol) {
      return {
        entries: [],
        format: 'csv',
        skippedRows: 0,
        warnings: [
          `Colonne d’identifiant équipement manquante dans ${fileName}. Colonnes reconnues : node_id, node, equipment_id, site, host, link_id.`,
        ],
      };
    }
    if (!hasMetricCol) {
      return {
        entries: [],
        format: 'csv',
        skippedRows: 0,
        warnings: [
          `Aucune colonne de mesure télécoms reconnue dans ${fileName} (tx_power_dbm, rx_power_dbm, snr_db, throughput_mbps, ber, latency_ms).`,
        ],
      };
    }
    if (lines.length < 2) {
      return {
        entries: [],
        format: 'csv',
        skippedRows: 0,
        warnings: [`Le fichier CSV ${fileName} contient un en-tête mais aucune ligne de données.`],
      };
    }
  }

  if (looksLikeCsv) {
    const entries: EquipmentLogEntry[] = [];
    let skipped = 0;
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const values = splitCsvRow(line, sep);
      if (values.length < 2) {
        skipped++;
        continue;
      }
      const rowObj: Record<string, unknown> = {};
      headerCols.forEach((h, colIdx) => {
        rowObj[h] = values[colIdx];
      });
      const mapped = mapRawObjectToEntry(rowObj, i);
      if (mapped) entries.push(mapped);
      else skipped++;
    }
    if (entries.length > 0) {
      if (skipped > 0) {
        warnings.push(`${skipped} ligne(s) ignorée(s) (format incomplet ou identifiant équipement manquant).`);
      }
      return { entries, format: 'csv', skippedRows: skipped, warnings };
    }
    return {
      entries: [],
      format: 'csv',
      skippedRows: skipped,
      warnings: [
        `Aucune ligne valide trouvée via l’en-tête CSV dans ${fileName} (${skipped} ligne(s) ignorée(s)). Vérifiez que chaque ligne possède un identifiant équipement (node_id).`,
      ],
    };
  }

  // 3. Fallback: Syslog / key=value text log parser
  const entries: EquipmentLogEntry[] = [];
  let skipped = 0;
  lines.forEach((line, i) => {
    const parsed = parseSyslogLine(line, i);
    if (parsed) entries.push(parsed);
    else skipped++;
  });

  if (entries.length === 0) {
    warnings.push(
      'Aucune métrique reconnue. Formats attendus : node_id, tx_power_dbm, rx_power_dbm, snr_db, throughput_mbps, ber, latency_ms.'
    );
  } else if (skipped > 0) {
    warnings.push(`${skipped} ligne(s) non reconnue(s) ignorée(s) lors de l’analyse automatique.`);
  }

  return { entries, format: 'syslog', skippedRows: skipped, warnings };
}

// ---------------------------------------------------------------------------
// Data Quality Analysis (Missingness, Duplicates, Range Violations, IQR)
// ---------------------------------------------------------------------------

const MONITORED_QUALITY_FIELDS: { field: string; label: string; selector?: (e: EquipmentLogEntry) => number }[] = [
  { field: 'throughput_mbps', label: 'Débit', selector: (e) => e.throughput_mbps },
  { field: 'tx_power_dbm', label: 'Puissance Tx', selector: (e) => e.tx_power_dbm },
  { field: 'rx_power_dbm', label: 'Puissance Rx', selector: (e) => e.rx_power_dbm },
  { field: 'snr_db', label: 'SNR / SINR', selector: (e) => e.snr_db },
  { field: 'ber', label: 'BER' },
  { field: 'packet_loss_pct', label: 'Perte paquets' },
  { field: 'latency_ms', label: 'Latence', selector: (e) => e.latency_ms },
  { field: 'temperature_c', label: 'Température' },
  { field: 'timestamp', label: 'Horodatage' },
];

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

function buildDataQualityReport(entries: EquipmentLogEntry[]): {
  report: DataQualityReport;
  iqrCountByNode: Map<string, number>;
} {
  const total = Math.max(entries.length, 1);
  const seenKeys = new Set<string>();
  let duplicateTimestamps = 0;
  let estimatedTimestamps = 0;
  let rangeViolations = 0;
  const conversions: string[] = [];
  const missingCounts = new Map<string, number>();
  const outlierCounts = new Map<string, number>();

  for (const e of entries) {
    const key = `${e.node_id}|${e.timestamp}`;
    if (seenKeys.has(key)) duplicateTimestamps++;
    seenKeys.add(key);

    if (e.timestamp_estimated) estimatedTimestamps++;
    for (const mf of e.missing_fields ?? []) {
      missingCounts.set(mf, (missingCounts.get(mf) ?? 0) + 1);
    }
    for (const oflag of e.outlier_flags ?? []) {
      rangeViolations++;
      const fieldName = oflag.split(' ')[0];
      outlierCounts.set(fieldName, (outlierCounts.get(fieldName) ?? 0) + 1);
    }
    for (const conv of e.unit_conversions ?? []) {
      conversions.push(conv);
    }
  }

  // IQR outliers per node and metric (only when node has >= 8 entries)
  const byNode = new Map<string, EquipmentLogEntry[]>();
  for (const e of entries) {
    const list = byNode.get(e.node_id) ?? [];
    list.push(e);
    byNode.set(e.node_id, list);
  }

  let iqrOutliers = 0;
  const iqrCountByNode = new Map<string, number>();
  for (const [nid, rows] of byNode.entries()) {
    if (rows.length < 8) continue;
    let nodeOutliers = 0;
    for (const spec of MONITORED_QUALITY_FIELDS) {
      if (!spec.selector) continue;
      const vals = rows
        .filter((r) => !(r.missing_fields ?? []).includes(spec.field))
        .map(spec.selector)
        .sort((a, b) => a - b);
      if (vals.length < 8) continue;
      const q1 = quantile(vals, 0.25);
      const q3 = quantile(vals, 0.75);
      const iqr = q3 - q1;
      if (iqr < 1e-6) continue;
      const low = q1 - 2.5 * iqr;
      const high = q3 + 2.5 * iqr;
      const hits = vals.filter((v) => v < low || v > high).length;
      if (hits > 0) {
        iqrOutliers += hits;
        nodeOutliers += hits;
        outlierCounts.set(spec.field, (outlierCounts.get(spec.field) ?? 0) + hits);
      }
    }
    iqrCountByNode.set(nid, nodeOutliers);
  }

  const missingByField: DataQualityFieldStat[] = MONITORED_QUALITY_FIELDS.map((spec) => {
    const mc = missingCounts.get(spec.field) ?? 0;
    return {
      field: spec.field,
      label: spec.label,
      missing_count: mc,
      missing_pct: Number(((mc / total) * 100).toFixed(1)),
      outlier_count: outlierCounts.get(spec.field) ?? 0,
    };
  });

  const criticalFields = ['throughput_mbps', 'tx_power_dbm', 'rx_power_dbm', 'snr_db', 'ber', 'latency_ms'];
  const avgMissingCriticalPct =
    criticalFields.reduce((acc, f) => acc + ((missingCounts.get(f) ?? 0) / total) * 100, 0) /
    criticalFields.length;
  const outlierPenalty = Math.min(20, ((rangeViolations + iqrOutliers) / total) * 35);
  const dupPenalty = Math.min(15, (duplicateTimestamps / total) * 30);
  const score = clip(100 - avgMissingCriticalPct * 0.75 - outlierPenalty - dupPenalty, 0, 100);

  const issues: string[] = [];
  for (const stat of missingByField) {
    if (stat.missing_pct >= 20) {
      issues.push(
        `Champ « ${stat.label} » absent dans ${stat.missing_pct}% des entrées (valeurs de repli non mesurées signalées).`
      );
    }
  }
  if (duplicateTimestamps > 0) {
    issues.push(`${duplicateTimestamps} horodatage(s) en doublon détecté(s) sur un même équipement.`);
  }
  if (estimatedTimestamps > 0) {
    issues.push(`${estimatedTimestamps} horodatage(s) manquant(s) estimé(s) séquentiellement.`);
  }
  if (rangeViolations > 0) {
    issues.push(`${rangeViolations} valeur(s) hors plage physique avant écrêtage de sécurité.`);
  }
  if (iqrOutliers > 0) {
    issues.push(`${iqrOutliers} point(s) statistiquement aberrant(s) (règle IQR ×2,5).`);
  }
  if (conversions.length > 0) {
    issues.push(`${conversions.length} conversion(s) d’unités appliquée(s) automatiquement.`);
  }

  return {
    report: {
      overall_score_pct: Number(score.toFixed(1)),
      total_entries: entries.length,
      duplicate_timestamps: duplicateTimestamps,
      estimated_timestamps: estimatedTimestamps,
      unit_conversions_applied: conversions.length,
      unit_conversion_examples: conversions.slice(0, 8),
      range_violations: rangeViolations,
      iqr_outliers: iqrOutliers,
      missing_by_field: missingByField,
      issues,
    },
    iqrCountByNode,
  };
}

// ---------------------------------------------------------------------------
// Linear Regression / SGD Trainer (Real Multivariate Autoregressive Model)
// ---------------------------------------------------------------------------

interface LinearSample {
  x: number[];
  y: number;
}

interface NormBounds {
  rxMin: number;
  rxSpan: number;
  snrMax: number;
  latMax: number;
  lossMax: number;
}

function fitLinearSlope(values: number[]): { intercept: number; slope: number } {
  const n = values.length;
  if (n < 2) return { intercept: values[0] ?? 0, slope: 0 };
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += values[i];
    sumXY += i * values[i];
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  const slope = denom === 0 ? 0 : (n * sumXY - sumX * sumY) / denom;
  const intercept = (sumY - slope * sumX) / n;
  return { intercept, slope };
}

function meanField(rows: EquipmentLogEntry[], selector: (r: EquipmentLogEntry) => number): number {
  if (rows.length === 0) return 0;
  return rows.reduce((acc, r) => acc + selector(r), 0) / rows.length;
}

function computeNormBounds(rows: EquipmentLogEntry[]): NormBounds {
  const rxs = rows.map((r) => r.rx_power_dbm);
  const rxMin = rxs.length ? Math.min(...rxs) : -90;
  const rxMax = rxs.length ? Math.max(...rxs) : -10;
  const rxSpan = Math.max(rxMax - rxMin, 20);
  const snrMax = Math.max(40, ...rows.map((r) => r.snr_db));
  const latMax = Math.max(30, ...rows.map((r) => r.latency_ms));
  const lossMax = Math.max(5, ...rows.map((r) => r.packet_loss_pct));
  return { rxMin, rxSpan, snrMax, latMax, lossMax };
}

function encodeFeatureVector(prev: EquipmentLogEntry, cap: number, bounds: NormBounds): number[] {
  return [
    clip(prev.throughput_mbps / cap, 0, 1.5),
    clip((prev.rx_power_dbm - bounds.rxMin) / bounds.rxSpan, 0, 1.2),
    clip(prev.snr_db / bounds.snrMax, -0.5, 1.2),
    clip(prev.latency_ms / bounds.latMax, 0, 1.5),
    clip(prev.packet_loss_pct / bounds.lossMax, 0, 1.5),
    clip(prev.cpu_usage, 0, 1),
  ];
}

function trainAndPredictThroughputModel(
  train: LinearSample[],
  val: LinearSample[],
  epochs = 28
): {
  weights: number[];
  bias: number;
  history: TrainingEpochMetric[];
  rmse: number;
  mae: number;
  mape: number | null;
  r2: number | null;
} {
  const dim = train[0]?.x.length ?? 6;
  const weights = Array(dim).fill(0);
  if (dim > 0) weights[0] = 0.65;
  let bias = 0;

  const predict = (x: number[]) => {
    let s = bias;
    for (let j = 0; j < dim; j++) s += weights[j] * x[j];
    return s;
  };

  const evalMse = (samples: LinearSample[]) => {
    if (samples.length === 0) return 0;
    let sum = 0;
    for (const s of samples) {
      const e = predict(s.x) - s.y;
      sum += e * e;
    }
    return sum / samples.length;
  };

  const history: TrainingEpochMetric[] = [];
  const lr = 0.04;
  const l2 = 0.005;
  const nTr = Math.max(train.length, 1);

  for (let epoch = 1; epoch <= epochs; epoch++) {
    const gradW = Array(dim).fill(0);
    let gradB = 0;

    for (const s of train) {
      const err = predict(s.x) - s.y;
      gradB += err;
      for (let j = 0; j < dim; j++) {
        gradW[j] += err * s.x[j];
      }
    }

    const stepLr = lr / (1 + epoch * 0.03);
    bias -= stepLr * (gradB / nTr);
    for (let j = 0; j < dim; j++) {
      weights[j] -= stepLr * (gradW[j] / nTr + l2 * weights[j]);
    }

    const trLoss = evalMse(train);
    const valLoss = evalMse(val.length >= MIN_VAL_SAMPLES ? val : train);
    history.push({
      epoch,
      train_loss: Number(trLoss.toFixed(5)),
      val_loss: Number(valLoss.toFixed(5)),
    });
  }

  const evalSet = val.length >= MIN_VAL_SAMPLES ? val : train;
  const ys = evalSet.map((s) => s.y);
  const yMean = ys.reduce((a, b) => a + b, 0) / Math.max(ys.length, 1);
  let sse = 0;
  let sae = 0;
  let sst = 0;
  let mapeSum = 0;
  let mapeCount = 0;

  for (const s of evalSet) {
    const p = predict(s.x);
    const err = p - s.y;
    sse += err * err;
    sae += Math.abs(err);
    sst += (s.y - yMean) ** 2;
    if (Math.abs(s.y) > 0.01) {
      mapeSum += Math.abs(err / s.y);
      mapeCount++;
    }
  }

  const mse = sse / Math.max(evalSet.length, 1);
  const rmse = Math.sqrt(mse);
  const mae = sae / Math.max(evalSet.length, 1);
  const mape = mapeCount > 0 ? (mapeSum / mapeCount) * 100 : null;
  // Never fabricate R²=0.9 when variance is zero
  const r2 = sst > 1e-9 ? Math.max(-1, 1 - sse / sst) : null;

  return { weights, bias, history, rmse, mae, mape, r2 };
}

export function runLogTrainingAgent(options: {
  entries?: EquipmentLogEntry[];
  sourceName?: string;
  detectedOriginLabel?: string;
  ingestionMethod?: 'csv_upload' | 'excel_upload' | 'snmp_live' | 'equipment_logs' | 'startup';
  detectedFormat?: 'csv' | 'json' | 'syslog' | 'sample' | 'excel' | 'snmp';
  skippedRows?: number;
  warnings?: string[];
  horizonMinutes?: number;
  epochs?: number;
}): Agent1Result {
  const isDefaultSample = !options.entries || options.entries.length === 0;
  const entries = isDefaultSample
    ? generateSampleEquipmentLogs(42, 48)
    : options.entries!;
  const format = options.detectedFormat ?? (isDefaultSample ? 'sample' : 'syslog');
  const origin: Agent1Result['origin'] =
    format === 'sample' ? 'sample_synthetic' : 'measured_log';
  const sourceName =
    options.sourceName ?? 'sample_telecom_logs_radio.csv (jeu intégré)';
  const horizonMinutes = clampHorizon(options.horizonMinutes ?? 60);
  const epochs = clip(Math.round(options.epochs ?? 28), 8, 80);

  const { report: dataQuality, iqrCountByNode } = buildDataQualityReport(entries);

  // Group chronologically by node_id
  const byNode = new Map<string, EquipmentLogEntry[]>();
  for (const e of entries) {
    const arr = byNode.get(e.node_id) ?? [];
    arr.push(e);
    byNode.set(e.node_id, arr);
  }
  for (const arr of byNode.values()) {
    arr.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  }

  // Dynamic normalization bounds across dataset
  const normBounds = computeNormBounds(entries);

  // Build normalized supervised samples [t_prev, rx_norm, snr_norm, lat_norm, loss_norm, cpu] -> y = t_next/cap
  // Only measured values may serve as training targets or error references:
  // an imputed default (e.g. throughput = 50 % capacity) would yield fake metrics.
  const isMeasured = (e: EquipmentLogEntry, field: string) =>
    !(e.missing_fields ?? []).includes(field);

  const allSamples: { ts: string; x: number[]; y: number; cap: number }[] = [];
  const rxSqErrs: number[] = [];
  const snrSqErrs: number[] = [];
  let totalTransitions = 0;
  let imputedTargetTransitions = 0;

  for (const rows of byNode.values()) {
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1];
      const curr = rows[i];
      const cap = Math.max(prev.capacity_mbps, 1);
      totalTransitions++;
      if (isMeasured(prev, 'throughput_mbps') && isMeasured(curr, 'throughput_mbps')) {
        allSamples.push({
          ts: curr.timestamp,
          cap,
          x: encodeFeatureVector(prev, cap, normBounds),
          y: curr.throughput_mbps / cap,
        });
      } else {
        imputedTargetTransitions++;
      }

      if (i >= 2) {
        const prev2 = rows[i - 2];
        const window = [prev2, prev, curr];
        if (window.every((r) => isMeasured(r, 'rx_power_dbm'))) {
          const rxPred = prev.rx_power_dbm + (prev.rx_power_dbm - prev2.rx_power_dbm) * 0.35;
          rxSqErrs.push((rxPred - curr.rx_power_dbm) ** 2);
        }
        if (window.every((r) => isMeasured(r, 'snr_db'))) {
          const snrPred = prev.snr_db + (prev.snr_db - prev2.snr_db) * 0.35;
          snrSqErrs.push((snrPred - curr.snr_db) ** 2);
        }
      }
    }
  }
  const throughputAbsentFromSource =
    totalTransitions > 0 && imputedTargetTransitions === totalTransitions;

  allSamples.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const splitIdx =
    allSamples.length >= MIN_TRAIN_SAMPLES + MIN_VAL_SAMPLES
      ? Math.floor(allSamples.length * 0.8)
      : allSamples.length;
  const trainSamples = allSamples.slice(0, splitIdx);
  const valSamples = allSamples.slice(splitIdx);

  const canTrain = trainSamples.length >= MIN_TRAIN_SAMPLES;
  const canValidate = canTrain && valSamples.length >= MIN_VAL_SAMPLES;
  const validationStatus: ValidationStatus = canValidate
    ? 'validated'
    : canTrain
      ? 'in_sample_only'
      : 'insufficient_data';

  const avgCap =
    allSamples.reduce((acc, s) => acc + s.cap, 0) / Math.max(allSamples.length, 1) ||
    entries.reduce((acc, e) => acc + e.capacity_mbps, 0) / Math.max(entries.length, 1) ||
    600;

  const trainedModel = canTrain
    ? trainAndPredictThroughputModel(trainSamples, valSamples, epochs)
    : null;

  // Operating thresholds checked on the latest measured values only. This is a plain
  // rule, shown as such: the failure risk itself is learnt from the alarm history
  // (failurePredictionAgent), not from these thresholds.
  const nodeIds = Array.from(byNode.keys());
  const breachesByNode = new Map<string, { checked: boolean; breaches: string[] }>();
  for (const nid of nodeIds) {
    const rows = byNode.get(nid)!;
    const latest = rows[rows.length - 1];
    const tech = latest.tech_type ?? inferTechFromNodeId(nid);
    const breaches: string[] = [];
    let checked = false;
    if (isMeasured(latest, 'snr_db')) {
      checked = true;
      if (latest.snr_db < SNR_MIN_DB) breaches.push(`SNR ${latest.snr_db} dB < ${SNR_MIN_DB} dB`);
    }
    if (isMeasured(latest, 'ber')) {
      checked = true;
      if (latest.ber > BER_MAX) breaches.push(`BER ${latest.ber.toExponential(1)} > ${BER_MAX.toExponential(0)}`);
    }
    if (isMeasured(latest, 'temperature_c')) {
      checked = true;
      if (latest.temperature_c > TEMP_MAX_C) breaches.push(`Température ${latest.temperature_c} °C > ${TEMP_MAX_C} °C`);
    }
    if (isMeasured(latest, 'rx_power_dbm')) {
      checked = true;
      const floor = rxFloorDbm(tech, latest.modulation);
      if (latest.rx_power_dbm <= floor) breaches.push(`Rx ${latest.rx_power_dbm} dBm ≤ seuil de coupure ${floor} dBm`);
    }
    if (isMeasured(latest, 'throughput_mbps')) {
      checked = true;
      const load = latest.throughput_mbps / Math.max(latest.capacity_mbps, 1);
      if (load > LOAD_MAX) breaches.push(`Charge ${(load * 100).toFixed(0)} % > ${LOAD_MAX * 100} %`);
    }
    breachesByNode.set(nid, { checked, breaches });
  }
  const checkedCount = [...breachesByNode.values()].filter((b) => b.checked).length;
  const breachedCount = [...breachesByNode.values()].filter((b) => b.breaches.length > 0).length;
  const thresholdNote =
    checkedCount === 0
      ? 'Seuils non vérifiés : aucune mesure SNR, BER, température, Rx ou débit dans la source.'
      : `Seuils d’exploitation vérifiés sur la dernière mesure de ${checkedCount}/${nodeIds.length} équipement(s) : ${breachedCount} hors seuil. Règle fixe (SNR < ${SNR_MIN_DB} dB, BER > ${BER_MAX.toExponential(0)}, température > ${TEMP_MAX_C} °C, Rx ≤ seuil de coupure, charge > ${LOAD_MAX * 100} %), pas une prédiction : le risque de panne est appris sur l’historique des alarmes (onglet « Prédiction », vue « Pannes »).`;

  const limitations: string[] = [];
  if (throughputAbsentFromSource) {
    limitations.push(
      'Modèle de débit non entraîné : le débit (throughput_mbps) est absent de la source. Rien n’est donc prédit pour le débit, et aucune métrique n’est calculée (RMSE, MAPE, R²).'
    );
  } else if (!canTrain) {
    limitations.push(
      `Entraînement non effectué : seulement ${trainSamples.length} transition(s) chronologique(s) disponible(s) (minimum requis : ${MIN_TRAIN_SAMPLES}). Les projections sont de simples maintiens/tendances locales.`
    );
  } else if (!canValidate) {
    limitations.push(
      `Validation hors-échantillon impossible (${valSamples.length} échantillon(s), minimum ${MIN_VAL_SAMPLES}). Les métriques affichées sont calculées en intra-échantillon (in-sample).`
    );
  }
  if (imputedTargetTransitions > 0 && !throughputAbsentFromSource) {
    limitations.push(
      `${imputedTargetTransitions} transition(s) sur ${totalTransitions} exclue(s) de l’entraînement car le débit y est imputé (non mesuré).`
    );
  }
  if (origin === 'sample_synthetic') {
    limitations.push(
      'Données synthétiques calibrées sur les formules théoriques (à remplacer par vos vrais logs équipements pour validation opérationnelle).'
    );
  }
  if (dataQuality.overall_score_pct < 85) {
    limitations.push(
      `Qualité des données partielle (${dataQuality.overall_score_pct}%), susceptible de réduire la fiabilité des prédictions.`
    );
  }
  // Learnt Rx forecast: microwave links with 6 h of levels every 5 min. A check on the loaded
  // data decides when it is long enough; otherwise only the trained band is trusted.
  const rxLinks = [...byNode.entries()].flatMap(([nid, rows]) => {
    const latest = rows[rows.length - 1];
    if ((latest.tech_type ?? inferTechFromNodeId(nid)) !== 'microwave_18ghz' || !isMeasured(latest, 'rx_power_dbm')) return [];
    const samples = rxSamples(rows);
    const features = samples.length > 0 ? rxFeatures(samples, samples.length - 1) : null;
    return features ? [{ nid, samples, features, trainedBand: inTrainedBand(latest.frequency_ghz) }] : [];
  });
  const rxScore = rxHorizon(horizonMinutes);
  const rxCheck = checkRxModel(rxLinks.map((l) => l.samples), horizonMinutes);
  const rxFeaturesByNode = new Map(
    rxScore ? rxLinks.filter((l) => rxModelAccepted(rxCheck, l.trainedBand)).map((l) => [l.nid, l.features]) : []
  );
  const rxForecast: Agent1Result['training']['rx_forecast'] =
    rxScore && rxFeaturesByNode.size > 0
      ? {
          links: rxFeaturesByNode.size,
          rmse_db: Number((rxCheck?.rmse_model ?? rxScore.rmse_test).toFixed(2)),
          rmse_persistence_db: Number((rxCheck?.rmse_persistence ?? rxScore.rmse_persistence).toFixed(2)),
          measured_on: rxCheck ? 'données chargées' : 'jours de test',
          note: `Modèle appris sur ${RX_FORECAST.links} liaisons réelles (${RX_FORECAST.source}). Erreur à +${formatHorizon(horizonMinutes)} sur des jours non utilisés pour l’apprentissage : ${rxScore.rmse_test.toFixed(2)} dB, contre ${rxScore.rmse_persistence.toFixed(2)} dB si l’on suppose que le niveau ne change pas ; pendant un évanouissement : ${rxScore.rmse_fade_test.toFixed(2)} dB contre ${rxScore.rmse_fade_persistence.toFixed(2)} dB.`,
        }
      : null;
  limitations.push(
    rxForecast
      ? 'Le SNR et la latence, s’ils sont mesurés, sont prolongés en ligne droite, de moins en moins au-delà d’1 h. La prévision Rx ne connaît pas la météo : elle n’annonce pas une averse avant que le niveau commence à baisser.'
      : 'Les dérives Rx/SNR/latence sont prolongées en ligne droite (de moins en moins au-delà d’1 h), sans variable météorologique ni événements de bascule.'
  );

  const globalConfidence: ConfidenceLevel = !canTrain
    ? 'insuffisant'
    : !canValidate || dataQuality.overall_score_pct < 65
      ? 'faible'
      : dataQuality.overall_score_pct >= 85 && (trainedModel?.r2 ?? -1) >= 0.45 && valSamples.length >= 15
        ? 'élevé'
        : 'moyen';

  // 5-min steps up to 3 h, then 36 wider ones; the last one is exactly the chosen horizon
  const numSteps = Math.min(36, Math.max(Math.min(3, horizonMinutes), Math.round(horizonMinutes / 5)));
  const forecastMinutes = Array.from({ length: numSteps }, (_, i) => Math.round((horizonMinutes * (i + 1)) / numSteps));
  const criticalMetrics = ['throughput_mbps', 'tx_power_dbm', 'rx_power_dbm', 'snr_db', 'ber', 'latency_ms'];

  const nodeForecasts: NodeForecastSeries[] = nodeIds.map((nid, idx) => {
    const rows = byNode.get(nid)!;
    const latest = rows[rows.length - 1];
    const cap = Math.max(latest.capacity_mbps, 1);
    const tech = latest.tech_type ?? inferTechFromNodeId(nid);

    const missingCrit = Array.from(
      new Set((latest.missing_fields ?? []).filter((f) => criticalMetrics.includes(f)))
    );
    const totalCritSlots = rows.length * criticalMetrics.length;
    const missingCritCount = rows.reduce(
      (acc, r) => acc + (r.missing_fields ?? []).filter((f) => criticalMetrics.includes(f)).length,
      0
    );
    const completenessPct = Number(
      (((totalCritSlots - missingCritCount) / Math.max(totalCritSlots, 1)) * 100).toFixed(1)
    );
    const nodeOutliers =
      (iqrCountByNode.get(nid) ?? 0) +
      rows.reduce((acc, r) => acc + (r.outlier_flags?.length ?? 0), 0);

    const nodeConfidence: ConfidenceLevel =
      rows.length < 3 || missingCrit.length >= 3
        ? 'insuffisant'
        : !canTrain || rows.length < 8 || missingCrit.length >= 1
          ? 'faible'
          : canValidate && completenessPct >= 90
            ? 'élevé'
            : 'moyen';

    // Estimate average sample interval in minutes (default 5 min)
    let dtMin = 5;
    if (rows.length >= 2) {
      const spanMin =
        (Date.parse(rows[rows.length - 1].timestamp) - Date.parse(rows[0].timestamp)) /
        60_000 /
        (rows.length - 1);
      if (Number.isFinite(spanMin) && spanMin > 0.1) dtMin = spanMin;
    }

    const recentSlice = rows.slice(-Math.min(18, rows.length));
    const thrFit = fitLinearSlope(recentSlice.map((r) => r.throughput_mbps));
    const rxFit = fitLinearSlope(recentSlice.map((r) => r.rx_power_dbm));
    const snrFit = fitLinearSlope(recentSlice.map((r) => r.snr_db));
    const latFit = fitLinearSlope(recentSlice.map((r) => r.latency_ms));

    const thrSlopePerMin = rows.length >= 2 ? clip(thrFit.slope / dtMin, -cap * 0.015, cap * 0.015) : 0;
    const rxSlopePerMin = rows.length >= 2 ? clip(rxFit.slope / dtMin, -0.25, 0.25) : 0;
    const snrSlopePerMin = rows.length >= 2 ? clip(snrFit.slope / dtMin, -0.22, 0.22) : 0;
    const latSlopePerMin = rows.length >= 2 ? clip(latFit.slope / dtMin, -0.8, 1.5) : 0;

    const predThr: number[] = [];
    const ciLow: number[] = [];
    const ciHigh: number[] = [];
    const predRx: number[] = [];
    const predSnr: number[] = [];
    const predLat: number[] = [];

    const rxModel = rxFeaturesByNode.get(nid);
    let curThrNorm = latest.throughput_mbps / cap;
    let curRx = latest.rx_power_dbm;
    let curSnr = latest.snr_db;
    let curLat = latest.latency_ms;
    const sigmaMbps = trainedModel
      ? Math.max(trainedModel.rmse * avgCap, cap * 0.025)
      : cap * 0.12;

    for (let k = 0; k < numSteps; k++) {
      const minsAhead = forecastMinutes[k];
      const trendMin = trendMinutes(minsAhead);
      const trendMbps = latest.throughput_mbps + thrSlopePerMin * trendMin;
      let blendedMbps = trendMbps;

      if (trainedModel) {
        const pseudoPrev: EquipmentLogEntry = {
          ...latest,
          throughput_mbps: curThrNorm * cap,
          rx_power_dbm: curRx,
          snr_db: curSnr,
          latency_ms: curLat,
          cpu_usage: clip(curThrNorm, 0, 1),
        };
        const xVec = encodeFeatureVector(pseudoPrev, cap, normBounds);
        let arPredNorm = trainedModel.bias;
        for (let j = 0; j < trainedModel.weights.length; j++) {
          arPredNorm += trainedModel.weights[j] * xVec[j];
        }
        blendedMbps = clip(arPredNorm * cap * 0.55 + trendMbps * 0.45, 0, cap * 1.15);
      } else {
        blendedMbps = clip(trendMbps, 0, cap * 1.15);
      }

      curThrNorm = blendedMbps / cap;
      const rxChange = rxModel ? predictRxChange(rxModel, minsAhead) : null;
      curRx = clip(latest.rx_power_dbm + (rxChange ?? rxSlopePerMin * trendMin), -115, 25);
      curSnr = clip(latest.snr_db + snrSlopePerMin * trendMin, -5, 50);
      curLat = clip(latest.latency_ms + latSlopePerMin * trendMin, 0.5, 500);

      const band = 1.96 * sigmaMbps * Math.sqrt(1 + k * 0.14);
      predThr.push(Number(blendedMbps.toFixed(2)));
      ciLow.push(Number(Math.max(0, blendedMbps - band).toFixed(2)));
      ciHigh.push(Number(Math.min(cap * 1.2, blendedMbps + band).toFixed(2)));
      predRx.push(Number(curRx.toFixed(2)));
      predSnr.push(Number(curSnr.toFixed(2)));
      predLat.push(Number(curLat.toFixed(2)));
    }

    // Time-to-critical estimation (SNR < 15 dB or utilization > 92%) — only if >= 3 points
    let ttc: number | null = null;
    if (rows.length >= 3) {
      if (latest.snr_db > 15 && snrSlopePerMin < -0.005) {
        const m = (latest.snr_db - 15) / Math.abs(snrSlopePerMin);
        if (m <= 360) ttc = Math.round(m);
      }
      const utilNow = latest.throughput_mbps / cap;
      if (utilNow < 0.92 && thrSlopePerMin > 0.05) {
        const m = (0.92 * cap - latest.throughput_mbps) / thrSlopePerMin;
        if (m <= 360 && (ttc === null || m < ttc)) ttc = Math.round(m);
      }
    }

    const tail = rows.slice(-Math.min(24, rows.length));
    const meanEntry: EquipmentLogEntry = {
      timestamp: latest.timestamp,
      node_id: nid,
      tech_type: tech,
      tx_rate_mbps: Number(meanField(tail, (r) => r.tx_rate_mbps).toFixed(2)),
      rx_rate_mbps: Number(meanField(tail, (r) => r.rx_rate_mbps).toFixed(2)),
      throughput_mbps: Number(meanField(tail, (r) => r.throughput_mbps).toFixed(2)),
      capacity_mbps: cap,
      tx_power_dbm: Number(meanField(tail, (r) => r.tx_power_dbm).toFixed(2)),
      rx_power_dbm: Number(meanField(tail, (r) => r.rx_power_dbm).toFixed(2)),
      snr_db: Number(meanField(tail, (r) => r.snr_db).toFixed(2)),
      ber: Number(meanField(tail, (r) => r.ber).toExponential(2)),
      packet_loss_pct: Number(meanField(tail, (r) => r.packet_loss_pct).toFixed(4)),
      latency_ms: Number(meanField(tail, (r) => r.latency_ms).toFixed(2)),
      jitter_ms: Number(meanField(tail, (r) => r.jitter_ms).toFixed(2)),
      temperature_c: Number(meanField(tail, (r) => r.temperature_c).toFixed(1)),
      cpu_usage: Number(meanField(tail, (r) => r.cpu_usage).toFixed(3)),
      distance_km: latest.distance_km,
      frequency_ghz: latest.frequency_ghz,
      bandwidth_mhz: latest.bandwidth_mhz,
      modulation: latest.modulation,
    };

    const usualOf = (field: UsualMetric) =>
      usualValue(rows.filter((r) => isMeasured(r, field)).map((r) => ({ t: Date.parse(r.timestamp), v: r[field] })));

    return {
      node_id: nid,
      tech_type: tech,
      sample_count: rows.length,
      data_completeness_pct: completenessPct,
      missing_critical_fields: missingCrit,
      outlier_count: nodeOutliers,
      confidence_level: nodeConfidence,
      history_timestamps: tail.map((r) => r.timestamp),
      history_throughput_mbps: tail.map((r) => r.throughput_mbps),
      history_rx_dbm: tail.map((r) => r.rx_power_dbm),
      history_tx_dbm: tail.map((r) => r.tx_power_dbm),
      history_snr_db: tail.map((r) => r.snr_db),
      history_latency_ms: tail.map((r) => r.latency_ms),
      history_ber: tail.map((r) => r.ber),
      forecast_minutes: forecastMinutes,
      predicted_throughput_mbps: predThr,
      throughput_ci_low: ciLow,
      throughput_ci_high: ciHigh,
      predicted_rx_dbm: predRx,
      rx_forecast_basis: rxModel ? 'modele' : 'tendance',
      predicted_snr_db: predSnr,
      predicted_latency_ms: predLat,
      latest_entry: latest,
      usual: {
        rx_power_dbm: usualOf('rx_power_dbm'),
        tx_power_dbm: usualOf('tx_power_dbm'),
        snr_db: usualOf('snr_db'),
        throughput_mbps: usualOf('throughput_mbps'),
        ber: usualOf('ber'),
        latency_ms: usualOf('latency_ms'),
      },
      mean_entry: meanEntry,
      throughput_trend_mbps_per_h: Number((thrSlopePerMin * 60).toFixed(2)),
      rx_drift_db_per_h: Number((rxSlopePerMin * 60).toFixed(2)),
      snr_drift_db_per_h: Number((snrSlopePerMin * 60).toFixed(2)),
      thresholds_checked: breachesByNode.get(nid)?.checked ?? false,
      threshold_breaches: breachesByNode.get(nid)?.breaches ?? [],
      time_to_critical_min: ttc,
    };
  });

  const rxRmse =
    rxSqErrs.length > 0
      ? Number(Math.sqrt(rxSqErrs.reduce((a, b) => a + b, 0) / rxSqErrs.length).toFixed(2))
      : null;
  const snrRmse =
    snrSqErrs.length > 0
      ? Number(Math.sqrt(snrSqErrs.reduce((a, b) => a + b, 0) / snrSqErrs.length).toFixed(2))
      : null;

  const combinedWarnings = [...(options.warnings ?? [])];
  if (dataQuality.overall_score_pct < 85) {
    combinedWarnings.push(
      `Score qualité des données : ${dataQuality.overall_score_pct}% (${dataQuality.range_violations + dataQuality.iqr_outliers} anomalie(s) de mesure).`
    );
  }

  return {
    source_name: sourceName,
    detected_origin_label: options.detectedOriginLabel,
    ingestion_method: options.ingestionMethod,
    detected_format: format,
    origin,
    total_rows_parsed: entries.length,
    skipped_rows: options.skippedRows ?? 0,
    node_count: nodeIds.length,
    parse_warnings: combinedWarnings,
    data_quality: dataQuality,
    training: {
      model_name: canTrain
        ? 'Modèle autorégressif multivarié (prévision du débit)'
        : throughputAbsentFromSource
          ? rxForecast
            ? 'Modèle de prévision du niveau reçu (Rx)'
            : 'Tendance locale uniquement (modèle de débit non entraîné : débit absent de la source)'
          : 'Tendance locale uniquement (modèle de débit non entraîné : données insuffisantes)',
      trained: canTrain,
      validation_status: validationStatus,
      confidence_level: globalConfidence,
      train_samples: trainSamples.length,
      val_samples: valSamples.length,
      epochs: trainedModel?.history ?? [],
      rmse_mbps: trainedModel ? Number((trainedModel.rmse * avgCap).toFixed(2)) : null,
      mae_mbps: trainedModel ? Number((trainedModel.mae * avgCap).toFixed(2)) : null,
      mape_pct: trainedModel && trainedModel.mape !== null ? Number(clip(trainedModel.mape, 0, 200).toFixed(2)) : null,
      r2_score: trainedModel && trainedModel.r2 !== null ? Number(trainedModel.r2.toFixed(3)) : null,
      rx_rmse_db: rxRmse,
      snr_rmse_db: snrRmse,
      rx_forecast: rxForecast,
      threshold_note: thresholdNote,
      limitations,
      trained_at: new Date().toISOString(),
    },
    horizon_minutes: horizonMinutes,
    nodes: nodeForecasts,
  };
}
