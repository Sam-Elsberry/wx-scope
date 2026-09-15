# §2. Ground rules

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

These are not preferences. Changing any of them changes what the app *is*.

- **No build step, no framework, no bundler.** Plain `<script defer>` files in
  dependency order, each an IIFE hanging off `window.WX`.
- **Not ES modules.** Browsers refuse `type="module"` over `file://`, and the
  app must open by double-clicking `index.html` with no server. If you find
  yourself wanting `import`, you are about to break that. (`selftest.html`
  checks this mechanically, along with "no CDN".)
- **`file://` must keep weather features even without the vector basemap.**
  Some browsers block MapLibre's blob-backed worker when the document itself is
  `file://`; `mapview.js` catches that failure and explains that the OpenFreeMap
  basemap is unavailable, and radar, alerts and conditions continue to work.
  (Chromium 153 rendered the basemap from `file://` in the 2026-09-10 check, so
  do not assume either outcome.) Test both the served full-map path and the
  double-click path.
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
- **These docs are part of the code.** A change that leaves them stale is not
  finished. The automated suites (§8) now catch regressions in everything that
  can be checked without a network, but the upstream feeds are actively
  misleading and no test can see them change, so the accumulated knowledge in
  §5, §6 and §7 is still the safety net — every entry in them was paid for
  once, in someone's afternoon. See §11.

