import type {
  EquipmentLogEntry,
  RxForecastLink,
  RxForecastResponse,
  RxForecastScore,
  RxForecastStep,
  RxForecastSystem,
  RxLevelState,
  TechPresetId,
} from '../../shared/types.js';
import { clampHorizon, formatHorizon } from '../../shared/horizon.js';
import { TECH_LABELS } from './equipmentDetection.js';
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
import { horizonSteps, learnLocalByTech, localMethod, predictLocalRx, type LocalRxModel } from './rxLocalForecast.js';
import { DEFAULT_ANOMALY_THRESHOLDS } from './anomalyDetectionAgent.js';
import { rxFloorDbm } from './theoreticalSimAgent.js';
import { RX_FORECAST } from './rxForecastWeights.js';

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

/** Equipment of the systems without an offline model. */
interface OtherSystem {
  id: string;
  tech: TechPresetId;
  samples: RxSample[];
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
  const others: OtherSystem[] = [];
  const equipment = new Map<TechPresetId, number>();
  for (const [id, rows] of byNode) {
    const latest = rows.reduce((a, b) => (Date.parse(b.timestamp) >= Date.parse(a.timestamp) ? b : a));
    const tech = latest.tech_type ?? inferTechFromNodeId(id);
    equipment.set(tech, (equipment.get(tech) ?? 0) + 1);
    const samples = rxSamples(rows).sort((a, b) => a.t - b.t);
    if (tech !== 'microwave_18ghz') {
      others.push({ id, tech, samples, floor: rxFloorDbm(tech, latest.modulation) });
      continue;
    }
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
      tech: 'microwave_18ghz',
      method: 'modele',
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

  // TETRA, GSM and the other systems: one model per technology, learnt on the loaded data
  const local = learnLocalByTech(others, horizon);
  const usableOthers = others.filter((o) => {
    const model = local.get(o.tech)!;
    if (predictLocalRx(model, o.id, horizon)) return true;
    const learntAt = model.horizons.get(horizon);
    exclude(
      !model.now.has(o.id)
        ? 'il faut 6 h de niveaux Rx mesurés à intervalle régulier, sans longue interruption'
        : !learntAt
          ? `${TECH_LABELS[o.tech]} : données trop courtes pour apprendre et vérifier un modèle à +${formatHorizon(horizon)}`
          : `à +${formatHorizon(horizon)}, ni le modèle ni la tendance ne font mieux que « le niveau ne change pas » sur cet équipement`,
      o.id
    );
    return false;
  });
  for (const o of usableOthers) {
    const model = local.get(o.tech)!;
    const last = o.samples[o.samples.length - 1];
    const reference = usualValue(o.samples.map((s) => ({ t: s.t, v: s.rx }))) ?? last.rx;
    const steps = shownHorizons.map((m) => localStep(model, o, m));
    const at = steps[shownHorizons.indexOf(horizon)]!;
    const score = scoreReplay(model.horizons.get(horizon)?.nodes.get(o.id)?.replay ?? []);
    rows.push({
      node_id: o.id,
      tech: o.tech,
      method: localMethod(model, o.id)!,
      measured_at: iso(last.t),
      measured_dbm: r2(last.rx),
      reference_dbm: r2(reference),
      steps,
      state_now: rxLevelState(last.rx, reference, o.floor, limits),
      state_forecast: rxLevelState(at.rx_dbm, reference, o.floor, limits),
      checks: score?.n ?? 0,
      rmse_model_db: score && r2(score.rmse_model),
      rmse_persistence_db: score && r2(score.rmse_persistence),
    });
  }

  const measuredScore = (points: RxReplayPoint[]): RxForecastScore['loaded'] => {
    const s = scoreReplay(points);
    return s && { n: s.n, rmse_model_db: r2(s.rmse_model), rmse_persistence_db: r2(s.rmse_persistence), coverage_pct: coverage(points) };
  };
  // Checked forecasts of each technology, including the equipment where nothing beat « le niveau ne change pas »
  const verified = new Map<TechPresetId, RxReplayPoint[]>(
    [...equipment.keys()].map((tech) => [
      tech,
      tech === 'microwave_18ghz'
        ? checks.get(horizon) ? widened.get(horizon)!.flat() : []
        : [...(local.get(tech)?.horizons.get(horizon)?.nodes.values() ?? [])].flatMap((n) => n.replay),
    ])
  );
  const systems = [...equipment].map(([tech, n]): RxForecastSystem => ({
    tech,
    predicted: rows.filter((r) => r.tech === tech).length,
    equipment: n,
    learnt_on: tech === 'microwave_18ghz' ? 'reel' : 'charge',
    loaded: measuredScore(verified.get(tech)!),
  }));

  // Largest expected change first
  const change = (r: RxForecastLink) => Math.abs((r.steps[shownHorizons.indexOf(horizon)]?.rx_dbm ?? r.measured_dbm) - r.measured_dbm);
  rows.sort((a, b) => change(b) - change(a));

  const shownId = rows.some((r) => r.node_id === node) ? node : rows[0]?.node_id;
  const shown = usable.find((l) => l.id === shownId);
  const shownOther = usableOthers.find((o) => o.id === shownId);
  return {
    source_name: sourceName,
    horizon_min: horizon,
    horizons_min: shownHorizons,
    model: { source: RX_FORECAST.source, links: RX_FORECAST.links },
    limits,
    scores,
    systems,
    overall: measuredScore([...verified.values()].flat()),
    widening_db: r2(links.length > 0 ? wideningAt(Math.max(...links.map((l) => l.samples[l.samples.length - 1].t)))(horizon) : 0),
    links: rows,
    without_forecast: [...without].map(([reason, nodes]) => ({ reason, nodes })),
    detail: shown
      ? detailOf(shown, replays.get(shown.id)!, horizon, (m) => stepAt(shown.samples[shown.samples.length - 1].rx, shown.features, m, wideningAt(shown.samples[shown.samples.length - 1].t)(m)))
      : shownOther
        ? detailOf(shownOther, local.get(shownOther.tech)!.horizons.get(horizon)?.nodes.get(shownOther.id)?.replay ?? [], horizon, (m) => localStep(local.get(shownOther.tech)!, shownOther, m))
        : null,
  };
}

function localStep(model: LocalRxModel, o: OtherSystem, minutes: number): RxForecastStep | null {
  const p = predictLocalRx(model, o.id, minutes);
  if (!p) return null;
  const rx = o.samples[o.samples.length - 1].rx + p.change;
  return { minutes, rx_dbm: r2(rx), low_dbm: r2(rx + p.band[0]), high_dbm: r2(rx + p.band[1]) };
}

function detailOf(l: { id: string; samples: RxSample[] }, replay: RxReplayPoint[], horizon: number, step: (minutes: number) => RxForecastStep | null): RxForecastResponse['detail'] {
  const last = l.samples[l.samples.length - 1];
  // A point every 5 min, or 48 points for long horizons, ending exactly at the chosen one
  const n = Math.min(48, Math.max(1, Math.round(horizon / 5)));
  const minutes = Array.from({ length: n }, (_, i) => Math.max(1, Math.round((horizon * (i + 1)) / n)));
  return {
    node_id: l.id,
    measured: l.samples.filter((s) => s.t >= last.t - DAY_MS).map((s) => ({ t: iso(s.t), rx_dbm: r2(s.rx) })),
    replay: replay.filter((p) => p.t >= last.t - DAY_MS).map((p) => ({
      t: iso(p.t),
      measured_dbm: r2(p.measured),
      predicted_dbm: r2(p.predicted),
      low_dbm: r2(p.low),
      high_dbm: r2(p.high),
    })),
    forecast: minutes.flatMap((m) => {
      const s = step(m);
      return s ? [{ ...s, t: iso(last.t + m * 60_000) }] : [];
    }),
  };
}
