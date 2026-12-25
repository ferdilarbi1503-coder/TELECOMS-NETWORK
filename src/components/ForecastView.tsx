import { useEffect, useState } from 'react';
import { AlertTriangle, LineChart } from 'lucide-react';
import { formatHorizon } from '../../shared/horizon';
import type { Agent1Result, RxForecastResponse, RxLevelState } from '../../shared/types';
import { ThroughputForecast } from './ThroughputForecast';
import { ForecastChart, dayHhmm, dbm } from './ForecastChart';
import { errorText } from '../utils/errors';
import { TECH_LABELS } from '../utils/labels';

const db = (v: number) => v.toFixed(2).replace('.', ',');
const signed = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1).replace('.', ',')}`;

const STATE: Record<RxLevelState, { glyph: string; label: string; cls: string }> = {
  normal: { glyph: '●', label: 'Normal', cls: 'text-emerald-700' },
  mineure: { glyph: '▲', label: 'À risque', cls: 'text-amber-700 font-semibold' },
  majeure: { glyph: '■', label: 'Critique', cls: 'text-red-700 font-semibold' },
  critique: { glyph: '■', label: 'Critique (coupure)', cls: 'text-red-700 font-semibold' },
};

function State({ state }: { state: RxLevelState }) {
  const s = STATE[state];
  return <span className={`whitespace-nowrap ${s.cls}`}>{s.glyph} {s.label}</span>;
}

export function useForecast(refreshKey: string, node: string | null) {
  const [data, setData] = useState<RxForecastResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const query = new URLSearchParams(node ? { node } : {});
        const res = await fetch(`/api/forecast?${query}`, { signal: controller.signal });
        if (!res.ok) throw new Error('Prévisions indisponibles.');
        setData(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(errorText(err, 'Erreur réseau'));
      }
    })();
    return () => controller.abort();
  }, [refreshKey, node]);
  return { data, error };
}

function Tile({ label, value, sub }: { label: string; value: React.ReactNode; sub: React.ReactNode }) {
  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-1">
      <div className="text-slate-500">{label}</div>
      <div className="text-2xl font-mono font-semibold text-slate-900">{value}</div>
      <div className="text-[11px] text-slate-500">{sub}</div>
    </div>
  );
}

/** Received-level forecasts: values to come, and past predictions next to the measurements. */
export function ForecastView({ refreshKey, agent1, initialNode }: { refreshKey: string; agent1: Agent1Result; initialNode: string | null }) {
  const [node, setNode] = useState<string | null>(initialNode);
  const [asTable, setAsTable] = useState(false);
  const { data, error } = useForecast(refreshKey, node);

  if (error) return <div className="bg-red-50 border border-red-200 text-red-800 rounded-md px-4 py-2.5 text-xs">{error}</div>;
  if (!data) return <div className="h-64 bg-white border border-slate-200 rounded-lg animate-pulse" />;

  const { links, detail } = data;
  const hi = data.horizons_min.indexOf(data.horizon_min);
  const loaded = data.overall;
  const fh = data.systems.find((s) => s.tech === 'microwave_18ghz');
  const fhOnly = data.systems.every((s) => s === fh);
  const below = links.filter((l) => l.state_forecast && l.state_forecast !== 'normal');
  const shown = detail && links.find((l) => l.node_id === detail.node_id);
  const hz = formatHorizon(data.horizon_min);

  return (
    <div className="space-y-5 text-xs">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-4">
        <div className="max-w-3xl space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 inline-flex items-center gap-2">
            <LineChart className="w-5 h-5 text-blue-700" />
            Prédiction du niveau reçu (Rx)
          </h1>
          <p className="text-slate-600">
            {fhOnly
              ? `Valeurs prédites par un modèle appris sur ${data.model.links} faisceaux hertziens réels, comparées à ce qui a été mesuré ensuite.`
              : 'Un modèle par système radio. Ses prédictions passées sont comparées à ce qui a été mesuré ensuite.'}
          </p>
        </div>
        <div className="text-right text-slate-600">
          Prédiction à <span className="font-mono font-semibold text-slate-900">{hz}</span>
          <div className="text-[11px] text-slate-500">durée libre, à choisir en haut de la page</div>
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Tile label={fhOnly ? 'Liaisons prédites' : 'Équipements prédits'} value={links.length} sub={links[0] ? `dernière mesure : ${dayHhmm(links[0].measured_at)} UTC` : 'aucune sur ces données'} />
        <Tile label={`Baisse ou coupure prévue à +${hz}`} value={links.length ? below.length : '—'} sub={`au moins ${Math.abs(data.limits.risk_db)} dB sous le niveau habituel, ou coupure`} />
        <Tile
          label={`Erreur du modèle à +${hz}`}
          value={loaded ? <>{db(loaded.rmse_model_db)} <span className="text-xs font-normal text-slate-500">dB</span></> : '—'}
          sub={loaded ? `${db(loaded.rmse_persistence_db)} dB sans modèle (niveau supposé inchangé)` : 'historique chargé trop court pour vérifier'}
        />
        <Tile label="Prédictions vérifiées" value={loaded ? loaded.n.toLocaleString('fr-FR') : '—'} sub="valeurs prédites, puis comparées à la mesure" />
      </div>

      {data.without_forecast.map((w) => (
        <div key={w.reason} className="bg-amber-50 border border-amber-200 text-amber-900 rounded-md px-4 py-2.5 flex gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>
            Pas de prédiction pour {w.nodes.length} équipement(s) : {w.reason}.{' '}
            <span className="font-mono">{w.nodes.slice(0, 8).join(', ')}{w.nodes.length > 8 ? '…' : ''}</span>
          </span>
        </div>
      ))}

      {!fhOnly && (
        <section className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
          <h2 className="text-sm font-semibold text-slate-900">Prédiction par système radio à +{hz}</h2>
          <div className="overflow-x-auto">
            <table className="w-full text-right">
              <thead className="text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-1.5 pr-3 font-medium text-left">Système</th>
                  <th className="py-1.5 px-3 font-medium">Équipements prédits</th>
                  <th className="py-1.5 px-3 font-medium text-left">Modèle appris sur</th>
                  <th className="py-1.5 px-3 font-medium">Erreur du modèle</th>
                  <th className="py-1.5 px-3 font-medium">Erreur sans modèle</th>
                  <th className="py-1.5 px-3 font-medium">Mesures dans la marge</th>
                  <th className="py-1.5 pl-3 font-medium">Prédictions vérifiées</th>
                </tr>
              </thead>
              <tbody>
                {data.systems.map((s) => (
                  <tr key={s.tech} className="border-b border-slate-100">
                    <td className="py-1.5 pr-3 text-left text-slate-900">{TECH_LABELS[s.tech]}</td>
                    <td className="py-1.5 px-3 font-mono">{s.predicted} sur {s.equipment}</td>
                    <td className="py-1.5 px-3 text-left">{s.learnt_on === 'reel' ? `${data.model.links} liaisons réelles` : 'les données chargées'}</td>
                    <td className="py-1.5 px-3 font-mono text-slate-900">{s.loaded ? `${db(s.loaded.rmse_model_db)} dB` : '—'}</td>
                    <td className="py-1.5 px-3 font-mono">{s.loaded ? `${db(s.loaded.rmse_persistence_db)} dB` : '—'}</td>
                    <td className="py-1.5 px-3 font-mono">{s.loaded ? `${s.loaded.coverage_pct} %` : '—'}</td>
                    <td className="py-1.5 pl-3 font-mono">{s.loaded ? s.loaded.n.toLocaleString('fr-FR') : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-slate-600">
            « Les données chargées » : le modèle apprend sur les premiers 70 % du fichier et il est vérifié sur la fin, qu’il n’a pas vue. La méthode est choisie pour chaque équipement sur cette fin : le modèle, ou la tendance des 6 dernières heures si elle se trompe moins (dégradation continue). Aucune n’est retenue si « le niveau ne change pas » fait aussi bien. Ce choix rend les erreurs affichées un peu optimistes.
          </p>
        </section>
      )}

      {detail && shown && (
        <section className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">
              Prédit et mesuré : <span className="font-mono">{detail.node_id}</span>{' '}
              <span className="font-normal text-slate-500">(dBm, heures UTC)</span>
            </h2>
            <div className="flex flex-wrap items-baseline gap-4 text-slate-600">
              {shown.rmse_model_db !== null && shown.rmse_persistence_db !== null && (
                <span>
                  Erreur sur {shown.tech === 'microwave_18ghz' ? 'cette liaison' : 'cet équipement'} : <span className="font-mono text-slate-900">{db(shown.rmse_model_db)} dB</span>, {db(shown.rmse_persistence_db)} dB sans modèle
                </span>
              )}
              <button type="button" onClick={() => setAsTable((v) => !v)} className="text-blue-700 hover:underline cursor-pointer">
                {asTable ? 'Voir le graphique' : 'Voir les valeurs'}
              </button>
            </div>
          </div>
          {asTable ? (
            <div className="max-h-80 overflow-y-auto">
              <table className="w-full text-right">
                <thead className="text-slate-500 border-b border-slate-200 sticky top-0 bg-white">
                  <tr>
                    <th className="py-1.5 pr-3 font-medium text-left">Heure (UTC)</th>
                    <th className="py-1.5 pr-3 font-medium">Prédit</th>
                    <th className="py-1.5 pr-3 font-medium">Marge d’erreur</th>
                    <th className="py-1.5 pr-3 font-medium">Mesuré</th>
                    <th className="py-1.5 font-medium">Écart (dB)</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {detail.forecast.filter((f) => data.horizons_min.includes(f.minutes)).reverse().map((f) => (
                    <tr key={f.t} className="border-b border-slate-100 bg-slate-50">
                      <td className="py-1 pr-3 text-left">{dayHhmm(f.t)}</td>
                      <td className="py-1 pr-3 text-blue-700">{dbm(f.rx_dbm)}</td>
                      <td className="py-1 pr-3 text-slate-500">{dbm(f.low_dbm)} à {dbm(f.high_dbm)}</td>
                      <td className="py-1 pr-3 font-sans text-slate-500">à venir</td>
                      <td className="py-1">—</td>
                    </tr>
                  ))}
                  {[...detail.replay].reverse().map((r) => (
                    <tr key={r.t} className="border-b border-slate-100">
                      <td className="py-1 pr-3 text-left">{dayHhmm(r.t)}</td>
                      <td className="py-1 pr-3 text-blue-700">{dbm(r.predicted_dbm)}</td>
                      <td className="py-1 pr-3 text-slate-500">{dbm(r.low_dbm)} à {dbm(r.high_dbm)}</td>
                      <td className="py-1 pr-3">{dbm(r.measured_dbm)}</td>
                      <td className="py-1">{signed(r.measured_dbm - r.predicted_dbm)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <ForecastChart detail={detail} horizon={data.horizon_min} local={shown.tech !== 'microwave_18ghz'} />
          )}
        </section>
      )}

      {links.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
          <h2 className="text-sm font-semibold text-slate-900">
            Valeurs prédites par {fhOnly ? 'liaison' : 'équipement'} <span className="font-normal text-slate-500">(dBm ; cliquez sur une ligne pour voir sa courbe)</span>
          </h2>
          <div className="overflow-x-auto">
            <table className="w-full text-right">
              <thead className="text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-2 pr-3 font-medium text-left">{fhOnly ? 'Liaison' : 'Équipement'}</th>
                  {!fhOnly && <th className="py-2 pr-3 font-medium text-left">Système</th>}
                  {!fhOnly && <th className="py-2 pr-3 font-medium text-left">Méthode</th>}
                  <th className="py-2 pr-3 font-medium" title="Médiane des 24 dernières heures">Habituel</th>
                  <th className="py-2 pr-3 font-medium">Mesuré</th>
                  {data.horizons_min.map((m, i) => (
                    <th key={m} className={`py-2 px-2 font-medium whitespace-nowrap ${i === hi ? 'bg-blue-50 text-blue-800' : ''}`}>
                      Prédit +{formatHorizon(m)}
                    </th>
                  ))}
                  <th className="py-2 px-3 font-medium whitespace-nowrap">Variation à +{hz}</th>
                  <th className="py-2 pr-3 font-medium text-left">État actuel</th>
                  <th className="py-2 font-medium text-left">État prévu à +{hz}</th>
                </tr>
              </thead>
              <tbody>
                {links.map((l) => {
                  const at = l.steps[hi];
                  return (
                    <tr
                      key={l.node_id}
                      onClick={() => setNode(l.node_id)}
                      className={`border-b border-slate-100 cursor-pointer ${l.node_id === detail?.node_id ? 'bg-sky-50' : 'hover:bg-slate-50'}`}
                    >
                      <td className="py-2 pr-3 text-left">
                        <button type="button" className="font-mono text-slate-900 cursor-pointer" aria-pressed={l.node_id === detail?.node_id}>
                          {l.node_id}
                        </button>
                      </td>
                      {!fhOnly && <td className="py-2 pr-3 text-left whitespace-nowrap">{TECH_LABELS[l.tech]}</td>}
                      {!fhOnly && <td className="py-2 pr-3 text-left">{l.method === 'modele' ? 'Modèle' : 'Tendance'}</td>}
                      <td className="py-2 pr-3 font-mono text-slate-500">{dbm(l.reference_dbm)}</td>
                      <td className="py-2 pr-3 font-mono text-slate-900">{dbm(l.measured_dbm)}</td>
                      {l.steps.map((s, i) => (
                        <td
                          key={data.horizons_min[i]}
                          title={s ? `Marge d’erreur : ${dbm(s.low_dbm)} à ${dbm(s.high_dbm)} dBm` : 'Modèle non retenu à cet horizon'}
                          className={`py-2 px-2 font-mono text-blue-700 ${i === hi ? 'bg-blue-50 font-semibold' : ''}`}
                        >
                          {s ? dbm(s.rx_dbm) : '—'}
                          {s && i === hi && (
                            <div className="text-[10px] font-normal text-slate-500 whitespace-nowrap">{dbm(s.low_dbm)} à {dbm(s.high_dbm)}</div>
                          )}
                        </td>
                      ))}
                      <td className="py-2 px-3 font-mono">{at ? `${signed(at.rx_dbm - l.measured_dbm)} dB` : '—'}</td>
                      <td className="py-2 pr-3 text-left"><State state={l.state_now} /></td>
                      <td className="py-2 text-left">{l.state_forecast ? <State state={l.state_forecast} /> : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <ThroughputForecast agent1={agent1} />

      <section className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900">{fh ? `Fiabilité du modèle${fhOnly ? '' : ' des faisceaux hertziens'} selon la durée` : 'Lire ces résultats'}</h2>
        <div className="overflow-x-auto" hidden={!fh}>
          <table className="w-full text-right">
            <thead className="text-slate-500 border-b border-slate-200">
              <tr>
                <th className="py-1.5 pr-3 font-medium text-left" rowSpan={2}>Horizon</th>
                <th className="py-1.5 px-3 font-medium text-center border-l border-slate-200" colSpan={3}>Données chargées, 24 dernières heures</th>
                <th className="py-1.5 px-3 font-medium text-center border-l border-slate-200" colSpan={3}>Test : 23 au 31 août 2022, {data.model.links} liaisons</th>
              </tr>
              <tr>
                {[0, 1].flatMap((k) =>
                  ['Erreur du modèle', 'Erreur sans modèle', 'Mesures dans la marge'].map((h, i) => (
                    <th key={`${k}-${h}`} className={`py-1.5 px-3 font-medium ${i === 0 ? 'border-l border-slate-200' : ''}`}>{h}</th>
                  ))
                )}
              </tr>
            </thead>
            <tbody className="font-mono">
              {data.scores.map((s) => (
                <tr key={s.minutes} className="border-b border-slate-100">
                  <td className="py-1.5 pr-3 text-left">+{formatHorizon(s.minutes)}</td>
                  <td className="py-1.5 px-3 border-l border-slate-200 text-slate-900">{s.loaded ? `${db(s.loaded.rmse_model_db)} dB` : '—'}</td>
                  <td className="py-1.5 px-3">{s.loaded ? `${db(s.loaded.rmse_persistence_db)} dB` : '—'}</td>
                  <td className="py-1.5 px-3">{s.loaded ? `${s.loaded.coverage_pct} %` : '—'}</td>
                  <td className="py-1.5 px-3 border-l border-slate-200 text-slate-900">{db(s.test.rmse_model_db)} dB</td>
                  <td className="py-1.5 px-3">{db(s.test.rmse_persistence_db)} dB</td>
                  <td className="py-1.5 px-3">{s.test.coverage_pct} %</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="list-disc pl-4 space-y-1 text-slate-600">
          <li>
            États : « à risque » à partir de {Math.abs(data.limits.risk_db)} dB sous le niveau habituel, « critique » à partir de {Math.abs(data.limits.critique_db)} dB ou en coupure. Ce sont les mêmes seuils que dans « Anomalies &amp; alertes ».
          </li>
          <li>Erreur : écart quadratique moyen (RMSE) entre valeur prédite et valeur mesurée. « Sans modèle » suppose que le niveau ne change pas.</li>
          <li>
            La marge vise 80 % des mesures. Elle s’élargit quand les prédictions vérifiées dans les 2 dernières heures se sont trompées, par exemple pendant une tempête
            {data.widening_db >= 0.1 ? ` : en ce moment, de ${db(data.widening_db)} dB de chaque côté à +${hz}.` : '.'}
            {loaded && loaded.coverage_pct < 75 && ` Sur les données chargées, elle contient ${loaded.coverage_pct} % des mesures à +${hz} : elle reste trop étroite au début d’une tempête.`}
            {' '}Les chiffres du test portent sur la marge sans élargissement.
          </li>
          {!fhOnly && <li>Appris sur un seul fichier, un modèle vaut pour ce réseau et cette période : plus l’historique est long, plus il est fiable. Sa marge vient des erreurs d’apprentissage, sans élargissement.</li>}
          <li>Le modèle ne connaît pas la météo : il n’annonce pas une averse avant que le niveau commence à baisser. Il prévoit surtout le retour à la normale.</li>
          <li>Source d’apprentissage{fhOnly ? '' : ' (faisceaux hertziens)'} : {data.model.source}. Une prédiction n’utilise que les mesures antérieures à l’heure où elle est faite.</li>
        </ul>
      </section>
    </div>
  );
}

/** Dashboard block: the links whose level is expected to change most. */
export function ForecastSummary({ refreshKey, onOpen }: { refreshKey: string; onOpen: () => void }) {
  const { data, error } = useForecast(refreshKey, null);
  if (error) return <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs text-red-700">{error}</div>;
  if (!data) return <div className="h-40 bg-white border border-slate-200 rounded-lg animate-pulse" />;
  const hi = data.horizons_min.indexOf(data.horizon_min);
  const loaded = data.overall;
  const word = data.systems.every((s) => s.tech === 'microwave_18ghz') ? 'liaisons' : 'équipements';
  return (
    <section className="card p-6 space-y-4 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-slate-900">
          Prédiction du niveau reçu à +{formatHorizon(data.horizon_min)}
        </h2>
        <button type="button" onClick={onOpen} className="text-blue-700 hover:underline cursor-pointer">Toutes les prédictions</button>
      </div>
      {data.links.length === 0 ? (
        <p className="text-slate-500">Aucune prédiction sur ces données : {data.without_forecast[0]?.reason ?? 'aucune mesure chargée'}.</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-right">
              <thead className="text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-1.5 pr-3 font-medium text-left">{word === 'liaisons' ? 'Liaison' : 'Équipement'}</th>
                  <th className="py-1.5 pr-3 font-medium">Mesuré (dBm)</th>
                  <th className="py-1.5 pr-3 font-medium">Prédit +{formatHorizon(data.horizon_min)} (dBm)</th>
                  <th className="py-1.5 pr-6 font-medium">Variation</th>
                  <th className="py-1.5 font-medium text-left">État prévu</th>
                </tr>
              </thead>
              <tbody>
                {data.links.slice(0, 12).map((l) => {
                  const at = l.steps[hi];
                  return (
                    <tr key={l.node_id} className="border-b border-slate-100">
                      <td className="py-1.5 pr-3 text-left font-mono text-slate-900">{l.node_id}</td>
                      <td className="py-1.5 pr-3 font-mono">{dbm(l.measured_dbm)}</td>
                      <td className="py-1.5 pr-3 font-mono font-semibold text-blue-700">{at ? dbm(at.rx_dbm) : '—'}</td>
                      <td className="py-1.5 pr-6 font-mono">{at ? `${signed(at.rx_dbm - l.measured_dbm)} dB` : '—'}</td>
                      <td className="py-1.5 text-left">{l.state_forecast ? <State state={l.state_forecast} /> : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {loaded && (
            <p className="text-[11px] text-slate-500">
              {data.links.length > 12 ? `Les 12 plus fortes variations sur ${data.links.length} ${word}.` : 'De la plus forte variation à la plus faible.'} Erreur vérifiée sur {loaded.n.toLocaleString('fr-FR')} prédictions : {db(loaded.rmse_model_db)} dB, contre {db(loaded.rmse_persistence_db)} dB sans modèle.
            </p>
          )}
        </>
      )}
    </section>
  );
}
