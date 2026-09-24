# §5. Invariants

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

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
presentation. Location search/reverse additionally use request
sequences/controllers, and every `catch`/`finally` checks the same context as its
success path. Applying any location invalidates and aborts both late search and
reverse-name results. Service-worker UI continuations similarly bind to the
specific controller generation across verification awaits. Town labels (#19)
are a synchronous local lookup (`WX.gazetteer.placesIn()`), not a per-view
request, but the one-time places-index download it depends on still guards
against a superseded view the same way (`labelsSeq` in `mapview.js`).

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
- **One classification, every surface.** `ageState()` in `radar.js` decides the
  age phrase *and* its severity (`''` / `'warn'` / `'bad'`); both `renderAge`
  (title bar) and `renderMapStatus` (the always-visible on-map strip) render
  from it. Never call `WX.fmtAge()` straight into a status surface: it clamps a
  negative age to `0s`, which is how a future-stamped frame once read as fresh
  on the strip while the title bar said "timestamp ahead of source" (K01).
- **A status strip's colour class has to be one the stylesheet applies to it.**
  The on-map strips are `.layer-status`, which defines `warn` and `alarm`.
  `warn-note` is styled only as `.note.warn-note` and does nothing there (K04).
- **The caption, the timeline time, the legend and the layer on screen must
  always agree.** Several past bugs were exactly this disagreement. That
  includes the surfaces outside the map: when a poll removes imagery, the
  Layers tag, the Refresh/Retry label and the DATA rows have to be repainted
  too, since nothing else in the poll cycle touches them (K03).
- **With two sources on screen, "agree" means per source (#20).** The
  composite draws IEM inside its US coverage and RainViewer outside, and a
  frame can hold IEM at 16:10 beside RainViewer's newest, 16:00. Every
  describing surface — caption, status strip, timeline time, readout word,
  age, clock, colour key, storm-motion click times — reads
  `compositeOnScreen()`, which applies the same per-tile rule
  (`tileSources()`) the tiles were drawn by. So a straddling view names both
  sources with their own times (both are painted in one scheme, so there is
  one key); a view wholly outside the
  US prints RainViewer's time even on a frame IEM ran ahead with; the age is
  the oldest part's. Never print one source's time under the other's imagery,
  and re-describe on `map:viewsettled`, because a pan can change which sources
  are on screen without any fetch.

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
  labelled unverified age. Since #20 the composite has a readable clock where
  IEM draws it: IEM's scan listing states `generated_at` in its body, so a view
  drawn wholly from IEM is verified, and any view with RainViewer tiles on
  screen is not (`applyCompositeClock()`). IEM names a composite about a minute
  before its valid time, so a listed scan is admitted only once `generated_at`
  has reached it (its tiles are 503s until then). Single-site products have a hard one-hour cutoff and
  are conservatively refused when no readable source clock exists. Direct IEM
  responses always took this path (IEM does not expose `Date`), so the
  metadata now comes through `serve.py`, which forwards IEM's `Date` as
  `X-Upstream-Date` (#38). That response is judged by the forwarded header
  alone: its own `Date` would be `serve.py`'s, i.e. this device's clock, and
  `serve.py` sends none. No forwarded header still means refusal.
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

**Changing the composite tile size drops them all, including the visible one.**
A frame layer is built against one size's URL template and Leaflet will not
rewrite it, so a retained frame would keep buying 512px tiles on the next pan
while the interface said data saver (#17) — and every quote beside it would
describe the other size. `reloadForTileSize()` therefore tears every frame down,
clears `frameEpoch` before anything can describe a layer that is gone, and buys
the committed frame back at the new size. That reload is what the control quotes
before it is touched.

**A frame layer is cached by content, not by time (#20).** `frameLayers` is
keyed by `frameKey(frame)`, which for the composite is `time|RainViewer
generation|regional sources present`. The frame at 16:10 first shows
RainViewer's 16:00 outside the US and changes content when RainViewer
publishes 16:10; keyed by time alone, the cached layer would keep drawing the
old picture under the new description. A new key makes it a new frame, which
§5.6's rolling-window path already handles: the displayed layer stays until
the replacement has loaded. `shownKey`/`shownFrame` are the committed
identity; `frameEpoch` stays the committed *time*. Satellite frames have no
`key`, so theirs is the time, as before. For the same reason a skipped or failed IEM listing
carries the last good one forward (`carryForward()`): scans already listed
still exist, and letting one bad poll drop them changed every key, jumped a
history view to the newest frame and re-bought a cached loop. One case still
rebuilds on purpose: a frame IEM ran ahead with gets a new key when RainViewer
publishes that time, even in a view drawn wholly from IEM (a window of about a
minute, so rare).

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

They should not be reconciled. Both must account for the tile size actually
requested. The composite is **512px** by default and **256px** under the radar's
data saver (#17), and the two differ by roughly 3x, so every figure has to switch
with the setting: `radar.js` picks the ceiling *and* the measurement bucket from
`productSourceKey()`/`productAssumedBytes()`, and `core.js` keys a learned
average by `source@variant` rather than by host. Quoting one size at the other's
weight is the same failure in either direction — it either understates a stormy
view or makes the saver look like it saves nothing.

Since #20 the composite is priced **per source, per tile** (`framePrice()`):
each tile of the view (`viewTiles()`, the same count as `tilesForLayer()`)
costs RainViewer's ceiling, IEM's, or both at the seam, and the saver changes
only RainViewer's share. IEM's ceiling is per displayed tile, which is four
requests (`IEM_COMPOSITE_TILE_BYTES`, 192 KB: above both the worst displayed
tile measured, 147.3 KB, and four of the worst single request, 187 KB), and a learned `iem@comp` average is per request, so `regionalCeiling()`
multiplies it by four before the same `max()` rule. Before any metadata exists
a quote prices every regional source as present, which is the ceiling case:
in every tile class IEM costs at least as much as RainViewer alone.
`REFL_TILE_BYTES` rose from 90 to 96 KB when a 93,568-byte tile was measured.

The 256px ceiling is `REFL_TILE_BYTES / 2.5`, not a separately guessed number.
A ceiling has to stand on a worst case, and a quiet national radar picture
cannot produce one; the *ratio* between the sizes is what a quiet day can
establish. Sampled 2026-09-21 over 60 CONUS positions at z5-z7, at both sizes:
on tiles heavy enough to matter (above 10 KB at 512px) the 512:256 ratio ran
2.69-3.07. Dividing by 2.5 stays above the worst of those with margin.

When the optional tile measurement is on, it produces an *average*. Feeding that
straight into `renderCosts` would quietly turn the ceiling into an average and
break the promise that reality comes in under the quote. So `ceilingFor()` takes
`Math.max(assumed, measured)`: a measurement can raise the ceiling but never
lower it. A ceiling that is too low is a lie; one that is too high is merely
cautious.

### 5.7a A preference that gates spending is parsed strictly, never by truthiness

`WX.store.get()` returns whatever valid JSON is in storage, so the *string*
`"false"` is truthy. Several consumers read exactly that way, and a corrupt or
hand-edited value could therefore restore alert polling or alert-linked
condition refreshes, which spend money on their own. (Town labels, #19, are a
local lookup with no per-view spend; only their one-time places-index
download is priced, and it is gated the same way as every other download.)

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
start only after that event and only below the cap. Town labels (#19) no
longer have per-view network work for the cap to pause: `WX.gazetteer.download()`
itself refuses at the cap the same way the offline-shell save button does, and
that is the only place a cap can affect them.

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

> **Unmetered mode (the default).** While the header reads **Unmetered**
> (`WX.metered.on === false`), `viewspend.js` `allowanceBytes()` and
> `mapview.js` `basemapAllowance()` drop their fixed thresholds, so gestures
> never ask. A set cap still applies through the same cap-share rule, and
> `capHit` still refuses. Everything below describes Metered mode.

Every button in this app quotes a price before it spends. Pan and zoom did not,
because they are gestures rather than buttons — and they moved the single most
expensive source in the app. The basemap was also the only source with no
`WX.data.capHit` check anywhere, so it kept downloading after the cap was hit
while every other module had stopped.

**This rule was applied to the basemap alone for a year, and that was a bug**
(#30). `radar.js` and `goes.js` never got the pre-move hold or the priced offer,
so one zoom-out level kept spending on the gesture: measured in #15 at a
1366×768 window over Oklahoma City, **449 KB of radar and 625 KB of satellite at
z7**, with nothing shown first. The DATA panel's "move this map" row did carry a
ceiling, but a row inside a collapsed panel is read after the money is gone,
which is the exact failure this invariant exists to forbid. `js/viewspend.js`
now applies it to the raster weather layers, with three things worth keeping:

- **The price the user answers is the combined one.** Neither radar nor GOES can
  see the other's quote, so the arbitration lives outside both. Each registers a
  label, a quote and the layers that would spend; neither learns how the hold
  works.
- **A weather raster layer is held, not destroyed.** The basemap has to be
  torn down because MapLibre requests its vector tiles *during* the move.
  Weather rasters are different: `js/mapgl.js` fetches their tiles itself via
  a `wxtile://` protocol handler, and a held layer's new requests wait in a
  queue instead of going out (`holdTiles()`/`releaseTiles()`), while the tiles
  already on screen stay usable — MapLibre keeps drawing loaded parent/child
  tiles in place of ones still loading. D11 in `tests/radar-lifecycle.test.js`
  pins that a view change must not hide the verified current frame. (Before
  #22 this was Leaflet: the gate suppressed `GridLayer._update`, and
  `_pruneTiles` with it, because a prune retains only neighbours of tiles at
  the current tile zoom and a suppressed update leaves none — an allowed
  prune would have dropped every retained tile and blanked the layer. Neither
  exists in the MapLibre-only renderer.)
- **A layer built while the gate is up joins the hold** (#41). The hold covers
  the layers each entry's `targets()` names at `map:viewchange`, and a frame
  step, a poll, a product switch, radar opening or a GOES band switch all build
  a *new* layer after that — one no hold had ever seen, which bought the gated
  view with nothing accepted. Every such layer is born in one place per module
  (`trackedTileLayer()` in `radar.js`, `tileCandidate()` in `goes.js`), and each
  hands it to `WX.viewspend.adopt()`; `viewspend.js` holds it and keeps it in
  its own set, because a candidate only joins `targets()` once it commits, and
  releases it with the rest. The hold was kept out of `mapgl.js` on purpose:
  the adapter holds what it is told to and knows nothing about which layers
  are paid, and a hold it applied on its own would need `viewspend.js` to
  release layers it never saw. Two consequences for the waiting side: a held
  layer has requested nothing, so its tile wait (`whenReady()` in radar,
  `tileCandidate()`'s `ready` in GOES) **does not count time spent held** and
  restarts in full on release — otherwise a paused frame would time out and be
  reported as failed imagery; and while it waits, the switch and the on-map
  strips read "paused", not "loading" or "still waiting".
- **Retention is not a promise of a picture.** One zoom-out level leaves the old
  tiles covering a quarter of the window; four levels leave a speck. The gate
  copy therefore says only that nothing has been loaded for the new view. Saying
  the old imagery "stays visible" would be a claim the app cannot keep, and a
  stale-imagery lie of the same class this section already forbids.

The threshold is a spending preference and is parsed under §5.7a: one of the
offered steps or `0` for "never ask", anything else discarded for the default.
The quote compares the **average** against it, not the ceiling — a gate that
fires on worst cases that rarely happen is a gate the user turns off.

A gated view has a third answer where a layer can offer one. An entry may
expose `cheaper()`, and radar's returns the same view at 256px (#17); the gate
substitutes that entry's share of the quote and leaves every other layer's
price alone, so the button names the real combined figure. It is **offered, not
taken**: it changes a stored preference and gives up sharpness, which is the
user's call, and an "offer" that is not actually cheaper is not shown. The
layer applies its own option before `loadCheaper()` hands the view back, so
what gets bought is what was quoted — radar rebuilds its frame at 256px and the
held 512px layer is gone before the release reaches it. The saver shrinks only
RainViewer's tiles (#20), so a view drawn wholly from IEM's US composite gets
no such offer: it would cost exactly the same.

The cost is a cliff, not a slope, and the adapter has a non-obvious camera
contract: `js/mapgl.js` renders MapLibre's 512px world at **displayed zoom -
1** (`ZOOM_OFFSET`), with every raster source declared at `tileSize` 256 so
the requested z/x/y still matches what Leaflet would have fetched. Displayed
z4 therefore fetches source z3, z8 fetches source z7, and source-z8 overzoom
begins after displayed z9. The old model (256px screen tiles at the displayed
zoom, one z8 weight for every request) both mispriced the wide gate and
undercounted the meter exactly where tiles are broadest.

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
near-black map background while the Street map switch still looks simply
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

