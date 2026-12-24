import { useCallback, useEffect, useRef, useState } from 'react';
import { Play, Radio, Square } from 'lucide-react';
import type { SnmpStatusResponse } from '../../shared/types';
import { errorText } from '../utils/errors';

const FIELD_LABELS: Record<string, string> = {
  throughput_mbps: 'débit',
  rx_rate_mbps: 'reçu',
  tx_rate_mbps: 'émis',
  capacity_mbps: 'capacité',
  cpu_usage: 'CPU',
  temperature_c: 'temp.',
  rx_power_dbm: 'RSL',
  tx_power_dbm: 'TSL',
  snr_db: 'SNR',
  ber: 'BER',
  frequency_ghz: 'fréq.',
  bandwidth_mhz: 'bande',
  latency_ms: 'latence',
  packet_loss_pct: 'pertes',
};

const UNITS: Record<string, string> = {
  throughput_mbps: ' Mb/s',
  rx_rate_mbps: ' Mb/s',
  tx_rate_mbps: ' Mb/s',
  capacity_mbps: ' Mb/s',
  cpu_usage: ' %',
  temperature_c: ' °C',
  rx_power_dbm: ' dBm',
  tx_power_dbm: ' dBm',
  snr_db: ' dB',
  frequency_ghz: ' GHz',
  bandwidth_mhz: ' MHz',
  latency_ms: ' ms',
  packet_loss_pct: ' %',
};

function formatTime(iso: string | null): string {
  return iso ? `${iso.slice(11, 19)} UTC` : '—';
}

/**
 * Real-time SNMP collection: start/stop, polled equipments and trap receiver.
 * `onAnalysis` is called when the server ran the agents on new SNMP data,
 * `onActivity` when anything shown elsewhere may have changed (alarms, equipments).
 */
export function SnmpPanel({ onAnalysis, onActivity }: { onAnalysis: () => void; onActivity: (key: string) => void }) {
  const [status, setStatus] = useState<SnmpStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lastRuns = useRef(0);
  const lastKey = useRef('');

  const apply = useCallback(
    (s: SnmpStatusResponse) => {
      setStatus(s);
      if (s.analysis_runs > lastRuns.current) onAnalysis();
      lastRuns.current = s.analysis_runs;
      const key = `${s.analysis_runs}|${s.traps.received}|${s.polls_done}`;
      if (key !== lastKey.current) {
        lastKey.current = key;
        onActivity(key);
      }
    },
    [onAnalysis, onActivity]
  );

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/snmp/status');
      if (!res.ok) throw new Error('État SNMP indisponible.');
      apply(await res.json());
    } catch (err) {
      setError(errorText(err, 'Erreur réseau'));
    }
  }, [apply]);

  const running = status?.running ?? false;
  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), running ? 5000 : 30000);
    return () => clearInterval(id);
  }, [refresh, running]);

  const command = async (action: 'start' | 'stop') => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/snmp/${action}`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? 'Commande SNMP refusée.');
        if (data.status) apply(data.status);
        return;
      }
      apply(data);
    } catch (err) {
      setError(errorText(err, 'Erreur réseau'));
    } finally {
      setBusy(false);
    }
  };

  if (!status) {
    return error ? <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs text-red-700">{error}</div> : null;
  }

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5">
          <Radio className="w-4 h-4 text-blue-700" />
          Collecte SNMP en temps réel
          {running && (
            <span className="ml-1 inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" /> active
            </span>
          )}
        </h2>
        {status.configured &&
          (running ? (
            <button
              type="button"
              onClick={() => void command('stop')}
              disabled={busy}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-slate-300 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <Square className="w-3.5 h-3.5" /> Arrêter
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void command('start')}
              disabled={busy}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-blue-700 text-white hover:bg-blue-800 disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" /> Démarrer la collecte
            </button>
          ))}
      </div>

      {error && <p className="text-red-700">{error}</p>}

      {!status.configured && (
        <p className="text-slate-600 leading-relaxed">
          {status.config_error ? (
            <span className="text-red-700">{status.config_error}</span>
          ) : (
            <>
              Aucune configuration SNMP. Copiez <code className="font-mono">config/snmp.example.json</code> en{' '}
              <code className="font-mono break-all">{status.config_path}</code>, puis indiquez vos équipements, communautés ou
              utilisateurs SNMPv3, et les OID constructeur des niveaux radio.
            </>
          )}
        </p>
      )}

      {status.configured && !running && status.polls_done === 0 && (
        <p className="text-slate-600">
          Démarrer la collecte remplace les données affichées par les mesures SNMP : interrogation toutes les{' '}
          {status.poll_interval_sec} s. Il faut deux interrogations pour calculer le premier débit.
        </p>
      )}

      {(running || status.polls_done > 0) && (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-slate-600">
            <span>
              Cycles : <span className="font-mono">{status.polls_done}</span> (toutes les {status.poll_interval_sec} s)
            </span>
            <span>
              Mesures : <span className="font-mono">{status.measurements_collected}</span>
            </span>
            <span>
              Analyses : <span className="font-mono">{status.analysis_runs}</span>
              {status.last_analysis_at ? ` (dernière ${formatTime(status.last_analysis_at)})` : ''}
            </span>
            <span>
              Traps :{' '}
              {status.traps.enabled ? (
                status.traps.listening ? (
                  <>
                    UDP {status.traps.port} · <span className="font-mono">{status.traps.received}</span> reçu(s)
                    {status.traps.rejected > 0 && (
                      <span className="text-amber-700"> · {status.traps.rejected} refusé(s) (communauté ou utilisateur inconnu)</span>
                    )}
                  </>
                ) : (
                  <span className="text-red-700">{status.traps.last_error ?? 'récepteur arrêté'}</span>
                )
              ) : (
                'désactivés'
              )}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-[11px]">
              <thead className="text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="py-1.5 pr-3 font-medium">Équipement</th>
                  <th className="py-1.5 pr-3 font-medium">Adresse</th>
                  <th className="py-1.5 pr-3 font-medium">Dernière réponse</th>
                  <th className="py-1.5 pr-3 font-medium">Valeurs relevées</th>
                  <th className="py-1.5 font-medium">Problème</th>
                </tr>
              </thead>
              <tbody>
                {status.targets.map((t) => (
                  <tr key={`${t.host}:${t.port}`} className="border-b border-slate-100 align-top">
                    <td className="py-1.5 pr-3">
                      <div className="font-mono text-slate-900">{t.node_id}</div>
                      {t.sys_descr && (
                        <div className="text-slate-500 max-w-xs truncate" title={t.sys_descr}>
                          {t.sys_descr}
                        </div>
                      )}
                    </td>
                    <td className="py-1.5 pr-3 font-mono whitespace-nowrap">
                      {t.host}:{t.port} · v{t.version}
                    </td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">
                      {formatTime(t.last_success_at)}
                      <div className="text-slate-500">
                        {t.polls_ok} ok · {t.polls_failed} échec(s)
                      </div>
                    </td>
                    <td className="py-1.5 pr-3">
                      {Object.keys(t.last_values).length === 0 ? (
                        <span className="text-slate-400">{t.polls_ok > 0 ? 'en attente de la 2e interrogation' : '—'}</span>
                      ) : (
                        Object.entries(t.last_values).map(([k, v]) => (
                          <span key={k} className="mr-2 whitespace-nowrap">
                            {FIELD_LABELS[k] ?? k} <span className="font-mono">{v}</span>
                            {UNITS[k] ?? ''}
                          </span>
                        ))
                      )}
                    </td>
                    <td className={`py-1.5 ${t.last_success_at === t.last_poll_at ? 'text-amber-700' : 'text-red-700'}`}>
                      {t.last_error ?? ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
