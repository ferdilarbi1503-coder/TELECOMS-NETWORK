import { useEffect, useState } from 'react';
import type { AlarmTimelineBin, DashboardResponse } from '../../shared/types';
import { fr } from '../utils/labels';
import { errorText } from '../utils/errors';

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

/** 1, 1.5, 2, 3, 5 × 10^n just above the max, so the gridlines fall on round values. */
function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.5, 2, 3, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const total = (b: AlarmTimelineBin) => b.critical + b.major + b.minor + b.other;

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

          <div className="relative h-60 flex items-end gap-[2px]" style={{ paddingBottom: 18 }} onMouseLeave={() => setHover(null)}>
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

export function useDashboard(refreshKey: string) {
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
        if (!controller.signal.aborted) setError(errorText(err, 'Erreur réseau'));
      }
    })();
    return () => controller.abort();
  }, [refreshKey]);
  return { data, error };
}

/** Horizontal bar, relative to the first of the list. */
function Bar({ share, color }: { share: number; color: string }) {
  return (
    <span className="block h-1.5 rounded-full bg-slate-100" aria-hidden>
      <span className="block h-full rounded-full" style={{ width: `${Math.max(2, share * 100)}%`, background: color }} />
    </span>
  );
}

/** Alarm history, failure risk and equipment most in alarm. */
export function DashboardPanel({ data, onOpenPrediction }: { data: DashboardResponse; onOpenPrediction: () => void }) {
  const a = data.alarms;
  const p = data.prediction;
  const maxAlarms = Math.max(...a.top_equipment.map((e) => e.alarms), 1);

  return (
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">
        <div className="lg:col-span-2 card p-6 space-y-4 text-xs flex flex-col">
          <h2 className="text-base font-semibold text-slate-900">
            Alarmes par {a.timeline_bin} et par sévérité
          </h2>
          {a.timeline.length > 0 ? (
            <AlarmTimeline bins={a.timeline} bin={a.timeline_bin} />
          ) : (
            <p className="text-slate-500 py-8 text-center">
              Aucune alarme chargée. Importez un export d’alarmes ou démarrez la collecte SNMP avec réception des traps.
            </p>
          )}
          {a.source_note && <p className="text-[11px] text-slate-500 mt-auto">{a.source_note}</p>}
        </div>

        <div className="card p-6 space-y-6 text-xs">
          <div className="space-y-2">
            <div className="flex items-baseline justify-between">
              <h2 className="text-base font-semibold text-slate-900">Risque de panne à {p.horizon_h} h</h2>
              <button type="button" onClick={onOpenPrediction} className="text-blue-700 hover:underline cursor-pointer">
                Détail
              </button>
            </div>
            {p.top_risk.length > 0 ? (
              <ul className="space-y-2.5">
                {p.top_risk.map((n) => (
                  <li key={n.node_id} className="space-y-1">
                    <span className="flex items-center justify-between gap-2">
                    <span className="font-mono text-slate-900 truncate" title={n.node_id}>
                      {n.node_id}
                    </span>
                    <span className="shrink-0 font-mono">
                      {n.probability === null ? '—' : `${fr(n.probability * 100)} %`}{' '}
                      {n.level && <span className={LEVEL_CLASS[n.level]}>{n.level}</span>}
                    </span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-slate-500">Pas de prédiction disponible.</p>
            )}
          </div>

          <div className="space-y-3">
            <h2 className="text-base font-semibold text-slate-900">Les plus en alarme</h2>
            {a.top_equipment.length > 0 ? (
              <ul className="space-y-2.5">
                {a.top_equipment.map((e) => (
                  <li key={e.node_id} className="space-y-1">
                    <span className="flex items-center justify-between gap-2">
                    <span className="font-mono text-slate-900 truncate" title={e.node_id}>
                      {e.node_id}
                    </span>
                    <span className="shrink-0 font-mono text-slate-600" title="actives / majeures ou critiques / total">
                      <span className={e.active_alarms > 0 ? 'text-red-700 font-semibold' : ''}>{e.active_alarms}</span> / {e.major_alarms} /{' '}
                      {e.alarms}
                    </span>
                    </span>
                    <Bar share={e.alarms / maxAlarms} color="#f18a59" />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-slate-500">Aucune alarme.</p>
            )}
            {a.top_equipment.length > 0 && <p className="text-[11px] text-slate-500">actives / majeures ou critiques / total</p>}
          </div>
        </div>
      </div>
  );
}
