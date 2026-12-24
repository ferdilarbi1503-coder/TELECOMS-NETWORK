import type {
  EquipmentLogEntry,
  FadeRiskLink,
  FadeRiskResponse,
  FadeRiskScore,
} from '../../shared/types.js';
import { clampHorizon } from '../../shared/horizon.js';
import { inferTechFromNodeId } from './logTrainingAgent.js';
import { rxFeatures, rxSamples, type RxSample } from './rxForecast.js';
import { haversineKm, positionOf } from './supervisorAgent.js';
import { rxFloorDbm } from './theoreticalSimAgent.js';
import { FADE_GNN } from './fadeRiskWeights.js';

/**
 * Risk that a calm microwave link loses at least 5 dB within the horizon, from its own level and
 * from the links around it: a graph neural network with one layer. A node is a link, an edge joins
 * two links less than 40 km apart. Weights are learnt offline (scripts/train_fade_gnn.py).
 */

const STEP_MS = 5 * 60_000;
const MIN_KNOWN = 0.8; // share of the horizon that must be measured to say whether the level fell

type Horizon = (typeof FADE_GNN.horizons)[number];
const learnt: readonly Horizon[] = FADE_GNN.horizons;
export const FADE_MIN_HORIZON = learnt[0].minutes;
export const FADE_MAX_HORIZON = learnt[learnt.length - 1].minutes;

/** Levels of the other links of the same real network, over the hours of the demonstration data. */
export interface NetworkLevels {
  source: string;
  start: string;
  step_min: number;
  links: { id: string; site: number[]; peer: number[]; ghz: number; rx: (number | null)[] }[];
}

const sigmoid = (v: number) => 1 / (1 + Math.exp(-v));

function output(h: Horizon, x: number[]): number {
  let s = h.out_bias;
  for (let k = 0; k < h.out.length; k++) {
    let v = h.hidden_bias[k];
    for (let i = 0; i < x.length; i++) v += h.hidden[k][i] * x[i];
    s += h.out[k] * Math.tanh(v);
  }
  return sigmoid(s);
}

/** Risk and alert threshold at any horizon between the learnt ones, on a straight line between them. */
export function fadeRisk(inputs: number[], minutes: number): { risk: number; threshold: number } {
  const m = Math.min(FADE_MAX_HORIZON, Math.max(FADE_MIN_HORIZON, minutes));
  const i = Math.max(1, learnt.findIndex((h) => h.minutes >= m));
  const [a, b] = [learnt[i - 1], learnt[i]];
  const k = (m - a.minutes) / (b.minutes - a.minutes);
  const mix = (x: number, y: number) => x + k * (y - x);
  return { risk: mix(output(a, inputs), output(b, inputs)), threshold: mix(a.threshold, b.threshold) };
}

interface Node {
  id: string;
  loaded: boolean;
  site: [number, number];
  peer: [number, number] | null;
  samples: RxSample[];
  /** Outage level (dBm). */
  floor: number;
}

/** What a link sends to the others: is it fading, how far under nominal, how agitated. */
export const messageOf = (f: number[]): [number, number, number] => [f[0] < FADE_GNN.fade_db ? 1 : 0, Math.min(f[0], 0), f[4]];

/** Mean of the messages received, weighted; zeros when nobody around is measured. */
export function gather(received: { w: number; m: [number, number, number] }[]): number[] {
  const total = received.reduce((s, r) => s + r.w, 0);
  return [0, 1, 2].map((k) => (total > 0 ? received.reduce((s, r) => s + r.w * r.m[k], 0) / total : 0));
}

interface Graph {
  nodes: Node[];
  near: { j: number; km: number }[][];
  times: number[];
  /** features[time][node], null when the 6 h before are not measured. */
  features: (number[] | null)[][];
  /** Index of the last sample of each node at each time, -1 when older than one step. */
  at: number[][];
  added: number;
  excluded: number;
}

const graphs = new WeakMap<EquipmentLogEntry[], { size: number; network: NetworkLevels | null; graph: Graph }>();

function buildGraph(entries: EquipmentLogEntry[], network: NetworkLevels | null): Graph {
  // The list can grow in place while SNMP collects
  const known = graphs.get(entries);
  if (known && known.size === entries.length && known.network === network) return known.graph;

  const byNode = new Map<string, EquipmentLogEntry[]>();
  for (const e of entries) {
    const rows = byNode.get(e.node_id);
    if (rows) rows.push(e);
    else byNode.set(e.node_id, [e]);
  }
  const nodes: Node[] = [];
  let excluded = 0;
  for (const [id, rows] of byNode) {
    if ((rows[0].tech_type ?? inferTechFromNodeId(id)) !== 'microwave_18ghz') continue;
    const placed = rows.find((r) => positionOf(r));
    const samples = rxSamples(rows).sort((a, b) => a.t - b.t);
    if (!placed || samples.length === 0) {
      excluded++;
      continue;
    }
    nodes.push({
      id,
      loaded: true,
      site: [placed.site_lat!, placed.site_lon!],
      peer: placed.peer_lat !== undefined && placed.peer_lon !== undefined ? [placed.peer_lat, placed.peer_lon] : null,
      samples,
      floor: rxFloorDbm('microwave_18ghz', rows[rows.length - 1].modulation),
    });
  }
  const loaded = nodes.length;

  // The rest of the same network, only for the hours and the links it really describes
  if (network && loaded > 0) {
    const start = Date.parse(network.start);
    const step = network.step_min * 60_000;
    const end = start + step * (network.links[0].rx.length - 1);
    const ids = new Set(network.links.map((l) => l.id));
    const same = nodes.every((n) => ids.has(n.id) && n.samples[0].t >= start - STEP_MS && n.samples[n.samples.length - 1].t <= end + STEP_MS);
    if (same) {
      for (const l of network.links) {
        if (byNode.has(l.id)) continue;
        nodes.push({
          id: l.id,
          loaded: false,
          site: [l.site[0], l.site[1]],
          peer: [l.peer[0], l.peer[1]],
          samples: l.rx.flatMap((rx, i) => (rx === null ? [] : [{ t: start + i * step, rx }])),
          floor: rxFloorDbm('microwave_18ghz'),
        });
      }
    }
  }

  const middle = nodes.map((n) => (n.peer ? { lat: (n.site[0] + n.peer[0]) / 2, lon: (n.site[1] + n.peer[1]) / 2 } : { lat: n.site[0], lon: n.site[1] }));
  const near = nodes.map((_, i) =>
    nodes
      .flatMap((_n, j) => (j === i ? [] : [{ j, km: haversineKm(middle[i], middle[j]) }]))
      .filter((n) => n.km < FADE_GNN.radius_km)
      .sort((a, b) => a.km - b.km)
  );

  // Every 5 min over the last 24 h, ending at the latest loaded measurement
  const last = Math.max(...nodes.filter((n) => n.loaded).map((n) => n.samples[n.samples.length - 1].t), -Infinity);
  const first = Math.min(...nodes.map((n) => n.samples[0].t), Infinity);
  const times: number[] = [];
  if (Number.isFinite(last)) for (let t = last; t >= Math.max(first, last - 24 * 3_600_000); t -= STEP_MS) times.unshift(t);
  const cursor = nodes.map(() => -1);
  const at: number[][] = [];
  const features = times.map((t) => {
    const here = nodes.map((n, i) => {
      while (cursor[i] + 1 < n.samples.length && n.samples[cursor[i] + 1].t <= t) cursor[i]++;
      return cursor[i] >= 0 && t - n.samples[cursor[i]].t < STEP_MS ? cursor[i] : -1;
    });
    at.push(here);
    return here.map((k, i) => (k < 0 ? null : rxFeatures(nodes[i].samples, k)));
  });
  const graph = { nodes, near, times, features, at, added: nodes.length - loaded, excluded };
  graphs.set(entries, { size: entries.length, network, graph });
  return graph;
}

/** The eleven inputs of a link at one time: its own features, its neighbours, the whole network. */
function inputsAt(g: Graph, k: number): (number[] | null)[] {
  const sent = g.features[k].map((f) => f && messageOf(f));
  const sum = [0, 0, 0];
  let n = 0;
  for (const m of sent) {
    if (!m) continue;
    n++;
    for (let c = 0; c < 3; c++) sum[c] += m[c];
  }
  return g.features[k].map((f, i) => {
    const own = sent[i];
    if (!f || !own) return null;
    const around = gather(g.near[i].flatMap(({ j, km }) => (sent[j] ? [{ w: 1 / (1 + km), m: sent[j]! }] : [])));
    const all = sum.map((s, c) => (n > 1 ? (s - own[c]) / (n - 1) : 0));
    return [...f, ...around, ...all];
  });
}

/** Signal lost. After a few hours at the bottom the 6 h median is the bottom too, and the link looks calm. */
const isCut = (g: Graph, k: number, i: number) => g.nodes[i].samples[g.at[k][i]].rx <= g.nodes[i].floor;

/** Lowest level within the horizon; null when not enough of it is measured (or not yet). */
function lowestAhead(samples: RxSample[], from: number, minutes: number): number | null {
  const t0 = samples[from].t;
  let low = Infinity;
  const steps = new Set<number>();
  for (let i = from + 1; i < samples.length && samples[i].t <= t0 + minutes * 60_000; i++) {
    low = Math.min(low, samples[i].rx);
    steps.add(Math.round((samples[i].t - t0) / STEP_MS));
  }
  return steps.size > 0 && steps.size >= MIN_KNOWN * Math.floor(minutes / 5) ? low : null;
}

const pct = (v: number) => Number((v * 100).toFixed(1));
const r1 = (v: number) => Number(v.toFixed(1));

export function buildFadeRisk(
  sourceName: string,
  entries: EquipmentLogEntry[],
  askedMinutes: number,
  network: NetworkLevels | null = null,
  atMs?: number
): FadeRiskResponse {
  const asked = clampHorizon(askedMinutes);
  const horizon = Math.min(FADE_MAX_HORIZON, Math.max(FADE_MIN_HORIZON, asked));
  const g = buildGraph(entries, network);
  const usable = g.times.map((_, k) => k).filter((k) => g.features[k].some((f, i) => f && g.nodes[i].loaded));

  let alerts = 0;
  // Same computation at every past time: what would have been announced, then what was measured
  const past = usable.map((k) => {
    const inputs = inputsAt(g, k);
    const point = { t: new Date(g.times[k]).toISOString(), alerts: 0, alerts_on_cut: 0, right: 0, drops: 0, checked: 0 };
    inputs.forEach((x, i) => {
      if (!x || x[0] <= FADE_GNN.calm_db) return;
      const r = fadeRisk(x, horizon);
      const alert = r.risk >= r.threshold;
      if (alert) point.alerts++;
      if (alert && isCut(g, k, i)) point.alerts_on_cut++;
      const s = g.nodes[i].samples;
      const low = lowestAhead(s, g.at[k][i], horizon);
      if (low === null) return;
      const fell = low - s[g.at[k][i]].rx <= -FADE_GNN.drop_db;
      point.checked++;
      if (alert && g.times[k] + horizon * 60_000 <= g.times[g.times.length - 1]) alerts++;
      if (fell) point.drops++;
      if (fell && alert) point.right++;
    });
    return { ...point, verified: g.times[k] + horizon * 60_000 <= g.times[g.times.length - 1] };
  });
  const verified = past.filter((p) => p.verified);
  const total = (f: 'right' | 'drops' | 'checked') => verified.reduce((s, p) => s + p[f], 0);

  // Shown time: the closest one to the time asked, the latest by default
  const k = usable.length === 0 ? null : atMs === undefined ? usable[usable.length - 1] : usable.reduce((a, b) => (Math.abs(g.times[b] - atMs) < Math.abs(g.times[a] - atMs) ? b : a));
  const links: FadeRiskLink[] = [];
  if (k !== null) {
    inputsAt(g, k).forEach((x, i) => {
      if (!x) return;
      const n = g.nodes[i];
      const rx = n.samples[g.at[k][i]].rx;
      const cut = isCut(g, k, i);
      const calm = !cut && x[0] > FADE_GNN.calm_db;
      const r = calm ? fadeRisk(x, horizon) : null;
      const low = lowestAhead(n.samples, g.at[k][i], horizon);
      const neighbours = g.near[i].flatMap(({ j, km }) => {
        const f = g.features[k][j];
        return f ? [{ node_id: g.nodes[j].id, km: r1(km), below_db: r1(Math.max(0, -f[0])), fading: f[0] < FADE_GNN.fade_db, cut: isCut(g, k, j) }] : [];
      });
      links.push({
        node_id: n.id,
        loaded: n.loaded,
        site: n.site,
        peer: n.peer,
        rx_dbm: r1(rx),
        below_db: r1(Math.max(0, -x[0])),
        state: cut ? 'coupee' : !r ? 'en_baisse' : r.risk >= r.threshold ? 'alerte' : 'calme',
        risk_pct: r && pct(r.risk),
        risk_if_calm_around_pct: r && pct(fadeRisk([...x.slice(0, 5), 0, 0, 0, 0, 0, 0], horizon).risk),
        neighbours,
        measured_after: calm && low !== null ? { change_db: r1(low - rx), fell: low - rx <= -FADE_GNN.drop_db } : null,
      });
    });
    // Alerts, then lost signals (loaded links first), then the others
    const rank = (l: FadeRiskLink) => (l.state === 'alerte' ? 0 : l.state === 'coupee' ? (l.loaded ? 1 : 2) : 3);
    links.sort((a, b) => rank(a) - rank(b) || (b.risk_pct ?? -1) - (a.risk_pct ?? -1) || b.below_db - a.below_db);
  }

  return {
    source_name: sourceName,
    asked_min: asked,
    horizon_min: horizon,
    limits_min: [FADE_MIN_HORIZON, FADE_MAX_HORIZON],
    at: k === null ? null : new Date(g.times[k]).toISOString(),
    model: { source: FADE_GNN.source, radius_km: FADE_GNN.radius_km, drop_db: FADE_GNN.drop_db, fade_db: FADE_GNN.fade_db },
    threshold_pct: pct(fadeRisk(new Array(11).fill(0), horizon).threshold),
    network_added: g.added,
    without_position: g.excluded,
    links,
    past,
    checked: verified.length > 0 ? { alerts, right: total('right'), drops: total('drops'), cases: total('checked') } : null,
    scores: learnt.map(
      (h): FadeRiskScore => ({
        minutes: h.minutes,
        rate_pct: h.rate_test_pct,
        gnn: h.gnn.test,
        network: h.network.test,
        random: h.random.test,
        alone: h.alone.test,
        storm: { gnn: h.gnn.storm.precision_at_30_pct, alone: h.alone.storm.precision_at_30_pct },
      })
    ),
  };
}
