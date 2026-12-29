# WX-SCOPE

A desktop NWS alerts, radar and GOES satellite console for metered, slow, or
unreliable connections. Nothing that costs meaningful data happens unless you ask for it,
and the app tells you what something will cost before you spend it.

Desktop only — the layout assumes a window, a keyboard and a pointer. It is an
installable web app (PWA), not a native one; see
[Why not a native app](#why-not-a-native-app).

## Running it

**Easiest.** Double-click `run.cmd`. It serves this folder on
`http://localhost:8777`, opens your browser at it, and stops on Ctrl+C. If
the listening socket cannot bind, it reports the error and does not open a
browser. It prefers `python`, falls back to the Windows `py -3` launcher, and shows the
actual interpreter error if neither can start the server.

**By hand.** Same thing, from a terminal in this folder:

```bash
python serve.py 8777
```

`serve.py` needs **Python 3.7 or newer**; `run.cmd` checks for that and says so
rather than starting an interpreter that would fail on your first reload.

Use `serve.py`, **not** `python -m http.server` — see
[Working on it](#working-on-it) for the one header that makes the difference and
the afternoon it costs you. A `.claude/launch.json` in the parent folder is set
up for `serve.py` too.

**As an installed app.** With the server running, use Chrome/Edge's "Install
app" (the icon in the address bar, or ⋮ → Cast, save and share → Install). It
gets its own window and taskbar icon. Registering the service worker downloads
only `sw.js`; the app offers a separately priced, cap-checked offline-shell
action rather than silently downloading a second copy of the ~2 MB shell. The
button quotes the ~2.5 MB it reserves against your cap, deliberately above the
real figure because a worker's own fetches are invisible to the meter.
After that one explicit copy, launches use the local shell and only weather data
needs the network. If a new version takes over before you have saved its shell,
the previous complete copy still answers navigation while you are offline.

**Double-clicking `index.html` (`file://`) is not supported.** It used to be
the point — no server, no install, just a folder you could copy and open — but
that required Leaflet as a renderer that survived a blocked MapLibre worker
under `file://`. The owner decided that support was no longer worth carrying
(#22), Leaflet and the Leaflet-MapLibre binding are gone, and the map is now
one MapLibre GL instance behind a Leaflet-shaped adapter, `js/mapgl.js`, which
also needs `serve.py`'s response CSP for the `wxtile://` weather-tile protocol
handler it registers. Launch with `run.cmd` or `python serve.py <port>` — see
above. Nothing here is fetched from a CDN — MapLibre GL is vendored in
`vendor/` — which is why the JS stays plain scripts rather than ES modules: not
because `file://` forces it any more, but because the no-build-step,
one-folder-of-scripts convention is still the point.

## Layout

| File | Responsibility |
| --- | --- |
| `index.html` | Markup only. No inline styles or scripts. |
| `css/wx.css` | All styling. |
| `js/mapgl.js` | Defines `window.L` — the slice of the Leaflet API the other map-facing modules call — on a single MapLibre GL instance. Fetches weather raster tiles itself via a `wxtile://` protocol handler for per-tile events and charging. |
| `js/core.js` | `$`, event bus, shared state, localStorage, time-zone formatting, fetch wrappers, data meter, pollers, shared geometry, local sunrise/sunset. |
| `js/nexrad.js` | WSR-88D site table and nearest-site lookup. |
| `js/gazetteer.js` | Offline city/ZIP search index and town-label population lookup (US Census Bureau 2024 Gazetteer), a priced one-time download shared by search and town labels; parsing and search only, no UI. |
| `js/location.js` | Address search, map pin, GPS, manual entry, reverse lookup, saved places. |
| `js/conditions.js` | Current observation from the nearest NWS station, forecast, hourly strip. |
| `js/alerts.js` | api.weather.gov: fetch, list, expiry, offline cache, new-alert badges, urgent banner, notifications, watchlist. |
| `js/mapview.js` | Map lifecycle (against the `js/mapgl.js` adapter), NWS warning polygons, storm-motion annotation, measure tool, OSM town labels. |
| `js/spc.js` | Opt-in SPC layers: the Day 1–3 categorical severe outlook and today's preliminary storm reports, one download per press, drawn on the map. |
| `js/radar.js` | Radar products, history scrubbing, staleness, storm motion, auto-poll, cost estimates, and the verified GIBS source adapter. |
| `js/goes.js` | Independent, opt-in GOES cloud overlay lifecycle, controls, opacity, status, and pricing. |
| `js/ui.js` | Side panel, keyboard shortcuts, situation summary, data-cap response, service worker, boot. |
| `sw.js` | Offline app shell. |
| `selftest.html`, `tests/` | Deterministic browser checks plus Node/Python lifecycle, service-worker, accounting, radar, satellite/solar, and server-hardening regressions. No upstream requests. |
| `run.cmd` | Double-click launcher: serves the folder and opens a browser. |
| `manifest.webmanifest`, `icons/` | Install metadata and app icons. |
| `vendor/` | MapLibre GL 5.24.0 (BSD-3-Clause), with retained licence file. Leaflet and the Leaflet-MapLibre binding were removed in #22. |

Scripts load in dependency order via `defer` and hang off a single `window.WX`.
Modules talk to each other through `WX.on` / `WX.emit` rather than reaching into
one another: `location`, `alerts` (the list changed, for any reason — and it
carries only the *unexpired* alerts), `alerts:checked` (a network check actually
succeeded — the one to listen to before spending anything), `alerts:new`,
`radar`, `map`, `map:click`, `map:viewchange`, `map:viewsettled`, `timezone`, `saved:changed`,
`goes`, `tiles:measured`, `data:cap` / `data:uncap`.

**Anything that `await`s and then touches shared state must re-check that the
world hasn't moved.** The user can switch product, change location, unload the
radar or pan the map mid-request, and a superseded call finishing last will
otherwise overwrite the winner. `radar.js` uses a `loadGen` ticket for this and
`showFrame` a `showSeq` one; `alerts.js` and `conditions.js` compare against the
coordinates they were fetched for.

Boot order matters in one place: `location.initUI()` runs before
`alerts.initUI()`, because the alert cache is only valid for a known location.

## The interface

Three fixed rows — title bar, workspace, timeline — with the workspace split
into a side panel and the map. (A fourth row appears under the timeline once you
buy the hourly strip, and not before.) Everything the app can do is visible at
once: no tabs, no sheets, no modes. Hunting through drawers during severe weather
is the wrong kind of interface, and a desktop window has the room not to.

### Three rules the visual design follows

They are worth stating because each replaced something that actively did not
work, and any restyle should keep them. The full reasoning is at the top of
`css/wx.css`.

The look is an amber phosphor terminal: warm black, amber type in three
measured brightness steps, faint scanlines on the chrome (never over the map)
and a glow on headings and live readings. Turning on your system's
"more contrast" setting drops the scanlines and glow.

1. **Amber never fills; a fill means a warning.** An earlier amber theme lost
   the warnings: with every border, label and button amber, yellow, orange and
   red had nothing to stand out *from*. So the chrome is outlines, faint washes
   and type, and never a solid amber block. Severe and Extreme warnings are
   drawn in inverse video: a solid block of the severity colour with dark text,
   on the map banner, on the alert card and on the ALERTS header. The severity
   colours are kept off the amber axis, every severity is also named in text,
   and a selftest case fails the build if a chrome token is ever set to a
   severity colour. Map data colours (radar ramps, warning outlines, your
   location marker and the storm-motion track) are not part of the theme.
2. **Monospace for the machine, sans for the explanations.** The chrome
   (labels, buttons, readings, inputs) is monospace, which carries most of the
   terminal feel. The explanatory notes and the alert text stay in sans at a
   readable size, because they were once 9–11px monospace and nobody could
   read them. The faintest text step is 6.8:1 against the panel, and a
   selftest case holds every step above AA on every surface it can land on.
3. **Hierarchy by weight, not colour alone.** ALERTS carries life-safety
   information and DATA carries a byte counter, and they used to look identical.
   A running Severe-or-worse warning now marks the ALERTS header itself, so the
   control you would open carries the same weight as the thing behind it.

- **Title bar** — location with a **Change location** button (it reopens the
  side panel if collapsed and focuses the first usable location field), the age
  of the radar frame on screen, session data used, connection state, the
  situation-summary preview and keyboard help. Frame age is green under 15
  minutes, amber past that, red and marked STALE past 30. GOES reports its
  separate observation time and age beside its overlay controls; see
  [Two traps in the GIBS feed](#two-traps-in-the-gibs-feed).
- **Side panel** — Location, Alerts, Current conditions and Data budget as
  collapsible sections (`<details>`, so folding is free and remembered). `[`
  collapses the whole panel. Each section leads with its result, age, price and
  refresh action; preferences sit in a named **settings** disclosure (Alert
  settings, Conditions settings, Radar settings, Data details) whose collapsed
  label still says what is in force, e.g. "Every 10 min" or "Paused at cap".
  Collapsing a disclosure never stops polling or changes consent.
- **Emergency tags.** A Tornado Emergency, Flash Flood Emergency, PDS,
  DESTRUCTIVE or CONSIDERABLE warning carries a red badge (readable text, not
  colour alone) in the list, on the map banner, in the notification title and
  in the situation summary. It is read from NWS's damage-threat parameters, with
  the description text as a fallback. Costs nothing: it is in the alert payload
  already paid for.
- **"Weather not checked" card** — after a place is chosen or restored, the map
  shows *Weather not checked for [place]* with separately priced **Check alerts**
  and **Show radar**. Restoring a location never downloads weather by itself; the
  card steps aside once something has been checked.
- **Layer status strip** — a compact on-map line per layer (Radar, Satellite)
  names loading, source time and age, degraded/failed imagery and cap pauses
  while Layers is closed. Clicking it opens Layers.
- **Results, failures and retries** — every paid action shows a stable loading
  label, "Still waiting…" after a slow response, a plain-language failure that
  says whether older data is still shown, and a priced Retry. HTTP and timeout
  detail sits behind **Details** rather than in the prose. Radar and GOES loads
  can be cancelled.
- **Saved places** — up to eight, each with a local nickname you can rename. A
  full list asks which place to replace; a removal offers **Undo removal**.
  Saved-place alerts are a one-off check: each row says *No active NWS alerts*,
  names the alert, or says *Could not check*, with **Read details · free** (the
  already-downloaded result, without moving the map) and a separate **View this
  location**. **Show** filters the results by severity — a threshold, so it can
  never hide anything worse than what it shows, and a place it holds back is
  counted (*1 below Severe*) rather than drawn as clear. Changing it repaints
  what has already been downloaded and never re-checks.
- **Forecast and hourly** — the first Show is priced; Hide/Show afterwards is
  free, and Refresh is a separate priced action. The forecast lists every period
  NWS returns (normally 14 day/night periods) with its detailed text and chance
  of precipitation, scrolling inside the panel; the download is the same size as
  before. Every period carries its date
  and the forecast's issue/retrieval provenance, expired periods are marked, and
  a unit change keeps a hidden strip hidden. Hourly cells open a keyboard-
  reachable detail with the chance of precipitation.
- **Current conditions** show everything the station reports, one labelled
  row each: present weather, wind and gusts, dew point, humidity, pressure,
  visibility, sky cover by layer, 24-hour high/low, precipitation totals (last
  hour, 3 and 6 hours, as reported) and the station's elevation. A reading the
  station did not send is left out rather than shown as 0. The note under the
  readings names the station in full, e.g. *Denver International Airport
  (KDEN)*.
- **Pressure** is always given in both inHg and bar (*29.92 inHg / 1.013 bar*),
  followed by *high*, *normal* or *low*. That word compares the reading with
  the standard atmosphere at the station's own elevation (±8 hPa), so a
  mountain station is not permanently "low".
- **Units** are one choice for the whole app. The °F/°C button in Current
  conditions also switches wind, visibility, precipitation, heights, storm-motion
  speed and radar-site distances between imperial and metric.
- **Situation summary** (`S`) leads with a station report — name, ID, elevation
  above sea level in the current units, and every reading — and prints times
  as 24-hour `XXXX Hours` (e.g. *1430 Hours CDT*). The on-screen clocks keep
  your usual format.
- **Layers menu** — a familiar control in the map's lower-left corner holds the
  street map, radar and optional GOES cloud overlay. Radar and GOES can be on
  alone or together, with GOES beneath radar. Secondary playback and opacity
  settings stay folded until needed. The street-map row reports `on`, `paused`,
  `off`, or `unavailable`; a checked switch therefore no longer implies that a
  data-gated wide view is already on screen.
- **Four ways to set a location** — search a place (city, ZIP, or, through a
  configured Nominatim proxy, a full street address), click a point on the map
  (`P`, then click; `Esc` cancels), GPS, or type coordinates into the labelled
  Latitude/Longitude fields. Invalid input marks the field that needs
  correcting without clearing either value or moving the map, and Cancel keeps
  the current place. Coordinates remain local. If the place has no name, a
  separate **Name this location · ~1 KB** button explains that it will send
  the precise coordinates to Nominatim; only that explicit press does so, and
  it still needs a configured proxy even where city/ZIP search does not (see
  below).
  The actual map opens as soon as a location is set, so map picking remains
  available whether radar and GOES are on or off.
- **Map** — zoom, recentre and refresh float top-right. A Severe-or-worse alert
  paints a strip across the top of the map itself, because the panel can be
  collapsed and a tornado warning must not be collapsible. If a wide street-map
  view would cross the quiet data allowance, the map shows a faint zero-network
  grid and a persistent priced choice to load that view or zoom back in; it
  never falls through to an unexplained black surface.
- **Timeline** — radar transport controls, scrubber, source time and layer caption
  across the bottom. Under the scrubber, one mark per frame: filled where the
  tiles are already held and revisiting is free, hollow where reaching that
  frame would spend, dimmed outside the loop window that playback will actually
  use. It is drawn from the same map of loaded layers the loop price is
  computed from, so the picture and the figure in DATA cannot disagree.
  Beside the time, **Latest available** or **History · [time]** says which frame
  you are on; the **Latest available** button returns to the newest known frame
  without a metadata request. Loop length, the loop's time range, storm motion
  and help for the frame marks live under **Playback and motion**.

Radar and GOES both stay off until you ask for them, and each has its own price
before it spends — see [Keeping the data down](#keeping-the-data-down).

Every control names its shortcut in its tooltip. `?` lists them all, and that
list is generated from the same table the keyboard handler dispatches from, so
the two cannot drift apart:

| | |
| --- | --- |
| `R` | show / hide radar |
| `1` `2` `3` | radar: composite / single-site / velocity |
| `4` `5` | show satellite clouds (GOES): visible / infrared |
| `←` `→` | step history frame |
| `Space` | play / pause the loop |
| `+` `−` | zoom |
| `C` | recentre on your location |
| `M` | measure storm motion |
| `D` | measure distance / area on the map |
| `Enter` | while measuring: close the polygon and show area |
| `Backspace` | while measuring: undo the last point |
| `P` | pick a location on the map |
| `A` | check alerts now |
| `W` | refresh conditions |
| `L` | toggle town names |
| `S` | preview a situation summary |
| `[` | toggle side panel |
| `?` | this list |
| `F5` | refresh visible weather layers (works even with a dialog open) |
| `Esc` | close the innermost dialog, detail or menu, or cancel picking / measuring |

- **Copy a link to this view** (Location panel): coordinates (4 decimal
  places) and the radar product only, in the `#` part of the address so it is
  never sent to a server. Opening it sets that location as if you had typed
  it and remembers the product; it does not open radar. Opening it costs what
  opening the app costs. A malformed link is ignored. If the browser refuses
  clipboard access, the link is shown for you to select.

### Three radar products

`1` **composite** — RainViewer's national mosaic. Works worldwide, has ~2 hours
of past frames you can scrub and loop, and is the only product with history.
Native tiles stop at zoom 7, so close-in views are upscaled and look soft.
Radar settings has a **data saver** for this product: it asks RainViewer for
256px tiles instead of the 512px ones the app normally uses for sharper
upscaling, which is roughly a third of the bytes for a softer picture past zoom
7. It is off by default, every price on screen moves with it, and switching it
while radar is open discards the frames you have cached and reloads the visible
one — the control says what that costs before you touch it.

`2` **site** — base reflectivity (`N0B`) from a single NEXRAD via IEM. Native to
zoom 9, so it stays sharp exactly where the composite goes blurry, and it shows
one radar's real coverage: the cone of silence overhead, the shadow behind
terrain. One scan only, no history.

`3` **velocity** — storm-relative velocity (`N0S`) from the same site, for
spotting rotation. Also one scan only.

Both single-site products offer a picker of nearby sites, and walk outward
automatically if the nearest one isn't publishing.

**Keep earlier single-site scans** (Radar settings, off by default): scans
already drawn this session are kept to step back through, up to 30, oldest
dropped. A scan is only kept once a newer one of the same site replaces it
(from auto-refresh or **Refresh radar**), so turning this on buys nothing by
itself. Use ← / → to step and **Live** to return; stepping costs nothing,
because a kept scan is the tile layer that was already drawn and the app never
lets it download again (IEM has no archive to ask: any re-download would be
the *current* scan under the old time). Part of a kept scan that was never
loaded stays blank. While you look at a kept scan the caption, the readout and
the map strip say **kept scan, not live**, with the source's scan time and its
age "back"; automatic refresh waits until you press Live, and Refresh radar
returns to Live first. Moving the map clears kept scans, for the same reason
it drops loop frames: a kept scan is a tile layer and would re-download for the
new view. Switching product or site, hiding radar, or turning the option off
clears them too.

Both need IEM's own clock, and IEM does not let a browser read it: it sends an
HTTP `Date` header but does not expose it to cross-origin JavaScript. So the
small (~150 B) "what is the latest scan" request goes through `serve.py`, which
fetches it from IEM and passes IEM's `Date` along in a header the page can read.
It never substitutes your computer's clock. The imagery itself still comes
straight from IEM. This is one more reason to launch with `run.cmd` or
`serve.py`: without that route the app refuses single-site imagery rather than
measure the one-hour cutoff against your own clock. The composite is unaffected
and keeps its explicitly unverified age, because it is a labelled history
product.

### Two satellite products

`4` **visible** — GOES ABI band 2, 0.64 µm "red visible". Reflected sunlight:
the sharpest thing ABI measures and the closest to what your own eye would see
from orbit, in grey. Bright is cloud, snow or sand; dark is ocean, forest or
unlit ground.

It is genuinely black at night, because there is no sunlight to reflect. That
is a correct picture, but a black rectangle is indistinguishable from a broken
layer, so the caption says `NIGHT SIDE, NO SUNLIGHT TO SEE` and the panel note
points at INFRARED. Both come from the locally computed sun position, which
costs nothing.

`5` **infrared** — GOES ABI band 13, "clean" longwave infrared. Emitted
radiation rather than reflected, so it reads the same day or night: bright is a
cold cloud top, which usually means a tall one, and dark is warm ground.

**GeoColor is deliberately not used.** It is the best-looking GOES product GIBS
publishes and the obvious first choice, and its daylight side is real. After
dark, though, it composites a *static* city-lights base map under the infrared:
lights that are not being observed, that do not go out in a blackout, and that
would sit on a map which refuses to draw a radar scan it cannot date. Painted-on
content is the same error as a stale raster wearing better clothes.

Both come from **NASA GIBS** and both are cloud imagery rather than
precipitation — they see the storm's anvil where radar sees its rain. The
overlay intentionally shows one latest verified snapshot; radar alone owns the
history timeline, so stepping it cannot silently change a second observation
clock.

GOES-East or GOES-West is proposed from your longitude and can be overridden.
Anywhere west of about 105°W, GOES-West sees the ground more squarely, and the
difference is not subtle: it is the difference between upright cloud tops and
ones smeared over sideways by the viewing angle.

GOES is an independent, off-by-default underlay beneath radar and above the
street map. Its band, satellite, opacity, observation time, age, refresh action,
status and price all live with its switch. That keeps the radar timeline and
title-bar age unambiguous while still allowing cloud and precipitation to be
compared on the same map.

### Two traps in the GIBS feed

GIBS was chosen over several closer-to-hand satellite sources for one reason,
and it is the same reason the IEM products above are fenced off so carefully.

1. **The source says, readably, what it just served.** Imagery is addressed by
   timestamp in the URL, an unavailable time answers a clean 404 rather than
   quietly serving something else, and the response echoes back
   `Layer-Time-Actual` — a header GIBS explicitly names in
   `Access-Control-Expose-Headers`, so browser JavaScript can actually read it.
   A frozen raster cannot arrive here wearing a current label the way
   `TBW/N0U_0.png` does.

   The freshness probe is therefore a **HEAD** against a single tile: the
   headers carry the answer and no body crosses the wire, which makes it the
   cheapest metadata request in this app. Two consequences are easy to miss and
   are commented where they live. `core.js` must not charge the meter a HEAD's
   `Content-Length` — that figure describes the body a GET *would* have
   returned, tens of kilobytes for an exchange of headers. And the empty body
   still has to be drained, or the tracked-fetch wrapper never settles its
   timeout and the connection indicator sits at "fetching…" until it reports a
   failure that never happened.

2. **The newest time it names is a high-water mark, not a promise.** This is the
   one that costs an afternoon. `default` advances to a new ten-minute slice as
   soon as GIBS begins writing it, so the newest *stated* time regularly cannot
   be fetched: measured on 2026-08-23, the service reported `02:20Z` as its
   latest GeoColor while an explicit request for `02:20Z` answered 404 at every
   zoom, and `02:10Z` was served at one tile and 404 at its neighbour.

   Finding that out by asking for the tiles is the expensive way to learn it.
   Resource Timing cannot see an HTTP status, so each 404 tile would be charged
   to the meter as a whole tile — hundreds of kilobytes of invented spend, in
   the one part of this app that must never overstate what it took. So the walk
   back happens on HEADs against the exact tile the layer is about to request,
   stepping back along the source's own ten-minute grid until one is genuinely
   being served. The observed lag is remembered per layer so a poll costs two
   probes rather than five, and the walk starts one slice fresher than
   remembered so a lag that shortens is recovered rather than locked in.
   Measured against the live service: two HEADs on a good load, five on a bad
   one, about 1.4 KB and 3.5 KB respectively.

   When the drawn frame ends up behind what the source advertises, the caption
   says so and by how much, rather than letting the picture be quietly older
   than the service claims to have.

What GIBS does not give us is a readable clock — `Date` is sent but not exposed
— so satellite age is measured against your device and labelled `unverified`,
exactly as the composite is. Frame *identity* is source-owned; only the
arithmetic turning it into "42 min old" is ours.

Satellite also gets its own staleness thresholds, and not as a courtesy. GIBS is
a near-real-time archive rather than a live feed and runs 25–60 minutes behind,
before the walk back steps further again. Judged against the radar's 30-minute
STALE line, every healthy satellite frame would be painted red — which is how a
warning colour stops meaning anything.

### The loop

Frames are kept alive once loaded and shown by flipping opacity, so playback is
a compositor operation rather than a teardown and rebuild of a tile layer —
that rebuild was what made it stutter. A second pass through the loop runs at a
measured 628 ms per frame with ±6 ms of variance and fetches nothing at all.

The catch, and the reason this isn't just "preload everything": a tile layer
that's on the map still requests tiles when the view moves, even at zero
opacity. Thirteen cached frames would mean thirteen frames' worth of traffic
every time you pan. So `map:viewchange` fires on `movestart`/`zoomstart` —
before the map asks anyone for tiles — and drops every cached frame but the one
on screen. Panning costs one frame, not thirteen, and the timeline's cost
readout goes back to telling you what refilling the loop would cost.

The other catch is the price. Thirteen frames at the worst-case tile weight is
**over 4 MB** from a single press of `Space` — most of a monthly allowance, on
the sort of connection this app exists for. So the loop has a length: last 4
frames (the default), last 8, or every frame the feed offers. Four frames is
about 1 MB and still shows you which way the line is moving. The scrubber always
reaches every frame regardless, because scrubbing costs one frame at a time.

### Measure distance / area

`D` (or **Measure distance / area** under *Playback and motion*): click points
on the map to get the great-circle distance along them. Enter closes a polygon
of three or more points and shows its perimeter and area, Backspace undoes the
last point, Esc cancels. Imperial shows mi / sq mi (ft under 0.1 mi); metric
shows km / km² (m under 1 km), following the app-wide units choice. Starting
it cancels location picking or storm-motion measuring, and vice versa. It
costs nothing: no network.

### Storm motion

`M`, then click a cell, step a frame or two, and click the same cell again. The
app measures the two points against the two composite-generation timestamps and reports approximate speed,
heading, and when it reaches you, as a clock time and as minutes from now (not
from the frame you clicked) — with the track and the projection drawn on the map. It costs nothing: both frames are already loaded and already
paid for.

It refuses rather than guesses. Two clicks on the same frame, or within 1.5 km of
each other, produce an explanation instead of a number. If the cell is heading
somewhere else it says so, and if it passes more than 15 km to the side it gives
the closest approach rather than pretending it arrives. The reading is a
straight-line projection of two points you picked — the app says that too, every
time, because storms turn, grow and die. RainViewer's timestamp is when it
generated the composite, while contributing radar images can be from different
times. The map, caption and motion result now say this explicitly; speed and
arrival timing are estimates, not exact valid-time calculations.

Deliberately manual: automatic cell tracking would mean correlating two upscaled
rendered images and reporting a number nobody could stand behind.

### Severe outlook and storm reports

ALERTS has a **Severe outlook and storm reports** disclosure with two opt-in
buttons from the Storm Prediction Center. Both stay disabled until the map
exists, both are national files (the size does not depend on where you are),
and each press is exactly one download — nothing refreshes by itself.

- **Show outlook (~10 KB)** draws SPC's categorical convective outlook for the
  day you pick (Day 1, 2 or 3): general thunder, marginal, slight, enhanced,
  moderate and high risk, in SPC's own colours, with a small key. The areas sit
  beneath radar and beneath NWS warning polygons, because a forecast outlook is
  not a warning. The status line names the day, when SPC issued it, the period
  it is valid for and when you downloaded it, and says so once it has expired.
  Picking another day withdraws a shown outlook rather than downloading one;
  press the button again for the new day. **Hide outlook** is free.
- **Show today's storm reports (~5–140 KB)** downloads SPC's preliminary
  tornado, wind and hail reports since 12Z (measured 3.8–139 KB across ten
  days, so the button quotes a range). Dots are red for tornado, blue for wind
  and green for hail; hover one for the time (UTC), place, magnitude and the
  report's own remarks. Only reports in the current view are drawn — the 300
  nearest the map centre when there are more — and panning or zooming redraws
  them from what was already downloaded, for free.

Bytes are charged to **SPC** in the DATA panel, and the cost table lists both.
A set cap does not lock you out of a button press (it is a guard against
background drip), but in Metered mode the price on the button says when a
download would go past it.

## Data sources

| What | Where | Notes |
| --- | --- | --- |
| Alerts | `api.weather.gov/alerts/active` | US only; returns HTTP 400 elsewhere. ~2.6 KB. |
| Conditions | `api.weather.gov` points → stations → observations | ~10 KB the first time here (setup ~7.5 KB + observation ~2.5 KB), ~2.5 KB after, up to ~12.5 KB when the 7-day metadata TTL has expired and the station has to be re-resolved. The station's name and elevation come from the same stations response, at no extra cost. A station with no recent observation is not a stale mapping, so it is not re-resolved on every retry. |
| Forecast | `api.weather.gov` `/forecast` | ~1.5 KB, opt-in. The full extended forecast: all 14 day/night periods with NWS's detailed text and chance of precipitation; units follow the panel toggle. |
| Severe outlook | `www.spc.noaa.gov` `dayNotlk_cat.nolyr.geojson` | Opt-in button in ALERTS, ~10 KB per press, Days 1–3. SPC's categorical risk areas in SPC's colours, drawn beneath warning polygons. Never refreshes by itself. |
| Storm reports | `www.spc.noaa.gov` `climo/reports/today.csv` | Opt-in button in ALERTS. 3.8–139 KB measured across ten days, so the button quotes a range. Today's preliminary tornado/wind/hail reports; only those in view are drawn (nearest 300), redrawn from memory when the map settles. |
| Hourly | `api.weather.gov` `/forecast/hourly` | ~4.7 KB, opt-in; values always include the selected unit. |
| Composite | RainViewer mosaic | Worldwide. Native tiles stop at z7; upscaled above that. Panning or zooming holds the layer and quotes the new view above the **ask above** threshold. |
| Site / velocity | Iowa Environmental Mesonet RIDGE | US NEXRAD only, single site, current scan only. Tiles come straight from IEM; the ~150 B scan-time metadata goes through `serve.py`, which forwards IEM's clock (IEM does not expose it to browsers). Without `serve.py` the app refuses the imagery rather than trust the device clock. |
| Satellite | NASA GIBS `wmts/epsg3857/best`, GOES-East/West ABI | Band 2 visible native to z7, band 13 infrared to z6. Freshness is one HEAD per probe: headers only, no body. Measured tiles 14–97 KB depending on band, zoom and cloud. |
| Basemap | OpenFreeMap / OpenMapTiles vectors | Free public instance, no key or registration; local label-free dark style capped at source z8 and overzoomed to bound hotspot use. Bought one view at a time: cheap views load silently, wide views get an on-map priced choice, and one switch turns it off entirely. The `js/mapgl.js` adapter drives source zoom one below the displayed zoom; 2026-08-26 browser-compressed samples ranged from 115–536 KB at source z3 and about 49–155 KB over populated source-z8 samples. |
| Town names | US Census Bureau 2024 Gazetteer, shipped in `data/` (public domain) | Opt-in, zoom ≥ 11 only. Reads the same offline places index as city/ZIP search below — a synchronous local lookup, no network per pan/zoom. If the index isn't downloaded yet, a Download button shows its exact size before fetching anything. |
| Place search / naming | Configured Nominatim proxy | ~0.5 KB search / ~1 KB reverse. Explicit, cached, one 1.2 s in-document queue; reverse sends precise coordinates. Direct public Nominatim traffic is always disabled. |
| City/ZIP search (no proxy needed) | US Census Bureau 2024 Gazetteer, shipped in `data/` (public domain) | Two independent one-time downloads, priced and confirmed before either fetches: `data/gazetteer-places-2024.txt` (places + population, ≈932.8 KB) and `data/gazetteer-zips-2024.txt` (ZIP code areas, ≈633.5 KB). Kept in Cache Storage after the first download so it never re-fetches, and is shared with town names above. Needs `run.cmd`/`serve.py` — `file://` is unsupported (#22). Street addresses still need a configured Nominatim proxy. Refresh yearly with `scripts/build-gazetteer.py`. |

### Provider and distribution limits

The map carries always-visible linked attribution for OpenFreeMap, OpenMapTiles,
OpenStreetMap/ODbL, RainViewer, IEM/NWS and NASA GIBS/NOAA GOES. The vendored MapLibre GL
license is retained under `vendor/` (Leaflet and the Leaflet-MapLibre binding were removed in #22).

The project is intentionally personal, educational and low-volume, matching the
free RainViewer API's stated scope, and carries its required visible linked
credit. Any future commercial or high-volume distribution must obtain terms
from RainViewer or use a replacement source.
Public Nominatim requires identification, caching and an aggregate maximum of
one request per second. The app therefore never calls the public endpoint
directly. A served deployment must expose a compliant reverse proxy at a
**same-origin, non-root path** (for example `/nominatim`) and store that path with
`localStorage.setItem('wxscope.geocoderEndpoint', JSON.stringify('/nominatim'))`
in the served app's developer console. A deployment may instead define
`window.WX_NOMINATIM_ENDPOINT` in a same-origin external configuration script.
The shipped CSP intentionally rejects configured
cross-origin proxy hosts; `serve.py` already permits same-origin paths via
`connect-src 'self'`. (Before #22, an unsupported `file://` document could use
an explicit identifying HTTPS proxy URL instead, having no same-origin server
path; that mode is gone.) The proxy operator—not
the browser app—must provide upstream identification, shared throttling and
repeat caching.

NASA GIBS imposes no key or registration and asks for acknowledgement, which the
map attribution and the sidebar footer both carry. The underlying GOES ABI
imagery is NOAA's and is public domain. GIBS does ask clients not to hammer it:
this app makes typically 2 and at most 8 small HEAD probes per load or poll (the
stated-time probe plus up to seven walk-back steps), draws tiles only for the
current view, and never polls in a background tab.

NWS also documents an application-identifying User-Agent requirement, but web
pages cannot set that forbidden header. Direct browser access preserves the
copy-and-open/hotspot architecture and is the owner's accepted choice for this
low-volume personal project. A proxy is deliberately not part of this build; a
future distribution requiring strict application identity would have to revisit
that portability tradeoff. See [docs/archive/AUDIT.md](docs/archive/AUDIT.md).

### A trap in the NWS conditions chain

Reaching an observation takes three hops, and the middle one is a bear trap: the
gridpoint's station list is **43 KB** of GeoJSON describing 56 stations when all
you want is the nearest. `?limit=1` returns the same first entry in 2.5 KB — a
17x saving, and it is the difference between conditions being affordable here
and not. Both setup hops are cached in localStorage per location for seven days.
A station/forecast 404 or 410 invalidates and re-resolves the mapping; the UI
quotes that higher retry ceiling before the action.

That same `/points` response carries the location's IANA time zone, which is the
only free way this app can know it — so every clock in the interface reads in the
weather's zone rather than the browser's, and says which zone that is when it
differs from yours. Watching a storm two zones away, "until 4:15 PM" meaning
4:15 *there* is not a nicety. The sunrise and sunset below print in that zone
too.

### The one thing in CONDITIONS that costs nothing

Sunrise, sunset and how much light is left are computed from your coordinates
and the clock — no request, no cache, no cap. They appear the moment a location
is set, before you have paid for a single observation, and they keep working
with the network down.

They earn the space twice. Sunset is a real planning fact during severe weather:
a storm arriving after dark is a different problem from the same storm at 3pm.
The GOES overlay needs the same answer because the visible band is genuinely
black after dark; its status can say that immediately and point to infrared.

Inside the polar circles the sun may not cross the horizon at all, so the line
says which case it is rather than printing a time that does not exist.

### Three traps in the IEM feed

Worth knowing before you touch `radar.js`:

1. **Site ids drop the country prefix.** IEM wants `TLX`, not `KTLX`
   (`WX.nexrad.iemId`). Ask for an id it doesn't know and it returns a
   **transparent tile**, not a 404 — so the map looks like clear skies.
2. **The legacy product codes are frozen, not dead.** `N0U` (base velocity) and
   `N0Q` (base reflectivity) still serve images; `TBW/N0U_0.png` was last
   modified in September 2022 and renders a perfectly convincing picture of that
   day's weather. Live products are `N0B` (base reflectivity) and `N0S`
   (storm-relative velocity).
3. **The `_0` suffix is not an index into history.** It looks like one, and the
   obvious next step is a velocity loop. There isn't one to build: `N0S_1.json`
   is a 404 and the `ridge::TLX-N0S-1` tile comes back *byte-identical* to `-0`
   — the same current scan under a different name, which is exactly the kind of
   plausible-but-wrong this feed specialises in. Single-site products are one
   scan, always, and the timeline is disabled for them on purpose.

Because of the first two, a single-site product is never drawn without a
timestamp from the source's metadata JSON, and never drawn if that timestamp is
more than an hour old. That hour must be measured against the *source's* clock,
not your computer's — a machine an hour slow would otherwise accept and draw a
two-hour-old scan. HTTP `Date` is not CORS-safelisted and IEM does not expose
it, so `serve.py` fetches the metadata and forwards IEM's `Date` in a header
the page can read (`X-Upstream-Date`), never its own clock. Without that header
the app stops after the first metadata probe and refuses the imagery. With it,
implausibly future or old scans are still refused outright.

If the nearest site isn't publishing, the resolver walks out to the next one (up
to three probes) before giving up and telling you nothing is available. Empty is
better than plausible-and-wrong. But "the source says there is nothing" and "the
source did not answer" are different sentences, and the app says which: a
connection or server failure stops after one probe, backs the poll off, and
leaves the last confirmed scan on screen marked UNCONFIRMED with its own age
still running, until it ages past the hour like any other.

`KCRI` is deliberately absent from the site table: it's the Radar Operations
Center's research testbed at Norman, carried by no public product feed, and it
sits 26km from downtown Oklahoma City — close enough to win "nearest site" for
the entire metro.

## Alerts that age

An alert is a thing with an end time, and this app is built to be left open on a
bad connection — so the list ages itself on screen, every 30 seconds, without
asking the network. Each alert carries a live countdown; when it runs out it
greys, marks itself ENDED, stops counting toward the badge and the tab title,
releases the on-map banner, and is dropped from the polygons drawn on the map.
The radar has always refused to show a picture without its age. This is the same
rule applied to the text.

A check that fails is not a check that found nothing. If the last good answer is
still defensible it stays on screen, but *everything* moves with it — the list,
the badge, the tab title, the on-map banner, the polygons and the copied summary
all say unconfirmed and all date themselves from when that answer was confirmed,
never from the attempt that just failed. If there is nothing defensible left,
they clear together rather than letting one of them keep speaking.

Screen readers get their own announcement of that, separate from what is on
screen. The visible countdowns tick every 30 seconds; announcing on every tick
meant a tornado warning interrupting twice a minute for hours, so announcements
fire only when the alerts themselves, their severity, their emergency tags or
their confirmation state change. If a Tornado Warning becomes a Tornado
Emergency, both the list and the urgent announcement include the new tag.

The same discipline applies to the buttons that spend money. Checking the
watchlist, loading the forecast and loading the hourly strip each say that they
started and then report their result — a count, or the reason it failed — so
that an action you paid for is never answered only in pixels. They announce from
the button press and nowhere else, which is what keeps the ticking content in
those same panels quiet.

The panel also shows what was already in the payload and previously discarded:
the counties and zones the alert covers (`areaDesc`), its onset if it hasn't
started yet, and its urgency and certainty. None of that costs a byte more, and
the county list in particular answers "does this cover me" without loading a
single map tile.

**Watchlist.** The place you actually want to know about is often somewhere you
are not. The watchlist checks your saved places in one go — priced up front at
~2.6 KB each — and reports what is active at each without moving your location,
your alert list, your cache or your map. It is read-only by construction and
one-off by design: nothing is tracked in the background.

Each place prints in its own time zone once that zone is known. It is learned
for free — `api.weather.gov`'s `/points` response carries it, and it is recorded
on the saved place while you are standing there — never bought: a watchlist that
spent a request per place to pretty-print a timestamp would be exactly the silent
spending this app refuses. Until a place has one, its times follow the active
location and the details dialog says so. Every stamp names its zone either way.

## Keeping the data down

**Metered or unmetered.** The app starts **Unmetered**: it loads alerts,
conditions and radar as soon as you pick a place, never asks before wide views,
and leaves price tags off the buttons. On a metered line, click **Unmetered**
in the top bar to switch to **Metered**, which turns on everything this section
describes. Usage is counted in the DATA panel either way, and a data cap you
set always stops everything.

This is the constraint the whole app is built around, so it shows up in ten
places:

1. **Weather imagery is opt-in.** The map, warning polygons and location pin
   stay available after a location is chosen, but neither radar nor GOES loads
   until its own control is enabled. Hiding radar does not destroy the map or
   the independent GOES overlay. Each layer quotes its own tile cost.
1. **So is the basemap, view by view.** Panning and zooming are gestures rather
   than buttons, and for a long time they were the one thing here that spent
   without quoting a price — and the only source that ignored the cap outright.
   The street basemap is now a snapshot bought for one view: move the map and it
   is dropped, a close-in view is bought back automatically because it is a few
   tiles, and anything expensive waits behind an on-map button that names the
   price. The refused state has its own patterned surface and explanation, so a
   zero-network choice cannot be mistaken for a failed black renderer.

   The renderer uses 512px vector tiles and the `js/mapgl.js` adapter drives
   MapLibre at `displayed zoom - 1`: displayed z4 fetches broad source-z3
   tiles, displayed z8 fetches source z7, and source-z8 overzoom begins after
   displayed z9. The
   quote, DATA panel and meter all use that same contract. Re-sampling the live
   2026-08-23 planet build on 2026-08-26 found 115–536 KB source-z3 tiles across
   cities and ocean, so a flat z8 average materially undercounted the broadest
   views. Per-zoom cautious averages and ceilings now replace it. The threshold
   also scales with what is left under your cap, so a nearly exhausted cap asks
   about views it would otherwise wave through. If you would rather not have it
   at all, one switch turns the basemap off and radar, warnings, town names and
   your location marker carry on without it.
1. **And so is the weather imagery.** For a while the basemap was the only layer
   that asked. Radar and GOES kept buying the new view on the gesture itself:
   measured over Oklahoma City in a 1366×768 window, one zoom-out level at z7
   spent about 449 KB of radar tiles and 625 KB of satellite tiles with nothing
   shown first. They go through the same gate now. Move the map and whatever
   imagery is showing is held where it is; a close-in view is released
   immediately, and anything above the threshold waits behind an on-map button
   naming the combined price for every layer that would spend. Imagery you ask
   for while that button is showing — the next radar frame, a product or band
   switch, a scheduled update — waits behind it too, and says "paused for this
   view" rather than loading or failing.

   The quote includes the part that is easy to miss. Zooming out does not refill
   the radar loop — the *next* press of Play does, re-fetching every frame at
   the new zoom, which measured 2–3× the still frame. So the notice says what
   the loop will cost as well, rather than quoting only the picture in front of
   you. The threshold lives in the DATA panel as **ask above**, defaults to
   384 KB so ordinary panning is never interrupted, offers "never ask" if you
   are not metered, and — like the basemap — never lets a gesture spend more
   than a tenth of what is left under a cap.

   When the composite is what makes a view expensive, the notice offers a third
   answer beside paying and not looking: **load smaller radar tiles**, priced in
   combination with everything else the view would buy. Taking it turns the data
   saver on and keeps it on. It is only ever offered — the sharp imagery stays
   the default for anyone who ignores it.
2. **Prices on everything, before you pay them.** The Layers menu quotes
   GOES before its switch is enabled; the DATA panel keeps separate radar and
   GOES rows plus the combined cost of moving the active map layers, filling
   the loop, each new radar scan, reading conditions and checking the watchlist.
   The timeline shows the
   loop price next to the play button, switching to a green "loop cached" once
   it's free. All of it recalculates on resize, zoom, pan and product switch.

   The figures come from `renderCosts` in `radar.js`, and two things have to be
   right for them to mean anything. `maxNativeZoom`: RainViewer's pyramid stops
   at zoom 7, so past that a *single* radar tile is stretched across the whole
   window — counting screen tiles overstates radar cost by more than 10x. And
   the per-tile weight has to be for the tile size actually requested. The
   composite is 512px by default — measured 84-92 KB over active weather
   against 27 KB for the 256px equivalent, so quoting a 256px figure for it
   would understate a stormy view fourfold. Turning on the data saver switches
   the ceiling, the meter's average and the learned measurement together, so
   neither size is ever priced at the other's weight. They are worst cases, so
   reality comes in under them.
3. **An honest estimated data meter.** None of these APIs sends
   `Timing-Allow-Origin`, so resource timing reports `transferSize: 0` and the
   obvious measurement — `arrayBuffer().byteLength` — gives the *decompressed*
   size. For a gzipped NWS response that is 13,140 bytes against 2,473 actually
   transferred, a 5.3x overcount that trips your cap on bytes you never spent.
   `Content-Length` is CORS-safelisted and therefore readable, so it is used
   whenever the server sends one; only chunked responses fall back to a
   compression estimate. Browser privacy also hides whether HTTP cache supplied
   a cross-origin response, so `≈` marks totals that cannot be proven as wire
   bytes. Tiles without observable transfer size use per-source averages.
   Redisplaying a tile the browser already has costs nothing and is counted as
   nothing — but that is a statement about one request, not a permanent licence.
   If the same tile is later reported as a genuine transfer, it is charged
   again, because browser caches do not promise to keep anything forever and a
   cap that assumed otherwise would undercount exactly the traffic it bounds.

   Note that those tile averages and the worst-case weights in `radar.js`
   deliberately differ — one answers "what has this cost", the other "what could
   this cost".
4. **Spend broken down by source.** The DATA panel names who took the money:
   `basemap ≈1.7 MB · IEM ≈600 KB · NWS 12 KB`. Which feature is expensive
   is otherwise guesswork.
5. **Totals that survive reloads and multiple tabs.** Session, today and this
   month. The first two
   were one number that reset every time you opened the app, which meant the cap
   measured against it reset too — a guard that forgets is not a guard. Today and
   this month persist as additive per-document ledger records. Every tab sums the
   current epoch, observes peer storage changes, and shares the cap state; Web
   Locks compact records without lost updates, while browsers without Locks keep
   one cumulative owner record per document. Totals flush on page hide/close and
   roll over on their own, including for a window left open past midnight.
6. **A cap, on the session or on today.** Optional, in the DATA panel. Crossing
   it stops every recurring fetch (including town-label requests), unticks the poll boxes and says so — naming
   which scope tripped and how it clears. Manual actions still work: it's a guard
   against a silent drip, not a lockout. Coming back under it restarts exactly
   what was running, and claims only what actually restarted. A daily cap also
   schedules its own midnight re-evaluation, so it clears without a fetch.
7. **Optionally, real tile sizes instead of averages.** The tile servers will
   tell you the true size when `Content-Length` is readable. RainViewer sends
   it, but only if the tile is asked for a second time; OpenFreeMap vectors and
   IEM remain estimates when browser timing hides the encoded size. An
   `<img>` request and a `fetch()` request are not guaranteed to share a cache
   entry. That is a real, if small and bounded, cost — and since it is real, each
   probe is charged to the totals as an estimate rather than quietly excluded
   from the accounting the opt-in exists to protect. What the sample costs is
   kept separate from the sample itself. So it is a checkbox that is off by
   default, it stops after three samples per source, the result persists
   forever, and the label says what it may cost. IEM sends no `Content-Length` at
   all, so it stays on the estimate and the panel says so.
8. **Polls that fetch metadata, not pictures — and that adapt.** The radar poll
   pulls a ~1 KB frame list and only requests tiles when the underlying scan
   actually changed. While a Severe-or-worse alert is active, both pollers
   tighten (radar to 60 s, alerts to 3 minutes) and say why in the panel; they
   never loosen past what you asked for. A failing poll backs off, doubling up to
   8x rather than hammering a dead connection every interval forever, and the
   panel reports that too. Everything recurring runs through `WX.Poller`, which
   skips ticks while the window is in the background and catches up once on
   return.
9. **Tiles only when the view settles, and a cached shell.** Every tile layer
   sets `updateWhenIdle` / `updateWhenZooming: false`, so dragging across the map
   fetches the destination rather than every position along the way. The service
   worker answers shell requests purely from cache — no background revalidation,
   which used to mean 18 conditional requests per launch that the meter couldn't
   even see.

The service worker caches **only** the shell, and only after the user chooses the
priced offline-copy action. Worker registration itself fetches no shell assets.
Publication is atomic: one failed response or cache write removes the new partial
destination and leaves the previous complete cache byte-for-byte intact. Cache
names include the registration scope and build, and cleanup touches only older
generations owned by that scope; an older worker cannot delete a newer build or
a sibling deployment's cache. One durable operation id/reservation follows an
install across retries or reloads, so joining a slow worker flight cannot charge
the ~2.5 MB reservation twice. “Offline shell ready” appears only after the active
worker verifies every shell entry. Update reload is exposed only after the new
worker controls the page, followed by another readiness verification. Radar tiles and alert payloads are
never cached there — a weather app serving yesterday's data out of a service
worker is worse than one that admits it's offline. Alerts do get a deliberate
6-hour localStorage cache, shown with its age attached and with every countdown
still running, so a failed check falls back to the last known picture instead of
an error.

## Working on it

**If you are about to change code, read the [handoff docs](docs/handoff/README.md)
first.** They cover the invariants that keep this correct (especially the rule
about re-checking state after every `await`), the traps in each upstream feed,
and the list of bugs already fixed so they don't come back.

Bugs, ideas and remaining manual checks are tracked as GitHub issues. The
historical audit and fix records (A–K series, Q usability work, verification
evidence and provider-owner decisions) are archived in
[docs/archive/](docs/archive/).

Serve with `serve.py` (which `run.cmd` and `launch.json` both use), not
`python -m http.server`. It sends `Cache-Control: no-cache`, a restricted CSP,
and a SHA-256 content `ETag`. `If-None-Match` is authoritative, so bytes changed
twice within one filesystem timestamp cannot be validated as unchanged.
`no-cache` means "revalidate", not "don't store": unchanged files still return
a small 304. Argument parsing happens only in `main()`, and `--open-browser`
opens the page only after the server has bound successfully.

The service worker also serves an opted-in shell cache-first, so the page can be
older than the server. Explicit shell copying uses `cache: 'reload'`, so a new
shell build cannot bake in a stale file. The app waits for `controllerchange`
before offering/performing the update reload, then verifies the controlling
worker's shell state. Bump `SHELL_BUILD` in `sw.js` when you ship shell changes.

Open `selftest.html` (served, not over `file://`) for deterministic checks:
pure functions, high-risk cap/race/unit/clock regressions, accessibility
semantics, and whether every `$('…')` in the JS resolves against the real
markup. Run `tests/verify.ps1` for syntax plus UI boot, fake-clock lifecycle,
service-worker, offline-shell budget, cross-tab/occurrence accounting, fetch-body
lifetime, location races, conditions ownership, map schema/cap behavior, radar
lifecycle/tile health and HTTP-server tests. In particular, the D-series
regressions live in `alerts-regression`, `location-races`,
`conditions-state-ownership`, `cross-tab-accounting`, `fetch-body-lifetime`,
`mapview-safety`, `radar-lifecycle`, `ui-service-worker` and the expanded
service-worker/server harnesses. The shell-budget check prints the measured shell size and how
much headroom is left under the figure the offline-copy button quotes, so a
vendor or icon update cannot quietly erode it. These touch no upstream weather service. They are not a substitute for
testing against the live app — the interesting failures here are all third-party
feed behaviour — but it catches the class of mistake that used to need a careful
read of eight files.

Two Playwright suites drive a real Chromium/Edge against `serve.py 8781`; they
are outside `verify.ps1` because they need a browser:

```bash
python serve.py 8781
node tests/ux-browser.test.js
node tests/accounting-browser.test.js
```

`ux-browser` fulfils every provider request with a fixture and checks the user
flows and desktop layouts (1280×720 down to 320×256), writing screenshots and
`report.json` to `.work-backlog/ux-browser/`. `accounting-browser` uses two real
tabs and a real service worker against the local server only: shared usage and
cap events, rollover, and one offline-copy install billed once and reloaded
offline. Both look for `playwright` on the module path, then in the bundled
Codex runtime, and use `WX_BROWSER_BIN` or a local Chrome/Edge.

To wipe the slate completely:

```js
navigator.serviceWorker.getRegistrations().then(r => r.forEach(x => x.unregister()))
```

## Why not a native app

The app is a map, a handful of HTTP fetches, and some text. Nothing here needs
platform APIs — geolocation, fullscreen, install-as-desktop-app, offline caching
and desktop notifications are all available to a PWA, and the notification
checkbox in the ALERTS panel uses the last of those. Going native would mean a
toolchain, a signing certificate and an installer, and it would cost the property
that matters most: a single folder you can copy to a machine and open with no
install at all.

The one genuine gap is **alerting while the app is closed** — a PWA can't wake
itself. If that becomes a requirement, the honest answer is a small background
service that owns a push subscription, not a rewrite of this.

## Possible next steps

- **Lightning.** Genuinely useful next to reflectivity, and the obvious gap in
  what's on the map. No free tile source found so far that permits this use.
- **A second opinion on the composite.** RainViewer is a single point of failure
  for the only product with history. A fallback mosaic would need the same
  timestamp-and-staleness treatment before it went anywhere near the map.
- **Warned-area filtering in the watchlist.** Severity filtering is in; filtering
  by *which part* of a place is warned is not. A row still reports an alert that
  covers one corner of the county the same as one overhead.

- **A light theme.** The palette is now tokenised in one `:root` block, so this
  is a second set of values rather than a rewrite — but every contrast figure
  above would need re-measuring, not assuming.
- **Charging failed tiles honestly.** Resource Timing cannot see an HTTP status,
  so a 404 tile is metered as a whole tile from any source. The satellite walk
  back sidesteps it with HEADs, but during an outage the meter still overstates
  what an all-erroring layer cost. The `js/mapgl.js` adapter knows which tiles
  failed (per-tile `tileerror`); the occurrence ledger would need to accept
  that as evidence.
Deliberately not done: a velocity loop (the source publishes no history — see
the third IEM trap), a bundler, and any phone layout.
