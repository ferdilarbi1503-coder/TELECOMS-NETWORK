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
/** Past forecasts are replayed over the last 24 h of each link. */
const REPLAY_MS = 24 * 3_600_000;

export interface RxSample {
  t: number;
  rx: number;
}

export interface RxCheck {
  n: number;
  rmse_model: number;
  rmse_persistence: number;
}

type Horizon = (typeof RX_FORECAST.horizons)[number];
const learnt = RX_FORECAST.horizons;
/** Now: the level has not changed yet. */
const NOW: Horizon = {
  ...learnt[0],
  minutes: 0,
  bias: 0,
  weights: learnt[0].weights.map(() => 0),
  rmse_test: 0,
  rmse_persistence: 0,
  rmse_fade_test: 0,
  rmse_fade_persistence: 0,
  bands: learnt[0].bands.map((b) => b.map(() => 0)),
};
const horizons = new Map<number, Horizon | null>();

/** Any horizon up to 24 h: between two learnt ones, their straight-line mix. */
export function rxHorizon(minutes: number): Horizon | null {
  const known = horizons.get(minutes);
  if (known !== undefined) return known;
  const next = learnt.findIndex((h) => h.minutes >= minutes);
  let out: Horizon | null = null;
  if (minutes > 0 && next >= 0) {
    const b = learnt[next];
    const a = next > 0 ? learnt[next - 1] : NOW;
    const k = (minutes - a.minutes) / (b.minutes - a.minutes);
    const mix = (x: number, y: number) => (k === 1 ? y : x + k * (y - x));
    out = {
      minutes,
      bias: mix(a.bias, b.bias),
      weights: a.weights.map((w, i) => mix(w, b.weights[i])),
      rmse_test: mix(a.rmse_test, b.rmse_test),
      rmse_persistence: mix(a.rmse_persistence, b.rmse_persistence),
      rmse_fade_test: mix(a.rmse_fade_test, b.rmse_fade_test),
      rmse_fade_persistence: mix(a.rmse_fade_persistence, b.rmse_fade_persistence),
      bands: a.bands.map((r, i) => r.map((v, j) => mix(v, b.bands[i][j]))),
      coverage_test_pct: Math.round(mix(a.coverage_test_pct, b.coverage_test_pct)),
      coverage_fade_test_pct: Math.round(mix(a.coverage_fade_test_pct, b.coverage_fade_test_pct)),
    };
  }
  horizons.set(minutes, out);
  return out;
}

const USUAL_MS = 24 * 3_600_000;
const USUAL_MIN_SPAN_MS = 5.5 * 3_600_000; // 6 h of 5-min samples, give or take a few gaps
const USUAL_MIN_SAMPLES = 12;

/** Usual value of a metric: median of the last 24 h, or null under about 6 h of history. */
export function usualValue(samples: { t: number; v: number }[]): number | null {
  if (samples.length < USUAL_MIN_SAMPLES) return null;
  const last = samples.reduce((m, s) => Math.max(m, s.t), -Infinity);
  const recent = samples.filter((s) => s.t >= last - USUAL_MS);
  const first = recent.reduce((m, s) => Math.min(m, s.t), Infinity);
  if (recent.length < USUAL_MIN_SAMPLES || last - first < USUAL_MIN_SPAN_MS) return null;
  const v = recent.map((s) => s.v).sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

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
  const h = rxHorizon(minutes);
  return h ? h.bias + h.weights.reduce((s, w, i) => s + w * features[i], 0) : null;
}

/** 80 % range of the error around the forecast, learnt for the state the link is in. */
export function rxErrorBand(features: number[], minutes: number): [number, number] | null {
  const h = rxHorizon(minutes);
  if (!h) return null;
  const [slight, moving] = RX_FORECAST.spread_db;
  const state = features[0] < RX_FORECAST.fade_db ? 3 : features[4] < slight ? 0 : features[4] < moving ? 1 : 2;
  return [h.bands[state][0], h.bands[state][1]];
}

export interface RxReplayPoint {
  /** When the forecast was made. */
  made: number;
  /** When the level was measured; the forecast was made `minutes` earlier. */
  t: number;
  measured: number;
  predicted: number;
  low: number;
  high: number;
  /** Level when the forecast was made: what "the level does not change" would have said. */
  origin: number;
}

/** Forecasts the model would have made over the last 24 h, each from earlier samples only. */
export function replayRx(samples: RxSample[], minutes: number): RxReplayPoint[] {
  const out: RxReplayPoint[] = [];
  if (samples.length === 0) return out;
  const from = samples[samples.length - 1].t - REPLAY_MS;
  let lastOrigin = -Infinity;
  let j = 0;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].t < from || samples[i].t - lastOrigin < STEP_MS * 0.9) continue;
    const target = samples[i].t + minutes * 60_000;
    while (j < samples.length && samples[j].t < target) j++;
    // Nearest measurement to the predicted time
    const k = j > i + 1 && (j >= samples.length || target - samples[j - 1].t < samples[j].t - target) ? j - 1 : j;
    if (k >= samples.length || Math.abs(samples[k].t - target) > STEP_MS / 2) {
      if (j >= samples.length) break;
      continue;
    }
    lastOrigin = samples[i].t;
    const f = rxFeatures(samples, i);
    const change = f && predictRxChange(f, minutes);
    const band = f && rxErrorBand(f, minutes);
    if (change === null || !band) continue;
    const predicted = samples[i].rx + change;
    out.push({ made: samples[i].t, t: samples[k].t, measured: samples[k].rx, predicted, low: predicted + band[0], high: predicted + band[1], origin: samples[i].rx });
  }
  return out;
}

const RECENT_MS = 2 * 3_600_000;
const MIN_RECENT = 20;

/** Latest verified forecasts of all the links, and how far each measurement fell outside its range (negative inside). */
export function recentMisses(replays: RxReplayPoint[][]): { t: number; miss: number }[] {
  return replays
    .flat()
    .map((p) => ({ t: p.t, miss: Math.max(p.low - p.measured, p.measured - p.high) }))
    .sort((a, b) => a.t - b.t);
}

/**
 * dB to add on each side of the learnt range: what would have made it hold 80 % of the forecasts
 * verified in the last 2 h, on all the links. Zero on calm days; it opens the range in a storm.
 * Only measurements made up to `now` count; null when too few forecasts could be verified.
 */
export function rxWidening(misses: { t: number; miss: number }[], now: number): number | null {
  const first = (after: number) => {
    let lo = 0;
    let hi = misses.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (misses[mid].t > after) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };
  const recent = misses.slice(first(now - RECENT_MS - 1), first(now)).map((m) => m.miss).sort((a, b) => a - b);
  if (recent.length < MIN_RECENT) return null;
  return Math.max(0, recent[Math.ceil(recent.length * 0.8) - 1]);
}

/** The same forecasts, each with the range as it would have been widened when it was made. */
export function widenReplays(replays: RxReplayPoint[][]): RxReplayPoint[][] {
  const misses = recentMisses(replays);
  const at = new Map<number, number>();
  return replays.map((points) =>
    points.map((p) => {
      let w = at.get(p.made);
      if (w === undefined) at.set(p.made, (w = rxWidening(misses, p.made) ?? 0));
      return { ...p, low: p.low - w, high: p.high + w };
    })
  );
}

export function scoreReplay(points: RxReplayPoint[]): RxCheck | null {
  if (points.length === 0) return null;
  const rmse = (err: (p: RxReplayPoint) => number) => Math.sqrt(points.reduce((s, p) => s + err(p) ** 2, 0) / points.length);
  return { n: points.length, rmse_model: rmse((p) => p.measured - p.predicted), rmse_persistence: rmse((p) => p.measured - p.origin) };
}

/** Model against "the level does not change" on the loaded data; null when it is too short. */
export function checkRxModel(series: RxSample[][], minutes: number): RxCheck | null {
  return checkReplay(series.flatMap((s) => replayRx(s, minutes)));
}

export function checkReplay(points: RxReplayPoint[]): RxCheck | null {
  const check = scoreReplay(points);
  return check && check.n >= MIN_CHECK ? check : null;
}

/** On enough loaded data the model must beat persistence; otherwise only its trained band is trusted. */
export const rxModelAccepted = (check: RxCheck | null, trainedBand: boolean): boolean =>
  check ? check.rmse_model < check.rmse_persistence : trainedBand;

/** The model has only seen links of this band: elsewhere it must first prove itself on the loaded data. */
export function inTrainedBand(frequencyGhz: number | undefined): boolean {
  const [lo, hi] = RX_FORECAST.frequency_ghz;
  return frequencyGhz !== undefined && frequencyGhz >= lo - 1 && frequencyGhz <= hi + 1;
}
