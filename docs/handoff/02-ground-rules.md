# §2. Ground rules

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

These are not preferences. Changing any of them changes what the app *is*.

- **No build step, no framework, no bundler.** Plain `<script defer>` files in
  dependency order, each an IIFE hanging off `window.WX`.
- **Not ES modules — still, by convention, not by necessity.** Until #22 the
  reason was that browsers refuse `type="module"` over `file://` and the app
  had to open by double-clicking `index.html` with no server. The owner
  decided double-click `file://` support is no longer required (#22 dropped
  it, along with Leaflet, the only renderer that survived a blocked MapLibre
  worker under `file://`); the app now must be launched with `run.cmd` or
  `python serve.py <port>`, so `import` would technically work. Don't
  introduce it anyway — the plain-script IIFE convention is what the rest of
  this section, and `selftest.html`'s "no CDN" check, assume.
- **`file://` is unsupported.** Launch with `run.cmd` or `serve.py`. The map
  is one MapLibre instance behind `js/mapgl.js` with no Leaflet fallback, and
  `serve.py`'s response CSP is what the `wxtile://` weather-tile protocol
  handler (§5.10) relies on.
- **No CDN.** Everything needed to run is in the folder.
- **`package.json` is dev/test tooling only.** It pins `playwright` for the
  browser test suites and provides `npm test`/`npm run test:browser`. The
  shipped app still needs no install and no package manager — nothing under
  `js/`, `index.html`, `css/` or `sw.js` may come to depend on `node_modules`.
- **Desktop only.** No phone layout, no touch targets, no bottom sheets. It
  assumes a window, a keyboard and a pointer.
- **Nothing spends data without the user asking.** If you add a fetch, it needs
  a visible trigger, a cost estimate, and a line in the DATA panel. This applies
  to clever ideas too — the tile-size measurement in `core.js` would have been a
  silent background re-download, so it is a checkbox that is off by default.
  **This rule now applies in Metered mode only.** The header's
  **Metered / Unmetered** switch (`WX.metered`) defaults to Unmetered (the
  owner's choice): no ask-first gates, no prices on buttons, and alerts,
  conditions and radar load when a location is set. Clicking **Metered**
  brings back everything this section describes. In both modes the DATA
  panel counts every byte and a set cap stops everything. New spending code
  must honour both modes.
- **These docs are part of the code.** A change that leaves them stale is not
  finished. The automated suites (§8) now catch regressions in everything that
  can be checked without a network, but the upstream feeds are actively
  misleading and no test can see them change, so the accumulated knowledge in
  §5, §6 and §7 is still the safety net — every entry in them was paid for
  once, in someone's afternoon. See §11.

