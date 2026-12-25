import { useEffect, useState } from 'react';
import type {
  Agent1Result,
  Agent2Result,
  ModulationOrder,
  TechPresetId,
  TheoreticalParams,
} from '../../shared/types';
import { fr } from '../utils/labels';
import { ScientificLineChart } from './Charts';
import { NumberField } from './NumberField';

// Faisceaux hertziens first, then the radio access generations
const PRESET_LABELS: Record<TechPresetId, string> = {
  microwave_18ghz: 'FH 18 GHz',
  mmwave_60ghz: 'mmWave 60 GHz',
  tetra_400: 'TETRA 400 MHz',
  gsm_900: '2G GSM 900',
  umts_2100: '3G UMTS 2100',
  lte_1800: '4G LTE 1800',
  nr_5g_3500: '5G NR 3,5 GHz',
};

const mbps = (v: number) => v.toFixed(v < 1 ? 3 : v < 10 ? 1 : 0).replace('.', ',');

const FIELD = 'w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md';

const isMicrowave = (t: TechPresetId) => t === 'microwave_18ghz' || t === 'mmwave_60ghz';

export function Agent2TheoreticalView({
  agent2,
  nodes,
  selected,
  onSelectNode,
  isBusy,
  onSimulate,
}: {
  agent2: Agent2Result;
  nodes: Agent1Result['nodes'];
  selected: string | null;
  onSelectNode: (node: string | null) => void;
  isBusy: boolean;
  onSimulate: (params: TheoreticalParams) => Promise<void>;
}) {
  const [params, setParams] = useState<TheoreticalParams>(agent2.active_params);
  const [presets, setPresets] = useState<Partial<Record<TechPresetId, TheoreticalParams>>>({});

  useEffect(() => {
    setParams(agent2.active_params);
  }, [agent2.active_params]);

  // The server's presets, so that both sides use the same reference values
  useEffect(() => {
    let cancelled = false;
    fetch('/api/agents/presets')
      .then((r) => (r.ok ? r.json() : {}))
      .then((p: Partial<Record<TechPresetId, TheoreticalParams>>) => {
        if (!cancelled) setPresets(p);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const sim = agent2.active_simulation;
  const microwave = isMicrowave(params.tech_preset);

  const node = nodes.find((n) => n.node_id === selected);
  const usualRx = node?.usual.rx_power_dbm ?? null;

  const applyPreset = (preset: TechPresetId) => {
    onSelectNode(null);
    const next: TheoreticalParams = {
      ...params,
      ...presets[preset],
      utilization_rho: params.utilization_rho,
      tech_preset: preset,
    };
    setParams(next);
    onSimulate(next);
  };

  const updateField = <K extends keyof TheoreticalParams>(
    key: K,
    value: TheoreticalParams[K]
  ) => {
    setParams((prev) => ({ ...prev, [key]: value }));
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">
            Bilan de liaison radio
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Origine : <span className="font-medium text-slate-900">Simulation théorique</span>{' '}
            (distincte des mesures logs et des prédictions IA) —{' '}
            {microwave
              ? 'faisceau hertzien : ITU-R P.525 (espace libre), P.838 (pluie), P.676 (gaz), Vigants-Barnett'
              : 'accès radio : 3GPP TR 38.901 UMa NLOS, masquage log-normal σ = 8 dB'}
            , Shannon-Hartley, BER M-QAM (AWGN), file M/M/1 et blocage Erlang-B.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
          {(Object.keys(PRESET_LABELS) as TechPresetId[]).map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => applyPreset(id)}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                params.tech_preset === id
                  ? 'bg-white text-slate-900 shadow-sm'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {PRESET_LABELS[id]}
            </button>
          ))}
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs flex flex-wrap items-center gap-x-6 gap-y-2">
        <label className="inline-flex items-center gap-2">
          <span className="text-slate-600">Équipement mesuré</span>
          <select
            value={node?.node_id ?? ''}
            onChange={(e) => onSelectNode(e.target.value || null)}
            className="font-mono px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
          >
            <option value="">aucun (simulation libre)</option>
            {nodes.map((n) => (
              <option key={n.node_id} value={n.node_id}>{n.node_id}</option>
            ))}
          </select>
        </label>
        {node && (
          <p className="text-slate-700 max-w-3xl">
            {usualRx !== null && (
              <>
                Niveau reçu habituel : <span className="font-mono font-semibold text-slate-900">{fr(usualRx)} dBm</span>, théorique :{' '}
                <span className="font-mono font-semibold text-slate-900">{fr(sim.theoretical_rx_dbm)} dBm</span>.{' '}
              </>
            )}
            Les gains d’antenne, les pertes et les autres paramètres absents de la source sont des valeurs par défaut : saisissez
            ceux de la liaison pour que la comparaison ait un sens.
          </p>
        )}
      </div>

      {/* Asymmetric Split Console */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Parameter Column */}
        <div className="lg:col-span-4 bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <h2 className="text-sm font-semibold text-slate-900">
            Paramètres de la liaison
          </h2>

          <div className="grid grid-cols-2 gap-3 text-xs">
            <NumberField label="Distance (km)" value={params.distance_km} onChange={(v) => updateField('distance_km', v)} min={0.1} step={0.1} className={FIELD} />

            <NumberField label="Fréquence (GHz)" value={params.frequency_ghz} onChange={(v) => updateField('frequency_ghz', v)} min={0.38} max={100} step={microwave ? 0.5 : 0.01} className={FIELD} />

            <NumberField label="Bande passante (MHz)" value={params.bandwidth_mhz} onChange={(v) => updateField('bandwidth_mhz', v)} min={0.01} step={params.bandwidth_mhz < 0.1 ? 0.005 : params.bandwidth_mhz < 5 ? 0.1 : 5} className={FIELD} />

            <NumberField label="Puissance Tx (dBm)" value={params.tx_power_dbm} onChange={(v) => updateField('tx_power_dbm', v)} step={1} className={FIELD} />

            <NumberField label="Gain Tx (dBi)" value={params.tx_gain_dbi} onChange={(v) => updateField('tx_gain_dbi', v)} step={1} className={FIELD} />

            <NumberField label="Gain Rx (dBi)" value={params.rx_gain_dbi} onChange={(v) => updateField('rx_gain_dbi', v)} step={1} className={FIELD} />

            <NumberField label="Facteur de bruit NF (dB)" value={params.noise_figure_db} onChange={(v) => updateField('noise_figure_db', v)} min={1} step={0.5} className={FIELD} />

            {microwave && (
              <NumberField label="Pluie (mm/h)" value={params.rain_rate_mmh} onChange={(v) => updateField('rain_rate_mmh', v)} min={0} max={150} step={2} className={FIELD} />
            )}

            <label className="space-y-1">
              <span className="text-slate-600 block">Modulation M-QAM</span>
              <select
                value={params.modulation}
                onChange={(e) => updateField('modulation', Number(e.target.value) as ModulationOrder)}
                className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md bg-white"
              >
                <option value={4}>QPSK (4-QAM)</option>
                <option value={16}>16-QAM</option>
                <option value={64}>64-QAM</option>
                <option value={256}>256-QAM</option>
                <option value={1024}>1024-QAM</option>
              </select>
            </label>

            <NumberField label="Sensibilité Rx (dBm)" value={params.rx_sensitivity_dbm} onChange={(v) => updateField('rx_sensitivity_dbm', v)} step={1} className={FIELD} />
          </div>

          <div className="space-y-1 text-xs pt-1">
            <div className="flex justify-between text-slate-600">
              <span>Charge du lien (ρ — modèle M/M/1)</span>
              <span className="font-mono font-semibold text-slate-900">
                {(params.utilization_rho * 100).toFixed(0)}%
              </span>
            </div>
            <input
              type="range"
              aria-label="Charge du lien"
              min={0.05}
              max={0.96}
              step={0.01}
              value={params.utilization_rho}
              onChange={(e) => updateField('utilization_rho', Number(e.target.value))}
              className="w-full accent-blue-700"
            />
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={() => onSimulate(params)}
            className="w-full py-2.5 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-50 cursor-pointer"
          >
            Recalculer la simulation & la détection
          </button>
        </div>

        {/* Computed Results + Formula Derivations */}
        <div className="lg:col-span-8 space-y-6">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 bg-white border border-slate-200 rounded-lg p-4">
            <div>
              <div className="text-xs text-slate-500">Signal Rx théorique</div>
              <div className="text-lg font-mono font-semibold text-slate-900 mt-0.5">
                {sim.theoretical_rx_dbm.toFixed(1)}{' '}
                <span className="text-xs font-normal text-slate-500">dBm</span>
              </div>
              <div className="text-[11px] font-mono text-slate-500">
                Marge {sim.fade_margin_db.toFixed(1)} dB
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500">SNR théorique</div>
              <div className="text-lg font-mono font-semibold text-slate-900 mt-0.5">
                {sim.theoretical_snr_db.toFixed(1)}{' '}
                <span className="text-xs font-normal text-slate-500">dB</span>
              </div>
              <div className="text-[11px] font-mono text-slate-500">
                Eb/N0 {sim.eb_n0_db.toFixed(1)} dB
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500">Capacité Shannon / Utile</div>
              <div className="text-lg font-mono font-semibold text-slate-900 mt-0.5">
                {mbps(sim.shannon_capacity_mbps)}{' '}
                <span className="text-xs font-normal text-slate-500">Mbps</span>
              </div>
              <div className="text-[11px] font-mono text-slate-500">
                Utile {mbps(sim.effective_capacity_mbps)} Mbps
              </div>
            </div>
            <div>
              <div className="text-xs text-slate-500">BER & Latence M/M/1</div>
              <div className="text-lg font-mono font-semibold text-slate-900 mt-0.5">
                {sim.theoretical_latency_ms.toFixed(2)}{' '}
                <span className="text-xs font-normal text-slate-500">ms</span>
              </div>
              <div className="text-[11px] font-mono text-slate-500">
                BER {sim.theoretical_ber.toExponential(1)}
              </div>
            </div>
          </div>

          {/* Formula Derivations */}
          <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-200">
            <div className="px-5 py-3 text-sm font-semibold text-slate-900">
              Dérivations mathématiques détaillées
            </div>
            {sim.formulas.map((f) => (
              <div
                key={f.id}
                className="px-5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="space-y-0.5">
                  <div className="text-xs font-semibold text-slate-900">{f.label}</div>
                  <div className="text-xs font-mono text-slate-700">{f.formula}</div>
                  <div className="text-[11px] font-mono text-slate-500">{f.substitution}</div>
                  <div className="text-[11px] text-slate-500">{f.note}</div>
                </div>
                <div className="sm:text-right shrink-0">
                  <div className="text-base font-mono font-semibold text-blue-700">
                    {f.result}{' '}
                    <span className="text-[11px] font-normal text-slate-500">{f.unit}</span>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Assumptions & Dimensional Consistency Checks */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="space-y-2">
              <div className="font-semibold text-slate-900">Hypothèses de modélisation</div>
              <ul className="list-disc list-inside text-[11px] text-slate-600 space-y-1">
                {sim.assumptions.map((a, idx) => (
                  <li key={idx}>{a}</li>
                ))}
              </ul>
            </div>
            <div className="space-y-2 border-t md:border-t-0 md:border-l border-slate-200 pt-3 md:pt-0 md:pl-4">
              <div className="font-semibold text-slate-900">Vérifications dimensionnelles & unités</div>
              <ul className="space-y-1.5 text-[11px]">
                {sim.dimensional_checks.map((c, idx) => (
                  <li key={idx} className={c.status === 'warning' ? 'text-amber-800' : 'text-slate-700'}>
                    <span className="font-medium">
                      {c.status === 'warning' ? '▲ ' : '● '}
                      {c.name} :
                    </span>{' '}
                    {c.detail}
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {/* Scientific Curves */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 bg-white border border-slate-200 rounded-lg p-5">
            <ScientificLineChart
              title="Capacité de Shannon vs SNR"
              unit="Mbps"
              height={180}
              xLabels={agent2.curves.shannon_vs_snr.map((p) => `${p.snr_db}dB`)}
              series={[
                {
                  label: 'Shannon',
                  values: agent2.curves.shannon_vs_snr.map((p) => p.shannon_mbps),
                  color: '#0f172a',
                },
                {
                  label: `Utile (${params.modulation}-QAM)`,
                  values: agent2.curves.shannon_vs_snr.map((p) => p.effective_mbps),
                  color: '#1d4ed8',
                  dashed: true,
                },
              ]}
            />
            <ScientificLineChart
              title={`log10(BER) vs Eb/N0 (${params.modulation}-QAM)`}
              unit="log10"
              height={180}
              yMinOverride={-12}
              yMaxOverride={0}
              xLabels={agent2.curves.ber_vs_ebn0.map((p) => `${p.eb_n0_db}dB`)}
              series={[
                {
                  label: 'AWGN théorique',
                  values: agent2.curves.ber_vs_ebn0.map((p) => p.log10_ber),
                  color: '#b91c1c',
                },
              ]}
            />
            <ScientificLineChart
              title="Latence M/M/1 vs Charge ρ"
              unit="ms"
              height={180}
              xLabels={agent2.curves.latency_vs_rho.map((p) => p.rho.toFixed(2))}
              series={[
                {
                  label: 'Latence totale',
                  values: agent2.curves.latency_vs_rho.map((p) => p.latency_ms),
                  color: '#b45309',
                },
              ]}
            />
            <ScientificLineChart
              title="Niveau Rx théorique vs Distance"
              unit="dBm"
              height={180}
              xLabels={agent2.curves.rx_vs_distance.map((p) => `${p.distance_km}km`)}
              series={[
                {
                  label: 'P_rx théorique',
                  values: agent2.curves.rx_vs_distance.map((p) => p.rx_dbm),
                  color: '#15803d',
                },
                {
                  label: 'Sensibilité',
                  values: agent2.curves.rx_vs_distance.map((p) => p.sensitivity_dbm),
                  color: '#64748b',
                  dashed: true,
                },
              ]}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
