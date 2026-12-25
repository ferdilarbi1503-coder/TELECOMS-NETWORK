import { formatHorizon } from '../../shared/horizon.js';
import type {
  Agent1Result,
  Agent2Result,
  Agent3Result,
  AnomalyThresholds,
  DataOrigin,
  HealthLevel,
  MetricDelta,
  NodeAnomalyAssessment,
  Priority,
  UncertaintyStatus,
  UsualMetric,
} from '../../shared/types.js';
import { clip } from '../rng.js';
import { systemOf } from './equipmentDetection.js';
import { rxFloorDbm } from './theoreticalSimAgent.js';

export const DEFAULT_ANOMALY_THRESHOLDS: AnomalyThresholds = {
  // Same drops as the alarms derived from the levels (minor ≥ 10 dB, major ≥ 20 dB)
  rx_delta_risk_db: -10,
  rx_delta_critique_db: -20,
  tx_delta_risk_db: -1.5,
  tx_delta_critique_db: -3.5,
  snr_delta_risk_db: -3,
  snr_delta_critique_db: -6,
  snr_abs_risk_db: 18,
  snr_abs_critique_db: 15,
  util_risk: 0.78,
  util_critique: 0.92,
  ber_risk: 1e-5,
  ber_critique: 1e-4,
  latency_risk_ms: 18,
  latency_critique_ms: 32,
  min_samples_for_categorical: 5,
};

function sanitizeThresholds(custom?: Partial<AnomalyThresholds>): AnomalyThresholds {
  const merged: AnomalyThresholds = {
    ...DEFAULT_ANOMALY_THRESHOLDS,
    ...custom,
  };
  const num = (v: number, fallback: number, min: number, max: number) =>
    Number.isFinite(v) ? clip(v, min, max) : fallback;

  const rxRisk = num(merged.rx_delta_risk_db, -10, -30, -0.5);
  const rxCrit = Math.min(rxRisk - 0.5, num(merged.rx_delta_critique_db, -20, -50, -1));
  const txRisk = num(merged.tx_delta_risk_db, -1.5, -15, -0.2);
  const txCrit = Math.min(txRisk - 0.5, num(merged.tx_delta_critique_db, -3.5, -20, -0.5));
  const snrRisk = num(merged.snr_delta_risk_db, -3, -20, -0.5);
  const snrCrit = Math.min(snrRisk - 0.5, num(merged.snr_delta_critique_db, -6, -30, -1));
  const snrAbsRisk = num(merged.snr_abs_risk_db, 18, 5, 35);
  const snrAbsCrit = Math.min(snrAbsRisk - 1, num(merged.snr_abs_critique_db, 15, 0, 32));
  const utilRisk = num(merged.util_risk, 0.78, 0.4, 0.94);
  const utilCrit = Math.max(utilRisk + 0.03, num(merged.util_critique, 0.92, 0.5, 0.99));
  const berRisk = num(merged.ber_risk, 1e-5, 1e-9, 1e-2);
  const berCrit = Math.max(berRisk * 2, num(merged.ber_critique, 1e-4, 1e-8, 0.1));
  const latRisk = num(merged.latency_risk_ms, 18, 2, 200);
  const latCrit = Math.max(latRisk + 2, num(merged.latency_critique_ms, 32, 4, 500));
  const minSamples = Math.round(num(merged.min_samples_for_categorical, 5, 1, 50));

  return {
    rx_delta_risk_db: Number(rxRisk.toFixed(2)),
    rx_delta_critique_db: Number(rxCrit.toFixed(2)),
    tx_delta_risk_db: Number(txRisk.toFixed(2)),
    tx_delta_critique_db: Number(txCrit.toFixed(2)),
    snr_delta_risk_db: Number(snrRisk.toFixed(2)),
    snr_delta_critique_db: Number(snrCrit.toFixed(2)),
    snr_abs_risk_db: Number(snrAbsRisk.toFixed(1)),
    snr_abs_critique_db: Number(snrAbsCrit.toFixed(1)),
    util_risk: Number(utilRisk.toFixed(3)),
    util_critique: Number(utilCrit.toFixed(3)),
    ber_risk: Number(berRisk.toExponential(1)),
    ber_critique: Number(berCrit.toExponential(1)),
    latency_risk_ms: Number(latRisk.toFixed(1)),
    latency_critique_ms: Number(latCrit.toFixed(1)),
    min_samples_for_categorical: minSamples,
  };
}

const METRIC_LABELS: Record<string, string> = {
  rx_power_dbm: 'niveau reçu',
  tx_power_dbm: 'puissance émise',
  snr_db: 'SNR',
  throughput_mbps: 'débit',
  ber: 'BER',
  latency_ms: 'latence',
  packet_loss_pct: 'perte de paquets',
  temperature_c: 'température',
};

function worstLevel(a: HealthLevel, b: HealthLevel): HealthLevel {
  const rank: Record<HealthLevel, number> = { normal: 0, risk: 1, critique: 2 };
  return rank[a] >= rank[b] ? a : b;
}

function levelToPriority(level: HealthLevel): Priority {
  if (level === 'critique') return 'critical';
  if (level === 'risk') return 'high';
  return 'low';
}

/**
 * Each measurement is compared with the equipment's own usual value. The link budget only serves
 * as a reference for the synthetic set, whose parameters are all known: on real equipment the
 * nominal power and the antenna gains are preset defaults, and comparing with them would flag
 * healthy links.
 */
export function runAnomalyDetectionAgent(
  agent1: Agent1Result,
  agent2: Agent2Result,
  customThresholds?: Partial<AnomalyThresholds>
): Agent3Result {
  const th = sanitizeThresholds(customThresholds);
  const theoMap = new Map(agent2.per_node.map((t) => [t.node_id, t]));
  const assessments: NodeAnomalyAssessment[] = [];

  for (const node of agent1.nodes) {
    const theo = theoMap.get(node.node_id) ?? agent2.active_simulation;
    const m = node.latest_entry;
    const missing = new Set(m.missing_fields ?? []);
    const lastPredIdx = node.predicted_throughput_mbps.length - 1;
    const pThr = node.predicted_throughput_mbps[lastPredIdx] ?? m.throughput_mbps;
    const pRx = node.predicted_rx_dbm[lastPredIdx] ?? m.rx_power_dbm;
    const pSnr = node.predicted_snr_db[lastPredIdx] ?? m.snr_db;
    const pLat = node.predicted_latency_ms[lastPredIdx] ?? m.latency_ms;

    const originFor = (field: string): DataOrigin =>
      missing.has(field) ? 'imputed_default' : 'measured_log';

    const synthetic = agent1.origin === 'sample_synthetic';
    const basis: MetricDelta['reference_basis'] = synthetic ? 'theorique' : 'habituel';
    const ref = (metric: UsualMetric, budget: number): number | null => (synthetic ? budget : (node.usual?.[metric] ?? null));
    const minus = (value: number, reference: number | null) => (reference === null ? 0 : value - reference);
    const refs: Record<UsualMetric, number | null> = {
      rx_power_dbm: ref('rx_power_dbm', theo.theoretical_rx_dbm),
      tx_power_dbm: ref('tx_power_dbm', theo.expected_tx_dbm),
      snr_db: ref('snr_db', theo.theoretical_snr_db),
      throughput_mbps: ref('throughput_mbps', Number(Math.min(theo.effective_capacity_mbps, m.capacity_mbps).toFixed(m.capacity_mbps < 10 ? 5 : 1))),
      ber: ref('ber', theo.theoretical_ber),
      latency_ms: ref('latency_ms', theo.theoretical_latency_ms),
    };
    const comparable = (Object.keys(refs) as UsualMetric[]).some((k) => !missing.has(k) && refs[k] !== null);
    const against = synthetic ? 'au bilan théorique' : 'au niveau habituel';

    // Uncertainty evaluation: avoid categorical alerts on insufficient/imputed data
    const uncertaintyReasons: string[] = [];
    if (node.sample_count < th.min_samples_for_categorical) {
      uncertaintyReasons.push(
        `Historique insuffisant (${node.sample_count} échantillon(s) < minimum ${th.min_samples_for_categorical} requis pour un verdict catégorique).`
      );
    }
    if (!comparable) {
      uncertaintyReasons.push(
        'Niveau habituel inconnu (il faut environ 6 h de mesures) : seuls les seuils fixes sont vérifiés.'
      );
    }
    const criticalMissing = node.missing_critical_fields ?? [];
    if (criticalMissing.length > 0) {
      uncertaintyReasons.push(
        `Non mesuré par la source, donc non vérifié : ${criticalMissing.map((f) => METRIC_LABELS[f] ?? f).join(', ')}.`
      );
    }
    if (node.rx_forecast_basis === 'tendance') {
      uncertaintyReasons.push(
        'La prévision du niveau reçu prolonge la tendance récente en ligne droite : ce n’est pas un modèle appris.'
      );
    }

    const uncertaintyStatus: UncertaintyStatus =
      node.sample_count < th.min_samples_for_categorical || !comparable
        ? 'insuffisant'
        : criticalMissing.length > 0
          ? 'partiel'
          : 'suffisant';

    // 1. Rx Power delta (dB)
    const rxMissing = missing.has('rx_power_dbm');
    const rxFloor = rxFloorDbm(node.tech_type, m.modulation);
    const rxDelta = minus(m.rx_power_dbm, refs.rx_power_dbm);
    const rxStatus: HealthLevel = rxMissing
      ? 'normal'
      : rxDelta <= th.rx_delta_critique_db || m.rx_power_dbm <= rxFloor
        ? 'critique'
        : rxDelta <= th.rx_delta_risk_db || pRx <= rxFloor || minus(pRx, refs.rx_power_dbm) <= th.rx_delta_risk_db
          ? 'risk'
          : 'normal';

    // 2. Tx Power delta (dB)
    const txMissing = missing.has('tx_power_dbm');
    const txDelta = minus(m.tx_power_dbm, refs.tx_power_dbm);
    // On a real link, less power with a normal received level is an adjustment (ATPC), not a fault
    const txAdjusted = !synthetic && !rxMissing && rxDelta > th.tx_delta_risk_db;
    const txStatus: HealthLevel = txMissing || txAdjusted
      ? 'normal'
      : txDelta <= th.tx_delta_critique_db
        ? 'critique'
        : txDelta <= th.tx_delta_risk_db
          ? 'risk'
          : 'normal';

    // 3. SNR / SINR delta (dB)
    const snrMissing = missing.has('snr_db');
    const snrDelta = minus(m.snr_db, refs.snr_db);
    const snrStatus: HealthLevel = snrMissing
      ? 'normal'
      : snrDelta <= th.snr_delta_critique_db || m.snr_db < th.snr_abs_critique_db
        ? 'critique'
        : snrDelta <= th.snr_delta_risk_db || pSnr < th.snr_abs_risk_db
          ? 'risk'
          : 'normal';

    // 4. Throughput: judged on the load; the gap to the reference is shown only
    const thrMissing = missing.has('throughput_mbps');
    const util = m.throughput_mbps / Math.max(m.capacity_mbps, 1e-6);
    const thrDelta = minus(m.throughput_mbps, refs.throughput_mbps);
    const thrGapPct = (thrDelta / Math.max(refs.throughput_mbps ?? 1, 1e-6)) * 100;
    const thrStatus: HealthLevel = thrMissing
      ? 'normal'
      : util >= th.util_critique || pThr / Math.max(m.capacity_mbps, 1e-6) >= Math.min(0.98, th.util_critique + 0.03)
        ? 'critique'
        : util >= th.util_risk || pThr / Math.max(m.capacity_mbps, 1e-6) >= Math.min(0.95, th.util_risk + 0.07)
          ? 'risk'
          : 'normal';

    // 5. BER check (log scale vs threshold)
    const berMissing = missing.has('ber');
    const berStatus: HealthLevel = berMissing
      ? 'normal'
      : m.ber >= th.ber_critique
        ? 'critique'
        : m.ber >= th.ber_risk
          ? 'risk'
          : 'normal';

    // 6. Latency (with an absolute ms floor to protect sub-ms radio links)
    const latMissing = missing.has('latency_ms');
    const latDelta = minus(m.latency_ms, refs.latency_ms);
    const latRatio = refs.latency_ms === null ? 1 : m.latency_ms / Math.max(refs.latency_ms, 0.5);
    // Where the expected latency already exceeds the risk threshold (2G and TETRA data: 100 ms and more),
    // the absolute thresholds apply to the excess over it
    const narrowband = node.tech_type === 'gsm_900' || node.tech_type === 'tetra_400';
    const latExpected = Math.max(theo.theoretical_latency_ms, narrowband ? (refs.latency_ms ?? 0) : 0);
    const latBase = latExpected >= th.latency_risk_ms ? latExpected : 0;
    const latStatus: HealthLevel = latMissing
      ? 'normal'
      : m.latency_ms - latBase >= th.latency_critique_ms || (latDelta >= 15 && latRatio >= 3.0)
        ? 'critique'
        : m.latency_ms - latBase >= th.latency_risk_ms ||
            (latDelta >= 8 && latRatio >= 2.0) ||
            pLat - latBase >= th.latency_risk_ms + 7
          ? 'risk'
          : 'normal';

    const deltas: MetricDelta[] = [
      {
        metric: 'rx_power_dbm',
        label: 'Puissance reçue (Rx / RSL)',
        measured: m.rx_power_dbm,
        predicted: pRx,
        predicted_basis: node.rx_forecast_basis,
        reference: refs.rx_power_dbm,
        reference_basis: basis,
        measured_origin: originFor('rx_power_dbm'),
        delta: Number(rxDelta.toFixed(2)),
        delta_pct: null,
        unit: 'dBm',
        status: rxStatus,
        threshold_risk: `Δ ≤ ${th.rx_delta_risk_db} dB`,
        threshold_critique: `Δ ≤ ${th.rx_delta_critique_db} dB ou ≤ ${rxFloor} dBm`,
        rule_id: 'RULE-RX-01',
        insufficient_data: rxMissing,
      },
      {
        metric: 'tx_power_dbm',
        label: 'Puissance émise (Tx)',
        measured: m.tx_power_dbm,
        predicted: null,
        predicted_basis: null,
        reference: refs.tx_power_dbm,
        reference_basis: basis,
        measured_origin: originFor('tx_power_dbm'),
        delta: Number(txDelta.toFixed(2)),
        delta_pct: null,
        unit: 'dBm',
        status: txStatus,
        threshold_risk: `Δ ≤ ${th.tx_delta_risk_db} dB`,
        threshold_critique: `Δ ≤ ${th.tx_delta_critique_db} dB`,
        rule_id: 'RULE-TX-01',
        insufficient_data: txMissing,
      },
      {
        metric: 'snr_db',
        label: 'Qualité signal (SNR / SINR)',
        measured: m.snr_db,
        predicted: pSnr,
        predicted_basis: 'tendance',
        reference: refs.snr_db,
        reference_basis: basis,
        measured_origin: originFor('snr_db'),
        delta: Number(snrDelta.toFixed(2)),
        delta_pct: null,
        unit: 'dB',
        status: snrStatus,
        threshold_risk: `Δ ≤ ${th.snr_delta_risk_db} dB / <${th.snr_abs_risk_db} dB`,
        threshold_critique: `Δ ≤ ${th.snr_delta_critique_db} dB / <${th.snr_abs_critique_db} dB`,
        rule_id: 'RULE-SNR-01',
        insufficient_data: snrMissing,
      },
      {
        metric: 'throughput_mbps',
        label: 'Débit',
        measured: m.throughput_mbps,
        predicted: pThr,
        predicted_basis: agent1.training.trained ? 'modele' : 'tendance',
        reference: refs.throughput_mbps,
        reference_basis: basis,
        measured_origin: originFor('throughput_mbps'),
        delta: Number(thrDelta.toFixed(m.capacity_mbps < 10 ? 5 : 1)),
        delta_pct: Number(thrGapPct.toFixed(1)),
        unit: 'Mbps',
        status: thrStatus,
        threshold_risk: `Charge ≥ ${Math.round(th.util_risk * 100)}%`,
        threshold_critique: `Charge ≥ ${Math.round(th.util_critique * 100)}%`,
        rule_id: 'RULE-THR-01',
        insufficient_data: thrMissing,
      },
      {
        metric: 'ber',
        label: 'Taux d’erreur binaire (BER)',
        measured: m.ber,
        predicted: null,
        predicted_basis: null,
        reference: refs.ber,
        reference_basis: basis,
        measured_origin: originFor('ber'),
        delta: Number(
          (
            Math.log10(Math.max(m.ber, 1e-12)) -
            Math.log10(Math.max(refs.ber ?? m.ber, 1e-12))
          ).toFixed(2)
        ),
        delta_pct: null,
        unit: 'décades',
        status: berStatus,
        threshold_risk: `≥ ${th.ber_risk.toExponential(0)}`,
        threshold_critique: `≥ ${th.ber_critique.toExponential(0)}`,
        rule_id: 'RULE-BER-01',
        insufficient_data: berMissing,
      },
      {
        metric: 'latency_ms',
        label: 'Latence',
        measured: m.latency_ms,
        predicted: pLat,
        predicted_basis: 'tendance',
        reference: refs.latency_ms,
        reference_basis: basis,
        measured_origin: originFor('latency_ms'),
        delta: Number(latDelta.toFixed(2)),
        delta_pct: Number(((latDelta / Math.max(refs.latency_ms ?? 1, 0.5)) * 100).toFixed(1)),
        unit: 'ms',
        status: latStatus,
        threshold_risk: `≥ ${th.latency_risk_ms} ms ou (Δ≥8 ms & ×2)`,
        threshold_critique: `≥ ${th.latency_critique_ms} ms ou (Δ≥15 ms & ×3)`,
        rule_id: 'RULE-LAT-01',
        insufficient_data: latMissing,
      },
    ];

    // An imputed default is neither a measurement nor a base for a forecast
    for (const d of deltas) {
      if (!d.insufficient_data) {
        if (d.reference === null) d.reference_basis = d.delta = d.delta_pct = null;
        continue;
      }
      d.reference = d.reference_basis = null;
      d.measured = d.predicted = d.predicted_basis = d.delta = d.delta_pct = null;
    }

    let status: HealthLevel = 'normal';
    const anomalies: NodeAnomalyAssessment['anomalies'] = [];
    const rootCauses: string[] = [];
    const actions: NodeAnomalyAssessment['preventive_actions'] = [];

    for (const d of deltas) {
      if (!d.insufficient_data) status = worstLevel(status, d.status);
    }

    // Rule-based Telecom Root Cause Diagnosis (only on actually measured fields)
    const isAccess = systemOf(node.tech_type) === 'acces_radio';
    const radioUnit = isAccess ? 'RRU/AAU' : 'ODU';
    if (txStatus !== 'normal' && rxStatus !== 'normal') {
      rootCauses.push(
        isAccess
          ? 'Dégradation émetteur Tx (amplificateur de puissance de la RRU/AAU vieillissant, surchauffe ou ROS/VSWR élevé)'
          : 'Dégradation émetteur Tx (amplificateur HPA de l’ODU vieillissant ou surchauffe)'
      );
      anomalies.push({
        rule_id: 'RULE-TX-01',
        code: 'TX_PA_DROP',
        metric: 'tx_power_dbm',
        level: txStatus,
        data_basis: 'mixed',
        summary: `Puissance émise inférieure de ${Math.abs(txDelta).toFixed(1).replace('.', ',')} dB ${against}`,
        evidence: `Mesuré ${m.tx_power_dbm} dBm, référence ${refs.tx_power_dbm} dBm${missing.has('temperature_c') ? '' : ` (température ${m.temperature_c} °C)`}`,
      });
      actions.push({
        priority: levelToPriority(txStatus),
        action: `Inspecter / remplacer l’unité radio (${radioUnit}) sur ${node.node_id}, contrôler la température${isAccess ? ' et le ROS (VSWR) du feeder' : ''}.`,
        eta_before_failure_min: node.time_to_critical_min,
        expected_impact: 'Rétablit la puissance émise habituelle.',
      });
    } else if (rxStatus !== 'normal' && txStatus === 'normal') {
      const isDown = m.rx_power_dbm <= rxFloor;
      // Rain attenuation matters on microwave links only (negligible below 6 GHz)
      const isStorm = !isDown && !isAccess && node.rx_drift_db_per_h < -0.5;
      rootCauses.push(
        isDown
          ? 'Signal perdu : évanouissement profond, équipement distant arrêté ou panne radio'
          : isStorm
          ? 'Affaiblissement propagatif rapide (pluie intense ITU-R / fading multipath ou obstruction Fresnel)'
          : isAccess
            ? 'Perte sur le trajet RF : tilt ou azimut d’antenne modifié, connecteur ou jarretière RF dégradé, obstruction'
            : 'Désalignement d’antenne, perte connectique RF (guide d’onde, connecteur) ou obstruction de la zone de Fresnel'
      );
      anomalies.push({
        rule_id: 'RULE-RX-01',
        code: isDown ? 'RX_SIGNAL_LOST' : isStorm ? 'RAIN_FADE_RISK' : 'RX_PATH_LOSS',
        metric: 'rx_power_dbm',
        level: rxStatus,
        data_basis: 'mixed',
        summary: refs.rx_power_dbm === null
          ? `Niveau reçu ${m.rx_power_dbm} dBm, sous le seuil de coupure (${rxFloor} dBm)`
          : rxDelta <= th.rx_delta_risk_db || isDown
            ? `Niveau reçu inférieur de ${Math.abs(rxDelta).toFixed(1).replace('.', ',')} dB ${against}`
            : `Niveau reçu prévu à ${pRx.toFixed(1)} dBm dans ${formatHorizon(agent1.horizon_minutes)}`,
        evidence: `Mesuré ${m.rx_power_dbm} dBm, référence ${refs.rx_power_dbm ?? '—'} dBm (dérive ${node.rx_drift_db_per_h.toFixed(2)} dB/h)`,
      });
      actions.push({
        priority: levelToPriority(rxStatus),
        action: isAccess
          ? `Vérifier tilt/azimut d’antenne, connecteurs et ROS (VSWR) sur ${node.node_id}.`
          : isDown
            ? `Basculer le trafic de ${node.node_id} sur un chemin de secours s’il existe, puis contrôler les deux extrémités (ODU, alimentation).`
          : isStorm
            ? `Activer la modulation adaptative (ACM) et basculer le trafic critique sur un lien de secours.`
            : `Planifier une vérification du pointage d’antenne et des connecteurs RF sur ${node.node_id}.`,
        eta_before_failure_min: node.time_to_critical_min,
        expected_impact: isDown ? 'Rétablit le service.' : 'Garde la liaison en service pendant l’affaiblissement.',
      });
    }

    if (snrStatus !== 'normal' && rxStatus === 'normal') {
      rootCauses.push('Interférence co-canal / canal adjacent ou bruit thermique anormal (Rx nominal mais SNR dégradé)');
      anomalies.push({
        rule_id: 'RULE-SNR-01',
        code: 'CO_CHANNEL_INTERFERENCE',
        metric: 'snr_db',
        level: snrStatus,
        data_basis: 'mixed',
        summary: `SNR ${m.snr_db} dB${refs.snr_db === null ? '' : `, inférieur de ${Math.abs(snrDelta).toFixed(1).replace('.', ',')} dB ${against}`}, malgré un niveau reçu normal`,
        evidence: `Mesuré ${m.snr_db} dB, référence ${refs.snr_db ?? '—'} dB (prévu ${pSnr} dB)`,
      });
      actions.push({
        priority: levelToPriority(snrStatus),
        action: `Réallouer le canal fréquentiel / activer le filtrage ICIC sur ${node.node_id}.`,
        eta_before_failure_min: node.time_to_critical_min,
        expected_impact: 'Réduit le brouillage et le taux d’erreur.',
      });
    } else if (snrStatus !== 'normal' && rxStatus !== 'normal') {
      anomalies.push({
        rule_id: 'RULE-SNR-01',
        code: 'SNR_DEGRADATION',
        metric: 'snr_db',
        level: snrStatus,
        data_basis: 'mixed',
        summary: `Chute combinée du SNR (${m.snr_db} dB, prévu ${pSnr} dB)`,
        evidence: `Écart ${snrDelta.toFixed(1)} dB par rapport ${against} · dérive ${node.snr_drift_db_per_h.toFixed(2)} dB/h`,
      });
    }

    if (berStatus !== 'normal') {
      rootCauses.push('Dégradation de qualité binaire (BER au-dessus de la marge FEC préventive)');
      anomalies.push({
        rule_id: 'RULE-BER-01',
        code: 'BER_THRESHOLD_EXCEEDED',
        metric: 'ber',
        level: berStatus,
        data_basis: 'measured',
        summary: `BER mesuré ${m.ber.toExponential(2)} (seuil ${th.ber_risk.toExponential(0)})`,
        evidence: missing.has('packet_loss_pct') ? 'Perte de paquets non mesurée' : `Perte de paquets associée : ${m.packet_loss_pct.toFixed(2)} %`,
      });
      // Ensure a standalone action exists even when only BER crossed its threshold
      if (txStatus === 'normal' && rxStatus === 'normal' && snrStatus === 'normal') {
        actions.push({
          priority: levelToPriority(berStatus),
          action: `Vérifier les compteurs FEC/CRC, connecteurs et synchro horloge sur ${node.node_id}.`,
          eta_before_failure_min: node.time_to_critical_min,
          expected_impact: 'Isole les erreurs binaires résiduelles avant dégradation visible des paquets.',
        });
      }
    }

    if (thrStatus !== 'normal' || latStatus !== 'normal') {
      rootCauses.push('Congestion trafic proche du coude M/M/1 (saturation capacité / file d’attente)');
      anomalies.push({
        rule_id: thrStatus === 'critique' ? 'RULE-THR-01' : 'RULE-LAT-01',
        code: 'MM1_CONGESTION',
        metric: thrStatus === 'critique' ? 'throughput_mbps' : 'latency_ms',
        level: worstLevel(thrStatus, latStatus),
        data_basis: 'mixed',
        summary: `Charge ${(util * 100).toFixed(1)}% · Latence ${latMissing ? 'non mesurée' : `${m.latency_ms} ms`}`,
        evidence: `Prédiction à +${formatHorizon(agent1.horizon_minutes)} : ${pThr.toFixed(0)} Mbps / ${pLat.toFixed(1)} ms`,
      });
      actions.push({
        priority: levelToPriority(worstLevel(thrStatus, latStatus)),
        action: `Délestage / rééquilibrage MPLS et priorité au trafic critique sur ${node.node_id}.`,
        eta_before_failure_min: node.time_to_critical_min,
        expected_impact: 'Ramène la charge et la latence sous les seuils.',
      });
    }

    // Downgrade categorical claim message if telemetry is insufficient
    if (uncertaintyStatus === 'insuffisant') {
      rootCauses.unshift(
        'Confiance insuffisante : données trop rares ou incomplètes pour conclure de façon catégorique'
      );
      actions.unshift({
        priority: 'medium',
        action: `Collecter environ 6 h de mesures sur ${node.node_id} pour connaître son niveau habituel avant toute intervention lourde.`,
        eta_before_failure_min: null,
        expected_impact: 'Permet de lever l’incertitude et d’éviter une fausse alerte ou un faux négatif.',
      });
    }

    if (actions.length === 0) {
      actions.push({
        priority: 'low',
        action: `Maintenir la surveillance nominale sur ${node.node_id}.`,
        eta_before_failure_min: null,
        expected_impact: 'Aucun écart anormal détecté.',
      });
    }

    // Severity score 0..100 (only penalizes measured fields): a drop at the critical threshold counts 70
    const share = (delta: number, critical: number) => Math.max(0, delta / critical) * 70;
    const score = clip(
      (rxMissing ? 0 : m.rx_power_dbm <= rxFloor ? 100 : share(rxDelta, th.rx_delta_critique_db)) +
        (txMissing || txAdjusted ? 0 : share(txDelta, th.tx_delta_critique_db)) +
        (snrMissing ? 0 : share(snrDelta, th.snr_delta_critique_db)) +
        (!thrMissing && util > 0.7 ? (util - 0.7) * 110 : 0) +
        (!berMissing ? (m.ber >= th.ber_critique ? 28 : m.ber >= th.ber_risk ? 14 : 0) : 0) +
        (!latMissing && latRatio > 1.8 ? Math.min(20, (latRatio - 1.8) * 10) : 0),
      0,
      100
    );

    assessments.push({
      node_id: node.node_id,
      link_id: `LINK-${node.node_id}`,
      tech_preset: node.tech_type,
      status,
      uncertainty_status: uncertaintyStatus,
      uncertainty_reasons: uncertaintyReasons,
      severity_score: Number(score.toFixed(1)),
      deltas,
      root_causes:
        rootCauses.length > 0
          ? rootCauses
          : [synthetic ? 'Fonctionnement conforme au bilan théorique' : 'Fonctionnement habituel'],
      anomalies,
      preventive_actions: actions,
      time_to_critical_min: node.time_to_critical_min,
    });
  }

  // Sort most critical first (and uncertain observations above normal when tied)
  const rank: Record<HealthLevel, number> = { critique: 0, risk: 1, normal: 2 };
  const uncRank: Record<UncertaintyStatus, number> = { insuffisant: 0, partiel: 1, suffisant: 2 };
  assessments.sort(
    (a, b) =>
      rank[a.status] - rank[b.status] ||
      uncRank[a.uncertainty_status] - uncRank[b.uncertainty_status] ||
      b.severity_score - a.severity_score
  );

  const counts = {
    normal: assessments.filter((a) => a.status === 'normal').length,
    risk: assessments.filter((a) => a.status === 'risk').length,
    critique: assessments.filter((a) => a.status === 'critique').length,
    uncertain: assessments.filter((a) => a.uncertainty_status === 'insuffisant').length,
    total: assessments.length,
  };

  const globalStatus: HealthLevel =
    counts.critique > 0 ? 'critique' : counts.risk > 0 ? 'risk' : 'normal';

  const avgSeverity =
    assessments.reduce((acc, a) => acc + a.severity_score, 0) / Math.max(assessments.length, 1);

  const topActions = assessments
    .filter((a) => a.status !== 'normal' || a.uncertainty_status === 'insuffisant')
    .flatMap((a) =>
      a.preventive_actions.map((act) => ({
        node_id: a.node_id,
        status: a.status,
        priority: act.priority,
        action: act.action,
        eta_before_failure_min: act.eta_before_failure_min,
      }))
    )
    .slice(0, 12);

  return {
    evaluated_at: new Date().toISOString(),
    global_status: globalStatus,
    thresholds_used: th,
    counts,
    avg_severity_score: Number(avgSeverity.toFixed(1)),
    active_anomalies_count: assessments.reduce((acc, a) => acc + a.anomalies.length, 0),
    assessments,
    top_actions: topActions,
  };
}
