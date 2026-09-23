#!/usr/bin/env python3
"""iem-coverage.py — build IEM_COVERAGE, the boxes where js/radar.js draws
IEM's US composite instead of RainViewer's (#20).

Why boxes, and why not the mosaic's own bounds: IEM's USCOMP mosaic spans
roughly 126W-65W, 23N-50N, but inside that rectangle RainViewer also merges
Canadian and Mexican radars that NEXRAD cannot see, and the mosaic writes 0
both for "no echo" and "no radar here". Drawing IEM over the whole rectangle
would blank real rain in southern Canada and northern Mexico. The only places
IEM can lose data RainViewer has are foreign land beyond NEXRAD reach, so a
0.1-degree cell qualifies when it is

  * within RANGE_KM (230 km, low-level reflectivity range) of a
    contiguous-US WSR-88D in js/nexrad.js (the K-prefixed sites), or
  * inside the contiguous US (scripts/conus-outline.json), where RainViewer's
    data is NEXRAD too, so a gap in one is a gap in both.

Boxes are then chosen greedily, each one wholly made of qualifying cells and
covering the most not-yet-covered US cells. The seam between the two sources
is the edge of the union, so fewer, larger boxes make a cleaner seam.

tests/radar-regional.test.js re-checks every box against the same rule, so
editing IEM_COVERAGE by hand is caught. Standard library only.

Usage:
  python3 scripts/iem-coverage.py [max_boxes]      (default 8)

Prints each box with the share of US cells covered so far, trims any edge
that fails the rule on a grid four times finer (the test's grid), then prints
the JSON list to paste into IEM_COVERAGE in js/radar.js. About half a minute
in all. js/radar.js uses 8 (98.2% of the contiguous US):
  python3 scripts/iem-coverage.py 8
"""
import json
import math
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RANGE_KM = 230.0
STEP = 0.1                          # grid, degrees
WEST, EAST, SOUTH, NORTH = -126.0, -65.0, 23.0, 50.0
STRIDE = 2                          # search stride, in cells


def sites():
    src = (ROOT / 'js' / 'nexrad.js').read_text(encoding='utf-8')
    return [(float(a), float(b)) for _, a, b in
            re.findall(r'\["(K\w{3})",([-\d.]+),([-\d.]+)\]', src)]


def outline():
    return [tuple(p) for p in json.loads((ROOT / 'scripts' / 'conus-outline.json').read_text())['outline']]


def inside(lon, lat, poly):
    c = False
    j = len(poly) - 1
    for i in range(len(poly)):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi) + xi:
            c = not c
        j = i
    return c


def dist_km(la1, lo1, la2, lo2):
    p = math.pi / 180
    a = (math.sin((la2 - la1) * p / 2) ** 2 +
         math.cos(la1 * p) * math.cos(la2 * p) * math.sin((lo2 - lo1) * p / 2) ** 2)
    return 12742 * math.asin(math.sqrt(a))


def prefix(grid, ny, nx):
    P = [[0] * (nx + 1) for _ in range(ny + 1)]
    for j in range(ny):
        row, prev, cur = grid[j], P[j], P[j + 1]
        run = 0
        for i in range(nx):
            run += row[i]
            cur[i + 1] = prev[i + 1] + run
    return P


def rect(P, j0, i0, j1, i1):
    return P[j1][i1] - P[j0][i1] - P[j1][i0] + P[j0][i0]


def main():
    max_boxes = int(sys.argv[1]) if len(sys.argv) > 1 else 8
    radars, poly = sites(), outline()
    nx = int(round((EAST - WEST) / STEP)) + 1
    ny = int(round((NORTH - SOUTH) / STEP)) + 1
    us = [[0] * nx for _ in range(ny)]
    ok = [[0] * nx for _ in range(ny)]
    for j in range(ny):
        lat = SOUTH + j * STEP
        near = [s for s in radars if abs(s[0] - lat) < RANGE_KM / 100]
        for i in range(nx):
            lon = WEST + i * STEP
            u = inside(lon, lat, poly)
            us[j][i] = 1 if u else 0
            ok[j][i] = 1 if u or any(dist_km(lat, lon, a, b) <= RANGE_KM for a, b in near) else 0
    P_ok = prefix(ok, ny, nx)
    total_us = sum(map(sum, us))
    open_us = [row[:] for row in us]          # US cells not yet in a box
    boxes = []
    for _ in range(max_boxes):
        P_new = prefix(open_us, ny, nx)
        best = None
        for j0 in range(0, ny, STRIDE):
            for i0 in range(0, nx, STRIDE):
                if not ok[j0][i0]:
                    continue
                j1 = j0 + 1
                while j1 <= ny and rect(P_ok, j0, i0, j1, i0 + 1) == j1 - j0:
                    lo, hi = i0 + 1, nx       # widest all-qualifying width
                    while lo < hi:
                        mid = (lo + hi + 1) // 2
                        if rect(P_ok, j0, i0, j1, mid) == (j1 - j0) * (mid - i0):
                            lo = mid
                        else:
                            hi = mid - 1
                    gain = rect(P_new, j0, i0, j1, lo)
                    if best is None or gain > best[0]:
                        best = (gain, j0, i0, j1, lo)
                    j1 += STRIDE
        if not best or best[0] == 0:
            break
        _, j0, i0, j1, i1 = best
        for jj in range(j0, j1):
            for ii in range(i0, i1):
                open_us[jj][ii] = 0
        # Cell centres j0..j1-1 / i0..i1-1: the box's edges are those centres.
        box = [round(WEST + i0 * STEP, 1), round(SOUTH + j0 * STEP, 1),
               round(WEST + (i1 - 1) * STEP, 1), round(SOUTH + (j1 - 1) * STEP, 1)]
        boxes.append(box)
        covered = total_us - sum(map(sum, open_us))
        print('box', box, 'US covered %.1f%%' % (100.0 * covered / total_us), flush=True)
    # The boxes were chosen on 0.1-degree cell centres. Check each one again
    # four times finer, as the test does, and pull in any edge a failing
    # point sits on, so the list printed is one the test accepts.
    for box in boxes:
        while True:
            bad = first_failure(box, radars, poly)
            if not bad:
                break
            lon, lat = bad
            edges = [abs(lon - box[0]), abs(lat - box[1]), abs(box[2] - lon), abs(box[3] - lat)]
            k = edges.index(min(edges))
            box[k] = round(box[k] + (0.1 if k < 2 else -0.1), 1)
            print('  trimmed', box, 'at', bad, flush=True)
    print(json.dumps(boxes))


def first_failure(box, radars, poly, step=0.025):
    for jj in range(int(round((box[3] - box[1]) / step)) + 1):
        lat = box[1] + jj * step
        near = [s for s in radars if abs(s[0] - lat) < 3]
        for ii in range(int(round((box[2] - box[0]) / step)) + 1):
            lon = box[0] + ii * step
            if not inside(lon, lat, poly) and all(dist_km(lat, lon, a, b) > RANGE_KM for a, b in near):
                return (lon, lat)
    return None


if __name__ == '__main__':
    main()
