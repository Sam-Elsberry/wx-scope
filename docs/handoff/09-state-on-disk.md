# §9. State on disk

*Part of the WX-SCOPE handoff docs — see the [index](README.md).*

Everything is in `localStorage` under the `wxscope.` prefix:

| Key | Holds |
| --- | --- |
| `location`, `savedPlaces` | The current place and the saved list. A saved place is `{lat, lon, name}` plus an optional `zone`: the IANA zone of the place itself, recorded from that place's own `/points` response while it is the active location. A zone `Intl` cannot use is dropped on read, and absence is normal — the watchlist then prints in the active location's zone and says so. |
| `alertCache`, `seenAlertIds` | Versioned 6-hour offline alert cache with exact fixed-four query point and bounded clock provenance; ids already announced. The cache stores whole features, so `parameters` rides along; emergency tags are derived from it on render and are not a stored field (no cache version bump). |
| `seenAlertLocation` | The coordinates `seenAlertIds` belongs to; a different place gets a fresh silent baseline. |
| `alertPoll` | `{on, mins, adapt}` for the alert poller. `on`/`adapt` must be literal booleans (§5.7a). |
| `radarProduct`, `radarPollSec`, `radarAdapt`, `radarOpacity`, `loopFrames` | Radar preferences. `radarProduct` can also be set at boot by a share-link hash (04); no new key. |
| `radarDataSaver` | Whether the composite is requested at 256px instead of 512px (#17). It decides what every radar tile costs, so it is read through `WX.store.bool` and defaults to `false` — the sharp imagery is the default until the user chooses otherwise (§5.7a). |
| `radarSiteHistory` | Whether single-site scans replaced during the session are kept to step back through. Only the preference is stored; kept scans themselves live in memory and never survive a reload, a map move, a site/product switch or closing radar. Read through `WX.store.bool`, default `false` (§5.7a). |
| `goesBand`, `goesSat`, `goesOpacity` | GOES overlay band, optional **manual** East/West override, and opacity. Absence of `goesSat` means automatic longitude policy; a failed refresh must preserve that absence. |
| `legend`, `townLabels`, `units`, `notify`, `condWithAlerts` | Display preferences. `units` (`'imperial'`/`'metric'`) is app-wide: read through `WX.units()`, written by `WX.setUnits()`, which emits `units`. The choice is held in memory (read from storage once), so the toggle still works when the write is refused; persisting is best-effort. |
| `basemap` | Whether the street basemap may load at all. Gates the app's most expensive source, so it is read through `WX.store.bool` (§5.7a, §5.10). |
| `usage` | Read-only migration base for pre-ledger installs. Do not resume whole-record writes. |
| `usageEpochV2`, `usageBase.<epoch>`, `usageLedger.*` | Current reset generation, immutable compacted base, and additive per-document usage records (§5.8). |
| `dataCapState` | Versioned shared `{v, mb, scope}` cap state. `dataCap`/`dataCapScope` remain migration inputs only. |
| `metered` | The header's **Metered / Unmetered** switch. `true` is the app as §2 describes it. `false` (the default since the owner asked for it) lifts the view-spend and basemap ask thresholds, hides button price tags, and loads alerts, conditions and radar when a location is set (`js/ui.js` `autoLoad`). A set data cap still applies either way. Parsed with `WX.store.bool` (§5.7a). |
| `viewSpendLimitKB` | The KB above which a pan/zoom asks before spending on radar/GOES (§5.10). One of the offered steps, or `0` for "never ask" — a deliberate choice, not an unset value. Anything else is discarded for the 384 default (§5.7a). |
| `tileBytesV2`, `measureTiles` | Measured per-tile sizes, and whether to measure. v1 records used a different divisor and are discarded on read. Keys are a source (`rainviewer`) or a source variant (`rainviewer@256`), because a learned average belongs to the tile size and not only to the host; a record whose key names no bucket this build defines is discarded with the v1 ones. |
| `geocodeCache`, `geocoderEndpoint` | Last 60 validated forward/reverse results; explicit compliant Nominatim proxy endpoint (never the public origin or `/`). |
| `offlineShellReservationV1` | Durable protocol-2 shell install operation/version/reservation timestamp used to rejoin or reconcile after reload. |
| `shellUsage.<op>.reserve`, `shellUsage.<op>.receipt.<seq>` | The offline copy's immutable hold and its latest worker receipt. Never in the additive ledger; only the highest sequence is kept, and old settled operations are pruned (§5.9). |
| `shellUsageReset.<epoch>` | Per-operation spent snapshot taken by a history clear, so pre-clear offline bytes stay out of the new epoch. Only the current epoch's is kept. |
| `sidebarCollapsed`, `panel.<id>`, `disclosure.<id>` | Panel folding, and the open/closed state of each named settings disclosure (`details.settings[id]`). |
| `wx.<lat>,<lon>` | Per-location NWS grid point: station, station name, city, **time zone**, forecast URLs, station `elevation` (metres from the stations response, or `null`; validated to −500…9000 m) and `cachedAt`; expires after seven days. Carries `v` (currently **4**; v4 added `elevation`, which the pressure verdict needs) — bump `META_VERSION` when the shape changes. A record with any other `v` is deleted on read and the station is re-resolved on the next paid conditions refresh. |

All access is guarded — private browsing throws on `localStorage`.

**Cache Storage, not `localStorage`:** `wx-gazetteer-2024` holds the raw text
of whichever offline city/ZIP Gazetteer dataset(s) (`js/gazetteer.js`) the user
has downloaded — a separate cache name from the versioned `wx-shell-*` app
shell, so `sw.js`'s shell-generation cleanup never touches it and the download
survives every shell upgrade. Guarded like every other Cache Storage call:
unavailable in some private modes (and would have been on `file://`, unsupported
since #22), in which case the dataset simply re-downloads (with the same price
shown again) next time it is needed.

