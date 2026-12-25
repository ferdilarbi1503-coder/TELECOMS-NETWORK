import { formatHorizon } from '../../shared/horizon.js';
import type {
  Agent1Result,
  Agent3Result,
  AlarmEvent,
  CorrectiveAction,
  DegradationTrend,
  DetectedEquipment,
  EquipmentLogEntry,
  FailurePredictionResponse,
  InterferenceCluster,
  PriorityFactor,
  ProbableCause,
  RadioSystem,
  SupervisedNode,
  SupervisionCongestion,
  SupervisionDegradation,
  SupervisionInterference,
  SupervisionResponse,
  SupervisionTeam,
  TechPresetId,
} from '../../shared/types.js';
import { TECH_LABELS, systemOf } from './equipmentDetection.js';
import { TECH_PRESETS, rxFloorDbm } from './theoreticalSimAgent.js';

/**
 * Radio supervisor: for each equipment, detects a degradation before the failure,
 * congestion, interference (alone or between neighbouring sites), gives the probable
 * causes with their evidence, proposes corrective actions to the telecom team and
 * ranks the interventions.
 *
 * Everything is a rule on measured values or received alarms, with the evidence
 * shown; nothing is sent to the equipment. Unmeasured quantities are reported as
 * such, never imputed.
 */

export interface SupervisorInput {
  sourceName: string;
  entries: EquipmentLogEntry[];
  agent1: Agent1Result;
  agent3: Agent3Result;
  alarms: AlarmEvent[];
  prediction: FailurePredictionResponse | null;
  equipment: DetectedEquipment[];
  /** Two sites closer than this are neighbours (default 10 km). */
  neighbourRadiusKm?: number;
}

/** Recent window used for trends: the last 2 hours, at least 6 samples. */
const TREND_WINDOW_MS = 2 * 3600_000;
const MIN_TREND_SAMPLES = 6;
/** A drop is significant from 3 dB (half the power); RSL "stable" within 1.5 dB. */
const DROP_DB = 3;
const STABLE_RX_DB = 1.5;
/** Degradation worth an intervention when the critical level is reached within 24 h. */
const DEGRADATION_HORIZON_H = 24;
/** A link already cut when the alarm history starts, still cut at least a day later, is not a recent failure. */
const SILENT_START_MS = 10 * 60_000;
const SILENT_MIN_SPAN_MS = 24 * 3600_000;
/** Same band when the carrier frequencies differ by less than 5 %. */
const SAME_BAND_TOLERANCE = 0.05;

const key = (id: string) => id.trim().toUpperCase();

/** Decimal comma for the sentences shown to the team. */
const frNum = (v: number, digits = 1) => v.toFixed(digits).replace('.', ',').replace('-', '−');

/** « 19/08/2022 07:13 UTC ». */
const frDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)} ${iso.slice(11, 16)} UTC`;

function isMeasured(e: EquipmentLogEntry, field: string): boolean {
  return !(e.missing_fields ?? []).includes(field);
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Least-squares slope (per hour) and residual standard deviation. */
function linearFit(points: { t: number; v: number }[]): { slopePerH: number; residualStd: number; spanH: number } {
  const n = points.length;
  const t0 = points[0].t;
  const xs = points.map((p) => (p.t - t0) / 3600_000);
  const ys = points.map((p) => p.v);
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
  }
  const slope = sxx > 0 ? sxy / sxx : 0;
  let ss = 0;
  for (let i = 0; i < n; i++) ss += (ys[i] - (my + slope * (xs[i] - mx))) ** 2;
  return { slopePerH: slope, residualStd: Math.sqrt(ss / Math.max(1, n - 2)), spanH: xs[n - 1] - xs[0] };
}

/** Great-circle distance in km. */
export function haversineKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r;
  const dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Position of an equipment: the site, or the middle of a link when both ends are known. */
export function positionOf(e: EquipmentLogEntry): { lat: number; lon: number } | null {
  if (e.site_lat === undefined || e.site_lon === undefined) return null;
  if (e.peer_lat !== undefined && e.peer_lon !== undefined) {
    return { lat: (e.site_lat + e.peer_lat) / 2, lon: (e.site_lon + e.peer_lon) / 2 };
  }
  return { lat: e.site_lat, lon: e.site_lon };
}

/** Change between the start of the history (first third) and its end (last quarter). */
function shift(rows: EquipmentLogEntry[], field: 'rx_power_dbm' | 'snr_db' | 'tx_power_dbm'): number | null {
  const vals = rows.filter((r) => isMeasured(r, field)).map((r) => r[field]);
  if (vals.length < MIN_TREND_SAMPLES) return null;
  const head = vals.slice(0, Math.max(2, Math.floor(vals.length / 3)));
  const tail = vals.slice(-Math.max(2, Math.floor(vals.length / 4)));
  return median(tail) - median(head);
}

// ---------------------------------------------------------------------------
// Alarm text → cause family
// ---------------------------------------------------------------------------

type CauseId =
  | 'coupure'
  | 'propagation'
  | 'pluie'
  | 'desalignement'
  | 'emetteur'
  | 'brouillage'
  | 'brouillage_inter_sites'
  | 'congestion'
  | 'thermique'
  | 'energie'
  | 'antenne'
  | 'materiel';

const ALARM_CAUSES: { id: CauseId; pattern: RegExp }[] = [
  { id: 'brouillage', pattern: /interf|brouill|jamm|co-?channel|co-?canal|\bc\/i\b/i },
  { id: 'coupure', pattern: /\blos\b|\blof\b|link\s*down|lien\s*coup|loss\s*of\s*signal|perte\s*(de\s*|du\s*)?signal|signal[\s_]*loss|cell\s*(out|down|unavail)|cellule\s*indispo|rsl\s*≤/i },
  { id: 'congestion', pattern: /congest|overload|surcharge|\bprb\b|high\s*load|forte\s*charge|utili[sz]ation\s*(high|élevée)/i },
  { id: 'thermique', pattern: /temp|thermal|therm|surchauffe|\bfan\b|ventil|clim/i },
  { id: 'energie', pattern: /power\s*(supply|fail)|mains|secteur|alim|battery|batterie|rectifier|redresseur|\bac\s*fail|\bdc\s*(fail|low)/i },
  { id: 'antenne', pattern: /vswr|\bros\b|antenna|antenne|feeder|\bret\b/i },
  { id: 'emetteur', pattern: /\btx\b|\bpa\b|amplif|transmitter|émetteur|tx\s*power|puissance\s*émise/i },
  { id: 'propagation', pattern: /rsl|rx\s*level|low\s*rx|fade|fading|évanouiss|evanouiss|attenu|dégradé|degrad|rain|pluie/i },
  { id: 'materiel', pattern: /hardware|board|carte|card\s*fail|equipment\s*fail|défaut\s*matériel|module/i },
];

function alarmCause(a: AlarmEvent): CauseId | null {
  const text = `${a.code} ${a.description}`;
  for (const rule of ALARM_CAUSES) if (rule.pattern.test(text)) return rule.id;
  return null;
}

const CAUSE_LABELS: Record<CauseId, string> = {
  coupure: 'Coupure de liaison / perte de signal',
  propagation: 'Affaiblissement de propagation (niveau reçu en baisse)',
  pluie: 'Atténuation par la pluie (évanouissement commun aux liaisons voisines)',
  desalignement: 'Désalignement d’antenne ou obstacle sur le trajet',
  emetteur: 'Défaillance de l’émetteur (amplificateur de l’ODU / RRU)',
  brouillage: 'Brouillage (interférence sur le canal)',
  brouillage_inter_sites: 'Brouillage entre sites voisins (même bande)',
  congestion: 'Congestion (trafic proche de la capacité)',
  thermique: 'Problème thermique (température, ventilation, climatisation)',
  energie: 'Alimentation du site (secteur, redresseurs, batteries)',
  antenne: 'Antenne ou feeder (ROS/VSWR, connectique)',
  materiel: 'Défaut matériel (carte, module)',
};

// ---------------------------------------------------------------------------
// Corrective actions, by cause and radio system
// ---------------------------------------------------------------------------

function actionsFor(
  cause: CauseId,
  system: RadioSystem | null,
  context: { neighbours: string[] }
): Omit<CorrectiveAction, 'id' | 'cause_id'>[] {
  const access = system === 'acces_radio';
  const radioTeam: SupervisionTeam = access ? 'Radio (RAN)' : 'Transmission (FH)';
  switch (cause) {
    case 'coupure':
      return [
        {
          action: access
            ? 'Intervention sur site : contrôler la RRU/AAU, la BBU, la fibre CPRI et l’alimentation ; vérifier que les cellules voisines absorbent le trafic.'
            : 'Intervention sur site : contrôler l’ODU, l’IDU, le câble IF et l’alimentation ; basculer le trafic sur le chemin de secours s’il existe.',
          team: radioTeam,
          urgency: 'immédiate',
        },
      ];
    case 'pluie':
      return [
        {
          action:
            'Vérifier que la modulation adaptative (ACM) et le contrôle de puissance (ATPC) sont actifs ; pas d’intervention sur site tant que le niveau remonte après l’averse.',
          team: 'NOC (supervision)',
          urgency: 'surveillance',
        },
        {
          action:
            'Si les coupures par pluie se répètent : revoir la marge du bond (diversité, antenne plus grande, bande plus basse ou bond raccourci).',
          team: 'Planification fréquences',
          urgency: 'planifiée',
        },
      ];
    case 'propagation':
    case 'desalignement':
      return [
        {
          action: access
            ? 'Contrôler le tilt et l’azimut de l’antenne, l’état du radôme et des connecteurs ; comparer au niveau reçu de référence.'
            : 'Contrôler l’alignement des antennes des deux extrémités (niveau reçu par rapport au niveau nominal), les fixations et le radôme ; vérifier qu’aucun obstacle n’est apparu sur le trajet.',
          team: radioTeam,
          urgency: 'sous 24 h',
        },
      ];
    case 'emetteur':
      return [
        {
          action: access
            ? 'Contrôler l’amplificateur de la RRU (puissance de sortie, alarmes matérielles) et préparer son remplacement.'
            : 'Contrôler l’amplificateur de l’ODU (puissance émise, alarmes matérielles) et préparer son remplacement.',
          team: radioTeam,
          urgency: 'sous 24 h',
        },
      ];
    case 'brouillage':
      return [
        {
          action: access
            ? 'Analyse spectrale sur la cellule ; vérifier le plan de fréquences, les PCI et la liste de voisinage, et le tilt des cellules voisines.'
            : 'Analyse spectrale sur le bond ; vérifier le canal, la polarisation et les liaisons co-canal du secteur.',
          team: 'Optimisation radio',
          urgency: 'sous 24 h',
        },
      ];
    case 'brouillage_inter_sites':
      return [
        {
          action: `Coordonner les fréquences avec les sites voisins concernés (${context.neighbours.join(', ')}) : changer de canal ou de polarisation, réduire la puissance ou le tilt de la cellule brouilleuse.`,
          team: 'Planification fréquences',
          urgency: 'sous 24 h',
        },
      ];
    case 'congestion':
      return [
        {
          action: access
            ? 'Rééquilibrer le trafic vers les cellules et porteuses voisines (load balancing), puis planifier une porteuse ou de la bande supplémentaire.'
            : 'Augmenter la capacité du bond (bande ou modulation plus élevée si la marge le permet) ou délester une partie du trafic.',
          team: access ? 'Optimisation radio' : 'Transmission (FH)',
          urgency: 'planifiée',
        },
      ];
    case 'thermique':
      return [
        {
          action: 'Vérifier la climatisation ou la ventilation du site, les filtres et l’ensoleillement de l’équipement extérieur.',
          team: 'Énergie & site',
          urgency: 'sous 24 h',
        },
      ];
    case 'energie':
      return [
        {
          action: 'Vérifier l’arrivée secteur, les redresseurs et l’autonomie des batteries du site.',
          team: 'Énergie & site',
          urgency: 'immédiate',
        },
      ];
    case 'antenne':
      return [
        {
          action: 'Mesurer le ROS (VSWR) du feeder et des jarretières, contrôler l’étanchéité des connecteurs.',
          team: radioTeam,
          urgency: 'sous 24 h',
        },
      ];
    case 'materiel':
      return [
        {
          action: 'Identifier la carte ou le module en défaut et le remplacer.',
          team: radioTeam,
          urgency: 'sous 24 h',
        },
      ];
  }
}

const CONFIDENCE_ORDER = { élevée: 0, moyenne: 1, faible: 2 } as const;

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function runSupervisor(input: SupervisorInput): SupervisionResponse {
  const radiusKm = input.neighbourRadiusKm ?? 10;
  const thresholds = input.agent3.thresholds_used;

  const rowsByNode = new Map<string, EquipmentLogEntry[]>();
  for (const e of input.entries) {
    const k = key(e.node_id);
    const list = rowsByNode.get(k) ?? [];
    list.push(e);
    rowsByNode.set(k, list);
  }
  for (const rows of rowsByNode.values()) rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const alarmsByNode = new Map<string, AlarmEvent[]>();
  for (const a of input.alarms) {
    const k = key(a.node_id);
    const list = alarmsByNode.get(k) ?? [];
    list.push(a);
    alarmsByNode.set(k, list);
  }

  let alarmsStart = Infinity;
  let alarmsEnd = -Infinity;
  for (const a of input.alarms) {
    const t = Date.parse(a.raised_at);
    if (t < alarmsStart) alarmsStart = t;
    if (t > alarmsEnd) alarmsEnd = t;
  }
  /** No measurement, and nothing but a loss of signal raised at the start of the history and never cleared. */
  const silentSinceStart = (alarms: AlarmEvent[], measured: boolean): boolean =>
    !measured &&
    alarms.length > 0 &&
    alarmsEnd - alarmsStart >= SILENT_MIN_SPAN_MS &&
    alarms.every((a) => a.active && Date.parse(a.raised_at) - alarmsStart <= SILENT_START_MS) &&
    alarms.some((a) => a.service_affecting && alarmCause(a) === 'coupure');

  const equipmentByNode = new Map(input.equipment.map((e) => [key(e.node_id), e]));
  const forecastByNode = new Map(input.agent1.nodes.map((n) => [key(n.node_id), n]));
  const assessmentByNode = new Map(input.agent3.assessments.map((a) => [key(a.node_id), a]));
  const predictionByNode = new Map((input.prediction?.nodes ?? []).map((n) => [key(n.node_id), n]));
  const modelTrained = input.prediction?.status === 'trained';

  // Display name: first spelling seen
  const names = new Map<string, string>();
  for (const e of input.entries) if (!names.has(key(e.node_id))) names.set(key(e.node_id), e.node_id);
  for (const a of input.alarms) if (!names.has(key(a.node_id))) names.set(key(a.node_id), a.node_id);
  // Equipment flagged out of the radio scope is not supervised
  for (const [k, eq] of equipmentByNode) if (eq.out_of_scope) names.delete(k);

  const techOf = (k: string): TechPresetId | null => {
    const rows = rowsByNode.get(k);
    return rows?.[rows.length - 1]?.tech_type ?? equipmentByNode.get(k)?.tech_type ?? null;
  };
  const systemOfNode = (k: string): RadioSystem | null => {
    const tech = techOf(k);
    return tech ? systemOf(tech) : (equipmentByNode.get(k)?.system ?? null);
  };

  // ---- Measurement signatures per node --------------------------------------
  interface Signature {
    /** Largest drop seen, against the start of the history or the expected (theoretical) level. */
    rxShift: number | null;
    snrShift: number | null;
    txShift: number | null;
    /** Received level unchanged on every available reference. */
    rxStable: boolean;
    /** Which reference shows the drop, for the evidence text. */
    basis: { rx: string; snr: string; tx: string };
    freq: number | null;
    position: { lat: number; lon: number } | null;
  }
  const signatures = new Map<string, Signature>();
  for (const [k, rows] of rowsByNode) {
    const last = rows[rows.length - 1];
    const assessment = assessmentByNode.get(k);
    // The expected level is trusted only when the link parameters are known (no default value)
    const theo = (metric: string): number | null => {
      const d = assessment?.deltas.find((x) => x.metric === metric);
      return d && d.reference_basis === 'theorique' ? d.delta : null;
    };
    const combine = (field: 'rx_power_dbm' | 'snr_db' | 'tx_power_dbm') => {
      const own = shift(rows, field);
      const vsTheo = theo(field);
      if (own === null && vsTheo === null) return { value: null, basis: '', own, vsTheo };
      if (vsTheo !== null && (own === null || vsTheo < own)) {
        return { value: vsTheo, basis: ' par rapport au bilan théorique', own, vsTheo };
      }
      return { value: own, basis: ' depuis le début de l’historique', own, vsTheo };
    };
    const rx = combine('rx_power_dbm');
    const snr = combine('snr_db');
    const tx = combine('tx_power_dbm');
    signatures.set(k, {
      rxShift: rx.value,
      snrShift: snr.value,
      txShift: tx.value,
      rxStable: [rx.own, rx.vsTheo].every((v) => v === null || Math.abs(v) <= STABLE_RX_DB),
      basis: { rx: rx.basis, snr: snr.basis, tx: tx.basis },
      freq: last.frequency_ghz ?? (last.tech_type ? TECH_PRESETS[last.tech_type].frequency_ghz : null),
      position: [...rows].reverse().map(positionOf).find((p) => p !== null) ?? null,
    });
  }

  const interferenceSignature = (s: Signature | undefined) =>
    s !== undefined && s.snrShift !== null && s.snrShift <= -DROP_DB && s.rxStable;

  // ---- Neighbours (only from real coordinates) -----------------------------
  const positioned = [...signatures.entries()].filter(([, s]) => s.position !== null);
  const neighbourBasis: SupervisionResponse['neighbour_basis'] = positioned.length >= 2 ? 'coordonnées' : 'aucune';
  const neighbours = new Map<string, { k: string; km: number }[]>();
  for (const [ka, sa] of positioned) {
    for (const [kb, sb] of positioned) {
      if (ka === kb) continue;
      const km = haversineKm(sa.position!, sb.position!);
      if (km <= radiusKm) {
        const list = neighbours.get(ka) ?? [];
        list.push({ k: kb, km });
        neighbours.set(ka, list);
      }
    }
  }
  const sameBand = (a: Signature, b: Signature) =>
    a.freq !== null && b.freq !== null && Math.abs(a.freq - b.freq) / Math.max(a.freq, b.freq) <= SAME_BAND_TOLERANCE;

  // Interference between neighbouring sites: same band, same signature
  const clusters: InterferenceCluster[] = [];
  const interSite = new Map<string, string[]>();
  {
    const seen = new Set<string>();
    for (const [k, s] of signatures) {
      if (seen.has(k) || !interferenceSignature(s)) continue;
      const group = [k];
      seen.add(k);
      for (let i = 0; i < group.length; i++) {
        const sg = signatures.get(group[i])!;
        for (const n of neighbours.get(group[i]) ?? []) {
          const sn = signatures.get(n.k);
          if (!seen.has(n.k) && sn && interferenceSignature(sn) && sameBand(sg, sn)) {
            seen.add(n.k);
            group.push(n.k);
          }
        }
      }
      if (group.length >= 2) {
        let maxKm = 0;
        for (const a of group) {
          for (const b of group) {
            if (a < b) maxKm = Math.max(maxKm, haversineKm(signatures.get(a)!.position!, signatures.get(b)!.position!));
          }
        }
        const band = signatures.get(k)!.freq ?? 0;
        const labels = group.map((g) => names.get(g) ?? g);
        clusters.push({
          nodes: labels,
          band_ghz: band,
          max_distance_km: Number(maxKm.toFixed(2)),
          summary: `${group.length} sites voisins (≤ ${maxKm.toFixed(1)} km) sur la bande ${band} GHz perdent du SNR en même temps sans baisse du niveau reçu : brouillage mutuel probable.`,
        });
        for (const g of group) interSite.set(g, labels.filter((l) => key(l) !== g));
      }
    }
  }

  // Neighbours of the same radio system (links compared with links, cells with cells)
  const peersOf = (k: string) => (neighbours.get(k) ?? []).filter((n) => systemOfNode(n.k) === systemOfNode(k));
  // Common attenuation of neighbouring links: rain, not interference
  const commonFade = (k: string): string[] => {
    const s = signatures.get(k);
    if (!s || s.rxShift === null || s.rxShift > -DROP_DB) return [];
    return peersOf(k)
      .filter((n) => {
        const sn = signatures.get(n.k);
        return sn?.rxShift !== null && sn?.rxShift !== undefined && sn.rxShift <= -DROP_DB;
      })
      .map((n) => names.get(n.k) ?? n.k);
  };

  // ---- Per node -------------------------------------------------------------
  const nodes: SupervisedNode[] = [];
  let snrMissing = 0;

  for (const [k, name] of names) {
    const rows = rowsByNode.get(k) ?? [];
    const alarms = alarmsByNode.get(k) ?? [];
    const activeAlarms = alarms.filter((a) => a.active);
    const tech = techOf(k);
    const system = systemOfNode(k);
    const sig = signatures.get(k);
    const pred = predictionByNode.get(k);
    const assessment = assessmentByNode.get(k);
    const forecast = forecastByNode.get(k);
    const last = rows[rows.length - 1];
    const dataBasis: SupervisedNode['data_basis'] = [];
    if (rows.length > 0) dataBasis.push('mesures');
    if (alarms.length > 0) dataBasis.push('alarmes');

    // -- Degradation before failure
    const trends: DegradationTrend[] = [];
    let failedBy: string | null = null;
    if (rows.length > 0) {
      const lastMs = Date.parse(last.timestamp);
      const recent = rows.filter((r) => Date.parse(r.timestamp) >= lastMs - TREND_WINDOW_MS);
      const window = recent.length >= MIN_TREND_SAMPLES ? recent : rows.slice(-MIN_TREND_SAMPLES);
      const metrics: { field: 'rx_power_dbm' | 'snr_db'; label: string; critical: number; unit: string }[] = [];
      if (tech) metrics.push({ field: 'rx_power_dbm', label: 'Niveau reçu', critical: rxFloorDbm(tech, last.modulation), unit: 'dBm' });
      metrics.push({ field: 'snr_db', label: 'SNR', critical: thresholds.snr_abs_critique_db, unit: 'dB' });
      for (const m of metrics) {
        const pts = window.filter((r) => isMeasured(r, m.field)).map((r) => ({ t: Date.parse(r.timestamp), v: r[m.field] }));
        if (pts.length < MIN_TREND_SAMPLES) continue;
        const current = pts[pts.length - 1].v;
        const fit = linearFit(pts);
        // A trend counts only when it exceeds the measurement noise over the window
        // and the level is still going down: once back up from its lowest value, no time left is announced
        const lowest = Math.min(...pts.map((p) => p.v));
        const recovering = current - lowest >= DROP_DB;
        const significant = !recovering && fit.slopePerH < 0 && Math.abs(fit.slopePerH) * fit.spanH > 2 * fit.residualStd;
        const below = current < m.critical;
        if (below && !failedBy) failedBy = `${m.label} ${current} ${m.unit} sous le seuil critique (${m.critical} ${m.unit}), mesuré le ${frDate(last.timestamp)}`;
        const eta = !below && significant ? (current - m.critical) / -fit.slopePerH : null;
        trends.push({
          metric: m.field,
          label: m.label,
          current,
          slope_per_h: Number(fit.slopePerH.toFixed(2)),
          critical_level: m.critical,
          eta_h: eta !== null ? Number(eta.toFixed(1)) : null,
          recovering_from: recovering ? lowest : null,
          unit: m.unit,
        });
      }
    }
    const serviceDown = activeAlarms.filter((a) => a.service_affecting);
    if (!failedBy && serviceDown.length > 0) {
      failedBy = `${serviceDown.length} alarme(s) active(s) à impact service (${serviceDown[0].description || serviceDown[0].code}), depuis le ${frDate(serviceDown[0].raised_at)}`;
    }
    const etas = trends.map((t) => t.eta_h).filter((e): e is number => e !== null);
    if (assessment?.time_to_critical_min != null) etas.push(assessment.time_to_critical_min / 60);
    const eta = etas.length > 0 ? Math.min(...etas) : null;
    const silent = silentSinceStart(alarms, rows.length > 0);
    let degradation: SupervisionDegradation;
    if (silent) {
      degradation = {
        state: 'sans_signal',
        summary: `Sans signal depuis le début des données (${frDate(alarms[0].raised_at)}) : liaison probablement hors service ou jamais mise en service, pas une panne récente.`,
        eta_h: null,
        trends,
      };
    } else if (failedBy) {
      degradation = { state: 'en_panne', summary: `Seuil franchi : ${failedBy}.`, eta_h: 0, trends };
    } else if (eta !== null && eta <= DEGRADATION_HORIZON_H) {
      const t = trends.find((x) => x.eta_h !== null && x.eta_h === Number(eta.toFixed(1)));
      degradation = {
        state: 'degradation',
        summary: t
          ? `${t.label} en baisse de ${frNum(Math.abs(t.slope_per_h))} dB/h : seuil critique (${frNum(t.critical_level, 0)} ${t.unit}) atteint dans ≈ ${frNum(eta)} h si la tendance continue.`
          : `Dérive vers un seuil critique dans ≈ ${eta.toFixed(1)} h (tendance du SNR ou de la charge).`,
        eta_h: Number(eta.toFixed(1)),
        trends,
      };
    } else if (assessment && assessment.status !== 'normal' && assessment.uncertainty_status !== 'insuffisant' && assessment.anomalies.some((a) => a.metric === 'rx_power_dbm')) {
      const drop = assessment.anomalies.find((a) => a.metric === 'rx_power_dbm')!;
      const back = trends.find((t) => t.metric === 'rx_power_dbm')?.recovering_from ?? null;
      const recovery = back !== null ? ` Il remonte : le plus bas des 2 dernières heures était ${frNum(back)} dBm.` : '';
      degradation = { state: 'degradation', summary: `${drop.summary}.${recovery}`, eta_h: null, trends };
    } else if (modelTrained && pred && pred.alarm_count > 0 && pred.level === 'élevé') {
      degradation = {
        state: 'degradation',
        summary: `Alarmes mineures en hausse : risque de panne élevé (${Math.round((pred.probability ?? 0) * 100)} %) dans les ${input.prediction!.horizon_h} h selon le modèle appris sur l’historique.`,
        eta_h: input.prediction!.horizon_h,
        trends,
      };
    } else if (trends.length > 0 || alarms.length > 0) {
      degradation = { state: 'stable', summary: 'Pas de dérive vers un seuil critique.', eta_h: null, trends };
    } else {
      degradation = { state: 'non_evalue', summary: 'Ni mesure radio ni alarme.', eta_h: null, trends };
    }

    // -- Congestion
    let congestion: SupervisionCongestion;
    const congestionAlarms = alarms.filter((a) => alarmCause(a) === 'congestion');
    const thrRows = rows.filter((r) => isMeasured(r, 'throughput_mbps'));
    if (thrRows.length > 0) {
      const lr = thrRows[thrRows.length - 1];
      const load = lr.throughput_mbps / Math.max(lr.capacity_mbps, 1e-6);
      const predThr = forecast?.predicted_throughput_mbps;
      const fLoad =
        predThr && predThr.length > 0 ? predThr[predThr.length - 1] / Math.max(lr.capacity_mbps, 1e-6) : null;
      const worst = Math.max(load, fLoad ?? 0);
      const unit = system === 'acces_radio' ? 'Cellule' : 'Liaison';
      const horizon = formatHorizon(input.agent1.horizon_minutes);
      congestion = {
        state: load >= thresholds.util_critique ? 'congestionne' : worst >= thresholds.util_risk ? 'risque' : 'normal',
        summary:
          load >= thresholds.util_critique
            ? `${unit} congestionnée : charge ${(load * 100).toFixed(0)} % (seuil ${(thresholds.util_critique * 100).toFixed(0)} %).`
            : worst >= thresholds.util_risk
              ? `Charge ${(load * 100).toFixed(0)} %${fLoad !== null ? `, prévue à ${(fLoad * 100).toFixed(0)} % dans ${horizon}` : ''} : risque de congestion (seuil ${(thresholds.util_risk * 100).toFixed(0)} %).`
              : `Charge ${(load * 100).toFixed(0)} %${fLoad !== null ? ` (prévue ${(fLoad * 100).toFixed(0)} % dans ${horizon})` : ''}.`,
        load_pct: Number((load * 100).toFixed(1)),
        forecast_load_pct: fLoad !== null ? Number((fLoad * 100).toFixed(1)) : null,
      };
    } else if (congestionAlarms.length > 0) {
      const active = congestionAlarms.some((a) => a.active);
      congestion = {
        state: active ? 'congestionne' : 'risque',
        summary: `${congestionAlarms.length} alarme(s) de charge (« ${congestionAlarms[0].description || congestionAlarms[0].code} »)${active ? ', dont au moins une active' : ''} ; débit non mesuré.`,
        load_pct: null,
        forecast_load_pct: null,
      };
    } else {
      congestion = { state: 'non_mesure', summary: 'Débit non mesuré : congestion non évaluable.', load_pct: null, forecast_load_pct: null };
    }

    // -- Interference
    let interference: SupervisionInterference;
    const interfAlarms = alarms.filter((a) => alarmCause(a) === 'brouillage');
    const partners = interSite.get(k) ?? [];
    if (partners.length > 0) {
      interference = {
        state: 'inter_sites',
        summary: `SNR en baisse de ${Math.abs(sig!.snrShift!).toFixed(1)} dB${sig!.basis.snr} sans baisse du niveau reçu, en même temps que ${partners.length} site(s) voisin(s) sur la même bande.`,
        neighbours: partners,
      };
    } else if (interferenceSignature(sig)) {
      interference = {
        state: 'suspecte',
        summary: `SNR en baisse de ${Math.abs(sig!.snrShift!).toFixed(1)} dB${sig!.basis.snr} alors que le niveau reçu reste stable${sig!.rxShift !== null ? ` (${sig!.rxShift.toFixed(1)} dB)` : ''} : signature d’un brouillage.${neighbourBasis === 'aucune' ? ' Sites voisins inconnus (pas de coordonnées) : origine non localisée.' : ''}`,
        neighbours: [],
      };
    } else if (interfAlarms.length > 0) {
      interference = {
        state: 'suspecte',
        summary: `${interfAlarms.length} alarme(s) d’interférence (« ${interfAlarms[0].description || interfAlarms[0].code} »).`,
        neighbours: [],
      };
    } else if (!sig || sig.snrShift === null) {
      if (rows.length > 0) snrMissing++;
      interference = {
        state: 'non_evaluable',
        summary: rows.length > 0 ? 'SNR non mesuré : un brouillage ne se distingue pas d’un affaiblissement.' : 'Pas de mesure radio.',
        neighbours: [],
      };
    } else {
      interference = { state: 'aucune', summary: 'Pas de signature de brouillage.', neighbours: [] };
    }

    // -- Probable causes
    const causes = new Map<CauseId, ProbableCause>();
    const addCause = (id: CauseId, confidence: ProbableCause['confidence'], evidence: string) => {
      const c = causes.get(id);
      if (c) {
        c.evidence.push(evidence);
        if (CONFIDENCE_ORDER[confidence] < CONFIDENCE_ORDER[c.confidence]) c.confidence = confidence;
      } else {
        causes.set(id, { id, label: CAUSE_LABELS[id], confidence, evidence: [evidence] });
      }
    };
    if (degradation.state === 'en_panne') addCause('coupure', 'élevée', degradation.summary);
    if (sig?.txShift !== null && sig?.txShift !== undefined && sig.txShift <= -1.5) {
      addCause('emetteur', 'élevée', `Puissance émise en baisse de ${Math.abs(sig.txShift).toFixed(1)} dB${sig.basis.tx}.`);
    }
    if (sig?.rxShift !== null && sig?.rxShift !== undefined && sig.rxShift <= -DROP_DB && !(sig.txShift !== null && sig.txShift <= -1.5)) {
      const fadeNeighbours = commonFade(k);
      const drop = `Niveau reçu en baisse de ${Math.abs(sig.rxShift).toFixed(1)} dB${sig.basis.rx}, puissance émise stable.`;
      if (fadeNeighbours.length > 0) {
        addCause('pluie', 'élevée', `${drop} ${fadeNeighbours.length} liaison(s) voisine(s) baissent en même temps (${fadeNeighbours.slice(0, 4).join(', ')}).`);
      } else if (peersOf(k).some((n) => signatures.get(n.k)?.rxShift != null)) {
        addCause(
          'desalignement',
          'moyenne',
          `${drop} Les ${system === 'acces_radio' ? 'cellules' : 'liaisons'} voisines mesurées ne baissent pas : cause locale${system === 'acces_radio' ? ' à la cellule' : ' au bond'}.`
        );
      } else {
        const highBand = (sig.freq ?? 0) >= 10;
        addCause(highBand ? 'pluie' : 'propagation', 'moyenne', `${drop}${highBand ? ` Bande ${sig.freq} GHz sensible à la pluie.` : ''}`);
        addCause(
          'desalignement',
          'faible',
          `${drop} ${
            neighbourBasis === 'coordonnées'
              ? `Aucune ${system === 'acces_radio' ? 'cellule voisine mesurée' : 'liaison voisine mesurée'} à moins de ${radiusKm} km pour comparer`
              : 'Sites voisins inconnus (pas de coordonnées)'
          } : une cause locale (alignement, obstacle) n’est pas exclue.`
        );
      }
    }
    if (interference.state === 'inter_sites') addCause('brouillage_inter_sites', 'élevée', interference.summary);
    else if (interference.state === 'suspecte') addCause('brouillage', interfAlarms.length > 0 && !interferenceSignature(sig) ? 'moyenne' : 'élevée', interference.summary);
    if (congestion.state === 'congestionne') addCause('congestion', 'élevée', congestion.summary);
    else if (congestion.state === 'risque') addCause('congestion', 'moyenne', congestion.summary);
    if (last && isMeasured(last, 'temperature_c') && last.temperature_c > 62) {
      addCause('thermique', 'élevée', `Température ${last.temperature_c} °C (> 62 °C).`);
    }
    // A degradation always gets an explanation: the trend itself, when nothing else fits
    if (degradation.state === 'degradation' && causes.size === 0) {
      const t = degradation.trends.find((x) => x.eta_h !== null);
      if (t?.metric === 'rx_power_dbm') addCause('propagation', 'faible', degradation.summary);
      else if (t?.metric === 'snr_db') {
        addCause(sig?.rxStable ? 'brouillage' : 'propagation', 'faible', `${degradation.summary}${sig?.rxStable ? ' Niveau reçu stable.' : ''}`);
      }
    }
    // Alarms: each family counted, recent ones weigh more
    const byFamily = new Map<CauseId, AlarmEvent[]>();
    for (const a of alarms) {
      const c = alarmCause(a);
      if (c && c !== 'congestion' && c !== 'brouillage') {
        const list = byFamily.get(c) ?? [];
        list.push(a);
        byFamily.set(c, list);
      }
    }
    for (const [c, list] of byFamily) {
      const active = list.filter((a) => a.active).length;
      const example = list[list.length - 1];
      addCause(
        c,
        active > 0 ? 'élevée' : list.length >= 3 ? 'moyenne' : 'faible',
        `${list.length} alarme(s) « ${example.description || example.code} »${active > 0 ? `, dont ${active} active(s)` : ''}.`
      );
    }
    // Without signal from the start, the alarm alone does not prove a failure to repair
    if (silent) causes.clear();
    const causeList = [...causes.values()].sort(
      (a, b) => CONFIDENCE_ORDER[a.confidence] - CONFIDENCE_ORDER[b.confidence]
    );

    // -- Corrective actions (proposals for the team, nothing is applied)
    // Most likely cause first; an immediate intervention only for a confirmed cause
    // (an old, cleared outage does not send a team on site right away)
    const actions: CorrectiveAction[] = [];
    const causeRank = new Map(causeList.map((c, i) => [c.id, i]));
    for (const c of causeList) {
      if (c.confidence === 'faible' && causeList.length > 1) continue;
      for (const a of actionsFor(c.id as CauseId, system, { neighbours: partners })) {
        if (!actions.some((x) => x.action === a.action)) {
          const urgency = a.urgency === 'immédiate' && c.confidence !== 'élevée' ? 'sous 24 h' : a.urgency;
          actions.push({ ...a, urgency, id: `${k}:${c.id}:${actions.length}`, cause_id: c.id });
        }
      }
    }
    if (silent) {
      actions.push({
        id: `${k}:sans_signal:0`,
        cause_id: 'sans_signal',
        action: 'Vérifier dans l’inventaire si la liaison est encore en service ; si oui, la traiter comme une coupure, sinon la retirer de la supervision.',
        team: 'NOC (supervision)',
        urgency: 'planifiée',
      });
    }
    // Stable: within a cause, the actions keep their order (first check, then longer-term fix)
    actions.sort((a, b) => (causeRank.get(a.cause_id) ?? 0) - (causeRank.get(b.cause_id) ?? 0));

    // -- Priority (explained by its factors)
    const factors: PriorityFactor[] = [];
    const add = (label: string, points: number) => {
      if (points > 0) factors.push({ label, points });
    };
    if (degradation.state === 'en_panne') add('Seuil critique franchi ou service coupé', 60);
    else if (degradation.state === 'degradation' && degradation.eta_h !== null) {
      add(
        `Dégradation : seuil atteint dans ≈ ${degradation.eta_h} h`,
        degradation.eta_h <= 1 ? 40 : degradation.eta_h <= 6 ? 30 : 15
      );
    }
    const prob = modelTrained && pred && pred.alarm_count > 0 ? pred.probability : null;
    if (prob !== null) add(`Risque de panne ${Math.round(prob * 100)} % (modèle)`, Math.round(prob * 25));
    if (serviceDown.length > 0 && degradation.state !== 'en_panne' && !silent) add('Alarme active à impact service', 15);
    if (congestion.state === 'congestionne') add('Congestion', 25);
    else if (congestion.state === 'risque') add('Risque de congestion', 7);
    if (interference.state === 'inter_sites') add('Brouillage entre sites voisins', 12);
    else if (interference.state === 'suspecte') add('Brouillage suspecté', 8);
    if (assessment && assessment.uncertainty_status !== 'insuffisant') {
      const down = degradation.state === 'en_panne';
      if (assessment.status === 'critique') add('Écart critique aux valeurs de référence', down ? 10 : 40);
      else if (assessment.status === 'risk') add('Écart aux valeurs de référence', down ? 5 : 15);
    }
    if (activeAlarms.length > 0) add(`${activeAlarms.length} alarme(s) active(s)`, Math.min(5, activeAlarms.length));
    const score = Math.min(100, factors.reduce((s, f) => s + f.points, 0));
    const level: SupervisedNode['priority']['level'] = score >= 60 ? 'P1' : score >= 35 ? 'P2' : score >= 15 ? 'P3' : 'P4';

    nodes.push({
      node_id: name,
      system,
      tech_label: tech ? TECH_LABELS[tech] : system === 'acces_radio' ? 'accès radio' : system === 'faisceau_hertzien' ? 'faisceau hertzien' : null,
      data_basis: dataBasis,
      degradation,
      congestion,
      interference,
      causes: causeList,
      actions,
      failure_probability: prob,
      active_alarms: activeAlarms.length,
      priority: { score, level, rank: 0, factors },
    });
  }

  nodes.sort(
    (a, b) =>
      b.priority.score - a.priority.score ||
      (b.failure_probability ?? 0) - (a.failure_probability ?? 0) ||
      a.node_id.localeCompare(b.node_id)
  );
  nodes.forEach((n, i) => {
    n.priority.rank = i + 1;
  });

  const notes: string[] = [
    'Diagnostic par règles sur les mesures et les alarmes reçues, avec les preuves affichées. Les actions sont des propositions pour l’équipe Télécom : rien n’est envoyé aux équipements.',
  ];
  if (neighbourBasis === 'aucune') {
    notes.push('Aucune coordonnée de site dans la source : les sites voisins ne sont pas connus, le brouillage entre sites et la pluie commune à plusieurs liaisons ne peuvent pas être identifiés.');
  } else {
    notes.push(`Sites voisins : à moins de ${radiusKm} km, d’après les coordonnées de la source (milieu de la liaison pour un faisceau hertzien).`);
  }
  const loadMissing = nodes.filter((n) => n.data_basis.includes('mesures') && n.congestion.state === 'non_mesure').length;
  if (loadMissing > 0) {
    notes.push(`${loadMissing} équipement(s) mesuré(s) sans débit : leur congestion n’est pas évaluable.`);
  }
  if (snrMissing > 0) {
    notes.push(`${snrMissing} équipement(s) sans SNR mesuré : le brouillage n’y est pas évaluable (il se distingue d’un affaiblissement par un SNR qui baisse à niveau reçu stable).`);
  }
  if (input.prediction && !modelTrained) {
    notes.push('Modèle de prédiction non entraîné (historique d’alarmes insuffisant) : la priorité ne tient pas compte du risque appris.');
  }

  const count = (f: (n: SupervisedNode) => boolean) => nodes.filter(f).length;
  return {
    generated_at: new Date().toISOString(),
    source_name: input.sourceName,
    horizon_h: input.prediction?.horizon_h ?? 6,
    neighbour_basis: neighbourBasis,
    neighbour_radius_km: radiusKm,
    counts: {
      nodes: nodes.length,
      p1: count((n) => n.priority.level === 'P1'),
      p2: count((n) => n.priority.level === 'P2'),
      degrading: count((n) => n.degradation.state === 'degradation'),
      failed: count((n) => n.degradation.state === 'en_panne'),
      silent: count((n) => n.degradation.state === 'sans_signal'),
      congested: count((n) => n.congestion.state === 'congestionne'),
      congestion_risk: count((n) => n.congestion.state === 'risque'),
      interference: count((n) => n.interference.state === 'suspecte' || n.interference.state === 'inter_sites'),
      interference_not_assessable: count((n) => n.interference.state === 'non_evaluable'),
    },
    clusters,
    notes,
    nodes,
  };
}
