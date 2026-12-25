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
import { systemOf } from './equipmentDetection.js';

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
    modulation: 256,
    rx_sensitivity_dbm: -64,
    spectral_efficiency_overhead: 0.78,
    utilization_rho: 0.58,
    packet_size_bytes: 1500,
    num_channels: 8,
  },
  tetra_400: {
    // TETRA site (private mobile radio, 380-430 MHz), downlink to a handheld at the cell edge.
    // π/4-DQPSK, 25 kHz carrier, 4 time slots of 7.2 kbit/s each
    tech_preset: 'tetra_400',
    frequency_ghz: 0.39,
    distance_km: 3,
    bandwidth_mhz: 0.025,
    tx_power_dbm: 44,
    tx_gain_dbi: 10,
    rx_gain_dbi: 0,
    tx_loss_db: 2,
    rx_loss_db: 0,
    misc_loss_db: 3,
    noise_figure_db: 8,
    rain_rate_mmh: 0,
    modulation: 4,
    rx_sensitivity_dbm: -103, // ETSI EN 300 392-2 dynamic reference sensitivity of a mobile station
    spectral_efficiency_overhead: 0.576,
    utilization_rho: 0.6,
    packet_size_bytes: 140, // short data message
    num_channels: 4,
  },
  gsm_900: {
    // 2G macro cell, downlink to a handset at the cell edge (GMSK modelled as a 4-point constellation)
    tech_preset: 'gsm_900',
    frequency_ghz: 0.9,
    distance_km: 3,
    bandwidth_mhz: 0.2,
    tx_power_dbm: 43,
    tx_gain_dbi: 17,
    rx_gain_dbi: 0,
    tx_loss_db: 2,
    rx_loss_db: 0,
    misc_loss_db: 3,
    noise_figure_db: 8,
    rain_rate_mmh: 0,
    modulation: 4,
    rx_sensitivity_dbm: -102, // 3GPP TS 45.005 reference sensitivity of a mobile station
    spectral_efficiency_overhead: 0.5,
    utilization_rho: 0.6,
    packet_size_bytes: 1500,
    num_channels: 8,
  },
  umts_2100: {
    // 3G macro cell (HSPA), downlink to a mid-cell user; QPSK keeps the uncoded BER below 1e-6
    tech_preset: 'umts_2100',
    frequency_ghz: 2.1,
    distance_km: 1,
    bandwidth_mhz: 5,
    tx_power_dbm: 43,
    tx_gain_dbi: 18,
    rx_gain_dbi: 0,
    tx_loss_db: 2,
    rx_loss_db: 0,
    misc_loss_db: 3,
    noise_figure_db: 8,
    rain_rate_mmh: 0,
    modulation: 4,
    rx_sensitivity_dbm: -106.7, // 3GPP TS 25.101 UE reference sensitivity (band I)
    spectral_efficiency_overhead: 0.6,
    utilization_rho: 0.6,
    packet_size_bytes: 1500,
    num_channels: 4,
  },
  lte_1800: {
    // 4G macro cell, 20 MHz, downlink to a mid-cell user (16-QAM supported by the SNR)
    tech_preset: 'lte_1800',
    frequency_ghz: 1.8,
    distance_km: 0.8,
    bandwidth_mhz: 20,
    tx_power_dbm: 46,
    tx_gain_dbi: 18,
    rx_gain_dbi: 0,
    tx_loss_db: 2,
    rx_loss_db: 0,
    misc_loss_db: 3,
    noise_figure_db: 7,
    rain_rate_mmh: 0,
    modulation: 16,
    rx_sensitivity_dbm: -94, // 3GPP TS 36.101 reference sensitivity, 20 MHz (band 3)
    spectral_efficiency_overhead: 0.75,
    utilization_rho: 0.6,
    packet_size_bytes: 1500,
    num_channels: 6,
  },
  nr_5g_3500: {
    // 5G NR macro cell, 100 MHz, downlink to a mid-cell user (16-QAM supported by the SNR)
    tech_preset: 'nr_5g_3500',
    frequency_ghz: 3.5,
    distance_km: 0.3,
    bandwidth_mhz: 100,
    tx_power_dbm: 43,
    tx_gain_dbi: 17,
    rx_gain_dbi: 2,
    tx_loss_db: 1.5,
    rx_loss_db: 1.5,
    misc_loss_db: 3.0,
    noise_figure_db: 7,
    rain_rate_mmh: 5,
    modulation: 16,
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
export function computeMQamBer(ebN0Db: number, M: ModulationOrder): number {
  const k = Math.log2(M);
  const ebN0Lin = Math.pow(10, ebN0Db / 10);
  const arg = Math.sqrt(((3 * k) / (M - 1)) * ebN0Lin);
  const pb = (4 / k) * (1 - 1 / Math.sqrt(M)) * qFunc(arg);
  return clip(pb, 1e-12, 0.5);
}

/** ITU-R P.838-3, tables 1 and 3 (horizontal polarization): [a, b, c] terms, slope m and offset c. */
const P838_KH = {
  terms: [
    [-5.3398, -0.10008, 1.13098],
    [-0.35351, 1.2697, 0.454],
    [-0.23789, 0.86036, 0.15354],
    [-0.94158, 0.64552, 0.16817],
  ],
  m: -0.18961,
  c: 0.71147,
};
const P838_ALPHA_H = {
  terms: [
    [-0.14318, 1.82442, -0.55187],
    [0.29591, 0.77564, 0.19822],
    [0.32177, 0.63773, 0.13164],
    [-5.3761, -0.9623, 1.47828],
    [16.1721, -3.2998, 3.4399],
  ],
  m: 0.67849,
  c: -1.95537,
};

/**
 * Rain coefficients k and alpha of ITU-R P.838-3 (1 to 1000 GHz), equations (2) and (3).
 * Horizontal polarization: the logs do not give the polarization, and it is the more attenuated
 * one at the rain rates that matter.
 */
export function rainCoefficients(freqGhz: number): { k: number; alpha: number } {
  const x = Math.log10(clip(freqGhz, 1, 1000));
  const fit = (t: typeof P838_KH) =>
    t.terms.reduce((sum, [a, b, c]) => sum + a * Math.exp(-(((x - b) / c) ** 2)), t.m * x + t.c);
  return { k: Math.pow(10, fit(P838_KH)), alpha: fit(P838_ALPHA_H) };
}

/** Specific rain attenuation gamma_R = k * R^alpha (dB/km). */
function rainSpecificLossDbPerKm(freqGhz: number, rainRateMmh: number): number {
  if (rainRateMmh <= 0) return 0;
  const { k, alpha } = rainCoefficients(freqGhz);
  return k * Math.pow(rainRateMmh, alpha);
}

/** Vigants climate and terrain coefficient: 4 over water, 1 average, 0.25 mountains and dry climate. */
const VIGANTS_CLIMATE = 1;
const KM_PER_MILE = 1.609344;
/** The deep-fading law holds for fades deeper than 20 dB (relative amplitude L < 0.1). */
const VIGANTS_MIN_FADE_DB = 20;

/** Multipath occurrence factor of a heavy fading month: r = c * (f/4) * D^3 * 1e-5, D in miles (Vigants, 1975). */
export function multipathOccurrence(freqGhz: number, distKm: number, climate = VIGANTS_CLIMATE): number {
  return climate * (freqGhz / 4) * Math.pow(distKm / KM_PER_MILE, 3) * 1e-5;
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
  // Base stations: cell-edge downlink with a cellular path-loss model; microwave links: free space + rain
  const isAccess = systemOf(params.tech_preset) === 'acces_radio';
  const distKm = Math.max(0.05, params.distance_km);
  // A GSM carrier is 0.2 MHz wide, a TETRA one 0.025 MHz
  const bwMhz = Math.max(0.01, params.bandwidth_mhz);
  // Narrow carriers need decimals: 0.029 Mbps, not 0
  const rate = (v: number) => v.toFixed(v < 1 ? 4 : 1);
  // The cellular model starts at 0.5 GHz
  const pathGhz = Math.max(params.frequency_ghz, 0.5);
  const bwHz = bwMhz * 1e6;
  const kBitsPerSymbol = Math.log2(params.modulation);

  let fsplDb = 0;
  let extraLossDb = 0;

  if (isAccess) {
    // 3GPP TR 38.901 UMa NLOS, user terminal at 1.5 m: PL = 13.54 + 39.08·log10(d_m) + 20·log10(f_GHz)
    fsplDb = 13.54 + 39.08 * Math.log10(Math.max(distKm * 1000, 10)) + 20 * Math.log10(pathGhz);
  } else {
    fsplDb = 92.45 + 20 * Math.log10(distKm) + 20 * Math.log10(Math.max(params.frequency_ghz, 0.1));
  }
  const gammaRain = rainSpecificLossDbPerKm(params.frequency_ghz, params.rain_rate_mmh);
  const gammaAtm = atmosphericLossDbPerKm(params.frequency_ghz);
  const rainOnlyDb = gammaRain * distKm;
  extraLossDb = rainOnlyDb + gammaAtm * distKm;

  const totalPathLossDb =
    params.tx_loss_db + params.rx_loss_db + params.misc_loss_db + fsplDb + extraLossDb;

  const theoreticalRxDbm =
    params.tx_power_dbm + params.tx_gain_dbi + params.rx_gain_dbi - totalPathLossDb;

  const fadeMarginDb = theoreticalRxDbm - params.rx_sensitivity_dbm;

  // Thermal noise floor at T0 = 290 K (kB*T0 = -173.98 dBm/Hz)
  const noiseFloorDbm = -174 + 10 * Math.log10(bwHz) + params.noise_figure_db;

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
  const speedMetersPerMs = 299_792;
  const propDelayMs = (distKm * 1000) / speedMetersPerMs;
  const saturationWarning = params.utilization_rho >= 0.985;
  const rho = clip(params.utilization_rho, 0.01, 0.985);
  const serviceTimeMs = (params.packet_size_bytes * 8) / Math.max(effectiveCapacityMbps * 1000, 1);
  const queuingDelayMs = serviceTimeMs * (rho / (1 - rho));
  const theoreticalLatencyMs = propDelayMs + serviceTimeMs + queuingDelayMs;

  // Erlang-B blocking probability
  const offeredTraffic = params.num_channels * rho;
  const blockingProb = erlangB(offeredTraffic, params.num_channels);

  // Microwave: multipath outage of a heavy fading month, P_out = r * 10^(-M/10) (Vigants-Barnett).
  // M is the clear-air margin: multipath fading and heavy rain do not occur together.
  // Base station: cell-edge coverage with log-normal shadowing, σ = 8 dB: P_out = Q(M / σ).
  const SHADOWING_DB = 8;
  const clearAirMarginDb = fadeMarginDb + rainOnlyDb;
  const occurrence = multipathOccurrence(params.frequency_ghz, distKm);
  const outageProb = isAccess
    ? clip(0.5 * erfc(fadeMarginDb / (SHADOWING_DB * Math.SQRT2)), 0, 0.5)
    : clearAirMarginDb <= 0
      ? 1
      : clip(occurrence * Math.pow(10, -clearAirMarginDb / 10), 0, 1);
  const availabilityPct = clip((1 - outageProb) * 100, 0, 99.9999);

  const assumptions: string[] = [
    isAccess
      ? `Station de base : liaison descendante vers un terminal de référence à d = ${distKm} km, affaiblissement 3GPP TR 38.901 UMa NLOS (h_UT = 1,5 m), disponibilité = couverture avec masquage log-normal σ = ${SHADOWING_DB} dB.`
      : 'Faisceau hertzien : espace libre ITU-R P.525, pluie ITU-R P.838-3 (polarisation horizontale, pluie uniforme sur le bond), gaz ITU-R P.676 par plage de fréquence.',
    ...(isAccess
      ? []
      : ['Disponibilité : trajets multiples du mois le plus défavorable (Vigants-Barnett, climat et terrain moyens, c = 1), avec la marge par temps clair. Les coupures dues à la pluie n’y sont pas comptées.']),
    ...(isAccess && params.frequency_ghz < 0.5
      ? [`Fréquence de ${params.frequency_ghz} GHz sous le domaine du modèle 38.901 : l’affaiblissement est calculé à 0,5 GHz, donc un peu surestimé.`]
      : []),
    'Bruit thermique calculé à T₀ = 290 K (N₀ = −174 dBm/Hz + NF).',
    'Capacité de Shannon-Hartley SISO idéale en canal AWGN (sans gain MIMO spatial).',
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
    isAccess
      ? {
          name: 'Affaiblissement 38.901 & bruit thermique (m, GHz, Hz)',
          status: distKm > 5 ? 'warning' : 'ok',
          detail:
            distKm > 5
              ? `Distance ${distKm} km au-delà du domaine de validité UMa (10 m à 5 km) : résultat extrapolé.`
              : `PL = 13,54 + 39,08·log10(d_m) + 20·log10(f_GHz) ; N = −174 + 10·log10(${bwHz.toExponential(1)} Hz) + NF.`,
        }
      : {
          name: 'FSPL & Bruit thermique (km, GHz, Hz)',
          status: 'ok',
          detail: `FSPL = 92,45 + 20·log10(d_km) + 20·log10(f_GHz) ; N = −174 + 10·log10(${bwHz.toExponential(1)} Hz) + NF.`,
        },
    ...(isAccess
      ? []
      : [
          {
            name: 'Trajets multiples Vigants-Barnett (GHz, miles)',
            status: (clearAirMarginDb < VIGANTS_MIN_FADE_DB ? 'warning' : 'ok') as 'ok' | 'warning',
            detail:
              clearAirMarginDb < VIGANTS_MIN_FADE_DB
                ? `Marge par temps clair de ${clearAirMarginDb.toFixed(1)} dB, sous les ${VIGANTS_MIN_FADE_DB} dB du domaine de validité : disponibilité indicative.`
                : `Marge par temps clair de ${clearAirMarginDb.toFixed(1)} dB, dans le domaine de validité (≥ ${VIGANTS_MIN_FADE_DB} dB).`,
          },
        ]),
    {
      name: 'Capacité Shannon (MHz → Mbps)',
      status: 'ok',
      detail: `${bwMhz} MHz × log2(1 + SNR_lin) = ${rate(shannonCapacityMbps)} Mbps (1 MHz · bit/s/Hz = 1 Mbps).`,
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
    isAccess
      ? {
          id: 'path_loss',
          label: 'Affaiblissement de propagation — 3GPP TR 38.901 UMa NLOS',
          formula: 'PL = 13.54 + 39.08·log10(d_m) + 20·log10(f_GHz)',
          substitution: `13.54 + 39.08·log10(${(distKm * 1000).toFixed(0)}) + 20·log10(${pathGhz.toFixed(2)})`,
          result: fsplDb.toFixed(2),
          unit: 'dB',
          note: `Macro-cellule urbaine, terminal à 1,5 m, sans visibilité directe. Pertes pluie/gaz : ${extraLossDb.toFixed(2)} dB.`,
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
    ...(isAccess
      ? []
      : [
          {
            id: 'rain',
            label: 'Atténuation par la pluie — ITU-R P.838-3',
            formula: 'A_pluie = k·R^α·d',
            substitution: `${rainCoefficients(params.frequency_ghz).k.toFixed(4)} · ${params.rain_rate_mmh}^${rainCoefficients(params.frequency_ghz).alpha.toFixed(4)} · ${distKm.toFixed(2)}`,
            result: rainOnlyDb.toFixed(2),
            unit: 'dB',
            note: 'Coefficients k et α de la polarisation horizontale, calculés à la fréquence de la liaison.',
          },
          {
            id: 'multipath',
            label: 'Coupure par trajets multiples — Vigants-Barnett',
            formula: 'P_out = c·(f_GHz/4)·D_miles³·10⁻⁵·10^(−M/10)',
            substitution: `${occurrence.toExponential(2)} · 10^(−${clearAirMarginDb.toFixed(2)}/10)`,
            result: outageProb.toExponential(2),
            unit: 'du temps',
            note: `Mois le plus défavorable, marge par temps clair M = ${clearAirMarginDb.toFixed(2)} dB. Disponibilité : ${availabilityPct.toFixed(4)} %.`,
          },
        ]),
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
      label: 'Rapport Signal sur Bruit théorique (SNR)',
      formula: 'SNR = P_rx − (−174 + 10·log10(B_Hz) + NF)',
      substitution: `${theoreticalRxDbm.toFixed(2)} − (${noiseFloorDbm.toFixed(2)})`,
      result: theoreticalSnrDb.toFixed(2),
      unit: 'dB',
      note: `Bruit thermique à T₀=290 K sur B = ${bwMhz} MHz (${bwHz.toExponential(1)} Hz), NF = ${params.noise_figure_db.toFixed(1)} dB.`,
    },
    {
      id: 'shannon',
      label: 'Capacité théorique — Shannon-Hartley',
      formula: 'C = B · log2(1 + 10^(SNR/10))',
      substitution: `${bwMhz} · log2(1 + ${snrLin.toFixed(1)})`,
      result: rate(shannonCapacityMbps),
      unit: 'Mbps',
      note: `Débit utile effectif (${params.modulation}-QAM, η=${params.spectral_efficiency_overhead}) : ${rate(effectiveCapacityMbps)} Mbps.`,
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
    rain_loss_db: Number(extraLossDb.toFixed(2)),
    total_path_loss_db: Number(totalPathLossDb.toFixed(2)),
    expected_tx_dbm: Number(params.tx_power_dbm.toFixed(2)),
    theoretical_rx_dbm: Number(theoreticalRxDbm.toFixed(2)),
    fade_margin_db: Number(fadeMarginDb.toFixed(2)),
    noise_floor_dbm: Number(noiseFloorDbm.toFixed(2)),
    theoretical_snr_db: Number(theoreticalSnrDb.toFixed(2)),
    eb_n0_db: Number(ebN0Db.toFixed(2)),
    shannon_capacity_mbps: Number(shannonCapacityMbps.toFixed(4)),
    effective_capacity_mbps: Number(effectiveCapacityMbps.toFixed(4)),
    modulation_max_mbps: Number(modulationMaxMbps.toFixed(4)),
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

/**
 * Received level under which the link is down. The preset sensitivity only holds for its own
 * modulation: a microwave link whose modulation is not given may still work far below it, so
 * the outage level of the derived alarms (-90 dBm) is used instead.
 */
export function rxFloorDbm(tech: TechPresetId, modulation?: number): number {
  const preset = TECH_PRESETS[tech];
  const microwave = tech === 'microwave_18ghz' || tech === 'mmwave_60ghz';
  return microwave && modulation !== preset.modulation ? -90 : preset.rx_sensitivity_dbm;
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

  const MAX_DIST_KM: Record<TechPresetId, number> = {
    microwave_18ghz: 28,
    mmwave_60ghz: 4,
    tetra_400: 15,
    gsm_900: 8,
    umts_2100: 5,
    lte_1800: 5,
    nr_5g_3500: 2,
  };
  const maxDist = MAX_DIST_KM[activeParams.tech_preset] ?? 5;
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
        n.latest_entry.throughput_mbps / Math.max(n.latest_entry.capacity_mbps, 1e-6),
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
