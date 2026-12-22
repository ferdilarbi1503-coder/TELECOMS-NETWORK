"""Derive NMS-style threshold alarms from OpenRainER CML RSL time series.

Source: OpenRainER-CML, Lepida S.c.p.A. (Emilia-Romagna, Italy), DOI 10.5281/zenodo.10593848,
licence CC BY 4.0. The alarms are DERIVED from the measured RSL by the rules below: they are
not alarms exported by the operator's NMS.

Usage: python -I scripts/derive_openrainer_alarms.py <out.csv|-> <CML_YYYYMM....nc.gz> [...]
       npx tsx scripts/build_alarms_xlsx.ts <out.csv> data/openrainer_lepida_alarms_2022-08.xlsx
With "-" only statistics are printed. Needs numpy and netCDF4.

Rules (per sublink, 1-min RSL):
  nominal RSL  = median RSL of the sublink over the whole period read
  minor     RSL_DEGRADE   fade >= 10 dB below nominal
  major     RSL_DEEP_FADE fade >= 20 dB below nominal
  critical  RX_SIGNAL_LOSS RSL <= -90 dBm
An alarm is raised after 2 consecutive minutes beyond its threshold and cleared
after 5 consecutive minutes back within threshold - 3 dB (hysteresis).
Missing samples neither raise nor clear an alarm.
"""
import csv
import gzip
import sys
from datetime import datetime, timezone

import netCDF4
import numpy as np

RAISE_MIN = 2
CLEAR_MIN = 5
HYST_DB = 3.0
LEVELS = [
    # code, severity, description, test(rsl, nominal) -> beyond, test_clear -> back within
    ('RSL_DEGRADE', 'minor', 'RSL dégradé : plus de 10 dB sous le niveau nominal',
     lambda r, n: n - r >= 10, lambda r, n: n - r < 10 - HYST_DB),
    ('RSL_DEEP_FADE', 'major', 'Évanouissement profond : plus de 20 dB sous le niveau nominal',
     lambda r, n: n - r >= 20, lambda r, n: n - r < 20 - HYST_DB),
    ('RX_SIGNAL_LOSS', 'critical', 'Perte du signal reçu : RSL ≤ -90 dBm',
     lambda r, n: r <= -90, lambda r, n: r > -90 + HYST_DB),
]


def load(path):
    with gzip.open(path, 'rb') as f:
        ds = netCDF4.Dataset('mem', memory=f.read())
    out = {
        'time': np.asarray(ds.variables['time'][:], dtype=np.int64),
        'rsl': np.ma.filled(ds.variables['rsl'][:].astype(float), np.nan),
        'cml': [str(c) for c in ds.variables['cml_id'][:]],
        'sub': [str(s) for s in ds.variables['sublink_id'][:]],
        'freq': np.ma.filled(ds.variables['frequency'][:].astype(float), np.nan),
        'length': np.ma.filled(ds.variables['length'][:].astype(float), np.nan),
    }
    ds.close()
    return out


def episodes(rsl, nominal, beyond, back):
    """Yield (start_idx, end_idx or None) of alarm episodes."""
    active = False
    run_beyond = 0
    run_back = 0
    start = None
    for i, r in enumerate(rsl):
        if np.isnan(r):
            continue
        if not active:
            run_beyond = run_beyond + 1 if beyond(r, nominal) else 0
            if run_beyond >= RAISE_MIN:
                active, start, run_back = True, i - RAISE_MIN + 1, 0
        else:
            run_back = run_back + 1 if back(r, nominal) else 0
            if run_back >= CLEAR_MIN:
                yield start, i - CLEAR_MIN + 1
                active, run_beyond = False, 0
    if active:
        yield start, None


def iso(t):
    return datetime.fromtimestamp(int(t), tz=timezone.utc).strftime('%Y-%m-%d %H:%M:%S')


def main():
    out_path = sys.argv[1]
    months = [load(p) for p in sys.argv[2:]]
    # Same links in every month?
    cmls = months[0]['cml']
    for m in months[1:]:
        if m['cml'] != cmls:
            sys.exit('cml_id order differs between months')
    time = np.concatenate([m['time'] for m in months])
    rsl = np.concatenate([m['rsl'] for m in months], axis=2)
    subs = months[0]['sub']
    freq = months[0]['freq']
    length = months[0]['length']

    rows = []
    stats = {}
    for c, cml in enumerate(cmls):
        for s, sub in enumerate(subs):
            series = rsl[c, s]
            valid = series[~np.isnan(series)]
            if valid.size < 1000:
                continue
            nominal = float(np.round(np.median(valid)))
            for code, sev, desc, beyond, back in LEVELS:
                for start, end in episodes(series, nominal, beyond, back):
                    stats.setdefault(sev, 0)
                    stats[sev] += 1
                    rows.append({
                        'Date apparition': iso(time[start]),
                        'Date levée': iso(time[end]) if end is not None else '',
                        'Équipement': f'FH-LEPIDA-{cml}',
                        'Sévérité': {'minor': 'Mineure', 'major': 'Majeure', 'critical': 'Critique'}[sev],
                        'Code alarme': code,
                        'Description': f'{desc} ({sub}, {freq[c, s] / 1000:.2f} GHz, nominal {nominal:.0f} dBm)',
                        'Type équipement': 'Faisceau hertzien',
                        'Fréquence (GHz)': f'{freq[c, s] / 1000:.3f}',
                        'Longueur (km)': f'{length[c] / 1000:.2f}',
                    })
    rows.sort(key=lambda r: r['Date apparition'])
    links_with = {}
    for r in rows:
        links_with.setdefault(r['Sévérité'], set()).add(r['Équipement'])
    print('period', iso(time[0]), '->', iso(time[-1]), 'links', len(cmls))
    print('alarms', len(rows), stats, {k: len(v) for k, v in links_with.items()})
    days = {}
    for r in rows:
        if r['Sévérité'] != 'Mineure':
            d = r['Date apparition'][:10]
            days[d] = days.get(d, 0) + 1
    print('major/critical per day', dict(sorted(days.items())))
    if out_path != '-':
        with open(out_path, 'w', newline='', encoding='utf-8-sig') as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0].keys()), delimiter=';')
            w.writeheader()
            w.writerows(rows)
        print('written', out_path)


if __name__ == '__main__':
    main()
