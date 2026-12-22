import type { AlarmEvent, AlarmSeverity } from '../../shared/types.js';
import { vendorFromOid } from '../agents/equipmentDetection.js';
import { numberValue, textValue, type Varbind } from './snmpPoller.js';

/**
 * SNMP notifications (v1 traps, v2c/v3 traps and informs) turned into alarms.
 * Only the generic traps of RFC 3418 / IF-MIB have a known meaning here; for vendor
 * traps the OID and the enterprise are kept, and the severity is not guessed.
 */

const SNMP_TRAP_OID = '1.3.6.1.6.3.1.1.4.1.0';
const SYS_UPTIME = '1.3.6.1.2.1.1.3.0';
const IF_INDEX = '1.3.6.1.2.1.2.2.1.1.';
const IF_DESCR = '1.3.6.1.2.1.2.2.1.2.';
const IF_NAME = '1.3.6.1.2.1.31.1.1.1.1.';

export const TRAP = {
  coldStart: '1.3.6.1.6.3.1.1.5.1',
  warmStart: '1.3.6.1.6.3.1.1.5.2',
  linkDown: '1.3.6.1.6.3.1.1.5.3',
  linkUp: '1.3.6.1.6.3.1.1.5.4',
  authenticationFailure: '1.3.6.1.6.3.1.1.5.5',
} as const;

interface KnownTrap {
  code: string;
  severity: AlarmSeverity;
  service_affecting: boolean;
  text: string;
}

const KNOWN: Record<string, KnownTrap> = {
  [TRAP.coldStart]: {
    code: 'COLD_START',
    severity: 'major',
    service_affecting: true,
    text: 'Redémarrage à froid de l’équipement (coldStart) : le trafic a été interrompu',
  },
  [TRAP.warmStart]: {
    code: 'WARM_START',
    severity: 'warning',
    service_affecting: false,
    text: 'Réinitialisation logicielle de l’équipement (warmStart)',
  },
  [TRAP.linkDown]: { code: 'LINK_DOWN', severity: 'major', service_affecting: true, text: 'Interface hors service (linkDown)' },
  [TRAP.linkUp]: { code: 'LINK_UP', severity: 'info', service_affecting: false, text: 'Interface rétablie (linkUp)' },
  [TRAP.authenticationFailure]: {
    code: 'AUTH_FAILURE',
    severity: 'warning',
    service_affecting: false,
    text: 'Requête SNMP refusée par l’équipement : communauté ou utilisateur invalide (authenticationFailure)',
  },
};

export interface TrapPdu {
  type: number;
  varbinds?: Varbind[];
  /** SNMPv1 only */
  enterprise?: string;
  agentAddr?: string;
  generic?: number;
  specific?: number;
}

export interface TrapNotification {
  pdu: TrapPdu;
  rinfo?: { address?: string };
}

/** Notification OID; SNMPv1 traps are converted as in RFC 3584 §3.1. */
export function trapOid(pdu: TrapPdu): string | null {
  if (pdu.type === 164) {
    if (pdu.generic !== undefined && pdu.generic >= 0 && pdu.generic < 6) return `1.3.6.1.6.3.1.1.5.${pdu.generic + 1}`;
    if (pdu.enterprise) return `${pdu.enterprise}.0.${pdu.specific ?? 0}`;
    return null;
  }
  const vb = pdu.varbinds?.find((v) => v.oid === SNMP_TRAP_OID);
  return vb ? textValue(vb) : null;
}

/** Address of the equipment that raised the trap (SNMPv1 agent-addr, else the UDP sender). */
export function trapSource(n: TrapNotification): string | null {
  const a = n.pdu.type === 164 ? n.pdu.agentAddr : undefined;
  if (a && a !== '0.0.0.0') return a;
  return n.rinfo?.address ?? null;
}

function interfaceOf(vbs: Varbind[]): { index: number | null; name: string | null } {
  let index: number | null = null;
  let name: string | null = null;
  for (const vb of vbs) {
    if (vb.oid.startsWith(IF_INDEX)) index = numberValue(vb) ?? Number(vb.oid.slice(IF_INDEX.length));
    else if (vb.oid.startsWith(IF_NAME)) {
      name = textValue(vb);
      index ??= Number(vb.oid.slice(IF_NAME.length));
    } else if (vb.oid.startsWith(IF_DESCR)) {
      name ??= textValue(vb);
      index ??= Number(vb.oid.slice(IF_DESCR.length));
    }
  }
  return { index: Number.isInteger(index) ? index : null, name };
}

/** Readable payload of a vendor trap: text values only, a few of them. */
function payloadSummary(vbs: Varbind[]): string {
  const parts: string[] = [];
  for (const vb of vbs) {
    if (vb.oid === SNMP_TRAP_OID || vb.oid === SYS_UPTIME) continue;
    const t = Buffer.isBuffer(vb.value) || typeof vb.value === 'string' ? textValue(vb) : null;
    if (t && /[A-Za-z\u00C0-\u024F\u4E00-\u9FFF]/.test(t)) parts.push(t.slice(0, 120));
    if (parts.length >= 3) break;
  }
  return parts.join(' ; ');
}

export interface TrapConversion {
  alarm: AlarmEvent;
  /** linkUp: the open linkDown of this node and interface is cleared. */
  clears: { node_id: string; if_index: number | null } | null;
}

export function trapToAlarm(
  n: TrapNotification,
  resolveNode: (address: string | null) => string,
  seq: number,
  now: Date = new Date()
): TrapConversion | null {
  const oid = trapOid(n.pdu);
  if (!oid) return null;
  const src = trapSource(n);
  const nodeId = resolveNode(src);
  const vbs = n.pdu.varbinds ?? [];
  const iface = interfaceOf(vbs);
  const ifLabel = iface.name ?? (iface.index !== null ? `ifIndex ${iface.index}` : null);
  const known = KNOWN[oid];
  const at = now.toISOString();
  const source = `trap SNMP de ${src ?? 'adresse inconnue'}`;

  if (known) {
    const code = known.code === 'LINK_DOWN' || known.code === 'LINK_UP' ? `${known.code}${iface.index !== null ? `:${iface.index}` : ''}` : known.code;
    return {
      alarm: {
        id: `trap-${seq}`,
        node_id: nodeId,
        raised_at: at,
        cleared_at: known.code === 'LINK_UP' ? at : null,
        active: known.code !== 'LINK_UP',
        code,
        description: ifLabel ? `${known.text} — ${ifLabel}` : known.text,
        severity: known.severity,
        service_affecting: known.service_affecting,
        source,
      },
      clears: known.code === 'LINK_UP' ? { node_id: nodeId, if_index: iface.index } : null,
    };
  }

  const vendor = vendorFromOid(oid)?.vendor ?? null;
  const payload = payloadSummary(vbs);
  return {
    alarm: {
      id: `trap-${seq}`,
      node_id: nodeId,
      raised_at: at,
      cleared_at: null,
      active: true,
      code: oid,
      description:
        `Trap ${vendor ?? 'constructeur'} ${oid} : MIB constructeur non chargée, sévérité non déterminée` +
        (payload ? ` — ${payload}` : ''),
      severity: 'warning',
      service_affecting: false,
      source,
    },
    clears: null,
  };
}

/** Clear the open linkDown alarms matched by a linkUp; returns how many were cleared. */
export function applyClear(alarms: AlarmEvent[], clear: NonNullable<TrapConversion['clears']>, at: string): number {
  const key = clear.node_id.trim().toUpperCase();
  let n = 0;
  for (const a of alarms) {
    if (!a.active || a.node_id.trim().toUpperCase() !== key || !a.code.startsWith('LINK_DOWN')) continue;
    if (clear.if_index !== null && a.code !== `LINK_DOWN:${clear.if_index}` && a.code !== 'LINK_DOWN') continue;
    a.active = false;
    a.cleared_at = at;
    n++;
  }
  return n;
}
