# §6. External data sources and their traps

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

Every one of these cost real debugging time. None is obvious from the docs.

**Iowa Environmental Mesonet (single-site: `N0B`, `N0S`)**
- Keys sites by the **3-letter** id: `TLX`, not `KTLX` (`WX.nexrad.iemId`
  strips the prefix). An unknown site returns a **transparent tile, not a 404**
  — so getting this wrong looks exactly like clear skies.
- The legacy product codes are **frozen, not dead**. `N0U` (base velocity) and
  `N0Q` (base reflectivity) still serve images; `TBW/N0U_0.png` was last
  modified in September 2022 and renders a convincing picture of that day's
  weather. Live products are `N0B` and `N0S`. There is no current base-velocity
  feed, which is why velocity is storm-relative only.
- **There is no scan archive here, and the naming will tell you there is.**
  `_0` / `-0` looks like an index. It is not. Verified against the live feed:
  `N0S_1.json` and `N0B_1.json` are 404s, and the tile
  `ridge::TLX-N0S-1/9/119/205.png` comes back **byte-identical** to `-0` across
  every tile tested — the same current scan under a different name. (A genuinely
  unknown product code returns a *different* constant: the transparent tile.) A
  velocity or single-site loop cannot be built from this endpoint. The RIDGE
  *archive* under `/archive/data/YYYY/MM/DD/GIS/ridge/...` does hold history,
  but as ~34 KB standalone PNGs with world files, not a tile pyramid — a
  different rendering path and a per-frame cost this app can't justify.
  The "keep earlier single-site scans" option exists because of this: it keeps
  the layer already drawn rather than asking IEM for history, and holds it so
  it can never re-fetch: the tile name `-0` always means the current scan.
- **Its clock is not readable from a browser, so the metadata goes through
  `serve.py`** (#38). `ridge/<SITE>/<CODE>_0.json` sends `Date` and
  `Access-Control-Allow-Origin: *` but no `Access-Control-Expose-Headers`
  (checked 2026-09-22), so `res.headers.get('date')` is `null` in every real
  browser and single-site imagery was always refused (§5.2a). `radar.js` now
  asks `serve.py` for `iem/ridge/<SITE>/<CODE>_0.json`, same-origin; `serve.py`
  fetches the IEM file and copies IEM's `Date` into `X-Upstream-Date`. That
  route is the whole proxy: `SITE` `^[A-Z]{3}$`, `CODE` `N0B`/`N0S`, raw path
  only (no query, no percent-encoding), IEM host only, no redirects followed,
  10 s timeout, 16 KB body cap, the body must parse as JSON, IEM's status
  passes through (a 404 stays a 404, with IEM's clock). It never offers its own
  clock: with no usable upstream `Date` there is no `X-Upstream-Date`, and the
  proxied reply carries no `Date` of its own either (`send_response_only`).
  `radar.js` reads only `X-Upstream-Date` on this response, never `date`, and
  treats a 404 without it as a failure rather than "site not publishing" — a
  server without the route 404s every `/iem/` path. The path is registered with
  `WX.registerApiPath`, so the DATA panel charges it to IEM from its
  `Content-Length` (measured 87 B for `TLX/N0B`), exactly as before. Tiles stay
  direct from IEM. Measured live 2026-09-23: `X-Upstream-Date` matched the
  wall clock to the second.
- **Colours are IEM's own, not the NWS standard ramps.** The palettes are
  published at `GIS/legends/N0B.gif` and `N0S.gif`. The `N0B` ramp is linear in
  dBZ (grey below 0, grey-blue 0-10, greens 20-35, yellow 40, red 50-60, white
  to magenta 60-70, cyan above 75); the key in `radar.js` `LEGENDS` is sampled
  from those images and matches live tile pixels.
- `KCRI` is deliberately absent from the site table: it is the Radar Operations
  Center's research testbed, in no public feed, and sits 26 km from downtown
  Oklahoma City — close enough to win "nearest site" for the whole metro.

**US Census Bureau 2024 Gazetteer (offline city/ZIP search #21, offline town labels #19)**
- Source: `https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2024_Gazetteer/2024_Gaz_place_national.zip`
  and `.../2024_Gaz_zcta_national.zip`. Public domain. The places file also
  carries a `pop` column joined from the Census Population Estimates Program
  (PEP) city/town estimates, `https://www2.census.gov/programs-surveys/popest/datasets/2020-2024/cities/totals/sub-est2024.csv`
  (latin-1, SUMLEV 162 rows only — 170/172 consolidated-city rows are skipped
  rather than guessed at, see the comment on `read_pep_population()`), joined
  by GEOID = STATE(2)+PLACE(5). CDPs and other places the PEP program does not
  estimate get an empty `pop` column, not a fabricated one. Refresh yearly with
  `python3 scripts/build-gazetteer.py <places.zip> <zcta.zip> [sub-est20YY.csv]`,
  which rewrites `data/gazetteer-places-2024.txt` (955,200 bytes) and
  `data/gazetteer-zips-2024.txt` (648,729 bytes) — update the filenames/labels
  throughout and the `PLACES_BYTES`/`ZIPS_BYTES` constants in `js/gazetteer.js`
  (`tests/gazetteer-search.test.js` asserts they match the files on disk).
- **Neither file is in `sw.js` `SHELL`.** They are real weather-app data, not
  shell code, and at ~1.6 MB combined would blow `OFFLINE_SHELL_BYTES` for a
  feature most sessions never touch. Each is its own priced, user-confirmed,
  one-time download (`js/gazetteer.js` `download()`), gated the same way the
  offline-shell save button refuses at the cap (`WX.data.capHit`, no silent
  fetch-anyway). A successful download is kept in Cache Storage as
  `wx-gazetteer-2024` (see §9) so it downloads once, not once per session —
  and search (`location.js`) and town labels (`mapview.js`) share that one
  places-index download, so whichever feature is used first is the only one
  that ever has to ask.
- `file://` never fetches it (no server to ask); `location.js` and
  `mapview.js` say so instead of offering the download button there. (#22
  dropped `file://` support for the app as a whole; this guard predates that
  and is now moot in practice, but the code hasn't been touched.)
- `WX.gazetteer.placesIn(south, west, north, east, minPop)` is the synchronous,
  in-memory bounding-box query `mapview.js` uses for town labels: no network
  per pan/zoom, ever. It returns `null` (not `[]`) when the places dataset
  is not loaded yet, so a caller can tell "nothing in view" apart from
  "nothing downloaded yet".

**RainViewer (composite reflectivity)**
- **The colour scheme is fixed.** The free API ignores the `{color}` path
  segment: on 2026-09-23 schemes 0, 1, 2, 4, 6 and 8 all returned
  byte-identical tiles, and every colour in 16 live z6 tiles matched the
  "Universal Blue" column of RainViewer's published table
  (`rainviewer.com/files/rainviewer_api_colors_table.csv`, rain section)
  exactly. Only the `{smooth}_{snow}` segment changes the image. So the
  composite can never be shown in the green-yellow-red NWS ramp that most
  radar apps use; that is the main reason it "looks different". The colour key
  in `radar.js` is built from that table: translucent tan below 15 dBZ, blues
  15–34, yellow–orange 35–44, reds 45–54, pink 55–64, white from 65.
- **Accuracy against NWS, measured 2026-09-23.** The 15:50Z frame (16 z6 tiles,
  Southeast US, unsmoothed) was decoded to dBZ through that table and compared
  with IEM's `USCOMP/n0q_0.png` national mosaic for the same valid time
  (`dBZ = index / 2 − 32`), pooled over each RainViewer pixel. Rain areas
  ≥ 20 dBZ overlap with IoU 0.75–0.77; RainViewer's value falls between the
  NWS mean and the NWS maximum inside its pixel (median +1.4 dBZ against the
  mean, −2.5 against the max; 78–83 % within 5 dBZ). No position offset.
  The disagreement is in small cores ≥ 50 dBZ (IoU 0.22–0.30), which is what
  a z7-capped, smoothed composite does to them. Things that differ from other
  apps by design, not error: the tan wash below 15 dBZ (most apps hide it),
  smoothing on (`1_1`), and imagery stretched past z7.
- Frame path ids are opaque hexadecimal strings now (historically decimal).
  `compositeData()` deliberately allows only `/vN/radar/[0-9a-f]+`; do not
  tighten this back to digits-only or broaden it to arbitrary path text.
- The tile pyramid stops at zoom 7. `maxNativeZoom: 7` is mandatory; higher just
  requests tiles that don't exist. Past z7 a *single* tile is stretched across
  the window, which is why cost estimates must use `tilesForLayer(maxNativeZoom)`
  and not screen-tile counts.
- `frame.time` is the **composite generation time**, not a guaranteed valid time
  for every radar image inside it. RainViewer explicitly says one composite can
  contain radar images from different times. Captions/readouts call it a
  generation time, and storm motion labels speed/arrival as approximate and
  repeats the constituent-time uncertainty. Do not regress to “scan time.”
- The app requests **512px** tiles with the layer's declared `tileSize` still
  at 256 (a retina trick for sharper upscaling). Measured: 84–92 KB over active weather,
  1.1 KB over clear sky, against ~27 KB for the 256px equivalent.
- **256px is available as an opt-in data saver** (#17), off by default. The size
  is a path segment, so the only thing that changes is the URL template — but it
  changes the weight of every tile, and therefore the ceiling (`radar.js`), the
  meter's average and the *learned* average (`core.js` keys one per
  `rainviewer@256`). Re-sampled 2026-09-21 across 60 CONUS positions at z5–z7,
  both sizes at each: nationally quiet that day (512px tiles ran 1.1–37 KB, so
  the 84–92 KB active-weather ceiling above was not reproduced and is left
  alone), but the **ratio** held firmly — 2.69–3.07 on tiles above 10 KB at
  512px, 2.0–4.2 across the whole quiet sample. The 256px ceiling is derived
  from that ratio rather than guessed; see §5.7.
- This is RainViewer-specific. IEM serves single-site tiles at one size and GIBS
  publishes one size per layer, so the saver is scoped to the composite and says
  so in its own note when another product is selected. If the composite source
  changes (#20), re-evaluate all of it.
- Sends `Content-Length` and `cache-control: max-age=172800` on tiles, so its
  real per-tile size is readable. OpenFreeMap vector resources and **IEM do not
  expose a dependable encoded size** to ordinary browser JavaScript; those
  remain honest estimates unless worker/resource timing supplies a real size.

**NASA GIBS / GOES overlay**
- `goes.js` is independent of radar and opt-in. A replacement is attached at
  opacity zero and may commit only after the visible tile cycle has at least one
  success and a 50% success ratio. The previous dated layer stays authoritative
  until then.
- `js/mapgl.js` starts a new `loading` → `load` cycle after every
  pan/zoom/location move. Health is therefore per cycle, not a one-time
  admission check. An
  all-error later view must say no usable tiles loaded; a partial view must name
  its failed count; a later healthy cycle clears the warning.
- A candidate is globally owned while pending. Band/satellite supersession,
  hide, map close and location replacement cancel its verification timer and
  remove the layer immediately. Waiting five seconds for a stale candidate to
  time out spends after the user withdrew or changed the request.
- The displayed satellite stores both the concrete spacecraft and the policy
  that chose it. A failed refresh restores `displayedSatelliteOverride`; it
  must not persist an automatically selected East/West as a manual `goesSat`,
  or later longitude changes stop adapting.
- Observation age repaints every 15 seconds while open. Loading/failure text
  appends — never replaces — the previous layer's observed time, age, band and
  satellite. `WX.goes.summary()` uses the same source-clock correction and
  provenance as the live status. Stop the ticker on hide/no-layer states.

**api.weather.gov**
- Returns **HTTP 400** for coordinates outside the US. That is not a bug; say so
  in the UI.
- Reaching an observation takes three hops and the middle one is a bear trap:
  the gridpoint station list is **43 KB** for 56 stations. `?limit=1` returns the
  same nearest station in 2.5 KB. Both setup hops are cached per location for
  seven days. Version 3 adds `cachedAt`; station/forecast 404/410 responses
  invalidate and re-resolve under the up-front remap ceiling. Adding a field
  without bumping `META_VERSION` still strands old cache shapes.
- Measured payloads, gzipped, as `Content-Length` reports them: alerts 2.6 KB,
  forecast 1.3 KB, hourly forecast 4.7 KB. The forecast button used to claim
  ~7 KB, overstating it fivefold — measure before you quote. The forecast
  response always carried every period (normally 14 day/night); the panel now
  shows all of them (validated up to 16, `FORECAST_MAX_PERIODS`) instead of the
  first four, so the transfer and its estimate are unchanged. Forecast periods
  are held in memory only: no cache shape or `localStorage` key is involved.
- `/points` carries `timeZone`. It is the only free source of the location's
  zone, and it arrives in a response the app was already paying for.
- The `?limit=1` station feature carries `elevation` (`{unitCode: 'wmoUnit:m',
  value}`); version 4 of the cache stores it, free. Observations also carry an
  `elevation`, used only as a fallback. Every observation value is
  `{value, unitCode}` with WMO codes (`wmoUnit:Pa`, `km_h-1`, `degC`, `mm`, `m`,
  `percent`, `degree_(angle)`); `null` means not reported and is omitted.
- `barometricPressure` is the METAR **altimeter setting**: station pressure
  reduced to sea level through the ICAO standard atmosphere. The high/normal/low
  verdict inverts that reduction to recover station pressure and compares it
  with ISA at the station's height (±8 hPa). Comparing the sea-level value with
  ISA at height makes every mountain station "high"; comparing raw station
  pressure with 1013.25 makes it "low". `seaLevelPressure` (the SLP remark) is
  the fallback when no altimeter is reported.

**Storm Prediction Center (`www.spc.noaa.gov`, `js/spc.js`)**
- Two static national files, each fetched once per button press through
  `WX.trackedFetch`, charged to the `spc` source (`core.js` `SOURCES`), never
  polled: `products/outlook/dayNotlk_cat.nolyr.geojson` (N = 1–3, the
  categorical outlook, ~10 KB) and `climo/reports/today.csv` (preliminary
  reports since 12Z; 3.8–139 KB measured across ten days, so the button quotes
  `~5–140 KB`). Both sizes are the owner's measurements; re-measure before
  changing the quotes.
- The outlook is a `FeatureCollection` whose features carry `LABEL`
  (`TSTM`/`MRGL`/`SLGT`/`ENH`/`MDT`/`HIGH`), `LABEL2`, `fill`/`stroke` hex
  colours, and `VALID`/`EXPIRE`/`ISSUE` as `YYYYMMDDHHmm` UTC (newer files add
  `*_ISO` twins, preferred when present). `fill`/`stroke` are used only if they
  are plain `#rgb`/`#rrggbb`; anything else falls back to SPC's published
  colour for that label. A day with no thunder forecast is a valid answer with
  no drawable geometry, not a failure.
- `today.csv` is three CSV tables stacked in one file, each with its own header
  line: `Time,F_Scale,…` (tornado), `Time,Speed,…` (wind, mph or `UNK`),
  `Time,Size,…` (hail, hundredths of an inch). Columns are
  `Time,mag,Location,County,State,Lat,Lon,Comments`; `Time` is `HHMM` UTC.
  Comments are free text and are usually **unquoted even when they contain
  commas**, so everything after the seventh column is rejoined as the comment.
  Rows with a missing/out-of-range coordinate or a non-clock time are skipped,
  not guessed.
- **CORS not verified from the cloud sandbox** (2026-10-04: the agent proxy
  refused `www.spc.noaa.gov`). The app fetches SPC directly, the same pattern
  as api.weather.gov. If SPC does not send `Access-Control-Allow-Origin`, the
  browser rejects the fetch with a `TypeError`, which the panel reports as
  "Download failed (offline, or SPC refused the request)" — indistinguishable
  from offline to a page. Check in a real browser (DevTools → Network) on the
  laptop; if it is refused, the fix is a `serve.py` pass-through like the IEM
  route, not a CSP change.
- SPC sends no clock the browser can read (`Date` is not CORS-safelisted), and
  neither file needs one: the outlook carries its own issue/valid/expiry times,
  and the status line shows those plus the local download time rather than an
  age.

**Clocks, across every feed**
- `Date` is **not** CORS-safelisted. RainViewer, IEM and api.weather.gov may send
  it on the wire while `res.headers.get('date')` returns `null` in a browser
  unless the service explicitly exposes it. IEM's metadata JSON carries
  `meta.valid` but no server-now value, which is why its metadata comes
  through `serve.py` with IEM's `Date` forwarded as `X-Upstream-Date` (#38).
  A same-origin response's own `Date` is the local server's clock — this
  device's — and never counts as a source clock. Do not make mocks more
  privileged than production: the CORS-filtered path, and the proxied reply
  with no forwarded clock, are first-class regression cases.
- Alerts never substitute `AlertCollection.updated`; it is collection-change
  time, not response time. Conditions accept explicit device-clock/unverified
  provenance. Single-site radar refuses imagery without a response-owned source
  clock; composite history may remain labelled unverified.

**Byte accounting**
- **No tile or API server here sends `Timing-Allow-Origin`**, so resource timing
  reports `transferSize: 0` for all of them. Verified.
- Therefore `arrayBuffer().byteLength` measures the **decompressed** body — 5.3×
  the wire size for a gzipped NWS response.
- `Content-Length` *is* CORS-safelisted and readable, and is the encoded length.
  Use it whenever present. Only chunked responses need a compression estimate.
  Browser JS still cannot prove whether HTTP cache supplied a cross-origin
  response, so totals carrying this uncertainty are marked `≈`; caps remain
  cautious and pre-flight ceilings remain worst-case.

**Nominatim** — absolute aggregate 1 request/second maximum, identifying client,
visible attribution and cached repeats. Direct public-endpoint traffic is
disabled in every mode because one browser document cannot enforce a limit
across tabs and deployed users. Forward and reverse calls still share one
1.2-second in-document queue and a validated 60-entry cache. Reverse lookup is a
separate priced button because it discloses precise coordinates. A served build
must expose an identifying, globally rate-limited, repeat-caching proxy at a
same-origin **non-root** path such as `/nominatim` and store it with
`localStorage.setItem('wxscope.geocoderEndpoint', JSON.stringify('/nominatim'))`,
or define `window.WX_NOMINATIM_ENDPOINT` in a same-origin external configuration
script. (The production CSP disallows inline bootstrap scripts.) Cross-origin
configured proxies are rejected for served HTTP(S) builds; `file://` (unsupported
since #22, so this is historical) could use an explicit HTTPS identifying proxy
because it had no same-origin server path.
Credentials, query/hash-bearing endpoints, the public origin itself and `/` are
rejected. The browser-side queue is defense in depth, not the deployment-wide
policy control. Don't make search type-ahead or restore automatic reverse lookup.

**Provider identity/distribution** — OpenFreeMap, OpenMapTiles,
OpenStreetMap/ODbL, RainViewer and IEM/NWS credits are always visible and linked.
MapLibre GL's license lives under `vendor/` (Leaflet and its MapLibre binding
were removed in #22; the app is one MapLibre instance behind `js/mapgl.js`).
OpenFreeMap's public service is keyless and registration-free. RainViewer's free API is personal/educational/
small-community only; the owner confirmed personal, educational, low-volume
use. Commercial/high-volume use needs owner-negotiated terms or a replacement.
NWS requires an application User-Agent, which browser JS cannot set; the owner
accepted direct browser access to preserve portable copy-and-open/hotspot use.
Do not add a proxy unless that portability requirement changes, and do not
pretend the ordinary browser User-Agent provides application identity.

**OpenFreeMap basemap** — MapLibre GL 5.24.0 is vendored because CDN
dependencies would break the offline shell. `mapview.js` uses a local
label-free style and caps the OpenMapTiles source at z8, then overzooms it:
regional roads and water are enough radar context, while full z11 vector
detail made one view too expensive for hotspot use. `js/mapgl.js`'s camera is
one zoom below the app's displayed zoom and its vector footprint is 512px; the
exact sampled means/ceilings and mapping are in §5.10. The current source-z3 ceiling is 640 KB
because a 535,514-byte compressed tile was observed; using the former flat
280 KB z8 ceiling underquoted the broadest view. MapLibre worker timing is used
when available, with a five-second estimate fallback tied to the same request
occurrence when browsers hide it. Do not change `maxzoom`, adapter bounds, tile
footprint, or weights independently; remeasure payload and request count first.

**Overpass (retired, #19)** — town labels used to be a live Overpass query
(three rotating mirrors, 4–10 s under load, frequent 504s) on every pan/zoom
past `MIN_LABEL_ZOOM`. They now read the offline Census places index above
instead — a synchronous local lookup with no per-view network cost at all.
Overpass is no longer contacted anywhere in the app; `serve.py`'s CSP
`connect-src` no longer lists its hosts.

