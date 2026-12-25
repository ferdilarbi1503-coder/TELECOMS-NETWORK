import type { HealthLevel, Priority, TechPresetId } from '../../shared/types';

/** One wording and one colour per state, on every page. */
export const HEALTH_META: Record<HealthLevel, { label: string; glyph: string; textClass: string }> = {
  normal: { label: 'Normal', glyph: '●', textClass: 'text-emerald-700 font-medium' },
  risk: { label: 'À risque', glyph: '▲', textClass: 'text-amber-700 font-semibold' },
  critique: { label: 'Critique', glyph: '■', textClass: 'text-red-700 font-semibold' },
};

export const PRIORITY_LABELS: Record<Priority, string> = {
  critical: 'critique',
  high: 'haute',
  medium: 'moyenne',
  low: 'basse',
};

export const TECH_LABELS: Record<TechPresetId, string> = {
  microwave_18ghz: 'Faisceau hertzien',
  mmwave_60ghz: 'FH mmWave / E-band',
  tetra_400: 'Radio mobile TETRA',
  gsm_900: 'Accès radio 2G (GSM)',
  umts_2100: 'Accès radio 3G (UMTS)',
  lte_1800: 'Accès radio 4G (LTE)',
  nr_5g_3500: 'Accès radio 5G NR',
};

/** « 19/08/2022 07:13 » (UTC). */
export const dateTime = (iso: string) =>
  `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)} ${iso.slice(11, 16)}`;

/** Decimal comma and true minus sign. */
export const fr = (v: number, digits = 1) => v.toFixed(digits).replace('.', ',').replace('-', '−');
export const signedFr = (v: number, digits = 1) => (Number(v.toFixed(digits)) > 0 ? '+' : '') + fr(v, digits);
