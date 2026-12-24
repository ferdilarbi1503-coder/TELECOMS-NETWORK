import { useEffect, useState } from 'react';
import { Activity, AlertOctagon, Cpu, TrendingUp, Zap } from 'lucide-react';
import type { AlarmTimelineBin, DashboardResponse } from '../../shared/types';
import { fr } from '../utils/labels';

type Segment = 'critical' | 'major' | 'minor' | 'other';

// Status palette (severity is a state, not a category); always shown with its label
const SEGMENTS: { key: Segment; label: string; color: string }[] = [
  { key: 'critical', label: 'Critique', color: '#dc3c3d' },
  { key: 'major', label: 'Majeure', color: '#f18a59' },
  { key: 'minor', label: 'Mineure', color: '#fbb315' },
  { key: 'other', label: 'Avertissement / info', color: '#94a3b8' },
];

const LEVEL_CLASS = { élevé: 'text-red-700 font-semibold', moyen: 'text-amber-700 font-semibold', faible: 'text-emerald-700' } as const;

function binLabel(iso: string, bin: 'heure' | 'jour'): string {
  const d = `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
  return bin === 'heure' ? `${d} ${iso.slice(11, 13)}h` : d;
}

/** 1, 2, 5 × 10^n just above the max, so the gridlines fall on round values. */
function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const total = (b: AlarmTimelineBin) => b.critical + b.major + b.minor + b.other;

function Tile({ icon, label, value, sub, valueClass = 'text-slate-900' }: { icon: React.ReactNode; label: string; value: React.ReactNode; sub?: React.ReactNode; valueClass?: string }) {
  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-1">
      <div className="flex items-center gap-1.5 text-xs text-slate-500">
        {icon}
        {label}
      </div>
      <div className={`text-2xl font-mono font-semibold ${valueClass}`}>{value}</div>
      {sub && <div className="text-[11px] text-slate-500">{sub}</div>}
    </div>
  );
}

function AlarmTimeline({ bins, bin }: { bins: AlarmTimelineBin[]; bin: 'heure' | 'jour' }) {
  const [hover, setHover] = useState<number | null>(null);
  const [asTable, setAsTable] = useState(false);
  const max = niceMax(Math.max(...bins.map(total), 0));
  const labelEvery = Math.max(1, Math.ceil(bins.length / 8));

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {SEGMENTS.map((s) => (
            <span key={s.key} className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-sm" style={{ background: s.color }} aria-hidden="true" />
              {s.label}
            </span>
          ))}
        </div>
        <button type="button" onClick={() => setAsTable((v) => !v)} className="text-blue-700 hover:underline cursor-pointer">
          {asTable ? 'Voir le graphique' : 'Voir le tableau'}
        </button>
      </div>

      {asTable ? (
        <div className="max-h-56 overflow-y-auto">
          <table className="w-full text-left text-[11px]">
            <thead className="text-slate-500 border-b border-slate-200 sticky top-0 bg-white">
              <tr>
                <th className="py-1 pr-3 font-medium">{bin === 'heure' ? 'Heure (UTC)' : 'Jour (UTC)'}</th>
                {SEGMENTS.map((s) => (
                  <th key={s.key} className="py-1 pr-3 font-medium text-right">
                    {s.label}
                  </th>
                ))}
                <th className="py-1 font-medium text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {bins.map((b) => (
                <tr key={b.start} className="border-b border-slate-100">
                  <td className="py-1 pr-3 font-mono">{binLabel(b.start, bin)}</td>
                  {SEGMENTS.map((s) => (
                    <td key={s.key} className="py-1 pr-3 text-right font-mono">
                      {b[s.key]}
                    </td>
                  ))}
                  <td className="py-1 text-right font-mono">{total(b)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="relative pl-8">
          {/* Gridlines and y labels */}
          <div className="absolute inset-y-0 left-0 right-0 pointer-events-none" style={{ bottom: 18 }}>
            {[1, 0.5, 0].map((f) => (
              <div key={f} className="absolute left-0 right-0 flex items-center" style={{ top: `${(1 - f) * 100}%` }}>
                <span className="w-7 text-right pr-1 text-[10px] text-slate-400 font-mono -translate-y-1/2">{Math.round(max * f)}</span>
                <span className={`flex-1 border-t ${f === 0 ? 'border-slate-300' : 'border-slate-100'}`} />
              </div>
            ))}
          </div>

          <div className="relative h-44 flex items-end gap-[2px]" style={{ paddingBottom: 18 }} onMouseLeave={() => setHover(null)}>
            {bins.map((b, i) => {
              const t = total(b);
              return (
                <div
                  key={b.start}
                  className={`relative flex-1 max-w-6 h-full flex flex-col justify-end cursor-default ${hover === i ? 'bg-slate-100' : ''}`}
                  onMouseEnter={() => setHover(i)}
                >
                  {t > 0 && (
                    <div className="flex flex-col-reverse rounded-t overflow-hidden" style={{ height: `${(t / max) * 100}%` }}>
                      {SEGMENTS.filter((s) => b[s.key] > 0).map((s, k) => (
                        <div
                          key={s.key}
                          style={{ height: `${(b[s.key] / t) * 100}%`, background: s.color, borderTop: k > 0 ? '2px solid #fff' : undefined }}
                        />
                      ))}
                    </div>
                  )}
                  {i % labelEvery === 0 && (
                    <span className="absolute -bottom-[18px] left-0 text-[10px] text-slate-400 font-mono whitespace-nowrap">
                      {binLabel(b.start, bin)}
                    </span>
                  )}
                  {hover === i && (
                    <div
                      className={`absolute bottom-full mb-1 z-10 bg-white border border-slate-200 rounded-md shadow-sm px-2.5 py-1.5 text-[11px] whitespace-nowrap ${
                        i > bins.length / 2 ? 'right-0' : 'left-0'
                      }`}
                    >
                      <div className="font-mono text-slate-900 mb-0.5">{binLabel(b.start, bin)} UTC</div>
                      {SEGMENTS.map((s) => (
                        <div key={s.key} className="flex items-center gap-1.5 text-slate-700">
                          <span className="w-2 h-2 rounded-sm" style={{ background: s.color }} aria-hidden="true" />
                          {s.label} : <span className="font-mono">{b[s.key]}</span>
                        </div>
                      ))}
                      <div className="text-slate-900 font-semibold pt-0.5">
                        Total : <span className="font-mono">{t}</span>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/** Overview of alarms, equipment and failure risk, from GET /api/dashboard. */
export function DashboardPanel({
  refreshKey,
  onOpenPrediction,
  children,
}: {
  refreshKey: string;
  onOpenPrediction: () => void;
  /** Shown between the figures and the alarm chart. */
  children?: React.ReactNode;
}) {
  const [data, setData] = useState<DashboardResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/dashboard', { signal: controller.signal });
        if (!res.ok) throw new Error('Tableau de bord indisponible.');
        setData(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Erreur réseau');
      }
    })();
    return () => controller.abort();
  }, [refreshKey]);

  if (error || !data) {
    return (
      <div className="space-y-6">
        {error ? (
          <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs text-red-700">{error}</div>
        ) : (
          <div className="h-28 bg-white border border-slate-200 rounded-lg animate-pulse" />
        )}
        {children}
      </div>
    );
  }

  const a = data.alarms;
  const p = data.prediction;
  const activeSevere = a.active_by_severity.critical + a.active_by_severity.major;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Tile
          icon={<AlertOctagon className="w-3.5 h-3.5 text-red-700" />}
          label="Alarmes actives"
          value={a.active}
          valueClass={a.active > 0 ? 'text-red-700' : 'text-slate-900'}
          sub={`dont ${activeSevere} critique(s) ou majeure(s) · ${a.total.toLocaleString('fr-FR')} au total`}
        />
        <Tile
          icon={<Zap className="w-3.5 h-3.5 text-amber-600" />}
          label="Actives à impact service"
          value={a.active_service_affecting}
          sub="LOS, lien coupé, panne d’équipement…"
        />
        <Tile
          icon={<TrendingUp className="w-3.5 h-3.5 text-blue-700" />}
          label={`Risque de panne élevé (${p.horizon_h} h)`}
          value={p.status === 'trained' ? p.high_risk : '—'}
          valueClass={p.high_risk > 0 ? 'text-red-700' : 'text-slate-900'}
          sub={
            p.status === 'trained'
              ? `sur ${p.scored} équipement(s) ayant déjà eu une alarme${p.f1 !== null && p.f1 < 0.3 ? ' · modèle peu fiable à cette durée' : ''}`
              : p.status === 'no_alarms'
                ? 'aucune alarme pour apprendre'
                : 'historique insuffisant'
          }
        />
        <Tile
          icon={<Cpu className="w-3.5 h-3.5 text-blue-700" />}
          label="Équipements détectés"
          value={data.equipment.total}
          sub={`${data.equipment.identified} identifié(s) · ${data.equipment.by_kind
            .slice(0, 2)
            .map((k) => `${k.count} ${k.kind}`)
            .join(' · ')}`}
        />
      </div>

      {children}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
        <div className="lg:col-span-2 bg-white border border-slate-200 rounded-lg p-4 space-y-3 text-xs">
          <h2 className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5">
            <Activity className="w-4 h-4 text-blue-700" />
            Alarmes par {a.timeline_bin} et par sévérité
          </h2>
          {a.source_note && (
            <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
              {a.source_note}
            </p>
          )}
          {a.timeline.length > 0 ? (
            <AlarmTimeline bins={a.timeline} bin={a.timeline_bin} />
          ) : (
            <p className="text-slate-500 py-8 text-center">
              Aucune alarme chargée. Importez un export d’alarmes ou démarrez la collecte SNMP avec réception des traps.
            </p>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4 text-xs">
          <div className="space-y-2">
            <div className="flex items-baseline justify-between">
              <h2 className="text-sm font-semibold text-slate-900">Risque de panne le plus élevé</h2>
              <button type="button" onClick={onOpenPrediction} className="text-blue-700 hover:underline cursor-pointer">
                Détail
              </button>
            </div>
            {p.top_risk.length > 0 ? (
              <ul className="divide-y divide-slate-100">
                {p.top_risk.map((n) => (
                  <li key={n.node_id} className="py-1.5 flex items-center justify-between gap-2">
                    <span className="font-mono text-slate-900 truncate" title={n.node_id}>
                      {n.node_id}
                    </span>
                    <span className="shrink-0 font-mono">
                      {n.probability === null ? '—' : `${fr(n.probability * 100)} %`}{' '}
                      {n.level && <span className={LEVEL_CLASS[n.level]}>{n.level}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-slate-500">Pas de prédiction disponible.</p>
            )}
          </div>

          <div className="space-y-2 border-t border-slate-200 pt-3">
            <h2 className="text-sm font-semibold text-slate-900">Équipements les plus en alarme</h2>
            {a.top_equipment.length > 0 ? (
              <ul className="divide-y divide-slate-100">
                {a.top_equipment.map((e) => (
                  <li key={e.node_id} className="py-1.5 flex items-center justify-between gap-2">
                    <span className="font-mono text-slate-900 truncate" title={e.node_id}>
                      {e.node_id}
                    </span>
                    <span className="shrink-0 font-mono text-slate-600" title="actives / majeures ou critiques / total">
                      <span className={e.active_alarms > 0 ? 'text-red-700 font-semibold' : ''}>{e.active_alarms}</span> / {e.major_alarms} /{' '}
                      {e.alarms}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-slate-500">Aucune alarme.</p>
            )}
            {a.top_equipment.length > 0 && <p className="text-[10px] text-slate-400">actives / majeures ou critiques / total</p>}
          </div>
        </div>
      </div>
    </div>
  );
}
