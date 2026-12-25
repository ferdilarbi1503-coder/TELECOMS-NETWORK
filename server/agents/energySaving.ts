import type {
  EnergyAction,
  EnergyNode,
  EnergyResponse,
  EquipmentLogEntry,
  TeamDecision,
  RadioSystem,
  SupervisedNode,
  SupervisionResponse,
} from '../../shared/types.js';
import { systemOf, TECH_LABELS } from './equipmentDetection.js';
import { haversineKm, positionOf } from './supervisorAgent.js';
import { TECH_PRESETS } from './theoreticalSimAgent.js';

/**
 * Energy saving: finds the low-activity periods of each cell in the measured load and
 * proposes a cell sleep (when a co-located cell can carry the traffic) or a partial
 * sleep (one transmit branch or traffic TRX off).
 *
 * Savings come from a published base-station power model, not from a power meter.
 * The team validates or rejects each proposal; nothing is sent to the equipment.
 */

export interface EnergyInput {
  sourceName: string;
  entries: EquipmentLogEntry[];
  supervision: SupervisionResponse;
  decisions?: Map<string, TeamDecision>;
}

/**
 * EARTH power model of a macro base station (Auer et al., IEEE Wireless Communications,
 * 2011): P_in = N_TRX · (P0 + Δp · P_out) in operation, N_TRX · P_sleep asleep.
 * One cell is taken as 2 transceiver chains (2×2 MIMO).
 */
const EARTH = { n_trx: 2, p0_w: 130, delta_p: 4.7, p_sleep_w: 75 };
/** Cell sleep below this load; partial sleep below the second one. */
const LOW_LOAD = 0.2;
const PARTIAL_LOAD = 0.3;
/** A neighbour carries the traffic only if its load stays under this afterwards. */
const ABSORB_MAX_LOAD = 0.7;
/** Two cells this close are assumed to cover the same area. */
const OVERLAP_KM = 1;
/** A sleep is worth it only over a stable low period this long. */
const MIN_WINDOW_MIN = 60;

const key = (id: string) => id.trim().toUpperCase();
const fmt = (v: number, d = 1) => v.toFixed(d).replace('.', ',');
const watts = (dbm: number) => Math.pow(10, (dbm - 30) / 10);

function isMeasured(e: EquipmentLogEntry, field: string): boolean {
  return !(e.missing_fields ?? []).includes(field);
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Input power of one cell at a given load, with its maximum output power. */
function cellPowerW(load: number, pmaxW: number): number {
  return EARTH.n_trx * (EARTH.p0_w + EARTH.delta_p * pmaxW * load);
}

const hhmm = (iso: string) => iso.slice(11, 16);

interface LoadSample {
  t: number;
  iso: string;
  load: number;
  thr: number;
}

/** Longest run of consecutive samples under a load threshold. */
function longestRun(samples: LoadSample[], threshold: number): LoadSample[] {
  let best: LoadSample[] = [];
  let cur: LoadSample[] = [];
  for (const s of samples) {
    if (s.load < threshold) {
      cur.push(s);
      if (cur.length > best.length) best = cur;
    } else {
      cur = [];
    }
  }
  return best;
}

interface CellInfo {
  k: string;
  sup: SupervisedNode;
  samples: LoadSample[];
  capacity: number | null;
  pmaxW: number;
  txMeasured: boolean;
  position: { lat: number; lon: number } | null;
  maxLoad: number | null;
}

export function runEnergySaving(input: EnergyInput): EnergyResponse {
  const decisions = input.decisions ?? new Map<string, TeamDecision>();

  const rowsByNode = new Map<string, EquipmentLogEntry[]>();
  for (const e of input.entries) {
    const k = key(e.node_id);
    const list = rowsByNode.get(k) ?? [];
    list.push(e);
    rowsByNode.set(k, list);
  }
  for (const rows of rowsByNode.values()) rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  // Load series and transmit power of every supervised equipment with measurements
  const cells = new Map<string, CellInfo>();
  for (const sup of input.supervision.nodes) {
    const k = key(sup.node_id);
    const rows = rowsByNode.get(k);
    if (!rows || rows.length === 0) continue;
    const last = rows[rows.length - 1];
    const measured = rows.filter((r) => isMeasured(r, 'throughput_mbps') && isMeasured(r, 'capacity_mbps') && r.capacity_mbps > 0);
    const samples = measured.map((r) => ({
      t: Date.parse(r.timestamp),
      iso: r.timestamp,
      load: Math.min(1, r.throughput_mbps / r.capacity_mbps),
      thr: r.throughput_mbps,
    }));
    const tx = rows.filter((r) => isMeasured(r, 'tx_power_dbm')).map((r) => r.tx_power_dbm);
    const tech = last.tech_type;
    cells.set(k, {
      k,
      sup,
      samples,
      capacity: measured.length > 0 ? median(measured.map((r) => r.capacity_mbps)) : null,
      pmaxW: tx.length > 0 ? watts(median(tx)) : tech ? watts(TECH_PRESETS[tech].tx_power_dbm) : 20,
      txMeasured: tx.length > 0,
      position: [...rows].reverse().map(positionOf).find((p) => p !== null) ?? null,
      maxLoad: samples.length > 0 ? Math.max(...samples.map((s) => s.load)) : null,
    });
  }

  const nodes: EnergyNode[] = [];
  let links = 0;
  let notMeasured = 0;

  for (const cell of cells.values()) {
    const { sup, samples } = cell;
    const rows = rowsByNode.get(cell.k)!;
    const last = rows[rows.length - 1];
    const system: RadioSystem | null = last.tech_type ? systemOf(last.tech_type) : sup.system;
    const ts = rows.map((r) => Date.parse(r.timestamp));
    const gaps = ts.slice(1).map((t, i) => t - ts[i]).filter((g) => g > 0);
    const stepMin = gaps.length > 0 ? median(gaps) / 60_000 : 0;
    const observedH = Number((((ts[ts.length - 1] - ts[0]) / 60_000 + stepMin) / 60).toFixed(1));

    const base: EnergyNode = {
      node_id: sup.node_id,
      system,
      tech_label: sup.tech_label,
      load_avg_pct: null,
      load_min_pct: null,
      low_share_pct: null,
      observed_h: observedH,
      low_hours: null,
      tx_w: cell.txMeasured ? Number(cell.pmaxW.toFixed(1)) : null,
      power_w: null,
      action: null,
      reason: null,
    };

    if (system === 'faisceau_hertzien') {
      links++;
      nodes.push({
        ...base,
        reason:
          'Faisceau hertzien : la consommation de l’ODU est surtout fixe et la liaison ne peut pas dormir sans couper le trafic. La puissance rayonnée se réduit avec l’ATPC, sur le gestionnaire du constructeur.',
      });
      continue;
    }
    if (sup.degradation.state === 'en_panne' || sup.degradation.state === 'sans_signal') {
      nodes.push({ ...base, reason: 'Équipement en panne : rétablir le service d’abord (voir Superviseur).' });
      continue;
    }
    if (samples.length === 0) {
      notMeasured++;
      nodes.push({ ...base, reason: 'Débit non mesuré : la charge et les périodes de faible activité sont inconnues.' });
      continue;
    }

    const loads = samples.map((s) => s.load);
    const avg = loads.reduce((a, b) => a + b, 0) / loads.length;
    const lowShare = loads.filter((l) => l < LOW_LOAD).length / loads.length;
    let lowHours: number[] | null = null;
    if (observedH >= 24) {
      const byHour = new Map<number, number[]>();
      for (const s of samples) {
        const h = new Date(s.t).getUTCHours();
        byHour.set(h, [...(byHour.get(h) ?? []), s.load]);
      }
      lowHours = [...byHour.entries()].filter(([, v]) => median(v) < LOW_LOAD).map(([h]) => h).sort((a, b) => a - b);
    }
    const node: EnergyNode = {
      ...base,
      load_avg_pct: Number((avg * 100).toFixed(1)),
      load_min_pct: Number((Math.min(...loads) * 100).toFixed(1)),
      low_share_pct: Number((lowShare * 100).toFixed(0)),
      low_hours: lowHours,
      power_w: Math.round(cellPowerW(avg, cell.pmaxW)),
    };

    const windowText = (run: LoadSample[], threshold: number) => {
      const minutes = Math.round(run.length * stepMin);
      const runAvg = run.reduce((a, s) => a + s.load, 0) / run.length;
      return `${hhmm(run[0].iso)}–${hhmm(run[run.length - 1].iso)} UTC (${fmt(minutes / 60)} h, charge moyenne ${fmt(runAvg * 100, 0)} % < ${fmt(threshold * 100, 0)} %)${
        lowHours && lowHours.length > 0 ? ` ; heures creuses habituelles : ${lowHours.map((h) => `${h} h`).join(', ')}` : ''
      }`;
    };
    const lowTimeH = (threshold: number) => (loads.filter((l) => l < threshold).length * stepMin) / 60;
    const perDay = (savingW: number, threshold: number) =>
      observedH >= 24 ? Number(((savingW * (loads.filter((l) => l < threshold).length / loads.length) * 24) / 1000).toFixed(2)) : null;
    const tech = last.tech_type;
    const team = 'Optimisation radio' as const;

    // -- Full cell sleep: a co-located cell takes the traffic
    const lowRun = longestRun(samples, LOW_LOAD);
    let full: EnergyAction | null = null;
    // A TETRA site carries safety communications: it is never switched off whole
    if (tech !== 'tetra_400' && lowRun.length * stepMin >= MIN_WINDOW_MIN) {
      const peakThr = Math.max(...lowRun.map((s) => s.thr));
      const runAvg = lowRun.reduce((a, s) => a + s.load, 0) / lowRun.length;
      const around = cell.position
        ? [...cells.values()].filter(
            (c) =>
              c.k !== cell.k &&
              // TETRA terminals cannot move to a public cell, nor the reverse
              c.sup.tech_label !== TECH_LABELS.tetra_400 &&
              c.sup.system === 'acces_radio' &&
              c.position !== null &&
              haversineKm(cell.position!, c.position) <= OVERLAP_KM
          )
        : [];
      const busyNeighbour = around.find((c) => c.sup.congestion.state === 'congestionne' || c.sup.congestion.state === 'risque');
      const candidates = around
        .filter(
          (c) =>
            c.capacity !== null &&
            c.maxLoad !== null &&
            c.sup.degradation.state !== 'en_panne' &&
            c.sup.degradation.state !== 'sans_signal' &&
            c.sup.degradation.state !== 'degradation' &&
            c.sup.interference.state !== 'inter_sites' &&
            c.sup.interference.state !== 'suspecte'
        )
        .map((c) => ({ c, after: c.maxLoad! + peakThr / c.capacity!, km: haversineKm(cell.position!, c.position!) }))
        .filter((x) => x.after <= ABSORB_MAX_LOAD)
        .sort((a, b) => a.after - b.after);
      const best = busyNeighbour ? undefined : candidates[0];
      if (best) {
        // Feasibility on the peak traffic, energy on the average traffic taken over
        const absorbed = lowRun.reduce((a, s) => a + s.thr, 0) / lowRun.length / best.c.capacity!;
        const savingW = Math.round(
          cellPowerW(runAvg, cell.pmaxW) - EARTH.n_trx * EARTH.p_sleep_w - EARTH.n_trx * EARTH.delta_p * best.c.pmaxW * absorbed
        );
        if (savingW > 0) {
          const id = `${cell.k}:veille_cellule:${best.c.sup.node_id}`;
          full = {
            id,
            node_id: sup.node_id,
            kind: 'veille_cellule',
            action: `Mettre la cellule en veille pendant les périodes de faible activité ; ${best.c.sup.node_id} reprend son trafic.`,
            window: windowText(lowRun, LOW_LOAD),
            saving_w: savingW,
            saving_kwh_observed: Number(((savingW * lowTimeH(LOW_LOAD)) / 1000).toFixed(2)),
            saving_kwh_day: perDay(savingW, LOW_LOAD),
            absorbed_by: best.c.sup.node_id,
            evidence: [
              `Charge sous ${fmt(LOW_LOAD * 100, 0)} % pendant ${fmt(lowRun.length * stepMin / 60)} h d’affilée (${node.low_share_pct} % du temps observé).`,
              `${best.c.sup.node_id}, à ${fmt(best.km * 1000, 0)} m : charge maximale ${fmt(best.c.maxLoad! * 100, 0)} %, ≈ ${fmt(best.after * 100, 0)} % avec le trafic repris (limite ${fmt(ABSORB_MAX_LOAD * 100, 0)} %).`,
              `Modèle EARTH : ${Math.round(cellPowerW(runAvg, cell.pmaxW))} W en service à ${fmt(runAvg * 100, 0)} %, ${EARTH.n_trx * EARTH.p_sleep_w} W en veille, +${Math.round(EARTH.n_trx * EARTH.delta_p * best.c.pmaxW * absorbed)} W sur la cellule qui reprend le trafic.`,
            ],
            precaution: `Suppose que ${best.c.sup.node_id} couvre la même zone (sites à ${fmt(best.km * 1000, 0)} m) : vérifier sur la carte de couverture et les compteurs de handover avant la première mise en veille.`,
            wake_up: `Réveil automatique dès que la charge de ${best.c.sup.node_id} dépasse ${fmt(ABSORB_MAX_LOAD * 100, 0)} % ou que des appels échouent faute de couverture ; réveil forcé avant l’heure de pointe.`,
            confidence: cell.txMeasured ? 'moyenne' : 'faible',
            team,
            decision: decisions.get(id) ?? null,
          };
        }
      }
      if (!full) {
        node.reason = busyNeighbour
          ? `${busyNeighbour.sup.node_id}, à moins de ${OVERLAP_KM} km, est chargée : la cellule doit rester disponible pour la délester.`
          : around.length === 0
            ? `Aucune cellule mesurée à moins de ${OVERLAP_KM} km pour reprendre le trafic${cell.position ? '' : ' (position du site inconnue)'}.`
            : `Aucune cellule à moins de ${OVERLAP_KM} km ne peut reprendre le trafic en restant sous ${fmt(ABSORB_MAX_LOAD * 100, 0)} % de charge.`;
      }
    }

    // -- Partial sleep: one transmit branch (or the traffic TRX) off, the cell stays on air
    let partial: EnergyAction | null = null;
    {
      const partialRun = longestRun(samples, PARTIAL_LOAD);
      if (partialRun.length * stepMin >= MIN_WINDOW_MIN) {
        const runAvg = partialRun.reduce((a, s) => a + s.load, 0) / partialRun.length;
        const peak = Math.max(...partialRun.map((s) => s.load));
        const savingW = EARTH.p0_w;
        const id = `${cell.k}:veille_partielle:`;
        const what =
          tech === 'tetra_400'
            ? 'Couper les porteuses secondaires (garder la porteuse principale, qui porte le canal de contrôle MCCH)'
            : tech === 'gsm_900'
            ? 'Couper les TRX de trafic (garder le TRX BCCH)'
            : tech === 'nr_5g_3500'
              ? 'Couper la moitié des voies d’antenne (muting) et activer la veille de symboles (micro-DTX)'
              : 'Mettre en veille une branche d’émission (MIMO 2×2 → 1 voie)';
        partial = {
          id,
          node_id: sup.node_id,
          kind: 'veille_partielle',
          action: `${what} pendant les périodes de faible activité.`,
          window: windowText(partialRun, PARTIAL_LOAD),
          saving_w: savingW,
          saving_kwh_observed: Number(((savingW * lowTimeH(PARTIAL_LOAD)) / 1000).toFixed(2)),
          saving_kwh_day: perDay(savingW, PARTIAL_LOAD),
          absorbed_by: null,
          evidence: [
            `Charge sous ${fmt(PARTIAL_LOAD * 100, 0)} % pendant ${fmt(partialRun.length * stepMin / 60)} h d’affilée (maximum ${fmt(peak * 100, 0)} %).`,
            `Modèle EARTH : une chaîne d’émission en moins économise P0 = ${EARTH.p0_w} W, la chaîne restante émettant la même puissance totale.`,
          ],
          precaution: `Débit crête réduit : avec une seule voie, la charge passe à ≈ ${fmt(Math.min(100, peak * 200), 0)} % au plus fort de la période (moyenne ${fmt(runAvg * 200, 0)} %).`,
          wake_up: `Remise en service dès que la charge dépasse ${fmt(PARTIAL_LOAD * 100, 0)} %.`,
          confidence: cell.txMeasured ? 'moyenne' : 'faible',
          team: tech === 'gsm_900' || tech === 'tetra_400' ? 'Radio (RAN)' : team,
          decision: decisions.get(id) ?? null,
        };
      } else if (!full) {
        node.reason = `Charge moyenne ${fmt(avg * 100, 0)} % : pas de période d’au moins ${MIN_WINDOW_MIN} min sous ${fmt(PARTIAL_LOAD * 100, 0)} %.`;
      }
    }
    // Keep the option that saves the most; the other one is quoted as the alternative
    let action = full && (!partial || full.saving_w >= partial.saving_w) ? full : partial;
    const other = action === full ? partial : full;
    if (action && other) {
      action = {
        ...action,
        evidence: [
          ...action.evidence,
          `Alternative : ${other.kind === 'veille_cellule' ? `veille complète (${other.absorbed_by} reprend le trafic)` : 'veille partielle'}, ${other.saving_w} W selon le même modèle.`,
        ],
      };
    } else if (action && action.kind === 'veille_partielle' && node.reason) {
      action = { ...action, evidence: [...action.evidence, `Veille complète écartée : ${node.reason}`] };
    }
    if (action) node.reason = null;
    node.action = action;
    nodes.push(node);
  }

  nodes.sort(
    (a, b) =>
      (b.action?.saving_w ?? -1) - (a.action?.saving_w ?? -1) ||
      (a.system === 'acces_radio' ? 0 : 1) - (b.system === 'acces_radio' ? 0 : 1) ||
      a.node_id.localeCompare(b.node_id)
  );

  const actions = nodes.map((n) => n.action).filter((a): a is EnergyAction => a !== null);
  const notes = [
    'Propositions de mise en veille avec leurs preuves ; l’équipe valide ou rejette chacune. La plateforme n’envoie rien aux équipements : une proposition validée se règle sur le gestionnaire du constructeur (fonctions d’économie d’énergie de la station de base).',
    `Gains estimés avec le modèle de consommation EARTH d’une macro-station (Auer et al., IEEE Wireless Communications, 2011) : P = N·(P0 + Δp·P_émise) en service, N·P_veille en veille, avec N = ${EARTH.n_trx} chaînes par cellule, P0 = ${EARTH.p0_w} W, Δp = ${EARTH.delta_p}, P_veille = ${EARTH.p_sleep_w} W, et la puissance émise mesurée. Ce sont des estimations, pas des relevés de compteur ; pour une antenne active 5G, le modèle sous-estime la consommation.`,
    `Veille complète : charge sous ${fmt(LOW_LOAD * 100, 0)} % pendant au moins ${MIN_WINDOW_MIN} min, et une cellule à moins de ${OVERLAP_KM} km (couverture supposée commune) qui reste sous ${fmt(ABSORB_MAX_LOAD * 100, 0)} % de charge avec le trafic repris. Sinon, veille partielle sous ${fmt(PARTIAL_LOAD * 100, 0)} %.`,
    'Les heures creuses habituelles ne sont données que si l’historique couvre au moins 24 h ; sinon, le gain est calculé sur la période observée.',
  ];
  if (links > 0) notes.push(`${links} faisceau(x) hertzien(s) : pas de mise en veille possible sans couper la liaison.`);
  if (notMeasured > 0) notes.push(`${notMeasured} cellule(s) sans débit mesuré : périodes de faible activité inconnues.`);

  return {
    generated_at: new Date().toISOString(),
    source_name: input.sourceName,
    model: {
      name: 'EARTH (macro-station)',
      reference: 'G. Auer et al., « How much energy is needed to run a wireless network? », IEEE Wireless Communications, 18(5), 2011',
      ...EARTH,
    },
    low_load_pct: LOW_LOAD * 100,
    partial_load_pct: PARTIAL_LOAD * 100,
    absorb_max_pct: ABSORB_MAX_LOAD * 100,
    overlap_km: OVERLAP_KM,
    min_window_min: MIN_WINDOW_MIN,
    counts: {
      cells: nodes.filter((n) => n.system === 'acces_radio').length,
      links,
      candidates: actions.length,
      full_sleep: actions.filter((a) => a.kind === 'veille_cellule').length,
      partial_sleep: actions.filter((a) => a.kind === 'veille_partielle').length,
      not_measured: notMeasured,
      validated: actions.filter((a) => a.decision?.status === 'validée').length,
      rejected: actions.filter((a) => a.decision?.status === 'rejetée').length,
    },
    total_saving_w: actions.reduce((s, a) => s + a.saving_w, 0),
    total_saving_kwh_observed: Number(actions.reduce((s, a) => s + a.saving_kwh_observed, 0).toFixed(2)),
    notes,
    nodes,
  };
}
