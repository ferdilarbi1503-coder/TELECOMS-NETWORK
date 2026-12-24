import { Fragment, useEffect, useState } from 'react';
import { AlertTriangle, Info, TrendingUp } from 'lucide-react';
import { failureHorizonH, formatHorizon } from '../../shared/horizon';
import type { FailureClassMetrics, FailureFactor, FailurePredictionResponse, FailureRiskNode } from '../../shared/types';
import { dateTime, fr } from '../utils/labels';
import { errorText } from '../utils/errors';

const LEVEL_STYLE: Record<NonNullable<FailureRiskNode['level']>, string> = {
  élevé: 'text-red-700 font-semibold',
  moyen: 'text-amber-700 font-semibold',
  faible: 'text-emerald-700',
};

function formatTs(iso: string | null): string {
  return iso ? `${dateTime(iso)} UTC` : '—';
}

const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(0)} %`);
const factorValue = (f: FailureFactor) => (f.feature === 'hours_since_major' ? `${f.value.toFixed(1)} h` : String(f.value));
const num = (v: number | null) => (v === null ? '—' : v.toFixed(2));

function MetricsRow({ label, m, hint }: { label: string; m: FailureClassMetrics; hint?: string }) {
  return (
    <tr className="border-b border-slate-100">
      <td className="py-1.5 pr-3" title={hint}>
        {label}
      </td>
      <td className="py-1.5 pr-3 text-right font-mono">{pct(m.precision)}</td>
      <td className="py-1.5 pr-3 text-right font-mono">{pct(m.recall)}</td>
      <td className="py-1.5 pr-3 text-right font-mono">{num(m.f1)}</td>
      <td className="py-1.5 text-right font-mono">{num(m.auc)}</td>
    </tr>
  );
}

/** Failure risk per equipment, learned from the alarm history, with its evaluation. */
export function FailurePredictionView({ refreshKey, horizonMinutes }: { refreshKey: string; horizonMinutes: number }) {
  const horizon = failureHorizonH(horizonMinutes);
  const [result, setResult] = useState<FailurePredictionResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    (async () => {
      try {
        const res = await fetch(`/api/prediction?horizon_h=${horizon}`, { signal: controller.signal });
        if (!res.ok) throw new Error('Prédiction indisponible.');
        setResult(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(errorText(err, 'Erreur réseau'));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [horizon, refreshKey]);

  const [showAll, setShowAll] = useState(false);
  const atRisk = result?.nodes.filter((n) => n.level === 'élevé').length ?? 0;

  return (
    <div className="space-y-5 text-xs">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-4">
        <div className="max-w-3xl space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 inline-flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-blue-700" />
            Prédiction de pannes
          </h1>
          <p className="text-slate-600">{result?.failure_definition ?? 'Risque de panne par équipement, appris sur l’historique des alarmes.'}</p>
        </div>
        <div className="text-right text-slate-600">
          Risque à <span className="font-mono font-semibold text-slate-900">{horizon} h</span>
          {horizon * 60 !== horizonMinutes && (
            <div className="text-[11px] text-slate-500">durée choisie : {formatHorizon(horizonMinutes)} ; les pannes se calculent par heure entière</div>
          )}
        </div>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-800 rounded-md px-4 py-2.5">{error}</div>}
      {loading && !result && <div className="h-36 bg-white border border-slate-200 rounded-lg animate-pulse" />}

      {result && (
        <>
          {result.status !== 'trained' && (
            <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-md px-4 py-2.5 flex gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              {result.message}
            </div>
          )}

          {result.evaluation && result.evaluation.model.f1 !== null && result.evaluation.model.f1 < 0.3 && (
            <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-md px-4 py-2.5 flex gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                Modèle peu fiable à {result.horizon_h} h : sur la période de test, {pct(result.evaluation.model.precision)} de ses alertes étaient de
                vraies pannes et {pct(result.evaluation.model.recall)} des pannes ont été annoncées. Utilisez ce classement comme une
                indication, pas comme une alerte.
              </span>
            </div>
          )}

          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-slate-500">Équipements à risque élevé</div>
              <div className="text-2xl font-mono font-semibold text-red-700">
                {result.status === 'trained' ? atRisk : '—'}
                <span className="text-xs font-normal text-slate-500"> / {result.nodes.length}</span>
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-slate-500">Alarmes apprises</div>
              <div className="text-2xl font-mono font-semibold text-slate-900">{result.data.alarms}</div>
              <div className="text-slate-500">
                {formatTs(result.data.first_at)} → {formatTs(result.data.last_at)}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-slate-500">Fenêtres d’apprentissage</div>
              <div className="text-2xl font-mono font-semibold text-slate-900">{result.data.snapshots}</div>
              <div className="text-slate-500">
                {result.data.failures} panne(s) observée(s) · {result.data.positives} fenêtre(s) avant panne · pas{' '}
                {result.step_min} min
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-slate-500">Risque calculé pour</div>
              <div className="text-sm font-mono font-semibold text-slate-900 pt-1.5">{formatTs(result.predicted_at)}</div>
              <div className="text-slate-500">{result.predicted_at_source}</div>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900">Risque de panne par équipement (dans {result.horizon_h} h)</h2>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="py-1.5 pr-3 font-medium">Équipement</th>
                    <th className="py-1.5 pr-3 font-medium text-right">Probabilité</th>
                    <th className="py-1.5 pr-3 font-medium">Risque</th>
                    <th className="py-1.5 pr-3 font-medium">Principal facteur</th>
                    <th className="py-1.5 pr-3 font-medium text-right">Alarmes 24 h</th>
                    <th className="py-1.5 pr-3 font-medium text-right">Actives</th>
                    <th className="py-1.5 font-medium">Dernière alarme majeure</th>
                  </tr>
                </thead>
                <tbody>
                  {result.nodes.slice(0, showAll ? 200 : 10).map((n) => (
                    <Fragment key={n.node_id}>
                      <tr
                        onClick={() => setExpanded(expanded === n.node_id ? null : n.node_id)}
                        className="border-b border-slate-100 hover:bg-slate-50 cursor-pointer"
                        aria-expanded={expanded === n.node_id}
                      >
                        <td className="py-1.5 pr-3 font-mono text-slate-900">{n.node_id}</td>
                        <td className="py-1.5 pr-3 text-right font-mono">{n.probability === null ? '—' : `${fr(n.probability * 100)} %`}</td>
                        <td className={`py-1.5 pr-3 ${n.level ? LEVEL_STYLE[n.level] : 'text-slate-400'}`}>
                          {n.level ?? 'non calculé'}
                        </td>
                        <td className="py-1.5 pr-3 text-slate-700">
                          {n.alarm_count === 0 ? (
                            <span className="text-slate-400" title="Le risque affiché est celui d’un équipement sans aucune alarme : rien ne permet de l’affiner.">
                              aucune alarme reçue de cet équipement
                            </span>
                          ) : n.factors[0] ? (
                            `${n.factors[0].label} : ${factorValue(n.factors[0])}`
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="py-1.5 pr-3 text-right font-mono">{n.alarms_24h}</td>
                        <td className="py-1.5 pr-3 text-right font-mono">{n.active_alarms}</td>
                        <td className="py-1.5 font-mono whitespace-nowrap">{formatTs(n.last_major_at)}</td>
                      </tr>
                      {expanded === n.node_id && n.factors.length > 0 && (
                        <tr className="bg-slate-50">
                          <td colSpan={7} className="py-2 px-3">
                            <div className="text-slate-500 mb-1">Ce qui augmente le risque (contribution au score du modèle) :</div>
                            <ul className="list-disc list-inside space-y-0.5 text-slate-700">
                              {n.factors.map((f) => (
                                <li key={f.feature}>
                                  {f.label} : <span className="font-mono">{factorValue(f)}</span>{' '}
                                  <span className="text-slate-500 font-mono">(+{f.contribution.toFixed(2)})</span>
                                </li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            {result.nodes.length > 10 && (
              <button type="button" onClick={() => setShowAll((v) => !v)} className="text-blue-700 hover:underline cursor-pointer">
                {showAll ? 'Afficher seulement les 10 premiers' : `Afficher les ${Math.min(200, result.nodes.length)} équipements`}
              </button>
            )}
            {result.threshold !== null && (
              <div className="text-slate-500">
                Seuil « élevé » : probabilité ≥ {pct(result.threshold)} (choisi sur l’entraînement pour le meilleur F1) ·
                « moyen » : au moins la moitié de ce seuil.
              </div>
            )}
          </div>

          {result.evaluation && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-semibold text-slate-900">Évaluation sur une période jamais vue</h2>
                {!result.evaluation.reliable && <span className="text-amber-700">Indicatif : peu de pannes en test</span>}
              </div>
              <p className="text-slate-600">
                Entraînement : {formatTs(result.evaluation.train.from)} → {formatTs(result.evaluation.train.to)} (
                {result.evaluation.train.samples} fenêtres, {result.evaluation.train.failures} pannes) · Test :{' '}
                {formatTs(result.evaluation.test.from)} → {formatTs(result.evaluation.test.to)} ({result.evaluation.test.samples}{' '}
                fenêtres, {result.evaluation.test.failures} pannes). Les scores portent sur les fenêtres.
              </p>
              <table className="w-full max-w-2xl text-left text-[11px]">
                <thead className="text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="py-1.5 pr-3 font-medium">Méthode</th>
                    <th className="py-1.5 pr-3 font-medium text-right" title="Parmi les alertes données, part de vraies pannes">
                      Précision
                    </th>
                    <th className="py-1.5 pr-3 font-medium text-right" title="Parmi les pannes réelles, part annoncée à l’avance">
                      Rappel
                    </th>
                    <th className="py-1.5 pr-3 font-medium text-right">F1</th>
                    <th className="py-1.5 font-medium text-right" title="0,5 = hasard, 1 = classement parfait">
                      AUC
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <MetricsRow label="Modèle appris" m={result.evaluation.model} />
                  <MetricsRow label="Règle naïve (référence)" m={result.evaluation.baseline} hint={result.evaluation.baseline_label} />
                </tbody>
              </table>
              <p className="text-slate-500">{result.evaluation.baseline_label}</p>
            </div>
          )}

          {result.coefficients.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2">
              <h2 className="text-sm font-semibold text-slate-900">Ce que le modèle a appris</h2>
              <p className="text-slate-500">
                Poids sur les variables standardisées : positif = augmente le risque, négatif = le diminue.
              </p>
              <ul className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-0.5">
                {result.coefficients.map((c) => (
                  <li key={c.feature} className="flex justify-between gap-3 border-b border-slate-100 py-0.5">
                    <span className="text-slate-700">{c.label}</span>
                    <span className={`font-mono ${c.weight > 0 ? 'text-red-700' : c.weight < 0 ? 'text-emerald-700' : 'text-slate-500'}`}>
                      {c.weight > 0 ? '+' : ''}
                      {c.weight.toFixed(2)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="space-y-1.5 text-[11px] text-slate-500 leading-relaxed">
            <p className="flex gap-1.5">
              <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              {result.method}
            </p>
            {result.notes.map((n, i) => (
              <p key={i} className="flex gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-600" />
                {n}
              </p>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
