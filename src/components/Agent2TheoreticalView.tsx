import { useEffect, useState } from 'react';
import type {
  Agent2Result,
  ModulationOrder,
  TechPresetId,
  TheoreticalParams,
} from '../../shared/types';
import { ScientificLineChart } from './Charts';

const PRESET_LABELS: Record<TechPresetId, string> = {
  microwave_18ghz: 'Faisceau Hertzien 18 GHz',
  fiber_dwdm: 'Fibre Optique DWDM 1550 nm',
  nr_5g_3500: '5G NR Sub-6 (3,5 GHz)',
  mmwave_60ghz: 'Backhaul mmWave 60 GHz',
};

const PRESET_DEFAULTS: Record<TechPresetId, Partial<TheoreticalParams>> = {
  microwave_18ghz: {
    tech_preset: 'microwave_18ghz',
    frequency_ghz: 18,
    distance_km: 10,
    bandwidth_mhz: 56,
    tx_power_dbm: 24,
    tx_gain_dbi: 38,
    rx_gain_dbi: 38,
    rain_rate_mmh: 12,
    rx_sensitivity_dbm: -64,
    modulation: 256,
  },
  fiber_dwdm: {
    tech_preset: 'fiber_dwdm',
    frequency_ghz: 193100,
    distance_km: 40,
    bandwidth_mhz: 100,
    tx_power_dbm: 3,
    tx_gain_dbi: 0,
    rx_gain_dbi: 0,
    fiber_attenuation_db_per_km: 0.22,
    rx_sensitivity_dbm: -24,
    modulation: 64,
  },
  nr_5g_3500: {
    tech_preset: 'nr_5g_3500',
    frequency_ghz: 3.5,
    distance_km: 1.6,
    bandwidth_mhz: 100,
    tx_power_dbm: 43,
    tx_gain_dbi: 17,
    rx_gain_dbi: 2,
    rain_rate_mmh: 5,
    rx_sensitivity_dbm: -88,
    modulation: 256,
  },
  mmwave_60ghz: {
    tech_preset: 'mmwave_60ghz',
    frequency_ghz: 60,
    distance_km: 1.0,
    bandwidth_mhz: 200,
    tx_power_dbm: 18,
    tx_gain_dbi: 36,
    rx_gain_dbi: 36,
    rain_rate_mmh: 10,
    rx_sensitivity_dbm: -66,
    modulation: 64,
  },
};

export function Agent2TheoreticalView({
  agent2,
  isBusy,
  onSimulate,
}: {
  agent2: Agent2Result;
  isBusy: boolean;
  onSimulate: (params: TheoreticalParams) => Promise<void>;
}) {
  const [params, setParams] = useState<TheoreticalParams>(agent2.active_params);

  useEffect(() => {
    setParams(agent2.active_params);
  }, [agent2.active_params]);

  const sim = agent2.active_simulation;
  const isFiber = params.tech_preset === 'fiber_dwdm';

  const applyPreset = (preset: TechPresetId) => {
    const next: TheoreticalParams = {
      ...params,
      ...PRESET_DEFAULTS[preset],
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
            02. Agent de Simulation Théorique Télécoms
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Origine : <span className="font-medium text-slate-900">Simulation théorique</span>{' '}
            (distincte des mesures logs et des prédictions IA) — ITU-R P.525/P.838, Shannon-Hartley,
            BER M-QAM (AWGN), file M/M/1 et blocage Erlang-B.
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

      {/* Asymmetric Split Console */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Parameter Column */}
        <div className="lg:col-span-4 bg-white border border-slate-200 rounded-lg p-5 space-y-4">
          <h2 className="text-sm font-semibold text-slate-900">
            Paramètres de la liaison
          </h2>

          <div className="grid grid-cols-2 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-slate-600 block">Distance (km)</span>
              <input
                type="number"
                step={0.1}
                min={0.1}
                value={params.distance_km}
                onChange={(e) => updateField('distance_km', Math.max(0.1, Number(e.target.value) || 0.1))}
                className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>

            {!isFiber ? (
              <label className="space-y-1">
                <span className="text-slate-600 block">Fréquence (GHz)</span>
                <input
                  type="number"
                  step={0.5}
                  min={0.4}
                  value={params.frequency_ghz}
                  onChange={(e) =>
                    updateField('frequency_ghz', Math.max(0.4, Number(e.target.value) || 1))
                  }
                  className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
                />
              </label>
            ) : (
              <label className="space-y-1">
                <span className="text-slate-600 block">Atténuation (dB/km)</span>
                <input
                  type="number"
                  step={0.02}
                  min={0.1}
                  max={2}
                  value={params.fiber_attenuation_db_per_km}
                  onChange={(e) =>
                    updateField(
                      'fiber_attenuation_db_per_km',
                      Math.max(0.1, Number(e.target.value) || 0.22)
                    )
                  }
                  className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
                />
              </label>
            )}

            <label className="space-y-1">
              <span className="text-slate-600 block">Bande passante (MHz)</span>
              <input
                type="number"
                step={5}
                min={5}
                value={params.bandwidth_mhz}
                onChange={(e) =>
                  updateField('bandwidth_mhz', Math.max(1, Number(e.target.value) || 20))
                }
                className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-600 block">Puissance Tx (dBm)</span>
              <input
                type="number"
                step={1}
                value={params.tx_power_dbm}
                onChange={(e) => updateField('tx_power_dbm', Number(e.target.value))}
                className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-600 block">Gain Tx (dBi)</span>
              <input
                type="number"
                step={1}
                value={params.tx_gain_dbi}
                onChange={(e) => updateField('tx_gain_dbi', Number(e.target.value))}
                className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-600 block">Gain Rx (dBi)</span>
              <input
                type="number"
                step={1}
                value={params.rx_gain_dbi}
                onChange={(e) => updateField('rx_gain_dbi', Number(e.target.value))}
                className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>

            <label className="space-y-1">
              <span className="text-slate-600 block">Facteur de bruit NF (dB)</span>
              <input
                type="number"
                step={0.5}
                min={1}
                value={params.noise_figure_db}
                onChange={(e) => updateField('noise_figure_db', Number(e.target.value) || 6)}
                className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>

            {!isFiber && (
              <label className="space-y-1">
                <span className="text-slate-600 block">Pluie (mm/h)</span>
                <input
                  type="number"
                  step={2}
                  min={0}
                  max={150}
                  value={params.rain_rate_mmh}
                  onChange={(e) =>
                    updateField('rain_rate_mmh', Math.max(0, Number(e.target.value) || 0))
                  }
                  className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
                />
              </label>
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

            <label className="space-y-1">
              <span className="text-slate-600 block">Sensibilité Rx (dBm)</span>
              <input
                type="number"
                step={1}
                value={params.rx_sensitivity_dbm}
                onChange={(e) => updateField('rx_sensitivity_dbm', Number(e.target.value))}
                className="w-full px-2.5 py-1.5 font-mono border border-slate-300 rounded-md"
              />
            </label>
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
                {sim.shannon_capacity_mbps.toFixed(0)}{' '}
                <span className="text-xs font-normal text-slate-500">Mbps</span>
              </div>
              <div className="text-[11px] font-mono text-slate-500">
                Utile {sim.effective_capacity_mbps.toFixed(0)} Mbps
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
