import { useEffect, useState } from 'react';
import { ClipboardCheck, Leaf, ShieldCheck } from 'lucide-react';
import type { OverviewPendingItem, OverviewResponse } from '../../shared/types';

type Target = 'security' | 'energy' | 'sources';

const SEVERITY_STYLE: Record<NonNullable<OverviewPendingItem['severity']>, string> = {
  critique: 'bg-red-700 text-white',
  élevée: 'bg-amber-500 text-white',
  moyenne: 'bg-blue-100 text-blue-900',
  faible: 'bg-slate-100 text-slate-600',
};

function LiveState({ label, configured, running, detail }: { label: string; configured: boolean; running: boolean; detail: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        className={`w-2 h-2 rounded-full ${running ? 'bg-emerald-500' : configured ? 'bg-slate-400' : 'bg-slate-200 border border-slate-300'}`}
        aria-hidden="true"
      />
      <span className="text-slate-700">{label} :</span>
      <span className={running ? 'text-emerald-700 font-medium' : 'text-slate-500'}>
        {running ? `active${detail ? ` · ${detail}` : ''}` : configured ? 'arrêtée' : 'non configurée'}
      </span>
    </span>
  );
}

function Card({
  icon,
  title,
  pending,
  total,
  noun,
  extra,
  items,
  empty,
  onOpen,
}: {
  icon: React.ReactNode;
  title: string;
  pending: number;
  total: number;
  noun: string;
  extra?: React.ReactNode;
  items: OverviewPendingItem[];
  empty: string;
  onOpen: () => void;
}) {
  return (
    <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3 text-xs flex flex-col">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5">
          {icon}
          {title}
        </h3>
        <button type="button" onClick={onOpen} className="text-blue-700 hover:underline cursor-pointer">
          Ouvrir
        </button>
      </div>
      <div>
        <span className={`text-2xl font-mono font-semibold ${pending > 0 ? 'text-slate-900' : 'text-slate-400'}`}>{pending}</span>
        <span className="ml-1.5 text-slate-500">
          en attente sur {total} {noun}
        </span>
        {extra && <div className="mt-1 text-[11px] text-slate-600">{extra}</div>}
      </div>
      {items.length > 0 ? (
        <ul className="divide-y divide-slate-100 border-t border-slate-100">
          {items.map((it) => (
            <li key={it.id} className="py-1.5 space-y-0.5">
              <div className="flex items-center gap-1.5 min-w-0">
                {it.severity && (
                  <span className={`shrink-0 px-1.5 py-px rounded text-[10px] font-medium ${SEVERITY_STYLE[it.severity]}`}>{it.severity}</span>
                )}
                <span className="font-mono text-slate-900 truncate" title={it.node}>
                  {it.node}
                </span>
              </div>
              <div className="text-slate-700 line-clamp-2" title={it.title}>
                {it.title}
              </div>
              <div className="text-[11px] text-slate-500">{it.detail}</div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-slate-500 border-t border-slate-100 pt-2">{empty}</p>
      )}
    </div>
  );
}

/**
 * What waits for the team's decision in the security and energy modules, and the
 * state of live collection, from GET /api/overview. Refreshed every 30 s while SNMP or
 * syslog collection runs, since new data can open incidents.
 */
export function PendingDecisionsPanel({ refreshKey, onOpen }: { refreshKey: string; onOpen: (tab: Target) => void }) {
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch('/api/overview', { signal: controller.signal });
        if (!res.ok) throw new Error('Synthèse des décisions indisponible.');
        setData(await res.json());
        setError(null);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Erreur réseau');
      }
    })();
    return () => controller.abort();
  }, [refreshKey, tick]);

  const live = Boolean(data && (data.live.snmp.running || data.live.syslog.running));
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => setTick((n) => n + 1), 30000);
    return () => clearInterval(id);
  }, [live]);

  if (error) return <div className="bg-white border border-slate-200 rounded-lg p-4 text-xs text-red-700">{error}</div>;
  if (!data) return <div className="h-40 bg-white border border-slate-200 rounded-lg animate-pulse" />;

  const s = data.security;
  const sev = s.pending_by_severity;
  const totalPending = s.pending + data.energy.pending;
  const { snmp, syslog } = data.live;

  return (
    <section className="space-y-3" aria-labelledby="pending-title">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
        <h2 id="pending-title" className="text-sm font-semibold text-slate-900 inline-flex items-center gap-1.5">
          <ClipboardCheck className="w-4 h-4 text-blue-700" />
          À décider
          <span className="font-normal text-slate-500">
            · {totalPending === 0 ? 'aucune décision en attente' : `${totalPending} proposition(s) ou incident(s) en attente`}
          </span>
        </h2>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
          <LiveState
            label="Collecte SNMP"
            configured={snmp.configured}
            running={snmp.running}
            detail={`${snmp.targets} équipement(s), ${snmp.traps_received} trap(s)`}
          />
          <button type="button" onClick={() => onOpen('sources')} className="cursor-pointer hover:underline">
            <LiveState
              label="Syslog"
              configured={syslog.configured}
              running={syslog.running}
              detail={`${syslog.received} reçu(s)${syslog.refused ? `, ${syslog.refused} refusé(s)` : ''}`}
            />
          </button>
        </div>
      </div>

      {totalPending === 0 ? (
        <p className="bg-white border border-slate-200 rounded-lg px-4 py-3 text-xs text-slate-600 flex flex-wrap gap-x-6 gap-y-1">
          <span>
            <button type="button" onClick={() => onOpen('security')} className="text-blue-700 hover:underline cursor-pointer">Sécurité</button> :{' '}
            {s.incidents === 0 ? 'aucun incident détecté' : 'toutes les réponses sont décidées'}
          </span>
          <span>
            <button type="button" onClick={() => onOpen('energy')} className="text-blue-700 hover:underline cursor-pointer">Énergie</button> :{' '}
            {data.energy.proposals === 0 ? 'aucune mise en veille à proposer' : 'toutes les propositions sont décidées'}
          </span>
        </p>
      ) : (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        <Card
          icon={<ShieldCheck className="w-4 h-4 text-blue-700" />}
          title="Sécurité"
          pending={s.pending}
          total={s.incidents}
          noun="incident(s)"
          extra={
            s.pending > 0 ? (
              <>
                {[
                  [sev.critique, 'critique(s)'],
                  [sev.elevee, 'élevée(s)'],
                  [sev.moyenne, 'moyenne(s)'],
                  [sev.faible, 'faible(s)'],
                ]
                  .filter(([n]) => Number(n) > 0)
                  .map(([n, label]) => `${n} ${label}`)
                  .join(' · ')}
                {s.log_synthetic && <span className="ml-1.5 px-1.5 py-px rounded bg-amber-100 text-amber-900">journal de démonstration</span>}
              </>
            ) : undefined
          }
          items={s.top}
          empty={s.incidents === 0 ? 'Aucun incident de sécurité détecté.' : 'Toutes les réponses ont été décidées.'}
          onOpen={() => onOpen('security')}
        />
        <Card
          icon={<Leaf className="w-4 h-4 text-blue-700" />}
          title="Énergie"
          pending={data.energy.pending}
          total={data.energy.proposals}
          noun="proposition(s) de veille"
          extra={data.energy.pending > 0 ? `${data.energy.pending_saving_w} W d’économie estimée pendant la veille` : undefined}
          items={data.energy.top}
          empty={data.energy.proposals === 0 ? 'Aucune période de faible activité exploitable.' : 'Toutes les propositions ont été décidées.'}
          onOpen={() => onOpen('energy')}
        />
      </div>
      )}
    </section>
  );
}
