"""Put earlier real measurements in front of data/openrainer_lepida_fh_real.csv.

The Rx forecast needs 6 h of levels before each forecast: with 24 h of data, 18 h of past
forecasts can be compared with what was then measured. Rows already in the file are kept as is.

Source: OpenRainER-CML, Lepida S.c.p.A., DOI 10.5281/zenodo.10593848, licence CC BY 4.0.
Usage: python -I scripts/extend_openrainer_fh.py <CML_202208....nc.gz> data/openrainer_lepida_fh_real.csv [hours]
Needs numpy and netCDF4.
"""
import csv
import gzip
import sys
from datetime import datetime, timezone

import netCDF4
import numpy as np

STEP_S = 300


def epoch(s):
    return int(datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp())


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')


def main(src, path, hours=24):
    with gzip.open(src, 'rb') as f:
        ds = netCDF4.Dataset('mem', memory=f.read())
    time = np.asarray(ds['time'][:], dtype=np.int64)
    ids = [str(c) for c in ds['cml_id'][:]]
    rsl = np.ma.filled(ds['rsl'][:, 0, :].astype(float), np.nan)
    tsl = np.ma.filled(ds['tsl'][:, 0, :].astype(float), np.nan)

    with open(path, encoding='utf-8', newline='') as f:
        lines = f.read().splitlines()
    comments = [l for l in lines if l.startswith('#')]
    header, *rows = [r for r in csv.reader(l for l in lines if l and not l.startswith('#'))]
    links = {}
    for r in rows:
        links.setdefault(r[1], []).append(r)

    out, skipped = [], 0
    for node, known in links.items():
        i = ids.index(node.split('-')[-1])
        first, last = epoch(known[0][0]), epoch(known[-1][0])
        for t in range(first - ((first - (last - hours * 3600)) // STEP_S) * STEP_S, first, STEP_S):
            k = int(np.searchsorted(time, t))
            if k >= len(time) or time[k] != t or not np.isfinite(rsl[i, k]) or not np.isfinite(tsl[i, k]):
                skipped += 1  # not measured: left out, never filled
                continue
            out.append([iso(t), node, known[0][2], f'{tsl[i, k]:.1f}', f'{rsl[i, k]:.1f}', *known[0][5:]])
        out.extend(known)

    start, end = min(r[0] for r in out), max(r[0] for r in out)
    comments = [f'# Window: {start[:19]}Z to {end[:19]}Z (5-min sampling, sublink 0). Only real RF fields included (no fabricated SNR/BER/throughput).'
                if c.startswith('# Window:') else c for c in comments]
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write('\n'.join([*comments, ','.join(header), *(','.join(r) for r in out)]) + '\n')
    print('rows', len(out), 'not measured', skipped, start, end)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2], *(int(h) for h in sys.argv[3:4]))
