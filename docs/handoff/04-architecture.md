# §4. Architecture

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

Load order matters and is enforced by the `<script>` order in `index.html`:

| File | Role |
| --- | --- |
| `js/mapgl.js` | Loads right after `vendor/maplibre-gl.js`. Panes, bottom to top: `basemapPane`, `satellitePane`, `outlookPane` (SPC), `tilePane` (radar), `overlayPane` (warnings, motion). Defines `window.L` — the small slice of the Leaflet API `mapview.js`, `radar.js` and `goes.js` call (map, tileLayer, circleMarker, polygon, polyline, layerGroup, geoJSON bounds) — on top of one MapLibre GL instance (#22). Fetches weather raster tiles itself via a `wxtile://` protocol handler for per-tile `tileload`/`tileerror` events, per-tile charging and the §5.10 hold queue; keeps zoom on Leaflet's 256px integer levels; does not relay MapLibre's `resize()` as a move. |
| `js/core.js` | `$`, event bus, `WX.state`, localStorage, units (`WX.units()`, `units` event, speed/distance/height formatters), time-zone formatting (and the situation summary's 24-hour `WX.withHoursClock`), fetch wrappers, data meter + totals + cap, `WX.Poller`, `WX.geo`. |
| `js/nexrad.js` | WSR-88D site table, nearest-site lookup, `iemId()`. Pure data + maths. |
| `js/gazetteer.js` | Offline city/ZIP search index and town-label population lookup, built from the US Census Bureau 2024 Gazetteer (`WX.gazetteer`). Two independent, priced, user-confirmed one-time downloads (places, ZIPs), shared by `location.js` search and `mapview.js` town labels; parses and searches/queries only — callers own the UI and the Download confirmation. |
| `js/location.js` | Address search, map pin, GPS, manual entry, reverse lookup, saved places. |
| `js/conditions.js` | Nearest-station observation, forecast, hourly strip, **and the time zone everything else formats with**. |
| `js/alerts.js` | api.weather.gov: fetch, list, expiry sweep, offline cache, NEW badges, urgent banner, notifications, watchlist, emergency tags (`emergencyTag`, derived from `properties.parameters` with a description/headline fallback; malformed parameters are ignored, not fatal). |
| `js/mapview.js` | Map lifecycle (against the `js/mapgl.js` adapter), NWS warning polygons, storm-motion drawing, the measure-distance/area tool (no network), town labels from the offline places index (`WX.gazetteer`, #19 — no per-view network). Adds the OpenFreeMap source and style layers to the one MapLibre map and removes them to stop spending; a synchronous failure reports to `reconcileBasemap` instead of being overwritten as "on". |
| `js/spc.js` | Opt-in SPC layers (ALERTS panel): the Day 1–3 categorical outlook, drawn as polygons in `mapgl.js`'s `outlookPane` (above GOES, beneath radar and the warning polygons), and today's storm reports as DOM dots, filtered to the view and the nearest 300 on `map:viewsettled` from memory. One `WX.trackedFetch` per press, never a poller. Listens to `map` to enable its buttons and to redraw (or abandon an in-flight download) when the map opens or closes. Loads after `mapview.js`; `ui.js` calls its `initUI()` right after `mapview.initUI()`. |
| `js/viewspend.js` | The pan/zoom spend gate for the raster weather layers (§5.10). Owns the threshold preference, the combined quote across every paid layer, the on-map refusal, and holds/releases weather tile layers through `mapgl.js`'s `holdTiles()`/`releaseTiles()`. |
| `js/radar.js` | Products, frame layers, playback, staleness, storm motion, auto-poll, cost estimates. **Largest and trickiest file.** |
| `js/goes.js` | Independent opt-in GOES overlay: transactional tile admission, recurring view health, age/status, opacity, satellite policy and cost. |
| `serve.py` | Not a browser script, but part of the app since #22: the local static server (`Cache-Control`, content `ETag`s, the response CSP) and one same-origin route, `/iem/ridge/<SITE>/<N0B\|N0S>_0.json`, that fetches IEM's single-site metadata and forwards IEM's `Date` as `X-Upstream-Date` so `radar.js` has a readable source clock (#38, §6). It proxies nothing else. |
| `js/ui.js` | Side panel, keyboard table, situation summary, data-cap response, service worker, boot order. |

`ui.js` `boot()` registers cap listeners, calls module `initUI()` methods, then
calls `WX.initCore()` so the first persisted-cap evaluation cannot be lost.
**`location.initUI()` must run before `alerts.initUI()`** — the alert cache is
only valid for a known location.
**`viewspend.initUI()` must run after `radar.initUI()` and `goes.initUI()`** —
they register their paid layers during their own setup, and its
`map:viewchange` listener has to run after radar's own frame teardown so it
holds the layers that actually survive the gesture.
A share link (`#lat=..&lon=..&product=..`, built by `WX.location.shareLink`) is
applied at the end of `location.initUI()`'s restore step, through `apply()` like
typed coordinates, and overrides the restored place. It writes only the
`radarProduct` preference (read later by `radar.initUI()`) and then clears the
hash with `history.replaceState`. It never opens radar or fetches. A hash-only
URL is the same navigation for `sw.js` (the fragment is not sent), so the cached
shell serves it.
Note the consequence: the `location` event fired by restoring a saved location
at boot happens *before* later modules have subscribed, which is why
`conditions.initUI()` also reads the cached grid point directly at the end of
its own setup. If you add a module that cares about the restored location, do
the same rather than reordering boot.

### Events

Modules never reach into each other; they use `WX.on` / `WX.emit`.

| Event | Fires when |
| --- | --- |
| `location` | The location changed, from any source. |
| `alerts` | The alert list changed **for any reason** — including a cache render at boot, a location change clearing it, and an alert expiring. Carries the **unexpired** subset. |
| `alerts:checked` | A network check actually succeeded. **This is the one to listen to before spending anything.** |
| `alerts:new` | Alerts appeared that weren't there last check. |
| `radar` | `{open: bool}` — radar loaded or unloaded. |
| `goes` | `{open, band?, satellite?, epoch?}` — the independent GOES overlay committed or closed. |
| `conditions` | `{checked: bool}` — a current-conditions observation committed or was cleared (a failed refresh, or a station remap). `ui.js` renders the "Weather (not) checked for X" start card from it. Not emitted from the `location` handler: `location` already repaints that card, and emitting inside it would repaint twice. |
| `map` | `{open: bool}` — the persistent location map was created or destroyed. |
| `map:click` | A click on the map, payload shaped like Leaflet's click event (has `.latlng`) via the `js/mapgl.js` adapter. Location picking, storm motion and the measure tool (`WX.mapview.measuring`, `D`) listen; each checks the other modes first, and starting one cancels the others. The measure tool also re-renders on the `units` event. |
| `map:viewchange` | `movestart`/`zoomstart` — fires *before* the view moves, so listeners can drop cached layers before the map asks for tiles. `js/mapgl.js` tags MapLibre's own `resize()` events and does not relay them, so a layout reflow doesn't fire this. |
| `map:viewsettled` | `moveend`/`zoomend`, after the destination zoom is authoritative. Cost/status consumers reprice here, never on the pre-move event, and `viewspend.js` decides here whether the destination is affordable. |
| `timezone` | The location's IANA zone was resolved or cleared. Anything that has already printed a clock must reprint it. |
| `units` | `{units: 'imperial'\|'metric'}` — the app-wide units choice changed (`WX.setUnits`, driven by the °F/°C button in the Conditions panel). Read the current choice with `WX.units()` at render time; anything that has printed a temperature, speed, distance or height must reprint it (conditions, forecast/hourly, radar site picker and caption, storm motion). Shared formatters: `WX.fmtSpeed`, `WX.fmtDistKm`, `WX.fmtHeightM`. |
| `saved:changed` | The saved-places list changed; the watchlist reprices itself. |
| `tiles:measured` | A real per-tile byte count arrived; meter and cost ceiling update. |
| `data:cap` / `data:uncap` | The cap was crossed / cleared. Payload names the scope. |
| `data:ready` | Core has evaluated persisted usage/cap state; saved pollers wait for this before starting. |
| `data:updated` | Every meter render: `{capBytes, usedBytes, scope, capHit, reservedBytes}`. The budget panel's remaining/paused lines render from it; emitted after any `data:cap`/`data:uncap` from the same render. |
| `data:history-clear` / `data:cap-save` | The outcome of a history clear or cap change, including whether it was durably saved. |

