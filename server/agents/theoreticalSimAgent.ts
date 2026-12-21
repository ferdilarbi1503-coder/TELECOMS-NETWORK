import type {
  Agent1Result,
  Agent2Result,
  FormulaDerivation,
  ModulationOrder,
  TechPresetId,
  TheoreticalNodeResult,
  TheoreticalParams,
} from '../../shared/types.js';
import { clip } from '../rng.js';

export const TECH_PRESETS: Record<TechPresetId, TheoreticalParams> = {
  microwave_18ghz: {
    tech_preset: 'microwave_18ghz',
    frequency_ghz: 18,
    distance_km: 10,
    bandwidth_mhz: 56,
    tx_power_dbm: 24,
    tx_gain_dbi: 38,
    rx_gain_dbi: 38,
    tx_loss_db: 2,
    rx_loss_db: 2,
    misc_loss_db: 1.5,
    noise_figure_db: 6,
    rain_rate_mmh: 12,
    fiber_attenuation_db_per_km: 0,
    modulation: 256,
    rx_sensitivity_dbm: -64,
    spectral_efficiency_overhead: 0.78,
    utilization_rho: 0.58,
    packet_size_bytes: 1500,
    num_channels: 8,
  },
  fiber_dwdm: {
    tech_preset: 'fiber_dwdm',
    frequency_ghz: 193100, // 1550 nm C-band
    distance_km: 40,
    bandwidth_mhz: 100,
    tx_power_dbm: 3,
    tx_gain_dbi: 0,
    rx_gain_dbi: 0,
    tx_loss_db: 1.2,
    rx_loss_db: 1.2,
    misc_loss_db: 1.0,
    noise_figure_db: 5.5,
    rain_rate_mmh: 0,
    fiber_attenuation_db_per_km: 0.22,
    modulation: 64,
    rx_sensitivity_dbm: -24,
    spectral_efficiency_overhead: 0.88,
    utilization_rho: 0.52,
    packet_size_bytes: 1500,
    num_channels: 16,
  },
  nr_5g_3500: {
    tech_preset: 'nr_5g_3500',
    frequency_ghz: 3.5,
    distance_km: 1.6,
    bandwidth_mhz: 100,
    tx_power_dbm: 43,
    tx_gain_dbi: 17,
    rx_gain_dbi: 2,
    tx_loss_db: 1.5,
    rx_loss_db: 1.5,
    misc_loss_db: 3.0,
    noise_figure_db: 7,
    rain_rate_mmh: 5,
    fiber_attenuation_db_per_km: 0,
    modulation: 256,
    rx_sensitivity_dbm: -88,
    spectral_efficiency_overhead: 0.75,
    utilization_rho: 0.65,
    packet_size_bytes: 1500,
    num_channels: 12,
  },
  mmwave_60ghz: {
    tech_preset: 'mmwave_60ghz',
    frequency_ghz: 60,
    distance_km: 0.7,
    bandwidth_mhz: 200,
    tx_power_dbm: 20,
    tx_gain_dbi: 40,
    rx_gain_dbi: 40,
    tx_loss_db: 2,
    rx_loss_db: 2,
    misc_loss_db: 2.0,
    noise_figure_db: 7,
    rain_rate_mmh: 8,
    fiber_attenuation_db_per_km: 0,
    modulation: 64,
    rx_sensitivity_dbm: -66,
    spectral_efficiency_overhead: 0.74,
    utilization_rho: 0.5,
    packet_size_bytes: 1500,
    num_channels: 10,
  },
};

/** Complementary error function approximation (Abramowitz & Stegun 7.1.26). */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t *
                              (-1.13520398 +
                                t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))))
    );
  return x >= 0 ? ans : 2 - ans;
}

/** Q(x) = 0.5 * erfc(x / sqrt(2)). */
function qFunc(x: number): number {
  return 0.5 * erfc(x / Math.SQRT2);
}

/** Theoretical M-QAM Bit Error Rate in AWGN channel. */
function computeMQamBer(ebN0Db: number, M: ModulationOrder): number {
  const k = Math.log2(M);
  const ebN0Lin = Math.pow(10, ebN0Db / 10);
  const arg = Math.sqrt(((3 * k) / (M - 1)) * ebN0Lin);
  const pb = (4 / k) * (1 - 1 / Math.sqrt(M)) * qFunc(arg);
  return clip(pb, 1e-12, 0.5);
}

/** Simplified ITU-R P.838 specific rain attenuation gamma_R = k * R^alpha (dB/km). */
function rainSpecificLossDbPerKm(freqGhz: number, rainRateMmh: number): number {
  if (rainRateMmh <= 0) return 0;
  let k = 0.0001;
  let alpha = 1.0;
  if (freqGhz >= 50) {
    k = 0.78;
    alpha = 0.75;
  } else if (freqGhz >= 15) {
    k = 0.075;
    alpha = 1.09;
  } else if (freqGhz >= 6) {
    k = 0.01;
    alpha = 1.2;
  } else {
    k = 0.0008;
    alpha = 1.0;
  }
  return k * Math.pow(rainRateMmh, alpha);
}

/** Atmospheric gas attenuation (ITU-R P.676 approx, notably O2 resonance at 60 GHz). */
function atmosphericLossDbPerKm(freqGhz: number): number {
  if (freqGhz >= 55 && freqGhz <= 65) return 11.5;
  if (freqGhz >= 15 && freqGhz <= 25) return 0.12;
  if (freqGhz >= 6) return 0.02;
  return 0.005;
}

/** Erlang-B blocking probability B(A, C). */
function erlangB(offeredErlangs: number, channels: number): number {
  const c = Math.max(1, Math.round(channels));
  let b = 1.0;
  for (let i = 1; i <= c; i++) {
    b = (offeredErlangs * b) / (i + offeredErlangs * b);
  }
  return clip(b, 0, 1);
}

export function computeTheoreticalLink(
  nodeId: string,
  params: TheoreticalParams,
  meta?: { inferredParameters?: string[]; missingParameters?: string[] }
): TheoreticalNodeResult {
  const isFiber = params.tech_preset === 'fiber_dwdm';
  const distKm = Math.max(0.05, params.distance_km);
  const bwMhz = Math.max(1, params.bandwidth_mhz);
  const bwHz = bwMhz * 1e6;
  const kBitsPerSymbol = Math.log2(params.modulation);

  let fsplDb = 0;
  let extraLossDb = 0;

  if (isFiber) {
    fsplDb = 0;
    const splicesAndConnectors = 1.5; // typical ODF + splice budget
    extraLossDb = distKm * params.fiber_attenuation_db_per_km + splicesAndConnectors;
  } else {
    fsplDb = 92.45 + 20 * Math.log10(distKm) + 20 * Math.log10(Math.max(params.frequency_ghz, 0.1));
    const gammaRain = rainSpecificLossDbPerKm(params.frequency_ghz, params.rain_rate_mmh);
    const gammaAtm = atmosphericLossDbPerKm(params.frequency_ghz);
    extraLossDb = (gammaRain + gammaAtm) * distKm;
  }

  const totalPathLossDb =
    params.tx_loss_db + params.rx_loss_db + params.misc_loss_db + fsplDb + extraLossDb;

  const theoreticalRxDbm =
    params.tx_power_dbm + params.tx_gain_dbi + params.rx_gain_dbi - totalPathLossDb;

  const fadeMarginDb = theoreticalRxDbm - params.rx_sensitivity_dbm;

  // Optical DWDM: OSNR referenced to a standard 0.1 nm (12.5 GHz) ITU-T G.694.1 window
  // against an equivalent multi-span EDFA ASE floor (-43.0 dBm/0.1nm + NF).
  // RF/Microwave/5G: thermal noise floor at T0 = 290 K (kB*T0 = -173.98 dBm/Hz).
  const opticalRefBwGhz = 12.5;
  const noiseFloorDbm = isFiber
    ? -43.0 + params.noise_figure_db
    : -174 + 10 * Math.log10(bwHz) + params.noise_figure_db;

  const theoreticalSnrDb = theoreticalRxDbm - noiseFloorDbm;
  const snrLin = Math.pow(10, theoreticalSnrDb / 10);

  // Shannon-Hartley capacity (1 MHz * bit/s/Hz = 1 Mbps)
  const shannonCapacityMbps = bwMhz * Math.log2(1 + Math.max(snrLin, 1e-6));
  const modulationMaxMbps = bwMhz * kBitsPerSymbol * params.spectral_efficiency_overhead;
  const effectiveCapacityMbps = Math.min(
    shannonCapacityMbps * params.spectral_efficiency_overhead,
    modulationMaxMbps
  );

  // Eb/N0 derived from SNR assuming Nyquist symbol rate Rs ≈ B
  const ebN0Db = theoreticalSnrDb - 10 * Math.log10(Math.max(kBitsPerSymbol, 1));
  const theoreticalBer = computeMQamBer(ebN0Db, params.modulation);

  // Delay: Propagation + M/M/1 queueing delay (bits / (Mbps * 1000) = ms)
  const speedMetersPerMs = isFiber ? 200_000 : 299_792;
  const propDelayMs = (distKm * 1000) / speedMetersPerMs;
  const saturationWarning = params.utilization_rho >= 0.985;
  const rho = clip(params.utilization_rho, 0.01, 0.985);
  const serviceTimeMs = (params.packet_size_bytes * 8) / Math.max(effectiveCapacityMbps * 1000, 1);
  const queuingDelayMs = serviceTimeMs * (rho / (1 - rho));
  const theoreticalLatencyMs = propDelayMs + serviceTimeMs + queuingDelayMs;

  // Erlang-B blocking probability
  const offeredTraffic = params.num_channels * rho;
  const blockingProb = erlangB(offeredTraffic, params.num_channels);

  // Availability estimate using fade margin (Vigants-Barnett simplified)
  const outageProb = isFiber
    ? blockingProb * 0.01 + (fadeMarginDb < 3 ? 0.02 : 0.0001)
    : Math.min(0.5, 0.05 * Math.pow(10, -fadeMarginDb / 10));
  const availabilityPct = clip((1 - outageProb) * 100, 50, 99.9999);

  const assumptions: string[] = [
    isFiber
      ? `Canal optique DWDM modélisé sur fibre G.652 (α=${params.fiber_attenuation_db_per_km} dB/km, épissures/ODF = 1,5 dB fixes) avec plancher ASE équivalent sur fenêtre de référence 0,1 nm (${opticalRefBwGhz} GHz).`
      : `Bruit thermique calculé à T₀ = 290 K (N₀ = −174 dBm/Hz + NF) avec pertes pluie ITU-R P.838 et gaz ITU-R P.676 simplifiées.`,
    'Capacité de Shannon-Hartley SISO idéale en canal AWGN (sans gain MIMO spatial, sans polarisation duale DWDM).',
    `Taux d’erreur binaire ${params.modulation}-QAM calculé en canal AWGN pur (sans fading sélectif ni gain FEC).`,
    'Hypothèse Nyquist (Rs ≈ B) pour la conversion SNR → Eb/N0.',
    'Latence modélisée par file M/M/1 (arrivées Poisson, taille de paquet fixe) et trafic Erlang-B estimé à A = N_canaux × ρ.',
  ];
  if (saturationWarning) {
    assumptions.push(
      'ALERTE SATURATION : ρ ≥ 0,985 ; en théorie M/M/1, la latence diverge vers l’infini (écrêtée numériquement à ρ=0,985).'
    );
  }

  const dimensionalChecks: TheoreticalNodeResult['dimensional_checks'] = [
    {
      name: 'Bilan de liaison (dBm / dBi / dB)',
      status: 'ok',
      detail: 'P_rx [dBm] = P_tx [dBm] + G_tx [dBi] + G_rx [dBi] − L_tot [dB] : cohérent.',
    },
    isFiber
      ? {
          name: 'OSNR optique (fenêtre 0,1 nm / 12,5 GHz)',
          status: 'warning',
          detail: `OSNR évalué dans la référence ITU-T ${opticalRefBwGhz} GHz alors que la bande utile électrique saisie est ${bwMhz} MHz (modèle équivalent, non spécifique à un plan EDFA réel).`,
        }
      : {
          name: 'FSPL & Bruit thermique (km, GHz, Hz)',
          status: 'ok',
          detail: `FSPL = 92,45 + 20·log10(d_km) + 20·log10(f_GHz) ; N = −174 + 10·log10(${bwHz.toExponential(1)} Hz) + NF.`,
        },
    {
      name: 'Capacité Shannon (MHz → Mbps)',
      status: 'ok',
      detail: `${bwMhz} MHz × log2(1 + SNR_lin) = ${shannonCapacityMbps.toFixed(1)} Mbps (1 MHz · bit/s/Hz = 1 Mbps).`,
    },
    {
      name: 'Latence M/M/1 (m, bits, Mbps → ms)',
      status: saturationWarning ? 'warning' : 'ok',
      detail: saturationWarning
        ? `ρ saisi = ${params.utilization_rho.toFixed(3)} ≥ 0,985 : régime instable écrêté.`
        : `d [m] / v [m/ms] + (${params.packet_size_bytes * 8} bits) / (${(effectiveCapacityMbps * 1000).toFixed(0)} bits/ms) = cohérent en ms.`,
    },
  ];

  const formulas: FormulaDerivation[] = [
    isFiber
      ? {
          id: 'path_loss',
          label: 'Affaiblissement Fibre Optique (ITU-T G.652)',
          formula: 'L_fibre = α · d + L_épissures + L_connecteurs',
          substitution: `${params.fiber_attenuation_db_per_km.toFixed(2)} × ${distKm.toFixed(1)} + 1.50`,
          result: extraLossDb.toFixed(2),
          unit: 'dB',
          note: 'Atténuation linéique en bande C (1550 nm) incluant 1,5 dB de raccordements.',
        }
      : {
          id: 'fspl',
          label: 'Perte en espace libre — Friis / ITU-R P.525',
          formula: 'FSPL = 92.45 + 20·log10(d_km) + 20·log10(f_GHz)',
          substitution: `92.45 + 20·log10(${distKm.toFixed(2)}) + 20·log10(${params.frequency_ghz.toFixed(2)})`,
          result: fsplDb.toFixed(2),
          unit: 'dB',
          note: `Pertes pluie/gaz ITU-R P.838/P.676 ajoutées : ${extraLossDb.toFixed(2)} dB`,
        },
    {
      id: 'link_budget',
      label: 'Bilan de liaison — Puissance reçue (RSL)',
      formula: 'P_rx = P_tx + G_tx + G_rx − L_pertes',
      substitution: `${params.tx_power_dbm.toFixed(1)} + ${params.tx_gain_dbi.toFixed(1)} + ${params.rx_gain_dbi.toFixed(1)} − ${totalPathLossDb.toFixed(2)}`,
      result: theoreticalRxDbm.toFixed(2),
      unit: 'dBm',
      note: `Marge au fading (Fade Margin) = ${fadeMarginDb.toFixed(2)} dB (seuil sensibilité ${params.rx_sensitivity_dbm} dBm).`,
    },
    {
      id: 'snr',
      label: isFiber
        ? 'OSNR optique équivalent (réf. 0,1 nm)'
        : 'Rapport Signal sur Bruit théorique (SNR)',
      formula: isFiber
        ? 'OSNR_0.1nm = P_rx − (N_ASE_0.1nm + NF)'
        : 'SNR = P_rx − (−174 + 10·log10(B_Hz) + NF)',
      substitution: `${theoreticalRxDbm.toFixed(2)} − (${noiseFloorDbm.toFixed(2)})`,
      result: theoreticalSnrDb.toFixed(2),
      unit: 'dB',
      note: isFiber
        ? `Plancher ASE équivalent (−43,0 dBm/0,1 nm + NF ${params.noise_figure_db.toFixed(1)} dB) sur fenêtre ${opticalRefBwGhz} GHz.`
        : `Bruit thermique à T₀=290 K sur B = ${bwMhz.toFixed(0)} MHz (${bwHz.toExponential(1)} Hz), NF = ${params.noise_figure_db.toFixed(1)} dB.`,
    },
    {
      id: 'shannon',
      label: 'Capacité théorique — Shannon-Hartley',
      formula: 'C = B · log2(1 + 10^(SNR/10))',
      substitution: `${bwMhz.toFixed(0)} · log2(1 + ${snrLin.toFixed(1)})`,
      result: shannonCapacityMbps.toFixed(1),
      unit: 'Mbps',
      note: `Débit utile effectif (${params.modulation}-QAM, η=${params.spectral_efficiency_overhead}) : ${effectiveCapacityMbps.toFixed(1)} Mbps.`,
    },
    {
      id: 'ber',
      label: `Taux d’erreur binaire — ${params.modulation}-QAM (AWGN)`,
      formula: 'P_b ≈ (4/k)·(1 − 1/√M)·Q(√(3k/(M−1)·Eb/N0))',
      substitution: `k=${kBitsPerSymbol}, M=${params.modulation}, Eb/N0=${ebN0Db.toFixed(2)} dB`,
      result: theoreticalBer.toExponential(2),
      unit: 'bit/bit',
      note: 'Seuil typique pré-FEC : 1e-3 ; cible opérateur post-FEC : < 1e-9.',
    },
    {
      id: 'mm1',
      label: 'Latence totale — Propagation + File M/M/1',
      formula: 'D = d/v + T_s + T_s·ρ/(1−ρ)',
      substitution: `${propDelayMs.toFixed(3)} + ${serviceTimeMs.toFixed(3)} + ${queuingDelayMs.toFixed(3)} (ρ=${rho.toFixed(2)})`,
      result: theoreticalLatencyMs.toFixed(2),
      unit: 'ms',
      note: `Probabilité de blocage Erlang-B (${params.num_channels} canaux) : ${(blockingProb * 100).toFixed(3)}%.`,
    },
  ];

  return {
    node_id: nodeId,
    origin: 'theoretical_simulation',
    tech_preset: params.tech_preset,
    params,
    fspl_db: Number(fsplDb.toFixed(2)),
    rain_or_fiber_loss_db: Number(extraLossDb.toFixed(2)),
    total_path_loss_db: Number(totalPathLossDb.toFixed(2)),
    expected_tx_dbm: Number(params.tx_power_dbm.toFixed(2)),
    theoretical_rx_dbm: Number(theoreticalRxDbm.toFixed(2)),
    fade_margin_db: Number(fadeMarginDb.toFixed(2)),
    noise_floor_dbm: Number(noiseFloorDbm.toFixed(2)),
    theoretical_snr_db: Number(theoreticalSnrDb.toFixed(2)),
    eb_n0_db: Number(ebN0Db.toFixed(2)),
    shannon_capacity_mbps: Number(shannonCapacityMbps.toFixed(2)),
    effective_capacity_mbps: Number(effectiveCapacityMbps.toFixed(2)),
    modulation_max_mbps: Number(modulationMaxMbps.toFixed(2)),
    theoretical_ber: Number(theoreticalBer.toExponential(2)),
    propagation_delay_ms: Number(propDelayMs.toFixed(3)),
    queuing_delay_ms: Number(queuingDelayMs.toFixed(3)),
    theoretical_latency_ms: Number(theoreticalLatencyMs.toFixed(2)),
    erlang_blocking_prob: Number(blockingProb.toFixed(5)),
    estimated_availability_pct: Number(availabilityPct.toFixed(4)),
    saturation_warning: saturationWarning,
    missing_parameters: meta?.missingParameters ?? [],
    inferred_parameters: meta?.inferredParameters ?? [],
    assumptions,
    dimensional_checks: dimensionalChecks,
    formulas,
  };
}

export function runTheoreticalSimAgent(
  customParams?: Partial<TheoreticalParams>,
  agent1?: Agent1Result | null
): Agent2Result {
  const presetId: TechPresetId = customParams?.tech_preset ?? 'microwave_18ghz';
  const base = TECH_PRESETS[presetId] ?? TECH_PRESETS.microwave_18ghz;
  const activeParams: TheoreticalParams = {
    ...base,
    ...customParams,
    tech_preset: presetId,
  };

  const activeSim = computeTheoreticalLink('SIM-REFERENCE', activeParams);

  const shannonCurve = Array.from({ length: 21 }, (_, i) => {
    const snrDb = i * 2;
    const c = activeParams.bandwidth_mhz * Math.log2(1 + Math.pow(10, snrDb / 10));
    const maxMod =
      activeParams.bandwidth_mhz *
      Math.log2(activeParams.modulation) *
      activeParams.spectral_efficiency_overhead;
    return {
      snr_db: snrDb,
      shannon_mbps: Number(c.toFixed(1)),
      effective_mbps: Number(Math.min(c * activeParams.spectral_efficiency_overhead, maxMod).toFixed(1)),
    };
  });

  const berCurve = Array.from({ length: 13 }, (_, i) => {
    const eb = i * 2;
    const ber = computeMQamBer(eb, activeParams.modulation);
    return {
      eb_n0_db: eb,
      log10_ber: Number(Math.log10(ber).toFixed(2)),
      ber: Number(ber.toExponential(2)),
    };
  });

  const latencyCurve = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.78, 0.85, 0.9, 0.94, 0.97].map(
    (rho) => {
      const s = computeTheoreticalLink('CURVE', { ...activeParams, utilization_rho: rho });
      return { rho, latency_ms: Number(s.theoretical_latency_ms.toFixed(2)) };
    }
  );

  const maxDist = activeParams.tech_preset === 'fiber_dwdm' ? 120 : activeParams.tech_preset === 'microwave_18ghz' ? 28 : 4;
  const rxDistCurve = Array.from({ length: 15 }, (_, i) => {
    const d = Number((((i + 1) / 15) * maxDist).toFixed(2));
    const s = computeTheoreticalLink('DIST', { ...activeParams, distance_km: d });
    return {
      distance_km: d,
      rx_dbm: s.theoretical_rx_dbm,
      sensitivity_dbm: activeParams.rx_sensitivity_dbm,
    };
  });

  const perNode: TheoreticalNodeResult[] = (agent1?.nodes ?? []).map((n) => {
    const preset = TECH_PRESETS[n.tech_type] ?? TECH_PRESETS.microwave_18ghz;
    const inferred: string[] = [];
    const missing: string[] = ['tx_gain_dbi', 'rx_gain_dbi', 'noise_figure_db', 'rain_rate_mmh'];
    if (n.latest_entry.distance_km === undefined) inferred.push(`distance_km (${preset.distance_km} km défaut)`);
    if (n.latest_entry.frequency_ghz === undefined) inferred.push(`frequency_ghz (${preset.frequency_ghz} GHz défaut)`);
    if (n.latest_entry.bandwidth_mhz === undefined) inferred.push(`bandwidth_mhz (${preset.bandwidth_mhz} MHz défaut)`);
    if (n.latest_entry.modulation === undefined) inferred.push(`modulation (${preset.modulation}-QAM défaut)`);

    const nodeParams: TheoreticalParams = {
      ...preset,
      distance_km: n.latest_entry.distance_km ?? preset.distance_km,
      frequency_ghz: n.latest_entry.frequency_ghz ?? preset.frequency_ghz,
      bandwidth_mhz: n.latest_entry.bandwidth_mhz ?? preset.bandwidth_mhz,
      modulation: n.latest_entry.modulation ?? preset.modulation,
      utilization_rho: clip(
        n.latest_entry.throughput_mbps / Math.max(n.latest_entry.capacity_mbps, 1),
        0.05,
        0.96
      ),
    };
    return computeTheoreticalLink(n.node_id, nodeParams, {
      inferredParameters: inferred,
      missingParameters: missing,
    });
  });

  return {
    origin: 'theoretical_simulation',
    generated_at: new Date().toISOString(),
    active_params: activeParams,
    active_simulation: activeSim,
    curves: {
      shannon_vs_snr: shannonCurve,
      ber_vs_ebn0: berCurve,
      latency_vs_rho: latencyCurve,
      rx_vs_distance: rxDistCurve,
    },
    per_node: perNode,
  };
}
