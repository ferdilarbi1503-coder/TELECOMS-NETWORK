import { useEffect, useState } from 'react';
import { RefreshCw, SlidersHorizontal, Sparkles } from 'lucide-react';
import type {
  Agent3Result,
  AnomalyThresholds,
  GeminiAgentBrief,
  HealthLevel,
} from '../../shared/types';

function statusMeta(level: HealthLevel): { label: string; glyph: string; textClass: string } {
  if (level === 'critique') {
    return { label: 'Critique', glyph: '■', textClass: 'text-red-700 font-semibold' };
  }
  if (level === 'risk') {
    return { label: 'Risk', glyph: '▲', textClass: 'text-amber-700 font-semibold' };
  }
  return { label: 'Normal', glyph: '●', textClass: 'text-emerald-700 font-medium' };
}

export function Agent3AnomaliesView({
  agent3,
  horizonMinutes,
  aiBrief,
  aiError,
  aiLoading,
  onGenerateAiBrief,
  onUpdateThresholds,
}: {
  agent3: Agent3Result;
  horizonMinutes: number;
  aiBrief: GeminiAgentBrief | null;
  aiError: string | null;
  aiLoading: boolean;
  onGenerateAiBrief: () => Promise<void>;
  onUpdateThresholds: (thresholds: Partial<AnomalyThresholds>) => Promise<void>;
}) {
  const [filter, setFilter] = useState<'all' | HealthLevel | 'uncertain'>('all');
  const [showThresholds, setShowThresholds] = useState(false);
  const [draftTh, setDraftTh] = useState<AnomalyThresholds>(agent3.thresholds_used);
  const [selectedId, setSelectedId] = useState<string>(
    agent3.assessments[0]?.node_id ?? ''
  );

  useEffect(() => {
    setDraftTh(agent3.thresholds_used);
  }, [agent3.thresholds_used]);

  const filtered = agent3.assessments.filter((a) =>
    filter === 'all'
      ? true
      : filter === 'uncertain'
        ? a.uncertainty_status === 'insuffisant'
        : a.status === filter
  );
  const active =
    filtered.find((a) => a.node_id === selectedId) ??
    agent3.assessments.find((a) => a.node_id === selectedId) ??
    filtered[0] ??
    agent3.assessments[0];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">
            Anomalies &amp; alertes
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Compare les mesures et leurs prévisions au bilan de liaison théorique, avec des
            seuils réglables et l’incertitude indiquée explicitement.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowThresholds((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            Seuils de décision
          </button>
          <button
            type="button"
            disabled={aiLoading}
            onClick={onGenerateAiBrief}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            {aiLoading ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" />
            )}
            Synthèse IA
          </button>
        </div>
      </div>

      {showThresholds && (
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">
              Règles et seuils configurables (Normal / Risk / Critique)
            </h2>
            <span className="text-[11px] text-slate-500">
              Toute modification recalcule immédiatement les verdicts
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-600 block">Δ Rx Risk (dB)</span>
              <input
                type="number"
                step={0.5}
                value={draftTh.rx_delta_risk_db}
                onChange={(e) => setDraftTh({ ...draftTh, rx_delta_risk_db: Number(e.target.value) })}
                className="w-full px-2 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 block">Δ Rx Critique (dB)</span>
              <input
                type="number"
                step={0.5}
                value={draftTh.rx_delta_critique_db}
                onChange={(e) => setDraftTh({ ...draftTh, rx_delta_critique_db: Number(e.target.value) })}
                className="w-full px-2 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 block">Δ SNR Risk (dB)</span>
              <input
                type="number"
                step={0.5}
                value={draftTh.snr_delta_risk_db}
                onChange={(e) => setDraftTh({ ...draftTh, snr_delta_risk_db: Number(e.target.value) })}
                className="w-full px-2 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 block">Charge Risk (0..1)</span>
              <input
                type="number"
                step={0.02}
                min={0.4}
                max={0.94}
                value={draftTh.util_risk}
                onChange={(e) => setDraftTh({ ...draftTh, util_risk: Number(e.target.value) })}
                className="w-full px-2 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 block">Échantillons min.</span>
              <input
                type="number"
                step={1}
                min={1}
                max={50}
                value={draftTh.min_samples_for_categorical}
                onChange={(e) =>
                  setDraftTh({ ...draftTh, min_samples_for_categorical: Number(e.target.value) })
                }
                className="w-full px-2 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 block">Latence Risk (ms)</span>
              <input
                type="number"
                step={1}
                value={draftTh.latency_risk_ms}
                onChange={(e) => setDraftTh({ ...draftTh, latency_risk_ms: Number(e.target.value) })}
                className="w-full px-2 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 block">Latence Critique (ms)</span>
              <input
                type="number"
                step={1}
                value={draftTh.latency_critique_ms}
                onChange={(e) =>
                  setDraftTh({ ...draftTh, latency_critique_ms: Number(e.target.value) })
                }
                className="w-full px-2 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 block">Δ Tx Risk (dB)</span>
              <input
                type="number"
                step={0.5}
                value={draftTh.tx_delta_risk_db}
                onChange={(e) => setDraftTh({ ...draftTh, tx_delta_risk_db: Number(e.target.value) })}
                className="w-full px-2 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600 block">Charge Critique (0..1)</span>
              <input
                type="number"
                step={0.02}
                min={0.5}
                max={0.99}
                value={draftTh.util_critique}
                onChange={(e) => setDraftTh({ ...draftTh, util_critique: Number(e.target.value) })}
                className="w-full px-2 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>
            <div className="flex items-end">
              <button
                type="button"
                onClick={() => onUpdateThresholds(draftTh)}
                className="w-full px-3 py-1.5 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 cursor-pointer"
              >
                Appliquer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Classification Summary */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 bg-white border border-slate-200 rounded-lg p-4">
        <div>
          <div className="text-xs text-slate-500">Équipements Normal</div>
          <div className="text-2xl font-mono font-semibold text-emerald-700 mt-0.5">
            {agent3.counts.normal}
          </div>
          <div className="text-[11px] text-slate-500">Conformes aux modèles théoriques</div>
        </div>
        <div>
          <div className="text-xs text-slate-500">Équipements Risk</div>
          <div className="text-2xl font-mono font-semibold text-amber-700 mt-0.5">
            {agent3.counts.risk}
          </div>
          <div className="text-[11px] text-slate-500">Dérive préventive détectée</div>
        </div>
        <div>
          <div className="text-xs text-slate-500">Équipements Critique</div>
          <div className="text-2xl font-mono font-semibold text-red-700 mt-0.5">
            {agent3.counts.critique}
          </div>
          <div className="text-[11px] text-slate-500">Intervention immédiate requise</div>
        </div>
        <div>
          <div className="text-xs text-slate-500">Anomalies actives</div>
          <div className="text-2xl font-mono font-semibold text-slate-900 mt-0.5">
            {agent3.active_anomalies_count}
          </div>
          <div className="text-[11px] font-mono text-slate-500">
            Indice d’écart moyen : {agent3.avg_severity_score}/100
          </div>
        </div>
      </div>

      {/* AI executive brief */}
      {(aiBrief || aiError) && (
        <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">
              Diagnostic de synthèse IA
            </h2>
            {aiBrief && (
              <span className="text-xs text-slate-500">
                Statut recommandé :{' '}
                <span className={statusMeta(aiBrief.statut_recommande).textClass}>
                  {statusMeta(aiBrief.statut_recommande).glyph}{' '}
                  {statusMeta(aiBrief.statut_recommande).label}
                </span>
              </span>
            )}
          </div>

          {aiError && (
            <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md p-3">
              {aiError}
            </div>
          )}

          {aiBrief && (
            <div className="space-y-4 text-xs text-slate-700 leading-relaxed">
              <p>{aiBrief.synthese_executive}</p>
              <p className="text-slate-600">{aiBrief.diagnostic_global}</p>
              <div className="border-t border-slate-200 pt-3">
                <div className="font-semibold text-slate-900 mb-2">
                  Plan d’intervention préventif recommandé
                </div>
                <ol className="list-decimal list-inside space-y-1">
                  {aiBrief.plan_intervention.map((step, i) => (
                    <li key={i}>{step}</li>
                  ))}
                </ol>
              </div>
              <p className="text-[11px] text-slate-500 border-t border-slate-100 pt-2">
                Validation théorique : {aiBrief.validation_theorique}
              </p>
            </div>
          )}
        </div>
      )}

      {/* Filter Bar + Split Table / Detailed Comparison */}
      <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md w-fit">
        {(
          [
            ['all', `Tous (${agent3.counts.total})`],
            ['critique', `Critique (${agent3.counts.critique})`],
            ['risk', `Risk (${agent3.counts.risk})`],
            ['normal', `Normal (${agent3.counts.normal})`],
            ['uncertain', `Incertain (${agent3.counts.uncertain})`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter(key)}
            className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              filter === key
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Equipment Classification List */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="overflow-x-auto max-h-[540px] overflow-y-auto">
            <table className="w-full text-xs border-collapse">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                <tr>
                  <th className="text-left px-4 py-2.5 font-medium">Équipement</th>
                  <th className="text-left px-2 py-2.5 font-medium">État</th>
                  <th className="text-right px-3 py-2.5 font-medium">Score écart</th>
                  <th className="text-right px-4 py-2.5 font-medium">ETA panne</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((a) => {
                  const meta = statusMeta(a.status);
                  const isSel = active?.node_id === a.node_id;
                  return (
                    <tr
                      key={a.node_id}
                      onClick={() => setSelectedId(a.node_id)}
                      className={`cursor-pointer hover:bg-slate-50 ${
                        isSel ? 'bg-blue-50/60' : ''
                      }`}
                    >
                      <td className="px-4 py-2.5">
                        <div className="font-mono font-medium text-slate-900">{a.node_id}</div>
                        <div className="text-[11px] text-slate-500">{a.tech_preset}</div>
                      </td>
                      <td className={`px-2 py-2.5 ${meta.textClass} whitespace-nowrap`}>
                        {meta.glyph} {meta.label}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-slate-900">
                        {a.severity_score.toFixed(1)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-slate-600">
                        {a.time_to_critical_min !== null ? `${a.time_to_critical_min} min` : '—'}
                      </td>
                    </tr>
                  );
                })}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={4} className="px-4 py-6 text-center text-slate-500">
                      Aucun équipement dans cette catégorie.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Selected Node Detailed Comparison */}
        <div className="lg:col-span-7 space-y-6">
          {active && (
            <>
              <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <h2 className="text-base font-mono font-semibold text-slate-900">
                      {active.node_id}
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Causes probables : {active.root_causes.join(' · ')}
                    </p>
                  </div>
                  <div className={`text-sm ${statusMeta(active.status).textClass}`}>
                    {statusMeta(active.status).glyph} {statusMeta(active.status).label} ·{' '}
                    <span className="font-mono">{active.severity_score}/100</span>
                  </div>
                </div>

                {active.uncertainty_reasons.length > 0 && (
                  <div
                    className={`text-[11px] rounded-md border p-2.5 space-y-0.5 ${
                      active.uncertainty_status === 'insuffisant'
                        ? 'bg-amber-50 border-amber-200 text-amber-900'
                        : 'bg-slate-50 border-slate-200 text-slate-600'
                    }`}
                  >
                    <div className="font-semibold">
                      Incertitude : {active.uncertainty_status}
                    </div>
                    {active.uncertainty_reasons.map((r, i) => (
                      <div key={i}>• {r}</div>
                    ))}
                  </div>
                )}

                {/* Comparison Matrix */}
                <div className="overflow-x-auto border border-slate-200 rounded-md">
                  <table className="w-full text-xs border-collapse">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="text-left px-3 py-2 font-medium">Indicateur</th>
                        <th className="text-right px-2 py-2 font-medium">Mesuré</th>
                        <th className="text-right px-2 py-2 font-medium whitespace-nowrap">
                          {active.deltas.some((d) => d.predicted_basis === 'modele') ? 'Prévision' : 'Tendance'} +{horizonMinutes} min
                        </th>
                        <th className="text-right px-2 py-2 font-medium">Théorique</th>
                        <th className="text-right px-2 py-2 font-medium">Écart</th>
                        <th className="text-left px-3 py-2 font-medium">Verdict</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {active.deltas.map((d) => {
                        const meta = statusMeta(d.status);
                        const fmt = (v: number | null) =>
                          v === null
                            ? '—'
                            : d.metric === 'ber'
                            ? v.toExponential(1)
                            : Math.abs(v) >= 100
                              ? v.toFixed(0)
                              : v.toFixed(2);
                        return (
                          <tr key={d.metric}>
                            <td className="px-3 py-2">
                              <div className="font-medium text-slate-900">
                                {d.label}{' '}
                                <span className="font-mono text-[10px] font-normal text-slate-400">
                                  {d.rule_id}
                                </span>
                              </div>
                              <div className="text-[10px] text-slate-500">
                                Risk : {d.threshold_risk} · Critique : {d.threshold_critique}
                                                              </div>
                            </td>
                            <td className="px-2 py-2 text-right font-mono">
                              {d.measured === null ? <span className="font-sans text-slate-500 whitespace-nowrap">non mesuré</span> : fmt(d.measured)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono text-blue-700">
                              {fmt(d.predicted)}
                              {d.predicted_basis && (
                                <div className="font-sans text-[10px] text-slate-500 whitespace-nowrap">
                                  {d.predicted_basis === 'modele' ? 'modèle IA' : 'tendance'}
                                </div>
                              )}
                            </td>
                            <td className="px-2 py-2 text-right font-mono text-slate-600">
                              {fmt(d.theoretical)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono">
                              {d.delta === null ? (
                                '—'
                              ) : (
                                <>
                                  {d.delta >= 0 ? '+' : ''}
                                  {d.delta.toFixed(d.metric === 'throughput_mbps' ? 0 : 2)}{' '}
                                  <span className="text-[10px] text-slate-500">{d.unit}</span>
                                </>
                              )}
                            </td>
                            <td className={`px-3 py-2 whitespace-nowrap ${d.measured === null ? 'text-slate-500' : meta.textClass}`}>
                              {d.measured === null ? 'non évalué' : `${meta.glyph} ${meta.label}`}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Preventive Actions */}
                <div className="space-y-2.5 pt-2">
                  <div className="text-xs font-semibold text-slate-900">
                    Actions préventives recommandées avant panne
                  </div>
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-md">
                    {active.preventive_actions.map((act, idx) => (
                      <div key={idx} className="p-3 space-y-1 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-medium text-slate-900">{act.action}</span>
                          <span className="text-[11px] font-mono text-slate-500">
                            Priorité : {act.priority}
                            {act.eta_before_failure_min !== null
                              ? ` · ETA ${act.eta_before_failure_min} min`
                              : ''}
                          </span>
                        </div>
                        <div className="font-mono text-[11px] text-blue-800 bg-slate-50 px-2 py-1 rounded border border-slate-200 overflow-x-auto">
                          {act.command}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          Impact attendu : {act.expected_impact}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
