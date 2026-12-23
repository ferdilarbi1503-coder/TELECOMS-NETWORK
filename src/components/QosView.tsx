import { Fragment, useEffect, useMemo, useState } from 'react';
import { Antenna, Check, Info, Layers, RadioTower, SlidersHorizontal, Waves, X, Zap } from 'lucide-react';
import type { QosDecision, QosLever, QosNode, QosRecommendation, QosResponse } from '../../shared/types';

type Filter = 'toutes' | 'a_decider' | QosLever;

const LEVERS: { id: QosLever; label: string; icon: typeof Zap; detail: string }[] = [
  { id: 'modulation', label: 'Modulation', icon: Waves, detail: 'ACM, ordre de modulation' },
  { id: 'puissance', label: 'Puissance', icon: Zap, detail: 'ATPC, puissance, marge' },
  { id: 'beamforming', label: 'Beamforming', icon: Antenna, detail: 'faisceaux 5G, MU-MIMO, mmWave' },
  { id: 'ressources', label: 'Ressources radio', icon: Layers, detail: 'délestage, canal, porteuse' },
];

const LEVER_LABEL: Record<QosLever, string> = {
  modulation: 'Modulation',
  puissance: 'Puissance',
  beamforming: 'Beamforming',
  ressources: 'Ressources',
};

const GOAL_STYLE: Record<QosRecommendation['goal'], string> = {
  'Rétablir la qualité': 'bg-red-50 text-red-800 border-red-200',
  'Réduire le brouillage': 'bg-amber-50 text-amber-900 border-amber-200',
  'Augmenter la capacité': 'bg-blue-50 text-blue-900 border-blue-200',
  'Réduire la puissance émise': 'bg-emerald-50 text-emerald-900 border-emerald-200',
};

const CONFIDENCE_STYLE = {
  élevée: 'text-slate-900',
  moyenne: 'text-slate-600',
  faible: 'text-slate-400',
} as const;

const modLabel = (m: number | null) => (m === null ? '—' : m === 4 ? 'QPSK' : `${m}-QAM`);
const num = (v: number | null, unit: string, digits = 1) =>
  v === null ? '—' : `${v.toFixed(digits).replace('.', ',')} ${unit}`;

interface Row {
  node: QosNode;
  rec: QosRecommendation;
}

function matches(r: QosRecommendation, f: Filter): boolean {
  if (f === 'toutes') return true;
  if (f === 'a_decider') return r.decision === null;
  return r.lever === f;
}

/** QoS optimisation: proposed settings per lever, validated or rejected by the team. */
export function QosView({ refreshKey }: { refreshKey: string }) {
  const [result, setResult] = useState<QosResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('toutes');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/qos', { signal: controller.signal });
        if (!res.ok) throw new Error('Optimisation QoS indisponible.');
        setResult(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Erreur réseau');
      }
    })();
    return () => controller.abort();
  }, [refreshKey]);

  const rows: Row[] = useMemo(
    () => (result ? result.nodes.flatMap((node) => node.recommendations.map((rec) => ({ node, rec }))) : []),
    [result]
  );
  const shown = rows.filter((r) => matches(r.rec, filter));
  const quiet = result ? result.nodes.filter((n) => n.recommendations.length === 0) : [];

  const decide = async (rec: QosRecommendation, status: QosDecision['status'] | null) => {
    setPending(rec.id);
    try {
      const res = await fetch('/api/qos/decision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: rec.id, status }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? 'Décision non enregistrée.');
      // Kept in memory but not written to the decisions file: say so
      setError(body?.warning ?? null);
      setResult((prev) => {
        if (!prev) return prev;
        const nodes = prev.nodes.map((n) => ({
          ...n,
          recommendations: n.recommendations.map((r) => (r.id === rec.id ? { ...r, decision: body.decision } : r)),
        }));
        const all = nodes.flatMap((n) => n.recommendations);
        return {
          ...prev,
          nodes,
          counts: {
            ...prev.counts,
            validated: all.filter((r) => r.decision?.status === 'validée').length,
            rejected: all.filter((r) => r.decision?.status === 'rejetée').length,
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

  const pendingCount = rows.filter((r) => r.rec.decision === null).length;

  return (
    <div className="space-y-5 text-xs">
      <div className="border-b border-slate-200 pb-4 space-y-1 max-w-4xl">
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 inline-flex items-center gap-2">
          <SlidersHorizontal className="w-5 h-5 text-blue-700" aria-hidden />
          Optimisation de la qualité de service
        </h1>
        <p className="text-slate-600">
          Propose, pour chaque équipement, des réglages de modulation, de puissance d’émission, de beamforming et de
          ressources radio, avec les mesures qui les justifient et le gain attendu. L’équipe valide ou rejette chaque
          proposition ; rien n’est envoyé aux équipements.
        </p>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-800 rounded-md px-4 py-2.5">{error}</div>}
      {!result && !error && <div className="h-36 bg-white border border-slate-200 rounded-lg animate-pulse" />}

      {result && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
            {LEVERS.map((l) => (
              <div key={l.id} className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-slate-500 inline-flex items-center gap-1.5">
                  <l.icon className="w-3.5 h-3.5" aria-hidden />
                  {l.label}
                </div>
                <div className="text-2xl font-mono font-semibold mt-0.5 text-slate-900">{result.counts.by_lever[l.id]}</div>
                <div className="text-slate-500">{l.detail}</div>
              </div>
            ))}
            <div className="bg-white border border-slate-200 rounded-lg p-4">
              <div className="text-slate-500 inline-flex items-center gap-1.5">
                <Check className="w-3.5 h-3.5" aria-hidden />
                Décisions
              </div>
              <div className="text-2xl font-mono font-semibold mt-0.5 text-slate-900">
                {result.counts.validated + result.counts.rejected}/{result.counts.recommendations}
              </div>
              <div className="text-slate-500">
                {result.counts.validated} validée(s) · {result.counts.rejected} rejetée(s)
              </div>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-slate-900">
                Propositions de réglage{' '}
                <span className="font-normal text-slate-500">
                  ({result.counts.with_recommendations} équipement(s) sur {result.counts.nodes})
                </span>
              </h2>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filtrer les propositions">
                {(
                  [
                    { id: 'toutes', label: 'Toutes' },
                    { id: 'a_decider', label: `À décider (${pendingCount})` },
                    ...LEVERS.map((l) => ({ id: l.id, label: l.label })),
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
                    <th className="py-2 pr-3 font-medium">Levier · objectif</th>
                    <th className="py-2 pr-3 font-medium">Proposition</th>
                    <th className="py-2 pr-3 font-medium">Gain attendu</th>
                    <th className="py-2 pr-3 font-medium">Confiance</th>
                    <th className="py-2 pr-3 font-medium">Décision</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.length === 0 && (
                    <tr>
                      <td colSpan={6} className="py-6 text-center text-slate-500">
                        Aucune proposition dans cette catégorie.
                      </td>
                    </tr>
                  )}
                  {shown.slice(0, 300).map(({ node, rec }) => {
                    const open = expanded === rec.id;
                    return (
                      <Fragment key={rec.id}>
                        <tr
                          onClick={() => setExpanded(open ? null : rec.id)}
                          aria-expanded={open}
                          className="border-b border-slate-100 hover:bg-slate-50 cursor-pointer align-top"
                        >
                          <td className="py-2 px-3">
                            <div className="font-mono font-semibold text-slate-900">{node.node_id}</div>
                            <div className="text-slate-500">{node.tech_label ?? '—'}</div>
                          </td>
                          <td className="py-2 pr-3 whitespace-nowrap">
                            <div className="font-medium text-slate-900">{LEVER_LABEL[rec.lever]}</div>
                            <span className={`inline-block mt-0.5 px-1.5 py-0.5 rounded border ${GOAL_STYLE[rec.goal]}`}>
                              {rec.goal}
                            </span>
                          </td>
                          <td className="py-2 pr-3 max-w-[380px] text-slate-700">
                            {rec.action}
                            {(rec.current || rec.proposed) && (
                              <div className="font-mono text-slate-500 mt-0.5">
                                {rec.current ?? '—'} → {rec.proposed ?? '—'}
                              </div>
                            )}
                          </td>
                          <td className="py-2 pr-3 max-w-[300px] text-slate-700">{rec.expected_gain}</td>
                          <td className={`py-2 pr-3 whitespace-nowrap ${CONFIDENCE_STYLE[rec.confidence]}`}>{rec.confidence}</td>
                          <td className="py-2 pr-3 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                            {rec.decision ? (
                              <div className="space-y-0.5">
                                <span
                                  className={`inline-flex items-center gap-1 font-semibold ${
                                    rec.decision.status === 'validée' ? 'text-emerald-700' : 'text-slate-500'
                                  }`}
                                >
                                  {rec.decision.status === 'validée' ? (
                                    <Check className="w-3.5 h-3.5" aria-hidden />
                                  ) : (
                                    <X className="w-3.5 h-3.5" aria-hidden />
                                  )}
                                  {rec.decision.status === 'validée' ? 'Validée' : 'Rejetée'}
                                </span>
                                <div>
                                  <button
                                    type="button"
                                    disabled={pending === rec.id}
                                    onClick={() => decide(rec, null)}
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
                                  disabled={pending === rec.id}
                                  onClick={() => decide(rec, 'validée')}
                                  className="px-2 py-1 rounded-md border border-emerald-600 text-emerald-700 hover:bg-emerald-50 cursor-pointer disabled:opacity-50"
                                >
                                  Valider
                                </button>
                                <button
                                  type="button"
                                  disabled={pending === rec.id}
                                  onClick={() => decide(rec, 'rejetée')}
                                  className="px-2 py-1 rounded-md border border-slate-300 text-slate-600 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                                >
                                  Rejeter
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                        {open && (
                          <tr className="bg-slate-50 border-b border-slate-200">
                            <td colSpan={6} className="px-4 py-3">
                              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-900">Preuves</div>
                                  <ul className="list-disc list-inside text-slate-700 space-y-0.5">
                                    {rec.evidence.map((e) => (
                                      <li key={e}>{e}</li>
                                    ))}
                                  </ul>
                                  <div className="font-semibold text-slate-900 pt-1">Précaution</div>
                                  <p className="text-slate-700">{rec.precaution}</p>
                                  <p className="text-slate-500">Équipe : {rec.team}</p>
                                </div>
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-900">Mesures de l’équipement</div>
                                  <dl className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-slate-700">
                                    <dt className="text-slate-500 font-sans">Modulation</dt>
                                    <dd>{node.kpis.modulation ? modLabel(node.kpis.modulation) : 'non mesurée'}</dd>
                                    <dt className="text-slate-500 font-sans">Modulation possible</dt>
                                    <dd>{modLabel(node.supported_modulation)}</dd>
                                    <dt className="text-slate-500 font-sans">SNR bas (récent)</dt>
                                    <dd>{num(node.kpis.snr_low_db, 'dB')}</dd>
                                    <dt className="text-slate-500 font-sans">Niveau reçu</dt>
                                    <dd>{num(node.kpis.rx_dbm, 'dBm')}</dd>
                                    <dt className="text-slate-500 font-sans">Marge</dt>
                                    <dd>{num(node.kpis.rx_margin_db, 'dB')}</dd>
                                    <dt className="text-slate-500 font-sans">Puissance émise</dt>
                                    <dd>{num(node.kpis.tx_dbm, 'dBm')}</dd>
                                    <dt className="text-slate-500 font-sans">Charge</dt>
                                    <dd>{num(node.kpis.load_pct, '%', 0)}</dd>
                                    <dt className="text-slate-500 font-sans">BER</dt>
                                    <dd>{node.kpis.ber === null ? '—' : node.kpis.ber.toExponential(1)}</dd>
                                  </dl>
                                  {node.modulation_basis && (
                                    <p className="text-slate-500">Modulation évaluée sur : {node.modulation_basis}.</p>
                                  )}
                                </div>
                                <div className="space-y-1.5">
                                  <div className="font-semibold text-slate-900">Problèmes de QoS constatés</div>
                                  {node.issues.length === 0 ? (
                                    <p className="text-slate-500">Aucun sur les dernières mesures.</p>
                                  ) : (
                                    <ul className="list-disc list-inside text-slate-700 space-y-0.5">
                                      {node.issues.map((i) => (
                                        <li key={i}>{i}</li>
                                      ))}
                                    </ul>
                                  )}
                                  {node.not_assessable.length > 0 && (
                                    <>
                                      <div className="font-semibold text-slate-900 pt-1">Non évalué</div>
                                      <ul className="list-disc list-inside text-slate-500 space-y-0.5">
                                        {node.not_assessable.map((i) => (
                                          <li key={i}>{i}</li>
                                        ))}
                                      </ul>
                                    </>
                                  )}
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
            {shown.length > 300 && (
              <div className="px-4 py-2 text-slate-500 border-t border-slate-200">300 premières lignes affichées sur {shown.length}.</div>
            )}
            {quiet.length > 0 && (
              <div className="px-4 py-2.5 border-t border-slate-200 text-slate-500 inline-flex items-start gap-1.5">
                <RadioTower className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden />
                <span>
                  Sans proposition ({quiet.length}) : {quiet.slice(0, 20).map((n) => n.node_id).join(', ')}
                  {quiet.length > 20 ? '…' : ''}
                </span>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-1.5">
              <div className="font-semibold text-slate-900">SNR requis par modulation</div>
              <table className="w-full text-[11px]">
                <thead className="text-slate-500">
                  <tr>
                    <th className="text-left font-medium py-1">Modulation</th>
                    <th className="text-right font-medium py-1">SNR requis</th>
                    <th className="text-right font-medium py-1">Pour monter</th>
                  </tr>
                </thead>
                <tbody className="font-mono text-slate-700">
                  {result.modulation_thresholds.map((t) => (
                    <tr key={t.modulation} className="border-t border-slate-100">
                      <td className="py-1">{modLabel(t.modulation)}</td>
                      <td className="py-1 text-right">{num(t.snr_db, 'dB')}</td>
                      <td className="py-1 text-right">{num(t.snr_db + result.upshift_margin_db, 'dB')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-slate-500">
                BER cible {result.target_ber.toExponential(0)}, canal AWGN sans codage ; montée avec{' '}
                {result.upshift_margin_db} dB de marge.
              </p>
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
