import type { HealthLevel, TopologyResponse } from '../../shared/types';

interface LineSeries {
  label: string;
  values: number[];
  color: string;
  dashed?: boolean;
}

export function ScientificLineChart({
  title,
  unit,
  series,
  xLabels,
  band,
  splitIndex,
  height = 200,
  yMinOverride,
  yMaxOverride,
}: {
  title: string;
  unit: string;
  series: LineSeries[];
  xLabels: string[];
  band?: { low: number[]; high: number[]; color: string };
  splitIndex?: number;
  height?: number;
  yMinOverride?: number;
  yMaxOverride?: number;
}) {
  const width = 620;
  const padL = 52;
  const padR = 16;
  const padT = 14;
  const padB = 28;
  const innerW = width - padL - padR;
  const innerH = height - padT - padB;

  const allVals = [
    ...series.flatMap((s) => s.values),
    ...(band ? [...band.low, ...band.high] : []),
  ].filter((v) => Number.isFinite(v));

  const rawMin = allVals.length ? Math.min(...allVals) : 0;
  const rawMax = allVals.length ? Math.max(...allVals) : 1;
  const span = rawMax - rawMin || 1;
  const yMin = yMinOverride ?? rawMin - span * 0.08;
  const yMax = yMaxOverride ?? rawMax + span * 0.08;
  const ySpan = yMax - yMin || 1;

  const maxLen = Math.max(
    1,
    ...series.map((s) => s.values.length),
    band?.high.length ?? 0
  );
  const toX = (i: number) =>
    maxLen <= 1 ? padL + innerW / 2 : padL + (i / (maxLen - 1)) * innerW;
  const toY = (v: number) => padT + innerH - ((v - yMin) / ySpan) * innerH;

  const ticks = 4;
  const yTicks = Array.from({ length: ticks + 1 }, (_, i) => yMin + (i / ticks) * ySpan);
  const xTickIndices =
    maxLen <= 5
      ? Array.from({ length: maxLen }, (_, i) => i)
      : [0, Math.floor((maxLen - 1) / 3), Math.floor(((maxLen - 1) * 2) / 3), maxLen - 1];

  const bandPoints = band
    ? band.high
        .map((hi, i) => ({ i, lo: band.low[i], hi }))
        .filter((p) => Number.isFinite(p.lo) && Number.isFinite(p.hi))
    : [];
  const bandPath =
    bandPoints.length > 1
      ? [
          ...bandPoints.map(
            (p, idx) => `${idx === 0 ? 'M' : 'L'} ${toX(p.i).toFixed(1)} ${toY(p.hi).toFixed(1)}`
          ),
          ...[...bandPoints]
            .reverse()
            .map((p) => `L ${toX(p.i).toFixed(1)} ${toY(p.lo).toFixed(1)}`),
          'Z',
        ].join(' ')
      : null;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-xs font-semibold text-slate-900">
          {title} <span className="font-mono font-normal text-slate-500">({unit})</span>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
          {series.map((s) => (
            <span key={s.label} className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <svg width="14" height="6" aria-hidden="true">
                <line
                  x1="0"
                  y1="3"
                  x2="14"
                  y2="3"
                  stroke={s.color}
                  strokeWidth="2"
                  strokeDasharray={s.dashed ? '3 2' : undefined}
                />
              </svg>
              {s.label}
            </span>
          ))}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-auto block bg-slate-50/70 border border-slate-200 rounded-md"
        role="img"
        aria-label={title}
      >
        {/* Horizontal grid */}
        {yTicks.map((val, idx) => {
          const y = toY(val);
          return (
            <g key={idx}>
              <line
                x1={padL}
                y1={y}
                x2={width - padR}
                y2={y}
                stroke="#e2e8f0"
                strokeWidth="1"
              />
              <text
                x={padL - 6}
                y={y + 3.5}
                textAnchor="end"
                className="fill-slate-500 font-mono text-[10px]"
              >
                {Math.abs(val) >= 100
                  ? val.toFixed(0)
                  : Math.abs(val) >= 10
                    ? val.toFixed(1)
                    : val.toFixed(2)}
              </text>
            </g>
          );
        })}

        {/* Vertical history/forecast divider */}
        {splitIndex !== undefined && splitIndex > 0 && splitIndex < maxLen && (
          <g>
            <line
              x1={toX(splitIndex)}
              y1={padT}
              x2={toX(splitIndex)}
              y2={height - padB}
              stroke="#94a3b8"
              strokeWidth="1"
              strokeDasharray="4 3"
            />
            <text
              x={toX(splitIndex) + 4}
              y={padT + 10}
              className="fill-slate-500 font-mono text-[9px]"
            >
              Prédiction IA
            </text>
          </g>
        )}

        {/* Confidence band */}
        {bandPath && band && <path d={bandPath} fill={band.color} opacity={0.14} />}

        {/* Lines */}
        {series.map((s) => {
          let penDown = false;
          const d = s.values
            .map((v, i) => {
              if (!Number.isFinite(v)) {
                penDown = false;
                return '';
              }
              const cmd = penDown ? 'L' : 'M';
              penDown = true;
              return `${cmd} ${toX(i).toFixed(1)} ${toY(v).toFixed(1)}`;
            })
            .filter(Boolean)
            .join(' ');
          return (
            <path
              key={s.label}
              d={d}
              fill="none"
              stroke={s.color}
              strokeWidth="2"
              strokeDasharray={s.dashed ? '5 3' : undefined}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          );
        })}

        {/* X ticks */}
        {xTickIndices.map((idx) => (
          <text
            key={idx}
            x={toX(idx)}
            y={height - 8}
            textAnchor="middle"
            className="fill-slate-500 font-mono text-[10px]"
          >
            {xLabels[idx] ?? String(idx)}
          </text>
        ))}
      </svg>
    </div>
  );
}

export function TopologySvgGraph({
  topology,
  statusByNode,
  selectedNode,
  onSelectNode,
}: {
  topology: TopologyResponse | null;
  statusByNode: Record<string, HealthLevel>;
  selectedNode: string;
  onSelectNode: (id: string) => void;
}) {
  if (!topology || topology.nodes.length === 0) {
    return (
      <div className="h-[280px] flex items-center justify-center bg-slate-50 border border-slate-200 rounded-md text-xs text-slate-500">
        Topologie non disponible.
      </div>
    );
  }

  const width = 560;
  const height = 290;
  const cx = width / 2;
  const cy = height / 2;
  const rx = 205;
  const ry = 104;

  const coords = new Map<string, { x: number; y: number }>();
  topology.nodes.forEach((n, idx) => {
    const angle = (idx / topology.nodes.length) * 2 * Math.PI - Math.PI / 2;
    coords.set(n.node_id, {
      x: cx + rx * Math.cos(angle),
      y: cy + ry * Math.sin(angle),
    });
  });

  const colorFor = (status?: HealthLevel) => {
    if (status === 'critique') return '#b91c1c';
    if (status === 'risk') return '#b45309';
    return '#15803d';
  };

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-full h-auto block bg-slate-50/70 border border-slate-200 rounded-md"
      role="img"
      aria-label="Graphe de topologie réseau"
    >
      {topology.edges.map((e, idx) => {
        const u = coords.get(e.source);
        const v = coords.get(e.target);
        if (!u || !v) return null;
        return (
          <line
            key={idx}
            x1={u.x}
            y1={u.y}
            x2={v.x}
            y2={v.y}
            stroke="#cbd5e1"
            strokeWidth="1.25"
          />
        );
      })}

      {topology.nodes.map((n) => {
        const p = coords.get(n.node_id)!;
        const st = statusByNode[n.node_id] ?? 'normal';
        const isSelected = selectedNode === n.node_id;
        return (
          <g
            key={n.node_id}
            className="cursor-pointer"
            onClick={() => onSelectNode(n.node_id)}
          >
            {isSelected && (
              <circle
                cx={p.x}
                cy={p.y}
                r="17"
                fill="none"
                stroke="#1d4ed8"
                strokeWidth="2"
                strokeDasharray="3 2"
              />
            )}
            <circle
              cx={p.x}
              cy={p.y}
              r="11"
              fill={colorFor(st)}
              stroke="#ffffff"
              strokeWidth="2"
            />
            <text
              x={p.x}
              y={p.y + 24}
              textAnchor="middle"
              className="fill-slate-700 font-mono text-[9px] font-medium"
            >
              {n.node_id}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
