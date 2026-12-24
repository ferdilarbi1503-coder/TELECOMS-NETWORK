import { Fragment, useEffect, useMemo, useState } from 'react';
import { Activity, AlertTriangle, Gauge, Info, Radar, RadioTower, Wrench } from 'lucide-react';
import type { SupervisedNode, SupervisionResponse } from '../../shared/types';
import { fr, signedFr } from '../utils/labels';

type Filter = 'toutes' | 'degradation' | 'congestion' | 'brouillage';

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'toutes', label: 'Toutes les interventions' },
  { id: 'degradation', label: 'Dégradations et pannes' },
  { id: 'congestion', label: 'Congestion' },
  { id: 'brouillage', label: 'Brouillage' },
];

const LEVEL_STYLE: Record<SupervisedNode['priority']['level'], string> = {
  P1: 'bg-red-700 text-white',
  P2: 'bg-amber-500 text-white',
  P3: 'bg-blue-100 text-blue-900',
  P4: 'bg-slate-100 text-slate-600',
};

const LEVEL_LABEL: Record<SupervisedNode['priority']['level'], string> = {
  P1: 'Intervention immédiate',
  P2: 'Intervention sous 24 h',
  P3: 'Intervention planifiée',
  P4: 'Surveillance',
};

const DEGRADATION_LABEL: Record<SupervisedNode['degradation']['state'], string> = {
  en_panne: 'Seuil franchi',
  sans_signal: 'Sans signal depuis le début',
  degradation: 'Dégradation en cours',
  stable: 'Stable',
  non_evalue: 'Non évaluée',
};

const CONGESTION_LABEL: Record<SupervisedNode['congestion']['state'], string> = {
  congestionne: 'Congestionnée',
  risque: 'Risque de congestion',
  normal: 'Normale',
  non_mesure: 'Débit non mesuré',
};

const INTERFERENCE_LABEL: Record<SupervisedNode['interference']['state'], string> = {
  inter_sites: 'Entre sites voisins',
  suspecte: 'Suspectée',
  aucune: 'Aucune',
  non_evaluable: 'Non évaluable',
};

const CONFIDENCE_STYLE = {
  élevée: 'text-red-700',
  moyenne: 'text-amber-700',
  faible: 'text-slate-500',
} as const;

function matches(n: SupervisedNode, f: Filter): boolean {
  if (f === 'degradation') return n.degradation.state === 'en_panne' || n.degradation.state === 'degradation';
  if (f === 'congestion') return n.congestion.state === 'congestionne' || n.congestion.state === 'risque';
  if (f === 'brouillage') return n.interference.state === 'suspecte' || n.interference.state === 'inter_sites';
  return n.priority.level !== 'P4';
}

function Kpi({
  icon: Icon,
  label,
  value,
  detail,
  tone,
}: {
  icon: typeof Activity;
  label: string;
  value: number | string;
  detail: string;
  tone: string;
}) {
  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4">
      <div className="text-slate-500 inline-flex items-center gap-1.5">
        <Icon className="w-3.5 h-3.5" aria-hidden />
        {label}
      </div>
      <div className={`text-2xl font-mono font-semibold mt-0.5 ${tone}`}>{value}</div>
      <div className="text-slate-500">{detail}</div>
    </div>
  );
}

/** Radio supervisor: what degrades, what congests, what interferes, why, what to do, in which order. */
export function SupervisionView({ refreshKey }: { refreshKey: string }) {
  const [result, setResult] = useState<SupervisionResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('toutes');
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/supervision', { signal: controller.signal });
        if (!res.ok) throw new Error('Supervision indisponible.');
        setResult(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Erreur réseau');
      }
    })();
    return () => controller.abort();
  }, [refreshKey]);

  const silent = result?.nodes.filter((n) => n.degradation.state === 'sans_signal') ?? [];
  const loadKnown = result?.nodes.some((n) => n.congestion.state !== 'non_mesure') ?? false;
  const interferenceKnown = result?.nodes.some((n) => n.interference.state !== 'non_evaluable') ?? false;
  const rows = useMemo(() => (result ? result.nodes.filter((n) => matches(n, filter)) : []), [result, filter]);

  return (
    <div className="space-y-5 text-xs">
      <div className="border-b border-slate-200 pb-4 space-y-1 max-w-4xl">
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 inline-flex items-center gap-2">
          <Radar className="w-5 h-5 text-blue-700" aria-hidden />
          Superviseur radio
        </h1>
        <p className="text-slate-600">
          Détecte les dégradations avant la panne, les cellules et liaisons qui vont saturer et le brouillage entre sites
          voisins ; donne les causes probables avec leurs preuves, propose les actions à l’équipe Télécom et classe les
          interventions par priorité.
        </p>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-800 rounded-md px-4 py-2.5">{error}</div>}
      {!result && !error && <div className="h-36 bg-white border border-slate-200 rounded-lg animate-pulse" />}

      {result && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <Kpi
              icon={Wrench}
              label="Interventions prioritaires"
              value={result.counts.p1 + result.counts.p2}
              detail={`${result.counts.p1} immédiate(s) · ${result.counts.p2} sous 24 h · ${result.counts.nodes} équipements`}
              tone={result.counts.p1 > 0 ? 'text-red-700' : 'text-slate-900'}
            />
            <Kpi
              icon={Activity}
              label="Dégradations avant panne"
              value={result.counts.degrading}
              detail={`${result.counts.failed} seuil(s) déjà franchi(s)`}
              tone={result.counts.degrading > 0 ? 'text-amber-700' : 'text-slate-900'}
            />
            <Kpi
              icon={Gauge}
              label="Congestion"
              value={loadKnown ? result.counts.congested + result.counts.congestion_risk : '—'}
              detail={!loadKnown ? 'débit non mesuré par la source' : `${result.counts.congested} saturée(s) · ${result.counts.congestion_risk} à risque`}
              tone={result.counts.congested > 0 ? 'text-red-700' : 'text-slate-900'}
            />
            <Kpi
              icon={RadioTower}
              label="Brouillage"
              value={interferenceKnown ? result.counts.interference : '—'}
              detail={!interferenceKnown ? 'SNR non mesuré par la source' : `${result.clusters.length} groupe(s) entre sites voisins · ${result.counts.interference_not_assessable} non évaluable(s)`}
              tone={result.counts.interference > 0 ? 'text-amber-700' : 'text-slate-900'}
            />
          </div>

          {result.clusters.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 space-y-2">
              <h2 className="text-sm font-semibold text-amber-900 inline-flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4" aria-hidden />
                Brouillage entre sites voisins
              </h2>
              <ul className="space-y-1 text-amber-900">
                {result.clusters.map((c) => (
                  <li key={c.nodes.join('|')}>
                    <span className="font-mono font-semibold">{c.nodes.join(' ↔ ')}</span> — {c.summary}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="bg-white border border-slate-200 rounded-lg">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-slate-900">Interventions classées par priorité</h2>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filtrer les interventions">
                {FILTERS.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setFilter(f.id)}
                    aria-pressed={filter === f.id}
                    className={`px-2.5 py-1 rounded-md border cursor-pointer ${
                      filter === f.id
                        ? 'bg-blue-700 border-blue-700 text-white'
                        : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="py-2 px-3 font-medium">Rang</th>
                    <th className="py-2 pr-3 font-medium">Équipement</th>
                    <th className="py-2 pr-3 font-medium">Priorité</th>
                    <th className="py-2 pr-3 font-medium">État radio</th>
                    <th className="py-2 pr-3 font-medium">Cause probable</th>
                    <th className="py-2 pr-3 font-medium">Action proposée</th>
                    <th className="py-2 pr-3 font-medium">Équipe</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-slate-500">
                        Aucune intervention dans cette catégorie.
                      </td>
                    </tr>
                  )}
                  {rows.slice(0, 200).map((n) => {
                    const open = expanded === n.node_id;
                    const action = n.actions[0];
                    return (
                      <Fragment key={n.node_id}>
                        <tr
                          onClick={() => setExpanded(open ? null : n.node_id)}
                          aria-expanded={open}
                          className="border-b border-slate-100 hover:bg-slate-50 cursor-pointer align-top"
                        >
                          <td className="py-2 px-3 font-mono text-slate-500">{n.priority.rank}</td>
                          <td className="py-2 pr-3">
                            <div className="font-mono font-semibold text-slate-900">{n.node_id}</div>
                            <div className="text-slate-500">{n.tech_label ?? '—'}</div>
                          </td>
                          <td className="py-2 pr-3 whitespace-nowrap">
                            <span
                              className={`inline-block px-1.5 py-0.5 rounded font-semibold ${LEVEL_STYLE[n.priority.level]}`}
                              title={LEVEL_LABEL[n.priority.level]}
                            >
                              {n.priority.level}
                            </span>{' '}
                            <span className="font-mono text-slate-500">{n.priority.score}/100</span>
                          </td>
                          <td className="py-2 pr-3 max-w-[260px]">
                            <div className="font-medium text-slate-900">
                              {DEGRADATION_LABEL[n.degradation.state]}
                              {n.degradation.state === 'degradation' && n.degradation.eta_h !== null
                                ? ` · ≈ ${n.degradation.eta_h} h`
                                : ''}
                            </div>
                            <div className="text-slate-500">
                              {[
                                n.congestion.state !== 'non_mesure' &&
                                  `Charge : ${CONGESTION_LABEL[n.congestion.state].toLowerCase()}${n.congestion.load_pct !== null ? ` (${n.congestion.load_pct} %)` : ''}`,
                                n.interference.state !== 'non_evaluable' && `Brouillage : ${INTERFERENCE_LABEL[n.interference.state].toLowerCase()}`,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          </td>
                          <td className="py-2 pr-3 max-w-[260px]">
                            {n.causes[0] ? (
                              <>
                                <div className="text-slate-900">{n.causes[0].label}</div>
                                <div className={CONFIDENCE_STYLE[n.causes[0].confidence]}>
                                  confiance {n.causes[0].confidence}
                                  {n.causes.length > 1 ? ` · +${n.causes.length - 1} autre(s)` : ''}
                                </div>
                              </>
                            ) : (
                              <span className="text-slate-400">aucune anomalie</span>
                            )}
                          </td>
                          <td className="py-2 pr-3 max-w-[340px] text-slate-700">
                            {action ? (
                              <>
                                {action.action}
                                <div className="text-slate-500">{action.urgency}</div>
                              </>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>
                          <td className="py-2 pr-3 whitespace-nowrap text-slate-700">{action?.team ?? '—'}</td>
                        </tr>
                        {open && (
                          <tr className="bg-slate-50 border-b border-slate-200">
                            <td colSpan={7} className="px-4 py-3">
                              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-900">Diagnostic</div>
                                  <p className="text-slate-700">{n.degradation.summary}</p>
                                  {n.degradation.trends.length > 0 && (
                                    <ul className="text-slate-600 font-mono space-y-0.5">
                                      {n.degradation.trends.map((t) => (
                                        <li key={t.metric}>
                                          {t.label} {fr(t.current)} {t.unit} ·{' '}
                                          {t.recovering_from !== null ? `remonte depuis ${fr(t.recovering_from)} ${t.unit}` : `${signedFr(t.slope_per_h)} dB/h`} · seuil{' '}
                                          {fr(t.critical_level)} {t.unit}
                                          {t.eta_h !== null ? ` · ≈ ${fr(t.eta_h)} h` : ''}
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                  {n.congestion.state !== 'non_mesure' && <p className="text-slate-700">{n.congestion.summary}</p>}
                                  {n.interference.state !== 'non_evaluable' && <p className="text-slate-700">{n.interference.summary}</p>}
                                  <p className="text-slate-500">
                                    Basé sur : {n.data_basis.join(' et ') || '—'}
                                    {n.failure_probability !== null
                                      ? ` · risque de panne ${Math.round(n.failure_probability * 100)} % (${result.horizon_h} h)`
                                      : ''}
                                  </p>
                                </div>
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-900">Causes probables et preuves</div>
                                  {n.causes.length === 0 && <p className="text-slate-500">Aucune.</p>}
                                  <ul className="space-y-1.5">
                                    {n.causes.map((c) => (
                                      <li key={c.id}>
                                        <span className="text-slate-900">{c.label}</span>{' '}
                                        <span className={CONFIDENCE_STYLE[c.confidence]}>({c.confidence})</span>
                                        <ul className="list-disc list-inside text-slate-600">
                                          {c.evidence.map((e) => (
                                            <li key={e}>{e}</li>
                                          ))}
                                        </ul>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-900">Actions proposées à l’équipe</div>
                                  {n.actions.length === 0 && <p className="text-slate-500">Aucune.</p>}
                                  <ol className="list-decimal list-inside space-y-1 text-slate-700">
                                    {n.actions.map((a) => (
                                      <li key={a.id}>
                                        {a.action}{' '}
                                        <span className="text-slate-500">
                                          — {a.team}, {a.urgency}
                                        </span>
                                      </li>
                                    ))}
                                  </ol>
                                  <div className="font-semibold text-slate-900 pt-1">
                                    Calcul de la priorité ({n.priority.score}/100)
                                  </div>
                                  <ul className="text-slate-600 space-y-0.5">
                                    {n.priority.factors.length === 0 && <li>Aucun facteur de risque.</li>}
                                    {n.priority.factors.map((f) => (
                                      <li key={f.label} className="flex justify-between gap-3">
                                        <span>{f.label}</span>
                                        <span className="font-mono">+{f.points}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {rows.length > 200 && (
              <div className="px-4 py-2 text-slate-500 border-t border-slate-200">
                200 premières lignes affichées sur {rows.length}.
              </div>
            )}
          </div>

          {silent.length > 0 && (
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2">
              <h2 className="text-sm font-semibold text-slate-900">Sans signal depuis le début des données ({silent.length})</h2>
              <p className="text-slate-600">
                Ces liaisons étaient déjà coupées à la première alarme reçue et n’ont jamais retrouvé de signal : elles sont
                probablement hors service, et ne sont donc pas classées parmi les urgences.
              </p>
              <p className="font-mono text-slate-900">{silent.map((n) => n.node_id).join(' · ')}</p>
              <p className="text-slate-600">
                {silent[0].actions[0]?.action} <span className="text-slate-500">— {silent[0].actions[0]?.team}</span>
              </p>
            </div>
          )}

          <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-1.5 text-slate-600">
            <div className="font-semibold text-slate-900 inline-flex items-center gap-1.5">
              <Info className="w-3.5 h-3.5" aria-hidden />
              Méthode et limites
            </div>
            <ul className="list-disc list-inside space-y-0.5">
              {result.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
              <li>
                Priorité : P1 ≥ 60 (intervention immédiate), P2 ≥ 35 (sous 24 h), P3 ≥ 15 (planifiée), P4 (surveillance).
              </li>
            </ul>
          </div>
        </>
      )}
    </div>
  );
}

/** Top of the supervisor's ranking, for the dashboard. */
export function TopInterventions({ refreshKey, onOpen }: { refreshKey: string; onOpen: () => void }) {
  const [result, setResult] = useState<SupervisionResponse | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/supervision', { signal: controller.signal });
        if (res.ok) setResult(await res.json());
      } catch {
        // the full view reports the error
      }
    })();
    return () => controller.abort();
  }, [refreshKey]);

  const top = (result?.nodes ?? []).filter((n) => n.priority.level !== 'P4').slice(0, 5);

  return (
    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden text-xs">
      <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5">
          <Wrench className="w-4 h-4 text-blue-700" aria-hidden />
          Interventions prioritaires
        </h2>
        <button type="button" onClick={onOpen} className="text-blue-700 hover:underline cursor-pointer">
          Ouvrir le superviseur
        </button>
      </div>
      {!result && <div className="h-24 animate-pulse" />}
      {result && top.length === 0 && (
        <div className="px-5 py-4 text-slate-500">Aucune intervention nécessaire : tous les équipements sont en surveillance simple.</div>
      )}
      <div className="divide-y divide-slate-100">
        {top.map((n) => (
          <div key={n.node_id} className="px-5 py-3 flex flex-col md:flex-row md:items-start justify-between gap-2">
            <div className="space-y-0.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`inline-block px-1.5 py-0.5 rounded font-semibold ${LEVEL_STYLE[n.priority.level]}`}>
                  {n.priority.level}
                </span>
                <span className="font-mono font-semibold text-slate-900">{n.node_id}</span>
                <span className="text-slate-500">
                  {DEGRADATION_LABEL[n.degradation.state]}
                  {n.degradation.state === 'degradation' && n.degradation.eta_h !== null ? ` · ≈ ${n.degradation.eta_h} h` : ''}
                </span>
              </div>
              <div className="text-slate-700">{n.causes[0]?.label ?? '—'}</div>
              <div className="text-slate-500">{n.degradation.summary}</div>
            </div>
            <div className="md:text-right md:max-w-[45%] text-slate-600">
              {n.actions[0] ? (
                <>
                  {n.actions[0].action}
                  <div className="text-slate-500">
                    {n.actions[0].team} · {n.actions[0].urgency}
                  </div>
                </>
              ) : (
                '—'
              )}
            </div>
          </div>
        ))}
      </div>
      {result && result.counts.silent > 0 && (
        <div className="px-5 py-2.5 border-t border-slate-100 text-slate-500">
          À part : {result.counts.silent} liaison(s) sans signal depuis le début des données, probablement hors service (
          {result.nodes.filter((n) => n.degradation.state === 'sans_signal').slice(0, 5).map((n) => n.node_id).join(', ')}
          {result.counts.silent > 5 ? '…' : ''}).
        </div>
      )}
    </div>
  );
}
