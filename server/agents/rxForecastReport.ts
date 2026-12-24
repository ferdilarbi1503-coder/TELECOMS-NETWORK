import type {
  EquipmentLogEntry,
  RxForecastLink,
  RxForecastResponse,
  RxForecastScore,
  RxForecastStep,
  RxLevelState,
} from '../../shared/types.js';
import { clampHorizon, formatHorizon } from '../../shared/horizon.js';
import { inferTechFromNodeId } from './logTrainingAgent.js';
import {
  checkReplay,
  inTrainedBand,
  predictRxChange,
  recentMisses,
  replayRx,
  rxErrorBand,
  rxFeatures,
  rxHorizon,
  rxModelAccepted,
  rxSamples,
  rxWidening,
  scoreReplay,
  usualValue,
  widenReplays,
  type RxReplayPoint,
  type RxSample,
} from './rxForecast.js';
import { DEFAULT_ANOMALY_THRESHOLDS } from './anomalyDetectionAgent.js';
import { rxFloorDbm } from './theoreticalSimAgent.js';
import { RX_FORECAST } from './rxForecastWeights.js';

/** The chosen horizon and three steps on the way to it. */
export const horizonSteps = (minutes: number): number[] => [
  ...new Set([0.25, 0.5, 0.75, 1].map((f) => Math.max(1, Math.round(minutes * f)))),
];
const DAY_MS = 24 * 3_600_000;

const r2 = (v: number) => Number(v.toFixed(2));
const iso = (t: number) => new Date(t).toISOString();

export interface RxLimits {
  risk_db: number;
  critique_db: number;
}

/** Same limits as the « Anomalies » page: drop from the usual level, and level where the link is down. */
export function rxLevelState(rx: number, reference: number, floor: number, limits: RxLimits): RxLevelState {
  if (rx <= floor) return 'critique';
  if (rx - reference <= limits.critique_db) return 'majeure';
  return rx - reference <= limits.risk_db ? 'mineure' : 'normal';
}

const coverage = (points: RxReplayPoint[]) =>
  Math.round((points.filter((p) => p.measured >= p.low && p.measured <= p.high).length / points.length) * 100);

function stepAt(rx: number, features: number[], minutes: number, widening: number): RxForecastStep | null {
  const change = predictRxChange(features, minutes);
  const band = rxErrorBand(features, minutes);
  if (change === null || !band) return null;
  return { minutes, rx_dbm: r2(rx + change), low_dbm: r2(rx + change + band[0] - widening), high_dbm: r2(rx + change + band[1] + widening) };
}

interface Link {
  id: string;
  samples: RxSample[];
  features: number[];
  trainedBand: boolean;
  floor: number;
}

/** Forecasts of every link, and what the same model would have said over the last 24 h. */
export function buildRxForecast(
  sourceName: string,
  entries: EquipmentLogEntry[],
  askedMinutes = 60,
  node?: string,
  limits: RxLimits = { risk_db: DEFAULT_ANOMALY_THRESHOLDS.rx_delta_risk_db, critique_db: DEFAULT_ANOMALY_THRESHOLDS.rx_delta_critique_db }
): RxForecastResponse {
  const horizon = clampHorizon(askedMinutes);
  const shownHorizons = horizonSteps(horizon);
  const byNode = new Map<string, EquipmentLogEntry[]>();
  for (const e of entries) {
    const rows = byNode.get(e.node_id);
    if (rows) rows.push(e);
    else byNode.set(e.node_id, [e]);
  }

  const without = new Map<string, string[]>();
  const exclude = (reason: string, id: string) => without.set(reason, [...(without.get(reason) ?? []), id]);

  const links: Link[] = [];
  for (const [id, rows] of byNode) {
    const latest = rows.reduce((a, b) => (Date.parse(b.timestamp) >= Date.parse(a.timestamp) ? b : a));
    if ((latest.tech_type ?? inferTechFromNodeId(id)) !== 'microwave_18ghz') {
      exclude('le modèle est appris sur des faisceaux hertziens seulement', id);
      continue;
    }
    const samples = rxSamples(rows).sort((a, b) => a.t - b.t);
    const features = samples.length > 0 ? rxFeatures(samples, samples.length - 1) : null;
    if (!features) {
      exclude('il faut 6 h de niveaux Rx mesurés, au moins toutes les 5 min', id);
      continue;
    }
    links.push({ id, samples, features, trainedBand: inTrainedBand(latest.frequency_ghz), floor: rxFloorDbm('microwave_18ghz', latest.modulation) });
  }

  const learnt = new Map(shownHorizons.map((m) => [m, links.map((l) => replayRx(l.samples, m))]));
  const misses = new Map([...learnt].map(([m, r]) => [m, recentMisses(r)]));
  const widened = new Map([...learnt].map(([m, r]) => [m, widenReplays(r)]));
  const replays = new Map(links.map((l, i) => [l.id, widened.get(horizon)![i]]));
  const checks = new Map([...learnt].map(([m, r]) => [m, checkReplay(r.flat())]));
  /**
   * Measured at the horizons shown, in a straight line between them (none for a forecast of 0 min).
   * A horizon too long to be verified on the loaded data takes the value of the one before it.
   */
  const wideningAt = (now: number) => {
    const known = [[0, 0]];
    for (const m of shownHorizons) known.push([m, rxWidening(misses.get(m)!, now) ?? known[known.length - 1][1]]);
    return (minutes: number) => {
      const i = Math.max(1, known.findIndex(([m]) => m >= minutes));
      const [[m0, w0], [m1, w1]] = [known[i - 1], known[i]];
      return w0 + ((minutes - m0) / (m1 - m0)) * (w1 - w0);
    };
  };
  const accepted = (l: Link, minutes: number) => rxModelAccepted(checks.get(minutes) ?? null, l.trainedBand);

  const scores = shownHorizons.map((minutes): RxForecastScore => {
    const h = rxHorizon(minutes)!;
    const check = checks.get(minutes) ?? null;
    return {
      minutes,
      accepted: check ? check.rmse_model < check.rmse_persistence : links.some((l) => l.trainedBand),
      loaded: check && {
        n: check.n,
        rmse_model_db: r2(check.rmse_model),
        rmse_persistence_db: r2(check.rmse_persistence),
        coverage_pct: coverage(widened.get(minutes)!.flat()),
      },
      test: {
        rmse_model_db: r2(h.rmse_test),
        rmse_persistence_db: r2(h.rmse_persistence),
        coverage_pct: h.coverage_test_pct,
        coverage_fade_pct: h.coverage_fade_test_pct,
      },
    };
  });

  const usable = links.filter((l) => {
    if (accepted(l, horizon)) return true;
    exclude(
      checks.get(horizon)
        ? `à +${formatHorizon(horizon)}, le modèle ne fait pas mieux que « le niveau ne change pas » sur ces données`
        : `fréquence hors de la bande apprise (${RX_FORECAST.frequency_ghz.join(' à ')} GHz) et historique trop court pour vérifier le modèle`,
      l.id
    );
    return false;
  });

  const rows = usable.map((l): RxForecastLink => {
    const last = l.samples[l.samples.length - 1];
    // A link with a forecast always has the 6 h needed
    const reference = usualValue(l.samples.map((s) => ({ t: s.t, v: s.rx }))) ?? last.rx;
    const widening = wideningAt(last.t);
    const steps = shownHorizons.map((m) => (accepted(l, m) ? stepAt(last.rx, l.features, m, widening(m)) : null));
    const at = steps[shownHorizons.indexOf(horizon)];
    const score = scoreReplay(replays.get(l.id)!);
    return {
      node_id: l.id,
      measured_at: iso(last.t),
      measured_dbm: r2(last.rx),
      reference_dbm: r2(reference),
      steps,
      state_now: rxLevelState(last.rx, reference, l.floor, limits),
      state_forecast: at && rxLevelState(at.rx_dbm, reference, l.floor, limits),
      checks: score?.n ?? 0,
      rmse_model_db: score && r2(score.rmse_model),
      rmse_persistence_db: score && r2(score.rmse_persistence),
    };
  });
  // Largest expected change first
  const change = (r: RxForecastLink) => Math.abs((r.steps[shownHorizons.indexOf(horizon)]?.rx_dbm ?? r.measured_dbm) - r.measured_dbm);
  rows.sort((a, b) => change(b) - change(a));

  const shown = usable.find((l) => l.id === node) ?? usable.find((l) => l.id === rows[0]?.node_id);
  return {
    source_name: sourceName,
    horizon_min: horizon,
    horizons_min: shownHorizons,
    model: { source: RX_FORECAST.source, links: RX_FORECAST.links },
    limits,
    scores,
    widening_db: r2(links.length > 0 ? wideningAt(Math.max(...links.map((l) => l.samples[l.samples.length - 1].t)))(horizon) : 0),
    links: rows,
    without_forecast: [...without].map(([reason, nodes]) => ({ reason, nodes })),
    detail: shown ? detailOf(shown, replays.get(shown.id)!, horizon, wideningAt(shown.samples[shown.samples.length - 1].t)) : null,
  };
}

function detailOf(l: Link, replay: RxReplayPoint[], horizon: number, widening: (minutes: number) => number): RxForecastResponse['detail'] {
  const last = l.samples[l.samples.length - 1];
  // A point every 5 min, or 48 points for long horizons, ending exactly at the chosen one
  const n = Math.min(48, Math.max(1, Math.round(horizon / 5)));
  const minutes = Array.from({ length: n }, (_, i) => Math.max(1, Math.round((horizon * (i + 1)) / n)));
  return {
    node_id: l.id,
    measured: l.samples.filter((s) => s.t >= last.t - DAY_MS).map((s) => ({ t: iso(s.t), rx_dbm: r2(s.rx) })),
    replay: replay.map((p) => ({
      t: iso(p.t),
      measured_dbm: r2(p.measured),
      predicted_dbm: r2(p.predicted),
      low_dbm: r2(p.low),
      high_dbm: r2(p.high),
    })),
    forecast: minutes.flatMap((m) => {
      const s = stepAt(last.rx, l.features, m, widening(m));
      return s ? [{ ...s, t: iso(last.t + m * 60_000) }] : [];
    }),
  };
}
