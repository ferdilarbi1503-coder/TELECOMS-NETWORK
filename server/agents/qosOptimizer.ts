import type {
  AnomalyThresholds,
  EquipmentLogEntry,
  ModulationOrder,
  QosDecision,
  QosGoal,
  QosLever,
  QosNode,
  QosRecommendation,
  QosResponse,
  RadioSystem,
  SupervisedNode,
  SupervisionResponse,
  SupervisionTeam,
  TechPresetId,
} from '../../shared/types.js';
import { systemOf } from './equipmentDetection.js';
import { haversineKm, positionOf } from './supervisorAgent.js';
import { TECH_PRESETS, computeMQamBer } from './theoreticalSimAgent.js';

/**
 * QoS optimisation: for each radio equipment, proposes settings for the modulation,
 * the transmit power, the beamforming and the radio resources, from the measured
 * values and the supervisor's diagnosis.
 *
 * These are proposals with their evidence and expected gain. The team validates or
 * rejects each one; nothing is sent to the equipment.
 */

export interface QosInput {
  sourceName: string;
  entries: EquipmentLogEntry[];
  supervision: SupervisionResponse;
  thresholds: AnomalyThresholds;
  decisions?: Map<string, QosDecision>;
}

/** Margin required above a modulation's threshold before moving up to it (hysteresis). */
export const UPSHIFT_MARGIN_DB = 3;
/** Clear-sky margin kept above the sensitivity when ATPC lowers the transmit power. */
const MIN_FADE_MARGIN_DB = 10;
/** ATPC is worth proposing when it can lower the power by at least this much. */
const ATPC_MIN_REDUCTION_DB = 6;
/** Coverage margin of a cell under which its power must not be lowered. */
const MIN_COVERAGE_MARGIN_DB = 6;
/** A transmit power lower than at the start of the history by this much is a drop. */
const TX_DROP_DB = 1.5;
/** A neighbouring cell can take traffic when its load is under this. */
const OFFLOAD_MAX_LOAD = 0.6;
const RECENT_WINDOW_MS = 2 * 3600_000;
const MIN_SAMPLES = 6;

const ORDERS: ModulationOrder[] = [4, 16, 64, 256, 1024];

/** Highest order commonly offered by equipment of each technology (the vendor datasheet prevails). */
const MAX_MODULATION: Record<TechPresetId, ModulationOrder> = {
  microwave_18ghz: 1024,
  mmwave_60ghz: 256,
  gsm_900: 4,
  umts_2100: 64,
  lte_1800: 256,
  nr_5g_3500: 256,
};

const modLabel = (m: ModulationOrder) => (m === 4 ? 'QPSK' : `${m}-QAM`);
const bits = (m: ModulationOrder) => Math.log2(m);
const fmt = (v: number, d = 1) => v.toFixed(d).replace('.', ',');

/** SNR (dB) a modulation needs for the target BER, from the AWGN model used across the application. */
function requiredSnrDb(m: ModulationOrder, targetBer: number): number {
  const ber = (snr: number) => computeMQamBer(snr - 10 * Math.log10(bits(m)), m);
  let lo = -10;
  let hi = 70;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (ber(mid) <= targetBer) hi = mid;
    else lo = mid;
  }
  // Rounded up so the BER at the shown threshold still meets the target
  return Math.ceil(hi * 10 - 1e-9) / 10;
}

/** Required SNR per modulation for the BER risk threshold; set by runQosOptimizer. */
let REQUIRED_SNR = new Map<ModulationOrder, number>();
const req = (m: ModulationOrder) => REQUIRED_SNR.get(m)!;

/**
 * Sensitivity for another modulation: the profile's sensitivity (given for its own
 * modulation) shifted by the difference in required SNR.
 */
function sensitivityFor(tech: TechPresetId, m: ModulationOrder): number {
  const p = TECH_PRESETS[tech];
  return Number((p.rx_sensitivity_dbm + req(m) - req(p.modulation)).toFixed(1));
}

function isMeasured(e: EquipmentLogEntry, field: string): boolean {
  return !(e.missing_fields ?? []).includes(field);
}

function quantile(values: number[], q: number): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(q * (s.length - 1))];
}

const median = (values: number[]) => quantile(values, 0.5);
const key = (id: string) => id.trim().toUpperCase();

const GOAL_ORDER: Record<QosGoal, number> = {
  'Rétablir la qualité': 0,
  'Réduire le brouillage': 1,
  'Augmenter la capacité': 2,
  'Réduire la puissance émise': 3,
};

export function runQosOptimizer(input: QosInput): QosResponse {
  const { thresholds } = input;
  // A modulation is kept only while its BER stays under the risk threshold
  const targetBer = thresholds.ber_risk > 0 ? thresholds.ber_risk : 1e-5;
  REQUIRED_SNR = new Map(ORDERS.map((m) => [m, requiredSnrDb(m, targetBer)]));
  const decisions = input.decisions ?? new Map<string, QosDecision>();
  const radiusKm = input.supervision.neighbour_radius_km;

  const rowsByNode = new Map<string, EquipmentLogEntry[]>();
  for (const e of input.entries) {
    const k = key(e.node_id);
    const list = rowsByNode.get(k) ?? [];
    list.push(e);
    rowsByNode.set(k, list);
  }
  for (const rows of rowsByNode.values()) rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const supervised = new Map(input.supervision.nodes.map((n) => [key(n.node_id), n]));
  const positions = new Map<string, { lat: number; lon: number }>();
  for (const [k, rows] of rowsByNode) {
    const p = [...rows].reverse().map(positionOf).find((x) => x !== null);
    if (p) positions.set(k, p);
  }

  const nodes: QosNode[] = [];
  let skippedFailed = 0;

  for (const [k, sup] of supervised) {
    const rows = rowsByNode.get(k);
    if (!rows || rows.length === 0) continue;
    if (sup.degradation.state === 'en_panne') {
      skippedFailed++;
      continue;
    }
    const last = rows[rows.length - 1];
    const tech = last.tech_type ?? null;
    const system: RadioSystem | null = tech ? systemOf(tech) : sup.system;
    const fh = system === 'faisceau_hertzien';
    const lastMs = Date.parse(last.timestamp);
    const recentAll = rows.filter((r) => Date.parse(r.timestamp) >= lastMs - RECENT_WINDOW_MS);
    const recent = recentAll.length >= MIN_SAMPLES ? recentAll : rows.slice(-MIN_SAMPLES);
    const values = (list: EquipmentLogEntry[], f: 'snr_db' | 'rx_power_dbm' | 'tx_power_dbm') =>
      list.filter((r) => isMeasured(r, f)).map((r) => r[f]);

    const snrRecent = values(recent, 'snr_db');
    const rxRecent = values(recent, 'rx_power_dbm');
    const txAll = values(rows, 'tx_power_dbm');
    const snrLow = snrRecent.length >= 3 ? Number(quantile(snrRecent, 0.1).toFixed(1)) : null;
    const rxNow = rxRecent.length > 0 ? Number(median(rxRecent).toFixed(1)) : null;
    const txNow = txAll.length > 0 ? Number(median(txAll.slice(-Math.max(2, Math.floor(txAll.length / 4)))).toFixed(1)) : null;
    const txStart = txAll.length >= MIN_SAMPLES ? median(txAll.slice(0, Math.max(2, Math.floor(txAll.length / 3)))) : null;
    const modulation = last.modulation && isMeasured(last, 'modulation') ? last.modulation : null;
    const refModulation = modulation ?? (tech ? TECH_PRESETS[tech].modulation : null);
    const sensNow = tech && refModulation ? sensitivityFor(tech, refModulation) : null;
    const margin = rxNow !== null && sensNow !== null ? Number((rxNow - sensNow).toFixed(1)) : null;
    const loadPct = sup.congestion.load_pct;
    const capacity = isMeasured(last, 'capacity_mbps') ? last.capacity_mbps : null;
    const ber = isMeasured(last, 'ber') ? last.ber : null;
    const latency = isMeasured(last, 'latency_ms') ? last.latency_ms : null;
    const maxMod = tech ? MAX_MODULATION[tech] : null;
    const radioTeam: SupervisionTeam = fh ? 'Transmission (FH)' : 'Radio (RAN)';
    const causes = new Set(sup.causes.map((c) => c.id));
    const interfered = sup.interference.state === 'inter_sites' || sup.interference.state === 'suspecte';
    const degrading = sup.degradation.state === 'degradation';

    const recs: QosRecommendation[] = [];
    const notAssessable: string[] = [];
    const issues: string[] = [];
    const add = (r: Omit<QosRecommendation, 'id' | 'node_id' | 'decision'> & { kind: string }) => {
      const { kind, ...rest } = r;
      const id = `${k}:${kind}:${r.proposed ?? ''}`;
      recs.push({ ...rest, id, node_id: sup.node_id, decision: decisions.get(id) ?? null });
    };

    // ---- QoS issues on the latest measurements --------------------------------
    if (ber !== null && ber > thresholds.ber_risk) issues.push(`BER ${ber.toExponential(1)} > ${thresholds.ber_risk.toExponential(0)}`);
    if (latency !== null && latency > thresholds.latency_risk_ms) issues.push(`Latence ${fmt(latency)} ms > ${thresholds.latency_risk_ms} ms`);
    if (loadPct !== null && loadPct >= thresholds.util_risk * 100) issues.push(`Charge ${fmt(loadPct, 0)} % ≥ ${fmt(thresholds.util_risk * 100, 0)} %`);
    if (snrLow !== null && snrLow < thresholds.snr_abs_risk_db) issues.push(`SNR ${fmt(snrLow)} dB < ${thresholds.snr_abs_risk_db} dB`);
    if (interfered) issues.push(sup.interference.state === 'inter_sites' ? 'Brouillage entre sites voisins' : 'Brouillage suspecté');

    // ---- Modulation ---------------------------------------------------------
    let supported: ModulationOrder | null = null;
    let basis: QosNode['modulation_basis'] = null;
    let upshiftTo: ModulationOrder | null = null;
    /** The fades go below every modulation: the hop needs more margin (covers ATPC and power). */
    let deepFade = false;
    if (!tech || !maxMod) {
      notAssessable.push('Modulation : technologie inconnue.');
    } else if (tech === 'gsm_900') {
      notAssessable.push('Modulation : GMSK fixe en 2G, pas de levier.');
    } else if (snrLow !== null) {
      basis = 'SNR mesuré';
      supported = [...ORDERS].reverse().find((m) => m <= maxMod && req(m) <= snrLow) ?? null;
      const withMargin = [...ORDERS].reverse().find((m) => m <= maxMod && req(m) + UPSHIFT_MARGIN_DB <= snrLow) ?? null;
      const snrEvidence = `SNR bas de la fenêtre récente (10ᵉ centile, ${snrRecent.length} mesures) : ${fmt(snrLow)} dB.`;
      if (modulation === null) {
        if (supported) {
          add({
            kind: 'modulation-verifier',
            lever: 'modulation',
            goal: 'Augmenter la capacité',
            action: `Vérifier la modulation configurée : les conditions radio permettent jusqu’à ${modLabel(supported)}.`,
            current: 'non mesurée',
            proposed: modLabel(supported),
            expected_gain: 'Non chiffrable : modulation actuelle inconnue.',
            evidence: [snrEvidence, `Seuil ${modLabel(supported)} : ${fmt(req(supported))} dB pour un BER de ${targetBer.toExponential(0)}.`],
            precaution: 'La source ne donne pas la modulation : à confirmer sur le gestionnaire de l’équipement.',
            confidence: 'faible',
            team: fh ? 'Transmission (FH)' : 'Optimisation radio',
          });
        }
      } else if (req(modulation) > snrLow) {
        const target = supported ?? 4;
        const loss = 1 - bits(target) / bits(modulation);
        const berNow = computeMQamBer(snrLow - 10 * Math.log10(bits(modulation)), modulation);
        const berNew = computeMQamBer(snrLow - 10 * Math.log10(bits(target)), target);
        if (fh) {
          const afterLoad = loadPct !== null ? loadPct / (1 - loss) : null;
          add({
            kind: 'modulation-baisse',
            lever: 'modulation',
            goal: 'Rétablir la qualité',
            action: `Abaisser la modulation à ${modLabel(target)} (ou laisser l’ACM descendre jusqu’à ${modLabel(target)}) : le SNR ne tient plus ${modLabel(modulation)}.`,
            current: modLabel(modulation),
            proposed: modLabel(target),
            expected_gain: `BER théorique à ${fmt(snrLow)} dB : ${berNow.toExponential(1)} → ${berNew.toExponential(1)} ; capacité brute −${fmt(loss * 100, 0)} %.`,
            evidence: [
              snrEvidence,
              `Seuil ${modLabel(modulation)} : ${fmt(req(modulation))} dB ; seuil ${modLabel(target)} : ${fmt(req(target))} dB.`,
              ...(ber !== null ? [`BER mesuré : ${ber.toExponential(1)}.`] : []),
            ],
            precaution:
              afterLoad !== null && afterLoad >= 100
                ? `Avec ${modLabel(target)}, la charge passerait à ≈ ${fmt(afterLoad, 0)} % de la capacité : prévoir de délester du trafic. Mesure temporaire : traiter la cause de la baisse de SNR (voir Superviseur).`
                : `Mesure temporaire : traiter la cause de la baisse de SNR (voir Superviseur)${afterLoad !== null ? ` ; charge après changement ≈ ${fmt(afterLoad, 0)} %` : ''}.`,
            confidence: 'élevée',
            team: 'Transmission (FH)',
          });
        } else {
          issues.push(
            `SNR ${fmt(snrLow)} dB sous le seuil ${modLabel(modulation)} (${fmt(req(modulation))} dB) : l’adaptation de lien descend vers ${modLabel(target)}, débit réduit d’environ ${fmt(loss * 100, 0)} %`
          );
        }
      } else if (withMargin && withMargin > modulation) {
        upshiftTo = withMargin;
        const gain = bits(withMargin) / bits(modulation) - 1;
        add({
          kind: 'modulation-hausse',
          lever: 'modulation',
          goal: 'Augmenter la capacité',
          action: fh
            ? `Autoriser ${modLabel(withMargin)} comme modulation maximale de l’ACM.`
            : `Activer ${modLabel(withMargin)} en liaison descendante (fonction de la cellule).`,
          current: modLabel(modulation),
          proposed: modLabel(withMargin),
          expected_gain: `Capacité brute +${fmt(gain * 100, 0)} %${capacity !== null ? ` (≈ ${fmt(capacity, 0)} → ${fmt(capacity * (1 + gain), 0)} Mbps)` : ''}.`,
          evidence: [
            snrEvidence,
            `Seuil ${modLabel(withMargin)} : ${fmt(req(withMargin))} dB + ${UPSHIFT_MARGIN_DB} dB de marge = ${fmt(req(withMargin) + UPSHIFT_MARGIN_DB)} dB ≤ ${fmt(snrLow)} dB.`,
          ],
          precaution: fh
            ? 'L’ACM doit rester actif pour redescendre pendant la pluie ; les seuils de la fiche constructeur font foi.'
            : 'Les terminaux doivent prendre en charge cette modulation ; les seuils du constructeur font foi.',
          confidence: degrading ? 'moyenne' : snrRecent.length >= 12 ? 'élevée' : 'moyenne',
          team: fh ? 'Transmission (FH)' : 'Optimisation radio',
        });
      }
    } else if (fh && rxRecent.length > 0 && refModulation) {
      // No SNR: the received level against the profile's sensitivity tells what the fades allow
      basis = 'niveau reçu et sensibilité du profil';
      const rxAll = values(rows, 'rx_power_dbm');
      supported = [...ORDERS].reverse().find((m) => m <= maxMod && sensitivityFor(tech, m) <= quantile(rxRecent, 0.1)) ?? null;
      const rxMin = Math.min(...rxAll);
      const sensRef = sensitivityFor(tech, refModulation);
      const sensQpsk = sensitivityFor(tech, 4);
      const step = (() => {
        const ts = rows.map((r) => Date.parse(r.timestamp));
        const gaps = ts.slice(1).map((t, i) => t - ts[i]).filter((g) => g > 0);
        return gaps.length > 0 ? median(gaps) / 60_000 : 0;
      })();
      const minutesBelow = (level: number) => Math.round(rxAll.filter((v) => v < level).length * step);
      const sensEvidence = `Sensibilités du profil ${TECH_PRESETS[tech].frequency_ghz} GHz : ${modLabel(refModulation)} ${fmt(sensRef)} dBm, QPSK ${fmt(sensQpsk)} dBm (pas la fiche constructeur).`;
      const minEvidence = `Niveau reçu : ${fmt(median(rxAll))} dBm en médiane, ${fmt(rxMin)} dBm au plus bas de l’historique.`;
      if (rxMin < sensRef && rxMin >= sensQpsk) {
        const floor = [...ORDERS].reverse().find((m) => sensitivityFor(tech, m) <= rxMin) ?? 4;
        add({
          kind: 'acm-actif',
          lever: 'modulation',
          goal: 'Rétablir la qualité',
          action: `Vérifier que la modulation adaptative (ACM) est active, avec un plancher à ${modLabel(floor)} ou plus bas.`,
          current: modulation ? modLabel(modulation) : 'non mesurée',
          proposed: `ACM, plancher ${modLabel(floor)}`,
          expected_gain: `Pendant ≈ ${minutesBelow(sensRef)} min de l’historique, le niveau était sous le seuil ${modLabel(refModulation)} : avec l’ACM la liaison reste établie à débit réduit au lieu de couper.`,
          evidence: [minEvidence, sensEvidence],
          precaution: 'Sans SNR ni modulation dans la source, le diagnostic repose sur les sensibilités du profil.',
          confidence: 'moyenne',
          team: 'Transmission (FH)',
        });
      } else if (rxMin < sensQpsk) {
        deepFade = true;
        add({
          kind: 'marge-bond',
          lever: 'puissance',
          goal: 'Rétablir la qualité',
          action:
            'Augmenter la marge du bond : l’évanouissement observé descend sous le seuil QPSK, l’ACM ne suffit pas. Options : puissance maximale avec ATPC, antenne plus grande, diversité, bande plus basse ou bond raccourci.',
          current: `minimum ${fmt(rxMin)} dBm`,
          proposed: `minimum ≥ ${fmt(sensQpsk)} dBm`,
          expected_gain: `≈ ${minutesBelow(sensQpsk)} min de coupure dans l’historique, à éviter ; il manque ${fmt(sensQpsk - rxMin)} dB au plus fort de l’évanouissement.`,
          evidence: [minEvidence, sensEvidence],
          precaution: 'Une seule tempête ne fait pas une statistique : à confirmer sur plusieurs mois avant de modifier le bond.',
          confidence: 'moyenne',
          team: 'Planification fréquences',
        });
      }
      notAssessable.push('SNR non mesuré : la modulation est évaluée à partir du niveau reçu et des sensibilités du profil.');
    } else {
      notAssessable.push('Modulation : ni SNR ni niveau reçu mesuré.');
    }

    // ---- Transmit power -----------------------------------------------------
    if (txNow !== null && txStart !== null && txNow <= txStart - TX_DROP_DB) {
      add({
        kind: 'puissance-retablir',
        lever: 'puissance',
        goal: 'Rétablir la qualité',
        action: `Vérifier la puissance émise configurée et la ramener à ${fmt(txStart)} dBm.`,
        current: `${fmt(txNow)} dBm`,
        proposed: `${fmt(txStart)} dBm`,
        expected_gain: `+${fmt(txStart - txNow)} dB sur le niveau reçu et le SNR.`,
        evidence: [`Puissance émise : ${fmt(txStart)} dBm au début de l’historique, ${fmt(txNow)} dBm à la fin.`],
        precaution: 'Si l’amplificateur ne tient plus la puissance, c’est une panne matérielle : voir l’action du Superviseur.',
        confidence: 'élevée',
        team: radioTeam,
      });
    }
    if (fh && margin !== null && sensNow !== null && refModulation) {
      // Margin with the modulation in use, or with the one proposed above
      const modForMargin = upshiftTo ?? refModulation;
      const sensUsed = tech ? sensitivityFor(tech, modForMargin) : sensNow;
      const clearMargin = Number((rxNow! - sensUsed).toFixed(1));
      const reducible = clearMargin - MIN_FADE_MARGIN_DB;
      const marginEvidence = `Niveau reçu récent ${fmt(rxNow!)} dBm, sensibilité ${modLabel(modForMargin)} ${fmt(sensUsed)} dBm${modulation ? '' : ' (modulation du profil)'} : marge ${fmt(clearMargin)} dB.`;
      if (deepFade) {
        // already covered by the hop margin proposal
      } else if (!degrading && !interfered && reducible >= ATPC_MIN_REDUCTION_DB) {
        add({
          kind: 'atpc',
          lever: 'puissance',
          goal: 'Réduire la puissance émise',
          action: 'Activer le contrôle automatique de puissance (ATPC) : puissance réduite par temps clair, remontée automatique pendant les évanouissements.',
          current: txNow !== null ? `${fmt(txNow)} dBm` : null,
          proposed: `jusqu’à −${fmt(Math.floor(reducible), 0)} dB par temps clair`,
          expected_gain: `Jusqu’à ${fmt(Math.floor(reducible), 0)} dB de puissance émise en moins en gardant ${MIN_FADE_MARGIN_DB} dB de marge : moins de brouillage pour les liaisons co-canal et moins de consommation.`,
          evidence: [marginEvidence, ...(upshiftTo ? [`Marge calculée après le passage proposé à ${modLabel(upshiftTo)}.`] : [])],
          precaution: 'Plage ATPC limitée par l’équipement ; vérifier que la puissance maximale reste disponible pendant la pluie.',
          confidence: basis === 'SNR mesuré' || modulation ? 'élevée' : 'moyenne',
          team: 'Transmission (FH)',
        });
      } else if (modulation !== null && clearMargin < MIN_FADE_MARGIN_DB - 2 && !interfered && !(txNow !== null && txStart !== null && txNow <= txStart - TX_DROP_DB)) {
        const increase = Math.ceil(MIN_FADE_MARGIN_DB - clearMargin);
        const misaligned = causes.has('desalignement') || causes.has('propagation');
        add({
          kind: 'puissance-hausse',
          lever: 'puissance',
          goal: 'Rétablir la qualité',
          action: `Augmenter la puissance émise de ${increase} dB${misaligned ? ' pour compenser en attendant l’intervention sur l’alignement' : ''}, dans la limite de la puissance maximale de l’équipement et de la licence.`,
          current: txNow !== null ? `${fmt(txNow)} dBm` : null,
          proposed: txNow !== null ? `${fmt(txNow + increase)} dBm` : `+${increase} dB`,
          expected_gain: `Marge ramenée de ${fmt(clearMargin)} à ${MIN_FADE_MARGIN_DB} dB.`,
          evidence: [marginEvidence],
          precaution: 'Plus de puissance augmente le brouillage vers les liaisons co-canal ; mesure temporaire si la cause est un désalignement.',
          confidence: 'moyenne',
          team: 'Transmission (FH)',
        });
      }
    } else if (!fh && margin !== null && interfered) {
      if (margin >= MIN_COVERAGE_MARGIN_DB) {
        const others = sup.interference.neighbours;
        add({
          kind: 'puissance-brouillage',
          lever: 'puissance',
          goal: 'Réduire le brouillage',
          action: `Réduire la puissance de la cellule par pas de 1 dB (ou augmenter le tilt électrique de 1°)${others.length > 0 ? `, en suivant le SNR de ${others.join(', ')}` : ''}.`,
          current: txNow !== null ? `${fmt(txNow)} dBm` : null,
          proposed: txNow !== null ? `${fmt(txNow - 1)} dBm, puis par pas de 1 dB` : '−1 dB par pas',
          expected_gain: `Moins de brouillage vers les cellules voisines ; la marge de couverture (${fmt(margin)} dB) permet de baisser sans perdre la bordure.`,
          evidence: [sup.interference.summary, `Niveau reçu de référence ${fmt(rxNow!)} dBm, sensibilité ${fmt(sensNow!)} dBm.`],
          precaution: `Arrêter si la marge de couverture passe sous ${MIN_COVERAGE_MARGIN_DB} dB ou si le SNR des voisines ne remonte pas (brouilleur externe).`,
          confidence: 'moyenne',
          team: 'Optimisation radio',
        });
      }
    } else if (!fh && margin !== null && margin < MIN_COVERAGE_MARGIN_DB && !(txNow !== null && txStart !== null && txNow <= txStart - TX_DROP_DB)) {
      add({
        kind: 'couverture',
        lever: 'puissance',
        goal: 'Rétablir la qualité',
        action: 'Augmenter la puissance de référence de la cellule ou réduire son tilt électrique pour renforcer la bordure.',
        current: `marge ${fmt(margin)} dB`,
        proposed: `marge ≥ ${MIN_COVERAGE_MARGIN_DB} dB`,
        expected_gain: `+${fmt(MIN_COVERAGE_MARGIN_DB - margin)} dB de marge pour le terminal de référence.`,
        evidence: [`Niveau reçu de référence ${fmt(rxNow!)} dBm, sensibilité ${fmt(sensNow!)} dBm.`],
        precaution: 'Vérifier l’effet sur les cellules voisines (chevauchement, brouillage).',
        confidence: 'moyenne',
        team: 'Optimisation radio',
      });
    }
    if (margin === null) notAssessable.push('Puissance : niveau reçu non mesuré ou technologie inconnue.');

    // ---- Beamforming ----------------------------------------------------------
    if (tech === 'nr_5g_3500') {
      if (interfered) {
        const others = sup.interference.neighbours;
        add({
          kind: 'faisceaux-brouillage',
          lever: 'beamforming',
          goal: 'Réduire le brouillage',
          action: `Restreindre les faisceaux (SSB/CSI-RS) orientés vers ${others.length > 0 ? others.join(', ') : 'la source du brouillage'} ou augmenter le tilt électrique des faisceaux concernés.`,
          current: null,
          proposed: null,
          expected_gain: 'Moins d’énergie rayonnée vers le site voisin, donc SNR plus élevé des deux côtés.',
          evidence: [sup.interference.summary],
          precaution: 'Suppose une antenne active (AAU massive MIMO) ; valider sur les compteurs par faisceau du constructeur.',
          confidence: sup.interference.state === 'inter_sites' ? 'moyenne' : 'faible',
          team: 'Optimisation radio',
        });
      }
      if (sup.congestion.state === 'congestionne' || sup.congestion.state === 'risque') {
        add({
          kind: 'mu-mimo',
          lever: 'beamforming',
          goal: 'Augmenter la capacité',
          action: 'Activer ou étendre le MU-MIMO : plusieurs utilisateurs servis sur les mêmes ressources par des faisceaux distincts.',
          current: null,
          proposed: null,
          expected_gain: 'Capacité accrue sans spectre supplémentaire ; gain non chiffrable sans mesure par faisceau (dépend de la répartition des utilisateurs).',
          evidence: [sup.congestion.summary],
          precaution: 'Suppose une antenne active (AAU massive MIMO) et des terminaux compatibles.',
          confidence: 'faible',
          team: 'Optimisation radio',
        });
      }
    } else if (tech === 'mmwave_60ghz') {
      if (causes.has('desalignement')) {
        add({
          kind: 'faisceau-alignement',
          lever: 'beamforming',
          goal: 'Rétablir la qualité',
          action: 'Relancer l’alignement automatique du faisceau (beam steering), si l’équipement le permet, avant une intervention sur site.',
          current: null,
          proposed: null,
          expected_gain: 'Récupère la perte de niveau due au dépointage sans déplacement.',
          evidence: sup.causes.find((c) => c.id === 'desalignement')?.evidence ?? [],
          precaution: 'Sans orientation électronique du faisceau, réaligner l’antenne sur site.',
          confidence: 'faible',
          team: 'Transmission (FH)',
        });
      }
    } else if (tech) {
      notAssessable.push('Beamforming : sans objet pour cette technologie (antenne passive ou faisceau fixe).');
    }

    // ---- Radio resources ------------------------------------------------------
    if (sup.congestion.state === 'congestionne' || sup.congestion.state === 'risque') {
      if (!fh) {
        const here = positions.get(k);
        const candidates = here
          ? [...supervised.entries()]
              .filter(([kb, nb]) => kb !== k && nb.system === 'acces_radio' && positions.has(kb))
              .map(([kb, nb]) => ({ nb, km: haversineKm(here, positions.get(kb)!) }))
              .filter(
                ({ nb, km }) =>
                  km <= radiusKm &&
                  nb.congestion.load_pct !== null &&
                  nb.congestion.load_pct < OFFLOAD_MAX_LOAD * 100 &&
                  nb.degradation.state !== 'en_panne' &&
                  nb.degradation.state !== 'degradation' &&
                  nb.interference.state !== 'inter_sites' &&
                  nb.interference.state !== 'suspecte'
              )
              .sort((a, b) => a.nb.congestion.load_pct! - b.nb.congestion.load_pct!)
              .slice(0, 3)
          : [];
        if (candidates.length > 0) {
          const list = candidates.map((c) => `${c.nb.node_id} (${fmt(c.nb.congestion.load_pct!, 0)} %, ${fmt(c.km)} km)`);
          add({
            kind: 'delestage',
            lever: 'ressources',
            goal: 'Augmenter la capacité',
            action: `Délester une partie du trafic vers ${list.join(', ')} : ajuster les offsets de mobilité (CIO) ou l’équilibrage de charge.`,
            current: loadPct !== null ? `charge ${fmt(loadPct, 0)} %` : null,
            proposed: `charge < ${fmt(thresholds.util_risk * 100, 0)} %`,
            expected_gain: 'Charge ramenée sous le seuil de risque sans ajout de matériel, si les zones de couverture se recouvrent.',
            evidence: [sup.congestion.summary, `Cellules voisines (≤ ${radiusKm} km) chargées à moins de ${fmt(OFFLOAD_MAX_LOAD * 100, 0)} %, sans dégradation ni brouillage.`],
            precaution: 'Suivre la charge et la qualité des cellules qui reçoivent le trafic.',
            confidence: 'élevée',
            team: 'Optimisation radio',
          });
        } else {
          add({
            kind: 'porteuse',
            lever: 'ressources',
            goal: 'Augmenter la capacité',
            action: 'Ajouter une porteuse ou étendre la bande de la cellule : aucune cellule voisine mesurée ne peut prendre le trafic.',
            current: loadPct !== null ? `charge ${fmt(loadPct, 0)} %` : null,
            proposed: null,
            expected_gain: 'Capacité de la cellule augmentée en proportion de la bande ajoutée.',
            evidence: [
              sup.congestion.summary,
              here ? `Aucune cellule voisine (≤ ${radiusKm} km) chargée à moins de ${fmt(OFFLOAD_MAX_LOAD * 100, 0)} %.` : 'Position du site inconnue : voisines non recherchées.',
            ],
            precaution: 'Demande du spectre et souvent du matériel : à planifier.',
            confidence: 'moyenne',
            team: 'Planification fréquences',
          });
        }
      } else if (!upshiftTo) {
        const bw = isMeasured(last, 'bandwidth_mhz') && last.bandwidth_mhz ? last.bandwidth_mhz : null;
        add({
          kind: 'canal',
          lever: 'ressources',
          goal: 'Augmenter la capacité',
          action: `Élargir le canal${bw ? ` (${bw} → ${bw * 2} MHz)` : ''} ou agréger un second canal (2+0), si le plan de fréquences et la licence le permettent.`,
          current: bw ? `${bw} MHz` : null,
          proposed: bw ? `${bw * 2} MHz` : null,
          expected_gain: 'Capacité doublée pour un canal deux fois plus large, à modulation égale (marge réduite de 3 dB).',
          evidence: [sup.congestion.summary, 'Le SNR ne permet pas de monter en modulation.'],
          precaution: 'Nouvelle attribution de fréquence à demander ; la sensibilité baisse de 3 dB quand la bande double.',
          confidence: 'moyenne',
          team: 'Planification fréquences',
        });
      }
    } else if (sup.congestion.state === 'non_mesure') {
      notAssessable.push('Ressources radio : débit non mesuré, charge inconnue.');
    }
    if (sup.interference.state === 'inter_sites') {
      add({
        kind: 'canal-brouillage',
        lever: 'ressources',
        goal: 'Réduire le brouillage',
        action: `Réattribuer le canal ou la porteuse en coordination avec ${sup.interference.neighbours.join(', ')}${fh ? ' (ou changer de polarisation)' : ' ; vérifier aussi les PCI et la liste de voisinage'}.`,
        current: null,
        proposed: null,
        expected_gain: 'Supprime le brouillage co-canal entre ces sites si un canal libre existe.',
        evidence: [sup.interference.summary],
        precaution: 'Contrôler le nouveau plan de fréquences sur tous les sites voisins avant de l’appliquer.',
        confidence: 'moyenne',
        team: 'Planification fréquences',
      });
    }

    // Most urgent goal first; within a goal, the best-founded proposal first
    const CONF = { élevée: 0, moyenne: 1, faible: 2 } as const;
    recs.sort((a, b) => GOAL_ORDER[a.goal] - GOAL_ORDER[b.goal] || CONF[a.confidence] - CONF[b.confidence]);
    nodes.push({
      node_id: sup.node_id,
      system,
      tech_label: sup.tech_label,
      kpis: {
        modulation,
        snr_low_db: snrLow,
        rx_dbm: rxNow,
        rx_margin_db: margin,
        tx_dbm: txNow,
        load_pct: loadPct,
        ber,
        latency_ms: latency,
      },
      supported_modulation: supported,
      modulation_basis: basis,
      issues,
      recommendations: recs,
      not_assessable: notAssessable,
    });
  }

  // Most urgent goal first, then the supervisor's ranking
  const rank = new Map(input.supervision.nodes.map((n: SupervisedNode) => [key(n.node_id), n.priority.rank]));
  const bestGoal = (n: QosNode) => Math.min(99, ...n.recommendations.map((r) => GOAL_ORDER[r.goal]));
  nodes.sort(
    (a, b) =>
      bestGoal(a) - bestGoal(b) ||
      (rank.get(key(a.node_id)) ?? 0) - (rank.get(key(b.node_id)) ?? 0) ||
      a.node_id.localeCompare(b.node_id)
  );

  const all = nodes.flatMap((n) => n.recommendations);
  const byLever: Record<QosLever, number> = { modulation: 0, puissance: 0, beamforming: 0, ressources: 0 };
  for (const r of all) byLever[r.lever]++;

  const notes: string[] = [
    'Propositions de réglage avec leurs preuves et le gain attendu. L’équipe Télécom valide ou rejette chacune ; la plateforme n’envoie rien aux équipements : une proposition validée s’applique sur le gestionnaire du constructeur.',
    `Modulation : une modulation est gardée tant que son BER reste sous le seuil de risque (${targetBer.toExponential(0)}) ; seuils de SNR calculés en canal AWGN sans codage (modèle de l’application, prudent : avec le codage, les seuils réels sont plus bas). Montée seulement avec ${UPSHIFT_MARGIN_DB} dB de marge au-dessus du seuil, sur le SNR bas de la fenêtre récente (10ᵉ centile, 2 h).`,
    `Puissance : l’ATPC est proposé quand la marge par temps clair dépasse ${MIN_FADE_MARGIN_DB + ATPC_MIN_REDUCTION_DB} dB (${MIN_FADE_MARGIN_DB} dB gardés) ; une cellule brouillée ne baisse sa puissance que si sa marge de couverture reste ≥ ${MIN_COVERAGE_MARGIN_DB} dB.`,
    'Beamforming : propositions pour les cellules 5G (antenne active supposée) et les liaisons mmWave ; aucune mesure par faisceau n’est disponible, la confiance est donc faible à moyenne.',
    `Ressources : délestage vers les cellules voisines (≤ ${radiusKm} km) chargées à moins de ${fmt(OFFLOAD_MAX_LOAD * 100, 0)} % ; sinon porteuse ou canal supplémentaire.`,
  ];
  if (skippedFailed > 0) {
    notes.push(`${skippedFailed} équipement(s) en panne exclus de l’optimisation : il faut d’abord rétablir le service (voir Superviseur).`);
  }

  return {
    generated_at: new Date().toISOString(),
    source_name: input.sourceName,
    target_ber: targetBer,
    upshift_margin_db: UPSHIFT_MARGIN_DB,
    modulation_thresholds: ORDERS.map((m) => ({ modulation: m, snr_db: req(m) })),
    counts: {
      nodes: nodes.length,
      with_recommendations: nodes.filter((n) => n.recommendations.length > 0).length,
      recommendations: all.length,
      by_lever: byLever,
      validated: all.filter((r) => r.decision?.status === 'validée').length,
      rejected: all.filter((r) => r.decision?.status === 'rejetée').length,
      skipped_failed: skippedFailed,
    },
    notes,
    nodes,
  };
}
