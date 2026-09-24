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
  exactly. Only the `{smooth}_{snow}` segment changes the image. RainViewer
  will never *serve* the green-yellow-red NWS ramp most radar apps use, which
  is why it used to "look different". **Since #20 the app repaints it** in the
  browser (see the IEM composite section): the table decodes every pixel back
  to dBZ exactly, smoothed (`1_1`) tiles included — rechecked 2026-09-24 over
  ~214,000 pixels of four active-weather 512px tiles, no misses. The table has
  a rain section and a snow section (the app requests snow colouring); both
  map to dBZ, no colour is shared between them, and two colours cover runs
  (white for 65–74 dBZ, one colour from 75), which read as their run's lowest
  dBZ. RainViewer's own ramp was translucent tan below 15 dBZ, blues 15–34,
  yellow–orange 35–44, reds 45–54, pink 55–64, white from 65; its 10–14 dBZ
  (and all snow below 10) colours are semi-transparent.
- **Accuracy against NWS, measured 2026-09-23.** The 15:50Z frame (16 z6 tiles,
  Southeast US, unsmoothed) was decoded to dBZ through that table and compared
  with IEM's `USCOMP/n0q_0.png` national mosaic for the same valid time
  (`dBZ = index / 2 − 32`), pooled over each RainViewer pixel. Rain areas
  ≥ 20 dBZ overlap with IoU 0.75–0.77; RainViewer's value falls between the
  NWS mean and the NWS maximum inside its pixel (median +1.4 dBZ against the
  mean, −2.5 against the max; 78–83 % within 5 dBZ). No position offset.
  The disagreement is in small cores ≥ 50 dBZ (IoU 0.22–0.30), which is what
  a z7-capped, smoothed composite does to them. Things that differ from other
  apps by design, not error: the tan wash below 15 dBZ (most apps hide it;
  since #20 the composite shows nothing below 10 dBZ and repaints the rest),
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
  1.1 KB over clear sky, against ~27 KB for the 256px equivalent. On
  2026-09-23 (#20) one active-weather tile measured **93,568 B**, above the
  old 90 KB ceiling, so `REFL_TILE_BYTES` is now 96 KB. Across 77 tiles that
  day (z4–z7, the heaviest weather in CONUS) 512px tiles averaged 28.5–29.2 KB.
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
  so in its own note when another product is selected. Since #20 it is scoped
  to RainViewer's *tiles* within the composite too: IEM's US tiles come at one
  size, the note says so, and the view-spend gate does not offer "smaller
  tiles" for a view drawn wholly from IEM, where it would save nothing.
- Sends `Content-Length` and `cache-control: max-age=172800` on tiles, so its
  real per-tile size is readable. OpenFreeMap vector resources and **IEM do not
  expose a dependable encoded size** to ordinary browser JavaScript; those
  remain honest estimates unless worker/resource timing supplies a real size.

**Iowa Environmental Mesonet US composite (`USCOMP` N0Q, #20)**

Over the contiguous US the composite is IEM's mosaic of the NWS NEXRAD network;
everywhere else it is still RainViewer. Verified against the live service on
2026-09-23 (WX-Scope cloud session) before any code was written:

- **Only the timestamped tile layer is trustworthy.** The time-offset layers
  (`cache/tile.py/1.0.0/nexrad-n0q-900913-m05m/…` through `-m55m`) are the
  single-site `_1` trap again. Byte-compared over an active-weather tile at
  about 16:05Z: `-m20m` and `-m25m` were **byte-identical** (21 KB of storms),
  and by decoded pixels the un-suffixed "current" layer matched the 16:00
  frame while `n0q_0.json` already said 16:05, `-m05m` matched 15:55, and so
  on — a lag plus a duplicate. The layer used instead is
  `ridge::USCOMP-N0Q-YYYYMMDDHHMI`: every five-minute time was distinct
  imagery, a time between marks resolves to the mark before it (15:43 gave the
  15:40 pixels), and a time not yet produced (or an unknown id such as
  `XXCOMP`) answers **503**, not a transparent tile. The two layers render the
  same data with slightly different resampling (about 11% of pixels differ, all
  by one palette step, masks agree within 1%).
- **The clock is in a body, so a browser can read it.** The scan listing
  `json/radar.py?operation=list&radar=USCOMP&product=N0Q&start=…&end=…` is
  CORS-open (`Access-Control-Allow-Origin: *`) and returns every five-minute
  scan plus `generated_at`, IEM's own clock (834 B for a 2h10m window,
  chunked, no `Content-Length`). `radar.js` dates IEM frames by the listing's
  scan times and computes the source skew from `generated_at`, so the US part
  of the composite has a verified age, which RainViewer's never had (§5.2a).
  The server memoizes the listing for about a minute (`generated_at` advanced
  in ~65 s steps), so an age can read up to a minute young.
- **Freshness.** New composites every five minutes. IEM *names* a composite
  about a minute before its nominal time: over four cycles the listing and
  `n0q_0.json` announced the next time 50–75 s early, while its tiles still
  answered 503 for another 20–40 s. So a scan is admitted only once
  `generated_at` has reached its valid time; in 45 polls that rule never met a
  503. RainViewer published each ten-minute frame about 20–40 s after its
  time. The timeline stays on RainViewer's ten-minute marks (same loop price),
  plus at most two newer marks IEM already has.
- **The valid time is a nominal label.** It can be slightly ahead of the newest
  scan inside the composite; the caption's about-text says so. `n0q_N.json`
  (`N` = 0–11 at the time of testing, one frame fewer the day before) carries
  `meta.valid` too, but only for the last hour and one file per frame; the
  listing covers RainViewer's whole two-hour window in one request.
- **Coverage has to be modelled.** The mosaic spans about 126W–65W, 23N–50N,
  but its PNG writes index 0 for "no echo" and "no radar here" alike, and
  inside that rectangle RainViewer also has Canadian and Mexican radars.
  Drawing IEM over the whole rectangle would blank real rain in southern
  Canada. `IEM_COVERAGE` is eight boxes, built by `scripts/iem-coverage.py`,
  in which every point is within 230 km of a contiguous-US WSR-88D or inside
  the contiguous US (`scripts/conus-outline.json`, about ±25 km). They cover
  98.2% of the contiguous US; northern Maine, the Big Bend and a strip along
  the 49th parallel stay RainViewer's, which has the same NEXRAD data there
  plus the neighbours'. `tests/radar-regional.test.js` re-checks every box
  point by point (0.05°).
- **The seam.** Each tile is classified exactly (Web Mercator maps a lat/lon
  box to a rectangle): wholly inside the union of boxes → IEM alone; outside →
  RainViewer's URL, untouched; straddling → RainViewer underneath and IEM
  clipped to the boxes on top, composed in `js/mapgl.js`. The seam is the box
  edge at every zoom, both sides are drawn in one colour scheme (below), and
  the caption and status strip name each source with its own time.
- **Alaska, Hawaii and Puerto Rico stay RainViewer's.** `AKCOMP`, `HICOMP`,
  `PRCOMP` (and `GUCOMP`) publish `n0q_0.json` and their areas render in the
  timestamped tile layer (the `USCOMP` and `AKCOMP` ids return byte-identical
  tiles there, so IEM draws all its composites into one layer), but the
  listing returns **no scans** for them, so no past frame has a readable valid
  time (item 2 fails). `PRCOMP` also reported a radar quorum of 1/4.
- **Resolution and the 512px match.** IEM tiles are 256px only (`@2x` is
  ignored) and render through z12; the mosaic grid is 0.005°, about z8. To
  match RainViewer's 512px sharpness at the composite's native z7, one
  displayed IEM tile is its **four children one zoom deeper**, stitched into a
  512px canvas (`parts()` in `REGIONAL_SOURCES`).
- **Bytes, measured.** 77 tiles over the heaviest CONUS weather (z4–z7, 16:00Z
  and 16:20Z, same frame as RainViewer): a displayed IEM tile (four children)
  averaged 29.8–33.7 KB, **max 147.3 KB**; RainViewer 512px averaged
  28.5–29.2 KB, max 91.4 KB. At equal sharpness IEM ran 0.4–1.6× RainViewer
  per tile. The 212 child requests averaged **7.4 KB** (max 46.7 KB). Tiles are
  chunked with **no `Content-Length`**, so the meter charges a sampled average
  (`iem@comp` in `core.js`, 8 KB per request) and the pre-flight ceiling is
  `IEM_COMPOSITE_TILE_BYTES` = 192 KB per displayed tile (the worst displayed tile
  measured was 147.3 KB, but four children at the worst request, 46.7 KB, is
  187 KB). Tiles send
  `Cache-Control: public, max-age=300`.
- **Accuracy, measured 2026-09-23**, repeating the RainViewer comparison below:
  six active-weather tiles (1.5 M pixels, 16:00Z), decoded to dBZ through the
  palette embedded in `USCOMP/n0q_*.png` (every pixel decoded, no misses) and
  compared with the archived native mosaic for the same time, pooled per tile
  pixel. IEM stitched 512: IoU ≥20 dBZ **0.85**, ≥35 0.69, ≥50 0.34; median
  +0.2 dBZ against the pooled mean, −2.0 against the max; **93%** within
  5 dBZ; no position offset. RainViewer 512 (unsmoothed) over the same pixels:
  IoU 0.75 / 0.60 / 0.27, median +0.8, 80% within 5 dBZ. IEM's own 256px tile
  alone: IoU 0.79–0.89. (IEM *is* the NWS mosaic, so this mostly checks the
  tile rendering, position and palette.)
- **One colour scheme for both sources.** N0Q uses IEM's own ramp, the same
  as its single-site `N0B` (grey-blue below 10, blues to 18, greens 22–35,
  yellow 40, orange to 49.5, red 50–59, white-pink-magenta 59.5–69, purple,
  cyan from 74.5): the NWS-style scheme. Neither provider lets you pick a
  palette, but both publish theirs exactly, so every composite tile is
  repainted in the browser as it arrives (`repaint()` in `radar.js`, via a
  per-part `transform` in `mapgl.js`'s composer): a RainViewer pixel is
  decoded to dBZ and drawn in IEM's colour for that dBZ, an IEM pixel keeps its
  colour, and both are cleared below `COMPOSITE_MIN_DBZ` (10), because
  RainViewer draws from −10 dBZ and IEM from about −20 and the seam would show
  the difference. No bytes change. Two traps: decode with
  `premultiplyAlpha: 'none', colorSpaceConversion: 'none'`, and expect
  semi-transparent RainViewer pixels to come back from the (premultiplied)
  canvas a step off in RGB — their alpha is exact and distinct within each
  section, so they are matched on alpha, then nearest colour. A tile with more
  than 0.1% unrecognised pixels fails as a tile (a changed palette must read
  as degraded imagery). Checked live 2026-09-24 in Chromium: US, seam and
  Europe views, no failed tiles. The tables are built by
  `scripts/radar-palettes.py`; the key (`LEGENDS.refl`, 10–80 dBZ) places its
  stops at the palette's jumps.
- **Terms and CSP.** IEM's disclaimer: "The materials found on this website
  are in the public domain and may be used freely by anyone for any lawful
  purpose. Attributing the Iowa Environmental Mesonet of Iowa State University
  would be appreciated." The existing IEM/NWS credit covers it. No CSP change:
  `connect-src` already lists `mesonet.agron.iastate.edu`.
- **Data cost of the listing.** It is fetched with RainViewer's metadata on
  open, refresh and poll, but only when some tile of the current view is in
  IEM's coverage; a view of Europe never pays for it. Panning into the US then
  says IEM's imagery arrives with the next update. A skipped or failed listing
  keeps the scans the last good one named (they still exist), so frames and
  their cached layers are not re-bought; only newer frames stay RainViewer's
  until a listing names them, and the about-text says so.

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
  ~7 KB, overstating it fivefold — measure before you quote.
- `/points` carries `timeZone`. It is the only free source of the location's
  zone, and it arrives in a response the app was already paying for.

**Clocks, across every feed**
- `Date` is **not** CORS-safelisted. RainViewer, IEM and api.weather.gov may send
  it on the wire while `res.headers.get('date')` returns `null` in a browser
  unless the service explicitly exposes it. IEM's single-site metadata JSON
  carries `meta.valid` but no server-now value, which is why its metadata comes
  through `serve.py` with IEM's `Date` forwarded as `X-Upstream-Date` (#38).
  IEM's composite *listing* is different: its body carries `generated_at`, so
  the US composite's clock is read directly, with no proxy (#20).
  A same-origin response's own `Date` is the local server's clock — this
  device's — and never counts as a source clock. Do not make mocks more
  privileged than production: the CORS-filtered path, and the proxied reply
  with no forwarded clock, are first-class regression cases.
- Alerts never substitute `AlertCollection.updated`; it is collection-change
  time, not response time. Conditions accept explicit device-clock/unverified
  provenance. Single-site radar refuses imagery without a response-owned source
  clock; composite history may remain labelled unverified. Since #20 a
  composite view drawn wholly from IEM is verified by the listing's
  `generated_at`; any view with RainViewer tiles on screen stays unverified,
  because the age shown is the oldest part's.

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

