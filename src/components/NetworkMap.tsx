import { useEffect, useMemo, useRef, useState } from 'react';
import type { HealthLevel } from '../../shared/types';
import { fr } from '../utils/labels';

export interface MapNode {
  id: string;
  status: HealthLevel;
  rx: number | null;
  site: [lat: number, lon: number] | null;
  peer: [lat: number, lon: number] | null;
  /** Signal lost: dashed line, with its own word. */
  cut?: boolean;
}

export const CUT = { glyph: '✕', word: 'Signal perdu' };

/** State colours on the dark header; always shown with a label or a glyph. */
export const NIGHT: Record<HealthLevel, string> = { normal: '#45d9a0', risk: '#ffc247', critique: '#ff7272' };
export const GLYPH: Record<HealthLevel, string> = { normal: '●', risk: '▲', critique: '■' };

/** « FH-LEPIDA-275 » → « 275 »: the common prefix says nothing on the map. */
const shortNames = (ids: string[]) => {
  let prefix = ids[0] ?? '';
  for (const id of ids) while (!id.startsWith(prefix)) prefix = prefix.slice(0, -1);
  prefix = prefix.slice(0, prefix.lastIndexOf('-') + 1);
  return (id: string) => id.slice(prefix.length) || id;
};

const PAD = { l: 48, r: 48, t: 32, b: 68 };
const KM_PER_DEG = 111.32;

/** Links and sites at their real coordinates (no base map: nothing is fetched from outside). */
export function NetworkMap({
  nodes,
  selected,
  onSelect,
  words = { normal: 'Normal', risk: 'À risque', critique: 'Critique' },
  near,
  dense = false,
}: {
  nodes: MapNode[];
  selected: string | null;
  onSelect: (id: string) => void;
  words?: Record<HealthLevel, string>;
  /** Links drawn thicker, such as the neighbours of the selected one. */
  near?: Set<string>;
  /** Many links: smaller marks, names on the worst state only. */
  dense?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hover, setHover] = useState<string | null>(null);
  useEffect(() => {
    if (!box.current) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(300, Math.round(e.contentRect.width))));
    ro.observe(box.current);
    return () => ro.disconnect();
  }, []);

  const height = Math.round(Math.min(400, Math.max(280, width * 0.56)));
  const view = useMemo(() => {
    const placed = nodes.filter((n) => n.site);
    if (placed.length === 0) return null;
    const pts = placed.flatMap((n) => [n.site!, ...(n.peer ? [n.peer] : [])]);
    const lats = pts.map((p) => p[0]);
    const lons = pts.map((p) => p[1]);
    const lat0 = (Math.min(...lats) + Math.max(...lats)) / 2;
    const lon0 = (Math.min(...lons) + Math.max(...lons)) / 2;
    const kx = KM_PER_DEG * Math.cos((lat0 * Math.PI) / 180);
    const spanX = Math.max(4, (Math.max(...lons) - Math.min(...lons)) * kx);
    const spanY = Math.max(4, (Math.max(...lats) - Math.min(...lats)) * KM_PER_DEG);
    const scale = Math.min((width - PAD.l - PAD.r) / spanX, (height - PAD.t - PAD.b) / spanY);
    const cx = PAD.l + (width - PAD.l - PAD.r) / 2;
    const cy = PAD.t + (height - PAD.t - PAD.b) / 2;
    const xy = ([lat, lon]: [number, number]): [number, number] => [cx + (lon - lon0) * kx * scale, cy - (lat - lat0) * KM_PER_DEG * scale];
    const name = shortNames(placed.map((n) => n.id));

    const shapes = placed.map((n) => {
      const a = xy(n.site!);
      const b = n.peer ? xy(n.peer) : a;
      return { n, a, b, m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] as [number, number], text: name(n.id) };
    });
    // Labels: the worst states first, each at the first free place around its link; the others stay on hover
    const rank = { critique: 0, risk: 1, normal: 2 };
    const taken = shapes.flatMap((s) => [s.a, s.b].map(([x, y]) => ({ x: x - 5, y: y - 5, w: 10, h: 10 })));
    const labels = new Map<string, [number, number]>();
    for (const s of [...shapes].sort((p, q) => rank[p.n.status] - rank[q.n.status])) {
      if (dense && s.n.status !== 'critique') continue;
      const w = s.text.length * 7.6 + 4;
      // Outside the halo of a link in alert
      const halo = s.n.status === 'normal' ? 0 : dense ? 9 : 20;
      const right = Math.max(s.a[0], s.b[0], s.m[0] + halo);
      const left = Math.min(s.a[0], s.b[0], s.m[0] - halo);
      const top = Math.min(s.a[1], s.b[1], s.m[1] - halo);
      const bottom = Math.max(s.a[1], s.b[1], s.m[1] + halo);
      const spots: [number, number][] = [
        [right + 9, s.m[1] - 7],
        [left - 9 - w, s.m[1] - 7],
        [s.m[0] - w / 2, top - 23],
        [s.m[0] - w / 2, bottom + 9],
      ];
      const free = spots.find(
        ([x, y]) => x > 0 && x + w < width && y > 0 && y + 14 < height - 22 && !taken.some((t) => x < t.x + t.w && x + w > t.x && y < t.y + t.h && y + 14 > t.y)
      );
      if (free) {
        taken.push({ x: free[0], y: free[1], w, h: 14 });
        labels.set(s.n.id, free);
      }
    }

    // Graticule on round degrees
    const stepOf = (deg: number) => [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10].find((s) => deg / s <= 5) ?? 20;
    const degX = width / (kx * scale);
    const degY = height / (KM_PER_DEG * scale);
    const grid = (mid: number, span: number, step: number) => {
      const out: number[] = [];
      for (let v = Math.ceil((mid - span / 2) / step) * step; v <= mid + span / 2; v += step) out.push(Number(v.toFixed(4)));
      return out;
    };
    const sx = stepOf(degX);
    const sy = stepOf(degY);
    const km = [1, 2, 5, 10, 20, 50, 100, 200, 500].filter((k) => k * scale <= width * 0.25).at(-1) ?? 1;
    return {
      shapes,
      labels,
      meridians: grid(lon0, degX, sx).map((v) => ({ v, x: xy([lat0, v])[0], d: sx < 0.1 ? 2 : 1 })),
      parallels: grid(lat0, degY, sy).map((v) => ({ v, y: xy([v, lon0])[1], d: sy < 0.1 ? 2 : 1 })),
      km,
      kmPx: km * scale,
    };
  }, [nodes, width, height, dense]);

  const hovered = view?.shapes.find((s) => s.n.id === hover);
  return (
    <div ref={box} className="relative w-full">
      {!view ? (
        <p className="text-sm text-blue-100/80 py-16 text-center">La source ne donne pas les coordonnées des sites : la carte ne peut pas être tracée.</p>
      ) : (
        <>
          <svg width={width} height={height} className="block max-w-full" role="group" aria-label="Carte des liaisons selon leur état">
            {view.meridians.map((g) => (
              <g key={`x${g.v}`}>
                <line x1={g.x} x2={g.x} y1={0} y2={height} stroke="#fff" strokeOpacity="0.07" />
                <text x={g.x + 4} y={height - 6} className="font-mono text-[10px]" fill="#fff" fillOpacity="0.5">{fr(Math.abs(g.v), g.d)}° {g.v < 0 ? 'O' : 'E'}</text>
              </g>
            ))}
            {view.parallels.map((g) => (
              <g key={`y${g.v}`}>
                <line x1={0} x2={width} y1={g.y} y2={g.y} stroke="#fff" strokeOpacity="0.07" />
                {g.y > 16 && g.y < height - 30 && <text x={2} y={g.y - 4} className="font-mono text-[10px]" fill="#fff" fillOpacity="0.5">{fr(Math.abs(g.v), g.d)}° {g.v < 0 ? 'S' : 'N'}</text>}
              </g>
            ))}

            {[...view.shapes].reverse().map(({ n, a, b, m, text }) => {
              const on = n.id === selected || n.id === hover;
              const label = view.labels.get(n.id);
              const color = NIGHT[n.status];
              return (
                <g
                  key={n.id}
                  role="button"
                  tabIndex={0}
                  aria-label={`${n.id}, ${(n.cut ? CUT.word : words[n.status]).toLowerCase()}`}
                  aria-pressed={n.id === selected}
                  className="cursor-pointer outline-none focus-visible:[&>circle:last-of-type]:stroke-white"
                  onClick={() => onSelect(n.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelect(n.id);
                    }
                  }}
                  onMouseEnter={() => setHover(n.id)}
                  onMouseLeave={() => setHover(null)}
                >
                  <line x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke="transparent" strokeWidth={dense ? 12 : 22} strokeLinecap="round" />
                  {n.status !== 'normal' && !(dense && n.status === 'risk') && <circle cx={m[0]} cy={m[1]} r={dense ? 9 : 19} fill={color} fillOpacity={dense ? 0.28 : 0.16} />}
                  {n.status === 'critique' && !dense && (
                    <circle cx={m[0]} cy={m[1]} r="19" fill="none" stroke={color} strokeWidth="1.5" className="motion-safe:animate-ping [transform-box:fill-box] origin-center" style={{ animationDuration: '2.6s' }} />
                  )}
                  {on && <circle cx={m[0]} cy={m[1]} r={dense ? 13 : 24} fill="none" stroke="#fff" strokeWidth="1.5" />}
                  <line x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke={color} strokeWidth={on || near?.has(n.id) ? 4 : dense ? 1.75 : 3} strokeOpacity={!near || on || near.has(n.id) || n.status === 'critique' ? 1 : 0.55} strokeLinecap={n.cut ? 'butt' : 'round'} strokeDasharray={n.cut ? '4 3' : undefined} />
                  {(n.peer ? [a, b] : [a]).map((p, i) => (
                    <circle key={i} cx={p[0]} cy={p[1]} r={dense ? 1.75 : 3.5} fill="#fff" stroke={color} strokeWidth={dense ? 1 : 2} />
                  ))}
                  {label && (
                    <text x={label[0]} y={label[1] + 11.5} className="font-mono text-[12px] font-semibold" fill="#fff" fillOpacity={on || n.status !== 'normal' ? 1 : 0.75}>
                      {text}
                    </text>
                  )}
                </g>
              );
            })}

            <g transform={`translate(${width - view.kmPx - 12} ${height - 28})`}>
              <path d={`M0 -5V0H${view.kmPx}V-5`} fill="none" stroke="#fff" strokeOpacity="0.8" strokeWidth="1.5" />
              <text x={view.kmPx / 2} y={-6} textAnchor="middle" className="font-mono text-[11px]" fill="#fff">{view.km} km</text>
            </g>
          </svg>
          {hovered && (
            <div
              className="absolute pointer-events-none rounded-lg bg-white text-slate-900 shadow-lg px-3 py-2 text-xs whitespace-nowrap z-10"
              style={{ top: Math.max(0, hovered.m[1] - 74), ...(hovered.m[0] > width / 2 ? { right: width - hovered.m[0] + 20 } : { left: hovered.m[0] + 20 }) }}
            >
              <div className="font-mono font-semibold">{hovered.n.id}</div>
              <div className="text-slate-600">
                {hovered.n.cut ? CUT.glyph : GLYPH[hovered.n.status]} {hovered.n.cut ? CUT.word : words[hovered.n.status]}
                {hovered.n.rx !== null && <> · Rx <span className="font-mono">{fr(hovered.n.rx)} dBm</span></>}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
