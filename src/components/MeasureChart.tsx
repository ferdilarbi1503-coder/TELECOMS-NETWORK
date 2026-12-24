import { useRef, useState } from 'react';
import type { MeasurementSeries } from '../../shared/types';
import { fr } from '../utils/labels';
import { dayHhmm, hhmm } from './ForecastChart';

const W = 1240;
const H = 260;
const PAD = { l: 56, r: 150, t: 14, b: 28 };
const HOUR = 3_600_000;
const INK = '#0f172a';

export function formatMeasure(metric: MeasurementSeries['metric'], v: number): string {
  return metric === 'ber' ? v.toExponential(1) : fr(v);
}

/** One measured metric over the last 24 h, with the usual level and the alert limits. */
export function MeasureChart({ series }: { series: MeasurementSeries }) {
  const [hover, setHover] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const log = series.metric === 'ber';
  const scale = (v: number) => (log ? Math.log10(Math.max(v, 1e-12)) : v);

  const pts = series.points.map((p) => ({ t: Date.parse(p.t), v: p.v }));
  const gaps = pts.slice(1).map((p, i) => p.t - pts[i].t).sort((a, b) => a - b);
  const maxGap = Math.max(11 * 60_000, (gaps[gaps.length >> 1] ?? 0) * 3);
  const values = pts.map((p) => scale(p.v));
  // Usual level always shown; a limit only when it is near the data, not to flatten the curve
  const usual = series.usual === null ? null : scale(series.usual);
  let lo = Math.min(...values, usual ?? Infinity);
  let hi = Math.max(...values, usual ?? -Infinity);
  const reach = Math.max(hi - lo, log ? 1 : 10) * 1.2;
  const limits = series.limits.filter((l) => scale(l.value) >= lo - reach && scale(l.value) <= hi + reach);
  lo = Math.min(lo, ...limits.map((l) => scale(l.value)));
  hi = Math.max(hi, ...limits.map((l) => scale(l.value)));
  const minSpan = log ? 1 : 10; // a calm link must not look like a fade
  const pad = Math.max(minSpan - (hi - lo), 0) / 2;
  lo -= pad;
  hi += pad;
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500].find((s) => (hi - lo) / s <= 5) ?? 1000;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;

  const t0 = pts[0].t;
  const t1 = pts[pts.length - 1].t;
  const x = (t: number) => PAD.l + ((t - t0) / (t1 - t0 || 1)) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + ((hi - v) / (hi - lo || 1)) * (H - PAD.t - PAD.b);
  const yTicks = Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, i) => lo + i * step);
  const every = (t1 - t0 > 12 * HOUR ? 3 : 1) * HOUR;
  const xTicks: number[] = [];
  for (let t = Math.ceil(t0 / every) * every; t <= t1; t += every) xTicks.push(t);
  const d = pts
    .map((p, i) => `${i === 0 || p.t - pts[i - 1].t > maxGap ? 'M' : 'L'}${x(p.t).toFixed(1)} ${y(scale(p.v)).toFixed(1)}`)
    .join('');

  // Labels at the right of the lines, moved apart when two lines are close
  const lines = [
    ...(usual === null ? [] : [{ v: usual, label: `Habituel ${formatMeasure(series.metric, series.usual!)}`, color: '#047857', dash: '' }]),
    ...limits.map((l) => ({ v: scale(l.value), label: `${l.label} ${formatMeasure(series.metric, l.value)}`, color: l.level === 'critique' ? '#b91c1c' : '#b45309', dash: '6 4' })),
  ].sort((a, b) => b.v - a.v);
  const labelY: number[] = [];
  for (const l of lines) labelY.push(Math.max(y(l.v) + 4, (labelY[labelY.length - 1] ?? -Infinity) + 14));

  const at = hover === null ? null : pts.reduce((a, b) => (Math.abs(b.t - hover) < Math.abs(a.t - hover) ? b : a));
  const left = at ? (x(at.t) / W) * 100 : 0;

  return (
    <div className="relative">
      <svg
        ref={svg}
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto block"
        role="img"
        aria-label={`${series.label} mesuré sur les dernières 24 h`}
        onMouseMove={(e) => {
          const box = svg.current?.getBoundingClientRect();
          if (!box) return;
          const px = ((e.clientX - box.left) / box.width) * W;
          setHover(t0 + ((px - PAD.l) / (W - PAD.l - PAD.r)) * (t1 - t0));
        }}
        onMouseLeave={() => setHover(null)}
      >
        {yTicks.map((v) => (
          <g key={v}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(v)} y2={y(v)} stroke="#e2e8f0" />
            <text x={PAD.l - 8} y={y(v) + 4} textAnchor="end" className="fill-slate-500 font-mono text-[11px]">
              {log ? `1e${v}` : String(v).replace('-', '−')}
            </text>
          </g>
        ))}
        {xTicks.map((t) => (
          <text key={t} x={x(t)} y={H - 8} textAnchor="middle" className="fill-slate-500 font-mono text-[11px]">
            {t % (24 * HOUR) === 0 ? dayHhmm(new Date(t).toISOString()) : hhmm(new Date(t).toISOString())}
          </text>
        ))}
        {lines.map((l, i) => (
          <g key={l.label}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(l.v)} y2={y(l.v)} stroke={l.color} strokeWidth="1.5" strokeDasharray={l.dash} />
            <text x={W - PAD.r + 8} y={labelY[i]} className="fill-slate-700 text-[11px]">{l.label}</text>
          </g>
        ))}
        <path d={d} fill="none" stroke={INK} strokeWidth="2" strokeLinejoin="round" />
        {at && (
          <g>
            <line x1={x(at.t)} x2={x(at.t)} y1={PAD.t} y2={H - PAD.b} stroke="#94a3b8" />
            <circle cx={x(at.t)} cy={y(scale(at.v))} r="4.5" fill={INK} stroke="#fff" strokeWidth="2" />
          </g>
        )}
      </svg>
      {at && (
        <div
          className="absolute top-4 z-10 bg-white border border-slate-200 rounded-md shadow-sm px-2.5 py-1.5 text-[11px] whitespace-nowrap pointer-events-none text-slate-700"
          style={left > 60 ? { right: `${100 - left + 1}%` } : { left: `${left + 1}%` }}
        >
          <div className="font-mono text-slate-900">{dayHhmm(new Date(at.t).toISOString())} UTC</div>
          <div>
            {series.label} : <span className="font-mono">{formatMeasure(series.metric, at.v)} {series.unit}</span>
          </div>
        </div>
      )}
    </div>
  );
}
