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
RainViewer use are accepted. CARTO was replaced by keyless OpenFreeMap. Any
future commercial/high-volume distribution must re-check the affected
weather-provider terms.

## Deliberately not done

Record anything ruled out here, with the reason — otherwise it comes back as a
good idea every six months.

- **A velocity or single-site loop.** The source publishes no history (§6), and
  this has now been checked properly so nobody need check again.
- **A bundler.** See §2.
- **Any phone layout.** See §2.
