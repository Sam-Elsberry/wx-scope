> **Archived 2026-09-15 — no longer maintained.** Open work moved to GitHub issues (the open K01–K11 findings became issues #1–#11). The handoff docs moved from `HANDOFF.md` to [`docs/handoff/`](../handoff/README.md). Read this file only when an issue points here; line numbers and statuses below are historical.

# WX-SCOPE audit — 2026-08-12

This is the item-by-item remediation record from a full source and browser
audit. Each finding keeps its original evidence and requested fix, preceded by
its verified 2026-08-12 status. The project invariants in `HANDOFF.md` still
take precedence, especially the rules about post-`await` state checks, visible
data costs, and never presenting stale weather as current.

## Severity

- **P1** — can silently spend data, defeat a safety control, show a misleading
  weather state, miss a severe-weather transition, or prevent lawful/reliable
  distribution. Fix before calling the app production-ready.
- **P2** — confirmed correctness, resilience, accessibility, or maintainability
  defect with a narrower trigger.
- **P3** — packaging or quality issue that should be fixed but does not normally
  corrupt the weather picture.

## P1 — fix first

### A01. A persisted daily cap is bypassed after reload, and cannot clear itself at midnight

**Status (2026-08-12 remediation): FIXED.** Cap listeners now precede the first
evaluation, saved polling waits for `data:ready`, local midnight re-evaluates the
daily total, and exact paused preferences resume on `data:uncap`.
`tests/core-lifecycle.test.js` deterministically passed reload-over-cap and
midnight-un-cap cases.

**Where:** `js/core.js` (`renderMeter`, `initCore`, `scheduleMidnight`),
`js/ui.js` (`onCapReached`, `onCapCleared`, `boot`), and alert polling setup.

`WX.initCore()` calls `renderMeter()` before `ui.js` subscribes to `data:cap`.
On a reload where the stored daily total is already over the cap, the event is
therefore lost. `alerts.initUI()` subsequently restores and starts the saved
poller. Browser reproduction: a stored total of 2.11 MB against a 2 MB daily
cap reloaded with `usageToday` visibly `over`, but alert polling was checked and
running and the cap note reverted to its idle text.

The same cap also does not actually clear at midnight as promised. Crossing the
cap stops every poller, so nothing calls `bumpUsage()`/`rolled()` at midnight;
even a later render has no branch that clears `capHit` merely because the rolled
total is now below the threshold.

**Fix:** establish cap listeners before the first cap evaluation, restore poller
preferences only after cap state is known, and schedule the next local-midnight
rollover (or otherwise re-evaluate and emit `data:uncap` without requiring a
network action). Add reload-over-cap and midnight-rollover tests.

### A02. Switching products while the radar is opening leaves a loaded, blank radar

**Status (2026-08-12 remediation): FIXED.** Opening now settles the newest
`loadGen` selection before committing `open`; switch catches/finally blocks are
generation guarded. The 50 ms live race finished with SITE selected, a matching
KTLX caption, visible 5-minute age and IEM tiles, with no console errors.

**Where:** `js/radar.js` (`openRadar`, `switchProduct`, `settleSelection`).

`switchProduct()` sees `open === false` during `openRadar()` and only records the
new preference. It does not invalidate or replace the in-flight opening load.
The original composite loader then reaches `showFrame()`, which declines to draw
because the selected product is now SITE, and `openRadar()` still commits
`open = true`.

Browser reproduction: click **load radar**, immediately click **SITE**. The map
controls and **unload** button appear and basemap tiles download, but there is no
radar layer; SITE is selected, the product tag still says `reflectivity`, the
caption says `radar off`, and the frame-age readout is hidden. This is exactly
the layer/caption/product disagreement forbidden by `HANDOFF.md` §5.2.

**Fix:** make opening part of the load-generation state machine. A product
change during opening must invalidate the old ticket and load the newly selected
product before `open` can commit. Add the 80 ms forced-race case to the test
matrix.

### A03. A fresh profile defaults to the most expensive loop, not four frames

**Status (2026-08-12 remediation): FIXED.** Missing/invalid storage now means
four; an explicitly saved `0` still means all frames. Clean-origin browser and
self-test both reported `4`.

**Where:** `js/radar.js` (`savedLoopLen`, `loopLen`, `initUI`) and the
`loopLenSelect` options in `index.html`.

The markup selects “last 4 frames,” and `README.md` says four is the default,
but JavaScript reads a missing `loopFrames` preference as `0` and overwrites the
select with “every frame.” In the audited window the advertised first loop cost
was about **4.22 MB** (12 unloaded frames) instead of the intended four-frame
budget.

**Fix:** use `4` as the missing-storage default, migrate an old value only when
it was explicitly saved, and add a clean-profile preference test.

### A04. Disabled buttons do not prevent duplicate paid requests from keyboard shortcuts

**Status (2026-08-12 remediation): FIXED.** Alert, observation, forecast and
hourly public actions use `WX.singleFlight`. Deterministic repeated-call coverage
shares one promise; three live W and A presses completed one serialized action
per feature and returned both controls to enabled.

**Where:** `js/core.js` (`singleFlight`), `js/ui.js` shortcut dispatch,
`js/alerts.js` alert loading, and `js/conditions.js` observation loading.

The A and W shortcuts call `load()`/`refresh()` directly. Those functions disable
their buttons but have no in-flight guard, so key repeat or three quick presses
launches three concurrent requests. A live three-W test increased the API meter
by 2.9 KB; the disabled **read** button did not serialize the work. The same
pattern exists for alerts.

**Fix:** add module-level in-flight guards (or share one promise) inside the
public async functions; UI disabled state is not a concurrency primitive. Test
button, keyboard, and poll/manual overlap.

### A05. Up to two seconds of usage disappears when the app closes

**Status (2026-08-12 remediation): FIXED.** Already-computed usage flushes on
`pagehide` and hidden visibility. The core lifecycle harness passed immediate
pagehide and hidden flushes while ordinary writes remained batched.

**Where:** `js/core.js` (`persistUsage`, `flushUsage`, page lifecycle hooks).

Daily and monthly totals are persisted by a delayed timer. There is no
`pagehide`/visibility flush, so closing or reloading during that window loses the
last burst—potentially a full set of radar tiles. A cap cannot be trusted if the
counter beneath it can under-report normal use.

**Fix:** keep the batching, but synchronously flush the already-computed totals
to `localStorage` on `pagehide` and before a document becomes hidden. Test an
immediate reload after a tile burst.

### A06. Cached state cannot serve as the baseline for new-alert detection

**Status (2026-08-12 remediation): FIXED.** A valid cached snapshot and the
persisted seen-id tail establish a baseline; true first-ever checks retain the
no-flood behavior. Deterministic `old` cache followed by `old,new` detected only
`new`.

**Where:** `js/alerts.js` (`readCache`, `markNew`, cached boot setup).

`everChecked` remains false after rendering a valid cache. The first successful
network check of every session therefore marks every returned id as seen and
returns no new alerts—even when an alert appeared after the cached snapshot.
The persisted `seenAlertIds` set is also ignored on that first check. This can
suppress the “NEW” badge and desktop notification for a newly issued severe
alert immediately after restarting the app.

**Fix:** distinguish “no baseline exists” from “a cached/persisted baseline was
loaded.” Compare the first fresh response with the cached ids (and the persisted
tail), while retaining the intentional no-flood behavior for a true first-ever
check. Add a cached-old-id plus fresh-new-id test.

### A07. Location setting can spend data silently and does not meet Nominatim policy

**Status (2026-08-12 remediation): FIXED for supported deployments.** Location
changes never reverse-geocode automatically. Naming is a separate ~1 KB button
with precise-location disclosure; forward/reverse share a 1.2-second queue and
60-entry cache. Public Nominatim is disabled under `file://`; deployments may
configure an identifying proxy. Browser verification set manual coordinates at
0.0 KB and exposed the naming button without a request.

**Where:** `js/location.js` (`geocoderAllowed`, `apply`, `reverseLookup`,
geocode queue/cache) and the DATA accounting wrappers in `js/core.js`.

GPS, map-pin, and manual-coordinate actions automatically send the precise
coordinates to Nominatim for reverse geocoding. There is no quoted cost, DATA
row, separate consent, or cache. A restored unnamed location can trigger the
same request during plain page load. Browser reproduction: setting manual
coordinates spent 0.3 KB before any weather action.

Only forward search is rate-limited; repeated manual sets can issue concurrent
reverse requests faster than the public service's absolute one-request-per-second
limit. Repeating the same coordinate is not cached. `file://` mode also cannot
provide an application-identifying HTTP Referer or custom User-Agent.

The current public policy requires at most 1 request/second, an identifying
Referer/User-Agent, visible attribution, and cached repeat results:
<https://operations.osmfoundation.org/policies/nominatim/>.

**Fix:** make naming explicitly opt-in and priced, use one shared queue/rate
limiter for forward and reverse calls, cache coordinate/query results, display
proper attribution, and use a configurable compliant endpoint/proxy for builds
that cannot identify themselves. Document the precise-location disclosure.

### A08. Provider attribution and usage terms are not satisfied

**Status (2026-08-12 remediation): FIXED.** Always-visible linked OpenFreeMap,
OpenMapTiles, OSM/ODbL, RainViewer and IEM/NWS credit is present. Leaflet,
MapLibre GL and the Leaflet binding licenses are retained under `vendor/`.
Official policies were rechecked on 2026-08-12.
The owner confirmed this is a personal, educational, low-volume project, which
fits RainViewer's stated free-use scope. Any later commercial/high-volume fork
must obtain terms or replace it. CARTO was replaced with OpenFreeMap's keyless,
registration-free vector service and a local label-free dark style.

**Where:** `js/mapview.js`, `index.html`, `vendor/maplibre-*`, distribution docs.

The map deliberately sets `attributionControl: false`. The footer contains plain
provider names, but no license notice or links:

- OpenStreetMap requires a displayed attribution notice and an ODbL link:
  <https://www.openstreetmap.org/copyright>.
- CARTO's own raster example specifies linked OpenStreetMap and CARTO
  attribution, and current CARTO terms need to be checked for the intended use:
  <https://github.com/CartoDB/basemap-styles> and
  <https://docs.carto.com/faqs/carto-basemaps>.
- RainViewer currently requires visible linked credit and limits its free API to
  personal, educational, and small-scale community use:
  <https://www.rainviewer.com/api.html>.

The app also vendors Leaflet 1.9.4 without a copy of its BSD-2-Clause license.

**Fix:** restore a compact always-visible attribution surface with the required
links/license notice, add `vendor/leaflet-LICENSE.txt`, and decide/document the
allowed distribution model or replace/license providers before commercial use.

### A09. Composite frame times are presented as exact scan times

**Status (2026-08-12 remediation): FIXED.** Composite UI and summary say
“generation,” the layer explanation states that constituent valid times vary,
and motion output/labels call speed and arrival approximate rather than exact.

**Where:** `js/radar.js` (composite frame captioning, `summary`, storm-motion
measurement) and user-facing storm-motion documentation.

RainViewer documents `frame.time` as the composite map-frame generation time and
warns that a frame can contain source-radar images from different times:
<https://www.rainviewer.com/api/weather-maps-api.html>. WX-SCOPE labels it as a
scan/frame time, calculates age from it, and uses the interval between two such
values as the denominator for storm speed and arrival estimates. The straight-
line disclaimer covers tracking uncertainty, but not timestamp uncertainty.

**Fix:** describe composite timestamps as publication/generation times, state
that constituent radar ages vary, and carry that uncertainty into storm-motion
wording. Do not imply exact speed/ETA precision that the source cannot support;
investigate whether a source with true valid times is required for this feature.

## P2 — correctness and resilience

### A10. Several async paths still commit after their context has changed

**Status (2026-08-12 remediation): FIXED.** Forecast/hourly use coordinate and
meta identity, search/reverse use request sequences, labels use sequence + map +
controller state, and radar refresh/switch guard success/catch/finally. The
browser suite checks all five guard families deterministically.

**Where:** `js/conditions.js` forecast/hourly loaders, `js/location.js` search
and reverse lookup, `js/mapview.js` label loading, and `js/radar.js` refresh and
product-switch continuations.

- Forecast loading captures neither coordinates nor the `meta` object. A result
  from the previous location can write after a move; its error path explicitly
  unhides the old forecast box.
- Forward search has no sequence/query guard, so a slower old search can replace
  newer results once the 1.2 s floor has elapsed.
- Turning town labels off clears the layer but does not abort the active request;
  a late success can render labels and status after the checkbox is off.
- Radar refresh and product-switch `catch`/`finally` blocks are not generation
  guarded, so a superseded failure can rewrite a winner's caption or control
  state.

**Fix:** extend the existing coordinate/load-generation/controller mechanisms to
every mutation, including `catch` and `finally` paths. Add forced slow-success
and slow-failure races.

### A11. Single-site helpers violate the “only openRadar may create the map” invariant

**Status (2026-08-12 remediation): FIXED.** Helpers read `WX.mapview.map` and
bail when absent. Source/self-test find exactly one `WX.mapview.ensure()` call in
`radar.js`, inside `openRadar`.

**Where:** `js/radar.js` (`applySiteFrame`, `showNoSiteData`, `openRadar`);
conflicts with `HANDOFF.md` §5.4.

`applySiteFrame()` and `showNoSiteData()` call `WX.mapview.ensure()`. Current
callers normally establish a map first, but leaving creation in these helpers
allows a future late poll/error path to resurrect the map—the exact zombie-map
bug §5.4 says was fixed.

**Fix:** read `WX.mapview.map`, bail if absent, and keep the sole `ensure()` call
inside `openRadar()`.

### A12. NWS metadata is cached forever even though NWS says it changes

**Status (2026-08-12 remediation): CACHE FIXED; DIRECT-BROWSER CONSTRAINT
ACCEPTED.**
Metadata v3 has a seven-day TTL. Cached station failures and station/forecast/
hourly 404/410 responses invalidate, re-resolve and retry under visible remap
ceilings. NWS still requires an application-identifying User-Agent; browser JS
cannot set that forbidden header while preserving direct `file://` operation.
The owner explicitly chose direct, low-volume browser access because portable
copy-and-open/hotspot use is the purpose of the project and an API proxy would
defeat it. This is an accepted portability constraint, not an open code task.

**Where:** `js/conditions.js` (`readMetaFor`, `resolveMeta`, stale-grid recovery).

The cached station and forecast URLs never expire. NWS documentation says the
office/grid mapping can change and that clients need to refresh `/points`
periodically: <https://www.weather.gov/documentation/services-web-api>.
A station retirement or grid remap can therefore leave a location permanently
broken until storage is manually cleared. The same documentation requires an
application-identifying User-Agent; ordinary browser fetches only identify the
browser, and JavaScript cannot set that forbidden header.

**Fix:** add a measured, documented TTL and invalidate/re-resolve on relevant
404/410 failures. Decide on a compliant proxy/identification strategy without
breaking the intentional `file://` mode silently.

### A13. The self-test hangs instead of reporting a result in the in-app browser

**Status (2026-08-12 remediation): FIXED.** Poller visibility is injected via
`isHidden`; no browser property is redefined, and a top-level rejection handler
always finalizes the tally. Clean-origin browser result: **67 passed**, no
warnings/errors.

**Where:** the Poller group in `selftest.html`, `WX.Poller` in `js/core.js`, and
`HANDOFF.md` §3 and §8.

The suite attempts to redefine `document.hidden`; this browser exposes a
non-redefinable property in the test context. The poller test throws
`TypeError: Cannot redefine property: hidden`, `Promise.all()` never reaches the
tally update, and the page remains `running…`. All tests before that point were
green, including 113 DOM references, but there is no valid final pass/fail.

**Fix:** make hidden-state injection a supported seam in `WX.Poller`, or skip the
hidden-window assertion when the descriptor is not configurable. Add a
top-level rejection handler so the tally can never remain “running.”

### A14. The units toggle converts observations but not forecast products

**Status (2026-08-12 remediation): FIXED.** Forecast/hourly periods remain in
memory, normalize from their source unit, re-render on toggle, and hourly always
prints °F/°C. Deterministic 68°F↔20°C and null-value coverage passes.

**Where:** `js/conditions.js` (`forecastTemp`, `renderForecast`, `renderHourly`,
and the units-toggle handler).

Live reproduction: switching from °F to °C changed the current reading from
66°F to 19°C and converted wind/visibility, while the open forecast remained
59°F/76°F/… unchanged. Hourly values likewise render the feed number without a
unit. A control labeled only °F/°C reads as applying to the whole CONDITIONS
panel.

**Fix:** normalize forecast/hourly values through the same unit helpers, retain
the loaded period data so toggling can re-render, and always print the unit in
the hourly strip.

### A15. The service-worker update is not atomic and reports readiness too early

**Status (2026-08-12 remediation): FIXED.** Non-OK shell responses reject;
installation stages before publish, failed partial caches are removed, cleanup
is restricted to `wx-shell-*`, and readiness follows active-worker shell
verification. Forced CSS 404 preserved `wx-shell-v9` and an unrelated cache and
never called `skipWaiting`.

**Where:** `sw.js` install/activate/message handlers and the service-worker
registration/update flow in `js/ui.js`.

An HTTP error for a shell file resolves the install promise instead of rejecting
it. The partial worker can activate and delete the previous complete cache.
Activation also deletes every other cache on the origin, not only old
`wx-shell-*` caches. Separately, `offline shell ready` appears as soon as
`register()` resolves, before installation/caching has succeeded.

**Fix:** throw on every non-OK shell response, delete only caches with the app's
prefix, and show readiness only after an active worker owns a verified complete
shell. Test one forced 404 while an older cache exists.

### A16. Some external values reach HTML without validation/escaping

**Status (2026-08-12 remediation): FIXED.** Severity is allowlisted; alert text,
geometry, location results, saved entries, NWS URLs/stations, composite host/
paths/times, and forecast/hourly numbers are validated or escaped before use.

**Where:** `js/alerts.js` alert/watchlist rendering and `js/conditions.js`
forecast/hourly rendering.

Alert `severity` is interpolated raw into class attributes and text; forecast
temperature and hourly temperature/precipitation values are interpolated raw
into `innerHTML`. The documented schemas constrain these values, but every other
external string is correctly treated as untrusted and a malformed/compromised
upstream response should not become DOM markup.

**Fix:** allowlist severity to the known enum and render numeric values only
after finite-number validation (or build these rows with DOM/textContent).

### A17. Accessibility semantics and contrast need a pass

**Status (2026-08-12 remediation): FIXED.** Symbol controls have `aria-label`,
product/mode state is exposed, map instructions are associated, `--dim` contrast
passes automated 4.5:1 checks on both panels, and compact targets are ≥24 px.
Keyboard `?`/Escape and `[` behavior plus visible attribution were exercised.

**Where:** `index.html`, the color/control rules in `css/wx.css`, and
icon/product/map controls.

- Icon-only controls expose glyphs such as `☰`, `📋`, `◎`, `⟳`, `▶|` as their
  accessible names; `title` is not a reliable replacement for `aria-label`.
- Product buttons communicate selection only with the `.active` class; there is
  no `aria-pressed` or radio-group state.
- `--dim` (`#8a5f00`) is used for important status/cost/help copy at 9–10 px and
  measures about 3.24:1 against the panel background, below WCAG AA for normal
  text. Many compact controls are only 20 px high.
- The interactive map has no concise accessible name/instructions.

**Fix:** label symbol controls, expose toggle/selection state, raise contrast and
minimum target/text sizes, and give the map a useful accessible description.
Verify with keyboard-only use and an automated accessibility scanner.

### A18. API/tile accounting can overcount cached or failed requests

**Status (2026-08-12 remediation): FIXED AS HONEST UNCERTAINTY.** The browser
cannot distinguish an opaque cache hit from hidden transfer, so affected totals
and persisted periods carry `≈`/“estimated”; caps deliberately use that cautious
amount. Aborts without a response add nothing, while HTTP error bodies count as
traffic. Worst-case preflight ceilings remain separate and unchanged.

**Where:** `js/core.js` (`accountingCharge`, `countBody`, `trackedFetch`,
`recordTileTraffic`, resource observer).

For cross-origin resources without Timing-Allow-Origin, a zero transfer size is
indistinguishable from a cache hit or failure. The meter always substitutes a
full average tile cost. API responses are charged from their original
`Content-Length` even when the browser may have satisfied the fetch from HTTP
cache. This conflicts with the UI's “wire bytes” wording and can trip a cap on
estimated bytes that did not cross the network.

**Fix:** label totals as estimates where the browser cannot prove transfer,
avoid claiming cache hits are exact, and test memory-cache, disk-cache, 304,
404, and aborted requests. Do not reduce the pre-flight worst-case ceiling.

## P3 — packaging and quality

### A19. The Windows launcher rejects a valid `py`-only Python installation

**Status (2026-08-12 remediation): FIXED.** `run.cmd` validates `python`, then
`py -3`, and prints the captured interpreter errors if neither is usable. The
audit machine's currently broken WindowsApps registration is now reported as an
access-denied interpreter error instead of falsely saying no launcher exists.

**Where:** interpreter selection and launch flow in `run.cmd`.

The launcher checks only `python`. The audit machine has a registered Python
3.11 installation through `C:\Windows\py.exe`, but no `python` command, so
`run.cmd` reports that Python is not installed.

**Fix:** prefer `python` when usable, fall back to `py -3`, and report the actual
interpreter error if neither can start `serve.py`.

### A20. Automated coverage is too narrow for the app's highest-risk behavior

**Status (2026-08-12 remediation): FIXED WITH LAYERED COVERAGE.**
`selftest.html` has 100 deterministic browser checks, including pure cap state,
async ownership source checks and scoped live-announcement markup.
`tests/core-lifecycle.test.js` uses a fake clock for the real persistence and
midnight scheduler, while `tests/ui-boot.test.js` executes the real `ui.js`
boot sequence and proves cap listeners are attached before `initCore()` stops
restored polling. The service-worker harness covers install, completeness,
activation, fetch fallbacks and status messaging. Live upstream use remains an
explicit separate workflow.

**Where:** the high-risk regression groups in `selftest.html` and the Node
harnesses driven by `tests/verify.ps1`; no CI configuration.

There are useful pure-function and DOM-reference checks, but none for cap
reload/midnight behavior, async product/location races, duplicate manual fetches,
service-worker upgrade failure, cache expiry, or accessibility. Those are where
the confirmed P1 defects cluster.

**Fix:** keep the no-build browser suite, add deterministic seams for time,
visibility, fetch, and tile readiness, then run it from a small local automation
script/CI job. Live upstream probes should remain a separate explicit test
because they spend data and public feeds are nondeterministic.

## C-series — second-pass findings, remediated 2026-08-12

A later pass reproduced fourteen further findings from the code (five P1, eight
P2, one P3). They were tracked in `FIXLIST.md`, which now carries no open
confirmed defects. Each is recorded here with what was wrong and what closed it.

### P1

**C01. Non-boolean persisted values could restore automatic paid work — FIXED.**
`WX.store.get()` returns any valid JSON value, so the string `"false"` passed a
truthiness test and re-enabled alert polling, alert-linked condition refreshes
and town-label requests. `core.js` gained `WX.store.typed/bool/pick/int`: only
the documented shape is accepted, anything else is deleted, and the documented
default applies. `alerts.js` `readAlertPoll()` validates `alertPoll` field by
field — `on` and `adapt` must be literal booleans, an out-of-range interval is
normalized and rewritten — and `conditions.js`, `mapview.js`, `radar.js` and
`ui.js` restore their preferences through the same helpers.

**C02. An alert failure could leave stale warnings looking authoritative —
FIXED.** `showFailure()` replaced only the list. There is now an explicit
in-memory `lastSuccess` record and a four-state `meta` (`checked`, `cached`,
`stale`, `failed`) carrying `dataTs` — the age of the data — separately from
`ts`, the age of the attempt. A failure either shows one aged, explicitly
unconfirmed picture across list, badge, title, banner, polygons, adaptive poll
and copied summary, or clears them all together. `summaryProvenance()` now
covers every non-checked state, not just the disk cache.

**C03. Single-site polling converted transport failures into "no data" —
FIXED.** `fetchValidTime()` returns `{ok:true, epoch}` when the source answered
about the site (404/410 meaning nothing published) and `{ok:false}` for
transport errors, timeouts, 5xx and unparseable bodies. `resolveSite()` stops at
the first failure instead of probing three sites, `check()` returns `false` so
the poller backs off, and `ageSiteFrame()` retains the last verified layer as
visibly unconfirmed until it crosses the ordinary one-hour age policy.

**C04. Radar freshness trusted the client wall clock — FIXED, premise corrected
by D05.** HTTP `Date` is not CORS-safelisted. `radar.js` uses response-owned
clock provenance only when the browser can actually read it, rejects
implausibly future scans, labels composite history unverified when necessary,
and conservatively refuses single-site imagery when the hard one-hour cutoff
cannot be verified. Current direct IEM browser responses take that refusal path.

**C05. A failed SITE→COMPOSITE switch left the old image under the new label —
FIXED.** `switchProduct()` is transactional: `discardProduct(previous)` removes
the outgoing product's imagery, frames, marker and timeline state *before* the
tag, legend, caption and age are re-derived, and the failure path calls it again
to show an explicit empty state.

### P2

**C06. A new worker retained older offline caches it could not serve — FIXED.**
`sw.js` separates `currentShell()` from `fallbackShell()`. An older
`wx-shell-v*` cache may answer, but only as an offline fallback, only until this
version is published, and only if it is complete against *this* version's shell
list — an explicit compatibility test rather than a guess. `VERIFY_SHELL` still
reports only the current version, so the offline-copy action stays available.

**C07. The conditions metadata cache accepted invalid records — FIXED.**
`validateMeta()` holds a persisted record to the same rules a fresh response
passes: version, a plausible age bounded in both directions, the station
allowlist, `nwsUrl()` origin restriction on both forecast URLs, optional-string
checks and a time zone a formatter accepts. A record failing any of them is
deleted whole.

**C08. A same-origin geocoder proxy was counted twice and labelled shell —
FIXED.** `WX.registerApiPath()` records the configured proxy path, `sourceFor()`
tests it before falling back to the shell source, and the resource observer
recognises the fetch wrapper's occurrence claim instead of charging the same
transfer again.

**C09. Repeated 404/410 responses triggered a remap on every retry — FIXED.**
Observation, forecast and hourly loaders record a per-(location, product)
terminal marker when a *freshly resolved* mapping still 404s. The cheap product
request is still retried, but no further points/stations remap is paid for until
the identity changes or the block ages out, and the mapping the user just paid
for is no longer invalidated straight back out.

**C10. Observation freshness trusted the client wall clock — FIXED, production
path formalized by D13.** `observationAge()` uses a bounded readable response
clock when one exists, reports `future` instead of clamping an implausibly future
timestamp, and explicitly reports device-clock/unverified provenance when the
cross-origin `Date` header is filtered. Current direct NWS responses take the
tested unverified branch.

**C11. Permanent URL deduplication undercounted repeated tile transfers —
FIXED, correlation replaced by D08.** `core.js` now binds tile reports to an
application-owned occurrence id/state and stable timing/order signatures, not a
URL/time window. Rapid proven retransfers are charged separately, while a late
real timing and its five-second estimate remain one request.

**C12. Opt-in tile measurement made an unmetered second request — FIXED.**
Every probe that receives a response is charged once, explicitly as an estimate,
using `Content-Length` when readable and the source weight when the browser
hides it. Aborted probes cost nothing. The learned average still moves only on
an OK response with a usable length, so the sample and the cost of obtaining it
stay separate. The DATA panel says so.

**C13. Alert live regions repeatedly announced unchanged warnings — FIXED.**
`#alertsList` is no longer `aria-live` and `#urgentBanner` no longer carries
`role="alert"`; both remain visual and keep their ticking countdowns. Dedicated
`#alertsAnnounce` (polite) and `#urgentAnnounce` (assertive) nodes are written
only when the alert set, its severity or its provenance changes.

### P3

**C14. The offline-shell budget had little headroom and no size invariant —
FIXED.** `sw.js` publishes `./` and `index.html` from one download,
`OFFLINE_SHELL_BYTES` is 2,097,152 with a declared 10 percent margin, and
`tests/shell-budget.test.js` parses the worker's shell list, checks every entry
exists, verifies the page loads nothing the worker omits, and fails if the
margin is gone. It reports the measured total and remaining headroom on every
run — 1,828,450 bytes with 78,051 bytes of headroom at that checkpoint. The
E-series verification at the end of this file carries the current figures.

### Validation of the C-series remediation

- `tests/verify.ps1` passed end to end, including the four new harnesses
  (`accounting-occurrence`, `conditions-metadata`, `radar-freshness`,
  `shell-budget`).
- At the C-series checkpoint, `selftest.html` reported **98 passed** in the
  browser, no failures or skips; the current D-series release result is recorded
  below.
- The application booted with no console errors; a live alerts check cost
  2.6 KB and was attributed to NWS.
- A live failure injection after a successful check reproduced the C02 fix
  end to end: list, meta line, badge, title, announcement and copied summary
  all agreed on one unconfirmed picture dated from the last success rather than
  from the failed attempt.

## D-series — follow-up findings, remediated 2026-08-15

The follow-up audit reproduced 24 additional findings (six P1, sixteen P2 and
two P3). All are closed in code and have focused regression coverage; the open
confirmed application count is zero. `FIXLIST.md` now records release caveats
rather than unresolved D-items.

| Finding | Remediation |
| --- | --- |
| D01 | Alert response time never comes from `AlertCollection.updated`; clock provenance is versioned, bounded and response-owned or explicitly client/unverified. |
| D02 | `expiryOf()` selects the earliest valid `ends`/`expires`, never retaining a product past CAP expiry. |
| D03 | Malformed successful alert collections/features enter the failed/unconfirmed path instead of becoming all-clear. |
| D04 | Alert cache identity is the exact fixed-four query point, not a geographic tolerance. |
| D05 | Tests model CORS-filtered `Date`; single-site imagery is refused when its one-hour cutoff lacks a readable source clock. |
| D06 | Radar layers record `tileload`/`tileerror`, require at least one success and a 50% success ratio, label partial gaps, and retain verified imagery on severe/all-error/timeout outcomes. |
| D07 | Usage is an additive per-document epoch ledger with storage synchronization, shared cap state, Web-Locks compaction and a bounded no-Locks owner record. |
| D08 | Tile accounting uses occurrence ids/state and timing signatures, covering rapid retransfers, worker-relative timing and late estimate/real reports. |
| D09 | Every location lifetime invalidates radar opening ownership before the current site is resolved. |
| D10 | Manual site selection owns its transition; polling cannot reassert the old active site. |
| D11 | A view change cancels a pending frame swap and keeps verified imagery until a current-view replacement passes tile admission. |
| D12 | Conditions failure/empty/malformed paths clear authoritative observation/forecast/hourly models, so rerenders cannot resurrect them. |
| D13 | Conditions formally records and tests the ordinary CORS-filtered device-clock/unverified branch. |
| D14 | Observation/forecast/hourly commits verify metadata generation after every await; one adoption path invalidates identity-specific models. |
| D15 | Applying any location aborts and invalidates stale search/reverse work, including late success and failure. |
| D16 | Direct public Nominatim traffic is disabled; served builds require a same-origin non-root compliant proxy, while `file://` may use an explicit HTTPS proxy. |
| D17 | Offline-copy control state is reconciled on every cap/uncap transition. |
| D18 | Protocol 2 represents one durable shell operation/reservation; retries and reloads join/reconcile rather than charge repeatedly. |
| D19 | Shell caches are registration-scope/build namespaced, staged atomically and cleaned only by the owning generation; the legacy root cache is read-only fallback. |
| D20 | Update UI waits for the incoming controller, guards asynchronous verification by controller generation and then reloads/reverifies. |
| D21 | `serve.py` supplies content SHA-256 ETags and authoritative `If-None-Match`, including directory-root `index.html`. |
| D22 | Alerts initialize from current location state and use neutral unchecked copy until a successful check. |
| D23 | `serve.py` parses arguments only from `main()` with `argparse`, so imports ignore unrelated tooling flags. |
| D24 | `serve.py --open-browser` opens only after synchronous bind; `run.cmd` delegates launch so occupied ports open nothing. |

### Adjacent hardening found during remediation

- Alert disk/in-memory fallback ordering, saved-place/current-location schemas,
  duplicate/missing alert ids, geocoder cache/response shapes and all search/
  reverse abort paths are validated and bounded.
- Conditions gained A→B→A location-lifetime ownership, manual/automatic refresh
  ownership, periodic non-announcing age repaint, structural period validation,
  bounded clock skew and provenance in summaries.
- Fetch timeout/caller-abort ownership now lasts through body consumption;
  non-OK and malformed-body outcomes no longer falsely report offline/online.
- Map polygons and Overpass payloads are structurally validated. A data cap
  aborts and pauses town labels without losing the preference, then retries the
  current view after uncap.
- Service-worker reservations recheck an already-ready shell inside the worker
  single-flight, and controller-change verification rejects stale async owners.
- Async search, location, conditions and label status surfaces gained explicit
  status/live-region and `aria-controls`/`aria-expanded` semantics without
  announcing periodic visual repaint ticks.

### D-series regression coverage

`tests/verify.ps1` now includes `alerts-regression`, `location-races`,
`cross-tab-accounting`, `fetch-body-lifetime`, `conditions-regressions`,
`conditions-state-ownership`, `mapview-safety`, `radar-lifecycle`,
`ui-service-worker`, expanded `sw-install`, and expanded
`server-hardening` coverage in addition to the C-series harnesses. The suite is
network-free; live upstream behavior and the `file://` path remain separate
release checks.

## What was checked (2026-08-12 audit)

Figures and counts below are that checkpoint's, not the current ones.

- Read all of `HANDOFF.md`, `README.md`, markup, CSS, service worker, launcher,
  server, and every JavaScript module.
- JavaScript syntax check passed for all app scripts and `sw.js`.
- Manifest icons match their declared dimensions; all HTML and shell-cache file
  references exist.
- The served self-test passed all 100 deterministic browser checks, including
  formatting, time-zone, geometry, storage, race/cap/unit regressions,
  accessibility semantics, script order, and every DOM-reference check.
- `tests/verify.ps1` passed all 21 JavaScript regression files, syntax checks
  for every application script and the service worker, the shell-budget
  invariant, and the Python server-hardening suite.
- A current localhost browser smoke test loaded the app with no console errors,
  confirmed proxy-disabled geocoder copy, and verified the conditions, label,
  location and search-result accessibility relationships. The deterministic
  release pass deliberately made no paid upstream requests.
- Leaflet advisory GHSA-h5cx-hfj5-x8v3 is tracked for the vendored 1.9.4 line.
  WX-SCOPE does not call the affected `bindPopup` path, and no newer patched
  Leaflet release was available at this audit checkpoint; recheck before future
  dependency releases.

## Owner decisions and release constraints

- **A08 distribution terms:** the owner confirmed personal, educational,
  low-volume RainViewer use. CARTO was removed and replaced with OpenFreeMap;
  broader or commercial distribution must re-check RainViewer or replace it.
- **A12 NWS application identity:** the owner accepted direct browser access as
  a deliberate portability constraint. Cache expiry, stale-grid recovery,
  opt-in paid actions and bounded polling minimize traffic. Do not add a proxy
  unless the project's portable copy-and-open requirement changes.
- Automated `file://` verification was blocked by the in-app browser's local
  file navigation policy. The served localhost path was verified instead; the
  unchanged zero-install path remains a manual release check.

# E-series — 2026-08-15 release audit (interrupted), remediated

The 2026-08-15 full release audit was stopped before it finished. Everything it
had confirmed, plus the leads it left open, is recorded here with the same
status/where/evidence/fix shape as the sections above. What that audit never
reached is listed in `AUDIT_HANDOFF.md` §4 and is *not* covered by this record.

## P1

### E01. Overlapping cross-tab history clears erase newer usage

**Status: FIXED.** `clearHistory()` re-reads `usageEpochV2` before every delete
and stops pruning as soon as its own epoch is no longer the current one — the
rule the compactor already followed.

**Where:** `js/core.js`, `WX.data.clearHistory()`.

`clearHistory()` published its own new epoch and then deleted every ledger and
base that did not belong to that locally captured epoch. If tab A paused inside
that pruning loop while tab B published a newer reset epoch and recorded
post-reset traffic, A resumed and deleted B's valid base and ledger. Read-only
reproduction through the cross-tab harness left `aToday=0 bToday=0 ledgers=0`
with B's newer epoch still persisted: the usage underneath it was gone. This
undercounts spending and defeats the cap.

**Regression:** `tests/cross-tab-accounting.test.js` gates A inside the
enumeration, has B clear and record 41 bytes, and asserts both the surviving
base and the recovered total.

## P2

### E02. The no-Web-Locks fallback strands one ledger key per page lifetime

**Status: FIXED.** The fallback key is derived from `sessionStorage`, the
browser's own per-tab identity, and the record is read/modify/written by that
tab. Duplicate tabs inherit the identity when copied, so a foreign `writer`
nonce moves the displaced document to a private key carrying only its unflushed
delta. `pruneDeadUsageLedgers()` collects records that contribute to no total.

**Where:** `js/core.js`, fallback ledger identity and `writeOwnUsage()`.

Each document created a random `usageOwner` and wrote one `.owner` ledger.
Compaction returns immediately without Web Locks, so those owners were never
collected and every reload left another permanent key. Read-only reproduction:
12 fresh VM boots over one localStorage gave `freshBoots=12 ledgerKeys=12`.
Enough reload churn fills localStorage and stops cap state persisting.

**Accepted residual:** two documents sharing one duplicated `sessionStorage` can
lose a single flush if their read and write genuinely interleave before the
takeover is detected. Distinct random keys would close that and reopen E02.

**Regression:** `tests/no-lock-ledger.test.js`.

### E03. One hung shell asset strands the offline install indefinitely

**Status: FIXED.** The worker has a per-asset deadline with best-effort abort
around each fetch and its `put`; the page re-verifies with the worker on a
watchdog instead of timing out.

**Where:** `sw.js` (`cacheShell`), `js/ui.js` (`requestShellInstall`).

The worker awaited each shell fetch with no abort and no deadline, and the
page's install promise had no recovery path after reservation authorization. A
same-origin fetch that never settled left the worker single-flight and the UI
promise pending forever: harness result `swFetches=1 swFlightSettled=false`,
`uiFlightSettled=false buttonDisabled=true label=saving offline copy…`. The user
stayed charged and the control stayed disabled until a reload.

The two mechanisms are deliberately different. A page-side timeout that
abandoned a worker still downloading would reintroduce the accounting ambiguity
D18 removed, so the page asks rather than assumes.

**Regression:** `tests/sw-install.test.js` (never-settling asset against a
driven clock, then retry in the same worker) and
`tests/ui-service-worker.test.js` (worker still installing → keep waiting;
worker vanished → release the control).

### E04. Saved-place, forecast and hourly results are silent

**Status: FIXED.** `watchBtn`, `forecastBtn` and `hourlyBtn` identify their
regions with `aria-controls`; the watchlist has its own polite status region;
each action announces its start, its result count and its failure.

**Where:** `index.html`, `js/alerts.js` (`checkSaved`), `js/conditions.js`
(`doLoadForecast`, `doLoadHourly`).

Browser inspection confirmed none of the three buttons identified the region it
filled, and completion and failure were never announced. A screen-reader user
could invoke these paid network actions and receive no programmatic feedback at
all. The watchlist deliberately does not share `alertsAnnounce`: that region is
written only when the meaning of the current location's alerts changes, and its
deduplication would both swallow a repeated watchlist result and later suppress
a genuine alert change.

Announcements fire from the click path only, never from the renderers, which
also run on unit toggles and age repaints.

**Regression:** `tests/alerts-regression.test.js` and
`tests/conditions-state-ownership.test.js`, including an assertion that a unit
repaint does not write to the live region.

### E05. Malformed Overpass coordinates coerce to zero

**Status: FIXED.** Coordinates must be real numbers within latitude and
longitude range, and one malformed element is skipped rather than throwing out
of the render loop.

**Where:** `js/mapview.js`, `renderLabels()`.

`Number.isFinite(Number(el.lat))` accepts `null`, `''` and `[]`, all of which
coerce to 0, so a qualifying malformed element reached Leaflet at (0, 0) and was
counted in the "N towns labeled" status. A `null` element threw from the loop
after `clearLabels()` had already run, reporting the whole batch as failed.

**Regression:** `tests/mapview-safety.test.js` asserts on the exact marker
coordinates drawn from a successful payload containing junk elements.

### E06. Semantically empty alerts pass validation

**Status: FIXED.** `validAlertFeature` requires a non-empty string
`properties.event`.

**Where:** `js/alerts.js`, `validAlertFeature`.

`{features:[{properties:{}}]}` passed structural validation and rendered as a
generic "Weather alert" of unknown severity. Because expiry comes from `ends`
and `expires`, it had none, so it never expired — and it was written into the
six-hour fallback cache. Every surface in the module identifies an alert by its
event name, so a feature without one is not an alert.

**Accepted residual:** validation is all-or-nothing, so an upstream feature with
no event name now fails the whole response instead of half-rendering. A visible
failure the user can act on beats a fabricated alert.

**Regression:** `tests/alerts-regression.test.js` rejects missing, blank and
non-string event names and asserts nothing reaches the fallback cache.

## P3
<!-- E09 is a P1 and is filed at the end of this section, because it was found
     after the audit's own pass, from a user report about vanishing data caps. -->

### E07. Tracked fetch does not preserve a caller-provided signal

**Status: FIXED (API contract).** The caller signal is chained into the internal
controller exactly as `quietFetch` does.

**Where:** `js/core.js`, `WX.trackedFetch`.

It assigned its own controller's signal over `opts.signal`, so a caller that
passed one got an uncancellable request and no indication its signal had been
dropped. **No production caller passed a signal to `trackedFetch`**, so this was
never a live defect; both signal-passing callers use `quietFetch`. It is fixed
because the two wrappers sit three lines apart and only one of them relayed.

**Regression:** `tests/p3-data-alerts.test.js` covers the pre-aborted and
in-flight cases.

### E08. A press absorbed by a superseded conditions flight reports nothing

**Status: FIXED, by reporting rather than re-keying.**

**Where:** `js/conditions.js`, forecast and hourly continuations.

Refresh, forecast and hourly are keyed by location generation, coordinates and
manual/auto ownership, but not by `metadataGeneration`, while their
continuations reject work when that generation changes. If another path — an
ordinary refresh that 404s and remaps — changes the mapping mid-flight, the
continuation discards its result, and a press made in that window joins the same
doomed flight. Both presses resolved having done nothing, with the button
re-enabled and nothing on screen changed.

Adding `metadataGeneration` to the flight key was rejected: a press made during
a flight's *own* remap would then miss the in-flight key and start a second paid
request, which is worse than the problem. The discarded continuation says the
mapping changed instead. It is not retried automatically, because that would
spend money the user has not been asked about a second time.

**Cleared, not a defect:** the `finally` blocks re-enable a control only when
`samePlace()` holds, and no concurrent flight for the same place can exist under
the current key, so no older lifetime can re-enable a control another flight
owns.

### E09. The basemap spends on a gesture, and ignores the data cap

**Status: FIXED.** The basemap is bought one view at a time, and pauses at the
cap like every other source.

**Where:** `js/mapview.js` (basemap lifecycle, `reconcileBasemap`),
`index.html` (the toggle, the offer button and its status region).

Found while investigating a user report that low caps were being destroyed by an
accidental pan or zoom. Two separate faults, both in the heaviest source in the
app:

*It ignored the cap.* Every other module checks `WX.data.capHit` — radar,
alerts, conditions, town labels, the offline shell. The OpenFreeMap vector layer
checked it nowhere, so it kept downloading after the cap was hit. The `data:cap`
handler in `mapview.js` existed but returned immediately unless town labels were
on, which meant the cheap source paused and the expensive one did not.

*It spent without quoting a price.* Every button in the app states its cost
first. Pan and zoom are gestures, so they never went through that rule, and they
are the actions that move this layer.

The cost is a cliff rather than a slope, because the source is truncated at zoom
8 and overzoomed above it: about four tiles for a window at zoom 11 and about
forty at zoom 8. Tiles below zoom 8 are individually larger as well, carrying a
generalized continent instead of one city. Measured 2026-08-15 by HEAD against
the live planet source, sending the `Accept-Encoding` a browser sends, over a
dense metro, a mid-size metro and open country:

```text
fetch zoom | mean tile | worst seen | one window at that map zoom
   z8      |    49 KB  |   151 KB   |  ~197 KB at zoom 11, ~2.0 MB at zoom 8
   z7      |    72 KB  |   182 KB   |  ~2.9 MB
   z6      |    94 KB  |   178 KB   |  ~3.8 MB
   z5      |   137 KB  |   200 KB   |  ~5.5 MB
```

One wheel gesture from a city view out to zoom 5 therefore exceeded an entire
5 MB cap. Leaflet's `minZoom` was 0, so nothing bounded how far out that went.

**Rejected after measuring:** truncating the source below zoom 8. It would cut
the zoom-8 case but nearly double the ordinary zoom-11 one, because a z6 tile is
roughly twice a z8 tile. Zoom 8 is already the cheapest tile in the usable range,
and the source's own maxzoom is 14 — the truncation to 8 is this app's choice and
remains the right one.

**Fix:** the basemap is a snapshot bought for one view. `movestart`/`zoomstart`
drops it; `moveend` either buys a cheap view back silently or offers an expensive
one at a quoted price. Dropping must happen at `movestart`, because MapLibre
follows the map as it moves and requests the new view's tiles on the way — by
`moveend` the bytes are already committed. The auto-load threshold is the smaller
of a fixed limit and a share of what is left under the cap, so a small cap
becomes cautious without any configuration. A `basemap` preference, read through
`WX.store.bool` because it gates spending, turns the layer off entirely; radar,
warnings, town names and the location marker are unaffected, which is the same
degraded mode `file://` already used.

Because the layer is now constructed more than once per map, each instance is
handed its own copy of `OPENFREEMAP_STYLE`: MapLibre normalizes that object in
place, and sharing one module-level object between instances is a hazard that
did not exist when the layer was built exactly once.

**Regression:** `tests/mapview-safety.test.js` covers a cheap view loading
silently, an expensive one being offered with a price, authorization applying to
that view only, a nearly exhausted cap asking about an otherwise cheap view, the
cap stopping it outright, and the toggle removing and restoring it.

**Not verified in a browser:** that a permitted view then actually downloads and
renders tiles. MapLibre does not load its style at all in the in-app browser
pane, and a standalone MapLibre map with a minimal style fails identically there,
so this is environmental rather than app code. The gate's own behaviour *was*
confirmed in the served app: at the cap the layer is never built, and a zoom-out
from 11 to 8 tore it down, spent zero bytes and offered `load basemap here
(~1.15 MB)` with `24 tiles for this view; up to 6.56 MB over a dense city`.

## Verification at this checkpoint

- `tests/verify.ps1`: 22 JavaScript regression files, syntax checks, shell
  budget and the Python server-hardening suite all pass.
- Served `selftest.html`: 100 passed — all good.
- Served app: clean boot, no console errors, every `aria-controls` resolves to a
  real element, offline control enabled, and the basemap gate behaving as above.
- Offline shell: `SHELL_BUILD = 27`, 25 entries, 24 distinct downloads,
  1,849,159 bytes, 57,342 bytes of headroom. The margin is shrinking with each
  change and is worth watching.

Do not pipe `verify.ps1` through `2>&1` in PowerShell: the server test logs
requests to stderr and the redirect turns a passing run into a
`NativeCommandError`.
