import * as XLSX from 'xlsx';
import type {
  Agent3Result,
  AlarmEvent,
  AlarmSeverity,
  AlarmTimelineBin,
  DashboardResponse,
  DetectedEquipment,
  EnergyResponse,
  FailurePredictionResponse,
  HealthLevel,
  Priority,
  QosDecision,
  QosLever,
  QosResponse,
  SecurityReport,
} from '../../shared/types.js';
import { nodeKey, TECH_LABELS } from '../agents/equipmentDetection.js';

/** Everything the dashboard and the report are built from: the server's current state. */
export interface ReportState {
  sourceName: string;
  alarms: AlarmEvent[];
  equipment: DetectedEquipment[];
  agent3: Agent3Result;
  prediction: FailurePredictionResponse;
  /** Set when the alarms are not an NMS export (e.g. derived from measurements). */
  alarmSourceNote?: string | null;
  /** Optimisation, energy and security results, with the team's decisions (report only). */
  qos?: QosResponse;
  energy?: EnergyResponse;
  security?: SecurityReport;
  now?: Date;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_BINS = 60;


const SEVERITY_LABELS: Record<AlarmSeverity, string> = {
  critical: 'Critique',
  major: 'Majeure',
  minor: 'Mineure',
  warning: 'Avertissement',
  info: 'Info',
};

const HEALTH_LABELS: Record<HealthLevel, string> = { normal: 'Normal', risk: 'À risque', critique: 'Critique' };
const PRIORITY_LABELS: Record<Priority, string> = { critical: 'Critique', high: 'Haute', medium: 'Moyenne', low: 'Basse' };

const emptySeverity = (): Record<AlarmSeverity, number> => ({ critical: 0, major: 0, minor: 0, warning: 0, info: 0 });

function equipmentKind(e: DetectedEquipment): string {
  if (e.out_of_scope) return `Hors périmètre radio (${e.out_of_scope})`;
  if (e.tech_type) {
    const label = TECH_LABELS[e.tech_type];
    return label.charAt(0).toUpperCase() + label.slice(1);
  }
  if (e.system === 'acces_radio') return 'Accès radio (génération indéterminée)';
  if (e.system === 'faisceau_hertzien') return 'Faisceau hertzien';
  return 'non identifiée';
}

/** "2022-08-17 14:45 UTC", or empty. */
export function formatUtc(iso: string | null | undefined): string {
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : '';
}

/** Alarms per hour (history of 3 days or less) or per day, over the most recent bins. */
export function alarmTimeline(alarms: AlarmEvent[]): { bin: 'heure' | 'jour'; bins: AlarmTimelineBin[] } {
  const times = alarms.map((a) => Date.parse(a.raised_at)).filter(Number.isFinite);
  if (times.length === 0) return { bin: 'heure', bins: [] };
  const first = times.reduce((m, t) => Math.min(m, t), Infinity);
  const last = times.reduce((m, t) => Math.max(m, t), -Infinity);
  const size = last - first <= 3 * DAY ? HOUR : DAY;
  const lastBin = Math.floor(last / size) * size;
  const firstBin = Math.max(Math.floor(first / size) * size, lastBin - (MAX_BINS - 1) * size);

  const bins: AlarmTimelineBin[] = [];
  for (let t = firstBin; t <= lastBin; t += size) {
    bins.push({ start: new Date(t).toISOString(), critical: 0, major: 0, minor: 0, other: 0 });
  }
  for (const a of alarms) {
    const t = Date.parse(a.raised_at);
    if (!Number.isFinite(t) || t < firstBin) continue;
    const bin = bins[Math.floor((t - firstBin) / size)];
    if (!bin) continue;
    if (a.severity === 'critical' || a.severity === 'major' || a.severity === 'minor') bin[a.severity]++;
    else bin.other++;
  }
  return { bin: size === HOUR ? 'heure' : 'jour', bins };
}

export function buildDashboard(s: ReportState): DashboardResponse {
  const bySeverity = emptySeverity();
  const activeBySeverity = emptySeverity();
  const perNode = new Map<string, { node_id: string; alarms: number; active_alarms: number; major_alarms: number }>();
  for (const a of s.alarms) {
    bySeverity[a.severity]++;
    if (a.active) activeBySeverity[a.severity]++;
    const key = nodeKey(a.node_id);
    const n = perNode.get(key) ?? { node_id: a.node_id.trim(), alarms: 0, active_alarms: 0, major_alarms: 0 };
    n.alarms++;
    if (a.active) n.active_alarms++;
    if (a.severity === 'critical' || a.severity === 'major') n.major_alarms++;
    perNode.set(key, n);
  }

  const kinds = new Map<string, number>();
  for (const e of s.equipment) kinds.set(equipmentKind(e), (kinds.get(equipmentKind(e)) ?? 0) + 1);
  const timeline = alarmTimeline(s.alarms);
  const p = s.prediction;

  return {
    generated_at: (s.now ?? new Date()).toISOString(),
    source_name: s.sourceName,
    equipment: {
      total: s.equipment.length,
      identified: s.equipment.filter((e) => e.vendor || e.tech_type || e.system || e.out_of_scope).length,
      by_kind: [...kinds].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count),
    },
    alarms: {
      source_note: s.alarmSourceNote ?? null,
      total: s.alarms.length,
      active: s.alarms.filter((a) => a.active).length,
      active_service_affecting: s.alarms.filter((a) => a.active && a.service_affecting).length,
      by_severity: bySeverity,
      active_by_severity: activeBySeverity,
      timeline_bin: timeline.bin,
      timeline: timeline.bins,
      top_equipment: [...perNode.values()]
        .sort((a, b) => b.active_alarms - a.active_alarms || b.major_alarms - a.major_alarms || b.alarms - a.alarms)
        .slice(0, 5),
    },
    health: { ...s.agent3.counts, global_status: s.agent3.global_status },
    prediction: {
      status: p.status,
      horizon_h: p.horizon_h,
      predicted_at: p.predicted_at,
      high_risk: p.nodes.filter((n) => n.level === 'élevé' && n.alarm_count > 0).length,
      // Equipment without any alarm is listed but the model has nothing to say about it
      scored: p.nodes.filter((n) => n.probability !== null && n.alarm_count > 0).length,
      f1: p.evaluation?.model.f1 ?? null,
      auc: p.evaluation?.model.auc ?? null,
      baseline_f1: p.evaluation?.baseline.f1 ?? null,
      reliable: p.evaluation?.reliable ?? null,
      top_risk: p.nodes.filter((n) => n.probability !== null && n.alarm_count > 0).slice(0, 5),
    },
  };
}

type Cell = string | number | null;

function sheet(rows: Cell[][], widths: number[]): XLSX.WorkSheet {
  const ws = XLSX.utils.aoa_to_sheet(rows.map((r) => r.map((c) => (c === null ? '' : c))));
  ws['!cols'] = widths.map((wch) => ({ wch }));
  return ws;
}

const pct = (v: number | null | undefined) => (v === null || v === undefined ? '' : Number((v * 100).toFixed(1)));

const LEVER_LABELS: Record<QosLever, string> = {
  modulation: 'Modulation',
  puissance: 'Puissance d’émission',
  beamforming: 'Beamforming',
  ressources: 'Ressources radio',
};

const DECISION_HEADERS = ['Décision de l’équipe', 'Date de la décision', 'Commentaire'];

/** The team's decision; nothing is applied by the platform, so no decision means pending. */
function decisionCells(dec: QosDecision | null): Cell[] {
  return dec ? [dec.status, formatUtc(dec.at), dec.comment] : ['en attente', '', ''];
}

function qosRows(q: QosResponse): Cell[][] {
  const rows: Cell[][] = [
    [
      'Équipement',
      'Technologie',
      'Levier',
      'Objectif',
      'Action proposée',
      'Valeur actuelle',
      'Valeur proposée',
      'Gain attendu',
      'Confiance',
      'Équipe',
      'Précaution',
      'Preuves',
      ...DECISION_HEADERS,
    ],
  ];
  for (const n of q.nodes) {
    for (const r of n.recommendations) {
      rows.push([
        n.node_id,
        n.tech_label ?? '',
        LEVER_LABELS[r.lever],
        r.goal,
        r.action,
        r.current ?? '',
        r.proposed ?? '',
        r.expected_gain,
        r.confidence,
        r.team,
        r.precaution,
        r.evidence.join(' ; '),
        ...decisionCells(r.decision),
      ]);
    }
  }
  if (rows.length === 1) rows.push(['', '', '', '', 'Aucune proposition : les conditions radio mesurées ne demandent aucun réglage.']);
  return rows;
}

function energyRows(e: EnergyResponse): Cell[][] {
  const rows: Cell[][] = [
    [
      'Équipement',
      'Technologie',
      'Charge moyenne (%)',
      'Charge minimale (%)',
      'Temps en faible activité (%)',
      'Proposition',
      'Période de faible activité',
      'Économie pendant la veille (W)',
      'Économie sur l’historique (kWh)',
      'Économie par jour (kWh)',
      'Trafic repris par',
      'Règle de réveil',
      'Précaution',
      'Confiance',
      'Preuves',
      ...DECISION_HEADERS,
    ],
  ];
  // Proposals first, then the equipment left as is, with the reason
  const sorted = [...e.nodes].sort((a, b) => Number(b.action !== null) - Number(a.action !== null));
  for (const n of sorted) {
    const a = n.action;
    rows.push([
      n.node_id,
      n.tech_label ?? '',
      n.load_avg_pct ?? '',
      n.load_min_pct ?? '',
      n.low_share_pct ?? '',
      a ? a.action : `Pas de proposition : ${n.reason ?? 'aucune période de faible activité'}`,
      a?.window ?? '',
      a?.saving_w ?? '',
      a?.saving_kwh_observed ?? '',
      a?.saving_kwh_day ?? '',
      a?.absorbed_by ?? '',
      a?.wake_up ?? '',
      a?.precaution ?? '',
      a?.confidence ?? '',
      a ? a.evidence.join(' ; ') : '',
      ...(a ? decisionCells(a.decision) : ['', '', '']),
    ]);
  }
  if (rows.length === 1) rows.push(['', '', '', '', '', 'Aucune cellule ni liaison mesurée.']);
  return rows;
}

function securityRows(sec: SecurityReport): Cell[][] {
  const rows: Cell[][] = [
    [
      'Gravité',
      'Confiance',
      'Incident',
      'Équipements',
      'Début',
      'Fin',
      'Événements',
      'Réponse proposée',
      'Actions',
      'Équipe',
      'Effet sur le service',
      'Preuves',
      ...DECISION_HEADERS,
    ],
  ];
  for (const i of sec.incidents) {
    rows.push([
      i.severity,
      i.confidence,
      i.title,
      i.nodes.join(', '),
      formatUtc(i.first_seen),
      formatUtc(i.last_seen),
      i.event_count,
      `Niveau ${i.response.level} · ${i.response.label}`,
      i.response.actions.map((a, k) => `${k + 1}. ${a}`).join('\n'),
      i.response.team,
      i.response.service_impact,
      i.evidence.join('\n'),
      ...decisionCells(i.decision),
    ]);
  }
  if (rows.length === 1) rows.push(['', '', 'Aucun incident de sécurité détecté.']);
  rows.push([]);
  for (const n of sec.notes) rows.push(['Remarque', '', n]);
  return rows;
}

/** Supervision and preventive maintenance report as an Excel workbook (5 sheets, 8 with QoS, energy and security). */
export function buildMaintenanceWorkbook(s: ReportState): Buffer {
  const d = buildDashboard(s);
  const p = s.prediction;
  const wb = XLSX.utils.book_new();

  // 1. Summary
  const summary: Cell[][] = [
    ['Rapport de supervision radio et de maintenance préventive'],
    [],
    ['Généré le', formatUtc(d.generated_at)],
    ['Source des mesures (agents 1 à 3)', d.source_name],
    [],
    ['Équipements', d.equipment.total],
    ['dont identifiés (constructeur, système ou technologie radio)', d.equipment.identified],
    ...d.equipment.by_kind.map((k): Cell[] => [`  ${k.kind}`, k.count]),
    [],
    ['Alarmes', d.alarms.total],
    ...(d.alarms.source_note ? [['  Origine des alarmes', d.alarms.source_note] as Cell[]] : []),
    ['Alarmes actives', d.alarms.active],
    ['Alarmes actives à impact service', d.alarms.active_service_affecting],
    ...(Object.keys(SEVERITY_LABELS) as AlarmSeverity[]).map((sev): Cell[] => [
      `  ${SEVERITY_LABELS[sev]} (actives / total)`,
      `${d.alarms.active_by_severity[sev]} / ${d.alarms.by_severity[sev]}`,
    ]),
    [],
    ['État des liaisons mesurées (agent 3)', HEALTH_LABELS[d.health.global_status]],
    ['  Critiques', d.health.critique],
    ['  À risque', d.health.risk],
    ['  Normales', d.health.normal],
    ['  Données insuffisantes', d.health.uncertain],
    [],
    [`Prédiction de pannes (horizon ${p.horizon_h} h)`, p.status === 'trained' ? 'modèle entraîné' : p.message ?? p.status],
    ['  Risque calculé pour', `${formatUtc(p.predicted_at)} (${p.predicted_at_source})`],
    ['  Équipements à risque élevé', p.status === 'trained' ? d.prediction.high_risk : ''],
    ['  F1 en test (modèle / règle naïve)', p.evaluation ? `${p.evaluation.model.f1 ?? '—'} / ${p.evaluation.baseline.f1 ?? '—'}` : 'non évalué'],
    ['  AUC en test', p.evaluation?.model.auc ?? 'non évalué'],
  ];
  const decided = (v: number, r: number) => `${v} validée(s) / ${r} rejetée(s)`;
  if (s.qos) {
    const c = s.qos.counts;
    summary.push(
      [],
      ['Optimisation QoS', `${c.recommendations} proposition(s) sur ${c.with_recommendations} équipement(s)`],
      ['  Décisions de l’équipe', decided(c.validated, c.rejected)]
    );
  }
  if (s.energy) {
    const c = s.energy.counts;
    summary.push(
      [],
      ['Économie d’énergie', `${c.full_sleep + c.partial_sleep} proposition(s) : ${c.full_sleep} veille(s) de cellule, ${c.partial_sleep} veille(s) partielle(s)`],
      ['  Économie estimée pendant la veille (W)', s.energy.total_saving_w],
      ['  Modèle de consommation', s.energy.model.name],
      ['  Décisions de l’équipe', decided(c.validated, c.rejected)]
    );
  }
  if (s.security) {
    const c = s.security.counts;
    summary.push(
      [],
      ['Sécurité', `${c.incidents} incident(s) sur ${c.events} événement(s)`],
      ['  Critiques / élevés / moyens / faibles', `${c.critique} / ${c.elevee} / ${c.moyenne} / ${c.faible}`],
      [
        '  Journal de sécurité',
        (s.security.log_source
          ? s.security.log_synthetic
            ? `${s.security.log_source.replace(/\s*\(généré\)$/, '')} (démonstration, généré)`
            : s.security.log_source
          : 'aucun importé') + (s.security.syslog.events > 0 ? ` ; ${s.security.syslog.events} événement(s) reçus en syslog` : ''),
      ],
      ['  Décisions de l’équipe', decided(c.validated, c.rejected)]
    );
  }
  if (s.qos || s.energy || s.security) {
    summary.push([], ['Les propositions sont des recommandations : la plateforme n’applique rien aux équipements, l’équipe décide.']);
  }
  XLSX.utils.book_append_sheet(wb, sheet(summary, [58, 60]), 'Synthèse');

  // 2. Equipment: detection, measured health and failure risk side by side
  const byKey = new Map<string, { name: string }>();
  const add = (id: string) => {
    const k = nodeKey(id);
    if (k && !byKey.has(k)) byKey.set(k, { name: id.trim() });
  };
  const eqMap = new Map(s.equipment.map((e) => [nodeKey(e.node_id), e]));
  const healthMap = new Map(s.agent3.assessments.map((a) => [nodeKey(a.node_id), a]));
  const riskMap = new Map(p.nodes.map((n) => [nodeKey(n.node_id), n]));
  // Most urgent first: failure risk, then measured health
  [...p.nodes].forEach((n) => add(n.node_id));
  s.agent3.assessments.forEach((a) => add(a.node_id));
  s.equipment.forEach((e) => add(e.node_id));

  const equipmentRows: Cell[][] = [
    [
      'Équipement',
      'Constructeur',
      'Modèle',
      'Technologie / fonction',
      'Confiance détection',
      'État mesures (agent 3)',
      'Score d’écart (0-100)',
      `Risque de panne ${p.horizon_h} h (%)`,
      'Niveau de risque',
      'Facteur principal',
      'Alarmes actives',
      'Alarmes totales',
      'Dernière alarme majeure',
    ],
  ];
  for (const [k, { name }] of byKey) {
    const e = eqMap.get(k);
    const h = healthMap.get(k);
    const r = riskMap.get(k);
    const factor = r?.factors[0];
    equipmentRows.push([
      name,
      e?.vendor ?? '',
      e?.model ?? '',
      e ? equipmentKind(e) : '',
      e?.confidence ?? '',
      h ? HEALTH_LABELS[h.status] : 'pas de mesures',
      h ? h.severity_score : '',
      r && r.alarm_count > 0 && r.probability !== null ? pct(r.probability) : '',
      r && r.alarm_count === 0 ? 'aucune alarme reçue' : r?.level ?? '',
      factor ? `${factor.label} : ${factor.feature === 'hours_since_major' ? `${factor.value.toFixed(1)} h` : factor.value}` : '',
      e?.active_alarm_count ?? r?.active_alarms ?? 0,
      e?.alarm_count ?? r?.alarm_count ?? 0,
      formatUtc(r?.last_major_at),
    ]);
  }
  XLSX.utils.book_append_sheet(wb, sheet(equipmentRows, [40, 14, 16, 24, 12, 18, 12, 14, 16, 48, 10, 10, 22]), 'Équipements');

  // 3. Preventive actions
  const actions: Cell[][] = [['Origine', 'Équipement', 'Priorité', 'Action', 'Commande indicative', 'Échéance']];
  for (const n of p.nodes) {
    if (n.level !== 'élevé' || n.alarm_count === 0 || n.probability === null) continue;
    const f = n.factors[0];
    actions.push([
      'Prédiction de pannes (alarmes)',
      n.node_id,
      n.probability >= 0.5 ? 'Haute' : 'Moyenne',
      `Inspection préventive : risque de panne de ${pct(n.probability)} % dans les ${p.horizon_h} h${f ? ` (${f.label.toLowerCase()} : ${f.feature === 'hours_since_major' ? `${f.value.toFixed(1)} h` : f.value})` : ''}. Consulter les alarmes actives de l’équipement.`,
      '',
      `sous ${p.horizon_h} h`,
    ]);
  }
  const priorityRank: Record<Priority, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  for (const a of [...s.agent3.top_actions].sort((x, y) => priorityRank[x.priority] - priorityRank[y.priority])) {
    actions.push([
      'Écart aux mesures (agent 3)',
      a.node_id,
      PRIORITY_LABELS[a.priority],
      a.action,
      a.command,
      a.eta_before_failure_min !== null ? `seuil dans ${a.eta_before_failure_min} min` : '',
    ]);
  }
  if (actions.length === 1) actions.push(['', '', '', 'Aucune action préventive : ni risque de panne élevé, ni écart aux mesures.', '', '']);
  XLSX.utils.book_append_sheet(wb, sheet(actions, [28, 40, 10, 90, 50, 18]), 'Actions préventives');

  // 4. Alarms, most recent first
  const alarmRows: Cell[][] = [['Apparition', 'Levée', 'Équipement', 'Sévérité', 'Impact service', 'Code', 'Description', 'État', 'Source']];
  for (const a of [...s.alarms].sort((x, y) => y.raised_at.localeCompare(x.raised_at))) {
    alarmRows.push([
      formatUtc(a.raised_at),
      formatUtc(a.cleared_at),
      a.node_id,
      SEVERITY_LABELS[a.severity],
      a.service_affecting ? 'oui' : 'non',
      a.code,
      a.description,
      a.active ? 'active' : 'levée',
      a.source,
    ]);
  }
  XLSX.utils.book_append_sheet(wb, sheet(alarmRows, [20, 20, 40, 13, 8, 28, 80, 8, 24]), 'Alarmes');

  // 5. Failure prediction: method, evaluation, learned weights
  const pred: Cell[][] = [
    ['Méthode', p.method],
    ['Définition de la panne', p.failure_definition],
    ['Horizon (h)', p.horizon_h],
    ['Statut', p.status === 'trained' ? 'modèle entraîné' : p.message ?? p.status],
    ['Historique', `${p.data.alarms} alarmes, ${p.data.nodes} équipements, ${formatUtc(p.data.first_at)} → ${formatUtc(p.data.last_at)}`],
    ['Pannes observées', p.data.failures],
    ['Seuil « élevé » (probabilité)', p.threshold ?? ''],
    [],
  ];
  if (p.evaluation) {
    const ev = p.evaluation;
    pred.push(
      ['Évaluation sur une période jamais vue'],
      ['Entraînement', `${formatUtc(ev.train.from)} → ${formatUtc(ev.train.to)} : ${ev.train.samples} fenêtres, ${ev.train.failures} pannes`],
      ['Test', `${formatUtc(ev.test.from)} → ${formatUtc(ev.test.to)} : ${ev.test.samples} fenêtres, ${ev.test.failures} pannes`],
      ['Fiabilité', ev.reliable ? 'suffisante' : 'indicative (peu de pannes en test)'],
      [],
      ['Méthode', 'Précision (%)', 'Rappel (%)', 'F1', 'AUC'],
      ['Modèle appris', pct(ev.model.precision), pct(ev.model.recall), ev.model.f1, ev.model.auc],
      ['Règle naïve', pct(ev.baseline.precision), pct(ev.baseline.recall), ev.baseline.f1, ''],
      ['', ev.baseline_label],
      []
    );
  }
  if (p.coefficients.length > 0) {
    pred.push(['Variable', 'Poids (positif = augmente le risque)']);
    for (const c of p.coefficients) pred.push([c.label, c.weight]);
    pred.push([]);
  }
  for (const n of p.notes) pred.push(['Remarque', n]);
  XLSX.utils.book_append_sheet(wb, sheet(pred, [52, 40, 14, 10, 10]), 'Prédiction de pannes');

  // 6-8. Optimisation, energy and security, with the team's decisions
  if (s.qos) {
    XLSX.utils.book_append_sheet(wb, sheet(qosRows(s.qos), [22, 18, 18, 24, 60, 16, 16, 40, 10, 22, 50, 70, 14, 20, 40]), 'Optimisation QoS');
  }
  if (s.energy) {
    XLSX.utils.book_append_sheet(
      wb,
      sheet(energyRows(s.energy), [22, 18, 10, 10, 12, 60, 30, 12, 12, 12, 18, 40, 50, 10, 70, 14, 20, 40]),
      'Énergie'
    );
  }
  if (s.security) {
    XLSX.utils.book_append_sheet(wb, sheet(securityRows(s.security), [10, 10, 50, 24, 20, 20, 10, 26, 80, 20, 50, 80, 14, 20, 40]), 'Sécurité');
  }

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
