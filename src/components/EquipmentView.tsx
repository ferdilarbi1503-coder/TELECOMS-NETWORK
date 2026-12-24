import { Fragment, useEffect, useMemo, useState } from 'react';
import { RadioTower, Search } from 'lucide-react';
import type {
  Agent1Result,
  Agent3Result,
  AlarmEvent,
  AlarmSeverity,
  AlarmsResponse,
  DetectedEquipment,
  EquipmentInventoryResponse,
  HealthLevel,
  MeasurementsResponse,
  NodeForecastSeries,
  UsualMetric,
} from '../../shared/types';
import { HEALTH_META, TECH_LABELS, dateTime, signedFr } from '../utils/labels';
import { MeasureChart, formatMeasure } from './MeasureChart';
import { errorText } from '../utils/errors';

const COLUMNS: { metric: UsualMetric; label: string }[] = [
  { metric: 'tx_power_dbm', label: 'Tx (dBm)' },
  { metric: 'rx_power_dbm', label: 'Rx (dBm)' },
  { metric: 'snr_db', label: 'SNR (dB)' },
  { metric: 'throughput_mbps', label: 'Débit (Mbps)' },
  { metric: 'ber', label: 'BER' },
  { metric: 'latency_ms', label: 'Latence (ms)' },
];

const SEVERITY: Record<AlarmSeverity, { label: string; cls: string }> = {
  critical: { label: 'Critique', cls: 'text-red-700 font-semibold' },
  major: { label: 'Majeure', cls: 'text-orange-700 font-semibold' },
  minor: { label: 'Mineure', cls: 'text-amber-700' },
  warning: { label: 'Avertissement', cls: 'text-slate-700' },
  info: { label: 'Info', cls: 'text-slate-500' },
};

type Filter = 'measured' | 'abnormal' | 'alarm' | 'all';

interface Row {
  id: string;
  equipment: DetectedEquipment | undefined;
  node: NodeForecastSeries | undefined;
  /** Null when nothing is measured on this equipment. */
  status: HealthLevel | null;
  uncertain: boolean;
  activeAlarms: number;
}

const RANK: Record<HealthLevel, number> = { critique: 0, risk: 1, normal: 2 };
const measured = (n: NodeForecastSeries, metric: UsualMetric) => !(n.latest_entry.missing_fields ?? []).includes(metric);

function techLabel(r: Row): string {
  const e = r.equipment;
  if (e?.out_of_scope) return `Hors périmètre : ${e.out_of_scope}`;
  const tech = e?.tech_type ?? r.node?.tech_type;
  if (tech) return TECH_LABELS[tech];
  if (e?.system === 'acces_radio') return 'Accès radio (génération indéterminée)';
  if (e?.system === 'faisceau_hertzien') return 'Faisceau hertzien';
  return 'non identifiée';
}

function Tile({ label, value, sub, tone = 'text-slate-900' }: { label: string; value: React.ReactNode; sub: string; tone?: string }) {
  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-1">
      <div className="text-slate-500">{label}</div>
      <div className={`text-2xl font-mono font-semibold ${tone}`}>{value}</div>
      <div className="text-[11px] text-slate-500">{sub}</div>
    </div>
  );
}

/** Everything known about one equipment: curve, alarms, identity, and links to its forecast and link budget. */
function EquipmentSheet({
  row,
  refreshKey,
  onOpenForecast,
  onOpenBudget,
}: {
  row: Row;
  refreshKey: string;
  onOpenForecast: (node: string) => void;
  onOpenBudget: (node: string) => void;
}) {
  const [data, setData] = useState<MeasurementsResponse | null>(null);
  const [alarms, setAlarms] = useState<AlarmEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [metric, setMetric] = useState<UsualMetric>('rx_power_dbm');

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const id = encodeURIComponent(row.id);
        const [m, a] = await Promise.all([
          fetch(`/api/measurements?node_id=${id}`, { signal: controller.signal }),
          fetch(`/api/alarms?limit=5&node_id=${id}`, { signal: controller.signal }),
        ]);
        if (!m.ok || !a.ok) throw new Error('Fiche indisponible.');
        setData(await m.json());
        setAlarms(((await a.json()) as AlarmsResponse).alarms);
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(errorText(err, 'Erreur réseau'));
      }
    })();
    return () => controller.abort();
  }, [row.id, refreshKey]);

  if (error) return <p className="text-red-700">{error}</p>;
  if (!data || !alarms) return <div className="h-40 animate-pulse bg-slate-100 rounded-md" />;

  const e = row.equipment;
  const series = data.series.find((s) => s.metric === metric) ?? data.series[0];
  const entry = row.node?.latest_entry;
  const facts: [string, string][] = [
    ['Constructeur', e?.vendor ?? 'non identifié'],
    ['Modèle', e?.model ?? 'non identifié'],
    ...(entry?.frequency_ghz !== undefined ? ([['Fréquence', `${String(entry.frequency_ghz).replace('.', ',')} GHz`]] as [string, string][]) : []),
    ...(entry?.distance_km !== undefined ? ([['Distance', `${String(entry.distance_km).replace('.', ',')} km`]] as [string, string][]) : []),
    ...(e?.ip_address ? ([['Adresse IP', e.ip_address]] as [string, string][]) : []),
    ['Mesures chargées', String(e?.measurement_rows ?? row.node?.sample_count ?? 0)],
    ...(e?.kpi_samples ? ([['Autres indicateurs', String(e.kpi_samples)]] as [string, string][]) : []),
    ['Alarmes reçues', String(e?.alarm_count ?? 0)],
  ];

  return (
    <div className="space-y-4">
      {series ? (
        <section className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Mesure affichée">
              {data.series.map((s) => (
                <button
                  key={s.metric}
                  type="button"
                  onClick={() => setMetric(s.metric)}
                  aria-pressed={s.metric === series.metric}
                  className={`px-2.5 py-1 rounded-md border cursor-pointer ${
                    s.metric === series.metric ? 'bg-blue-700 border-blue-700 text-white' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
            <div className="flex flex-wrap gap-4">
              <button type="button" onClick={() => onOpenForecast(row.id)} className="text-blue-700 hover:underline cursor-pointer">
                Voir sa prédiction
              </button>
              <button type="button" onClick={() => onOpenBudget(row.id)} className="text-blue-700 hover:underline cursor-pointer">
                Voir son bilan de liaison
              </button>
            </div>
          </div>
          <p className="text-slate-600">
            {series.label} ({series.unit || 'sans unité'}), dernières 24 h mesurées, heures UTC.
            {series.usual === null && ' Niveau habituel inconnu : il faut environ 6 h de mesures.'}
          </p>
          <MeasureChart series={series} />
        </section>
      ) : (
        <p className="text-slate-600">Aucune mesure radio pour cet équipement dans la source : seules ses alarmes sont connues.</p>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <section className="lg:col-span-2 space-y-1.5">
          <h3 className="font-semibold text-slate-900">Dernières alarmes</h3>
          {alarms.length === 0 ? (
            <p className="text-slate-500">Aucune alarme reçue.</p>
          ) : (
            <ul className="divide-y divide-slate-200">
              {alarms.map((a) => (
                <li key={a.id} className="py-1.5 flex flex-wrap gap-x-3">
                  <span className="font-mono text-slate-600">{dateTime(a.raised_at)}</span>
                  <span className={SEVERITY[a.severity].cls}>{SEVERITY[a.severity].label}</span>
                  <span className="text-slate-700">{a.description || a.code}</span>
                  <span className={a.active ? 'text-red-700' : 'text-slate-500'}>
                    {a.active ? 'active' : a.cleared_at ? `levée le ${dateTime(a.cleared_at)}` : 'levée'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="space-y-1.5">
          <h3 className="font-semibold text-slate-900">Identité</h3>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            {facts.map(([k, v]) => (
              <Fragment key={k}>
                <dt className="text-slate-500">{k}</dt>
                <dd className="text-slate-900">{v}</dd>
              </Fragment>
            ))}
          </dl>
          {e && e.detection_basis.length > 0 && (
            <p className="text-[11px] text-slate-500">
              Détection automatique, confiance {{ élevé: 'élevée', moyen: 'moyenne', faible: 'faible' }[e.confidence]} : {e.detection_basis.join(' ; ')}.
            </p>
          )}
        </section>
      </div>
    </div>
  );
}

/** Equipment of the network with their latest measurements, state and alarms. */
export function EquipmentView({
  agent1,
  agent3,
  refreshKey,
  selected,
  onSelect,
  onOpenForecast,
  onOpenBudget,
  onOpenSources,
}: {
  agent1: Agent1Result;
  agent3: Agent3Result;
  refreshKey: string;
  selected: string | null;
  onSelect: (node: string | null) => void;
  onOpenForecast: (node: string) => void;
  onOpenBudget: (node: string) => void;
  onOpenSources: () => void;
}) {
  const [inventory, setInventory] = useState<EquipmentInventoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState<Filter | null>(null);
  const [query, setQuery] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/equipment', { signal: controller.signal });
        if (!res.ok) throw new Error('Liste des équipements indisponible.');
        setInventory(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(errorText(err, 'Erreur réseau'));
      }
    })();
    return () => controller.abort();
  }, [refreshKey]);

  const rows = useMemo((): Row[] => {
    const key = (id: string) => id.trim().toUpperCase();
    const found = new Map((inventory?.equipment ?? []).map((e) => [key(e.node_id), e]));
    const nodes = new Map(agent1.nodes.map((n) => [key(n.node_id), n]));
    const states = new Map(agent3.assessments.map((a) => [key(a.node_id), a]));
    const out = [...new Set([...nodes.keys(), ...found.keys()])].map((k): Row => {
      const node = nodes.get(k);
      const equipment = found.get(k);
      const state = node && COLUMNS.some((c) => measured(node, c.metric)) ? states.get(k) : undefined;
      return {
        id: node?.node_id ?? equipment!.node_id,
        equipment,
        node,
        status: state?.status ?? null,
        uncertain: state?.uncertainty_status === 'insuffisant',
        activeAlarms: equipment?.active_alarm_count ?? 0,
      };
    });
    const rank = (r: Row) => (r.status === null ? 3 : RANK[r.status]);
    return out.sort((a, b) => rank(a) - rank(b) || b.activeAlarms - a.activeAlarms || a.id.localeCompare(b.id, 'fr', { numeric: true }));
  }, [inventory, agent1.nodes, agent3.assessments]);

  if (error) return <div className="bg-red-50 border border-red-200 text-red-800 rounded-md px-4 py-2.5 text-xs">{error}</div>;
  if (!inventory) return <div className="h-64 bg-white border border-slate-200 rounded-lg animate-pulse" />;

  const groups: Record<Filter, Row[]> = {
    measured: rows.filter((r) => r.status !== null),
    abnormal: rows.filter((r) => r.status === 'critique' || r.status === 'risk'),
    alarm: rows.filter((r) => r.activeAlarms > 0),
    all: rows,
  };
  const filter = asked ?? (groups.measured.length > 0 ? 'measured' : 'all');
  // A search covers every equipment, whatever the filter
  const q = query.trim().toUpperCase();
  const shown = q
    ? rows.filter((r) => `${r.id} ${techLabel(r)} ${r.equipment?.vendor ?? ''} ${r.equipment?.model ?? ''}`.toUpperCase().includes(q))
    : groups[filter];

  // Only the columns the source really measures
  const columns = COLUMNS.filter((c) => agent1.nodes.some((n) => measured(n, c.metric)));
  const hasRx = columns.some((c) => c.metric === 'rx_power_dbm');
  const span = columns.length + (hasRx ? 1 : 0) + 5;
  const lastMeasure = agent1.nodes.reduce((m, n) => (n.latest_entry.timestamp > m ? n.latest_entry.timestamp : m), '');
  const crit = groups.abnormal.filter((r) => r.status === 'critique').length;
  const alarmCount = rows.reduce((s, r) => s + r.activeAlarms, 0);

  const FILTERS: [Filter, string][] = [
    ['measured', 'Mesurés'],
    ['abnormal', 'Hors seuil'],
    ['alarm', 'En alarme'],
    ['all', 'Tous'],
  ];

  return (
    <div className="space-y-5 text-xs">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-4">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-slate-900 inline-flex items-center gap-2">
            <RadioTower className="w-5 h-5 text-blue-700" aria-hidden />
            Équipements &amp; mesures
          </h1>
          <p className="text-slate-600">Dernières mesures de chaque équipement, comparées à son propre niveau habituel.</p>
        </div>
        <button type="button" onClick={onOpenSources} className="text-blue-700 hover:underline cursor-pointer text-right">
          Source : {agent1.source_name}
        </button>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Tile label="Équipements détectés" value={rows.length} sub="reconnus automatiquement dans les données" />
        <Tile
          label="Équipements mesurés"
          value={groups.measured.length}
          sub={lastMeasure && groups.measured.length > 0 ? `dernière mesure : ${dateTime(lastMeasure)} UTC` : 'aucune mesure radio chargée'}
        />
        <Tile
          label="Hors seuil"
          value={groups.abnormal.length}
          sub={`${crit} critique(s) · ${groups.abnormal.length - crit} à risque`}
          tone={crit > 0 ? 'text-red-700' : groups.abnormal.length > 0 ? 'text-amber-700' : 'text-slate-900'}
        />
        <Tile label="Alarmes actives" value={alarmCount} sub={`sur ${groups.alarm.length} équipement(s)`} tone={alarmCount > 0 ? 'text-red-700' : 'text-slate-900'} />
      </div>

      <section className="bg-white border border-slate-200 rounded-lg">
        <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filtrer les équipements">
            {FILTERS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setAsked(id);
                  setQuery('');
                }}
                aria-pressed={!q && filter === id}
                className={`px-2.5 py-1 rounded-md border cursor-pointer ${
                  !q && filter === id ? 'bg-blue-700 border-blue-700 text-white' : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
                }`}
              >
                {label} ({groups[id].length})
              </button>
            ))}
          </div>
          <label className="relative">
            <span className="sr-only">Rechercher un équipement</span>
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Rechercher un équipement"
              className="w-64 pl-8 pr-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
            />
          </label>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-right">
            <thead className="text-slate-500 border-b border-slate-200">
              <tr>
                <th className="py-2 px-4 font-medium text-left">Équipement</th>
                <th className="py-2 pr-3 font-medium text-left">Technologie</th>
                {columns.map((c) => (
                  <th key={c.metric} className="py-2 pr-3 font-medium whitespace-nowrap">{c.label}</th>
                ))}
                {hasRx && <th className="py-2 pr-3 font-medium whitespace-nowrap" title="Rx mesuré moins Rx habituel (médiane des 24 dernières heures)">Écart Rx / habituel</th>}
                <th className="py-2 px-3 font-medium text-left">État</th>
                <th className="py-2 pr-3 font-medium whitespace-nowrap">Alarmes actives</th>
                <th className="py-2 pr-4 font-medium whitespace-nowrap">Dernière mesure (UTC)</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr>
                  <td colSpan={span} className="py-6 text-center text-slate-500">Aucun équipement ne correspond.</td>
                </tr>
              )}
              {shown.map((r) => {
                const open = selected === r.id;
                const n = r.status === null ? undefined : r.node;
                const gap = n && measured(n, 'rx_power_dbm') && n.usual.rx_power_dbm !== null ? n.latest_entry.rx_power_dbm - n.usual.rx_power_dbm : null;
                const meta = r.status && HEALTH_META[r.status];
                return (
                  <Fragment key={r.id}>
                    <tr
                      onClick={() => onSelect(open ? null : r.id)}
                      className={`border-b border-slate-100 cursor-pointer ${open ? 'bg-sky-50' : 'hover:bg-slate-50'}`}
                    >
                      <td className="py-2 px-4 text-left">
                        <button type="button" aria-expanded={open} className="font-mono text-slate-900 cursor-pointer">{r.id}</button>
                      </td>
                      <td className="py-2 pr-3 text-left text-slate-700">{techLabel(r)}</td>
                      {columns.map((c) => (
                        <td key={c.metric} className="py-2 pr-3 font-mono text-slate-900">
                          {n && measured(n, c.metric) ? formatMeasure(c.metric, n.latest_entry[c.metric]) : <span className="text-slate-400">—</span>}
                        </td>
                      ))}
                      {hasRx && <td className="py-2 pr-3 font-mono">{gap === null ? <span className="text-slate-400">—</span> : `${signedFr(gap)} dB`}</td>}
                      <td className="py-2 px-3 text-left whitespace-nowrap">
                        {meta ? (
                          <span className={meta.textClass}>
                            {meta.glyph} {meta.label}
                            {r.uncertain && <span className="font-normal text-slate-500"> (peu de mesures)</span>}
                          </span>
                        ) : (
                          <span className="text-slate-500">non mesuré</span>
                        )}
                      </td>
                      <td className={`py-2 pr-3 font-mono ${r.activeAlarms > 0 ? 'text-red-700 font-semibold' : 'text-slate-500'}`}>{r.activeAlarms}</td>
                      <td className="py-2 pr-4 font-mono text-slate-600 whitespace-nowrap">{n ? dateTime(n.latest_entry.timestamp) : '—'}</td>
                    </tr>
                    {open && (
                      <tr className="bg-slate-50 border-b border-slate-200">
                        <td colSpan={span} className="px-4 py-4 text-left">
                          <EquipmentSheet row={r} refreshKey={refreshKey} onOpenForecast={onOpenForecast} onOpenBudget={onOpenBudget} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        {!q && filter === 'measured' && rows.length > groups.measured.length && (
          <p className="px-4 py-2.5 text-slate-500">
            {rows.length - groups.measured.length} autre(s) équipement(s) sans mesure : seules leurs alarmes sont connues.{' '}
            <button type="button" onClick={() => setAsked('all')} className="text-blue-700 hover:underline cursor-pointer">Tout afficher</button>
          </p>
        )}
      </section>
    </div>
  );
}
