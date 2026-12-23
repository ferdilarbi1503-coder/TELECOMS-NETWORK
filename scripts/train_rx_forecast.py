"""Train the received-level (Rx) forecast used by server/agents/rxForecast.ts.

Source: OpenRainER-CML, Lepida S.c.p.A. (Emilia-Romagna, Italy), DOI 10.5281/zenodo.10593848,
licence CC BY 4.0, August 2022, 1-min RSL taken every 5 min, first sublink of each link.

Usage: python -I scripts/train_rx_forecast.py <CML_202208....nc.gz> server/agents/rxForecastWeights.ts
Needs numpy and netCDF4.

One ridge regression per horizon (5 to 180 min) predicts the change of the Rx level.
Days are kept apart: training 1-14 and 21-22 August, validation 15-18 August, test 23-31 August.
19 August is the day shown by the application: it is left out of all three and scored apart.
A horizon is kept only if it beats persistence ("the level does not change") on RMSE, on both the
validation and the test days.
"""
import gzip
import json
import sys

import netCDF4
import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

WINDOW = 72        # 6 h of 5-min samples: nominal level = median of the window
HORIZONS = range(1, 37)
RIDGE = 10.0
FADE_DB = -3.0     # "during a fade": level at least 3 dB below nominal
FEATURES = ['dev', 'd5', 'd30', 'mean30', 'std30']
REPORTED = (1, 3, 6, 12, 36)


def load(path):
    with gzip.open(path, 'rb') as f:
        ds = netCDF4.Dataset('mem', memory=f.read())
    t = np.asarray(ds['time'][:], dtype=np.int64)
    rsl = np.ma.filled(ds['rsl'][:, 0, :].astype(float), np.nan)
    freq = np.ma.filled(ds['frequency'][:, 0].astype(float), np.nan)
    ds.close()
    grid = np.arange(t[0], t[-1], 300)
    ix = np.minimum(np.searchsorted(t, grid), len(t) - 1)
    return grid, np.where(t[ix] == grid, rsl[:, ix], np.nan), freq


def features(x):
    def full(fill, start):
        out = np.full_like(x, np.nan)
        out[:, start:] = fill
        return out

    windows = sliding_window_view(x, WINDOW, axis=1)
    nominal = np.full_like(x, np.nan)
    for i in range(x.shape[0]):
        nominal[i, WINDOW - 1:] = np.median(windows[i], axis=1)
    six = sliding_window_view(x, 6, axis=1)
    f = {
        'dev': x - nominal,
        'd5': x - full(x[:, :-1], 1),
        'd30': x - full(x[:, :-6], 6),
        'mean30': full(six.mean(-1), 5) - nominal,
        'std30': full(six.std(-1), 5),
    }
    # Trend shown until now: slope of the last 18 samples, limited to 0.25 dB/min
    k = np.arange(18) - 8.5
    slope = full((sliding_window_view(x, 18, axis=1) * k).sum(-1) / (k ** 2).sum(), 17) / 5
    return np.stack([f[n] for n in FEATURES], -1), nominal, np.clip(slope, -0.25, 0.25)


def rmse(e):
    return round(float(np.sqrt((e ** 2).mean())), 2)


def main(src, dst):
    grid, x, freq = load(src)
    day = (grid - grid[0]) / 86400
    a, nominal, slope = features(x)
    ready = np.isfinite(a).all(-1)
    folds = {
        'train': (day < 14) | ((day >= 20) & (day < 22)),
        # Starts leave room for the 6 h window; ends for the longest horizon
        'val': (day >= 14.3) & (day < 17.85),
        'test': (day >= 22.45) & (day < 30.87),
        'storm': (day >= 18) & (day < 18.85),
    }
    models, scores = [], []
    for h in HORIZONS:
        y = np.full_like(x, np.nan)
        y[:, :-h] = x[:, h:] - x[:, :-h]
        good = ready & np.isfinite(y)
        m = good & folds['train']
        mu, sd = a[m].mean(0), a[m].std(0)
        design = np.c_[np.ones(m.sum()), (a[m] - mu) / sd]
        w = np.linalg.solve(design.T @ design + np.diag([0.0] + [RIDGE] * len(FEATURES)), design.T @ y[m])
        res = {}
        for fold in ('val', 'test', 'storm'):
            k = good & folds[fold]
            pred = w[0] + ((a[k] - mu) / sd) @ w[1:]
            fade = a[k][:, 0] < FADE_DB
            errs = {
                'model': y[k] - pred,
                'persistence': y[k],
                'trend': y[k] - slope[k] * h * 5,
                'nominal': y[k] - (nominal - x)[k],
            }
            res[fold] = {
                'n': int(k.sum()),
                'n_fade': int(fade.sum()),
                'rmse': {n: rmse(e) for n, e in errs.items()},
                'mae': {n: round(float(np.abs(e).mean()), 2) for n, e in errs.items()},
                'rmse_fade': {n: rmse(e[fade]) for n, e in errs.items()},
            }
        kept = all(res[f]['rmse']['model'] < res[f]['rmse']['persistence'] for f in ('val', 'test'))
        coef = w[1:] / sd
        if kept:
            models.append({
                'minutes': h * 5,
                'bias': round(float(w[0] - (mu * coef).sum()), 6),
                'weights': [round(float(c), 6) for c in coef],
                'rmse_test': res['test']['rmse']['model'],
                'rmse_persistence': res['test']['rmse']['persistence'],
                'rmse_fade_test': res['test']['rmse_fade']['model'],
                'rmse_fade_persistence': res['test']['rmse_fade']['persistence'],
            })
        if h in REPORTED:
            print(h * 5, 'min', 'kept' if kept else 'DROPPED')
            for fold, r in res.items():
                print('  ', fold, json.dumps(r))
    links = int((ready & folds['train']).any(1).sum())
    used = freq[(ready & folds['train']).any(1)] / 1000  # MHz in the source
    print('links', links, 'GHz', np.nanmin(used), np.nanmax(used), 'horizons kept', len(models))
    out = {
        'source': 'OpenRainER-CML, Lepida S.c.p.A., août 2022, DOI 10.5281/zenodo.10593848, CC BY 4.0',
        'links': links,
        'frequency_ghz': [round(float(np.nanmin(used)), 1), round(float(np.nanmax(used)), 1)],
        'horizons': models,
    }
    body = json.dumps(out, ensure_ascii=False, indent=2)
    with open(dst, 'w', encoding='utf-8', newline='\n') as f:
        f.write('// Generated by scripts/train_rx_forecast.py: do not edit by hand.\n'
                f'// Weights in order: {", ".join(FEATURES)}.\n'
                f'export const RX_FORECAST = {body};\n')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
