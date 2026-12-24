import { useCallback, useEffect, useRef, useState } from 'react';
import { Play, ScrollText, Square } from 'lucide-react';
import type { SyslogStatusResponse, SyslogTransportStatus } from '../../shared/types';
import { errorText } from '../utils/errors';

function formatTime(iso: string | null): string {
  return iso ? `${iso.slice(11, 19)} UTC` : '—';
}

const SEVERITY_TONE: Record<string, string> = {
  emerg: 'text-red-700',
  alert: 'text-red-700',
  crit: 'text-red-700',
  err: 'text-orange-700',
  warning: 'text-amber-700',
};

function Transport({ name, t }: { name: string; t: SyslogTransportStatus }) {
  if (!t.enabled) return null;
  return t.listening ? (
    <span>
      {name} <span className="font-mono">{t.port}</span> en écoute
    </span>
  ) : t.last_error ? (
    <span className="text-red-700">{t.last_error}</span>
  ) : (
    <span>
      {name} <span className="font-mono">{t.port}</span>
    </span>
  );
}

/**
 * Real-time syslog reception: start/stop, counters and the last messages received.
 * `onActivity` is called when new messages may have changed the alarms or security events.
 */
export function SyslogPanel({ onActivity }: { onActivity: (key: string) => void }) {
  const [status, setStatus] = useState<SyslogStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lastKey = useRef('');

  const apply = useCallback(
    (s: SyslogStatusResponse) => {
      setStatus(s);
      const key = `syslog|${s.received}|${s.alarms}|${s.security_events}`;
      if (key !== lastKey.current) {
        lastKey.current = key;
        onActivity(key);
      }
    },
    [onActivity]
  );

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/syslog/status');
      if (!res.ok) throw new Error('État de la réception syslog indisponible.');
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
      const res = await fetch(`/api/syslog/${action}`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? 'Commande refusée.');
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
          <ScrollText className="w-4 h-4 text-blue-700" />
          Réception syslog en temps réel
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
              <Play className="w-3.5 h-3.5" /> Démarrer la réception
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
              Aucune configuration syslog. Copiez <code className="font-mono">config/syslog.example.json</code> en{' '}
              <code className="font-mono break-all">{status.config_path}</code>, puis indiquez le port d’écoute et les adresses
              des équipements autorisés à envoyer leur syslog.
            </>
          )}
        </p>
      )}

      {status.configured && !running && status.received === 0 && (
        <p className="text-slate-600 leading-relaxed">
          Les équipements envoient leur syslog au serveur ({status.udp.enabled ? `UDP ${status.udp.port}` : ''}
          {status.udp.enabled && status.tcp.enabled ? ', ' : ''}
          {status.tcp.enabled ? `TCP ${status.tcp.port}` : ''}) ; seules les {status.sources} adresse(s) ou réseau(x) déclarés
          sont acceptés. Les événements de sécurité vont dans Superviseur → Sécurité ; les autres messages de sévérité «{' '}
          {['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'][status.alarm_max_severity]} » ou plus grave
          deviennent des alarmes. Les mesures affichées ne changent pas.
        </p>
      )}

      {(running || status.received > 0) && (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-slate-600">
            <Transport name="UDP" t={status.udp} />
            <Transport name="TCP" t={status.tcp} />
            {status.tcp.enabled && status.tcp.listening && <span>{status.tcp.connections} connexion(s) TCP</span>}
            <span>
              Reçus : <span className="font-mono">{status.received}</span>
            </span>
            <span>
              Sécurité : <span className="font-mono">{status.security_events}</span>
            </span>
            <span>
              Alarmes : <span className="font-mono">{status.alarms}</span>
            </span>
            {status.refused > 0 && (
              <span className="text-amber-700">
                {status.refused} refusé(s) : adresse non déclarée
                {status.last_refused_address ? ` (dernière : ${status.last_refused_address})` : ''}
              </span>
            )}
          </div>

          {status.recent.length === 0 ? (
            <p className="text-slate-500">Aucun message reçu pour l’instant.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="text-slate-500 border-b border-slate-200">
                  <tr>
                    <th className="py-1.5 pr-3 font-medium">Reçu</th>
                    <th className="py-1.5 pr-3 font-medium">Équipement</th>
                    <th className="py-1.5 pr-3 font-medium">Sévérité</th>
                    <th className="py-1.5 pr-3 font-medium">Message</th>
                    <th className="py-1.5 font-medium">Pris en compte</th>
                  </tr>
                </thead>
                <tbody>
                  {status.recent.slice(0, 15).map((m, i) => (
                    <tr key={`${m.received_at}-${i}`} className="border-b border-slate-100 align-top">
                      <td className="py-1.5 pr-3 font-mono whitespace-nowrap">{formatTime(m.received_at)}</td>
                      <td className="py-1.5 pr-3">
                        <div className="font-mono text-slate-900">{m.node_id}</div>
                        {m.node_id !== m.source_address && <div className="text-slate-500 font-mono">{m.source_address}</div>}
                      </td>
                      <td className={`py-1.5 pr-3 ${SEVERITY_TONE[m.severity ?? ''] ?? 'text-slate-600'}`}>{m.severity ?? '—'}</td>
                      <td className="py-1.5 pr-3 text-slate-700 break-all">{m.message}</td>
                      <td className="py-1.5 whitespace-nowrap">
                        {m.kept_as === 'sécurité' ? (
                          <span className="text-blue-800">sécurité</span>
                        ) : m.kept_as === 'alarme' ? (
                          <span className="text-orange-700">alarme</span>
                        ) : (
                          <span className="text-slate-400">ignoré</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
