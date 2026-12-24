import { useEffect, useState } from 'react';
import type { AlarmSeverity, AlarmsResponse } from '../../shared/types';
import { dateTime } from '../utils/labels';
import { errorText } from '../utils/errors';

const SEVERITY_STYLE: Record<AlarmSeverity, { label: string; className: string }> = {
  critical: { label: 'Critique', className: 'text-red-700 font-semibold' },
  major: { label: 'Majeure', className: 'text-orange-700 font-semibold' },
  minor: { label: 'Mineure', className: 'text-amber-700' },
  warning: { label: 'Avertissement', className: 'text-slate-700' },
  info: { label: 'Info', className: 'text-slate-500' },
};

/** Alarms received (or derived from the levels), most recent first. */
export function AlarmsPanel({ refreshKey }: { refreshKey: string }) {
  const [alarms, setAlarms] = useState<AlarmsResponse | null>(null);
  const [activeOnly, setActiveOnly] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(`/api/alarms?limit=50${activeOnly ? '&active=1' : ''}`, { signal: controller.signal });
        if (!res.ok) throw new Error('Alarmes indisponibles.');
        setAlarms(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(errorText(err, 'Erreur réseau'));
      }
    })();
    return () => controller.abort();
  }, [refreshKey, activeOnly]);

  if (error) return <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs text-red-700">{error}</div>;
  if (!alarms || alarms.total === 0) return null;
  const matching = activeOnly ? alarms.active : alarms.total;

  return (
    <section className="bg-white border border-slate-200 rounded-lg p-4 space-y-3 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-900">{alarms.source_note ? 'Alarmes dérivées des mesures' : 'Alarmes reçues'}</h2>
        <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
          <input type="checkbox" checked={activeOnly} onChange={(e) => setActiveOnly(e.target.checked)} />
          Actives seulement ({alarms.active})
        </label>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-slate-600">
        {(Object.keys(SEVERITY_STYLE) as AlarmSeverity[]).map((s) => (
          <span key={s}>
            <span className={SEVERITY_STYLE[s].className}>{SEVERITY_STYLE[s].label}</span> :{' '}
            <span className="font-mono">{alarms.by_severity[s].toLocaleString('fr-FR')}</span>
          </span>
        ))}
      </div>
      {alarms.source_note && <p className="text-[11px] text-amber-800">{alarms.source_note}</p>}
      <div className="overflow-x-auto max-h-64 overflow-y-auto">
        <table className="w-full text-left text-[11px]">
          <thead className="text-slate-500 border-b border-slate-200 sticky top-0 bg-white">
            <tr>
              <th className="py-1 pr-3 font-medium">Apparition (UTC)</th>
              <th className="py-1 pr-3 font-medium">Équipement</th>
              <th className="py-1 pr-3 font-medium">Sévérité</th>
              <th className="py-1 pr-3 font-medium">Code</th>
              <th className="py-1 pr-3 font-medium">Description</th>
              <th className="py-1 font-medium">État</th>
            </tr>
          </thead>
          <tbody>
            {alarms.alarms.map((a) => (
              <tr key={a.id} className="border-b border-slate-100">
                <td className="py-1 pr-3 font-mono whitespace-nowrap">{dateTime(a.raised_at)}</td>
                <td className="py-1 pr-3 font-mono">{a.node_id}</td>
                <td className={`py-1 pr-3 ${SEVERITY_STYLE[a.severity].className}`}>
                  {SEVERITY_STYLE[a.severity].label}
                  {a.service_affecting && <span title="Coupure de service probable"> ⚡</span>}
                </td>
                <td className="py-1 pr-3 font-mono">{a.code}</td>
                <td className="py-1 pr-3 text-slate-700">{a.description}</td>
                <td className="py-1 whitespace-nowrap">
                  {a.active ? (
                    <span className="text-red-700">active</span>
                  ) : (
                    <span className="text-slate-500">
                      {a.cleared_at ? `levée le ${dateTime(a.cleared_at)}` : 'levée'}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {matching > alarms.alarms.length && (
        <p className="text-slate-500">
          Les {alarms.alarms.length} alarmes les plus récentes sur {matching.toLocaleString('fr-FR')}.
        </p>
      )}
    </section>
  );
}
