# §8. Testing

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

`selftest.html` (served, not `file://`) now finishes through a top-level rejection
handler and runs deterministic checks: pure functions, time zones, `WX.geo`,
NEXRAD integrity, poller visibility/backoff/retune, cap/midnight/product/default/
single-flight/new-alert/unit regressions, async-guard and accessibility semantics,
the ground rules, and **the `$('…')` scrape**. Ids assembled at run time remain in
`DYNAMIC_IDS`.

GitHub Actions (`.github/workflows/tests.yml`) runs `npm test` on Ubuntu for
every pull request and every push to `main`; a red check blocks nothing by
itself, but don't merge on red.

`npm test` (i.e. `node tests/run-all.js`) syntax-checks every app script and
`sw.js`, then runs real UI boot ordering, fake-clock cap/midnight lifecycle,
full service-worker install/activate/fetch/message behavior, cross-tab and
per-occurrence accounting, fetch/body lifetime, location races, conditions
ownership, map schema/cap safety, radar tile/lifecycle behavior, CSP, ETags,
launcher ordering and malformed-request regressions. None contacts upstream.
`tests/run-all.js` is the single source of truth for the Node test order and
the Python auto-detection (`--python <exe>` / `--python-arg <arg>` /
`WX_PYTHON`, otherwise `python3`, then `python`, then on Windows `py -3`).
`tests/verify.ps1 [-NodePath <node>] [-PythonPath <python>] [-PythonArgs ...]`
is a thin Windows wrapper: it resolves Python via `python-runtime.ps1`, runs
the PowerShell-only `verify-python-runtime.test.ps1` (which `run-all.js`
prints a SKIP line for, since there's no PowerShell to run it against off
Windows), and then calls `run-all.js` with that resolved Python.

The focused harnesses are the ones to extend rather than duplicate:

| File | Covers |
| --- | --- |
| `tests/accounting-occurrence.test.js` | Same-origin API attribution, tile occurrence accounting, per-source-zoom OpenFreeMap fallbacks, and the cost of each measurement probe (cache hit, opaque, error, abort). |
| `tests/cross-tab-accounting.test.js` | Concurrent additive ledgers, storage synchronization, cap tightening, reset/compaction ownership including overlapping clears, and midnight rollover. |
| `tests/no-lock-ledger.test.js` | The no-Web-Locks path across *boots*: one key per tab over many reloads, additivity between tabs and duplicated tabs, and collection of out-of-window records. Each boot is a fresh VM context over one shared localStorage. |
| `tests/fetch-body-lifetime.test.js` | Timeout and caller-abort ownership through body consumption; non-OK, malformed-body and connection-state classification. |
| `tests/emergency-tags.test.js` | Emergency tag derivation: each damage-threat parameter, the description/headline fallback, precedence, no-tag and malformed parameters. |
| `tests/alerts-regression.test.js` | D01–D04/D22 clock, expiry, schema, exact-point cache and unchecked-provenance behavior, plus malformed cache/fallback state. |
| `tests/location-races.test.js` | Search/reverse aborts, stale completion ownership, proxy validation, persisted/saved-place schemas and geocoder response validation. |
| `tests/conditions-metadata.test.js` | Cached grid-point validation, observation source clock, and bounded metadata remaps for observation/forecast/hourly. |
| `tests/conditions-regressions.test.js` | Failed/empty/malformed observation and period model clearing, summary provenance, periodic age repaint and metadata identity. |
| `tests/conditions-state-ownership.test.js` | A→B→A lifetime generations, manual/automatic refresh ownership, station-remap races in both directions, and the announcements that follow a completed, failed or abandoned press. |
| `tests/mapgl.test.js` | The `js/mapgl.js` adapter itself: the Leaflet-shaped `window.L` surface, the zoom offset, the `wxtile://` protocol handler's per-tile events and hold queue, and that MapLibre `resize()` events are not relayed as moves. |
| `tests/spc-layers.test.js` | `js/spc.js` against offline fixtures in `tests/fixtures/` (an SPC categorical geojson and a `today.csv`): colour validation and fallback, malformed vertices/rows dropped, unquoted-comma comments, nearest-300-in-view selection, buttons disabled until the map exists, one `trackedFetch` per press (day change and pan never fetch), HTTP/network failures draw nothing, a map closed mid-download aborts it and commits nothing, and the shell/CSP/source-table wiring. |
| `tests/mapview-safety.test.js` | Alert-polygon structural validation, offline places-index town labels (#19: no per-view fetch, zoom gate, download prompt/press/cap-refusal, bounds+population filtering, already-loaded index skips the prompt), plus the exact MapLibre offset/512px quote, settled-view event, persistent wide/cap/off/failure states, priced authorization and low-data switch (§5.10). |
| `tests/radar-freshness.test.js` | Metadata classification (404 vs 500 vs timeout vs bad JSON), probe count during an outage, source-clock freshness, transactional switching. |
| `tests/radar-lifecycle.test.js` | Opening/location/site/view ownership and visible tile success/error admission for composite and site products. |
| `tests/radar-site-history.test.js` | Kept single-site scans: off by default, kept layers held at zero opacity, stepping with no request or new layer, kept-scan labelling on caption/readout/strip, an automatic poll never replacing a viewed kept scan, the 30-scan cap, and teardown on view change, product/site switch, close and toggle-off. |
| `tests/goes-overlay.test.js` | Independent GOES opt-in/pane ownership, recurring/source-clock age and tile-cycle health, retained-date failure status, automatic satellite-policy rollback, settled-view pricing, and immediate pending-layer cancellation. |
| `tests/ui-accessibility-layout.test.js` | Named help/Layers dialogs, connected lower-corner control, explicit accessible basemap fallback/state, satellite-neutral names, and the 320×256 reflow contract. |
| `tests/view-spend.test.js` | The pan/zoom spend gate: strict threshold parsing, the pre-move hold (including the suppressed prune), the combined quote with the loop refill, the cap refusal, and the cap-share tightening. |
| `tests/css-contrast.test.js` | Measures the `css/wx.css` colour tokens against the backgrounds they are actually used on and fails under 4.5:1, and refuses `opacity` on any `.expired` rule — whole-element dimming is what pushed expired alerts to 2.23:1 (K02). |
| `tests/ui-service-worker.test.js` | Offline-control cap reconciliation, durable reservation/rejoin behavior and controllerchange ownership. |
| `tests/sw-install.test.js` | Atomic scoped/build publication, generation-safe cleanup, ready-before-reserve, fallback and protocol behavior. |
| `tests/server-hardening.test.py` | CSP split, malformed requests (a clean 400 on every supported Python — a versionless request line is answered HTTP/0.9-style, body only — and the server still serves afterwards), import safety, occupied-port launch and content ETags including `/` → `index.html`. |
| `tests/shell-budget.test.js` | The shell on disk against `OFFLINE_SHELL_BYTES` with its declared margin; reports the measured total and headroom. |
| `tests/shell-accounting.test.js` | The real `core.js` in several tabs over one localStorage: provisional holds, partial/retry billing, reload, reset, cap release, and receipt/record compaction (H01, J05). |
| `tests/ui-boot.test.js` | The real `ui.js` boot order, cap-intent snapshots, F5 ownership with a dialog open, and keyboard auto-repeat policy. |
| `tests/audit-2026-09-05.probe.js` | Entry point that runs `conditions-state-ownership` and `goes-overlay` for the I01–I06 desired behaviour, and checks the GOES live-region markup. |

Two further suites need a real browser, so they are not in `npm test`/
`verify.ps1`. Run `python serve.py 8781`, then `npm run test:browser` (or
`node tests/ux-browser.test.js` and `node tests/accounting-browser.test.js`
directly). They `require('playwright')` — run `npm install` first — and look
for a browser in this order: `WX_BROWSER_BIN`, a local Chrome/Edge at the
usual Windows install paths, then Playwright's own bundled Chromium (install
it once with `npx playwright install chromium`; on the metered laptop never run
that automatically, it downloads a browser). They run on the laptop against the
local Chrome, and in cloud sessions using the **WX-Scope** environment. That
environment's setup script preinstalls Playwright's Chromium and its allowlist
includes the browser download host. The default Trusted environment has
neither. GitHub Actions does not run these suites.

| File | Covers |
| --- | --- |
| `tests/ux-browser.test.js` | Every provider request fulfilled by a fixture — the tile fixture must be a **valid, decodable PNG**: weather tiles are fetched by `js/mapgl.js`'s `wxtile://` handler and decoded with `createImageBitmap`, which rejects a malformed image outright where an `<img>` tag used to tolerate it. Onboarding, the summary dialog, saved places, alert context and failure recovery, forecast/hourly visibility, layer status/parity/history, the J01–J04 status and Escape fixes, and restored layouts from 1280×720 down to 320×256. Writes screenshots and `report.json` to `.work-backlog/ux-browser/`. |
| `tests/accounting-browser.test.js` | Two real tabs and a real service worker against the local server only: shared usage/cap/clear events, rollover, and one offline install billed once and reloaded offline. |

The in-app preview pane cannot register the service worker ("an unknown
error occurred when fetching the script"), so `selftest.html` stops there with
its stale-controller diagnostic. Run the self-test in a real browser or
headless Chromium instead; it reports 107 passed at build 38.

Two things to know when writing a harness here. Objects created inside
`vm.runInNewContext` carry the sandbox's prototypes, so `assert.deepStrictEqual`
fails against a host-side literal — compare fields. And any `WX.store` mock now
needs `typed`/`bool`/`pick`/`int` as well as `get`/`set`/`del`, because module
setup reads preferences through them.

That is the floor, not the ceiling. The interesting failures here are all
third-party feed behaviour, which is verified in a browser against the live app.
Useful patterns:

**Count what a layer is actually showing**

```js
const m = WX.mapview.map; let refl = 0, site = 0;
for (const l of m._layers) { if (!l._url) continue;
  if (l._url.includes('rainviewer') && l.options.opacity > 0) refl++;
  if (l._url.includes('mesonet')  && l.options.opacity > 0) site++; }
```

(`m._layers` is a `Set` on the `js/mapgl.js` adapter, not the object Leaflet
used to keep — iterate it directly, not with `for...in`.)

**Force a race** — start one action, wait ~80 ms, start the conflicting one:

```js
$('prodVelBtn').click(); await sleep(80); $('prodReflBtn').click();
```

**Doctor a feed** to simulate a rolling frame list, a newer scan, or a stale one:

```js
const of = window.fetch;
window.fetch = async (...a) => {
  if (String(a[0]).includes('weather-maps.json')) {
    const j = await (await of(...a)).json();
    const past = j.radar.past.slice(1);              // drop the oldest
    past.push({ time: past[past.length-1].time + 600, path: past[past.length-1].path });
    j.radar.past = past;
    const b = JSON.stringify(j);
    return new Response(b, { status: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(b.length) } });
  }
  return of(...a);
};
```

Always restore `window.fetch` afterwards, and remember the `document.hidden`
override if the path involves a poller.

**Test the expiry sweep** without waiting for real weather — seed the cache with
an alert that runs out in a few seconds, then reload and watch the badge, the
banner and the card:

```js
const now = Date.now();
localStorage.setItem('wxscope.alertCache', JSON.stringify({
  v: 2, ts: now,
  point: Number(WX.state.lat).toFixed(4) + ',' + Number(WX.state.lon).toFixed(4),
  clock: { v: 1, source: 'client', skewMs: 0 },
  features: [{ id: 'x', geometry: null, properties: {
    event: 'Severe Thunderstorm Warning', severity: 'Severe',
    expires: new Date(now + 6000).toISOString(), areaDesc: 'Test', description: '' } }]
}));
```

**Test the cap** through `WX.data.setCap(mb, scope)` rather than the select —
the select only offers the values in its option list, and assigning any other
value to it silently yields `""`.

