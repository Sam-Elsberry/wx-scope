#!/usr/bin/env python3
"""radar-palettes.py — build the two colour tables js/radar.js uses to paint
the composite in one colour scheme (#20).

The composite is IEM's NWS NEXRAD mosaic over the US and RainViewer's
elsewhere, and the two providers draw different colour ramps that neither lets
you change (RainViewer's free API ignores its colour parameter; IEM has one
palette). Both ramps are published exactly, so radar.js decodes every
RainViewer pixel back to dBZ and repaints it in IEM's ramp (the NWS-style
green-yellow-red one), and trims IEM's own pixels to the same lower cutoff.

Sources (download once; neither is committed):
  https://www.rainviewer.com/files/rainviewer_api_colors_table.csv
      "Universal Blue" column: rows -32..95 dBZ for rain, then again for snow.
  https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.png
      Its embedded palette: index i is (i / 2 - 32) dBZ; 0 is no data.

Usage:
  python3 scripts/radar-palettes.py rainviewer_api_colors_table.csv n0q_0.png

Prints RV_COLORS and IEM_N0Q_PALETTE to paste into js/radar.js.
Standard library only.
"""
import csv
import struct
import sys


def png_palette(path):
    with open(path, 'rb') as f:
        data = f.read()
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        raise SystemExit(path + ' is not a PNG')
    pos = 8
    while pos < len(data):
        length, kind = struct.unpack('>I4s', data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + length]
        if kind == b'PLTE':
            return [body[i:i + 3] for i in range(0, len(body), 3)]
        pos += 12 + length
    raise SystemExit(path + ' has no palette')


def main():
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    rows = list(csv.reader(open(sys.argv[1], newline='')))
    col = rows[0].index('Universal Blue')
    numeric = [r for r in rows[1:] if r and r[0].lstrip('-').isdigit()]
    if len(numeric) != 256:
        raise SystemExit('expected 128 rain + 128 snow rows, got %d' % len(numeric))
    seen = {}
    for r in numeric:
        rgba = r[col].strip().lstrip('#').lower()
        if len(rgba) != 8 or rgba.endswith('00'):
            continue                       # transparent: nothing drawn
        # A colour repeated over a run (white 65-74, 75+) reads as its lowest dBZ.
        seen.setdefault(rgba, int(r[0]))
    rv = ','.join('%s:%d' % (k, v) for k, v in seen.items())
    pal = png_palette(sys.argv[2])
    if len(pal) < 256:
        raise SystemExit('expected a 256-entry palette, got %d' % len(pal))
    iem = ''.join(p.hex() for p in pal[:256])
    print('// %d RainViewer colours (rain and snow)' % len(seen))
    print("const RV_COLORS = '%s';" % rv)
    print("const IEM_N0Q_PALETTE = '%s';" % iem)


if __name__ == '__main__':
    main()
