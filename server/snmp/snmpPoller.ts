import snmp from 'net-snmp';
import type { EquipmentLogEntry } from '../../shared/types.js';
import { mapRawObjectToEntry } from '../agents/logTrainingAgent.js';
import { detectEquipment, type NodeObservation } from '../agents/equipmentDetection.js';
import type { SnmpConfig, SnmpTargetConfig, SnmpV3User } from './snmpConfig.js';

/**
 * Polling of one equipment with standard MIBs:
 *  - SNMPv2-MIB system group (sysDescr, sysObjectID, sysUpTime, sysName);
 *  - IF-MIB counters (64-bit ifXTable when present, else 32-bit ifTable) -> traffic;
 *  - HOST-RESOURCES-MIB hrProcessorLoad -> CPU;
 *  - ENTITY-SENSOR-MIB (RFC 3433) celsius sensors -> temperature;
 *  - vendor OIDs declared in the configuration (RSL, TSL, SNR…).
 * Radio levels live in proprietary MIBs: nothing is assumed about them.
 */

export const OID = {
  sysDescr: '1.3.6.1.2.1.1.1.0',
  sysObjectID: '1.3.6.1.2.1.1.2.0',
  sysUpTime: '1.3.6.1.2.1.1.3.0',
  sysName: '1.3.6.1.2.1.1.5.0',
  ifDescr: '1.3.6.1.2.1.2.2.1.2',
  ifType: '1.3.6.1.2.1.2.2.1.3',
  ifSpeed: '1.3.6.1.2.1.2.2.1.5',
  ifOperStatus: '1.3.6.1.2.1.2.2.1.8',
  ifInOctets: '1.3.6.1.2.1.2.2.1.10',
  ifOutOctets: '1.3.6.1.2.1.2.2.1.16',
  ifName: '1.3.6.1.2.1.31.1.1.1.1',
  ifHCInOctets: '1.3.6.1.2.1.31.1.1.1.6',
  ifHCOutOctets: '1.3.6.1.2.1.31.1.1.1.10',
  ifHighSpeed: '1.3.6.1.2.1.31.1.1.1.15',
  hrProcessorLoad: '1.3.6.1.2.1.25.3.3.1.2',
  entPhySensorType: '1.3.6.1.2.1.99.1.1.1.1',
  entPhySensorScale: '1.3.6.1.2.1.99.1.1.1.2',
  entPhySensorPrecision: '1.3.6.1.2.1.99.1.1.1.3',
  entPhySensorValue: '1.3.6.1.2.1.99.1.1.1.4',
  entPhySensorOperStatus: '1.3.6.1.2.1.99.1.1.1.5',
} as const;

/** IANAifType values of virtual or logical interfaces, whose traffic is also counted elsewhere. */
const VIRTUAL_IF_TYPES = new Set([24 /* softwareLoopback */, 53 /* propVirtual */, 131 /* tunnel */, 135 /* l2vlan */, 136 /* l3ipvlan */]);

export interface Varbind {
  oid: string;
  type?: number;
  value?: unknown;
}

/** What the poller needs from an SNMP session; replaced by a fake in tests. */
export interface SnmpClient {
  get(oids: string[]): Promise<Varbind[]>;
  /** All varbinds under a subtree; an empty list when the device does not implement it. */
  walk(baseOid: string): Promise<Varbind[]>;
  close(): void;
}

// ---------------------------------------------------------------------------
// Varbind values
// ---------------------------------------------------------------------------

const ERROR_TYPES = new Set([128, 129, 130]); // noSuchObject, noSuchInstance, endOfMibView

export function isMissing(vb: Varbind | undefined): boolean {
  return !vb || vb.value === undefined || vb.value === null || (vb.type !== undefined && ERROR_TYPES.has(vb.type));
}

/** Counters as bigint: Counter64 arrives as an 8-byte big-endian Buffer. */
export function counterValue(vb: Varbind | undefined): bigint | null {
  if (isMissing(vb)) return null;
  const v = vb!.value;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? BigInt(Math.trunc(v)) : null;
  if (Buffer.isBuffer(v)) {
    if (v.length === 0 || v.length > 9) return null;
    let n = 0n;
    for (const byte of v) n = (n << 8n) | BigInt(byte);
    return n;
  }
  return null;
}

/** Numbers; some vendors expose levels as text ("-45.3"), which is accepted too. */
export function numberValue(vb: Varbind | undefined): number | null {
  if (isMissing(vb)) return null;
  const v = vb!.value;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  if (Buffer.isBuffer(v)) {
    if (vb!.type === 70) return Number(counterValue(vb));
    const s = v.toString('latin1').trim();
    return /^[-+]?\d+(\.\d+)?$/.test(s) ? Number(s) : null;
  }
  if (typeof v === 'string') return /^[-+]?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : null;
  return null;
}

export function textValue(vb: Varbind | undefined): string | null {
  if (isMissing(vb)) return null;
  const v = vb!.value;
  const s = Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
  const clean = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  return clean ? clean.slice(0, 500) : null;
}

/** Column values indexed by the last OID arc (ifIndex, sensor index…). */
export function byIndex(vbs: Varbind[], base: string): Map<number, Varbind> {
  const out = new Map<number, Varbind>();
  const prefix = `${base}.`;
  for (const vb of vbs) {
    if (!vb.oid.startsWith(prefix)) continue;
    const idx = Number(vb.oid.slice(prefix.length));
    if (Number.isInteger(idx)) out.set(idx, vb);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Traffic from counters
// ---------------------------------------------------------------------------

export interface IfSample {
  index: number;
  name: string;
  type: number | null;
  up: boolean;
  speed_mbps: number | null;
  in_octets: bigint | null;
  out_octets: bigint | null;
  bits: 32 | 64;
}

export interface CounterSnapshot {
  /** Wall-clock time of the poll, ms. */
  at: number;
  /** sysUpTime in hundredths of a second. */
  uptime_cs: number | null;
  ifs: Map<number, IfSample>;
}

const TWO_32 = 2n ** 32n;

/** Counter increase, or null after a reset (reboot, 64-bit wrap, counter type change). */
export function counterDelta(prev: bigint, cur: bigint, bits: 32 | 64): bigint | null {
  if (cur >= prev) return cur - prev;
  // A 32-bit counter wraps after 4 GB: about 34 s at 1 Gbit/s, so the poll interval must stay short for fast links
  return bits === 32 ? cur + TWO_32 - prev : null;
}

/** Seconds between two polls: device uptime when consistent, else wall clock; null after a reboot. */
export function elapsedSeconds(prev: CounterSnapshot, cur: CounterSnapshot): number | null {
  const wall = (cur.at - prev.at) / 1000;
  if (wall <= 0) return null;
  if (prev.uptime_cs !== null && cur.uptime_cs !== null) {
    if (cur.uptime_cs < prev.uptime_cs) return null; // rebooted: counters restarted from zero
    const dev = (cur.uptime_cs - prev.uptime_cs) / 100;
    if (dev > 0 && Math.abs(dev - wall) <= 0.5 * wall) return dev;
  }
  return wall;
}

export interface IfRate {
  index: number;
  name: string;
  in_mbps: number;
  out_mbps: number;
  speed_mbps: number | null;
}

export function interfaceRates(prev: CounterSnapshot, cur: CounterSnapshot): IfRate[] {
  const dt = elapsedSeconds(prev, cur);
  if (dt === null) return [];
  const out: IfRate[] = [];
  for (const [idx, c] of cur.ifs) {
    const p = prev.ifs.get(idx);
    if (!p || p.bits !== c.bits || c.in_octets === null || c.out_octets === null || p.in_octets === null || p.out_octets === null) {
      continue;
    }
    const din = counterDelta(p.in_octets, c.in_octets, c.bits);
    const dout = counterDelta(p.out_octets, c.out_octets, c.bits);
    if (din === null || dout === null) continue;
    out.push({
      index: idx,
      name: c.name,
      in_mbps: (Number(din) * 8) / dt / 1e6,
      out_mbps: (Number(dout) * 8) / dt / 1e6,
      speed_mbps: c.speed_mbps,
    });
  }
  return out;
}

/**
 * Interfaces whose traffic is reported. Configured ifIndex list first; otherwise the
 * busiest physical interface that is up (summing all ports would count transit traffic twice).
 */
export function selectInterfaces(cur: CounterSnapshot, rates: IfRate[], configured?: number[]): IfRate[] {
  if (configured?.length) return rates.filter((r) => configured.includes(r.index));
  const eligible = rates.filter((r) => {
    const s = cur.ifs.get(r.index);
    return s && s.up && !(s.type !== null && VIRTUAL_IF_TYPES.has(s.type));
  });
  if (eligible.length === 0) return [];
  return [eligible.reduce((best, r) => (r.in_mbps + r.out_mbps > best.in_mbps + best.out_mbps ? r : best))];
}

// ---------------------------------------------------------------------------
// Sensors
// ---------------------------------------------------------------------------

/** EntitySensorDataScale (RFC 3433): yocto(1) … units(9) … yotta(17), steps of 10^3. */
export function sensorValue(raw: number, scale: number, precision: number): number {
  const exp = Number.isInteger(scale) && scale >= 1 && scale <= 17 ? (scale - 9) * 3 : 0;
  const prec = Number.isInteger(precision) && precision >= -8 && precision <= 9 ? precision : 0;
  return raw * 10 ** exp / 10 ** prec;
}

/** Highest celsius sensor reading that is operational. */
export function maxCelsius(type: Varbind[], scale: Varbind[], precision: Varbind[], value: Varbind[], status: Varbind[]): number | null {
  const types = byIndex(type, OID.entPhySensorType);
  const scales = byIndex(scale, OID.entPhySensorScale);
  const precs = byIndex(precision, OID.entPhySensorPrecision);
  const values = byIndex(value, OID.entPhySensorValue);
  const statuses = byIndex(status, OID.entPhySensorOperStatus);
  let best: number | null = null;
  for (const [idx, t] of types) {
    if (numberValue(t) !== 8) continue; // celsius(8)
    const st = numberValue(statuses.get(idx));
    if (st !== null && st !== 1) continue; // ok(1)
    const raw = numberValue(values.get(idx));
    if (raw === null) continue;
    const c = sensorValue(raw, numberValue(scales.get(idx)) ?? 9, numberValue(precs.get(idx)) ?? 0);
    if (c > -60 && c < 200 && (best === null || c > best)) best = c;
  }
  return best;
}

// ---------------------------------------------------------------------------
// One poll
// ---------------------------------------------------------------------------

export interface PollResult {
  node_id: string;
  sys_name: string | null;
  sys_descr: string | null;
  sys_object_id: string | null;
  snapshot: CounterSnapshot;
  /** Values really read, by measurement field. */
  values: Partial<Record<string, number>>;
  interfaces: IfRate[];
  /** Null while the first counters are not yet compared (first poll, reboot). */
  entry: EquipmentLogEntry | null;
  observation: NodeObservation;
  warnings: string[];
}

async function walkSafe(client: SnmpClient, oid: string): Promise<Varbind[]> {
  try {
    return await client.walk(oid);
  } catch {
    return [];
  }
}

export async function pollTarget(
  client: SnmpClient,
  target: SnmpTargetConfig,
  prev: CounterSnapshot | null,
  now: number = Date.now()
): Promise<PollResult> {
  // System group: if this fails the equipment is unreachable, and the error goes up
  const sys = await client.get([OID.sysDescr, OID.sysObjectID, OID.sysUpTime, OID.sysName]);
  const sysDescr = textValue(sys[0]);
  const sysObjectId = textValue(sys[1]);
  const uptime = numberValue(sys[2]);
  const sysName = textValue(sys[3]);
  const nodeId = target.node_id ?? sysName ?? target.host;
  const warnings: string[] = [];

  const [types, opers, descrs, names, hcIn, hcOut, highSpeed] = await Promise.all([
    walkSafe(client, OID.ifType),
    walkSafe(client, OID.ifOperStatus),
    walkSafe(client, OID.ifDescr),
    walkSafe(client, OID.ifName),
    walkSafe(client, OID.ifHCInOctets),
    walkSafe(client, OID.ifHCOutOctets),
    walkSafe(client, OID.ifHighSpeed),
  ]);
  const has64 = hcIn.length > 0 && hcOut.length > 0;
  const [in32, out32, speed32] = await Promise.all([
    has64 ? Promise.resolve([]) : walkSafe(client, OID.ifInOctets),
    has64 ? Promise.resolve([]) : walkSafe(client, OID.ifOutOctets),
    highSpeed.length > 0 ? Promise.resolve([]) : walkSafe(client, OID.ifSpeed),
  ]);

  const typeBy = byIndex(types, OID.ifType);
  const operBy = byIndex(opers, OID.ifOperStatus);
  const descrBy = byIndex(descrs, OID.ifDescr);
  const nameBy = byIndex(names, OID.ifName);
  const inBy = has64 ? byIndex(hcIn, OID.ifHCInOctets) : byIndex(in32, OID.ifInOctets);
  const outBy = has64 ? byIndex(hcOut, OID.ifHCOutOctets) : byIndex(out32, OID.ifOutOctets);
  const hsBy = byIndex(highSpeed, OID.ifHighSpeed);
  const spBy = byIndex(speed32, OID.ifSpeed);

  const ifs = new Map<number, IfSample>();
  for (const idx of new Set([...operBy.keys(), ...inBy.keys()])) {
    const hs = numberValue(hsBy.get(idx));
    const sp = numberValue(spBy.get(idx));
    ifs.set(idx, {
      index: idx,
      name: textValue(nameBy.get(idx)) ?? textValue(descrBy.get(idx)) ?? `ifIndex ${idx}`,
      type: numberValue(typeBy.get(idx)),
      up: numberValue(operBy.get(idx)) === 1,
      speed_mbps: hs !== null && hs > 0 ? hs : sp !== null && sp > 0 ? sp / 1e6 : null,
      in_octets: counterValue(inBy.get(idx)),
      out_octets: counterValue(outBy.get(idx)),
      bits: has64 ? 64 : 32,
    });
  }
  const snapshot: CounterSnapshot = { at: now, uptime_cs: uptime, ifs };

  for (const idx of target.interfaces ?? []) {
    if (!ifs.has(idx)) warnings.push(`ifIndex ${idx} absent de l’équipement ${nodeId}.`);
  }

  const values: Partial<Record<string, number>> = {};
  const rates = prev ? interfaceRates(prev, snapshot) : [];
  const selected = selectInterfaces(snapshot, rates, target.interfaces);
  if (selected.length > 0) {
    const rx = selected.reduce((s, r) => s + r.in_mbps, 0);
    const tx = selected.reduce((s, r) => s + r.out_mbps, 0);
    values.rx_rate_mbps = round(rx, 3);
    values.tx_rate_mbps = round(tx, 3);
    values.throughput_mbps = round(Math.max(rx, tx), 3);
    const speeds = selected.map((r) => r.speed_mbps).filter((s): s is number => s !== null);
    if (speeds.length === selected.length) values.capacity_mbps = round(speeds.reduce((a, b) => a + b, 0), 3);
  }

  const cpu = await walkSafe(client, OID.hrProcessorLoad);
  const loads = cpu.map(numberValue).filter((v): v is number => v !== null && v >= 0 && v <= 100);
  if (loads.length) values.cpu_usage = round(loads.reduce((a, b) => a + b, 0) / loads.length, 1);

  const sensorType = await walkSafe(client, OID.entPhySensorType);
  if (sensorType.length) {
    const [sc, pr, va, st] = await Promise.all([
      walkSafe(client, OID.entPhySensorScale),
      walkSafe(client, OID.entPhySensorPrecision),
      walkSafe(client, OID.entPhySensorValue),
      walkSafe(client, OID.entPhySensorOperStatus),
    ]);
    const t = maxCelsius(sensorType, sc, pr, va, st);
    if (t !== null) values.temperature_c = round(t, 1);
  }

  if (target.metrics.length) {
    let custom: Varbind[] = [];
    try {
      custom = await client.get(target.metrics.map((m) => m.oid));
    } catch (err) {
      warnings.push(`OID constructeur illisibles sur ${nodeId} : ${(err as Error).message}`);
    }
    target.metrics.forEach((m, i) => {
      const raw = numberValue(custom[i]);
      if (raw === null) {
        if (custom.length) warnings.push(`${m.field} : OID ${m.oid} absent ou non numérique sur ${nodeId}.`);
        return;
      }
      values[m.field] = round(raw * m.scale + m.offset, 6);
    });
  }

  const observation: NodeObservation = {
    node_id: nodeId,
    measurement_rows: 0,
    sys_descr: sysDescr ?? undefined,
    sys_object_id: sysObjectId ?? undefined,
    ip_address: target.host,
    tech_hint: target.tech_type,
    frequency_ghz: values.frequency_ghz,
  };

  // Rates need two polls; an equipment without IF-MIB still reports its vendor OIDs
  const ready = selected.length > 0 || (ifs.size === 0 && target.metrics.length > 0 && Object.keys(values).length > 0);
  let entry: EquipmentLogEntry | null = null;
  if (ready) {
    const det = detectEquipment([observation])[0];
    const tech = target.tech_type ?? (det?.tech_type && det.tech_source !== 'nom' ? det.tech_type : undefined);
    entry = mapRawObjectToEntry(
      { node_id: nodeId, timestamp: new Date(now), ...(tech ? { tech_type: tech } : {}), ...values },
      0
    );
    if (entry) observation.measurement_rows = 1;
  }

  return {
    node_id: nodeId,
    sys_name: sysName,
    sys_descr: sysDescr,
    sys_object_id: sysObjectId,
    snapshot,
    values,
    interfaces: selected,
    entry,
    observation,
    warnings,
  };
}

function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

// ---------------------------------------------------------------------------
// net-snmp session
// ---------------------------------------------------------------------------

const AUTH: Record<string, snmp.AuthProtocols> = {
  md5: snmp.AuthProtocols.md5,
  sha: snmp.AuthProtocols.sha,
  sha224: snmp.AuthProtocols.sha224,
  sha256: snmp.AuthProtocols.sha256,
  sha384: snmp.AuthProtocols.sha384,
  sha512: snmp.AuthProtocols.sha512,
};
const PRIV: Record<string, snmp.PrivProtocols> = {
  des: snmp.PrivProtocols.des,
  aes: snmp.PrivProtocols.aes,
  aes256b: snmp.PrivProtocols.aes256b,
  aes256r: snmp.PrivProtocols.aes256r,
};

export function toNetSnmpUser(u: SnmpV3User): snmp.User {
  const user: snmp.User = { name: u.name, level: snmp.SecurityLevel[u.level] };
  if (u.auth_protocol) user.authProtocol = AUTH[u.auth_protocol];
  if (u.auth_key) user.authKey = u.auth_key;
  if (u.priv_protocol) user.privProtocol = PRIV[u.priv_protocol];
  if (u.priv_key) user.privKey = u.priv_key;
  return user;
}

const MAX_WALK_VARBINDS = 20_000;

/** Lexicographic order of OIDs, arc by arc (numeric). */
export function compareOids(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

function oidUnder(oid: string, base: string): boolean {
  return oid.startsWith(`${base}.`);
}

export function createNetSnmpClient(target: SnmpTargetConfig, cfg: Pick<SnmpConfig, 'timeout_ms' | 'retries'>): SnmpClient {
  const transport = target.host.includes(':') ? 'udp6' : 'udp4';
  const common = { port: target.port, timeout: cfg.timeout_ms, retries: cfg.retries, transport } as const;
  const session =
    target.version === '3'
      ? snmp.createV3Session(target.host, toNetSnmpUser(target.user!), { ...common, version: snmp.Version3 })
      : snmp.createSession(target.host, target.community!, {
          ...common,
          version: target.version === '1' ? snmp.Version1 : snmp.Version2c,
        });
  // Socket errors are reported through the pending requests
  session.on('error', () => {});

  return {
    get(oids) {
      return new Promise((resolve, reject) => {
        session.get(oids, (err, vbs) => (err ? reject(err) : resolve((vbs ?? []) as Varbind[])));
      });
    },
    walk(baseOid) {
      return new Promise((resolve, reject) => {
        const acc: Varbind[] = [];
        let last = baseOid;
        session.subtree(
          baseOid,
          20,
          (vbs) => {
            for (const vb of vbs) {
              // Some agents answer past their MIB with noSuchObject on the same OID instead of
              // endOfMibView: without this guard the walk would repeat forever
              if (snmp.isVarbindError(vb) || !oidUnder(vb.oid, baseOid) || compareOids(vb.oid, last) <= 0) return true;
              acc.push(vb as Varbind);
              last = vb.oid;
            }
            // Returning true stops the walk: protects memory on huge tables
            return acc.length >= MAX_WALK_VARBINDS ? true : undefined;
          },
          (err) => (err ? reject(err) : resolve(acc))
        );
      });
    },
    close() {
      try {
        session.close();
      } catch {
        // already closed
      }
    },
  };
}
