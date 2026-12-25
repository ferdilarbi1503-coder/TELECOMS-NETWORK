import { useRef, useState } from 'react';
import { formatHorizon } from '../../shared/horizon';
import type { RxForecastResponse } from '../../shared/types';

type Detail = NonNullable<RxForecastResponse['detail']>;

const MEASURED = '#0f172a';
const PREDICTED = '#1d4ed8';
const W = 1240;
const H = 320;
const PAD = { l: 52, r: 16, t: 20, b: 30 };
const HOUR = 3_600_000;

export const hhmm = (iso: string) => iso.slice(11, 16);
export const dayHhmm = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)} ${iso.slice(11, 16)}`;
export const dbm = (v: number) => v.toFixed(1).replace('.', ',').replace('-', '−');

function path(points: [number, number][], maxGap: number, x: (t: number) => number, y: (v: number) => number): string {
  return points
    .map(([t, v], i) => `${i === 0 || t - points[i - 1][0] > maxGap ? 'M' : 'L'}${x(t).toFixed(1)} ${y(v).toFixed(1)}`)
    .join('');
}

function area(points: { t: number; low: number; high: number }[], x: (t: number) => number, y: (v: number) => number): string {
  if (points.length < 2) return '';
  const top = points.map((p) => `${x(p.t).toFixed(1)} ${y(p.high).toFixed(1)}`);
  const bottom = [...points].reverse().map((p) => `${x(p.t).toFixed(1)} ${y(p.low).toFixed(1)}`);
  return `M${[...top, ...bottom].join('L')}Z`;
}

/** Measured level, the values predicted for the same times, then the forecast from now on. */
export function ForecastChart({ detail, horizon, local = false }: { detail: Detail; horizon: number; /** Method learnt on the loaded data. */ local?: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);

  const measured = detail.measured.map((m) => ({ t: Date.parse(m.t), v: m.rx_dbm }));
  const replay = detail.replay.map((r) => ({ t: Date.parse(r.t), v: r.predicted_dbm, low: r.low_dbm, high: r.high_dbm }));
  const now = measured[measured.length - 1];
  const future = detail.forecast.map((f) => ({ t: Date.parse(f.t), v: f.rx_dbm, low: f.low_dbm, high: f.high_dbm }));
  const fan = [{ t: now.t, v: now.v, low: now.v, high: now.v }, ...future];

  // Break the line where measurements are missing, whatever their usual interval
  const gaps = measured.slice(1).map((m, i) => m.t - measured[i].t).sort((a, b) => a - b);
  const maxGap = Math.max(11 * 60_000, (gaps[gaps.length >> 1] ?? 0) * 2.2);

  const t0 = measured[0].t;
  const t1 = fan[fan.length - 1].t;
  const values = [...measured.map((m) => m.v), ...[...replay, ...fan].flatMap((p) => [p.low, p.high])];
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  const pad = Math.max(0, 10 - (hi - lo)) / 2; // a calm link must not look like a fade
  lo -= pad;
  hi += pad;
  const step = [2, 5, 10, 20, 50].find((s) => (hi - lo) / s <= 6) ?? 100;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;

  const x = (t: number) => PAD.l + ((t - t0) / (t1 - t0 || 1)) * (W - PAD.l - PAD.r);
  const y = (v: number) => PAD.t + ((hi - v) / (hi - lo || 1)) * (H - PAD.t - PAD.b);
  const yTicks = Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, i) => lo + i * step);
  const every = (t1 - t0 > 30 * HOUR ? 6 : t1 - t0 > 12 * HOUR ? 3 : 1) * HOUR;
  const xTicks: number[] = [];
  for (let t = Math.ceil(t0 / every) * every; t <= t1; t += every) xTicks.push(t);

  // Hover: nearest time, in the past or the future
  const times = [...measured.map((m) => m.t), ...future.map((f) => f.t)];
  const at = hover === null ? null : times.reduce((a, b) => (Math.abs(b - hover) < Math.abs(a - hover) ? b : a));
  const hMeasured = at === null ? undefined : measured.find((m) => m.t === at);
  const hPredicted = at === null ? undefined : (at > now.t ? future : replay).find((p) => p.t === at);
  const left = at === null ? 0 : (x(at) / W) * 100;

  const move = (clientX: number) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box) return;
    const px = ((clientX - box.left) / box.width) * W;
    setHover(t0 + ((px - PAD.l) / (W - PAD.l - PAD.r)) * (t1 - t0));
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-[11px] text-slate-600">
        <span className="inline-flex items-center gap-1.5">
          <span className="w-4 h-0.5" style={{ background: MEASURED }} aria-hidden /> Mesuré
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-4 h-0.5" style={{ background: PREDICTED }} aria-hidden /> Prédit {local ? '' : 'par le modèle '}{formatHorizon(horizon)} avant, puis prévision à venir
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-4 h-2.5 rounded-sm" style={{ background: PREDICTED, opacity: 0.18 }} aria-hidden /> Marge d’erreur (visée : 80 % des cas)
        </span>
      </div>
      <div className="relative">
        <svg
          ref={svg}
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-auto block"
          role="img"
          aria-label={`Niveau reçu mesuré et prédit de ${detail.node_id}`}
          onMouseMove={(e) => move(e.clientX)}
          onMouseLeave={() => setHover(null)}
        >
          <rect x={x(now.t)} y={PAD.t} width={x(t1) - x(now.t)} height={H - PAD.t - PAD.b} fill="#f1f5f9" />
          {yTicks.map((v) => (
            <g key={v}>
              <line x1={PAD.l} x2={W - PAD.r} y1={y(v)} y2={y(v)} stroke="#e2e8f0" />
              <text x={PAD.l - 8} y={y(v) + 4} textAnchor="end" className="fill-slate-500 font-mono text-[11px]">
                {String(v).replace('-', '−')}
              </text>
            </g>
          ))}
          {xTicks.map((t) => (
            <text key={t} x={x(t)} y={H - 10} textAnchor="middle" className="fill-slate-500 font-mono text-[11px]">
              {t % (24 * HOUR) === 0 ? dayHhmm(new Date(t).toISOString()) : hhmm(new Date(t).toISOString())}
            </text>
          ))}
          <path d={area(replay, x, y)} fill={PREDICTED} opacity={0.14} />
          <path d={area(fan, x, y)} fill={PREDICTED} opacity={0.2} />
          <path d={path(measured.map((m) => [m.t, m.v]), maxGap, x, y)} fill="none" stroke={MEASURED} strokeWidth="2" strokeLinejoin="round" />
          <path d={path(replay.map((p) => [p.t, p.v]), maxGap, x, y)} fill="none" stroke={PREDICTED} strokeWidth="2" strokeLinejoin="round" />
          <path d={path(fan.map((p) => [p.t, p.v]), Infinity, x, y)} fill="none" stroke={PREDICTED} strokeWidth="2.5" strokeLinejoin="round" />
          <line x1={x(now.t)} x2={x(now.t)} y1={PAD.t} y2={H - PAD.b} stroke="#64748b" strokeDasharray="4 3" />
          <text x={x(now.t) - 6} y={PAD.t - 6} textAnchor="end" className="fill-slate-600 text-[11px]">
            dernière mesure
          </text>
          <text x={x(now.t) + 6} y={PAD.t - 6} className="fill-slate-600 text-[11px]">
            prévision
          </text>
          {at !== null && (
            <g>
              <line x1={x(at)} x2={x(at)} y1={PAD.t} y2={H - PAD.b} stroke="#94a3b8" />
              {hMeasured && <circle cx={x(at)} cy={y(hMeasured.v)} r="4.5" fill={MEASURED} stroke="#fff" strokeWidth="2" />}
              {hPredicted && <circle cx={x(at)} cy={y(hPredicted.v)} r="4.5" fill={PREDICTED} stroke="#fff" strokeWidth="2" />}
            </g>
          )}
        </svg>
        {at !== null && (
          <div
            className="absolute top-6 z-10 bg-white border border-slate-200 rounded-md shadow-sm px-2.5 py-1.5 text-[11px] whitespace-nowrap pointer-events-none text-slate-700"
            style={left > 60 ? { right: `${100 - left + 1}%` } : { left: `${left + 1}%` }}
          >
            <div className="font-mono text-slate-900">{dayHhmm(new Date(at).toISOString())} UTC</div>
            {hMeasured && <div>Mesuré : <span className="font-mono">{dbm(hMeasured.v)} dBm</span></div>}
            {hPredicted ? (
              <>
                <div>Prédit : <span className="font-mono">{dbm(hPredicted.v)} dBm</span></div>
                <div>Marge : <span className="font-mono">{dbm(hPredicted.low)} à {dbm(hPredicted.high)}</span></div>
              </>
            ) : (
              <div className="text-slate-500">{local ? 'période d’apprentissage : pas de prévision à vérifier' : 'pas encore de prévision (6 h de mesures requises)'}</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
