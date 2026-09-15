# WX-SCOPE — handoff

For whoever (or whatever) picks this up next. `README.md` explains what the app
is and how to use it; this file is about how to change it without breaking it.

Read this before touching `js/radar.js`. **And when you are done, update it** —
you are the next editor's only source for what you just learned. §11 is a
checklist of what goes stale with what.

---

## 1. What it is, in one paragraph

A desktop web app that shows NWS weather alerts and radar, built around one
constraint: **the user is paying for every byte.** Nothing fetches without being
asked, the app states what an action will cost before you take it, and it keeps
running totals against an optional cap. It is a PWA (installable, offline
shell) written as plain browser scripts with no build step. Leaflet 1.9.4,
MapLibre GL 5.24.0 and the Leaflet-MapLibre binding 0.1.3 are vendored with
their BSD-2-Clause, BSD-3-Clause and ISC licences; there is no package manager.

## 2. Ground rules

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
- **Desktop only.** No phone layout, no touch targets, no bottom sheets. It
  assumes a window, a keyboard and a pointer.
- **Nothing spends data without the user asking.** If you add a fetch, it needs
  a visible trigger, a cost estimate, and a line in the DATA panel. This applies
  to clever ideas too — the tile-size measurement in `core.js` would have been a
  silent background re-download, so it is a checkbox that is off by default.
- **This file is part of the code.** A change that leaves it stale is not
  finished. The automated suites (§8) now catch regressions in everything that
  can be checked without a network, but the upstream feeds are actively
  misleading and no test can see them change, so the accumulated knowledge in
  §5, §6 and §7 is still the safety net — every entry in them was paid for
  once, in someone's afternoon. See §11.

## 3. Running it, and two traps that will waste your afternoon

```bash
python serve.py 8777          # from inside wx-scope/, or just double-click run.cmd
```

Use `serve.py`, **not** `python -m http.server`. It supplies
`Cache-Control: no-cache`, the production CSP, and a content-derived SHA-256
`ETag`. `If-None-Match` is authoritative, so a file changed twice within one
whole-second mtime cannot be validated as unchanged. Without revalidation you
will spend hours debugging code that is not running. This has happened.
Repeatedly.

**Trap 1 — the service worker serves a stale shell.** It is cache-first by
design. While developing, either bump `SHELL_BUILD` in `sw.js`, or:

```js
navigator.serviceWorker.getRegistrations().then(r => r.forEach(x => x.unregister()))
   .then(() => caches.keys().then(k => Promise.all(k.map(c => caches.delete(c)))))
```

then hard-reload. If an edit "does nothing", this is why. Check what the server
is actually serving with `fetch('/js/radar.js', {cache:'no-store'}).then(r=>r.text())`
before you debug anything else. This catches CSS too, and it is easy to forget
that: a stylesheet edit that appears not to apply is this, not a specificity
problem.

**Trap 2 — pollers do not run in an embedded browser pane, and it has two
halves.** A poller tick returns early when `document.hidden` is true, and
preview panes / headless frames often report `hidden: true` permanently. Nothing
polls, and you will conclude the poller is broken. `WX.Poller` accepts an
`isHidden` test seam; use it instead of redefining a browser property that may
be non-configurable:

```js
WX.Poller(fn, { isHidden: () => false });
```

That fixes the property, **not the scheduler**. A backgrounded tab also throttles
timers hard — measured at roughly two firings a second in the preview pane, no
matter what interval was requested. So any test that counts ticks inside a fixed
wall-clock window still fails, now for a completely different reason, and the
obvious response (make the intervals bigger) makes the suite slow for everyone
without making it correct. Wait for a condition with a generous deadline instead;
`selftest.html` waits by condition with a generous deadline.

## 4. Architecture

Load order matters and is enforced by the `<script>` order in `index.html`:

| File | Role |
| --- | --- |
| `js/core.js` | `$`, event bus, `WX.state`, localStorage, time-zone formatting, fetch wrappers, data meter + totals + cap, `WX.Poller`, `WX.geo`. |
| `js/nexrad.js` | WSR-88D site table, nearest-site lookup, `iemId()`. Pure data + maths. |
| `js/location.js` | Address search, map pin, GPS, manual entry, reverse lookup, saved places. |
| `js/conditions.js` | Nearest-station observation, forecast, hourly strip, **and the time zone everything else formats with**. |
| `js/alerts.js` | api.weather.gov: fetch, list, expiry sweep, offline cache, NEW badges, urgent banner, notifications, watchlist. |
| `js/mapview.js` | Leaflet lifecycle, NWS warning polygons, storm-motion drawing, OSM town labels. |
| `js/radar.js` | Products, frame layers, playback, staleness, storm motion, auto-poll, cost estimates. **Largest and trickiest file.** |
| `js/goes.js` | Independent opt-in GOES overlay: transactional tile admission, recurring view health, age/status, opacity, satellite policy and cost. |
| `js/ui.js` | Side panel, keyboard table, situation summary, data-cap response, service worker, boot order. |

`ui.js` `boot()` registers cap listeners, calls module `initUI()` methods, then
calls `WX.initCore()` so the first persisted-cap evaluation cannot be lost.
**`location.initUI()` must run before `alerts.initUI()`** — the alert cache is
only valid for a known location.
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
| `map` | `{open: bool}` — the persistent location map was created or destroyed. |
| `map:click` | Leaflet click, payload is the Leaflet event (has `.latlng`). Both location picking and storm motion listen; each checks the other's mode first. |
| `map:viewchange` | `movestart`/`zoomstart` — fires *before* the view moves, so listeners can drop cached layers before Leaflet asks them for tiles. |
| `map:viewsettled` | `moveend`/`zoomend`, after the destination zoom is authoritative. Cost/status consumers reprice here, never on the pre-move event. |
| `timezone` | The location's IANA zone was resolved or cleared. Anything that has already printed a clock must reprint it. |
| `saved:changed` | The saved-places list changed; the watchlist reprices itself. |
| `tiles:measured` | A real per-tile byte count arrived; meter and cost ceiling update. |
| `data:cap` / `data:uncap` | The cap was crossed / cleared. Payload names the scope. |
| `data:ready` | Core has evaluated persisted usage/cap state; saved pollers wait for this before starting. |
| `data:updated` | Every meter render: `{capBytes, usedBytes, scope, capHit, reservedBytes}`. The budget panel's remaining/paused lines render from it; emitted after any `data:cap`/`data:uncap` from the same render. |
| `data:history-clear` / `data:cap-save` | The outcome of a history clear or cap change, including whether it was durably saved. |

## 5. Invariants

Break these and the app becomes actively dangerous rather than merely broken.

### 5.1 Anything that `await`s must re-check the world before touching state

This is the single most important rule here, and the source of most bugs ever
found in this codebase. Between an `await` and its continuation the user can
switch product, change location, unload the radar, pan the map, or a poller can
land. A superseded call that finishes last **wins the DOM**.

The established mechanisms are:

- **`loadGen`** (`radar.js`) — every product load takes a ticket with `newGen()`
  and bails on `stale(gen)` after each await. `closeRadar()` bumps it to
  invalidate in-flight work.
- **`showSeq`** (`radar.js`) — only the newest `showFrame` may commit. Needed
  *in addition to* `loadGen`, because several frame requests can be legitimately
  in flight under one generation and they resolve in tile-load order, not call
  order.
- **Coordinate/lifetime identity** (`alerts.js`, `conditions.js`) — capture the
  exact fixed-four query point and the module's location generation before work,
  then compare after every await. The generation is required for A→B→A races:
  equal coordinates do not make an older lifetime current.
- **Metadata/refresh generations** (`conditions.js`) — every product rechecks
  the adopted metadata generation; manual and automatic refreshes have distinct
  flights, and only the newest actual owner may commit.

Paid public entry points also use `WX.singleFlight`. Buttons, A/W shortcuts and
pollers share one promise while a request is active; disabled markup is only
presentation. Location search/reverse and town labels additionally use request
sequences/controllers, and every `catch`/`finally` checks the same context as its
success path. Applying any location invalidates and aborts both late search and
reverse-name results. Service-worker UI continuations similarly bind to the
specific controller generation across verification awaits.

Put every mutation *after* the check. A superseded load must not remove the
winner's layer, re-enable a control, or rewrite a caption on its way out.

Note one addition since the single-site products became plural: `openSiteProduct`
captures `P().code` at entry and re-checks it after the probes, because "still
a site product" is no longer the same question as "still the same product".

### 5.2 Never show a picture without its age, and never show a stale one silently

- A single-site product is not drawn at all without a timestamp from the source,
  or if that timestamp is over an hour old (`SITE_MAX_SOURCE_AGE_S`). Blank with
  an explanation beats plausible-and-wrong.
- The frame age in the title bar goes amber at 15 minutes and red + `STALE` at
  30. If you add a product, wire it into `renderAge`.
- **The caption, the timeline time, the legend and the layer on screen must
  always agree.** Several past bugs were exactly this disagreement.

**Product switching is transactional** (`discardProduct` in `radar.js`). The
outgoing product's imagery comes off the map *before* the interface adopts the
new product's tag, and the failure path shows an explicit empty state. It used
to relabel first and remove the old layer only once the new metadata arrived, so
a failed SITE→COMPOSITE switch left the site image on screen under the composite
tag — and `activeLayer()` no longer recognised it, so its age readout vanished
too. A picture under the wrong identity with no age is the worst state this app
can reach; keep the teardown before the relabel.

### 5.2a Freshness provenance must match what the browser can actually read

Every age in this app used to be `Date.now() - timestamp`. A machine an hour
slow accepted a radar scan almost two hours old and **drew it**; one an hour
fast rejected a current scan. Arbitrarily future timestamps had negative ages
and passed every upper bound, so the most implausible input rendered as the
freshest possible.

HTTP `Date` is **not** a CORS-safelisted response header. A server can send it on
the wire while ordinary cross-origin browser JavaScript sees `null`; tests must
model that filtered view. Each module therefore records explicit provenance:

- `alerts.js` — the collection's `updated` value is content-change time and is
  never used as server-now. A readable response `Date` establishes bounded
  source-clock skew; otherwise the versioned cache records an explicit client/
  unverified clock.
- `radar.js` — source skew belongs to the metadata response being judged and is
  installed only if that product/generation wins. Composite history may show a
  labelled unverified age. Single-site products have a hard one-hour cutoff and
  are conservatively refused when no readable source clock exists; current
  direct IEM browser responses take this path.
- `conditions.js` — an observation carries either bounded response-clock skew or
  explicit device-clock/unverified provenance. Current direct NWS responses do
  not expose `Date`, and that production branch is tested.

Two rules go with it. **Reject implausibly future timestamps** rather than
clamping their age to zero — `SITE_MAX_FUTURE_S` / `OBS_FUTURE_TOLERANCE_MS`.
When a text observation has no source clock, **say the age is unverified**
instead of presenting a device-clock figure as established fact. For a raster
whose admission depends on a one-hour cutoff, an unverifiable clock is refusal,
not merely a warning.

### 5.2b A failed request is not a report about the weather

Two separate versions of this bug, both fixed, both easy to rewrite:

- **`radar.js`** — `fetchValidTime()` returned `null` for a 404, a 500, a
  timeout, a rejected fetch and a malformed body alike. An outage therefore
  looked like "this site publishes nothing": it triggered three more site
  probes, removed the last verified layer, and still returned `true`, so the
  poller's backoff never engaged. It now returns `{ok:true, epoch}` when the
  source *answered about the site* and `{ok:false}` when the request failed;
  `resolveSite` stops at the first `{ok:false}` and reports `failed`, `check()`
  returns `false` so the interval backs off, and `ageSiteFrame()` keeps the last
  verified scan visibly unconfirmed until it crosses the ordinary age policy.
- **`alerts.js`** — `showFailure()` replaced only the list, leaving the badge,
  document title, urgent banner, map polygons, adaptive-poll decision and copied
  summary reading from an older successful response. There is now an explicit
  `lastSuccess` record and a four-state `meta`: `checked`, `cached`, `stale`
  (in-memory last success, network failed) and `failed` (nothing defensible —
  every authoritative surface clears together). `meta.dataTs` is the age of the
  *data*; `meta.ts` is the age of the *attempt*. Never let the second stand in
  for the first — that is how a failed check described a three-hour-old warning
  as "cached 30s ago".

### 5.3 The same rule applies to text, not just pictures

Alerts expire. A tornado warning that ran out at 16:15 is not an active alert at
16:30, and showing it as one is the text equivalent of a frozen raster. So
`alerts.js` sweeps every 30 seconds, with no network involved, and an expired
alert: greys in the list, shows how long ago it ended, stops counting toward the
badge and the tab title, releases the urgent banner, and is excluded from the
`alerts` event so the map drops its polygon.

Two consequences to respect:

- **`WX.alerts.features` is everything; `WX.alerts.activeFeatures` is what is
  still running.** Anything that answers "is there severe weather" — the banner,
  the count, adaptive polling, the map — must use the second. The list rendering
  uses the first, because it still shows expired items, greyed.
- **The rendered list indexes into `features` by position** (`data-z` on the
  "show area" buttons). The sweep therefore only toggles classes and text; it
  never re-renders or re-sorts. If you make the sweep re-render, re-derive those
  indices or you will reintroduce the "wrong warning framed on the map" bug in a
  new costume.

### 5.4 Map creation belongs only to current user/location entry points

The map belongs to the chosen location, not to radar. A restored/new location,
an explicit radar open, or an explicit GOES show may call the idempotent
`WX.mapview.ensure()`. Background continuations — late polls, frame builders and
refresh completions — use `WX.mapview.map` and bail if it is null. A late poll
calling `ensure()` used to resurrect a destroyed map and download hundreds of
KB behind an off state. The invariant is therefore ownership/currentness, not
one historical call site.

### 5.5 Cached frame layers are dropped whenever the view moves

`radar.js` keeps a `Map` of scan-time → Leaflet layer so playback is an opacity
swap rather than a teardown (that teardown was the stutter). But **a tile layer
on the map still requests tiles when the view moves, even at zero opacity** — 13
cached frames would mean 13 frames of traffic per pan. `map:viewchange` fires
before the move and drops every cached layer but the visible one. Do not
"optimise" this away.

Do not use `map:viewchange` to render a destination-view price: it fires before
Leaflet updates its zoom. `map:viewsettled` exists for repricing radar, GOES and
the basemap after `moveend`/`zoomend`.

### 5.6 Positions into the frame list are not stable

RainViewer's window rolls: the oldest scan drops, a new one appends. After a
poll, re-find the displayed scan **by its time**, never by its old index.

The loop window (`loopStart()` / `loopWindow()`) is derived from
`frames.length` at call time for the same reason. Never cache it.

### 5.7 Two different cost figures, deliberately — and measurement may only raise one

- `radar.js` `renderCosts` plus `mapview.basemapCost()` → **worst case**,
  answering "what could this cost". `mapview` owns the vector quote because it
  alone knows the adapter's camera offset and per-source-zoom weights.
- `core.js` per-source tile weights → **average**, answering "what has this cost".

They should not be reconciled. Both must account for the **512px** tiles the app
requests, not 256px ones.

When the optional tile measurement is on, it produces an *average*. Feeding that
straight into `renderCosts` would quietly turn the ceiling into an average and
break the promise that reality comes in under the quote. So `ceilingFor()` takes
`Math.max(assumed, measured)`: a measurement can raise the ceiling but never
lower it. A ceiling that is too low is a lie; one that is too high is merely
cautious.

### 5.7a A preference that gates spending is parsed strictly, never by truthiness

`WX.store.get()` returns whatever valid JSON is in storage, so the *string*
`"false"` is truthy. Several consumers read exactly that way, and a corrupt or
hand-edited value could therefore restore alert polling, alert-linked condition
refreshes, or town-label requests — all of which spend money on their own.

Use `WX.store.bool` / `pick` / `int` (all built on `WX.store.typed`) for
anything of the kind. They accept only the documented shape, delete the entry
otherwise, and return the documented default. Structured preferences validate
field by field before any control or poller reads them — see `readAlertPoll()`
in `alerts.js`, where `on` and `adapt` must be literal booleans while an
out-of-range interval is merely normalized, because an interval cannot start
anything by itself.

### 5.7b One request occurrence is charged once — a URL is not free forever

Two mechanisms report the same transfer: a fetch wrapper charging from
`Content-Length`, and Resource Timing reporting the same request moments later.
Deduplicating by URL *for the session* fixed the double charge and created a
worse one — a genuine later transfer of the same tile (cache eviction, a
destroyed map rebuilt, a changed cache policy) was silently free, so the cap
undercounted exactly the tile traffic it exists to bound.

`core.js` therefore tracks tile requests by an application-owned **occurrence
id/state**, not by URL plus elapsed time. MapLibre announces the occurrence
before requesting; image/resource-timing reports bind through their stable
start/order signature, and the five-second estimate fallback remains attached
to that same occurrence. A later proven transfer of the same URL gets a new id
and is charged; a late timing for an already-estimated occurrence replaces the
claim without becoming a second request. Worker-relative timing and rapid
same-URL transfers have dedicated regressions. API fetch/resource-timing
correlation still uses a short wrapper claim because the browser exposes no
request id there.

Two consequences worth keeping:

- **Same-origin does not mean shell.** A configured geocoder proxy lives at a
  same-origin path and is API traffic. `WX.registerApiPath()` records it, so
  `sourceFor()` attributes it to Nominatim and the observer recognises the
  fetch wrapper's claim instead of charging it again as shell.
- **The measurement probe costs something, so it is counted.** `measureTile()`
  makes a second request the image request may not share a cache entry with —
  which is the whole reason the feature is opt-in. Every probe that receives a
  response is charged once, explicitly as an estimate, and kept separate from
  the sample it produces: only an OK response with a usable `Content-Length`
  moves the learned average, while opaque, error and header-less responses
  still cost.

### 5.8 The cap is only as good as the counter under it

Session, today and month are tracked separately; the cap watches whichever scope
the user picked. `usageEpochV2` selects an immutable `usageBase.<epoch>` plus
additive `usageLedger.*` records, so two tabs never overwrite one shared
snapshot. Readers sum the epoch and storage events reconcile peer writes and
`dataCapState`. Web Locks compact ledgers under
`wxscope-usage-ledger-v2`; without Locks, each document read/modify/writes only
its own cumulative owner record. Reset creates a new epoch, so a late compactor
cannot resurrect cleared history. Today and month **roll over on every write, not
just on read** — a window left open past midnight must not keep adding to
yesterday.

Two ownership rules under that, both of which were broken and both of which cost
the user real money when they were:

**Clearing history owns only its own epoch, and only while it is still current.**
`clearHistory()` publishes a new epoch and then prunes everything that is not it.
If a second tab publishes a *newer* reset epoch while that pruning loop is
running, the older clear is history: the records under the new epoch are live
data. Deleting them erased post-reset spending and let the user run past their
cap. Re-read `usageEpochV2` before every delete and stop as soon as it is no
longer yours — the compactor already worked this way, the clear did not.

**Without Web Locks, the ledger key is per *tab*, not per document.** Nothing
can compact there — folding a peer's cumulative record into the shared base
needs the mutual exclusion that is missing — so whatever identity owns a record
owns it permanently. A random per-document owner therefore stranded one
localStorage key on *every reload*, until storage filled and cap state stopped
persisting. The key now comes from `sessionStorage`, which is the browser's own
per-tab identity: it survives reloads and differs between concurrently open
tabs. Duplicating a tab copies sessionStorage, so two live documents can inherit
one identity; `writeOwnUsage()` notices the foreign `writer` nonce and moves to
a private key carrying only its unflushed delta, which loses and double-counts
nothing. The one remaining window is a true interleave between one document's
`getItem` and its `setItem` on a duplicated tab, which can drop a single flush.
Do not "fix" that by giving documents distinct random keys again.

`pruneDeadUsageLedgers()` then collects records that provably contribute to no
total: a foreign epoch, or a day *and* month both outside the current windows.
That needs no knowledge of whether the owner is still live — if it is, its next
flush rolls the stale windows to zero and rewrites the key. Anything stricter
than that test is guessing at liveness, and guessing wrong deletes real usage.

`WX.resetData()` deliberately does *not* clear tile-occurrence/cache history.
Those resources may still be in the browser's cache, so redisplaying them costs
nothing; forgetting the history made the next pan re-charge for bytes that never
crossed the wire. A genuinely later proven transfer still owns a new occurrence
and is charged. An overcount is the one error this panel must not make.

Persistent totals flush synchronously on `pagehide` and when the document
becomes hidden. A local-midnight timer rolls daily usage and emits `data:uncap`
without waiting for another request. Boot registers cap listeners, restores
module controls, evaluates the cap, then emits `data:ready`; saved polling may
start only after that event and only below the cap. Cap entry also pauses/aborts
town-label network work without erasing the user's label preference, and cap
exit retries it under the current view.

### 5.9 Offline shell publication has scope, build and operation ownership

Registration downloads only `sw.js`; shell bytes are fetched only after the
explicit, cap-checked button. Cache names encode the full registration scope and
`SHELL_BUILD`, with separate `-installing` and `-ready` destinations. Publication
copies a fully verified staging cache into a new ready cache; a failure deletes
only that partial destination. Cleanup may remove only older generations owned
by the same scope. An older worker finishing late cannot delete a newer build,
and `/a/` cannot touch `/b/`. The unscoped v23 fallback is read-only and eligible
only for the origin-root registration.

The page and worker use protocol 2 with one durable operation id and
`offlineShellReservationV1`. `VERIFY_SHELL` is only a snapshot, so
`CACHE_SHELL` rechecks readiness inside the worker single-flight before asking
the page to reserve bytes. Joiners reuse the existing operation; reloads rejoin
or reconcile it; stale reservations expire. Do not restore a fixed whole-install
timeout or charge each retry.

Both sides do still need a way out, because "no timeout at all" strands the
install just as badly. One same-origin asset that never settles used to leave
the worker's single flight pending forever: every later `CACHE_SHELL` joined a
dead flight, and the button stayed disabled at "Saving offline copy…" with the
reservation already charged, until the tab was reloaded. Two deliberately
different mechanisms fix that, and the difference is the point:

- The **worker** owns a *per-asset* deadline (`SHELL_ASSET_TIMEOUT_MS`) around
  the fetch and its `put`, aborting where it can. It is a stranding backstop,
  not a performance budget: tripping it costs bytes the user already paid for,
  so it sits far beyond any plausible transfer of one shell file on a slow
  metered link. Per asset, never for the install as a whole.
- The **page** does not time out at all. It re-asks with `VERIFY_SHELL` every
  `INSTALL_WATCH_MS`; still installing this operation means keep waiting, and
  only an answer that no install is running releases the control. A page-side
  timeout that abandoned a worker still downloading is exactly what made a
  retry ambiguous about who had already paid.

Updates call `skipWaiting()`/`clients.claim()`, but UI ownership still waits for
the incoming controller. A `controllerchange` generation guard verifies the
specific current controller after every await before exposing or performing a
reload. Merely reaching `installed` is not permission to reload through the old
cache-first controller.

**The offline copy's bytes are never added to the usage ledger.** A worker's own
fetches are invisible to the meter, so the page stores an immutable
`shellUsage.<op>.reserve` hold (the full `OFFLINE_SHELL_BYTES`) before the
worker's first fetch. The worker then publishes sequenced receipts: a
conservative per-asset estimate *before* each fetch and the real body size
after it, then `settled`. Totals count `max(reserve, spent)` while an operation
is active and exactly `spent` once settled, so a failure refunds only the
unused hold, never bytes that may have crossed the wire (H01). Only the
highest-sequence receipt is ever read, and `reconcileShell` refuses a
lower-or-equal sequence, which is why a late progress message cannot
resurrect a hold.

Storage is kept bounded to match (J05). A new receipt replaces the older ones
for its operation, so an install leaves two keys, not fifty. A settled
operation from before the previous month is deleted at load, but only once
this document's session baseline already covers its full amount; the month of
slack protects a long-lived peer tab's session meter. `clearHistory` deletes
reset baselines (`shellUsageReset.<epoch>`) from superseded epochs under the
same "epoch is still ours" re-read as the ledger cleanup.

**Every shell edit needs a `SHELL_BUILD` bump — this one bit for real.** The
2026-09 remediation rewrote most of the shell but left the build at 36, and a
complete v36 copy is served cache-first. Every user who had saved an offline
copy kept running the pre-fix app, online or offline, and the fixes simply did
not exist for them (J10; bumped to 37, then 38 with the follow-up fixes). `selftest.html`'s `EXPECTED_SHELL_BUILD`
must move with it; `selftest-bootstrap.test.js` enforces that pairing, but
nothing can detect a forgotten bump itself.

### 5.10 A gesture spends money too

Every button in this app quotes a price before it spends. Pan and zoom did not,
because they are gestures rather than buttons — and they moved the single most
expensive source in the app. The basemap was also the only source with no
`WX.data.capHit` check anywhere, so it kept downloading after the cap was hit
while every other module had stopped.

The cost is a cliff, not a slope, and the adapter has a non-obvious camera
contract: leaflet-maplibre-gl renders its 512px world at **Leaflet zoom - 1**.
Leaflet z4 therefore fetches source z3, z8 fetches source z7, and source-z8
overzoom begins after Leaflet z9. The old model counted 256px screen tiles at
the displayed zoom and used one z8 weight for every request. It both mispriced
the wide gate and undercounted the meter exactly where tiles are broadest.

Re-sampled 2026-08-26 with browser compression against the live 2026-08-23
planet build across NYC, Seattle, Oklahoma City, open Pacific and open Atlantic:

| source zoom | observed bytes (five locations) | cautious meter mean | preflight ceiling |
| --- | --- | --- | --- |
| z3 | 115,763–535,514 | 260 KB | 640 KB |
| z4 | 21,288–195,109 | 130 KB | 320 KB |
| z5 | 2,772–196,325 | 110 KB | 280 KB |
| z6 | 78–183,354 | 90 KB | 280 KB |
| z7 | 78–185,884 | 85 KB | 280 KB |
| z8 | 78–154,886 | 88 KB | 280 KB |

`mapview.basemapCost()` uses the 512px footprint, the camera offset, per-zoom
means and per-zoom ceilings. `radar.renderCosts()` consumes that quote instead
of duplicating the math; `core.tileBytesFor()` parses versioned and unversioned
planet tile URLs and meters the matching per-zoom mean. A measured average may
raise the sampled value but never lower it.

So the rule is now the same as everywhere else in the app. The basemap is a
snapshot bought for one view: `movestart`/`zoomstart` drops it, and `moveend`
either buys a cheap view back silently or offers an expensive one at a quoted
price. A refused/capped/off/unavailable view gets a faint zero-network grid, a
persistent explanation on the map, an accessible announcement, and an explicit
`paused`/`off`/`unavailable` state in Layers. It must never collapse to the
near-black Leaflet background while the Street map switch still looks simply
on. Four consequences worth keeping:

- **Dropping has to happen at `movestart`, not `moveend`.** MapLibre follows the
  map as it moves and requests the new view's tiles on the way, so by `moveend`
  the bytes are already committed. There is no later point at which a gesture
  can still be refused.
- **The auto-load limit is also a share of what is left.** A fixed threshold
  protects a 5 MB cap and ignores a 50 MB one; `BASEMAP_CAP_SHARE` means a
  nearly exhausted cap starts asking about views it would otherwise wave
  through, without the user configuring anything.
- **A stale basemap is the same class of lie as a stale radar frame.** Freezing
  the old view's tiles under moved radar would have been cheaper than dropping
  them, and would have shown the user somewhere they are not.
- **MapLibre bounds use its camera, not Leaflet's.** Leaflet remains 4–17 so
  every weather raster is legal; the adapter receives 3–16. Giving both the
  same 4–17 range clamps/misaligns the broadest and closest views.

Because the layer is now built more than once per map, it must be handed its own
copy of `OPENFREEMAP_STYLE`: MapLibre normalizes the style object in place, and
a second instance sharing the first one's leftovers is a hazard that did not
exist when the layer was built exactly once.

## 6. External data sources and their traps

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
- `KCRI` is deliberately absent from the site table: it is the Radar Operations
  Center's research testbed, in no public feed, and sits 26 km from downtown
  Oklahoma City — close enough to win "nearest site" for the whole metro.

**RainViewer (composite reflectivity)**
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
- The app requests **512px** tiles with Leaflet's `tileSize` still at 256 (a
  retina trick for sharper upscaling). Measured: 84–92 KB over active weather,
  1.1 KB over clear sky, against ~27 KB for the 256px equivalent.
- Sends `Content-Length` and `cache-control: max-age=172800` on tiles, so its
  real per-tile size is readable. OpenFreeMap vector resources and **IEM do not
  expose a dependable encoded size** to ordinary browser JavaScript; those
  remain honest estimates unless worker/resource timing supplies a real size.

**NASA GIBS / GOES overlay**
- `goes.js` is independent of radar and opt-in. A replacement is attached at
  opacity zero and may commit only after the visible tile cycle has at least one
  success and a 50% success ratio. The previous dated layer stays authoritative
  until then.
- Leaflet starts a new `loading` → `load` cycle after every pan/zoom/location
  move. Health is therefore per cycle, not a one-time admission check. An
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
  unless the service explicitly exposes it. IEM's metadata JSON carries
  `meta.valid` but no server-now value. Do not make mocks more privileged than
  production: the CORS-filtered path is a first-class regression case.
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
configured proxies are rejected for served HTTP(S) builds; `file://` may use an
explicit HTTPS identifying proxy because it has no same-origin server path.
Credentials, query/hash-bearing endpoints, the public origin itself and `/` are
rejected. The browser-side queue is defense in depth, not the deployment-wide
policy control. Don't make search type-ahead or restore automatic reverse lookup.

**Provider identity/distribution** — OpenFreeMap, OpenMapTiles,
OpenStreetMap/ODbL, RainViewer and IEM/NWS credits are always visible and linked.
Leaflet, MapLibre GL, and the Leaflet binding licenses live under `vendor/`.
OpenFreeMap's public service is keyless and registration-free. RainViewer's free API is personal/educational/
small-community only; the owner confirmed personal, educational, low-volume
use. Commercial/high-volume use needs owner-negotiated terms or a replacement.
NWS requires an application User-Agent, which browser JS cannot set; the owner
accepted direct browser access to preserve portable copy-and-open/hotspot use.
Do not add a proxy unless that portability requirement changes, and do not
pretend the ordinary browser User-Agent provides application identity.

**OpenFreeMap basemap** — MapLibre GL 5.24.0 and the Leaflet binding 0.1.3 are
vendored because CDN dependencies would break the offline shell. `mapview.js`
uses a local label-free style and caps the OpenMapTiles source at z8, then
overzooms it: regional roads and water are enough radar context, while full z11
vector detail made one view too expensive for hotspot use. The binding's camera
is one zoom below Leaflet and its vector footprint is 512px; the exact sampled
means/ceilings and mapping are in §5.10. The current source-z3 ceiling is 640 KB
because a 535,514-byte compressed tile was observed; using the former flat
280 KB z8 ceiling underquoted the broadest view. MapLibre worker timing is used
when available, with a five-second estimate fallback tied to the same request
occurrence when browsers hide it. Do not change `maxzoom`, adapter bounds, tile
footprint, or weights independently; remeasure payload and request count first.

**Overpass** — hands out 504s in bursts and takes 4–10 s under load. Three
mirrors are tried in turn (`OVERPASS_ENDPOINTS`); a failure advances to the next
rather than asking the same busy server twice, and the chosen index sticks for
subsequent queries.

## 7. Bugs already fixed — do not reintroduce

Every one of these was a real defect found in this codebase. They cluster
tightly around the invariants above.

| Symptom | Cause |
| --- | --- |
| Velocity showed clear skies over storms | 4-letter site id; IEM returns a transparent tile for unknown sites |
| Velocity would have shown 2022 weather as live | `N0U` frozen but still served |
| Radar invisible until the user touched the timeline | `showFrame` guarded on `open`, which is still false during the first load |
| Colour key missing until something re-rendered | Same `open` mistake, different function |
| Two products stacked on the map, mislabelled | Product loaders didn't re-check `product` after awaits |
| Blank map under a caption naming a frame | Pan during a frame load purged the layer being awaited |
| Kentucky's tornado warning shown over Seattle | Alert render didn't re-check location after the await |
| Old location's alerts left in the list | Location handler cleared badge/banner but not the list |
| Zombie map downloading tiles while "radar is off" | `frameLayerFor` called `mapview.ensure()` |
| Visible frame deleted after a poll | `frameIdx` treated as stable across a rolling frame list |
| Miami permanently reporting Oklahoma weather | Conditions cache key read `WX.state` after two awaits |
| Data meter overcounting API traffic 5.3× | Measured decompressed bodies |
| Cost estimates understating radar 4× | 256px tile weight for 512px tiles |
| 4.2 KB spent on a plain page load | Conditions listened to `alerts` instead of `alerts:checked` |
| Three arrow presses advanced one frame | Target computed from `frameIdx`, which lags the await; then commits raced |
| Three `R` presses launched three loads | `open` set only at the end; keyboard path bypassed the button disable |
| Cap reset promised resumption that never happened | Nothing recorded what had been running |
| Editing a file appeared to do nothing | No cache headers + SW `cache.addAll` reading through the HTTP cache |
| A 5 MB cap silently reset on every reload | The counter it measured against lived only in memory |
| Meter re-charged for cached tiles after a reset | `resetData` cleared `seenTiles` along with the totals |
| Forecast button quoted 5× its real cost | The figure was a guess; the endpoint is 1.3 KB gzipped |
| Flood and winter warnings drew nothing on the map | `drawWarnings` skipped any event with no named style |
| Expired warnings held the banner and the badge indefinitely | Nothing ever re-examined an alert after it was rendered |
| Every clock read in the browser's zone | `/points`' `timeZone` was fetched and discarded |
| Alert county lists clipped mid-line | `-webkit-line-clamp` without a matching `max-height` |
| A `</script>` inside a test string blanked `selftest.html` | The HTML parser does not know about JS string literals |
| Reload over a daily cap restarted alerts; midnight never cleared it | Cap listeners/restoration ran after the first evaluation, with no rollover timer |
| Load radar then switch product produced a blank “open” map | Opening was outside `loadGen`; it now settles the latest selected product before commit |
| Fresh profiles selected every loop frame | Missing storage was coerced to `0`; absence now means four while an explicit `0` is preserved |
| Repeated A/W shortcuts launched duplicate paid requests | Button disable was mistaken for serialization; public paid actions now use `WX.singleFlight` |
| Closing immediately lost the latest usage burst | Batched totals had no `pagehide`/hidden flush |
| A cached restart suppressed a genuinely new warning | Cached/persisted ids were not treated as the first fresh response's baseline |
| GPS/pin/manual location silently disclosed coordinates | Reverse naming was automatic; it is now a priced explicit, cached, rate-limited action |
| SITE selected during opening left reflectivity labels and no layer | Product changes now invalidate the opening generation and the opener retries the winner |
| Forecast/hourly ignored the °F/°C control | Loaded period arrays were discarded instead of normalized and re-rendered |
| A failed shell file could replace a complete offline cache | Install treated non-OK as success and activation deleted caches outside WX-SCOPE |
| Null observation values rendered as zero after validation | Numeric conversion must reject null before `Number(null)` coercion |
| A stored `"false"` restored polling, labels and alert-linked refreshes | Preferences were read by truthiness; `WX.store.get` returns any JSON value |
| A failed alert check left the badge, banner, title and summary speaking for an older response | `showFailure` replaced the list only, and had no last-success record |
| An IEM outage looked like clear skies, probed three sites and never backed off | `fetchValidTime` returned `null` for 404, 500, timeout and bad JSON alike |
| A slow device clock accepted and drew a two-hour-old single-site scan | Freshness was `Date.now() - epoch`, with no source clock and no future bound |
| A failed SITE→COMPOSITE switch left the site image under the composite tag with no age | The relabel happened before the outgoing layer was torn down |
| A new worker could not use a complete older shell it had deliberately retained | `readyCache()` only ever looked at the current version's caches |
| A repeatedly 404ing station bought a points/stations remap on every retry | A fresh mapping that still 404s was treated as obsolete rather than terminal |
| A future-dated grid-point cache stayed valid indefinitely | Its age was negative, and only an upper bound was checked |
| Screen readers re-announced the same tornado warning twice a minute | The alert list and banner were live regions whose countdowns tick every sweep |
| The opt-in tile probe's second request never reached the meter | `measureTile` fetched outside `countBody` and its timing entry was deduplicated away |
| A same-origin geocoder proxy was charged twice and billed to the shell | `sourceFor` returned shell for every same-origin URL before testing endpoints |
| A cache-evicted tile re-downloaded for free, undercounting the cap | `seenTiles` suppressed a URL for the whole session, including proven transfers |
| An unchanged alert collection kept expired warnings alive | `AlertCollection.updated` was mistaken for server-now; only a bounded readable response clock is authoritative (D01) |
| An alert survived past CAP `expires` | The later of `ends`/`expires` was chosen; the earlier valid terminal time now wins (D02) |
| A malformed HTTP-200 alert body announced all-clear | `features` was not structurally validated before commit/cache (D03) |
| A warning cached on one side of a boundary appeared on the other | A 0.05° tolerance replaced exact fixed-four point identity (D04) |
| Direct IEM imagery trusted the device clock | HTTP `Date` is not CORS-safelisted; single-site imagery is now refused without response-owned source time (D05) |
| Failed radar tiles looked like clear sky | Leaflet aggregate `load` also follows errors; visible tile success/error ratios now gate commit and preserve verified imagery (D06) |
| Two tabs lost usage and disagreed on the cap | Each rewrote one shared snapshot; additive epoch ledgers and storage reconciliation now coordinate them (D07) |
| Rapid same-URL tiles were free, while a late timing double-charged one request | Correlation used URL/time heuristics instead of occurrence ids/state (D08) |
| Moving during radar open committed the old nearest site | Location did not invalidate the opening generation (D09) |
| A poll silently undid a manual radar-site choice | The transition left the old site authoritative until its await finished (D10) |
| Panning mid-swap exposed an unloaded replacement | The view change removed the awaited layer but the continuation still hid the verified one (D11) |
| A units toggle resurrected conditions after refresh failure | Failure changed only the DOM and left the old model authoritative (D12) |
| Conditions tests asserted a source clock production cannot read | Mocks exposed cross-origin `Date`; the CORS-filtered device/unverified path is now explicit (D13) |
| A delayed old-station observation overwrote a newer remap | Observation commit did not verify metadata generation (D14) |
| Search results reopened after manual/GPS/saved selection | Applying a location did not abort/invalidate the outstanding search (D15) |
| Separate tabs could violate Nominatim's aggregate rate limit | Public direct geocoding relied on per-document throttling; the endpoint is now proxy-only (D16) |
| Clearing a cap left offline copy disabled | Re-entry into a one-shot service-worker initializer skipped control reconciliation (D17) |
| A slow offline install timed out and each retry reserved another 2 MiB | Reservation lifetime followed the UI request rather than one durable worker operation (D18) |
| One deployment/old worker deleted another shell generation | Origin-global cache names lacked registration-scope/build ownership (D19) |
| Update reload could still be served by the old worker | UI acted on `installed` instead of controller change plus re-verification (D20) |
| Changed bytes could receive 304 within one mtime second | The server had only `Last-Modified`; it now uses content SHA-256 ETags (D21) |
| A known location still said “Set a location” | Alerts initialized from event timing rather than current location state (D22) |
| Importing `serve.py` parsed a tool's unrelated arguments | CLI parsing ran at module import instead of under `main()` (D23) |
| An occupied port could open an unrelated page | `run.cmd` launched the browser before bind; `serve.py --open-browser` now owns the post-bind launch (D24) |
| Two overlapping history clears erased usage recorded after the newer one | `clearHistory()` pruned against its own captured epoch instead of re-reading the current one (E01) |
| Every reload stranded one permanent usage ledger key where Web Locks are absent | The fallback owner was random per document; it is now the tab's sessionStorage identity, with dead records collected (E02) |
| One hung shell asset disabled the offline button until a reload | Neither the worker's fetch loop nor the page's install promise had any deadline or recovery path (E03) |
| Saved-place, forecast and hourly results were silent to screen readers | The buttons named no region and only repainted markup; results now announce from the click path only (E04) |
| A malformed Overpass element put a town label on Null Island | `Number.isFinite(Number(el.lat))` accepts `null`, `''` and `[]`, all of which coerce to 0 (E05) |
| An alert with empty properties rendered as a permanent phantom warning | `validAlertFeature` never required an event name, and with no `ends`/`expires` it could not expire (E06) |
| A caller's `AbortSignal` to `trackedFetch` was silently discarded | It assigned its own controller's signal over `opts.signal` instead of chaining, unlike `quietFetch` (E07) |
| A forecast press during a station remap did nothing at all, with no message | The continuation correctly discarded its result, and a press in that window joined the same doomed flight (E08) |
| The basemap kept downloading after the data cap was hit | It was the only source in the app with no `capHit` check anywhere; every other module already stopped (E09) |
| One accidental zoom-out could spend a whole 5 MB cap | Pan and zoom are gestures, so they never went through the rule that spending needs a visible trigger and a quoted price (E09) |
| Zooming out produced a featureless black map while Street map remained checked | The wide-view data gate existed only inside a closed Layers menu; the surface had no persistent zero-network state or priced action (G01) |
| DATA/GOES prices described the zoom being left | `map:viewchange` fires before Leaflet changes zoom; destination pricing now uses `map:viewsettled` (G02) |
| Wide basemap views were underquoted and undercounted | The cost model ignored the binding's `Leaflet - 1` camera and 512px footprint, while the meter assigned every source zoom the z8 average (G03) |
| A retained GOES image stopped ageing after a failed refresh | Status repainted only on unrelated events and failure text masked the visible timestamp; a live ticker now preserves both (G04) |
| Hiding/changing GOES left a candidate fetching for up to five seconds | The candidate was local to one async call rather than a globally cancellable pending layer (G05) |
| One GOES refresh failure disabled future automatic East/West selection | Rollback stored the concrete displayed satellite as a manual override instead of restoring the policy that selected it (G06) |
| A pan could leave all GOES tiles failed while status still said healthy | Only the first tile cycle was admitted; committed layers now validate every later Leaflet loading cycle (G07) |
| The copied GOES summary disagreed with the live layer age | It ignored readable source-clock skew and always claimed device-clock/unverified age (G09) |
| A failed or retried offline install permanently overcharged the cap | The reservation was an irreversible ledger debit; it is now a provisional hold settled by sequenced worker receipts (H01) |
| A forecast remap froze conditions on "reading nearest station…" | One metadata generation invalidated every flight; the observation now owns its station identity (H02) |
| Opening radar flipped the badge to "on" while the caption kept the old state | `openRadar()` set no interim caption before its first await (H03) |
| F5 reloaded the whole page while the shortcuts dialog was open | The modal check ran before the raw-phase F5 lookup (H04) |
| Unnamed CSP directives (style, frame, form…) were unrestricted | No `default-src`; the policy now names every directive (H05) |
| Two GOES refreshes bought two probe sequences and discarded the first | Every refresh superseded the last; identical band/satellite/place flights now join (I01) |
| The copied summary called a failed GOES view healthy | `summary()` omitted tile health and refresh failure (I02) |
| Yesterday's "Tonight" forecast looked current | Periods carried no date, issue time or expiry (I03) |
| A °F/°C switch reopened a closed hourly strip | Rendering and visibility were the same flag (I04) |
| The GOES refresh button was disabled at the cap while F5 still worked | The dedicated button gated on `capHit`; manual actions are allowed over the cap (I05) |
| GOES re-announced its whole status every 15 seconds | The ticking status paragraph was itself a live region (I06) |
| "Checking alerts…" stayed under a newly chosen place | Only a *current* request cleared the status line; the `location` handler now does (J01) |
| "Paused at cap" appeared with automatic checks off | `ui.js` and `alerts.js` both wrote one summary; `alerts.js` now owns it (J02) |
| Escape could not close the hourly detail from outside it | `ui.js` called a `WX.conditions.closeDetail` that did not exist (J03) |
| A saved-place alert with no end time read "Until … 1969" | `new Date(null)` is the epoch; missing expiry is "n/a" (J04) |
| Each offline install left ~50 storage keys forever | Every receipt was stored under its own key and nothing pruned them (J05) |
| Cancelling a radar site change left the picker naming an undrawn site | Cancel cleared the transition before its rollback could run (J07) |
| Radar/GOES failures printed raw HTTP errors inline | Diagnostics now sit behind the existing Details disclosures (J09) |
| None of the 2026-09 fixes reached users with a saved offline copy | Shell files changed but `SHELL_BUILD` stayed 36 (J10) |

## 8. Testing

`selftest.html` (served, not `file://`) now finishes through a top-level rejection
handler and runs deterministic checks: pure functions, time zones, `WX.geo`,
NEXRAD integrity, poller visibility/backoff/retune, cap/midnight/product/default/
single-flight/new-alert/unit regressions, async-guard and accessibility semantics,
the ground rules, and **the `$('…')` scrape**. Ids assembled at run time remain in
`DYNAMIC_IDS`.

`tests/verify.ps1 -NodePath <node> -PythonPath <python>` syntax-checks every app
script and `sw.js`, then runs real UI boot ordering, fake-clock cap/midnight
lifecycle, full service-worker install/activate/fetch/message behavior,
cross-tab and per-occurrence accounting, fetch/body lifetime, location races,
conditions ownership, map schema/cap safety, radar tile/lifecycle behavior, CSP,
ETags, launcher ordering and malformed-request regressions. None contacts
upstream.

The focused harnesses are the ones to extend rather than duplicate:

| File | Covers |
| --- | --- |
| `tests/accounting-occurrence.test.js` | Same-origin API attribution, tile occurrence accounting, per-source-zoom OpenFreeMap fallbacks, and the cost of each measurement probe (cache hit, opaque, error, abort). |
| `tests/cross-tab-accounting.test.js` | Concurrent additive ledgers, storage synchronization, cap tightening, reset/compaction ownership including overlapping clears, and midnight rollover. |
| `tests/no-lock-ledger.test.js` | The no-Web-Locks path across *boots*: one key per tab over many reloads, additivity between tabs and duplicated tabs, and collection of out-of-window records. Each boot is a fresh VM context over one shared localStorage. |
| `tests/fetch-body-lifetime.test.js` | Timeout and caller-abort ownership through body consumption; non-OK, malformed-body and connection-state classification. |
| `tests/alerts-regression.test.js` | D01–D04/D22 clock, expiry, schema, exact-point cache and unchecked-provenance behavior, plus malformed cache/fallback state. |
| `tests/location-races.test.js` | Search/reverse aborts, stale completion ownership, proxy validation, persisted/saved-place schemas and geocoder response validation. |
| `tests/conditions-metadata.test.js` | Cached grid-point validation, observation source clock, and bounded metadata remaps for observation/forecast/hourly. |
| `tests/conditions-regressions.test.js` | Failed/empty/malformed observation and period model clearing, summary provenance, periodic age repaint and metadata identity. |
| `tests/conditions-state-ownership.test.js` | A→B→A lifetime generations, manual/automatic refresh ownership, station-remap races in both directions, and the announcements that follow a completed, failed or abandoned press. |
| `tests/mapview-safety.test.js` | Overpass/polygon structural validation — including junk elements inside a *successful* payload — cap-driven label abort/resume, plus the exact MapLibre offset/512px quote, settled-view event, persistent wide/cap/off/failure states, priced authorization and low-data switch (§5.10). |
| `tests/radar-freshness.test.js` | Metadata classification (404 vs 500 vs timeout vs bad JSON), probe count during an outage, source-clock freshness, transactional switching. |
| `tests/radar-lifecycle.test.js` | Opening/location/site/view ownership and visible tile success/error admission for composite and site products. |
| `tests/goes-overlay.test.js` | Independent GOES opt-in/pane ownership, recurring/source-clock age and tile-cycle health, retained-date failure status, automatic satellite-policy rollback, settled-view pricing, and immediate pending-layer cancellation. |
| `tests/ui-accessibility-layout.test.js` | Named help/Layers dialogs, connected lower-corner control, explicit accessible basemap fallback/state, satellite-neutral names, and the 320×256 reflow contract. |
| `tests/ui-service-worker.test.js` | Offline-control cap reconciliation, durable reservation/rejoin behavior and controllerchange ownership. |
| `tests/sw-install.test.js` | Atomic scoped/build publication, generation-safe cleanup, ready-before-reserve, fallback and protocol behavior. |
| `tests/server-hardening.test.py` | CSP split, malformed requests, import safety, occupied-port launch and content ETags including `/` → `index.html`. |
| `tests/shell-budget.test.js` | The shell on disk against `OFFLINE_SHELL_BYTES` with its declared margin; reports the measured total and headroom. |
| `tests/shell-accounting.test.js` | The real `core.js` in several tabs over one localStorage: provisional holds, partial/retry billing, reload, reset, cap release, and receipt/record compaction (H01, J05). |
| `tests/ui-boot.test.js` | The real `ui.js` boot order, cap-intent snapshots, F5 ownership with a dialog open, and keyboard auto-repeat policy. |
| `tests/audit-2026-09-05.probe.js` | Entry point that runs `conditions-state-ownership` and `goes-overlay` for the I01–I06 desired behaviour, and checks the GOES live-region markup. |

Two further suites need a real browser, so they are not in `verify.ps1`. Run
`python serve.py 8781`, then `node tests/ux-browser.test.js` and
`node tests/accounting-browser.test.js`. They find `playwright` on the module
path or in the bundled Codex runtime, and a local Chrome or Edge (or
`WX_BROWSER_BIN`).

| File | Covers |
| --- | --- |
| `tests/ux-browser.test.js` | Every provider request fulfilled by a fixture. Onboarding, the summary dialog, saved places, alert context and failure recovery, forecast/hourly visibility, layer status/parity/history, the J01–J04 status and Escape fixes, and restored layouts from 1280×720 down to 320×256. Writes screenshots and `report.json` to `.work-backlog/ux-browser/`. |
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
for (const k in m._layers) { const l = m._layers[k]; if (!l._url) continue;
  if (l._url.includes('rainviewer') && l.options.opacity > 0) refl++;
  if (l._url.includes('mesonet')  && l.options.opacity > 0) site++; }
```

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

## 9. State on disk

Everything is in `localStorage` under the `wxscope.` prefix:

| Key | Holds |
| --- | --- |
| `location`, `savedPlaces` | The current place and the saved list. |
| `alertCache`, `seenAlertIds` | Versioned 6-hour offline alert cache with exact fixed-four query point and bounded clock provenance; ids already announced. |
| `seenAlertLocation` | The coordinates `seenAlertIds` belongs to; a different place gets a fresh silent baseline. |
| `alertPoll` | `{on, mins, adapt}` for the alert poller. `on`/`adapt` must be literal booleans (§5.7a). |
| `radarProduct`, `radarPollSec`, `radarAdapt`, `radarOpacity`, `loopFrames` | Radar preferences. |
| `goesBand`, `goesSat`, `goesOpacity` | GOES overlay band, optional **manual** East/West override, and opacity. Absence of `goesSat` means automatic longitude policy; a failed refresh must preserve that absence. |
| `legend`, `townLabels`, `units`, `notify`, `condWithAlerts` | Display preferences. |
| `basemap` | Whether the street basemap may load at all. Gates the app's most expensive source, so it is read through `WX.store.bool` (§5.7a, §5.10). |
| `usage` | Read-only migration base for pre-ledger installs. Do not resume whole-record writes. |
| `usageEpochV2`, `usageBase.<epoch>`, `usageLedger.*` | Current reset generation, immutable compacted base, and additive per-document usage records (§5.8). |
| `dataCapState` | Versioned shared `{v, mb, scope}` cap state. `dataCap`/`dataCapScope` remain migration inputs only. |
| `tileBytesV2`, `measureTiles` | Measured per-tile sizes, and whether to measure. v1 records used a different divisor and are discarded on read. |
| `geocodeCache`, `geocoderEndpoint` | Last 60 validated forward/reverse results; explicit compliant Nominatim proxy endpoint (never the public origin or `/`). |
| `offlineShellReservationV1` | Durable protocol-2 shell install operation/version/reservation timestamp used to rejoin or reconcile after reload. |
| `shellUsage.<op>.reserve`, `shellUsage.<op>.receipt.<seq>` | The offline copy's immutable hold and its latest worker receipt. Never in the additive ledger; only the highest sequence is kept, and old settled operations are pruned (§5.9). |
| `shellUsageReset.<epoch>` | Per-operation spent snapshot taken by a history clear, so pre-clear offline bytes stay out of the new epoch. Only the current epoch's is kept. |
| `sidebarCollapsed`, `panel.<id>`, `disclosure.<id>` | Panel folding, and the open/closed state of each named settings disclosure (`details.settings[id]`). |
| `wx.<lat>,<lon>` | Per-location NWS grid point: station, city, **time zone**, forecast URLs and `cachedAt`; expires after seven days. Carries `v` — bump `META_VERSION` when the shape changes. |

All access is guarded — private browsing throws on `localStorage`.

## 10. Where to go next

The historical findings and verification evidence live in [AUDIT.md](AUDIT.md),
including the C01–C14 and D01–D24 remediations. [FIXLIST.md](FIXLIST.md) is the
live tracker: the E–J series, the Q usability work, per-item dispositions with
test evidence, and the manual checks that remain (real screen-reader speech and
participant walkthroughs). Direct
NWS access and personal educational RainViewer use are accepted owner decisions.
CARTO was replaced by keyless OpenFreeMap. Any future commercial/high-volume
distribution must still re-check the affected weather-provider terms.

In rough order of value:

1. **Lightning.** The obvious remaining gap next to reflectivity. Blocked on
   finding a free tile source whose terms permit this use — that search is the
   task, not the plumbing.
2. **A fallback for the composite.** RainViewer is a single point of failure for
   the only product with history. Any replacement needs the same
   timestamp-and-staleness discipline before it is allowed to draw.
3. **Severity filtering in the watchlist**, and printing each result in its own
   zone rather than the active location's.
4. **A dBZ-labelled key for `N0B`.** IEM renders the NWS standard ramp, so unlike
   RainViewer's palette the thresholds are real and publishable. Worth confirming
   against their colour table before putting numbers on screen.

Deliberately not done: a velocity or single-site loop (§6 — the source publishes
no history, and this has now been checked properly so nobody need check again),
a bundler, and any phone layout.

## 11. Before you call it done — updating this file

This project has no CI, no types, and a test suite that deliberately covers only
what can be checked without a network. What stops the same bug being written
twice is this document. Treat it as part of the change, not as paperwork after
it, and be specific: "handled edge cases" helps nobody, while "IEM answers
unknown sites with a transparent tile, not a 404" saves a day.

Work down this table. Most changes touch two or three rows, not all of them.

| If you changed… | Update |
| --- | --- |
| Anything that fetches | §2's spending rule in practice: a visible trigger, a cost estimate, a DATA-panel row. Add the measured size to §6 and the README's data-source table — **measure it, don't guess**; the forecast button was wrong by 5x for exactly that reason. |
| Module boundaries or load order | The §4 table, and the note about `location.initUI()` running first. |
| Anything using `WX.on` / `WX.emit` | The §4 events table. An event whose payload meaning is subtle (`alerts` carries only unexpired features) needs that spelled out. |
| Added a JS file | §4 table, the `<script>` order in `index.html`, `SHELL` in `sw.js`, and `JS_FILES` in `selftest.html`. |
| Built a DOM id at run time | `DYNAMIC_IDS` in `selftest.html` — a regex cannot see it, so the scrape will pass while the app throws. |
| A `localStorage` key | The §9 table. If it is the per-location grid-point cache, bump `META_VERSION` too, or every place already visited keeps the old shape forever. If the value gates anything that spends, read it through `WX.store.bool`/`pick`/`int` (§5.7a) — never by truthiness. |
| Anything in the `SHELL` list, or a shell file's size | `SHELL_BUILD` in `sw.js`, and re-run `tests/shell-budget.test.js`: it prints the measured total and the remaining headroom under `OFFLINE_SHELL_BYTES`. If the margin is gone, raise the constant *and* the figure the offline button quotes together. |
| How an age is derived | §5.2a. Freshness goes through the module's source-clock reconciliation, rejects implausibly future timestamps, and says "unverified" when no source clock was available. A bare `Date.now()` age is a bug now, not a shortcut. |
| Added a radar product | §5.2 (wire it into `renderAge`), its legend and caption, the product table at the top of `radar.js`, and the README's product list. |
| Discovered feed behaviour | §6. **Including negative results.** "There is no archive at this endpoint, here is the probe that proves it" is worth more than most positive findings, because otherwise the next person re-derives it from scratch — as the `N0S_1` entry now prevents. |
| Fixed a real bug | One row in §7: symptom, then cause. Keep it to the line that would have stopped you writing it. |
| Learned an ordering or lifetime rule the hard way | §5. If you needed a fourth race-guard mechanism, say why the three existing ones didn't fit. |
| Ruled something out | §10's "deliberately not done", with the reason. Otherwise it comes back as a good idea every six months. |
| A shell file (markup, CSS, JS, icons) | `SHELL_BUILD` in `sw.js`. Forget this and your change appears not to exist — see Trap 1. |
| Behaviour a user sees | `README.md` as well. The two files have different jobs: README is what it does, this is why it is built that way. |

Two habits worth keeping, both of which paid off in this codebase already:

- **Probe upstream before you build on it.** A `curl` against the live feed costs
  a minute and has twice now overturned an assumption that would otherwise have
  become a feature — most recently a velocity loop that no endpoint can serve.
- **Write down what surprised you, while it is still surprising.** By the time
  you have worked around something it feels obvious, and that is precisely when
  it stops getting written down.

## 12. Status checkpoint — 2026-09-10

Every confirmed finding in [FIXLIST.md](FIXLIST.md) is fixed, with regression
coverage: H01–H05, I01–I06 and J01–J10. The Q01–Q20 usability work is
delivered: the "weather not checked" card, header Change location, settings
disclosures, the layer status strip, free Show/Hide of loaded forecasts, the
summary dialog, saved-place nicknames/Undo/replacement, Latest
available/History, and consistent loading/failure/Retry/Details feedback. The
shell build is 38.

`tests/audit-2026-09-05.probe.js` no longer reproduces faults. It is the
desired-behaviour entry point for I01–I06 and runs inside `verify.ps1`.

What automation cannot close:
- real screen-reader speech (live-region structure is tested, speech and
  queuing are not);
- the participant usability walkthroughs listed in FIXLIST;
- rechecking the `file://` basemap in browsers other than Chromium.

Keep FIXLIST as the place new findings are recorded and dispositioned.
