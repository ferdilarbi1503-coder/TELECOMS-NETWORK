import fs from 'node:fs';
import net from 'node:net';

/**
 * Settings of the syslog receiver, read from a JSON file kept out of git (it lists
 * the addresses of the equipment). See config/syslog.example.json.
 */

export interface SyslogSource {
  /** One address (IPv4 or IPv6) or an IPv4 network in CIDR form (192.0.2.0/24). */
  address: string;
  /** Name used in the application for messages from this address; default: the syslog hostname. */
  node_id?: string;
}

export interface SyslogConfig {
  /** Address the receiver listens on (default 0.0.0.0, every interface). */
  address: string;
  udp: { enabled: boolean; port: number };
  tcp: { enabled: boolean; port: number };
  /** Only messages from these addresses are kept; the others are counted as refused. */
  sources: SyslogSource[];
  /** Messages with a syslog severity up to this value (0 emerg … 7 debug) become alarms. */
  alarm_max_severity: number;
  /** Security events and recent messages kept in memory (oldest dropped first). */
  max_events: number;
}

export class SyslogConfigError extends Error {}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(v: unknown, def: number, min: number, max: number, what: string): number {
  if (v === undefined || v === null) return def;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new SyslogConfigError(`${what} doit être un entier entre ${min} et ${max} (reçu : ${JSON.stringify(v)}).`);
  }
  return n;
}

function text(v: unknown, what: string, maxLen: number): string {
  if (typeof v !== 'string' || !v.trim()) throw new SyslogConfigError(`${what} est obligatoire.`);
  if (v.length > maxLen) throw new SyslogConfigError(`${what} est trop long (${maxLen} caractères maximum).`);
  return v.trim();
}

function bool(v: unknown, def: boolean, what: string): boolean {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') throw new SyslogConfigError(`${what} doit valoir true ou false.`);
  return v;
}

function parseSource(v: unknown, i: number): SyslogSource {
  const where = `sources[${i}]`;
  const d = typeof v === 'string' ? { address: v } : v;
  if (!isObj(d)) throw new SyslogConfigError(`${where} doit être une adresse ou un objet { "address": "…", "node_id": "…" }.`);
  const address = text(d.address, `${where} : address`, 64);
  const [ip, bits] = address.split('/');
  if (bits !== undefined) {
    if (net.isIPv4(ip) !== true || !/^\d{1,2}$/.test(bits) || Number(bits) > 32) {
      throw new SyslogConfigError(`${where} : « ${address} » n’est pas un réseau IPv4 valide (exemple : 192.0.2.0/24).`);
    }
  } else if (net.isIP(address) === 0) {
    throw new SyslogConfigError(`${where} : « ${address} » n’est pas une adresse IP.`);
  }
  const src: SyslogSource = { address };
  if (d.node_id !== undefined) src.node_id = text(d.node_id, `${where} : node_id`, 128);
  return src;
}

export function parseSyslogConfig(raw: unknown): SyslogConfig {
  if (!isObj(raw)) throw new SyslogConfigError('Le fichier de configuration syslog doit contenir un objet JSON.');
  const udp = isObj(raw.udp) ? raw.udp : {};
  const tcp = isObj(raw.tcp) ? raw.tcp : {};
  if (!Array.isArray(raw.sources) || raw.sources.length === 0) {
    throw new SyslogConfigError(
      '« sources » (adresses des équipements autorisés à envoyer leur syslog) est obligatoire : le récepteur refuse les messages des autres adresses.'
    );
  }
  if (raw.sources.length > 2000) throw new SyslogConfigError('Au plus 2000 sources par configuration.');
  const config: SyslogConfig = {
    address: raw.address === undefined ? '0.0.0.0' : text(raw.address, 'address', 64),
    udp: { enabled: bool(udp.enabled, true, 'udp.enabled'), port: num(udp.port, 5514, 1, 65535, 'udp.port') },
    tcp: { enabled: bool(tcp.enabled, false, 'tcp.enabled'), port: num(tcp.port, 5514, 1, 65535, 'tcp.port') },
    sources: raw.sources.map(parseSource),
    alarm_max_severity: num(raw.alarm_max_severity, 3, 0, 7, 'alarm_max_severity'),
    max_events: num(raw.max_events, 20_000, 100, 200_000, 'max_events'),
  };
  if (net.isIP(config.address) === 0) throw new SyslogConfigError(`address « ${config.address} » n’est pas une adresse IP.`);
  if (!config.udp.enabled && !config.tcp.enabled) {
    throw new SyslogConfigError('Ni UDP ni TCP activé : mettez udp.enabled ou tcp.enabled à true.');
  }
  return config;
}

export function loadSyslogConfig(filePath: string): { config: SyslogConfig | null; error: string | null } {
  if (!fs.existsSync(filePath)) return { config: null, error: null };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return { config: null, error: `Fichier ${filePath} illisible : ${(err as Error).message}` };
  }
  try {
    return { config: parseSyslogConfig(raw), error: null };
  } catch (err) {
    if (err instanceof SyslogConfigError) return { config: null, error: err.message };
    throw err;
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, p) => acc * 256 + Number(p), 0);
}

/** Address as Node reports it, without the IPv4-mapped IPv6 prefix (::ffff:192.0.2.1). */
export function normalizeAddress(address: string): string {
  const m = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  return (m ? m[1] : address).toLowerCase();
}

/** The configured source this address belongs to, or null when it is not allowed. */
export function matchSource(sources: SyslogSource[], address: string): SyslogSource | null {
  const addr = normalizeAddress(address);
  // An exact address wins over a network
  const exact = sources.find((s) => !s.address.includes('/') && s.address.toLowerCase() === addr);
  if (exact) return exact;
  if (!net.isIPv4(addr)) return null;
  const a = ipv4ToInt(addr);
  for (const s of sources) {
    if (!s.address.includes('/')) continue;
    const [ip, bits] = s.address.split('/');
    const block = 2 ** (32 - Number(bits));
    // Plain arithmetic instead of bitwise operators, which work on signed 32-bit numbers
    if (Math.floor(a / block) === Math.floor(ipv4ToInt(ip) / block)) return s;
  }
  return null;
}
