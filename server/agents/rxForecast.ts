import type { EquipmentLogEntry } from '../../shared/types.js';
import { RX_FORECAST } from './rxForecastWeights.js';

/**
 * Received-level (Rx) forecast for microwave links. The weights are learnt offline on one
 * month of real links (scripts/train_rx_forecast.py), since a loaded file is often too short
 * to train on. The model predicts the change of the level from its gap to the nominal level
 * (median of the last 6 h), its recent moves and its recent spread.
 */

const STEP_MS = 5 * 60_000;
const WINDOW = 72; // 6 h of 5-min samples, as in training
const MAX_GAPS = 7;
/** Origins needed before the check on the loaded data decides whether the model is used. */
const MIN_CHECK = 100;
const MAX_ORIGINS_PER_NODE = 200;

export interface RxSample {
  t: number;
  rx: number;
}

export interface RxCheck {
  n: number;
  rmse_model: number;
  rmse_persistence: number;
}

const horizons = new Map(RX_FORECAST.horizons.map((h) => [h.minutes, h]));

export const rxHorizon = (minutes: number) => horizons.get(minutes) ?? null;

/** Measured Rx samples, in time order. */
export function rxSamples(rows: EquipmentLogEntry[]): RxSample[] {
  return rows
    .filter((r) => !(r.missing_fields ?? []).includes('rx_power_dbm'))
    .map((r) => ({ t: Date.parse(r.timestamp), rx: r.rx_power_dbm }))
    .filter((s) => Number.isFinite(s.t));
}

/** Features at sample `end`, or null when the 6 h before it are not covered every 5 min. */
export function rxFeatures(samples: RxSample[], end: number): number[] | null {
  const t0 = samples[end].t;
  const slots: (number | null)[] = new Array(WINDOW).fill(null);
  for (let i = end; i >= 0; i--) {
    const k = Math.floor((t0 - samples[i].t) / STEP_MS);
    if (k >= WINDOW) break;
    slots[k] ??= samples[i].rx; // latest sample at or before each 5-min mark
  }
  if (slots.filter((v) => v === null).length > MAX_GAPS || slots[WINDOW - 1] === null) return null;
  for (let k = WINDOW - 2; k >= 0; k--) slots[k] ??= slots[k + 1];
  const x = slots as number[];
  const sorted = [...x].sort((a, b) => a - b);
  const nominal = (sorted[WINDOW / 2 - 1] + sorted[WINDOW / 2]) / 2;
  const last6 = x.slice(0, 6);
  const mean = last6.reduce((a, b) => a + b, 0) / 6;
  const std = Math.sqrt(last6.reduce((a, b) => a + (b - mean) ** 2, 0) / 6);
  return [x[0] - nominal, x[0] - x[1], x[0] - x[6], mean - nominal, std];
}

export function predictRxChange(features: number[], minutes: number): number | null {
  const h = horizons.get(minutes);
  return h ? h.bias + h.weights.reduce((s, w, i) => s + w * features[i], 0) : null;
}

/** Model against "the level does not change" on the loaded data; null when it is too short. */
export function checkRxModel(series: RxSample[][], minutes: number): RxCheck | null {
  let n = 0;
  let model = 0;
  let persistence = 0;
  for (const s of series) {
    const stride = Math.max(1, Math.floor(s.length / MAX_ORIGINS_PER_NODE));
    let j = 0;
    for (let i = 0; i < s.length; i += stride) {
      const target = s[i].t + minutes * 60_000;
      while (j < s.length && s[j].t < target) j++;
      if (j >= s.length) break;
      if (s[j].t - target > STEP_MS / 2) continue;
      const f = rxFeatures(s, i);
      const change = f && predictRxChange(f, minutes);
      if (change === null) continue;
      const actual = s[j].rx - s[i].rx;
      n++;
      model += (actual - change) ** 2;
      persistence += actual ** 2;
    }
  }
  return n >= MIN_CHECK ? { n, rmse_model: Math.sqrt(model / n), rmse_persistence: Math.sqrt(persistence / n) } : null;
}

/** The model has only seen links of this band: elsewhere it must first prove itself on the loaded data. */
export function inTrainedBand(frequencyGhz: number | undefined): boolean {
  const [lo, hi] = RX_FORECAST.frequency_ghz;
  return frequencyGhz !== undefined && frequencyGhz >= lo - 1 && frequencyGhz <= hi + 1;
}
