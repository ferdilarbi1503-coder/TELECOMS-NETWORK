import fs from 'node:fs';
import type { SnmpCustomField } from '../../shared/types.js';

/**
 * SNMP collection settings, read from a JSON file kept out of git (it holds the
 * communities and SNMPv3 keys). See config/snmp.example.json.
 */

export type SnmpVersion = '1' | '2c' | '3';
export type SnmpSecurityLevel = 'noAuthNoPriv' | 'authNoPriv' | 'authPriv';
export type SnmpAuthProtocol = 'md5' | 'sha' | 'sha224' | 'sha256' | 'sha384' | 'sha512';
export type SnmpPrivProtocol = 'des' | 'aes' | 'aes256b' | 'aes256r';

export interface SnmpV3User {
  name: string;
  level: SnmpSecurityLevel;
  auth_protocol?: SnmpAuthProtocol;
  auth_key?: string;
  priv_protocol?: SnmpPrivProtocol;
  priv_key?: string;
}

export interface SnmpCustomMetric {
  field: SnmpCustomField;
  oid: string;
  scale: number;
  offset: number;
}

export interface SnmpTargetConfig {
  host: string;
  port: number;
  version: SnmpVersion;
  community?: string;
  user?: SnmpV3User;
  /** Name used in the application; default: sysName, else the host. */
  node_id?: string;
  /** ifIndex of the interfaces whose traffic is counted; default: the busiest interface that is up. */
  interfaces?: number[];
  tech_type?: string;
  metrics: SnmpCustomMetric[];
}

export interface SnmpConfig {
  poll_interval_sec: number;
  timeout_ms: number;
  retries: number;
  /** Measurements kept in memory (oldest dropped first). */
  max_measurements: number;
  /** The analysis agents run at most this often. */
  analysis_min_interval_sec: number;
  traps: {
    enabled: boolean;
    port: number;
    address?: string;
    communities: string[];
    users: SnmpV3User[];
  };
  targets: SnmpTargetConfig[];
}

export class SnmpConfigError extends Error {}

export const CUSTOM_FIELDS: readonly SnmpCustomField[] = [
  'rx_power_dbm',
  'tx_power_dbm',
  'snr_db',
  'ber',
  'temperature_c',
  'frequency_ghz',
  'bandwidth_mhz',
  'latency_ms',
  'packet_loss_pct',
  'capacity_mbps',
];

const OID_RE = /^\.?[0-2](\.\d{1,10}){1,127}$/;
const MAX_TARGETS = 500;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown, def: number, min: number, max: number, what: string): number {
  if (v === undefined || v === null) return def;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new SnmpConfigError(`${what} doit être un nombre entre ${min} et ${max} (reçu : ${JSON.stringify(v)}).`);
  }
  return n;
}

function text(v: unknown, what: string, maxLen = 255): string {
  if (typeof v !== 'string' || !v.trim()) throw new SnmpConfigError(`${what} est obligatoire.`);
  if (v.length > maxLen) throw new SnmpConfigError(`${what} est trop long (${maxLen} caractères maximum).`);
  return v.trim();
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], def: T | undefined, what: string): T {
  if ((v === undefined || v === null) && def !== undefined) return def;
  if (typeof v === 'string' && (allowed as readonly string[]).includes(v)) return v as T;
  throw new SnmpConfigError(`${what} doit valoir ${allowed.map((a) => `« ${a} »`).join(', ')} (reçu : ${JSON.stringify(v)}).`);
}

function parseUser(v: unknown, where: string): SnmpV3User {
  if (!isObj(v)) throw new SnmpConfigError(`${where} : « user » (SNMPv3) doit être un objet.`);
  const level = oneOf(v.level, ['noAuthNoPriv', 'authNoPriv', 'authPriv'] as const, 'authPriv', `${where} : user.level`);
  const user: SnmpV3User = { name: text(v.name, `${where} : user.name`, 64), level };
  if (level !== 'noAuthNoPriv') {
    user.auth_protocol = oneOf(
      v.auth_protocol,
      ['md5', 'sha', 'sha224', 'sha256', 'sha384', 'sha512'] as const,
      'sha',
      `${where} : user.auth_protocol`
    );
    user.auth_key = text(v.auth_key, `${where} : user.auth_key`);
    if (user.auth_key.length < 8) throw new SnmpConfigError(`${where} : user.auth_key doit faire au moins 8 caractères (RFC 3414).`);
  }
  if (level === 'authPriv') {
    user.priv_protocol = oneOf(v.priv_protocol, ['des', 'aes', 'aes256b', 'aes256r'] as const, 'aes', `${where} : user.priv_protocol`);
    user.priv_key = text(v.priv_key, `${where} : user.priv_key`);
    if (user.priv_key.length < 8) throw new SnmpConfigError(`${where} : user.priv_key doit faire au moins 8 caractères (RFC 3414).`);
  }
  return user;
}

function parseVersion(v: unknown, where: string): SnmpVersion {
  const s = v === undefined || v === null ? '2c' : String(v).toLowerCase().replace(/^v/, '');
  if (s === '1' || s === '2c' || s === '3') return s;
  if (s === '2') return '2c';
  throw new SnmpConfigError(`${where} : version doit valoir « 1 », « 2c » ou « 3 » (reçu : ${JSON.stringify(v)}).`);
}

function parseMetrics(v: unknown, where: string): SnmpCustomMetric[] {
  if (v === undefined || v === null) return [];
  if (!isObj(v)) {
    throw new SnmpConfigError(`${where} : « metrics » doit être un objet { "rx_power_dbm": { "oid": "…", "scale": 0.1 } }.`);
  }
  const out: SnmpCustomMetric[] = [];
  for (const [field, def] of Object.entries(v)) {
    if (!(CUSTOM_FIELDS as readonly string[]).includes(field)) {
      throw new SnmpConfigError(`${where} : mesure inconnue « ${field} ». Mesures possibles : ${CUSTOM_FIELDS.join(', ')}.`);
    }
    const d = typeof def === 'string' ? { oid: def } : def;
    if (!isObj(d)) throw new SnmpConfigError(`${where} : metrics.${field} doit contenir un OID.`);
    const oid = text(d.oid, `${where} : metrics.${field}.oid`).replace(/^\./, '');
    if (!OID_RE.test(oid)) throw new SnmpConfigError(`${where} : metrics.${field}.oid « ${oid} » n’est pas un OID numérique.`);
    out.push({
      field: field as SnmpCustomField,
      oid,
      scale: num(d.scale, 1, -1e12, 1e12, `${where} : metrics.${field}.scale`),
      offset: num(d.offset, 0, -1e12, 1e12, `${where} : metrics.${field}.offset`),
    });
  }
  return out;
}

function parseTarget(v: unknown, i: number): SnmpTargetConfig {
  const where = `targets[${i}]`;
  if (!isObj(v)) throw new SnmpConfigError(`${where} doit être un objet.`);
  const host = text(v.host, `${where} : host`, 253);
  if (!/^[A-Za-z0-9.:\-_[\]]+$/.test(host)) throw new SnmpConfigError(`${where} : host « ${host} » n’est pas une adresse valide.`);
  const version = parseVersion(v.version, where);
  const target: SnmpTargetConfig = {
    host,
    port: num(v.port, 161, 1, 65535, `${where} : port`),
    version,
    metrics: parseMetrics(v.metrics, where),
  };
  if (version === '3') target.user = parseUser(v.user, where);
  else target.community = text(v.community, `${where} : community`, 128);
  if (v.node_id !== undefined) target.node_id = text(v.node_id, `${where} : node_id`, 128);
  if (v.tech_type !== undefined) target.tech_type = text(v.tech_type, `${where} : tech_type`, 64);
  if (v.interfaces !== undefined) {
    if (!Array.isArray(v.interfaces) || v.interfaces.length === 0) {
      throw new SnmpConfigError(`${where} : interfaces doit être une liste d’ifIndex, par exemple [1, 3].`);
    }
    target.interfaces = v.interfaces.map((x, j) => num(x, 0, 1, 2 ** 31 - 1, `${where} : interfaces[${j}]`));
  }
  return target;
}

export function parseSnmpConfig(raw: unknown): SnmpConfig {
  if (!isObj(raw)) throw new SnmpConfigError('Le fichier de configuration SNMP doit contenir un objet JSON.');
  if (!Array.isArray(raw.targets)) throw new SnmpConfigError('« targets » (liste des équipements à interroger) est obligatoire.');
  if (raw.targets.length > MAX_TARGETS) throw new SnmpConfigError(`Au plus ${MAX_TARGETS} équipements par configuration.`);
  const traps = isObj(raw.traps) ? raw.traps : {};
  const config: SnmpConfig = {
    poll_interval_sec: num(raw.poll_interval_sec, 60, 10, 3600, 'poll_interval_sec'),
    timeout_ms: num(raw.timeout_ms, 3000, 200, 30_000, 'timeout_ms'),
    retries: num(raw.retries, 1, 0, 5, 'retries'),
    max_measurements: num(raw.max_measurements, 20_000, 100, 200_000, 'max_measurements'),
    analysis_min_interval_sec: num(raw.analysis_min_interval_sec, 60, 10, 3600, 'analysis_min_interval_sec'),
    traps: {
      enabled: traps.enabled === undefined ? true : traps.enabled === true,
      port: num(traps.port, 162, 1, 65535, 'traps.port'),
      communities: Array.isArray(traps.communities)
        ? traps.communities.map((c, j) => text(c, `traps.communities[${j}]`, 128))
        : [],
      users: Array.isArray(traps.users) ? traps.users.map((u, j) => parseUser(u, `traps.users[${j}]`)) : [],
    },
    targets: raw.targets.map(parseTarget),
  };
  if (traps.address !== undefined) config.traps.address = text(traps.address, 'traps.address', 64);
  if (config.traps.enabled && config.traps.communities.length === 0 && config.traps.users.length === 0) {
    throw new SnmpConfigError(
      'Récepteur de traps activé sans communauté ni utilisateur autorisé : ajoutez traps.communities (ou traps.users), ou mettez traps.enabled à false.'
    );
  }
  const seen = new Set<string>();
  for (const t of config.targets) {
    const k = `${t.host}:${t.port}`;
    if (seen.has(k)) throw new SnmpConfigError(`Équipement en double dans targets : ${k}.`);
    seen.add(k);
  }
  return config;
}

export function loadSnmpConfig(filePath: string): { config: SnmpConfig | null; error: string | null } {
  if (!fs.existsSync(filePath)) return { config: null, error: null };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return { config: null, error: `Fichier ${filePath} illisible : ${(err as Error).message}` };
  }
  try {
    return { config: parseSnmpConfig(raw), error: null };
  } catch (err) {
    if (err instanceof SnmpConfigError) return { config: null, error: err.message };
    throw err;
  }
}
