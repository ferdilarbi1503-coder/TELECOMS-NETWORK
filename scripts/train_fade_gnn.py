"""Train the signal-drop risk used by server/agents/fadeRisk.ts: a graph neural network with one layer.

Node = microwave link. Edge = two links whose middles are less than 40 km apart.
Each link receives two messages, each made of three means: share of links fading, level under nominal, agitation.
One comes from its neighbours, weighted by 1 / (1 + km); the other from the whole network (a global node).
They go with the link's own five features (train_rx_forecast.py) through one hidden layer, which gives
the probability that a calm link loses at least 5 dB within the horizon.

The labels are measured drops. Days are kept apart: training 1-14 and 21-22 August, validation 15-18
(radius, stopping point, alert threshold), test 23-31. 19 August, shown by the application, is scored apart.
Three references are trained the same way: the link alone, the link and the whole network without neighbours,
and the full graph with the neighbours swapped at random. A horizon is kept only if the real neighbours
give a better average precision than all three, on both the validation and the test days.

Source: OpenRainER-CML, Lepida S.c.p.A., DOI 10.5281/zenodo.10593848, licence CC BY 4.0.
Usage: python -I scripts/train_fade_gnn.py <CML_202208....nc.gz> server/agents/fadeRiskWeights.ts data/openrainer_lepida_network.json
Needs numpy and netCDF4.
"""
import gzip
import json
import os
import sys
from concurrent.futures import ProcessPoolExecutor
from datetime import datetime, timezone

os.environ.setdefault('OPENBLAS_NUM_THREADS', '4')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import netCDF4
import numpy as np
from numpy.lib.stride_tricks import sliding_window_view
from train_rx_forecast import FADE_DB, features, load

RADIUS_KM = 40
DROP_DB = 5.0
CALM_DB = -1.5     # a link already lower than this under its nominal level is not calm any more
HORIZONS = [1, 3, 6, 12, 24, 36, 72, 144]  # 5-min steps
HIDDEN = 16
RECALL = 0.3       # the alert threshold finds 30 % of the drops of the validation days
SEEDS = 3
WINDOW = ('2022-08-18T07:38', '2022-08-19T07:13')  # same as data/openrainer_lepida_fh_real.csv


def positions(path):
    with gzip.open(path, 'rb') as f:
        ds = netCDF4.Dataset('mem', memory=f.read())
    ids = [str(c) for c in ds['cml_id'][:]]
    pos = np.stack([np.ma.filled(ds[k][:].astype(float), np.nan) for k in ('site_0_lat', 'site_0_lon', 'site_1_lat', 'site_1_lon')], 1)
    return ids, pos


def distances(pos):
    lat, lon = np.radians((pos[:, 0] + pos[:, 2]) / 2), np.radians((pos[:, 1] + pos[:, 3]) / 2)
    h = np.sin((lat[:, None] - lat) / 2) ** 2 + np.cos(lat[:, None]) * np.cos(lat) * np.sin((lon[:, None] - lon) / 2) ** 2
    d = 6371 * 2 * np.arcsin(np.sqrt(np.clip(h, 0, 1)))
    np.fill_diagonal(d, np.inf)
    return np.where(np.isfinite(d), d, np.inf)


def messages(weights, a, ready):
    total = weights @ ready.astype(float)
    total = np.where(total > 0, total, 1)
    sent = [(a[..., 0] < FADE_DB) & ready, np.where(ready, np.minimum(a[..., 0], 0), 0), np.where(ready, a[..., 4], 0)]
    return np.stack([(weights @ s) / total for s in sent], -1)


def auc(s, l):
    _, inv, count = np.unique(s, return_inverse=True, return_counts=True)
    rank = (np.cumsum(count) - (count - 1) / 2)[inv]
    p = l.sum()
    return float((rank[l].sum() - p * (p + 1) / 2) / (p * (len(l) - p)))


def average_precision(s, l):
    hit = l[np.argsort(-s, kind='stable')]
    return float((np.cumsum(hit) / np.arange(1, len(hit) + 1) * hit).sum() / hit.sum())


def precision_at(s, l, recall):
    hits = np.cumsum(l[np.argsort(-s, kind='stable')])
    k = int(np.searchsorted(hits, recall * hits[-1]))
    return float(hits[k] / (k + 1))


def score(p, z):
    return (np.tanh(z @ p[0] + p[1]) @ p[2] + p[3])[:, 0]


def fit(z, y, zv, yv, seed, steps=1200, batch=4096):
    """Adam on the log-loss; keeps the weights with the best average precision on the validation days."""
    rng = np.random.default_rng(seed)
    p = [rng.normal(0, 0.3, (z.shape[1], HIDDEN)), np.zeros(HIDDEN), np.zeros((HIDDEN, 1)), np.array([np.log(y.mean() / (1 - y.mean()))])]
    m, v, best = [0 * q for q in p], [0 * q for q in p], (-1, None)
    for s in range(1, steps + 1):
        i = rng.integers(0, len(z), batch)
        hid = np.tanh(z[i] @ p[0] + p[1])
        e = (1 / (1 + np.exp(-(hid @ p[2] + p[3])[:, 0])) - y[i])[:, None] / batch
        b = (e @ p[2].T) * (1 - hid * hid)
        for q, g, mi, vi in zip(p, [z[i].T @ b, b.sum(0), hid.T @ e, e.sum(0)], m, v):
            mi *= 0.9
            mi += 0.1 * g
            vi *= 0.999
            vi += 0.001 * g * g
            q -= 0.005 * (mi / (1 - 0.9 ** s)) / (np.sqrt(vi / (1 - 0.999 ** s)) + 1e-9)
        if s % 100 == 0:
            ap = average_precision(score(p, zv), yv)
            if ap > best[0]:
                best = (ap, [q.copy() for q in p])
    return best


def start(path):
    global X, A, READY, DAY, DIST
    grid, X, _ = load(path)
    A = features(X)[0]
    READY = np.isfinite(A).all(-1)
    DAY = (grid - grid[0]) / 86400
    DIST = distances(positions(path)[1])


def horizon(h):
    day = DAY
    # Lowest level within the horizon, when at least 80 % of it was measured
    n = X.shape[1] - h
    ahead = sliding_window_view(X[:, 1:], h, axis=1)
    low = np.full_like(X, np.nan)
    low[:, :n] = np.where(np.isfinite(ahead).mean(-1) > 0.8, np.where(np.isfinite(ahead), ahead, np.inf).min(-1), np.nan)
    label = low - X <= -DROP_DB
    usable = READY & np.isfinite(low) & (A[..., 0] > CALM_DB)
    end = day + h * 300 / 86400
    folds = {
        'train': usable & (((day < 14) & (end < 14.25)) | ((day >= 20) & (day < 22) & (end < 22.25))),
        'val': usable & (day >= 14.3) & (end < 18),
        'test': usable & (day >= 22.45) & (end < 31),
        'storm': usable & (day >= 18) & (day < 18.85),
    }
    lab = {f: label[k] for f, k in folds.items()}
    near = np.where(DIST < RADIUS_KM, 1 / (1 + np.where(np.isfinite(DIST), DIST, 0)), 0)
    swap = np.random.default_rng(7).permutation(len(near))
    everyone = 1 - np.eye(len(near))
    graphs = {'gnn': [near, everyone], 'alone': [], 'network': [everyone], 'random': [near[np.ix_(swap, swap)], everyone]}
    out = {'minutes': h * 5, 'rate': {f: round(100 * float(l.mean()), 2) for f, l in lab.items()}}
    for name, ws in graphs.items():
        z = np.concatenate([A, *(messages(w, A, READY) for w in ws)], -1)
        mu, sd = z[folds['train']].mean(0), z[folds['train']].std(0) + 1e-9
        s = {f: (z[k] - mu) / sd for f, k in folds.items()}
        _, p = max((fit(s['train'], lab['train'].astype(float), s['val'], lab['val'], k) for k in range(SEEDS)), key=lambda r: r[0])
        val = score(p, s['val'])
        cut = float(np.sort(val[lab['val']])[::-1][int(RECALL * lab['val'].sum())])
        res = {}
        for f in ('val', 'test', 'storm'):
            v = score(p, s[f])
            alert = v >= cut
            res[f] = {
                'auc': round(auc(v, lab[f]), 3),
                'ap': round(average_precision(v, lab[f]), 3),
                'precision_at_30_pct': round(100 * precision_at(v, lab[f], RECALL)),
                'precision_pct': round(100 * float(lab[f][alert].mean())),
                'recall_pct': round(100 * float(alert[lab[f]].mean())),
                'announced_pct': round(100 * float((1 / (1 + np.exp(-v[alert]))).mean())),
            }
        out[name] = res
        if name == 'gnn':
            r = lambda q: np.round(q, 5).tolist()
            # Standardisation folded into the first layer: the application feeds raw features
            out['weights'] = {
                'hidden': r(p[0].T / sd),
                'hidden_bias': r(p[1] - (mu / sd) @ p[0]),
                'out': r(p[2][:, 0]),
                'out_bias': round(float(p[3][0]), 5),
                'threshold': round(1 / (1 + float(np.exp(-cut))), 4),
            }
    return out


def network(path, dst):
    """Levels of all the links over the hours shown by the application: the neighbours of the loaded links."""
    grid, x, freq = load(path)
    ids, pos = positions(path)
    epoch = [int(datetime.fromisoformat(s).replace(tzinfo=timezone.utc).timestamp()) for s in WINDOW]
    k = (grid >= epoch[0]) & (grid <= epoch[1])
    links = [
        {'id': f'FH-LEPIDA-{i}', 'site': [round(float(v), 5) for v in p[:2]], 'peer': [round(float(v), 5) for v in p[2:]],
         'ghz': round(float(f) / 1000, 3), 'rx': [round(float(v), 1) if np.isfinite(v) else None for v in row]}
        for i, p, f, row in zip(ids, pos, freq, x[:, k])
        if np.isfinite(p).all() and np.isfinite(row).any()
    ]
    out = {'source': 'OpenRainER-CML, Lepida S.c.p.A., DOI 10.5281/zenodo.10593848, CC BY 4.0',
           'start': datetime.fromtimestamp(int(grid[k][0]), timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), 'step_min': 5, 'links': links}
    with open(dst, 'w', encoding='utf-8', newline='\n') as f:
        f.write('{' + ',\n'.join(f'"{k}":{json.dumps(v, ensure_ascii=False)}' for k, v in out.items() if k != 'links'))
        f.write(',\n"links":[\n' + ',\n'.join(json.dumps(l, separators=(',', ':')) for l in links) + '\n]}\n')
    print('network', len(links), 'links', out['start'], int(k.sum()), 'steps')


def main(src, weights, net):
    network(src, net)
    with ProcessPoolExecutor(len(HORIZONS), initializer=start, initargs=(src,)) as pool:
        models = list(pool.map(horizon, HORIZONS))
    kept = []
    for m in models:
        refs = ('alone', 'network', 'random')
        ok = all(m['gnn'][f]['ap'] > max(m[g][f]['ap'] for g in refs) for f in ('val', 'test'))
        print(m['minutes'], 'min', 'kept' if ok else 'DROPPED', 'drops %', m['rate'])
        for g in (*refs, 'gnn'):
            print('  ', g.ljust(7), json.dumps(m[g]))
        if ok:
            kept.append({'minutes': m['minutes'], **m['weights'], 'rate_test_pct': m['rate']['test'],
                         **{g: {'test': m[g]['test'], 'storm': m[g]['storm']} for g in ('gnn', *refs)}})
    out = {'source': 'OpenRainER-CML, Lepida S.c.p.A., août 2022, DOI 10.5281/zenodo.10593848, CC BY 4.0',
           'radius_km': RADIUS_KM, 'drop_db': DROP_DB, 'calm_db': CALM_DB, 'fade_db': FADE_DB, 'horizons': kept}
    with open(weights, 'w', encoding='utf-8', newline='\n') as f:
        f.write('// Generated by scripts/train_fade_gnn.py: do not edit by hand.\n'
                '// Inputs in order: dev, d5, d30, mean30, std30 of the link, then share fading, level under nominal and std30 of its neighbours, then of the whole network.\n'
                f'export const FADE_GNN = {json.dumps(out, ensure_ascii=False)};\n')


if __name__ == '__main__':
    main(*sys.argv[1:4])
