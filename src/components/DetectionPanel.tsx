import { Fragment, useEffect, useState } from 'react';
import { Cpu, Info } from 'lucide-react';
import type {
  AlarmSeverity,
  AlarmsResponse,
  DetectedEquipment,
  EquipmentInventoryResponse,
  TechPresetId,
} from '../../shared/types';

const TECH_LABELS: Record<TechPresetId, string> = {
  microwave_18ghz: 'Faisceau hertzien',
  mmwave_60ghz: 'FH mmWave / E-band',
  gsm_900: 'Accès radio 2G (GSM)',
  umts_2100: 'Accès radio 3G (UMTS)',
  lte_1800: 'Accès radio 4G (LTE)',
  nr_5g_3500: 'Accès radio 5G NR',
};

function TechCell({ e }: { e: DetectedEquipment }) {
  if (e.out_of_scope) {
    return (
      <span className="text-slate-500" title="Exclu de l’analyse : l’application supervise uniquement les systèmes radio">
        <span className="px-1 py-px mr-1 rounded border border-slate-300 text-[10px] uppercase tracking-wide">hors périmètre</span>
        {e.out_of_scope}
      </span>
    );
  }
  if (e.tech_type) return <>{TECH_LABELS[e.tech_type]}</>;
  if (e.system === 'acces_radio') return <>Accès radio (génération indéterminée)</>;
  if (e.system === 'faisceau_hertzien') return <>Faisceau hertzien</>;
  return <span className="text-slate-400">non identifiée</span>;
}

const SEVERITY_STYLE: Record<AlarmSeverity, { label: string; className: string }> = {
  critical: { label: 'Critique', className: 'text-red-700 font-semibold' },
  major: { label: 'Majeure', className: 'text-orange-700 font-semibold' },
  minor: { label: 'Mineure', className: 'text-amber-700' },
  warning: { label: 'Avertissement', className: 'text-slate-700' },
  info: { label: 'Info', className: 'text-slate-500' },
};

const CONFIDENCE_STYLE: Record<DetectedEquipment['confidence'], string> = {
  élevé: 'text-emerald-700',
  moyen: 'text-amber-700',
  faible: 'text-slate-500',
};

function formatTs(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** Equipment identified automatically from the loaded data, and their alarms. */
export function DetectionPanel({ refreshKey }: { refreshKey: string }) {
  const [inventory, setInventory] = useState<EquipmentInventoryResponse | null>(null);
  const [alarms, setAlarms] = useState<AlarmsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const [invRes, alarmRes] = await Promise.all([
          fetch('/api/equipment', { signal: controller.signal }),
          fetch('/api/alarms?limit=50', { signal: controller.signal }),
        ]);
        if (!invRes.ok || !alarmRes.ok) throw new Error('Détection indisponible.');
        setInventory(await invRes.json());
        setAlarms(await alarmRes.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Erreur réseau');
      }
    })();
    return () => controller.abort();
  }, [refreshKey]);

  if (error) {
    return <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs text-red-700">{error}</div>;
  }
  if (!inventory || !alarms) return null;

  const outOfScope = inventory.equipment.filter((e) => e.out_of_scope).length;
  const identified = inventory.equipment.filter((e) => !e.out_of_scope && (e.vendor || e.tech_type || e.system)).length;

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-4 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5">
          <Cpu className="w-4 h-4 text-blue-700" />
          Détection automatique des équipements
        </h2>
        <span className="text-slate-600">
          <span className="font-mono">{inventory.equipment.length}</span> équipement(s) ·{' '}
          <span className="font-mono">{identified}</span> radio identifié(s) ·{' '}
          {outOfScope > 0 && (
            <>
              <span className="font-mono">{outOfScope}</span> hors périmètre (exclus de l’analyse) ·{' '}
            </>
          )}
          <span className="font-mono">{alarms.total}</span> alarme(s), dont{' '}
          <span className="font-mono">{alarms.active}</span> active(s)
        </span>
      </div>

      <p className="flex gap-1.5 text-[11px] text-slate-500 leading-relaxed">
        <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
        {inventory.detection_method}
      </p>

      <div className="overflow-x-auto">
        <table className="w-full text-left text-[11px]">
          <thead className="text-slate-500 border-b border-slate-200">
            <tr>
              <th className="py-1.5 pr-3 font-medium">Équipement</th>
              <th className="py-1.5 pr-3 font-medium">Constructeur</th>
              <th className="py-1.5 pr-3 font-medium">Modèle</th>
              <th className="py-1.5 pr-3 font-medium">Technologie</th>
              <th className="py-1.5 pr-3 font-medium">Confiance</th>
              <th className="py-1.5 pr-3 font-medium text-right">Mesures</th>
              <th className="py-1.5 font-medium text-right">Alarmes actives</th>
            </tr>
          </thead>
          <tbody>
            {inventory.equipment.slice(0, 100).map((e) => (
              <Fragment key={e.node_id}>
                <tr
                  onClick={() => setExpanded(expanded === e.node_id ? null : e.node_id)}
                  className={`border-b border-slate-100 hover:bg-slate-50 cursor-pointer ${e.out_of_scope ? 'opacity-70' : ''}`}
                  aria-expanded={expanded === e.node_id}
                >
                  <td className="py-1.5 pr-3 font-mono text-slate-900">{e.node_id}</td>
                  <td className="py-1.5 pr-3">{e.vendor ?? <span className="text-slate-400">non identifié</span>}</td>
                  <td className="py-1.5 pr-3">{e.model ?? <span className="text-slate-400">—</span>}</td>
                  <td className="py-1.5 pr-3">
                    <TechCell e={e} />
                  </td>
                  <td className={`py-1.5 pr-3 ${CONFIDENCE_STYLE[e.confidence]}`}>{e.confidence}</td>
                  <td className="py-1.5 pr-3 text-right font-mono">
                    {e.measurement_rows}
                    {e.kpi_samples > 0 && (
                      <span className="text-slate-500" title="Valeurs d’indicateurs non radio (KPI bruts)">
                        {' '}+ {e.kpi_samples} KPI
                      </span>
                    )}
                  </td>
                  <td className={`py-1.5 text-right font-mono ${e.active_alarm_count > 0 ? 'text-red-700 font-semibold' : ''}`}>
                    {e.active_alarm_count} / {e.alarm_count}
                  </td>
                </tr>
                {expanded === e.node_id && (
                  <tr key={`${e.node_id}-basis`} className="bg-slate-50">
                    <td colSpan={7} className="py-2 px-3">
                      <div className="text-slate-500 mb-1">Indices utilisés{e.ip_address ? ` · IP ${e.ip_address}` : ''} :</div>
                      <ul className="list-disc list-inside space-y-0.5 text-slate-700">
                        {e.detection_basis.map((b, i) => (
                          <li key={i}>{b}</li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
        {inventory.equipment.length > 100 && (
          <div className="pt-1.5 text-slate-500">100 premiers équipements affichés sur {inventory.equipment.length}.</div>
        )}
      </div>

      {alarms.total > 0 && (
        <div className="border-t border-slate-200 pt-3 space-y-2">
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-slate-600">
            <span className="font-semibold text-slate-900">
              {alarms.source_note ? 'Alarmes dérivées des mesures' : 'Alarmes importées'}
            </span>
            {(Object.keys(SEVERITY_STYLE) as AlarmSeverity[]).map((s) => (
              <span key={s}>
                <span className={SEVERITY_STYLE[s].className}>{SEVERITY_STYLE[s].label}</span> :{' '}
                <span className="font-mono">{alarms.by_severity[s]}</span>
              </span>
            ))}
          </div>
          {alarms.source_note && <p className="text-[11px] text-amber-800">{alarms.source_note}</p>}
          <div className="overflow-x-auto max-h-64 overflow-y-auto">
            <table className="w-full text-left text-[11px]">
              <thead className="text-slate-500 border-b border-slate-200 sticky top-0 bg-white">
                <tr>
                  <th className="py-1 pr-3 font-medium">Apparition</th>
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
                    <td className="py-1 pr-3 font-mono whitespace-nowrap">{formatTs(a.raised_at)}</td>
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
                          {a.cleared_at ? `levée ${formatTs(a.cleared_at)}` : 'levée'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {alarms.total > alarms.alarms.length && (
            <div className="text-slate-500">{alarms.alarms.length} alarmes les plus récentes affichées sur {alarms.total}.</div>
          )}
        </div>
      )}
    </div>
  );
}
