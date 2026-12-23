import type {
  EquipmentLogEntry,
  TeamDecision,
  SecurityCategory,
  SecurityEvent,
  SecurityEventKind,
  SecurityIncident,
  SecurityReport,
  SecurityResponse,
  SupervisionResponse,
} from '../../shared/types.js';
import { haversineKm, positionOf } from './supervisorAgent.js';

/**
 * Security analysis: groups the security events (logs, alarms, SNMP traps) into
 * incidents — password guessing, compromised account, unexpected configuration
 * changes, repeated restarts, site intrusion — and looks for the radio signature of
 * a jammer in the measurements. Each incident gets a graduated response (watch,
 * verify, contain, isolate and escalate) that the team validates; nothing is applied
 * automatically, and no response cuts the radio service by itself.
 */

export interface SecurityInput {
  sourceName: string;
  events: SecurityEvent[];
  logSource: string | null;
  logSynthetic: boolean;
  /** The live syslog receiver is running (its events are in events, origin 'syslog'). */
  syslogRunning?: boolean;
  entries: EquipmentLogEntry[];
  supervision: SupervisionResponse;
  decisions?: Map<string, TeamDecision>;
}

/** Password guessing: this many failures from one source within the window. */
const BRUTE_FORCE_COUNT = 5;
const BRUTE_FORCE_WINDOW_MS = 10 * 60_000;
/** A successful login this soon after the guessing points to a compromised account. */
const COMPROMISE_WINDOW_MS = 60 * 60_000;
/** Changes made this soon after a suspicious login are attributed to it. */
const AFTER_LOGIN_MS = 2 * 3600_000;
const FAILURES_TO_REPORT = 3;
const SNMP_FAILURES_TO_REPORT = 3;
/** Working hours (UTC) used to judge changes and site access. */
const WORK_START_H = 7;
const WORK_END_H = 20;
/** Jamming: SNR falls this much within a few samples while the received level stays put. */
const JAM_DROP_DB = 6;
const JAM_RX_STABLE_DB = 1.5;
const JAM_SAME_ONSET_MS = 15 * 60_000;

const key = (id: string) => id.trim().toUpperCase();
const t = (iso: string) => Date.parse(iso);
const offHours = (iso: string) => {
  const h = new Date(iso).getUTCHours();
  return h < WORK_START_H || h >= WORK_END_H;
};
const hm = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const fmt = (v: number, d = 1) => v.toFixed(d).replace('.', ',');

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function isMeasured(e: EquipmentLogEntry, field: string): boolean {
  return !(e.missing_fields ?? []).includes(field);
}

const SEVERITY_ORDER = { critique: 0, élevée: 1, moyenne: 2, faible: 3 } as const;

const RESPONSES: Record<SecurityCategory, (ctx: { ip: string | null; user: string | null; nodes: string[]; radio: boolean; off: boolean }) => SecurityResponse> = {
  compromission: ({ ip, user, radio }) => ({
    level: 4,
    label: 'Isoler et escalader',
    actions: [
      `Désactiver le compte ${user ?? 'utilisé'} et fermer ses sessions ouvertes.`,
      ...(ip ? [`Bloquer ${ip} sur le pare-feu et les listes d’accès de gestion.`] : []),
      `Comparer la configuration avec la dernière sauvegarde et restaurer les paramètres modifiés${radio ? ' (dont les paramètres radio)' : ''}.`,
      'Changer les mots de passe des comptes d’administration de l’équipement et des équipements voisins.',
      'Escalader à l’équipe sécurité (SOC) avec les journaux ; conserver les traces.',
    ],
    team: 'Sécurité (SOC)',
    service_impact: radio
      ? 'Aucun pour le blocage d’accès ; la restauration de la configuration radio modifie la cellule : à faire dans une fenêtre validée.'
      : 'Aucun : seuls les accès de gestion sont touchés.',
  }),
  force_brute: ({ ip, user }) => ({
    level: 3,
    label: 'Contenir',
    actions: [
      ip ? `Bloquer ${ip} sur le pare-feu et les listes d’accès de gestion.` : 'Identifier la source des tentatives et la bloquer.',
      `Vérifier qu’aucune connexion n’a réussi${user ? ` avec le compte ${user}` : ''} ; activer le verrouillage après plusieurs échecs.`,
      'Limiter l’accès SSH au réseau de gestion et passer à l’authentification par clé.',
    ],
    team: 'Sécurité (SOC)',
    service_impact: 'Aucun : seul l’accès de gestion est filtré.',
  }),
  echecs_auth: ({ user }) => ({
    level: 1,
    label: 'Surveiller',
    actions: [`Surveiller ; vérifier auprès de ${user ? `l’utilisateur ${user}` : 'l’équipe'} s’il s’agit d’erreurs de saisie.`],
    team: 'NOC (supervision)',
    service_impact: 'Aucun.',
  }),
  snmp_auth: () => ({
    level: 2,
    label: 'Vérifier',
    actions: [
      'Vérifier la communauté ou l’utilisateur SNMP configuré sur le collecteur et le NMS.',
      'Si la source n’est pas un outil connu : restreindre l’accès SNMP aux adresses du NMS (liste d’accès) et passer en SNMPv3.',
    ],
    team: 'NOC (supervision)',
    service_impact: 'Aucun.',
  }),
  changement_config: ({ radio, off }) => ({
    level: 2,
    label: 'Vérifier',
    actions: [
      'Retrouver l’auteur et le ticket de changement correspondant.',
      `Comparer avec la sauvegarde de configuration${radio ? ' ; un paramètre radio modifié sans ticket est à restaurer' : ''}.`,
      ...(off ? ['Changement hors heures ouvrées : confirmer qu’une fenêtre de maintenance était prévue.'] : []),
    ],
    team: radio ? 'Optimisation radio' : 'NOC (supervision)',
    service_impact: 'Aucun tant que rien n’est restauré.',
  }),
  redemarrages: () => ({
    level: 2,
    label: 'Vérifier',
    actions: [
      'Vérifier qu’aucune intervention ni mise à jour n’était planifiée.',
      'Lire les journaux avant chaque redémarrage (alimentation, température, chien de garde, commande d’un opérateur).',
    ],
    team: 'NOC (supervision)',
    service_impact: 'Aucun (chaque redémarrage a déjà coupé le service).',
  }),
  intrusion_physique: ({ off }) =>
    off
      ? {
          level: 3,
          label: 'Contenir',
          actions: [
            'Vérifier qu’une intervention était planifiée sur le site.',
            'Sinon : prévenir l’astreinte et envoyer une équipe ou un agent de sécurité ; vérifier les équipements et les câbles à l’arrivée.',
          ],
          team: 'Énergie & site',
          service_impact: 'Aucun.',
        }
      : {
          level: 2,
          label: 'Vérifier',
          actions: ['Vérifier qu’une intervention était planifiée sur le site et que la porte a été refermée.'],
          team: 'Énergie & site',
          service_impact: 'Aucun.',
        },
  brouillage_volontaire: ({ nodes }) => ({
    level: nodes.length > 1 ? 4 : 3,
    label: nodes.length > 1 ? 'Isoler et escalader' : 'Contenir',
    actions: [
      'Mesure spectrale sur site pour confirmer et localiser l’émetteur (goniométrie).',
      'Ne pas augmenter la puissance des cellules touchées : cela ne règle pas un brouillage volontaire et gêne les voisines.',
      'Orienter le trafic vers les cellules et bandes non touchées pendant l’enquête.',
      ...(nodes.length > 1
        ? ['Signaler le brouillage à l’autorité de régulation des fréquences, avec les mesures horodatées.']
        : ['Si la source est confirmée : la signaler à l’autorité de régulation des fréquences.']),
    ],
    team: 'Optimisation radio',
    service_impact: 'Le délestage change la répartition du trafic ; aucune cellule n’est coupée.',
  }),
};

export function runSecurityAnalysis(input: SecurityInput): SecurityReport {
  const decisions = input.decisions ?? new Map<string, TeamDecision>();
  const events = [...input.events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const names = new Map<string, string>();
  for (const n of input.supervision.nodes) names.set(key(n.node_id), n.node_id);
  const nameOf = (id: string) => names.get(key(id)) ?? id;

  const incidents: SecurityIncident[] = [];
  const used = new Set<SecurityEvent>();
  const add = (
    category: SecurityCategory,
    title: string,
    group: SecurityEvent[],
    severity: SecurityIncident['severity'],
    confidence: SecurityIncident['confidence'],
    evidence: string[],
    ctx: {
      ip?: string | null;
      user?: string | null;
      radio?: boolean;
      off?: boolean;
      /** For incidents seen in the measurements rather than in events. */
      nodes?: string[];
      span?: { first: string; last: string; count: number };
    }
  ) => {
    const nodes = ctx.nodes ?? [...new Set(group.map((e) => nameOf(e.node_id)))];
    const first = ctx.span?.first ?? group[0]?.timestamp ?? '';
    const id = `sec:${category}:${nodes.map(key).join('+')}:${first}`;
    incidents.push({
      id,
      category,
      title,
      nodes,
      severity,
      confidence,
      first_seen: first,
      last_seen: ctx.span?.last ?? group[group.length - 1]?.timestamp ?? first,
      event_count: ctx.span?.count ?? group.length,
      evidence,
      response: RESPONSES[category]({ ip: ctx.ip ?? null, user: ctx.user ?? null, nodes, radio: ctx.radio ?? false, off: ctx.off ?? false }),
      decision: decisions.get(id) ?? null,
    });
    for (const e of group) used.add(e);
  };

  const byNode = new Map<string, SecurityEvent[]>();
  for (const e of events) {
    const k = key(e.node_id);
    byNode.set(k, [...(byNode.get(k) ?? []), e]);
  }

  for (const [, list] of byNode) {
    const node = nameOf(list[0].node_id);
    const knownUsers = new Set(list.filter((e) => e.kind === 'auth_success' && e.user).map((e) => e.user!));

    // -- Password guessing, and a successful login right after it
    const failures = list.filter((e) => e.kind === 'auth_failure');
    const bySource = new Map<string, SecurityEvent[]>();
    for (const f of failures) {
      const s = f.source_ip ?? (f.user ? `compte ${f.user}` : 'source inconnue');
      bySource.set(s, [...(bySource.get(s) ?? []), f]);
    }
    for (const [source, fails] of bySource) {
      let burst = 0;
      for (let i = 0, j = 0; i < fails.length; i++) {
        while (t(fails[i].timestamp) - t(fails[j].timestamp) > BRUTE_FORCE_WINDOW_MS) j++;
        burst = Math.max(burst, i - j + 1);
      }
      if (burst < BRUTE_FORCE_COUNT) continue;
      const ip = fails[0].source_ip;
      const users = [...new Set(fails.map((f) => f.user).filter((u): u is string => !!u))];
      const lastFail = t(fails[fails.length - 1].timestamp);
      const success = list.find(
        (e) =>
          e.kind === 'auth_success' &&
          t(e.timestamp) >= t(fails[0].timestamp) &&
          t(e.timestamp) - lastFail <= COMPROMISE_WINDOW_MS &&
          (ip ? e.source_ip === ip : e.user !== null && users.includes(e.user))
      );
      const guessing = `${fails.length} échec(s) de connexion depuis ${source} entre ${hm(fails[0].timestamp)} et ${hm(fails[fails.length - 1].timestamp)} (jusqu’à ${burst} en ${BRUTE_FORCE_WINDOW_MS / 60_000} min)${users.length ? `, comptes visés : ${users.join(', ')}` : ''}.`;
      if (success) {
        const after = list.filter(
          (e) =>
            e.kind === 'config_change' &&
            t(e.timestamp) >= t(success.timestamp) &&
            t(e.timestamp) - t(success.timestamp) <= AFTER_LOGIN_MS &&
            (!e.user || e.user === success.user)
        );
        const radio = after.some((e) => e.radio_parameter);
        add(
          'compromission',
          `Compte ${success.user ?? ''} probablement compromis sur ${node}`.replace('  ', ' '),
          [...fails, success, ...after],
          'critique',
          'élevée',
          [
            guessing,
            `Connexion réussie à ${hm(success.timestamp)} depuis la même source : « ${success.message} ».`,
            ...after.map((e) => `Changement à ${hm(e.timestamp)}${e.radio_parameter ? ' (paramètre radio)' : ''} : « ${e.message} ».`),
          ],
          { ip, user: success.user, radio }
        );
      } else {
        add('force_brute', `Tentatives de connexion répétées sur ${node}`, fails, 'élevée', 'élevée', [guessing], { ip, user: users[0] ?? null });
      }
    }
    const leftFailures = failures.filter((f) => !used.has(f));
    if (leftFailures.length >= FAILURES_TO_REPORT) {
      const users = [...new Set(leftFailures.map((f) => f.user).filter((u): u is string => !!u))];
      add(
        'echecs_auth',
        `Échecs de connexion isolés sur ${node}`,
        leftFailures,
        'faible',
        'moyenne',
        [
          `${leftFailures.length} échec(s) sans rafale de ${BRUTE_FORCE_COUNT} en ${BRUTE_FORCE_WINDOW_MS / 60_000} min${users.length ? ` (comptes : ${users.join(', ')})` : ''}${
            leftFailures[0].source_ip ? `, depuis ${[...new Set(leftFailures.map((f) => f.source_ip).filter(Boolean))].join(', ')}` : ''
          }.`,
        ],
        { user: users[0] ?? null }
      );
    }

    // -- SNMP requests refused
    const snmp = list.filter((e) => e.kind === 'snmp_auth_failure');
    if (snmp.length >= SNMP_FAILURES_TO_REPORT) {
      const sources = [...new Set(snmp.map((e) => e.source_ip).filter((s): s is string => !!s))];
      add(
        'snmp_auth',
        `Requêtes SNMP refusées sur ${node}`,
        snmp,
        snmp.length >= 20 ? 'élevée' : 'moyenne',
        'moyenne',
        [
          `${snmp.length} requête(s) SNMP avec une communauté ou un utilisateur invalide entre ${hm(snmp[0].timestamp)} et ${hm(snmp[snmp.length - 1].timestamp)}${sources.length ? `, depuis ${sources.join(', ')}` : ''}.`,
          'Cause fréquente : un outil de supervision mal configuré ; sinon, une recherche d’équipements (scan).',
        ],
        { ip: sources[0] ?? null }
      );
    }

    // -- Configuration changes outside working hours or by an unknown account
    for (const c of list.filter((e) => e.kind === 'config_change' && !used.has(e))) {
      const off = offHours(c.timestamp);
      const unknown = !c.user || !knownUsers.has(c.user);
      if (!off && !unknown) continue;
      add(
        'changement_config',
        `Changement de configuration${c.radio_parameter ? ' radio' : ''} à vérifier sur ${node}`,
        [c],
        c.radio_parameter ? 'moyenne' : 'faible',
        'moyenne',
        [
          `« ${c.message} » à ${hm(c.timestamp)}.`,
          ...(off ? [`Hors heures ouvrées (${WORK_START_H} h–${WORK_END_H} h UTC).`] : []),
          ...(unknown ? [c.user ? `Aucune connexion de ${c.user} n’est journalisée sur cet équipement.` : 'Auteur non indiqué dans le journal.'] : []),
        ],
        { radio: c.radio_parameter, off, user: c.user }
      );
    }

    // -- Repeated restarts
    const restarts = list.filter((e) => e.kind === 'restart');
    if (restarts.length >= 2 && t(restarts[restarts.length - 1].timestamp) - t(restarts[0].timestamp) <= 24 * 3600_000) {
      add(
        'redemarrages',
        `Redémarrages répétés de ${node}`,
        restarts,
        'moyenne',
        'moyenne',
        [`${restarts.length} redémarrages en moins de 24 h : ${restarts.map((r) => hm(r.timestamp)).join(', ')}.`],
        {}
      );
    }

    // -- Site access (one incident per opening, openings within the hour merged)
    const doors = list.filter((e) => e.kind === 'physical_intrusion');
    for (let i = 0; i < doors.length; ) {
      const group = [doors[i]];
      while (i + group.length < doors.length && t(doors[i + group.length].timestamp) - t(doors[i].timestamp) <= 3600_000) {
        group.push(doors[i + group.length]);
      }
      i += group.length;
      const off = offHours(group[0].timestamp);
      add(
        'intrusion_physique',
        `Accès au site de ${node}${off ? ' hors heures ouvrées' : ''}`,
        group,
        off ? 'élevée' : 'moyenne',
        'moyenne',
        [`« ${group[0].message} » à ${hm(group[0].timestamp)}${off ? ` (hors ${WORK_START_H} h–${WORK_END_H} h UTC)` : ''}.`],
        { off }
      );
    }
  }

  // -- Jamming: sudden SNR collapse with an unchanged received level
  const rowsByNode = new Map<string, EquipmentLogEntry[]>();
  for (const e of input.entries) {
    const k = key(e.node_id);
    rowsByNode.set(k, [...(rowsByNode.get(k) ?? []), e]);
  }
  const onsets: { node: string; at: string; drop: number; rxChange: number; freq: number | null; pos: { lat: number; lon: number } | null }[] = [];
  for (const [k, rows] of rowsByNode) {
    const sup = input.supervision.nodes.find((n) => key(n.node_id) === k);
    if (!sup || sup.system !== 'acces_radio') continue;
    rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const ok = rows.filter((r) => isMeasured(r, 'snr_db') && isMeasured(r, 'rx_power_dbm'));
    let best: { at: string; drop: number; rxChange: number } | null = null;
    for (let i = 3; i + 3 <= ok.length; i++) {
      const before = ok.slice(i - 3, i);
      const after = ok.slice(i, i + 3);
      const drop = median(before.map((r) => r.snr_db)) - median(after.map((r) => r.snr_db));
      const rxChange = median(after.map((r) => r.rx_power_dbm)) - median(before.map((r) => r.rx_power_dbm));
      if (drop >= JAM_DROP_DB && Math.abs(rxChange) <= JAM_RX_STABLE_DB && (!best || drop > best.drop)) {
        best = { at: ok[i].timestamp, drop, rxChange };
      }
    }
    if (best) {
      const last = rows[rows.length - 1];
      onsets.push({
        node: sup.node_id,
        ...best,
        freq: last.frequency_ghz ?? null,
        pos: [...rows].reverse().map(positionOf).find((p) => p !== null) ?? null,
      });
    }
  }
  const radius = input.supervision.neighbour_radius_km;
  const seen = new Set<string>();
  for (const o of onsets) {
    if (seen.has(o.node)) continue;
    const group = onsets.filter(
      (x) =>
        !seen.has(x.node) &&
        Math.abs(t(x.at) - t(o.at)) <= JAM_SAME_ONSET_MS &&
        (x === o || (o.pos !== null && x.pos !== null && haversineKm(o.pos, x.pos) <= radius))
    );
    for (const g of group) seen.add(g.node);
    const bands = [...new Set(group.map((g) => g.freq).filter((f): f is number => f !== null))];
    const wide = group.length > 1 && bands.length > 1;
    const times = group.map((g) => g.at).sort();
    add(
      'brouillage_volontaire',
      group.length > 1 ? `Brouillage probable sur ${group.length} cellules voisines` : `Brouillage soudain sur ${o.node}`,
      [],
      'élevée',
      wide ? 'élevée' : 'moyenne',
      [
        ...group.map(
          (g) =>
            `${g.node} : SNR en chute de ${fmt(g.drop)} dB à ${hm(g.at)} alors que le niveau reçu varie de ${fmt(g.rxChange)} dB.`
        ),
        wide
          ? `Plusieurs bandes touchées en même temps (${bands.map((b) => `${fmt(b)} GHz`).join(', ')}) : signature d’un brouilleur large bande.`
          : 'Une chute brutale à niveau reçu constant ne vient ni de la pluie ni d’un désalignement ; un émetteur légitime mal réglé est aussi possible.',
      ],
      { nodes: group.map((g) => g.node), span: { first: times[0], last: times[times.length - 1], count: group.length } }
    );
  }

  incidents.sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || b.last_seen.localeCompare(a.last_seen)
  );

  const kinds: SecurityEventKind[] = ['auth_failure', 'auth_success', 'snmp_auth_failure', 'config_change', 'restart', 'physical_intrusion'];
  const byKind = Object.fromEntries(kinds.map((k) => [k, events.filter((e) => e.kind === k).length])) as Record<SecurityEventKind, number>;
  const notes = [
    'Réponses graduées : 1 surveiller, 2 vérifier, 3 contenir (bloquer un accès de gestion), 4 isoler et escalader. L’équipe valide ou rejette chaque réponse ; rien n’est appliqué automatiquement et aucune réponse ne coupe une cellule.',
    `Tentatives répétées : au moins ${BRUTE_FORCE_COUNT} échecs depuis la même source en ${BRUTE_FORCE_WINDOW_MS / 60_000} min ; compte compromis si une connexion réussit depuis cette source dans l’heure qui suit.`,
    `Heures ouvrées : ${WORK_START_H} h–${WORK_END_H} h UTC (les journaux sans fuseau sont lus en UTC).`,
    `Brouillage : SNR en chute d’au moins ${JAM_DROP_DB} dB en quelques mesures alors que le niveau reçu reste à ±${JAM_RX_STABLE_DB} dB ; plusieurs cellules voisines touchées en même temps sur des bandes différentes signent un brouilleur large bande. Seules les cellules dont le SNR est mesuré sont analysées.`,
  ];
  const syslogEvents = events.filter((e) => e.origin === 'syslog').length;
  if (!input.logSource && !input.syslogRunning && syslogEvents === 0) {
    notes.push('Aucun journal de sécurité importé ni reçu en direct : seuls les alarmes, les traps SNMP et les mesures radio sont analysés. Importez un journal (syslog ou CSV), ou activez la réception syslog, pour détecter les connexions et les changements de configuration.');
  } else if (input.logSynthetic) {
    notes.push(`Journal de sécurité de démonstration (${input.logSource}) : événements générés, adresses des plages de documentation (RFC 5737).`);
  }

  const count = (s: SecurityIncident['severity']) => incidents.filter((i) => i.severity === s).length;
  return {
    generated_at: new Date().toISOString(),
    source_name: input.sourceName,
    log_source: input.logSource,
    log_synthetic: input.logSynthetic,
    counts: {
      events: events.length,
      incidents: incidents.length,
      critique: count('critique'),
      elevee: count('élevée'),
      moyenne: count('moyenne'),
      faible: count('faible'),
      by_kind: byKind,
      validated: incidents.filter((i) => i.decision?.status === 'validée').length,
      rejected: incidents.filter((i) => i.decision?.status === 'rejetée').length,
    },
    incidents,
    events: [...events].reverse().slice(0, 300),
    syslog: { running: Boolean(input.syslogRunning), events: syslogEvents },
    notes,
  };
}
