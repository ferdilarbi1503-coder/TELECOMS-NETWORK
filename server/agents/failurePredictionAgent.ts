import type {
  AlarmEvent,
  FailureClassMetrics,
  FailureFactor,
  FailureFeatureId,
  FailurePredictionResponse,
  FailureRiskNode,
} from '../../shared/types.js';
import { nodeKey } from './equipmentDetection.js';

/**
 * Failure prediction learned from the alarm history.
 *
 * For each equipment and each time step t, features describe the alarms seen up to t
 * (never after), and the label says whether a major or critical alarm was raised in
 * (t, t + horizon]. A logistic regression is trained on the earliest part of the
 * history and evaluated on the latest part, then refitted on all of it to score
 * every equipment at the prediction time.
 */

const HOUR = 3_600_000;

export const FEATURE_IDS: readonly FailureFeatureId[] = [
  'major_1h',
  'major_6h',
  'major_24h',
  'minor_1h',
  'minor_6h',
  'minor_24h',
  'minor_trend_6h',
  'service_affecting_6h',
  'distinct_codes_24h',
  'active_alarms',
  'hours_since_major',
  'network_major_1h',
  'network_major_6h',
  'network_minor_1h',
];

type NetworkFeatureId = 'network_major_1h' | 'network_major_6h' | 'network_minor_1h';
type NodeFeatureId = Exclude<FailureFeatureId, NetworkFeatureId>;

export const FEATURE_LABELS: Record<FailureFeatureId, string> = {
  major_1h: 'Alarmes majeures/critiques sur 1 h',
  major_6h: 'Alarmes majeures/critiques sur 6 h',
  major_24h: 'Alarmes majeures/critiques sur 24 h',
  minor_1h: 'Alarmes mineures/avertissements sur 1 h',
  minor_6h: 'Alarmes mineures/avertissements sur 6 h',
  minor_24h: 'Alarmes mineures/avertissements sur 24 h',
  minor_trend_6h: 'Hausse des alarmes mineures (6 h vs 6 h précédentes)',
  service_affecting_6h: 'Alarmes à impact service sur 6 h',
  distinct_codes_24h: 'Codes d’alarme différents sur 24 h',
  active_alarms: 'Alarmes actives',
  hours_since_major: 'Heures depuis la dernière alarme majeure',
  network_major_1h: 'Autres équipements en alarme majeure sur 1 h',
  network_major_6h: 'Autres équipements en alarme majeure sur 6 h',
  network_minor_1h: 'Autres équipements en alarme mineure sur 1 h',
};

/** Beyond this, "hours since the last major alarm" carries no more information. */
const HOURS_SINCE_CAP = 168;
const MAX_SNAPSHOTS = 60_000;
/** Distinct major/critical alarms needed: one failure makes several positive windows. */
const MIN_FAILURES = 5;
const MIN_TRAIN_CLASS = 5;
const TRAIN_FRACTION = 0.7;

export interface FailurePredictionOptions {
  horizonHours?: number;
  stepMinutes?: number;
  /** Equipment known from measurements or inventory, scored even without alarms. */
  knownNodes?: string[];
  /** Prediction time; defaults to the end of the alarm history (imported data). */
  now?: Date;
}

const isMajor = (a: AlarmEvent) => a.severity === 'critical' || a.severity === 'major';
const isMinor = (a: AlarmEvent) => a.severity === 'minor' || a.severity === 'warning';

/** Number of sorted values ≤ x. */
function upperBound(sorted: number[], x: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Number of sorted values in (a, b]. */
const countIn = (sorted: number[], a: number, b: number) => upperBound(sorted, b) - upperBound(sorted, a);

/** Alarm history of one equipment, indexed for fast window counts. */
export class NodeHistory {
  readonly major: number[];
  readonly minor: number[];
  readonly serviceAffecting: number[];
  readonly raised: number[];
  readonly cleared: number[];
  /** All alarms by raise time, for the distinct codes count. */
  private readonly byTime: { t: number; code: string }[];

  constructor(alarms: AlarmEvent[]) {
    const parsed = alarms
      .map((a) => ({ a, t: Date.parse(a.raised_at) }))
      .filter((x) => Number.isFinite(x.t))
      .sort((x, y) => x.t - y.t);
    this.major = parsed.filter((x) => isMajor(x.a)).map((x) => x.t);
    this.minor = parsed.filter((x) => isMinor(x.a)).map((x) => x.t);
    this.serviceAffecting = parsed.filter((x) => x.a.service_affecting).map((x) => x.t);
    this.raised = parsed.map((x) => x.t);
    // A cleared alarm without a clear time is counted as cleared when raised
    this.cleared = parsed
      .map((x) => {
        if (x.a.cleared_at) {
          const c = Date.parse(x.a.cleared_at);
          return Number.isFinite(c) ? Math.max(c, x.t) : x.t;
        }
        return x.a.active ? Number.POSITIVE_INFINITY : x.t;
      })
      .filter((c) => Number.isFinite(c))
      .sort((a, b) => a - b);
    this.byTime = parsed.map((x) => ({ t: x.t, code: x.a.code }));
  }

  /** Features at time t, from alarms raised at or before t only. */
  features(t: number): Record<NodeFeatureId, number> {
    const minor6 = countIn(this.minor, t - 6 * HOUR, t);
    const minorPrev6 = countIn(this.minor, t - 12 * HOUR, t - 6 * HOUR);
    const lastMajorIdx = upperBound(this.major, t) - 1;
    const hoursSince =
      lastMajorIdx >= 0 ? Math.min(HOURS_SINCE_CAP, (t - this.major[lastMajorIdx]) / HOUR) : HOURS_SINCE_CAP;

    const codes = new Set<string>();
    const from = upperBound(this.raised, t - 24 * HOUR);
    const to = upperBound(this.raised, t);
    for (let i = from; i < to; i++) codes.add(this.byTime[i].code);

    return {
      major_1h: countIn(this.major, t - HOUR, t),
      major_6h: countIn(this.major, t - 6 * HOUR, t),
      major_24h: countIn(this.major, t - 24 * HOUR, t),
      minor_1h: countIn(this.minor, t - HOUR, t),
      minor_6h: minor6,
      minor_24h: countIn(this.minor, t - 24 * HOUR, t),
      minor_trend_6h: minor6 - minorPrev6,
      service_affecting_6h: countIn(this.serviceAffecting, t - 6 * HOUR, t),
      distinct_codes_24h: codes.size,
      active_alarms: upperBound(this.raised, t) - upperBound(this.cleared, t),
      hours_since_major: Number(hoursSince.toFixed(2)),
    };
  }

  /** A major or critical alarm raised in (t, t + horizon]. */
  failsWithin(t: number, horizonMs: number): boolean {
    return countIn(this.major, t, t + horizonMs) > 0;
  }

  lastMajorAt(t: number): number | null {
    const idx = upperBound(this.major, t) - 1;
    return idx >= 0 ? this.major[idx] : null;
  }
}

/**
 * Alarm activity on the rest of the network. Radio failures share causes across equipment
 * (rain cells crossing several links, power or transmission outages behind several sites):
 * how many other equipment are in alarm is a precursor no single history shows.
 */
export class NetworkHistory {
  private readonly major: { t: number; key: string }[];
  private readonly minor: { t: number; key: string }[];
  private readonly majorTimes: number[];
  private readonly minorTimes: number[];
  private cacheT = Number.NaN;
  private cache: { major1: Set<string>; major6: Set<string>; minor1: Set<string> } | null = null;

  constructor(alarms: AlarmEvent[]) {
    const events = alarms
      .map((a) => ({ t: Date.parse(a.raised_at), key: nodeKey(a.node_id), a }))
      .filter((e) => Number.isFinite(e.t) && e.key)
      .sort((x, y) => x.t - y.t);
    this.major = events.filter((e) => isMajor(e.a)).map(({ t, key }) => ({ t, key }));
    this.minor = events.filter((e) => isMinor(e.a)).map(({ t, key }) => ({ t, key }));
    this.majorTimes = this.major.map((e) => e.t);
    this.minorTimes = this.minor.map((e) => e.t);
  }

  private nodesIn(events: { t: number; key: string }[], times: number[], a: number, b: number): Set<string> {
    const set = new Set<string>();
    for (let i = upperBound(times, a); i < upperBound(times, b); i++) set.add(events[i].key);
    return set;
  }

  /** Other equipment (not `key`) with alarms raised in the windows ending at t. */
  features(t: number, key: string): Record<NetworkFeatureId, number> {
    if (t !== this.cacheT || !this.cache) {
      this.cacheT = t;
      this.cache = {
        major1: this.nodesIn(this.major, this.majorTimes, t - HOUR, t),
        major6: this.nodesIn(this.major, this.majorTimes, t - 6 * HOUR, t),
        minor1: this.nodesIn(this.minor, this.minorTimes, t - HOUR, t),
      };
    }
    const others = (s: Set<string>) => s.size - (s.has(key) ? 1 : 0);
    return {
      network_major_1h: others(this.cache.major1),
      network_major_6h: others(this.cache.major6),
      network_minor_1h: others(this.cache.minor1),
    };
  }
}

/** Counts are heavy-tailed (a storm can raise hundreds of alarms): compress them. */
function transform(f: Record<FailureFeatureId, number>): number[] {
  return FEATURE_IDS.map((id) => {
    const v = f[id];
    return id === 'minor_trend_6h' ? Math.sign(v) * Math.log1p(Math.abs(v)) : Math.log1p(Math.max(0, v));
  });
}

interface Sample {
  node: string;
  t: number;
  raw: Record<FailureFeatureId, number>;
  x: number[];
  y: 0 | 1;
}

export interface LogisticModel {
  /** Range seen in training: inputs are clipped to it, so the model never extrapolates. */
  lo: number[];
  hi: number[];
  mean: number[];
  std: number[];
  weights: number[];
  bias: number;
}

const sigmoid = (z: number) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));

/** Solve A·x = b (A symmetric positive definite, small) by Gaussian elimination with partial pivoting. */
function solve(a: number[][], b: number[]): number[] {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const p = m[col][col] || 1e-12;
    for (let r = col + 1; r < n; r++) {
      const f = m[r][col] / p;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) m[r][c] -= f * m[col][c];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = m[r][n];
    for (let c = r + 1; c < n; c++) s -= m[r][c] * x[c];
    x[r] = s / (m[r][r] || 1e-12);
  }
  return x;
}

/**
 * L2-regularized logistic regression on standardized features, fitted by Newton's method (IRLS).
 * Minimizes mean log-loss + l2/2·‖w‖² (the bias is not penalized); converges in a few iterations.
 */
export function trainLogistic(xs: number[][], ys: number[], options?: { iterations?: number; l2?: number }): LogisticModel {
  const n = xs.length;
  const d = xs[0]?.length ?? 0;
  const iterations = options?.iterations ?? 30;
  const l2 = options?.l2 ?? 0.01;

  const lo = Array.from({ length: d }, (_, j) => xs.reduce((m, x) => Math.min(m, x[j]), Infinity));
  const hi = Array.from({ length: d }, (_, j) => xs.reduce((m, x) => Math.max(m, x[j]), -Infinity));
  const mean = Array.from({ length: d }, (_, j) => xs.reduce((s, x) => s + x[j], 0) / n);
  const std = Array.from({ length: d }, (_, j) => {
    const v = xs.reduce((s, x) => s + (x[j] - mean[j]) ** 2, 0) / n;
    return v > 1e-12 ? Math.sqrt(v) : 1;
  });
  const zs = xs.map((x) => x.map((v, j) => (v - mean[j]) / std[j]));

  // Parameters: weights[0..d-1], then the bias at index d
  const theta = new Array<number>(d + 1).fill(0);
  // Start from the base rate
  const rate1 = Math.min(Math.max(ys.reduce((s, y) => s + y, 0) / n, 1e-4), 1 - 1e-4);
  theta[d] = Math.log(rate1 / (1 - rate1));

  /** Regularized mean log-loss: Newton steps are shortened until it decreases. */
  const objective = (th: number[]) => {
    let loss = 0;
    for (let i = 0; i < n; i++) {
      let s = th[d];
      for (let j = 0; j < d; j++) s += th[j] * zs[i][j];
      // log(1 + e^s) − y·s, computed without overflow
      loss += (s > 0 ? s + Math.log1p(Math.exp(-s)) : Math.log1p(Math.exp(s))) - ys[i] * s;
    }
    let reg = 0;
    for (let j = 0; j < d; j++) reg += th[j] * th[j];
    return loss / n + (l2 / 2) * reg;
  };
  let current = objective(theta);

  for (let it = 0; it < iterations; it++) {
    const grad = new Array<number>(d + 1).fill(0);
    const hess = Array.from({ length: d + 1 }, () => new Array<number>(d + 1).fill(0));
    for (let i = 0; i < n; i++) {
      const z = zs[i];
      let s = theta[d];
      for (let j = 0; j < d; j++) s += theta[j] * z[j];
      const p = sigmoid(s);
      const err = p - ys[i];
      const w = Math.max(p * (1 - p), 1e-9);
      for (let j = 0; j <= d; j++) {
        const zj = j < d ? z[j] : 1;
        grad[j] += err * zj;
        const wz = w * zj;
        for (let k = 0; k <= j; k++) hess[j][k] += wz * (k < d ? z[k] : 1);
      }
    }
    for (let j = 0; j <= d; j++) {
      grad[j] /= n;
      for (let k = 0; k <= j; k++) {
        hess[j][k] /= n;
        hess[k][j] = hess[j][k];
      }
      if (j < d) {
        grad[j] += l2 * theta[j];
        hess[j][j] += l2;
      }
    }
    const step = solve(hess, grad);
    let factor = 1;
    let candidate = theta.map((v, j) => v - step[j]);
    let value = objective(candidate);
    while (!(value <= current) && factor > 1e-4) {
      factor /= 2;
      candidate = theta.map((v, j) => v - factor * step[j]);
      value = objective(candidate);
    }
    if (!(value <= current)) break;
    const maxStep = Math.max(...step.map((s) => Math.abs(s * factor)));
    for (let j = 0; j <= d; j++) theta[j] = candidate[j];
    const improvement = current - value;
    current = value;
    if (maxStep < 1e-7 || improvement < 1e-12) break;
  }
  return { lo, hi, mean, std, weights: theta.slice(0, d), bias: theta[d] };
}

export function standardize(model: LogisticModel, x: number[]): number[] {
  return x.map((v, j) => (Math.min(model.hi[j], Math.max(model.lo[j], v)) - model.mean[j]) / model.std[j]);
}

export function predictProbability(model: LogisticModel, x: number[]): number {
  const z = standardize(model, x);
  return sigmoid(z.reduce((s, v, j) => s + v * model.weights[j], model.bias));
}

/** Area under the ROC curve (Mann-Whitney), ties counted half. */
export function rocAuc(scores: number[], labels: number[]): number | null {
  const pos = labels.filter((y) => y === 1).length;
  const neg = labels.length - pos;
  if (pos === 0 || neg === 0) return null;
  const order = scores.map((s, i) => ({ s, y: labels[i] })).sort((a, b) => a.s - b.s);
  let rankSumPos = 0;
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1].s === order[i].s) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) if (order[k].y === 1) rankSumPos += avgRank;
    i = j + 1;
  }
  return (rankSumPos - (pos * (pos + 1)) / 2) / (pos * neg);
}

const round3 = (v: number | null) => (v === null ? null : Number(v.toFixed(3)));

export function classMetrics(predicted: boolean[], labels: number[], scores: number[] | null): FailureClassMetrics {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  predicted.forEach((p, i) => {
    if (p && labels[i] === 1) tp++;
    else if (p) fp++;
    else if (labels[i] === 1) fn++;
  });
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const f1 =
    precision !== null && recall !== null ? (precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0) : null;
  return {
    samples: labels.length,
    positives: labels.filter((y) => y === 1).length,
    precision: round3(precision),
    recall: round3(recall),
    f1: round3(f1),
    auc: scores ? round3(rocAuc(scores, labels)) : null,
  };
}

/** Threshold with the best F1 on the given (training) data. */
function bestThreshold(scores: number[], labels: number[]): number {
  let best = 0.5;
  let bestF1 = -1;
  for (let k = 1; k < 100; k++) {
    const th = k / 100;
    const f1 = classMetrics(scores.map((s) => s >= th), labels, null).f1 ?? 0;
    if (f1 > bestF1) {
      bestF1 = f1;
      best = th;
    }
  }
  return best;
}

const iso = (t: number) => new Date(t).toISOString();

function level(p: number, threshold: number): FailureRiskNode['level'] {
  if (p >= threshold) return 'élevé';
  if (p >= threshold / 2) return 'moyen';
  return 'faible';
}

export function runFailurePrediction(alarms: AlarmEvent[], options: FailurePredictionOptions = {}): FailurePredictionResponse {
  const horizonH = Math.min(72, Math.max(1, Math.round(options.horizonHours ?? 6)));
  const horizonMs = horizonH * HOUR;
  const failureDefinition = `Panne = au moins une alarme de sévérité majeure ou critique sur l’équipement dans les ${horizonH} h qui suivent.`;
  const method =
    'Régression logistique (régularisation L2) sur l’historique des alarmes de chaque équipement : nombre d’alarmes majeures et mineures sur 1 h, 6 h et 24 h, tendance des alarmes mineures, alarmes à impact service, codes différents, alarmes actives et temps depuis la dernière alarme majeure. Validation temporelle : entraînement sur les 70 % les plus anciens de l’historique, test sur les 30 % suivants (fenêtres qui débordent sur la période de test retirées), puis modèle final réentraîné sur tout l’historique.';

  // Group alarms by equipment
  const groups = new Map<string, { name: string; alarms: AlarmEvent[] }>();
  for (const a of alarms) {
    const key = nodeKey(a.node_id);
    if (!key) continue;
    const g = groups.get(key) ?? { name: a.node_id.trim(), alarms: [] };
    g.alarms.push(a);
    groups.set(key, g);
  }
  const histories = new Map([...groups].map(([k, g]) => [k, { history: new NodeHistory(g.alarms) }]));
  const network = new NetworkHistory(alarms);
  const names = new Map([...groups].map(([k, g]) => [k, g.name]));
  for (const n of options.knownNodes ?? []) {
    const key = nodeKey(n);
    if (key && !names.has(key)) names.set(key, n.trim());
  }

  const times = alarms.flatMap((a) => {
    const r = Date.parse(a.raised_at);
    const c = a.cleared_at ? Date.parse(a.cleared_at) : NaN;
    return [r, c].filter((v) => Number.isFinite(v));
  });
  const raisedTimes = alarms.map((a) => Date.parse(a.raised_at)).filter(Number.isFinite);
  const firstAt = raisedTimes.length > 0 ? raisedTimes.reduce((m, t) => Math.min(m, t), Infinity) : null;
  const historyEnd = times.length > 0 ? times.reduce((m, t) => Math.max(m, t), -Infinity) : null;
  const now = options.now?.getTime() ?? historyEnd ?? Date.now();
  const predictedAtSource: FailurePredictionResponse['predicted_at_source'] = options.now
    ? 'horloge (collecte SNMP en cours)'
    : 'dernière alarme importée';
  // Labels are only known up to the end of the observed history
  const observedEnd = options.now ? now : historyEnd;

  const base = {
    method,
    failure_definition: failureDefinition,
    horizon_h: horizonH,
    predicted_at: iso(now),
    predicted_at_source: predictedAtSource,
  };
  const emptyNodes = (): FailureRiskNode[] =>
    [...names].map(([key, name]) => {
      const h = histories.get(key)?.history;
      const f = h?.features(now);
      const lastMajor = h?.lastMajorAt(now) ?? null;
      return {
        node_id: name,
        probability: null,
        level: null,
        factors: [],
        alarm_count: h?.raised.length ?? 0,
        alarms_24h: f ? f.major_24h + f.minor_24h : 0,
        active_alarms: f?.active_alarms ?? 0,
        last_major_at: lastMajor !== null ? iso(lastMajor) : null,
      };
    });

  if (alarms.length === 0 || firstAt === null || observedEnd === null) {
    return {
      ...base,
      status: 'no_alarms',
      message:
        'Aucune alarme chargée : importez un export d’alarmes (Excel/CSV) ou démarrez la collecte SNMP avec réception des traps pour entraîner le modèle.',
      step_min: Math.round(options.stepMinutes ?? 60),
      data: { alarms: 0, nodes: names.size, first_at: null, last_at: null, snapshots: 0, positives: 0, failures: 0 },
      evaluation: null,
      threshold: null,
      coefficients: [],
      notes: [],
      nodes: emptyNodes(),
    };
  }

  // Time grid, widened if the history is too long for the snapshot budget
  let stepMin = Math.min(24 * 60, Math.max(5, Math.round(options.stepMinutes ?? 60)));
  const lastLabeled = observedEnd - horizonMs;
  const span = Math.max(0, lastLabeled - firstAt);
  while (histories.size * (span / (stepMin * 60_000) + 1) > MAX_SNAPSHOTS) stepMin *= 2;
  const stepMs = stepMin * 60_000;
  const gridStart = Math.ceil(firstAt / stepMs) * stepMs;

  const samples: Sample[] = [];
  for (let t = gridStart; t <= lastLabeled; t += stepMs) {
    for (const [key, { history }] of histories) {
      const raw = { ...history.features(t), ...network.features(t, key) };
      samples.push({ node: key, t, raw, x: transform(raw), y: history.failsWithin(t, horizonMs) ? 1 : 0 });
    }
  }
  const positives = samples.filter((s) => s.y === 1).length;
  const notes: string[] = [];
  if (options.now === undefined) {
    notes.push(
      'Données importées : le risque est calculé à l’instant de la dernière alarme de l’historique, pas à l’heure actuelle.'
    );
  }
  notes.push(
    'Le modèle n’apprend que des alarmes : il ne voit ni les mesures radio, ni les KPI. Une panne sans alarme précurseur ne peut pas être anticipée.'
  );

  /** Major/critical alarms raised in (a, b], all equipment together. */
  const failuresIn = (a: number, b: number) =>
    [...histories.values()].reduce((s, { history }) => s + countIn(history.major, a, b), 0);
  const failures = samples.length > 0 ? failuresIn(samples[0].t, lastLabeled + horizonMs) : 0;

  const data = {
    alarms: alarms.length,
    nodes: histories.size,
    first_at: iso(firstAt),
    last_at: iso(historyEnd ?? now),
    snapshots: samples.length,
    positives,
    failures,
  };

  if (failures < MIN_FAILURES || positives < MIN_TRAIN_CLASS || samples.length - positives < MIN_TRAIN_CLASS) {
    return {
      ...base,
      status: 'insufficient_data',
      message: `Historique insuffisant pour apprendre : ${failures} alarme(s) majeure(s) ou critique(s) exploitable(s) (au moins ${MIN_FAILURES} requises) et ${samples.length} fenêtre(s) d’observation. Il faut un historique nettement plus long que l’horizon de ${horizonH} h, avec plusieurs pannes.`,
      step_min: stepMin,
      data,
      evaluation: null,
      threshold: null,
      coefficients: [],
      notes,
      nodes: emptyNodes(),
    };
  }

  // Temporal split; training windows whose horizon reaches the test period are dropped
  const gridTimes = [...new Set(samples.map((s) => s.t))].sort((a, b) => a - b);
  const cut = gridTimes[Math.floor(gridTimes.length * TRAIN_FRACTION)];
  const train = samples.filter((s) => s.t + horizonMs <= cut);
  const test = samples.filter((s) => s.t >= cut);
  const trainPos = train.filter((s) => s.y === 1).length;
  const testPos = test.filter((s) => s.y === 1).length;
  const trainFailures = train.length > 0 ? failuresIn(train[0].t, train[train.length - 1].t + horizonMs) : 0;
  const testFailures = test.length > 0 ? failuresIn(test[0].t, test[test.length - 1].t + horizonMs) : 0;

  let evaluation: FailurePredictionResponse['evaluation'] = null;
  if (
    trainFailures >= MIN_FAILURES &&
    trainPos >= MIN_TRAIN_CLASS &&
    train.length - trainPos >= MIN_TRAIN_CLASS &&
    testFailures > 0
  ) {
    const model = trainLogistic(
      train.map((s) => s.x),
      train.map((s) => s.y)
    );
    const trainScores = train.map((s) => predictProbability(model, s.x));
    const th = bestThreshold(trainScores, train.map((s) => s.y));
    const testLabels = test.map((s) => s.y);
    const testScores = test.map((s) => predictProbability(model, s.x));
    const baselinePred = test.map((s) => countIn(histories.get(s.node)!.history.major, s.t - horizonMs, s.t) > 0);
    const reliable = testFailures >= MIN_FAILURES;
    evaluation = {
      train: {
        from: iso(train[0].t),
        to: iso(train[train.length - 1].t),
        samples: train.length,
        positives: trainPos,
        failures: trainFailures,
      },
      test: {
        from: iso(test[0].t),
        to: iso(test[test.length - 1].t),
        samples: test.length,
        positives: testPos,
        failures: testFailures,
      },
      model: classMetrics(testScores.map((p) => p >= th), testLabels, testScores),
      baseline: classMetrics(baselinePred, testLabels, null),
      baseline_label: `Règle naïve : « une alarme majeure dans les ${horizonH} h passées annonce une nouvelle alarme majeure dans les ${horizonH} h à venir ».`,
      reliable,
    };
    if (!reliable) {
      notes.push(
        `Période de test courte : ${testFailures} panne(s) seulement (moins de ${MIN_FAILURES}). Les scores de test sont indicatifs.`
      );
    }
  } else {
    notes.push(
      `Pas d’évaluation séparée : la partie entraînement (70 % les plus anciens) contient ${trainFailures} panne(s) et la partie test ${testFailures}, trop peu pour mesurer la qualité. Le modèle est entraîné sur tout l’historique mais n’est pas validé.`
    );
  }

  const failingNodes = new Set(samples.filter((s) => s.y === 1).map((s) => s.node)).size;
  if (failingNodes < 5) {
    notes.push(
      `Seulement ${failingNodes} équipement(s) sur ${histories.size} ont eu une alarme majeure dans l’historique : le modèle généralise mal aux autres équipements, dont les probabilités sont à prendre avec prudence.`
    );
  }

  // Final model on the whole labeled history
  const finalModel = trainLogistic(
    samples.map((s) => s.x),
    samples.map((s) => s.y)
  );
  const threshold = bestThreshold(
    samples.map((s) => predictProbability(finalModel, s.x)),
    samples.map((s) => s.y)
  );

  const nodes: FailureRiskNode[] = [...names].map(([key, name]) => {
    const history = histories.get(key)?.history ?? new NodeHistory([]);
    const raw = { ...history.features(now), ...network.features(now, key) };
    const x = transform(raw);
    const z = standardize(finalModel, x);
    const p = predictProbability(finalModel, x);
    const factors: FailureFactor[] = FEATURE_IDS.map((id, j) => ({
      feature: id,
      label: FEATURE_LABELS[id],
      value: raw[id],
      contribution: Number((finalModel.weights[j] * z[j]).toFixed(3)),
    }))
      // Only clues that are there: an absent alarm type is not shown as a cause
      .filter((f) => f.contribution > 0.05 && (f.feature === 'hours_since_major' ? f.value < HOURS_SINCE_CAP : f.value > 0))
      .sort((a, b) => b.contribution - a.contribution)
      .slice(0, 3);
    const lastMajor = history.lastMajorAt(now);
    return {
      node_id: name,
      probability: Number(p.toFixed(3)),
      level: level(p, threshold),
      factors,
      alarm_count: history.raised.length,
      alarms_24h: raw.major_24h + raw.minor_24h,
      active_alarms: raw.active_alarms,
      last_major_at: lastMajor !== null ? iso(lastMajor) : null,
    };
  });
  nodes.sort((a, b) => (b.probability ?? 0) - (a.probability ?? 0) || a.node_id.localeCompare(b.node_id));

  const coefficients = FEATURE_IDS.map((id, j) => ({
    feature: id,
    label: FEATURE_LABELS[id],
    weight: Number(finalModel.weights[j].toFixed(3)),
  })).sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));

  return {
    ...base,
    status: 'trained',
    message: null,
    step_min: stepMin,
    data,
    evaluation,
    threshold,
    coefficients,
    notes,
    nodes,
  };
}
