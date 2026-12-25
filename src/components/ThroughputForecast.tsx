import { useState } from 'react';
import type { Agent1Result, UsualMetric } from '../../shared/types';
import { formatHorizon } from '../../shared/horizon';
import { ScientificLineChart } from './Charts';

const has = (n: Agent1Result['nodes'][number], metric: UsualMetric) => !(n.latest_entry.missing_fields ?? []).includes(metric);

/** Throughput model, shown only when the source measures the throughput well enough to train it. */
export function ThroughputForecast({ agent1 }: { agent1: Agent1Result }) {
  const nodes = agent1.nodes.filter((n) => has(n, 'throughput_mbps'));
  const [selected, setSelected] = useState<string | null>(null);
  const t = agent1.training;
  if (!t.trained || nodes.length === 0) return null;
  const node = nodes.find((n) => n.node_id === selected) ?? nodes[0];
  const mixed = new Set(nodes.map((n) => n.tech_type)).size > 1;
  const hist = node.history_throughput_mbps;
  const before = Array<number>(Math.max(0, hist.length - 1)).fill(NaN);
  const last = hist[hist.length - 1];
  const hz = formatHorizon(agent1.horizon_minutes);
  return (
    <section className="bg-white border border-slate-200 rounded-lg p-4 space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-slate-900">Prédiction du débit à +{hz}</h2>
        <select
          aria-label="Équipement"
          value={node.node_id}
          onChange={(e) => setSelected(e.target.value)}
          className="font-mono px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
        >
          {nodes.map((n) => (
            <option key={n.node_id}>{n.node_id}</option>
          ))}
        </select>
      </div>
      <ScientificLineChart
        title={`Débit mesuré et prédit (${node.node_id})`}
        unit="Mbps"
        height={195}
        splitIndex={hist.length - 1}
        xLabels={[...node.history_timestamps.map((ts) => ts.slice(11, 16)), ...node.forecast_minutes.map((m) => `+${formatHorizon(m)}`)]}
        series={[
          { label: 'Mesuré', values: hist, color: '#0f172a' },
          { label: `Prédit (+${hz})`, values: [...before, last, ...node.predicted_throughput_mbps], color: '#1d4ed8', dashed: true },
        ]}
        band={{
          low: [...before, last, ...node.throughput_ci_low],
          high: [...before, last, ...node.throughput_ci_high],
          color: '#1d4ed8',
        }}
      />
      <p className="text-slate-600">
        Appris sur {t.train_samples} relevés, vérifié sur {t.val_samples}
        {t.rmse_mbps === null
          ? ''
          : mixed
            ? ` · erreur ${t.rmse_capacity_pct?.toFixed(1).replace('.', ',')} % de la capacité d’un relevé au suivant, tous systèmes confondus`
            : ` · erreur ${t.rmse_mbps.toFixed(1).replace('.', ',')} Mbps d’un relevé au suivant`}
        {t.r2_score !== null ? ` · R² ${t.r2_score.toFixed(3).replace('.', ',')}` : ''}.
      </p>
    </section>
  );
}
