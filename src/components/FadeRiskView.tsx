import { useEffect, useMemo, useState } from 'react';
import { CloudRain } from 'lucide-react';
import { formatHorizon } from '../../shared/horizon';
import type { FadeRiskLink, FadeRiskResponse, FadeRiskState, HealthLevel } from '../../shared/types';
import { fr, signedFr } from '../utils/labels';
import { dayHhmm } from './ForecastChart';
import { CUT, GLYPH, NetworkMap, NIGHT, type MapNode } from './NetworkMap';
import { errorText } from '../utils/errors';

const STATE: Record<FadeRiskState, { level: HealthLevel; glyph: string; label: string; cls: string }> = {
  alerte: { level: 'critique', glyph: GLYPH.critique, label: 'Alerte de chute', cls: 'text-red-700 font-semibold' },
  coupee: { level: 'critique', glyph: CUT.glyph, label: CUT.word, cls: 'text-red-700 font-semibold' },
  en_baisse: { level: 'risk', glyph: GLYPH.risk, label: 'Déjà en baisse', cls: 'text-amber-700 font-semibold' },
  calme: { level: 'normal', glyph: GLYPH.normal, label: 'Calme', cls: 'text-emerald-700' },
};
const WORDS: Record<HealthLevel, string> = { critique: STATE.alerte.label, risk: STATE.en_baisse.label, normal: STATE.calme.label };

const percent = (v: number) => (v > 0 && v < 1 ? 'moins de 1 %' : `${Math.round(v)} %`);
const share = (part: number, all: number) => (all > 0 ? `${Math.round((100 * part) / all)} %` : '—');

function Tile({ label, value, sub }: { label: string; value: React.ReactNode; sub: React.ReactNode }) {
  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-1">
      <div className="text-slate-500">{label}</div>
      <div className="text-2xl font-mono font-semibold text-slate-900">{value}</div>
      <div className="text-[11px] text-slate-500">{sub}</div>
    </div>
  );
}

/** Alerts given over the last 24 h, next to the drops then measured. The slider below picks the time. */
function Timeline({ past, index }: { past: FadeRiskResponse['past']; index: number }) {
  const w = 1000;
  const h = 90;
  const max = Math.max(1, ...past.map((p) => Math.max(p.alerts, p.verified ? p.drops : 0)));
  const x = (i: number) => (past.length > 1 ? (i / (past.length - 1)) * w : 0);
  const y = (v: number) => h - 2 - (v / max) * (h - 8);
  const line = (points: [number, number][]) => points.map(([i, v], k) => `${k ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join('');
  const drops = past.flatMap((p, i): [number, number][] => (p.verified ? [[i, p.drops]] : []));
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="block w-full h-24" role="img" aria-label="Nombre de liaisons en alerte et de chutes mesurées ensuite, au cours du temps">
      <line x1="0" x2={w} y1={h - 2} y2={h - 2} stroke="#cbd5e1" vectorEffect="non-scaling-stroke" />
      {drops.length > 1 && <path d={`${line(drops)}L${x(drops[drops.length - 1][0])} ${h - 2}L${x(drops[0][0])} ${h - 2}Z`} fill="#cbd5e1" />}
      <path d={line(past.map((p, i) => [i, p.alerts]))} fill="none" stroke="#b91c1c" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      <line x1={x(index)} x2={x(index)} y1="0" y2={h} stroke="#0f172a" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function why(l: FadeRiskLink, hz: string, drop: number): string {
  const falling = l.neighbours.filter((n) => n.fading).length;
  const cut = l.neighbours.filter((n) => n.cut && !n.fading).length;
  const around =
    l.neighbours.length === 0
      ? 'Aucune voisine mesurée.'
      : `${falling} voisine${falling > 1 ? 's' : ''} sur ${l.neighbours.length} ${falling > 1 ? 'sont' : 'est'} en baisse${cut > 0 ? `, et ${cut} autre${cut > 1 ? 's' : ''} sans signal` : ''}.`;
  if (l.state === 'coupee')
    return `Signal perdu : le niveau reçu est de ${fr(l.rx_dbm)} dBm, sous le seuil de coupure. La chute a déjà eu lieu, il n’y a donc pas de risque à donner. ${around}`;
  if (l.risk_pct === null || l.risk_if_calm_around_pct === null)
    return `Le niveau est déjà ${fr(l.below_db)} dB sous sa valeur nominale : le modèle annonce les chutes des liaisons calmes, il ne donne donc pas de risque ici. ${around}`;
  const effect =
    l.risk_pct - l.risk_if_calm_around_pct >= 1
      ? `Si les autres liaisons étaient calmes, le risque serait de ${percent(l.risk_if_calm_around_pct)} : c’est surtout le réseau autour qui le fait monter.`
      : l.risk_if_calm_around_pct - l.risk_pct >= 1
        ? `Si les autres liaisons étaient calmes, le risque serait de ${percent(l.risk_if_calm_around_pct)} : il vient de l’agitation de la liaison elle-même.`
        : 'Les autres liaisons changent peu ce risque.';
  return `Risque de perdre au moins ${fr(drop, 0)} dB dans ${hz} : ${percent(l.risk_pct)}. ${around} ${effect}`;
}

/** Risk that a calm link loses signal, read from the links around it. */
export function FadeRiskView({ refreshKey }: { refreshKey: string }) {
  const [data, setData] = useState<FadeRiskResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  // Another dataset has other times
  useEffect(() => setAt(null), [refreshKey]);
  useEffect(() => {
    const controller = new AbortController();
    // The slider sends many values while it moves
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/fade-risk${at ? `?at=${encodeURIComponent(at)}` : ''}`, { signal: controller.signal });
        if (!res.ok) throw new Error('Risque de chute indisponible.');
        setData(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(errorText(err, 'Erreur réseau'));
      }
    }, at ? 120 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [refreshKey, at]);

  const nodes = useMemo(
    (): MapNode[] => (data?.links ?? []).map((l) => ({ id: l.node_id, status: STATE[l.state].level, rx: l.rx_dbm, site: l.site, peer: l.peer, cut: l.state === 'coupee' })),
    [data]
  );

  if (error) return <div className="bg-red-50 border border-red-200 text-red-800 rounded-md px-4 py-2.5 text-xs">{error}</div>;
  if (!data) return <div className="h-64 bg-white border border-slate-200 rounded-lg animate-pulse" />;

  const { links, model, past, checked } = data;
  const hz = formatHorizon(data.horizon_min);
  const count = (s: FadeRiskState) => links.filter((l) => l.state === s).length;
  const shown = links.find((l) => l.node_id === selected) ?? links[0];
  const near = new Set(shown?.neighbours.map((n) => n.node_id));
  const index = Math.max(0, past.findIndex((p) => p.t === (at ?? data.at)));
  const now = past[index];
  // The nearest learnt duration, for the test figures
  const score = data.scores.reduce((a, b) => (Math.abs(b.minutes - data.horizon_min) < Math.abs(a.minutes - data.horizon_min) ? b : a));
  const references = [
    { name: 'La liaison seule', m: score.alone },
    { name: 'Avec l’état du réseau entier', m: score.network },
    { name: 'Avec le réseau et des voisines tirées au hasard', m: score.random },
    { name: 'Avec le réseau et les vraies voisines (modèle utilisé)', m: score.gnn },
  ];

  return (
    <div className="space-y-5 text-xs">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-4">
        <div className="max-w-3xl space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 inline-flex items-center gap-2">
            <CloudRain className="w-5 h-5 text-blue-700" />
            Risque de chute du signal
          </h1>
          <p className="text-slate-600">
            La pluie se déplace : quand elle touche une liaison, ses voisines sont souvent les suivantes. Un réseau de neurones sur graphe (GNN) regarde chaque
            liaison calme, puis les liaisons à moins de {model.radius_km} km, et estime son risque de perdre au moins {fr(model.drop_db, 0)} dB.
          </p>
        </div>
        <div className="text-right text-slate-600">
          Risque dans <span className="font-mono font-semibold text-slate-900">{hz}</span>
          <div className="text-[11px] text-slate-500">durée libre, à choisir en haut de la page</div>
        </div>
      </div>

      {data.asked_min !== data.horizon_min && (
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-md px-4 py-2.5">
          Vous avez choisi {formatHorizon(data.asked_min)}. Ce modèle est vérifié de {formatHorizon(data.limits_min[0])} à {formatHorizon(data.limits_min[1])} :
          le risque est donc donné à {hz}.
        </div>
      )}

      {!shown || !now ? (
        <div className="bg-white border border-slate-200 rounded-lg p-6 text-slate-600">
          Pas de risque calculé sur ces données : il faut des faisceaux hertziens avec leurs coordonnées et au moins 6 h de niveaux Rx mesurés toutes les 5 min.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            <Tile label="Liaisons en alerte" value={count('alerte')} sub={`sur ${links.length} liaisons mesurées, à ${dayHhmm(data.at!)} UTC`} />
            <Tile label="Déjà en baisse" value={count('en_baisse')} sub={`et ${count('coupee')} sans signal : pas de risque donné`} />
            <Tile label="Alertes justes" value={checked ? share(checked.right, checked.alerts) : '—'} sub={checked ? `${checked.right.toLocaleString('fr-FR')} sur ${checked.alerts.toLocaleString('fr-FR')}, données chargées` : 'historique trop court pour vérifier'} />
            <Tile label="Chutes annoncées" value={checked ? share(checked.right, checked.drops) : '—'} sub={checked ? `${checked.right.toLocaleString('fr-FR')} sur ${checked.drops.toLocaleString('fr-FR')}, données chargées` : 'historique trop court pour vérifier'} />
          </div>

          <section className="bg-white border border-slate-200 rounded-lg p-4 space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-900">Rejouer les dernières 24 h</h2>
              <div className="flex flex-wrap gap-4 text-slate-600">
                <span><span className="inline-block w-4 h-0.5 align-middle bg-red-700" aria-hidden /> liaisons en alerte</span>
                <span><span className="inline-block w-3 h-3 align-middle bg-slate-300" aria-hidden /> chutes mesurées ensuite, sous {hz}</span>
              </div>
            </div>
            <Timeline past={past} index={index} />
            <input
              type="range"
              min={0}
              max={past.length - 1}
              value={index}
              onChange={(e) => setAt(past[Number(e.target.value)].t)}
              aria-label="Heure affichée"
              aria-valuetext={`${dayHhmm(now.t)} UTC`}
              className="block w-full accent-slate-900 cursor-pointer"
            />
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-slate-600">
              <span>
                <span className="font-mono font-semibold text-slate-900">{dayHhmm(now.t)} UTC</span> : {now.alerts} alerte{now.alerts > 1 ? 's' : ''}
                {now.alerts_on_cut > 0 && ` (${now.alerts_on_cut} sur ${now.alerts_on_cut > 1 ? 'des liaisons déjà coupées' : 'une liaison déjà coupée'})`}
                {now.verified ? `, dont ${now.right} suivie${now.right > 1 ? 's' : ''} d’une chute ; ${now.drops} chute${now.drops > 1 ? 's' : ''} en tout` : ', résultat encore à venir'}
              </span>
              {index < past.length - 1 && (
                <button type="button" onClick={() => setAt(null)} className="text-blue-700 hover:underline cursor-pointer">Revenir à la dernière mesure</button>
              )}
            </div>
          </section>

          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)] gap-5">
            <section className="hero-field text-white rounded-lg overflow-hidden">
              <NetworkMap nodes={nodes} selected={shown.node_id} onSelect={setSelected} words={WORDS} near={near} dense={nodes.length > 30} />
              <div className="flex flex-wrap gap-x-5 gap-y-1 px-4 pb-3 text-blue-50">
                {(['alerte', 'coupee', 'en_baisse', 'calme'] as const).map((s) => (
                  <span key={s}><span style={{ color: NIGHT[STATE[s].level] }} aria-hidden>{STATE[s].glyph}</span> {STATE[s].label} ({count(s)})</span>
                ))}
                <span>Trait épais : la liaison choisie et ses voisines</span>
              </div>
            </section>

            <section className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
              <h2 className="text-sm font-semibold text-slate-900">
                <span className="font-mono">{shown.node_id}</span>{' '}
                <span className={STATE[shown.state].cls}>{STATE[shown.state].glyph} {STATE[shown.state].label}</span>
              </h2>
              <p className="text-slate-700 leading-relaxed">{why(shown, hz, model.drop_db)}</p>
              {shown.measured_after && (
                <p className="text-slate-700">
                  Mesuré ensuite : au plus bas <span className="font-mono">{signedFr(shown.measured_after.change_db)} dB</span>,{' '}
                  <strong>{shown.measured_after.fell ? 'le signal a bien chuté' : 'pas de chute'}</strong>.
                </p>
              )}
              {shown.neighbours.length > 0 && (
                <div className="max-h-72 overflow-y-auto">
                  <table className="w-full text-right">
                    <thead className="text-slate-500 border-b border-slate-200 sticky top-0 bg-white">
                      <tr>
                        <th className="py-1.5 pr-3 font-medium text-left">Voisine</th>
                        <th className="py-1.5 pr-3 font-medium">Distance</th>
                        <th className="py-1.5 pr-3 font-medium">Sous le nominal</th>
                        <th className="py-1.5 font-medium text-left">État</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.neighbours.map((n) => (
                        <tr key={n.node_id} className="border-b border-slate-100">
                          <td className="py-1 pr-3 text-left"><button type="button" onClick={() => setSelected(n.node_id)} className="font-mono text-blue-700 hover:underline cursor-pointer">{n.node_id}</button></td>
                          <td className="py-1 pr-3 font-mono">{fr(n.km)} km</td>
                          <td className="py-1 pr-3 font-mono">{fr(n.below_db)} dB</td>
                          <td className={`py-1 text-left ${n.cut ? STATE.coupee.cls : n.fading ? 'text-amber-700 font-semibold' : 'text-slate-500'}`}>{n.cut ? `${CUT.glyph} signal perdu` : n.fading ? '▲ en baisse' : 'stable'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          <section className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900">
              Liaisons les plus exposées <span className="font-normal text-slate-500">(cliquez pour voir ses voisines)</span>
            </h2>
            <div className="overflow-x-auto max-h-96 overflow-y-auto">
              <table className="w-full text-right">
                <thead className="text-slate-500 border-b border-slate-200 sticky top-0 bg-white">
                  <tr>
                    <th className="py-2 pr-3 font-medium text-left">Liaison</th>
                    <th className="py-2 pr-3 font-medium text-left">État</th>
                    <th className="py-2 pr-3 font-medium">Risque dans {hz}</th>
                    <th className="py-2 pr-3 font-medium">Voisines en baisse</th>
                    <th className="py-2 pr-3 font-medium">Rx (dBm)</th>
                    <th className="py-2 font-medium text-left">Mesuré ensuite</th>
                  </tr>
                </thead>
                <tbody>
                  {links.map((l) => (
                    <tr key={l.node_id} onClick={() => setSelected(l.node_id)} className={`border-b border-slate-100 cursor-pointer ${l.node_id === shown.node_id ? 'bg-sky-50' : 'hover:bg-slate-50'}`}>
                      <td className="py-1.5 pr-3 text-left">
                        <button type="button" aria-pressed={l.node_id === shown.node_id} className="font-mono text-slate-900 cursor-pointer">{l.node_id}</button>
                        {l.loaded && data.network_added > 0 && <span className="ml-2 text-[10px] text-blue-700">supervisée</span>}
                      </td>
                      <td className={`py-1.5 pr-3 text-left whitespace-nowrap ${STATE[l.state].cls}`}>{STATE[l.state].glyph} {STATE[l.state].label}</td>
                      <td className="py-1.5 pr-3 font-mono font-semibold">{l.risk_pct === null ? '—' : percent(l.risk_pct)}</td>
                      <td className="py-1.5 pr-3 font-mono">{l.neighbours.filter((n) => n.fading).length} / {l.neighbours.length}</td>
                      <td className="py-1.5 pr-3 font-mono">{fr(l.rx_dbm)}</td>
                      <td className="py-1.5 text-left">{l.measured_after ? (l.measured_after.fell ? `chute (${signedFr(l.measured_after.change_db)} dB)` : 'pas de chute') : l.risk_pct === null ? '—' : 'à venir'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      <section className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900">
          Les voisines aident-elles vraiment ? <span className="font-normal text-slate-500">(à {formatHorizon(score.minutes)}, jours jamais vus : 23 au 31 août 2022)</span>
        </h2>
        <div className="overflow-x-auto">
          <table className="w-full text-right">
            <thead className="text-slate-500 border-b border-slate-200">
              <tr>
                <th className="py-1.5 pr-3 font-medium text-left">Ce que le modèle regarde</th>
                <th className="py-1.5 pr-3 font-medium" title="Au réglage qui détecte 30 % des chutes">Alertes justes*</th>
                <th className="py-1.5 font-medium" title="0,5 = hasard, 1 = classement parfait">AUC</th>
              </tr>
            </thead>
            <tbody>
              {references.map(({ name, m }) => (
                <tr key={name} className={`border-b border-slate-100 ${m === score.gnn ? 'bg-sky-50 font-semibold' : ''}`}>
                  <td className="py-1.5 pr-3 text-left">{name}</td>
                  <td className="py-1.5 pr-3 font-mono">{m.precision_at_30_pct} %</td>
                  <td className="py-1.5 font-mono">{fr(m.auc, 2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="list-disc pl-4 space-y-1 text-slate-600">
          <li>* Au même réglage pour tous : celui qui détecte 30 % des chutes. Sans modèle, {fr(score.rate_pct)} % des cas sont une chute.</li>
          <li>Au seuil d’alerte de l’application, sur ces mêmes jours : {score.gnn.precision_pct} % des alertes sont justes et {score.gnn.recall_pct} % des chutes sont annoncées. La plupart des alertes restent donc fausses : c’est une aide pour savoir quoi surveiller, pas une certitude.</li>
          {data.network_added > 0 && <li>{data.network_added} liaisons du même réseau réel sont ajoutées ici comme voisines. Elles ne sont pas comptées dans les autres pages.</li>}
          {data.without_position > 0 && <li>{data.without_position} liaison(s) sans coordonnées : elles ne peuvent pas entrer dans le graphe.</li>}
          <li>Le modèle a appris de vraies chutes mesurées, sur un seul mois et un seul opérateur. Les données de démonstration du 19 août n’ont pas servi à l’apprentissage ; celles du 18 ont servi à régler le seuil d’alerte.</li>
          <li>Source : {model.source}.</li>
        </ul>
      </section>
    </div>
  );
}
