# §10. Where to go next

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

**Open work lives in GitHub issues**, not in this folder. Find it with
`gh issue list` (filter with `--label P2`, `--label data-cost`,
`--label roadmap`, …). The former roadmap items here (lightning, a composite
fallback, watchlist severity filtering, a dBZ key for `N0B`) are now issues.

Historical findings and verification evidence are archived in
[`docs/archive/`](../archive/): `AUDIT.md` (C01–C14, D01–D24 remediations and
owner decisions) and `FIXLIST.md` (E–K series, Q usability work, per-item
dispositions). Read them only when an issue points there.

Standing owner decisions: direct NWS access and personal educational
RainViewer use are accepted. The composite is a **hybrid** (#20): IEM's NWS
NEXRAD mosaic inside its US coverage, RainViewer everywhere else. Another
region (Canada, Europe) is meant to be a small change: add an entry to
`REGIONAL_SOURCES` in `radar.js` with coverage boxes built on the same rule
(`scripts/iem-coverage.py` shows how: never cover land where RainViewer has
radars the new source lacks), a scan listing with a readable clock, a tile
URL, measured byte figures and a published palette the composite repaint can
decode to dBZ; the tile plan, pricing, captions
and clock follow from the list. CARTO was replaced by keyless OpenFreeMap. Any
future commercial/high-volume distribution must re-check the affected
weather-provider terms.

## Deliberately not done

Record anything ruled out here, with the reason — otherwise it comes back as a
good idea every six months.

- **A velocity or single-site loop.** The source publishes no history (§6), and
  this has now been checked properly so nobody need check again.
- **A bundler.** See §2.
- **Any phone layout.** See §2.
- **IEM's time-offset composite layers** (`nexrad-n0q-900913-m05m` …). They
  lag the metadata and repeat frames (byte-identical `-m20m`/`-m25m` over
  active weather, #20). The timestamped `ridge::USCOMP-N0Q-<time>` layer is
  used instead (§6).
- **IEM for Alaska, Hawaii and Puerto Rico.** Their composites exist and
  render, but IEM's scan listing has no scans for them, so no past frame has a
  readable valid time; only the rolling `n0q_N.json` files do, twelve requests
  for one hour (checked 2026-09-23, #20). Revisit if the listing gains them.
- **Replacing RainViewer outright with IEM.** IEM covers the US only; the owner
  chose a hybrid so global coverage cannot regress (#20).
- **The IEM mosaic's own bounds as its coverage.** Inside 126W–65W, 23N–50N
  RainViewer also has Canadian and Mexican radars; drawing IEM there blanks
  real rain, because the mosaic cannot tell "no echo" from "no radar" (§6).
