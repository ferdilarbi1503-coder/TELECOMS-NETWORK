import { Fragment, useEffect, useState } from 'react';
import { Check, Info, Leaf, Moon, PowerOff, X, Zap } from 'lucide-react';
import type { EnergyAction, EnergyResponse, TeamDecision } from '../../shared/types';

type Filter = 'propositions' | 'toutes';

const KIND_LABEL: Record<EnergyAction['kind'], string> = {
  veille_cellule: 'Veille de la cellule',
  veille_partielle: 'Veille partielle',
};

const num = (v: number | null, unit: string, digits = 0) =>
  v === null ? '—' : `${v.toFixed(digits).replace('.', ',')} ${unit}`;

/** Energy saving: sleep proposals for low-activity cells, validated or rejected by the team. */
export function EnergyView({ refreshKey }: { refreshKey: string }) {
  const [result, setResult] = useState<EnergyResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('propositions');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/energy', { signal: controller.signal });
        if (!res.ok) throw new Error('Économie d’énergie indisponible.');
        setResult(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Erreur réseau');
      }
    })();
    return () => controller.abort();
  }, [refreshKey]);

  const decide = async (a: EnergyAction, status: TeamDecision['status'] | null) => {
    setPending(a.id);
    try {
      const res = await fetch('/api/energy/decision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: a.id, status }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? 'Décision non enregistrée.');
      // Kept in memory but not written to the decisions file: say so
      setError(body?.warning ?? null);
      setResult((prev) => {
        if (!prev) return prev;
        const nodes = prev.nodes.map((n) =>
          n.action?.id === a.id ? { ...n, action: { ...n.action, decision: body.decision } } : n
        );
        const actions = nodes.flatMap((n) => (n.action ? [n.action] : []));
        return {
          ...prev,
          nodes,
          counts: {
            ...prev.counts,
            validated: actions.filter((x) => x.decision?.status === 'validée').length,
            rejected: actions.filter((x) => x.decision?.status === 'rejetée').length,
          },
        };
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur réseau');
    } finally {
      setPending(null);
    }
  };

  const shown = result ? result.nodes.filter((n) => filter === 'toutes' || n.action !== null) : [];

  return (
    <div className="space-y-5 text-xs">
      <div className="border-b border-slate-200 pb-4 space-y-1 max-w-4xl">
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 inline-flex items-center gap-2">
          <Leaf className="w-5 h-5 text-blue-700" aria-hidden />
          Économie d’énergie
        </h1>
        <p className="text-slate-600">
          Repère les périodes de faible activité des cellules dans la charge mesurée et propose une mise en veille : de
          la cellule entière quand une cellule voisine reprend son trafic, ou partielle (une branche d’émission, des
          TRX). Le gain est estimé avec un modèle de consommation publié. L’équipe valide ou rejette chaque proposition ;
          rien n’est envoyé aux équipements.
        </p>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-800 rounded-md px-4 py-2.5">{error}</div>}
      {!result && !error && <div className="h-36 bg-white border border-slate-200 rounded-lg animate-pulse" />}

      {result && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-slate-500 inline-flex items-center gap-1.5">
                <Moon className="w-3.5 h-3.5" aria-hidden />
                Cellules à mettre en veille
              </div>
              <div className="text-2xl font-mono font-semibold mt-0.5 text-slate-900">{result.counts.candidates}</div>
              <div className="text-slate-500">
                {result.counts.full_sleep} complète(s) · {result.counts.partial_sleep} partielle(s) · {result.counts.cells}{' '}
                cellule(s)
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-slate-500 inline-flex items-center gap-1.5">
                <Zap className="w-3.5 h-3.5" aria-hidden />
                Puissance économisée
              </div>
              <div className="text-2xl font-mono font-semibold mt-0.5 text-slate-900">{num(result.total_saving_w, 'W')}</div>
              <div className="text-slate-500">pendant les périodes de veille (estimation)</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-slate-500 inline-flex items-center gap-1.5">
                <Leaf className="w-3.5 h-3.5" aria-hidden />
                Énergie sur la période observée
              </div>
              <div className="text-2xl font-mono font-semibold mt-0.5 text-slate-900">
                {num(result.total_saving_kwh_observed, 'kWh', 2)}
              </div>
              <div className="text-slate-500">si les veilles avaient été appliquées</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-slate-500 inline-flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5" aria-hidden />
                Décisions
              </div>
              <div className="text-2xl font-mono font-semibold mt-0.5 text-slate-900">
                {result.counts.validated + result.counts.rejected}/{result.counts.candidates}
              </div>
              <div className="text-slate-500">
                {result.counts.validated} validée(s) · {result.counts.rejected} rejetée(s)
              </div>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-slate-900">Propositions de mise en veille</h2>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filtrer">
                {(
                  [
                    { id: 'propositions', label: `Propositions (${result.counts.candidates})` },
                    { id: 'toutes', label: `Tous les équipements (${result.nodes.length})` },
                  ] as { id: Filter; label: string }[]
                ).map((f) => (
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
                    <th className="py-2 px-3 font-medium">Équipement</th>
                    <th className="py-2 pr-3 font-medium text-right">Charge moy.</th>
                    <th className="py-2 pr-3 font-medium text-right">Conso. estimée</th>
                    <th className="py-2 pr-3 font-medium">Proposition</th>
                    <th className="py-2 pr-3 font-medium">Période</th>
                    <th className="py-2 pr-3 font-medium text-right">Gain</th>
                    <th className="py-2 pr-3 font-medium">Décision</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-slate-500">
                        Aucune cellule en faible activité : pas de mise en veille à proposer.
                        {result.counts.links > 0 && result.counts.cells === 0
                          ? ' Le jeu de données ne contient que des faisceaux hertziens.'
                          : ''}
                      </td>
                    </tr>
                  )}
                  {shown.slice(0, 300).map((n) => {
                    const a = n.action;
                    const open = a !== null && expanded === a.id;
                    return (
                      <Fragment key={n.node_id}>
                        <tr
                          onClick={() => a && setExpanded(open ? null : a.id)}
                          aria-expanded={a ? open : undefined}
                          className={`border-b border-slate-100 align-top ${a ? 'hover:bg-slate-50 cursor-pointer' : ''}`}
                        >
                          <td className="py-2 px-3">
                            <div className="font-mono font-semibold text-slate-900">{n.node_id}</div>
                            <div className="text-slate-500">{n.tech_label ?? '—'}</div>
                          </td>
                          <td className="py-2 pr-3 text-right font-mono text-slate-700">{num(n.load_avg_pct, '%')}</td>
                          <td className="py-2 pr-3 text-right font-mono text-slate-700">{num(n.power_w, 'W')}</td>
                          <td className="py-2 pr-3 max-w-[360px] text-slate-700">
                            {a ? (
                              <>
                                <div className="font-medium text-slate-900 inline-flex items-center gap-1">
                                  {a.kind === 'veille_cellule' ? (
                                    <PowerOff className="w-3.5 h-3.5" aria-hidden />
                                  ) : (
                                    <Moon className="w-3.5 h-3.5" aria-hidden />
                                  )}
                                  {KIND_LABEL[a.kind]}
                                </div>
                                <div>{a.action}</div>
                              </>
                            ) : (
                              <span className="text-slate-500">{n.reason}</span>
                            )}
                          </td>
                          <td className="py-2 pr-3 max-w-[240px] text-slate-600">{a?.window ?? '—'}</td>
                          <td className="py-2 pr-3 text-right whitespace-nowrap">
                            {a ? (
                              <>
                                <div className="font-mono font-semibold text-slate-900">−{a.saving_w} W</div>
                                <div className="text-slate-500">
                                  {a.saving_kwh_day !== null
                                    ? `${a.saving_kwh_day.toFixed(2).replace('.', ',')} kWh/jour`
                                    : `${a.saving_kwh_observed.toFixed(2).replace('.', ',')} kWh sur ${n.observed_h.toString().replace('.', ',')} h`}
                                </div>
                              </>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>
                          <td className="py-2 pr-3 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                            {!a ? (
                              <span className="text-slate-400">—</span>
                            ) : a.decision ? (
                              <div className="space-y-0.5">
                                <span
                                  className={`inline-flex items-center gap-1 font-semibold ${
                                    a.decision.status === 'validée' ? 'text-emerald-700' : 'text-slate-500'
                                  }`}
                                >
                                  {a.decision.status === 'validée' ? (
                                    <Check className="w-3.5 h-3.5" aria-hidden />
                                  ) : (
                                    <X className="w-3.5 h-3.5" aria-hidden />
                                  )}
                                  {a.decision.status === 'validée' ? 'Validée' : 'Rejetée'}
                                </span>
                                <div>
                                  <button
                                    type="button"
                                    disabled={pending === a.id}
                                    onClick={() => decide(a, null)}
                                    className="text-blue-700 hover:underline cursor-pointer disabled:opacity-50"
                                  >
                                    Annuler
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex gap-1.5">
                                <button
                                  type="button"
                                  disabled={pending === a.id}
                                  onClick={() => decide(a, 'validée')}
                                  className="px-2 py-1 rounded-md border border-emerald-600 text-emerald-700 hover:bg-emerald-50 cursor-pointer disabled:opacity-50"
                                >
                                  Valider
                                </button>
                                <button
                                  type="button"
                                  disabled={pending === a.id}
                                  onClick={() => decide(a, 'rejetée')}
                                  className="px-2 py-1 rounded-md border border-slate-300 text-slate-600 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                                >
                                  Rejeter
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                        {open && a && (
                          <tr className="bg-slate-50 border-b border-slate-200">
                            <td colSpan={7} className="px-4 py-3">
                              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-900">Preuves et calcul</div>
                                  <ul className="list-disc list-inside text-slate-700 space-y-0.5">
                                    {a.evidence.map((e) => (
                                      <li key={e}>{e}</li>
                                    ))}
                                  </ul>
                                  <p className="text-slate-500">
                                    Équipe : {a.team} · confiance {a.confidence}
                                    {n.tx_w !== null ? ` · puissance émise mesurée ${n.tx_w.toString().replace('.', ',')} W` : ''}
                                  </p>
                                </div>
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-900">Précaution</div>
                                  <p className="text-slate-700">{a.precaution}</p>
                                  <div className="font-semibold text-slate-900 pt-1">Réveil</div>
                                  <p className="text-slate-700">{a.wake_up}</p>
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
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-1.5">
              <div className="font-semibold text-slate-900">Modèle de consommation</div>
              <p className="text-slate-700">{result.model.name}</p>
              <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-slate-700">
                <dt className="text-slate-500 font-sans">Chaînes par cellule</dt>
                <dd>{result.model.n_trx}</dd>
                <dt className="text-slate-500 font-sans">P0 (à vide)</dt>
                <dd>{result.model.p0_w} W</dd>
                <dt className="text-slate-500 font-sans">Δp (pente de charge)</dt>
                <dd>{result.model.delta_p.toString().replace('.', ',')}</dd>
                <dt className="text-slate-500 font-sans">P veille</dt>
                <dd>{result.model.p_sleep_w} W</dd>
              </dl>
              <p className="text-slate-500">{result.model.reference}</p>
            </div>
            <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg p-4 space-y-1.5 text-slate-600">
              <div className="font-semibold text-slate-900 inline-flex items-center gap-1.5">
                <Info className="w-3.5 h-3.5" aria-hidden />
                Méthode et limites
              </div>
              <ul className="list-disc list-inside space-y-0.5">
                {result.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
                <li>Les décisions sont enregistrées par le serveur dans un fichier local (data/decisions.json), avec leur historique : elles sont conservées au redémarrage.</li>
              </ul>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
