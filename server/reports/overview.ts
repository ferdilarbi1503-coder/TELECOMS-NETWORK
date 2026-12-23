import type {
  EnergyResponse,
  OverviewPendingItem,
  OverviewResponse,
  QosGoal,
  QosResponse,
  SecurityReport,
  SnmpStatusResponse,
  SyslogStatusResponse,
} from '../../shared/types.js';

/**
 * Dashboard summary: what waits for the team's decision in the QoS, energy and
 * security modules (most urgent first), and whether SNMP and syslog collection run.
 */

export interface OverviewInput {
  sourceName: string;
  qos: QosResponse;
  energy: EnergyResponse;
  security: SecurityReport;
  snmp: SnmpStatusResponse;
  syslog: SyslogStatusResponse;
  /** Items listed per module (default 4). */
  top?: number;
  now?: Date;
}

const GOAL_ORDER: QosGoal[] = ['Rétablir la qualité', 'Réduire le brouillage', 'Augmenter la capacité', 'Réduire la puissance émise'];
const CONFIDENCE_ORDER = { élevée: 0, moyenne: 1, faible: 2 } as const;

export function buildOverview(input: OverviewInput): OverviewResponse {
  const top = input.top ?? 4;

  // Security: incidents are already sorted by severity, then most recent
  const sec = input.security;
  const pendingIncidents = sec.incidents.filter((i) => i.decision === null);
  const sevCount = (s: string) => pendingIncidents.filter((i) => i.severity === s).length;

  // QoS: quality first, then interference, capacity, power; most confident first
  const pendingQos = input.qos.nodes
    .flatMap((n) => n.recommendations)
    .filter((r) => r.decision === null)
    .sort(
      (a, b) =>
        GOAL_ORDER.indexOf(a.goal) - GOAL_ORDER.indexOf(b.goal) || CONFIDENCE_ORDER[a.confidence] - CONFIDENCE_ORDER[b.confidence]
    );

  // Energy: largest saving first
  const allSleep = input.energy.nodes.flatMap((n) => (n.action ? [n.action] : []));
  const pendingSleep = allSleep.filter((a) => a.decision === null).sort((a, b) => b.saving_w - a.saving_w);

  const snmp = input.snmp;
  const syslog = input.syslog;
  return {
    generated_at: (input.now ?? new Date()).toISOString(),
    source_name: input.sourceName,
    security: {
      incidents: sec.incidents.length,
      pending: pendingIncidents.length,
      pending_by_severity: { critique: sevCount('critique'), elevee: sevCount('élevée'), moyenne: sevCount('moyenne'), faible: sevCount('faible') },
      top: pendingIncidents.slice(0, top).map(
        (i): OverviewPendingItem => ({
          id: i.id,
          node: i.nodes.join(', '),
          title: i.title,
          detail: `Niveau ${i.response.level} · ${i.response.label}`,
          severity: i.severity,
        })
      ),
      log_synthetic: sec.log_synthetic,
    },
    qos: {
      proposals: input.qos.counts.recommendations,
      pending: pendingQos.length,
      top: pendingQos.slice(0, top).map((r) => ({
        id: r.id,
        node: r.node_id,
        title: r.action,
        detail: `${r.goal} · confiance ${r.confidence}`,
      })),
    },
    energy: {
      proposals: allSleep.length,
      pending: pendingSleep.length,
      pending_saving_w: Math.round(pendingSleep.reduce((s, a) => s + a.saving_w, 0)),
      top: pendingSleep.slice(0, top).map((a) => ({
        id: a.id,
        node: a.node_id,
        title: a.action,
        detail: `${Math.round(a.saving_w)} W pendant la veille · ${a.window}`,
      })),
    },
    live: {
      snmp: {
        configured: snmp.configured,
        running: snmp.running,
        targets: snmp.targets.length,
        traps_received: snmp.traps.received,
        last_analysis_at: snmp.last_analysis_at,
      },
      syslog: {
        configured: syslog.configured,
        running: syslog.running,
        received: syslog.received,
        refused: syslog.refused,
        security_events: syslog.security_events,
      },
    },
  };
}
