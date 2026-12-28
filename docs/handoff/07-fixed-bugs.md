# §7. Bugs already fixed — do not reintroduce

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

Every one of these was a real defect found in this codebase. They cluster
tightly around the invariants above.

| Symptom | Cause |
| --- | --- |
| Automatic picked GOES-East for Guam and Show area zoomed out for alerts split at the date line (#104) | The satellite cutoff stopped at 180° and the map measured only the unshifted longitude span. Keep GOES-West across the date line and compare both spans before fitting an alert. See `tests/satellite.test.js` and `tests/mapgl.test.js`. |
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
| `run.cmd` said "install Python 3.7 or newer" with Python 3.11 installed and working | The "no Python" message sat in an `if not defined PY_CMD ( … )` block, and its line `(file://)` had an unescaped `)`. cmd ended the block there, so the rest of the message, `pause` and `exit /b 1` ran even after Python was found. The parentheses are gone, and `server-hardening` now rejects an unescaped parenthesis in any echo inside a block |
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

| Expired alerts and forecast periods were too faint to read | They were dimmed with element-level `opacity`, which dims the text as well as the chrome; the alert name landed on 2.23:1. De-emphasis is a measured colour token now, guarded by `tests/css-contrast.test.js` (K02) |
| The README quoted a first conditions read at ~7.5 KB and GIBS at "three probes per load, two per poll" | Both predate the code: the app budgets ~10 KB (up to ~12.5 KB after the metadata TTL) and walks back up to seven times after the stated-time probe (K10) |
| The on-map radar strip never said STALE, and printed a future-stamped frame as "0s old" | The strip called `WX.fmtAge()` directly instead of classifying the age, and `fmtAge` clamps a negative age to `0s`. One `ageState()` helper now serves both the strip and the title-bar readout, so they cannot disagree (K01) |
| A poll that removed single-site imagery left the Layers tag on "Radar · on", the button on "Refresh radar" and the DATA row marked spent | The poll path reaches `showNoSiteData()`/`ageSiteFrame()`, neither of which called `renderCosts()` or `renderRefreshState()`; those surfaces repainted only on unrelated events (K03) |
| The on-map layer strips stayed neutral grey during "update failed", "imagery unavailable here" and "gaps unknown" | Both strips set `warn-note`, which the stylesheet only applies as `.note.warn-note`. `.layer-status` defines `warn` and `alarm`; the strips now take those from the same severity as their text (K04) |
| At the cap, the budget panel listed "loop playback" for single-site radar, which has no timeline at all | `pausedWork()` keyed on `WX.radar.open` alone; it now asks `WX.radar.hasLoop`, which is true only for a frame product holding more than one frame (K07) |
| Pressing Check conditions left the map card saying "Weather not checked for [place]" over a panel showing current conditions | `ui.js` had subscribed to a `conditions` event since the card existed, and nothing in the app ever emitted it. `conditions.js` now emits `{checked}` wherever an observation commits or clears (K05) |
| A Tornado Warning and a Small Craft Advisory looked identical in the watchlist | The saved-place row carried severity in colour alone, and the details dialog had no `.watch-alert.<severity>` rule at all, so every alert drew with the same yellow border. Both now print the severity word, and the dialog mirrors the main list's `.alert.*` colours (K06) |
| Every "Save offline copy" downloaded an 18.8 KB icon nothing uses | `icons/apple-touch-icon.png` was in `SHELL`; no HTML, manifest, CSS or JS referenced it. `shell-budget` checked only that referenced assets are cached, never the reverse, so dead entries passed (K08) |
| Dead code and hidden markup described behavior the app does not have | `mapview.restoreLabelsPref()` had no caller but a comment claiming radar.js used it, and `#priceValue`/`#priceDetail` were permanently `hidden` while `renderCosts` wrote to them on every repaint and a test asserted a span no user can see. All removed; the satellite/radar wording that only the hidden span carried moved to the visible `#radarActionCost` (K11) |
| On Python 3.7/3.8 the page half-loaded on every reload, with no message | `serve.py` stripped the weak-validator prefix with `str.removeprefix`, which is 3.9+, so the first `If-None-Match` request — i.e. any reload — raised `AttributeError` inside `send_head` and dropped the connection. `run.cmd` accepted any Python 3, and its `py -3` branch checked nothing at all. The prefix is a slice now, both launcher branches require 3.7+ and say so, and `server-hardening` covers the weak, list and wildcard spellings (K09) |
| The single-site key showed cyan and blue for light echoes while the map drew them grey-blue, and velocity's strongest winds had colours the map never uses | Both keys assumed the NWS standard ramps. IEM renders `N0B`/`N0S` with its own palettes, published as `GIS/legends/N0B.gif` and `N0S.gif`. The keys are now read off those legends, checked against live tile pixels, and `N0B` is numbered 0-80 dBZ (#25). Re-sample the legend if IEM's palette changes |
| Every layout reflow or window resize dropped and re-bought the whole basemap, and could pop the view-spend gate — twice the basemap tiles on a plain radar open | MapLibre's `resize()` fires `movestart`/`moveend` just like a real pan, both from the app's `invalidateSize()` and from MapLibre's own ResizeObserver, and those were relayed as `map:viewchange`/`map:viewsettled`. `js/mapgl.js` turns MapLibre's observer off (`trackResize: false`), runs its own, and tags every resize so it is not relayed (#22) |
| A GPU reset or sleep would re-download every radar frame, GOES and the basemap with nothing asked | Restoring a lost WebGL context re-applies the whole style, which rebuilds every source. `js/mapgl.js` relays the restore as a view change (movestart, then moveend once the style is back), so viewspend holds the rasters and the basemap rule prices it like any gesture (#22) |
| A failed weather tile (404, network error, undecodable body) made MapLibre fetch its parent, then grandparent, down to z4 — paid tiles Leaflet never asked for, each restarting the tile-health cycle — and an undecodable one first counted as loaded | MapLibre requests parents for an ideal tile that *errored*. The `wxtile://` handler now decodes every tile itself with `createImageBitmap`, reports any failure as `tileerror`, and hands MapLibre a transparent tile instead of an error. Aborted tiles are no outcome and never close a cycle with `load` (#22) |
| Stepping a radar frame, a poll or product switch, or a GOES band switch while the view-spend gate was up bought the gated view with nothing accepted | The gate held only the layers registered at `map:viewchange`; a layer built afterwards was never held, and `viewspend.adopt()` had no caller. `radar.js` and `goes.js` now adopt every tile layer they build, `viewspend.js` releases adopted layers with the rest, and a wait held by the gate is paused rather than timed out, so it reads "paused for this view" instead of failed imagery (#41) |
| Single-site radar (`N0B`/`N0S`) was refused in every real browser: "its response clock is not available to browser JavaScript" | IEM sends `Date` but not `Access-Control-Expose-Headers`, so the browser hides it and the one-hour cutoff could never be verified (§5.2a, correctly). `serve.py` now proxies only the ~150 B metadata file at `/iem/ridge/<SITE>/<CODE>_0.json` and forwards IEM's own `Date` as `X-Upstream-Date`, never its own clock; `radar.js` reads only that header on this response. Tiles stay direct (#38) |
| A failed alert check said the same thing three times ("could not check NWS alerts" in the list, again in the stale line, and "Could not check NWS alerts … Use Check alerts to retry" below), and the screen reader heard "No active NWS alerts" for a check that never answered | Three surfaces each wrote the failure independently. `js/alerts.js` now states it once: the list headline when nothing is left to show ("Could not check NWS alerts · no confirmed alert list", with "Last attempt … ago" beneath), or the unchanged yellow stale line over a retained result. `#alertRequestStatus` carries only the Details disclosure; the Check alerts button is the retry and quotes the price. The failed-state announcement names the failure instead of "No active NWS alerts" |
| With MapLibre missing (truncated vendor file, stale shell), radar stayed enabled and the map said "needs WebGL" instead of "map library did not load" (#63) | `js/mapgl.js` defined `window.L` unconditionally, so every `typeof L === 'undefined'` guard was dead. It now defines `L` only when `window.maplibregl` exists |
| A fresh composite reopened after a failed SITE poll read "UNCONFIRMED — source unreachable" and offered **Retry radar** (#53) | `closeRadar()` reset frames and failure state but not `siteUnconfirmed`; only the site-product paths cleared it |
| Panning during the ~955 KB places download re-enabled its Download button, and a second press (or the search prompt) bought the file again (#48) | `WX.gazetteer.download()` had no in-flight guard; it now shares one promise per kind, and the labels button shows "Downloading…" while it runs |
| City search listed the first five matches in state-alphabet order, so Springfield MO/IL never showed (#47) | `gazetteer.search()` stopped at the first five in file order. It now ranks all matches at query time: exact before prefix, then population descending (no estimate last), keeping only the top five by insertion. Full state names after a comma ("Portland, Oregon") are also accepted |
| Watchlist rows kept naming a Tornado Warning long after it expired (#50) | `checkSaved()` filtered expiry once; `shownList()`/`renderWatchRows()` never re-checked. Now both filter on `clockNow(row.clock)` every paint and `sweep()` repaints when a row's live set changes (§5.3). Test: `tests/alerts-regression.test.js`. |
| Choosing the place you were already at (Home in saved places, "View this location") wiped its alerts and conditions until the next paid check (#51) | `apply()` in `js/location.js` always emitted `location`, which every listener treats as a move. It now compares the normalized coordinates with `WX.state`; when equal it updates only the label, persisted record and map centre and does not emit, keeps the existing checked/not-checked wording, and calls `WX.mapview.ensure()` if no map exists yet (what mapview's listener would have done). A->B->A still does not restore A's alert cache: `alertCache` holds one point, which B's check overwrites |
| SITE/VEL cost was quoted at the current zoom, but opening zooms out to z9, so a z11 map under-quoted by up to 4x (#52) | `renderCosts` priced `tilesForLayer(...)` at the live zoom while `openSiteProduct({fit:true})` buys the z9 view. `tilesForLayer` takes a `zoomCap`; `quoteZoomCap()` caps site products at `SITE_VIEW_ZOOM` until a site layer is showing and no product switch is in flight; the Single-site and Velocity buttons carry their own storm-view price in `title`/`aria-label` (a switch while open also zooms out). Test: `tests/radar-site-quote.test.js` |
| A GOES image still loading when a gesture started was neither held nor priced; zoom out within seconds of turning GOES on bought the z7 view (~625 KB) with no gate (#57) | `goes.js` `targets()` returned only the committed `layer` and `quote()` returned null until `open`. `targets()` now returns `[layer, pendingLayer]` and `quote()` prices a load in flight (`requested && loading && pendingLayer`), so the candidate is held at the gesture and released with the rest |
| Screen readers never heard the data cap was reached, and toasts / "Summary copied." were silent (#61) | The cap note sits in closed `<details>`; `#toast` was `hidden` (display:none) until its text changed, and `#summaryStatus` had no role. Cap now announces via always-rendered sr-only `#capAnnounce`; the toast is faded (`.toast-off`), never `hidden`, with text set after a tick; `#summaryStatus` is `role="status"` |
| The ~955 KB places download aborted at 12 s on a slow link (re-charged on every retry), and a body finishing 10-12 s after headers was charged twice (#49) | `trackedFetch` took one 12 s wall clock for headers *and* body, and the API occurrence claim lasted a fixed 10 s from headers. `trackedFetch` now accepts `idleTimeoutMs` (headers still 12 s; then the deadline is no body bytes for that long, re-armed per chunk; gazetteer uses 15 s), and tracked/quiet fetches hold the occurrence claim until the request settles. `sw.js` shell path has its own 5-minute deadline and is unchanged |
| A radar poll firing during a product switch, tile-size reload or manual refresh took a newer load generation, making that load stale and leaving the caption on "loading reflectivity…" (#54) | `check()` in `js/radar.js` only skipped `siteTransition`. It now also returns early while `switchBusy` or `refreshBusy` is set. Regression: poll-mid-refresh case in `tests/radar-lifecycle.test.js`. |
| Layer opacity set while the WebGL context was lost was never re-applied, so radar frame and caption disagreed after wake and a GOES slider change was lost (#58) | `TileLayer.setOpacity` skips the paint update while `_styleReady` is false, and MapLibre restores the style snapshot from the moment of loss. The `style.load` handler in `js/mapgl.js` now re-applies `_opacity` for every `TileLayer` when `_restoring`. Regression: context-restore section of `tests/mapgl.test.js`. |
| `layer.held` was always `undefined`, so the held checks in `radar.js` `whenReady` and `goes.js` were dead code (#80) | `get held()` inside `Object.assign(TileLayer.prototype, ...)` copies the getter's value, not the getter. It is now defined with `Object.defineProperty` in `js/mapgl.js`. The `radar.js`/`goes.js` branches were reviewed and behave as designed (held and on map: pause the timeout and recheck). Regression: `held` reads in `tests/mapgl.test.js`. |
| In Unmetered mode, reopening the app on a saved place (or going back to one) never checked its alerts: "Location set; check alerts." or an old cached list, with no banner for a live warning | `WX.alerts.everChecked` exposed the internal "a seen-id baseline exists" flag, which is restored from storage, and `ui.js` `autoLoad()` read it as "alerts were checked". The getter now returns a separate flag set only by a successful check for this place in this page session. Regression: `tests/alerts-regression.test.js`, and M02b in `tests/ux-browser.test.js` |
| Storm motion said "Reaches you in ~90 min" for a cell that had already arrived | `describeMotion()` in `js/radar.js` counted the arrival from the later frame's timestamp, not from now, so it was late by the age of the frame. It now takes that age off, names the clock time, and says so when the time has passed. Regression: `tests/radar-lifecycle.test.js` |
| Radar and GOES tiles cut off mid-download (pan, zoom, a frozen scan, a dropped connection) were metered as nothing, so the cap undercounted | `_loadTile()` in `js/mapgl.js` charged only after the whole body arrived. Once headers have arrived the tile is now charged its Content-Length, or the estimate without one; only an abort before headers is free (the policy from #56). Regression: section 4 of `tests/mapgl.test.js` |
