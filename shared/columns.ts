/** Column names recognised in the imported files, shared by the server and the check made in the browser. */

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

const isColumnOf = (header: string, fields: readonly (keyof typeof MEASUREMENT_ALIASES)[]): boolean => {
  const key = normalizeColumnKey(header);
  return fields.some((f) => (MEASUREMENT_ALIASES[f] as readonly string[]).includes(key));
};

export const isNodeColumn = (header: string): boolean => isColumnOf(header, ['node_id']);

/** Radio or traffic measurement; other names that contain a usual abbreviation (rx_level_avg…) are accepted too. */
export const isMetricColumn = (header: string): boolean =>
  isColumnOf(header, ['tx_power_dbm', 'rx_power_dbm', 'snr_db', 'throughput_mbps', 'tx_rate_mbps', 'rx_rate_mbps', 'ber', 'latency_ms']) ||
  /rx|tx|rsl|rsrp|rsrq|rssi|snr|sinr|osnr|throughput|debit|traffic|bitrate|ber|latency|latence/.test(normalizeColumnKey(header));
