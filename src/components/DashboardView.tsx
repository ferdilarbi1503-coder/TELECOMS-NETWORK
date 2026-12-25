import { useEffect, useMemo, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { formatHorizon } from '../../shared/horizon';
import type { Agent1Result, Agent3Result, MeasurementSeries, MeasurementsResponse } from '../../shared/types';
import { HEALTH_META, fr, signedFr } from '../utils/labels';
import { DashboardHero, mapNodes } from './DashboardHero';
import { DashboardPanel, useDashboard } from './DashboardPanel';
import { ForecastChart } from './ForecastChart';
import { ForecastSummary, useForecast } from './ForecastView';
import { MeasureChart } from './MeasureChart';
import type { MapNode } from './NetworkMap';
import { PendingDecisionsPanel } from './PendingDecisionsPanel';
import { TopInterventions } from './SupervisionView';

function Value({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <div>
      <div className="text-xs text-slate-500">{label}</div>
      <div className={`text-xl font-semibold tabular-nums ${strong ? 'text-blue-700' : 'text-slate-900'}`}>{value}</div>
    </div>
  );
}

/** Measured level alone, for equipment the model cannot forecast. */
function MeasuredOnly({ id, refreshKey, reason }: { id: string; refreshKey: string; reason?: string }) {
  const [series, setSeries] = useState<MeasurementSeries | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setSeries(null);
    fetch(`/api/measurements?${new URLSearchParams({ node_id: id })}`, { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: MeasurementsResponse | null) => setSeries(d?.series.find((s) => s.metric === 'rx_power_dbm') ?? null))
      .catch(() => {
        /* the sentence below is enough */
      });
    return () => controller.abort();
  }, [id, refreshKey]);
  return (
    <div className="space-y-3">
      {series && <WideChart><MeasureChart series={series} /></WideChart>}
      <p className="text-sm text-slate-500">Pas de prédiction pour cet équipement{reason ? ` : ${reason}` : ''}.</p>
    </div>
  );
}

/** The charts are drawn for a wide card: on a phone they scroll instead of shrinking. */
const WideChart = ({ children }: { children: React.ReactNode }) => (
  <div className="overflow-x-auto">
    <div className="min-w-[760px]">{children}</div>
  </div>
);

/** Measured and predicted level of the equipment chosen on the map. */
function LinkCard({
  node,
  refreshKey,
  onOpenEquipment,
  onOpenForecast,
}: {
  node: MapNode;
  refreshKey: string;
  onOpenEquipment: (id: string) => void;
  onOpenForecast: (id: string | null) => void;
}) {
  const { data, error } = useForecast(refreshKey, node.id);
  const link = data?.links.find((l) => l.node_id === node.id);
  const step = data && link ? link.steps[data.horizons_min.indexOf(data.horizon_min)] : null;
  const detail = data?.detail?.node_id === node.id ? data.detail : null;
  const meta = HEALTH_META[node.status];
  const reason = data?.without_forecast.find((w) => w.nodes.includes(node.id))?.reason;

  return (
    <section className="card p-6 space-y-5" aria-label={`Niveau reçu de ${node.id}`}>
      <div className="flex flex-wrap items-end justify-between gap-x-10 gap-y-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-slate-900">{node.id}</h2>
          <p className="text-sm mt-0.5">
            <span className={meta.textClass}>{meta.glyph} {meta.label}</span>
            <span className="text-slate-500"> · niveau reçu en dBm, heures UTC</span>
          </p>
        </div>
        {link && data && (
          <div className="flex flex-wrap gap-x-8 gap-y-3">
            <Value label="Habituel" value={fr(link.reference_dbm)} />
            <Value label="Mesuré" value={fr(link.measured_dbm)} />
            {step && <Value label={`Prédit à +${formatHorizon(data.horizon_min)}`} value={fr(step.rx_dbm)} strong />}
            {step && <Value label="Variation prévue" value={`${signedFr(step.rx_dbm - link.measured_dbm)} dB`} />}
          </div>
        )}
        <div className="flex gap-2 text-xs font-medium">
          <button type="button" onClick={() => onOpenEquipment(node.id)} className="px-3 py-2 rounded-full border border-slate-300 text-slate-800 hover:bg-slate-50 cursor-pointer">
            Fiche de l’équipement
          </button>
          <button type="button" onClick={() => onOpenForecast(node.id)} className="px-3 py-2 rounded-full bg-blue-700 text-white hover:bg-blue-800 inline-flex items-center gap-1.5 cursor-pointer">
            Prédiction détaillée <ArrowRight className="w-3.5 h-3.5" aria-hidden />
          </button>
        </div>
      </div>
      {error ? (
        <p className="text-sm text-red-700">{error}</p>
      ) : !data ? (
        <div className="h-64 rounded-lg bg-slate-100 animate-pulse" />
      ) : detail && detail.measured.length > 0 ? (
        <WideChart><ForecastChart detail={detail} horizon={data.horizon_min} local={link?.tech !== 'microwave_18ghz'} /></WideChart>
      ) : (
        <MeasuredOnly id={node.id} refreshKey={refreshKey} reason={reason} />
      )}
    </section>
  );
}

export function DashboardView({
  agent1,
  agent3,
  refreshKey,
  dates,
  onOpenEquipment,
  onOpenForecast,
  onOpenTab,
}: {
  agent1: Agent1Result;
  agent3: Agent3Result;
  refreshKey: string;
  dates: React.ReactNode;
  onOpenEquipment: (id: string) => void;
  onOpenForecast: (id: string | null) => void;
  onOpenTab: (tab: 'supervision' | 'prediction' | 'security' | 'energy' | 'sources') => void;
}) {
  const { data, error } = useDashboard(refreshKey);
  const nodes = useMemo(() => mapNodes(agent1, agent3), [agent1, agent3]);
  const [chosen, setChosen] = useState<string | null>(null);
  // Opens on the worst equipment
  const current = nodes.find((n) => n.id === chosen) ?? nodes[0] ?? null;

  return (
    <>
      <DashboardHero nodes={nodes} data={data} dates={dates} selected={current?.id ?? null} onSelect={setChosen} />
      <div className="max-w-[1360px] mx-auto px-6 pb-10 -mt-14 space-y-6">
        {current && <LinkCard node={current} refreshKey={refreshKey} onOpenEquipment={onOpenEquipment} onOpenForecast={onOpenForecast} />}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
          <TopInterventions refreshKey={refreshKey} onOpen={() => onOpenTab('supervision')} />
          <ForecastSummary refreshKey={refreshKey} onOpen={() => onOpenForecast(null)} />
        </div>
        {error && <div className="card p-4 text-xs text-red-700">{error}</div>}
        {data && <DashboardPanel data={data} onOpenPrediction={() => onOpenTab('prediction')} />}
        <PendingDecisionsPanel refreshKey={refreshKey} onOpen={onOpenTab} />
      </div>
    </>
  );
}
