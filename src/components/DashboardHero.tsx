import type { Agent1Result, Agent3Result, DashboardResponse, HealthLevel } from '../../shared/types';
import { fr } from '../utils/labels';
import { GLYPH, NIGHT, NetworkMap, type MapNode } from './NetworkMap';

const RANK: Record<HealthLevel, number> = { critique: 0, risk: 1, normal: 2 };

/** Measured equipment, worst first, with its state and position. */
export function mapNodes(agent1: Agent1Result, agent3: Agent3Result): MapNode[] {
  const status = new Map(agent3.assessments.map((a) => [a.node_id, a]));
  return agent1.nodes
    .map((n): MapNode & { score: number } => {
      const e = n.latest_entry;
      const a = status.get(n.node_id);
      return {
        id: n.node_id,
        status: a?.status ?? 'normal',
        score: a?.severity_score ?? 0,
        rx: (e.missing_fields ?? []).includes('rx_power_dbm') ? null : e.rx_power_dbm,
        site: e.site_lat != null && e.site_lon != null ? [e.site_lat, e.site_lon] : null,
        peer: e.peer_lat != null && e.peer_lon != null ? [e.peer_lat, e.peer_lon] : null,
      };
    })
    .sort((a, b) => RANK[a.status] - RANK[b.status] || b.score - a.score);
}

const plural = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`;

function headline(c: Record<HealthLevel, number>, total: number): string {
  if (total === 0) return 'Aucune mesure chargée';
  const parts = [
    c.critique > 0 && plural(c.critique, 'équipement critique', 'équipements critiques'),
    c.risk > 0 && `${c.risk} à risque`,
  ].filter(Boolean);
  return parts.length > 0 ? `${parts.join(', ')} sur ${total} mesurés` : `Les ${total} équipements mesurés sont à leur niveau habituel`;
}

function Figure({ value, label, sub, alert = false }: { value: React.ReactNode; label: string; sub: string; alert?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-4xl font-semibold tracking-tight tabular-nums" style={{ color: alert ? NIGHT.critique : '#fff' }}>{value}</div>
      <div className="text-sm font-medium text-white mt-1">{label}</div>
      <div className="text-xs text-blue-100/75 mt-0.5">{sub}</div>
    </div>
  );
}

/** Top of the dashboard: state of the network, key figures and map of the links. */
export function DashboardHero({
  nodes,
  data,
  dates,
  selected,
  onSelect,
}: {
  nodes: MapNode[];
  data: DashboardResponse | null;
  dates: React.ReactNode;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const count: Record<HealthLevel, number> = { critique: 0, risk: 0, normal: 0 };
  for (const n of nodes) count[n.status]++;
  const a = data?.alarms;
  const p = data?.prediction;
  const chips = nodes.slice(0, 14);

  return (
    <section className="hero-field text-white" aria-label="État du réseau">
      <div className="max-w-[1360px] mx-auto px-6 pt-8 pb-24 grid grid-cols-1 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-x-10 gap-y-8">
        <div className="flex flex-col gap-7 min-w-0">
          <div>
            <h1 className="text-3xl xl:text-[2.5rem] font-bold tracking-tight leading-[1.1] text-balance">
              Supervision &amp; Optimisation Intelligente du Réseau Radio
            </h1>
            {dates}
          </div>

          <div>
            <p className="text-lg font-medium">{headline(count, nodes.length)}</p>
            {nodes.length > 0 && (
              <>
                <div className="mt-3 flex gap-1 h-3" aria-hidden>
                  {(['critique', 'risk', 'normal'] as const).filter((s) => count[s] > 0).map((s) => (
                    <span key={s} className="rounded-full min-w-3" style={{ flex: count[s], background: NIGHT[s] }} />
                  ))}
                </div>
                <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-blue-50">
                  {(['critique', 'risk', 'normal'] as const).map((s) => (
                    <span key={s}>
                      <span style={{ color: NIGHT[s] }} aria-hidden>{GLYPH[s]}</span> {count[s]} {{ critique: count[s] > 1 ? 'critiques' : 'critique', risk: 'à risque', normal: count[s] > 1 ? 'normaux' : 'normal' }[s]}
                    </span>
                  ))}
                </div>
              </>
            )}
          </div>

          <div className="grid grid-cols-2 gap-x-6 gap-y-6 border-t border-white/15 pt-6">
            <Figure
              value={a?.active ?? '…'}
              alert={(a?.active ?? 0) > 0}
              label="Alarmes actives"
              sub={a ? `dont ${a.active_by_severity.critical + a.active_by_severity.major} critiques ou majeures` : ''}
            />
            <Figure value={a?.active_service_affecting ?? '…'} label="Avec impact sur le service" sub="signal perdu, lien coupé, panne" />
            <Figure
              value={!p ? '…' : p.status === 'trained' ? p.high_risk : '—'}
              alert={(p?.high_risk ?? 0) > 0}
              label={`Risque de panne élevé${p ? ` à ${p.horizon_h} h` : ''}`}
              sub={
                !p
                  ? ''
                  : p.status === 'trained'
                    ? p.f1 !== null && p.f1 < 0.3
                      ? 'modèle peu fiable à cette durée'
                      : `sur ${p.scored} équipements évalués`
                    : p.status === 'no_alarms'
                      ? 'aucune alarme pour apprendre'
                      : 'historique insuffisant'
              }
            />
            <Figure
              value={data?.equipment.total ?? '…'}
              label="Équipements détectés"
              sub={data?.equipment.by_kind.slice(0, 2).map((k) => `${k.count} ${k.kind}`).join(', ') ?? ''}
            />
          </div>
        </div>

        <div className="min-w-0 flex flex-col gap-4">
          <div className="rounded-2xl bg-black/20 ring-1 ring-white/10 overflow-hidden">
            <NetworkMap nodes={nodes} selected={selected} onSelect={onSelect} />
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Choisir un équipement">
            {chips.map((n) => (
              <button
                key={n.id}
                type="button"
                onClick={() => onSelect(n.id)}
                aria-pressed={n.id === selected}
                className={`px-2.5 py-1.5 rounded-full font-mono text-[11px] cursor-pointer transition-colors ${
                  n.id === selected ? 'bg-white text-slate-900' : 'bg-white/10 text-white hover:bg-white/20'
                }`}
              >
                <span style={{ color: n.id === selected ? undefined : NIGHT[n.status] }} aria-hidden>{GLYPH[n.status]}</span> {n.id}
                {n.rx !== null && <span className="opacity-70"> {fr(n.rx, 0)}</span>}
              </button>
            ))}
            {nodes.length > chips.length && <span className="self-center text-xs text-blue-100/75">et {plural(nodes.length - chips.length, 'autre', 'autres')}</span>}
          </div>
        </div>
      </div>
    </section>
  );
}
