import type { TechPresetId } from '../../shared/types.js';
import type { RxReplayPoint, RxSample } from './rxForecast.js';
import { scoreReplay } from './rxForecast.js';

/**
 * Received-level forecast for the radio systems without an offline model: TETRA, GSM and the other
 * base stations, mmWave. No public month of measurements exists for them here, so one ridge
 * regression per technology is learnt on the loaded file itself: first 70 % of the time to learn,
 * last 30 % to check. The check is made equipment by equipment: a failing antenna must not take the
 * forecast away from the healthy sites. Each one keeps the method with the lowest error, the model or
 * the straight line through its last 6 h (steady degradations), and none if "the level does not
 * change" does as well.
 */

const HOUR = 3_600_000;
const WINDOW_MS = 6 * HOUR;
const HISTORY_MS = 7 * 24 * HOUR;
const MIN_WINDOW_SAMPLES = 6;
const MIN_TRAIN = 60;
const MIN_TEST = 30;
const MIN_NODE_TEST = 12;
const MAX_ORIGINS = 8000;
const TRAIN_FRACTION = 0.7;
const L2 = 0.01;

export interface LocalSeries {
  id: string;
  samples: RxSample[];
}

interface Linear {
  mean: number[];
  std: number[];
  weights: number[];
  bias: number;
  /** 10 % and 90 % quantiles of the error. */
  band: [number, number];
}

export interface LocalHorizon {
  minutes: number;
  /** Learnt on all the loaded data, for the forecasts to come. */
  model: Linear;
  train: number;
  /** By equipment. The checked forecasts are those of the last part of the data, never learnt from. */
  nodes: Map<string, LocalNode>;
}

export interface LocalNode {
  /** Null when nothing beats "the level does not change" on this equipment. */
  method: 'modele' | 'tendance' | null;
  replay: RxReplayPoint[];
  trendBand: [number, number];
}

export interface LocalRxModel {
  /** Null where the loaded data is too short to learn and check. */
  horizons: Map<number, LocalHorizon | null>;
  /** State of each equipment at its last sample; absent without 6 h of regular samples. */
  now: Map<string, number[]>;
}

const median = (v: number[]) => {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const avg = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;

function stepOf(samples: RxSample[]): number {
  const gaps = samples.slice(1).map((s, i) => s.t - samples[i].t).filter((g) => g > 0);
  return gaps.length > 0 ? median(gaps) : Infinity;
}

/** Index of the slope (dB per minute) after the inputs of the regression. */
const SLOPE = 6;

/** State at sample `end` from the 6 h before it, or null when they are not covered well enough. */
function features(samples: RxSample[], end: number, step: number): number[] | null {
  const t0 = samples[end].t;
  let from = end;
  while (from > 0 && t0 - samples[from - 1].t < WINDOW_MS) from--;
  const w = samples.slice(from, end + 1);
  if (w.length < Math.max(MIN_WINDOW_SAMPLES, 0.8 * (WINDOW_MS / step))) return null;
  const x = w.map((s) => s.rx);
  const last = x[x.length - 1];
  const nominal = median(x);
  const recent = x.slice(-Math.max(3, Math.round(HOUR / 2 / step)));
  const mean = avg(recent);
  const half = x.length >> 1;
  return [
    last - nominal,
    last - x[x.length - 2],
    last - recent[0],
    mean - nominal,
    Math.sqrt(avg(recent.map((v) => (v - mean) ** 2))),
    avg(x.slice(half)) - avg(x.slice(0, half)),
    slopePerMin(w),
  ];
}

function slopePerMin(w: RxSample[]): number {
  const t0 = w[0].t;
  const ts = w.map((s) => (s.t - t0) / 60_000);
  const mt = avg(ts);
  const mx = avg(w.map((s) => s.rx));
  const den = ts.reduce((s, t) => s + (t - mt) ** 2, 0);
  return den > 0 ? w.reduce((s, p, i) => s + (ts[i] - mt) * (p.rx - mx), 0) / den : 0;
}

/** 10 % and 90 % quantiles of the errors; null when there are too few. */
function errorBand(errors: number[]): [number, number] | null {
  if (errors.length < 20) return null;
  const s = [...errors].sort((a, b) => a - b);
  return [s[Math.floor(s.length * 0.1)], s[Math.ceil(s.length * 0.9) - 1]];
}

const apply = (m: Linear, x: number[]) => m.weights.reduce((s, w, j) => s + (w * (x[j] - m.mean[j])) / m.std[j], m.bias);

/** Ridge regression on standardized features (coordinate descent: small, always converges). */
function fit(xs: number[][], ys: number[]): Linear {
  const n = xs.length;
  const d = SLOPE;
  const cols = Array.from({ length: d }, (_, j) => xs.map((x) => x[j]));
  const mean = cols.map(avg);
  const std = cols.map((c, j) => Math.sqrt(avg(c.map((v) => (v - mean[j]) ** 2))) || 1);
  const z = cols.map((c, j) => c.map((v) => (v - mean[j]) / std[j]));
  const bias = avg(ys);
  const residual = ys.map((y) => y - bias);
  const weights = new Array<number>(d).fill(0);
  for (let it = 0; it < 200; it++) {
    let moved = 0;
    for (let j = 0; j < d; j++) {
      let num = 0;
      let den = L2;
      for (let i = 0; i < n; i++) {
        num += z[j][i] * residual[i];
        den += (z[j][i] * z[j][i]) / n;
      }
      const delta = (num / n - L2 * weights[j]) / den;
      weights[j] += delta;
      for (let i = 0; i < n; i++) residual[i] -= delta * z[j][i];
      moved = Math.max(moved, Math.abs(delta));
    }
    if (moved < 1e-6) break;
  }
  return { mean, std, weights, bias, band: errorBand(residual)! };
}

/** One technology: its equipment share the model. Samples in time order. */
export function learnLocalRx(series: LocalSeries[], minutesList: number[]): LocalRxModel {
  const now = new Map<string, number[]>();
  const origins: { s: LocalSeries; i: number; x: number[]; step: number }[] = [];
  for (const full of series) {
    const end = full.samples.length > 0 ? full.samples[full.samples.length - 1].t : 0;
    const s = { id: full.id, samples: full.samples.filter((p) => p.t >= end - HISTORY_MS) };
    const step = stepOf(s.samples);
    const state = s.samples.length > 1 ? features(s.samples, s.samples.length - 1, step) : null;
    if (state) now.set(s.id, state);
    const stride = Math.max(1, Math.ceil((s.samples.length * series.length) / MAX_ORIGINS));
    for (let i = 1; i < s.samples.length; i += stride) {
      const x = features(s.samples, i, step);
      if (x) origins.push({ s, i, x, step });
    }
  }

  const horizons = new Map<number, LocalHorizon | null>();
  for (const minutes of minutesList) {
    const pairs = origins.flatMap((o) => {
      const { samples } = o.s;
      const target = samples[o.i].t + minutes * 60_000;
      let lo = o.i + 1;
      let hi = samples.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (samples[mid].t < target) lo = mid + 1;
        else hi = mid;
      }
      // Nearest later sample to the predicted time
      const k = lo > o.i + 1 && (lo >= samples.length || target - samples[lo - 1].t < samples[lo].t - target) ? lo - 1 : lo;
      if (k >= samples.length || Math.abs(samples[k].t - target) > o.step / 2) return [];
      return [{ id: o.s.id, x: o.x, made: samples[o.i].t, origin: samples[o.i].rx, t: samples[k].t, y: samples[k].rx - samples[o.i].rx }];
    });
    const times = pairs.map((p) => p.t).sort((a, b) => a - b);
    const cut = times[Math.floor(times.length * TRAIN_FRACTION)];
    const train = pairs.filter((p) => p.t < cut);
    // Made after everything the checked model has learnt from
    const test = pairs.filter((p) => p.made >= cut);
    if (train.length < MIN_TRAIN || test.length < MIN_TEST) {
      horizons.set(minutes, null);
      continue;
    }
    const checked = fit(train.map((p) => p.x), train.map((p) => p.y));
    const trend = (p: { x: number[] }) => p.x[SLOPE] * minutes;
    const nodes = new Map<string, LocalNode>();
    for (const id of new Set(pairs.map((p) => p.id))) {
      const mine = pairs.filter((p) => p.id === id);
      const checks = test.filter((p) => p.id === id);
      const replayOf = (change: (p: (typeof pairs)[number]) => number, band: [number, number]): RxReplayPoint[] =>
        checks.map((p) => {
          const predicted = p.origin + change(p);
          return { made: p.made, t: p.t, measured: p.origin + p.y, predicted, low: predicted + band[0], high: predicted + band[1], origin: p.origin };
        });
      const trendError = (p: (typeof pairs)[number]) => p.y - trend(p);
      const learntBand = errorBand(train.filter((p) => p.id === id).map(trendError));
      const byModel = replayOf((p) => apply(checked, p.x), checked.band);
      const model = checks.length >= MIN_NODE_TEST ? scoreReplay(byModel) : null;
      const byTrend = learntBand && replayOf(trend, learntBand);
      const line = model && byTrend && scoreReplay(byTrend);
      const best = line && line.rmse_model < model.rmse_model ? line : model;
      const method = !best || best.rmse_model >= best.rmse_persistence ? null : best === line ? 'tendance' : 'modele';
      nodes.set(id, { method, replay: method === 'tendance' ? byTrend! : byModel, trendBand: errorBand(mine.map(trendError)) ?? [0, 0] });
    }
    horizons.set(minutes, { minutes, model: fit(pairs.map((p) => p.x), pairs.map((p) => p.y)), train: train.length, nodes });
  }
  return { horizons, now };
}

/** Method kept for an equipment at the chosen horizon (the longest one learnt). */
export const localMethod = (m: LocalRxModel, id: string): LocalNode['method'] =>
  m.horizons.get(Math.max(...m.horizons.keys()))?.nodes.get(id)?.method ?? null;

/**
 * Change of level expected after `minutes`, with its 80 % range. Between two learnt horizons, their
 * straight-line mix. Null without a usable state or where the model did not prove itself.
 */
export function predictLocalRx(m: LocalRxModel, id: string, minutes: number): { change: number; band: [number, number] } | null {
  const x = m.now.get(id);
  if (!x) return null;
  const known = [...m.horizons.keys()].sort((a, b) => a - b);
  const nextAt = known.find((h) => h >= minutes);
  if (nextAt === undefined) return null;
  const prevAt = known.filter((h) => h < minutes).at(-1) ?? 0;
  const method = localMethod(m, id);
  const at = (h: number) => {
    if (h === 0) return { change: 0, band: [0, 0] as [number, number] };
    const learnt = m.horizons.get(h);
    // One method for the whole curve: the one kept at the chosen horizon
    if (!learnt || !method) return null;
    return method === 'modele'
      ? { change: apply(learnt.model, x), band: learnt.model.band }
      : { change: x[SLOPE] * h, band: learnt.nodes.get(id)?.trendBand ?? ([0, 0] as [number, number]) };
  };
  const b = at(nextAt);
  if (!b || nextAt === minutes) return b;
  const a = at(prevAt);
  if (!a) return null;
  const k = (minutes - prevAt) / (nextAt - prevAt);
  const mix = (p: number, q: number) => p + k * (q - p);
  return { change: mix(a.change, b.change), band: [mix(a.band[0], b.band[0]), mix(a.band[1], b.band[1])] };
}

/** The chosen horizon and three steps on the way to it. */
export const horizonSteps = (minutes: number): number[] => [
  ...new Set([0.25, 0.5, 0.75, 1].map((f) => Math.max(1, Math.round(minutes * f)))),
];

/** One model per technology other than the microwave links, which have their own. */
export function learnLocalByTech(series: (LocalSeries & { tech: TechPresetId })[], horizon: number): Map<TechPresetId, LocalRxModel> {
  const byTech = new Map<TechPresetId, LocalSeries[]>();
  for (const s of series) {
    if (s.tech === 'microwave_18ghz' || s.samples.length === 0) continue;
    byTech.set(s.tech, [...(byTech.get(s.tech) ?? []), { id: s.id, samples: s.samples }]);
  }
  return new Map([...byTech].map(([tech, group]) => [tech, learnLocalRx(group, horizonSteps(horizon))]));
}
