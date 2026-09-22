#!/usr/bin/env python3
"""build-gazetteer.py — build data/gazetteer-*.txt from US Census Bureau
Gazetteer place/ZCTA source files.

WX-SCOPE ships a local city/ZIP search index so search works without a
Nominatim proxy (issue #21). This script turns the Census Bureau's yearly
Gazetteer files into two small, deterministic, commit-ready text files. It
has no dependencies beyond the Python 3 standard library.

Source files (not committed; download once per refresh):
  https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_place_national.zip
  https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_zcta_national.zip

Usage:
  python3 scripts/build-gazetteer.py /path/to/2024_Gaz_place_national.zip \\
                                      /path/to/2024_Gaz_zcta_national.zip

Writes:
  data/gazetteer-places-2024.txt
  data/gazetteer-zips-2024.txt

Both files are public domain (US Census Bureau) and are meant to be committed.
Refresh yearly by re-running this script against the current year's release
and updating the "2024" filenames/labels throughout the codebase (gazetteer.js
byte-size constants, sw.js is NOT touched since data files are never in the
shell list).
"""

import csv
import io
import re
import sys
import zipfile

PLACE_COLUMNS = ['USPS', 'GEOID', 'ANSICODE', 'NAME', 'LSAD', 'FUNCSTAT',
                  'ALAND', 'AWATER', 'ALAND_SQMI', 'AWATER_SQMI',
                  'INTPTLAT', 'INTPTLONG']
ZCTA_COLUMNS = ['GEOID', 'ALAND', 'AWATER', 'ALAND_SQMI', 'AWATER_SQMI',
                 'INTPTLAT', 'INTPTLONG']

# Legal/statistical area description suffixes to strip from place names, as
# the Census Gazetteer includes them in NAME (e.g. "Norman city" -> "Norman").
SUFFIX_RE = re.compile(
    r' (city and borough|consolidated government \(balance\)|'
    r'metropolitan government \(balance\)|unified government \(balance\)|'
    r'metro government \(balance\)|urban county|city|town|village|borough|'
    r'CDP|municipality|comunidad|zona urbana|corporation|plantation|'
    r'township)$'
)


def read_zip_text(zip_path):
    """Return the decoded text of the single data file inside a Gazetteer
    zip, trying utf-8 first and falling back to latin-1 (the Census Bureau
    has shipped both encodings across vintages)."""
    with zipfile.ZipFile(zip_path) as zf:
        names = [n for n in zf.namelist() if not n.endswith('/')]
        if len(names) != 1:
            raise ValueError('expected exactly one file in %s, found %r' % (zip_path, names))
        raw = zf.read(names[0])
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError:
        return raw.decode('latin-1')


def read_rows(zip_path, columns):
    text = read_zip_text(zip_path)
    reader = csv.reader(io.StringIO(text), delimiter='\t')
    header = next(reader)
    header = [h.strip() for h in header]
    rows = []
    for raw_row in reader:
        if not raw_row:
            continue
        row = {}
        for i, col in enumerate(header):
            if col in columns:
                row[col] = raw_row[i].strip() if i < len(raw_row) else ''
        if row:
            rows.append(row)
    return rows


def to_e3(value):
    return int(round(float(value) * 1000))


def build_places(zip_path):
    rows = read_rows(zip_path, PLACE_COLUMNS)
    out = []
    for row in rows:
        name = SUFFIX_RE.sub('', row['NAME'])
        usps = row['USPS']
        lat_e3 = to_e3(row['INTPTLAT'])
        lon_e3 = to_e3(row['INTPTLONG'])
        out.append((usps, name, lat_e3, lon_e3))
    out.sort(key=lambda r: (r[0], r[1]))
    return out


def build_zips(zip_path):
    rows = read_rows(zip_path, ZCTA_COLUMNS)
    out = []
    for row in rows:
        zipcode = row['GEOID']
        lat_e3 = to_e3(row['INTPTLAT'])
        lon_e3 = to_e3(row['INTPTLONG'])
        out.append((zipcode, lat_e3, lon_e3))
    out.sort(key=lambda r: r[0])
    return out


def write_places(path, rows):
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write('# US Census Bureau 2024 Gazetteer (public domain): places\n')
        for usps, name, lat_e3, lon_e3 in rows:
            f.write('%s\t%s\t%d\t%d\n' % (name, usps, lat_e3, lon_e3))


def write_zips(path, rows):
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write('# US Census Bureau 2024 Gazetteer (public domain): ZIP code tabulation areas\n')
        for zipcode, lat_e3, lon_e3 in rows:
            f.write('%s\t%d\t%d\n' % (zipcode, lat_e3, lon_e3))


def main(argv):
    if len(argv) != 3:
        sys.stderr.write('usage: build-gazetteer.py <places.zip> <zcta.zip>\n')
        return 2
    places_zip, zcta_zip = argv[1], argv[2]

    places = build_places(places_zip)
    write_places('data/gazetteer-places-2024.txt', places)
    print('wrote data/gazetteer-places-2024.txt (%d places)' % len(places))

    zips = build_zips(zcta_zip)
    write_zips('data/gazetteer-zips-2024.txt', zips)
    print('wrote data/gazetteer-zips-2024.txt (%d ZCTAs)' % len(zips))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
