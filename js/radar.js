/* radar.js — the imagery layer: product switching, history playback, staleness
   reporting, storm motion, the smart auto-poll, and the cost estimates.

   Five products in two families. The three radar ones are not the same kind of
   thing as each other:
     refl — national composite reflectivity from RainViewer, with ~2h of past
            frames you can scrub and loop.
     site — single-site base reflectivity (N0B) from one NEXRAD via Iowa
            Environmental Mesonet. Native to zoom 9 rather than the composite's
            7, so it stays sharp where the composite goes soft.
     vel  — storm-relative Doppler velocity (N0S) from the same site. Velocity
            is only meaningful relative to one radar, so this shows the nearest
            site and its ~230km range, not the country.

   Three things about the IEM feed, all learned the hard way:

   1. It keys sites by the 3-letter id (TLX, not KTLX) and answers unknown
      sites with a *transparent tile* instead of a 404.
   2. The legacy product codes (N0U base velocity, N0Q base reflectivity) are
      frozen — TBW/N0U_0.png was last modified in September 2022 and still
      renders a convincing picture of that day's weather.
   3. The `_0` / `-0` suffix is not an index into history. `N0S_1.json` is a
      404 and the `ridge::TLX-N0S-1` tile is byte-identical to `-0`, so there
      is no archive to scrub here: single-site products are always exactly one
      scan, the current one. That is why the timeline is disabled for them
      rather than merely unimplemented.

   Together those are the nastiest failure mode this app can have: a stale or
   empty image that looks exactly like a live one. So a single-site product is
   never drawn without a timestamp from the source, and never drawn if that
   timestamp is old.

   The two satellite products come from NASA GIBS, and it is worth saying why
   that source was chosen over the several closer-to-hand ones, because the
   reason is this app's oldest rule:

     sat   — GOES ABI band 2, 0.64 um "red visible". Reflected sunlight: the
             sharpest thing ABI measures, and genuinely black at night because
             there is nothing to reflect.
     satir — GOES ABI band 13, "clean" longwave infrared. Emitted radiation, so
             it works identically day and night, and cold means high.

   GeoColor was the obvious first choice and is deliberately not used. Its
   daylight side is real, but after dark it composites a *static* city-lights
   base map under the infrared — lights that are not being observed, that do
   not go out in a blackout, and that sit on a map built to refuse anything it
   cannot date. A picture that invents its own content is exactly what the rest
   of this file exists to prevent, however good it looks.

   GIBS is time-indexed rather than "here is the current one": the timestamp is
   in the tile URL, an unavailable time answers 404 rather than serving
   something else, and — the part that decided it — the response echoes back
   `Layer-Time-Actual` and names that header in `Access-Control-Expose-Headers`,
   so browser JavaScript can actually read which imagery it was given. That is
   the opposite of the IEM trap above: here the source states, readably, what it
   just served, so a frozen raster cannot arrive wearing a current label.

   The latest available time is asked for with a HEAD request against the
   single zoom-0 tile. A HEAD carries no body, so the whole freshness probe
   costs an exchange of headers rather than the 46 KB the tile itself would —
   cheaper than any other metadata request in this app. Two consequences are
   handled elsewhere and are easy to miss: core.js must not charge the meter a
   HEAD's Content-Length (it describes the body a GET would have returned), and
   the empty body still has to be drained or the tracked-fetch wrapper never
   settles its timeout. Both are commented at their sites.

   What GIBS does not give us is a readable clock — `Date` is sent but not
   exposed — so satellite age is measured against this device and labelled
   unverified, exactly as the composite is. Frame *identity* is source-owned;
   only the arithmetic turning it into "42 min old" is ours.

   Satellite source verification remains in this module so there is one
   timestamp/availability path. The user-facing lifecycle now lives in
   goes.js: one latest snapshot in its own pane beneath radar, with its own age,
   price and status instead of borrowing the radar timeline. */

(function (WX) {
  'use strict';

  const $ = WX.$;
  // Price suffix for a button label; empty on an unmetered connection.

  const priceTag = s => (WX.metered ? WX.metered.tag(s) : s);

  // Beyond this, "nearest NEXRAD site" is meaningless (a European GPS fix would
  // otherwise silently compute the Azores site, 2000+km away). No free public
  // tile source for single-site radar exists outside the US NEXRAD network, so
  // we say so rather than loading a useless distant layer.
  const NO_SITE_COVERAGE_KM = 600;
  // How far out a site is still worth offering as a manual pick alongside the
  // nearest — NEXRAD sites sit roughly 200-300km apart, so this usually
  // surfaces 2-5 real neighbouring options in CONUS.
  const SITE_PICKER_RANGE_KM = 500;
  const GOOD_DOPPLER_RANGE_KM = 230;

  // A radar image with no age on it is how people end up driving toward the
  // storm they thought had passed.
  const STALE_WARN_S = 15 * 60;
  const STALE_BAD_S = 30 * 60;
  /* Satellite gets its own thresholds, and not as a courtesy. GIBS is a
     near-real-time archive rather than a live feed: measured 2026-08-23,
     GeoColor ran 35-60 minutes behind and clean infrared about 25-50, and that
     is before the publishing walk-back below steps further back again. Judging
     any of that against the radar's 30-minute STALE line would have painted
     every healthy satellite frame red, which teaches people to ignore the one
     colour in this interface that has to keep meaning something. These sit
     comfortably above the worst lag observed and still well below anything
     that would mean ingest has actually stopped. */
  const SAT_STALE_WARN_S = 90 * 60;
  const SAT_STALE_BAD_S = 150 * 60;
  // Refuse to draw a single-site scan older than this. A frozen raster is
  // indistinguishable from live weather by eye, so it must not reach the map.
  const SITE_MAX_SOURCE_AGE_S = 60 * 60;
  // A scan stamped further ahead than this is not "very fresh", it is wrong.
  // Its age is negative, so an unguarded comparison passed it as current.
  const SITE_MAX_FUTURE_S = 5 * 60;
  const SITE_MAX_PROBES = 3;            // metadata probes before giving up on a location
  const SITE_VIEW_ZOOM = 9;             // storm scale; tighter than this is mostly clutter

  const HIST_FRAME_MS = 620;            // dwell on an ordinary frame
  const HIST_END_DWELL = 3;             // the newest frame holds this many frame-times
  const TILE_WAIT_MS = 4000;            // give up waiting for a frame to finish loading
  const HOLD_RECHECK_MS = 250;          // how often a wait held by the view-spend gate looks again
  // A lone successful tile in a mostly failed view is still mostly blank. At
  // least half of the settled visible tiles must succeed before a replacement
  // is adequate; smaller partial gaps commit with an explicit warning.
  const MIN_TILE_SUCCESS_RATIO = 0.5;
  // RainViewer publishes a small, ascending history of Unix-second epochs.
  // Bound both allocation and identity: coercible values such as null/""/true
  // must never fabricate an epoch, and an absurd future time must never become
  // the authoritative newest weather image.
  const COMPOSITE_MAX_FRAMES = 32;
  const COMPOSITE_EARLIEST_EPOCH = 946684800; // 2000-01-01T00:00:00Z
  const COMPOSITE_MAX_FUTURE_S = 24 * 60 * 60;

  // While something Severe-or-worse is running, a two-minute-old picture is
  // too old. Tighten to this; never loosen past what the user asked for.
  const URGENT_POLL_MS = 60 * 1000;
  const RADAR_POLL_SECONDS = [60, 120, 300, 600];
  const DEFAULT_RADAR_POLL_SECONDS = 120;

  // Per-tile weights for the pre-flight estimates. These are worst cases, so
  // the quoted price is a ceiling — which means the reflectivity figure has to
  // be for the *512px* tiles this app requests, not the 256px ones. Measured
  // on the live composite: 256px = 27 KB, 512px = 84-92 KB over active weather
  // and 1.1 KB over clear sky. The 22 KB that used to be here was a 256px
  // number and understated a stormy view roughly fourfold, inverting the
  // guarantee. The data meter uses separate, *average* figures in core.js.
  // The source is capped at z8 and overzoomed to keep hotspot use bounded.
  // mapview owns the exact per-zoom quote because leaflet-maplibre-gl's camera
  // is offset by one zoom. This broad-tile value is only a compatibility
  // fallback for isolated builds/tests that do not expose mapview.basemapCost.
  const BASEMAP_TILE_FALLBACK_BYTES = 640 * 1024;
  const BASEMAP_SETUP_BYTES = 24 * 1024;
  const REFL_TILE_BYTES = 90 * 1024;
  /* Data saver (#17): RainViewer serves the same composite tile at either size,
     so the choice is purely sharpness against bytes. The 512px ceiling above
     stands on tiles measured over active weather; a quiet national picture
     cannot re-measure a worst case, so the 256px ceiling is derived from the
     ratio between the two sizes, which is what a quiet day *can* establish.
     Sampled 2026-09-21 over 60 CONUS positions at z5-z7, each at both sizes:
     on tiles heavy enough to matter (above 10 KB at 512px) the 512:256 ratio
     ran 2.69-3.07. Dividing the 512px ceiling by 2.5 therefore stays above the
     worst ratio observed, with margin — a ceiling too low is a lie, one too
     high is merely cautious (§5.7). It also lands well clear of the 27 KB
     measured directly on a 256px tile over active weather in #17. */
  const REFL_SAVER_TILE_BYTES = Math.ceil(REFL_TILE_BYTES / 2.5);
  const REFL_TILE_PX = 512;
  const REFL_SAVER_TILE_PX = 256;
  // The learned-average bucket the saver's tiles land in (core.js SOURCES).
  const REFL_SAVER_SOURCE = 'rainviewer@256';
  const SITE_TILE_BYTES = 30 * 1024;
  // Sampled from live GIBS tiles rather than assumed, and kept above the
  // observed range because these are ceilings. Both bands are greyscale, so
  // they are lighter than a colour composite: the visible band measured
  // 17-60 KB across zooms 2-7 of a fully sunlit CONUS, and clean infrared
  // 14-97 KB over the same scene. Night-side visible tiles compress to almost
  // nothing, but a ceiling has to quote the sunlit case.
  const SAT_TILE_BYTES = 70 * 1024;
  const SATIR_TILE_BYTES = 100 * 1024;

  /* ---------- GIBS ---------- */
  const GIBS_BASE = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best';
  // GOES ABI reaches GIBS on a ten-minute grid, so history is arithmetic on a
  // source-supplied timestamp rather than a published index. Thirteen frames
  // matches the composite's depth and lands at the same ~2h of scrubbable past.
  const SAT_CADENCE_S = 10 * 60;
  const SAT_FRAME_COUNT = 13;
  // West of roughly this meridian GOES-West sees the ground more squarely than
  // GOES-East does, and the difference is visible as smeared, leaning cloud
  // tops rather than as anything subtle. Both satellites are offered either
  // way; this only decides which one is proposed first.
  const GOES_WEST_LON = -104;

  /* ---------- products ----------
     `kind` is the one that drives behaviour, and it is about the shape of the
     source rather than about radar-versus-satellite: 'frames' means the source
     publishes a scrubbable series of dated images, 'site' means it publishes
     exactly one. Everything the timeline, the loop and the loop's price do
     follows from that distinction and from nothing else, which is why the
     satellite products got history for free and the single-site ones still
     cannot have it.

     `readout` is the word the title bar puts in front of the age, because
     these are three genuinely different claims: RainViewer states when it
     *generated* a composite, IEM when a radar *scanned*, and GIBS when the
     satellite *observed*. */
  const PRODUCTS = {
    refl: {
      kind: 'frames', tag: 'reflectivity', source: 'rainviewer', family: 'radar',
      nativeZoom: 7, tileBytes: REFL_TILE_BYTES, legend: 'refl',
      name: 'composite reflectivity', readout: 'image'
    },
    site: {
      kind: 'site', code: 'N0B', tag: 'site reflectivity', source: 'iem', family: 'radar',
      nativeZoom: 9, tileBytes: SITE_TILE_BYTES, legend: 'siteRefl',
      name: 'base reflectivity', readout: 'scan'
    },
    vel: {
      kind: 'site', code: 'N0S', tag: 'velocity', source: 'iem', family: 'radar',
      nativeZoom: 9, tileBytes: SITE_TILE_BYTES, legend: 'vel',
      name: 'storm-relative velocity', readout: 'scan'
    },
    sat: {
      kind: 'frames', tag: 'visible', source: 'gibs', family: 'satellite',
      nativeZoom: 7, tileBytes: SAT_TILE_BYTES, legend: 'visible',
      name: 'GOES red visible', readout: 'image',
      staleWarnS: SAT_STALE_WARN_S, staleBadS: SAT_STALE_BAD_S,
      tms: 'GoogleMapsCompatible_Level7',
      layers: {
        east: 'GOES-East_ABI_Band2_Red_Visible_1km',
        west: 'GOES-West_ABI_Band2_Red_Visible_1km'
      }
    },
    satir: {
      kind: 'frames', tag: 'infrared', source: 'gibs', family: 'satellite',
      nativeZoom: 6, tileBytes: SATIR_TILE_BYTES, legend: 'ir',
      name: 'GOES clean infrared', readout: 'image',
      staleWarnS: SAT_STALE_WARN_S, staleBadS: SAT_STALE_BAD_S,
      tms: 'GoogleMapsCompatible_Level6',
      layers: {
        east: 'GOES-East_ABI_Band13_Clean_Infrared',
        west: 'GOES-West_ABI_Band13_Clean_Infrared'
      }
    }
  };
  const PRODUCT_KEYS = Object.keys(PRODUCTS);
  const RADAR_PRODUCT_KEYS = ['refl', 'site', 'vel'];
  const SATELLITE_PRODUCT_KEYS = ['sat', 'satir'];

  let open = false;
  let product = 'refl';
  let siteLayer = null, siteMarker = null;
  let reflMeta = null, satMeta = null, frames = [], frameIdx = 0;
  let goesOverride = null;              // manual GOES-East / GOES-West pick
  let frameEpoch = null;                // seconds; null when the source didn't tell us
  let activeSite = null, siteOverride = null;
  let siteUnconfirmed = false;          // last verified scan retained through an outage
  let siteTransition = null;            // owns a manual site-picker transaction
  let tileHealth = null;                 // null, or visible-tile failure details
  let layerAboutBase = '';               // explanation before a tile-health warning
  let pendingIdx = null;                // frame being loaded, for queueing arrow keys
  let pendingSeq = 0;                   // owns pendingIdx across overlapping async loads
  let showSeq = 0;                      // only the newest showFrame may commit
  let histPlaying = false, histTimer = null, ageTimer = null;
  // Missing storage means four frames — the advertised, cheap default. Only an
  // explicitly saved 0 means "every frame", which is the most expensive thing
  // this app can do.
  let loopLen = WX.store.int('loopFrames', 0, 8, 4);
  if (loopLen !== 0 && loopLen !== 4 && loopLen !== 8) loopLen = 4;
  /* Data saver: request the composite at 256px instead of 512px. Off by
     default, because the sharp imagery is what the app promises unless the
     user chooses otherwise. §5.7a: a preference that changes what gets spent
     is read through `WX.store.bool`, so the string "false" cannot turn it on
     (or, worse here, leave it on and quote the wrong price). */
  let dataSaver = false;

  // Reflectivity frames, keyed by scan time. Kept alive between frames so the
  // loop is a change of opacity rather than a teardown and rebuild — that
  // rebuild was the stutter. Dropped whenever the view moves, because tiles for
  // the old view are worthless and would otherwise re-fetch en masse.
  const frameLayers = new Map();

  /* Kept single-site scans ("Keep earlier single-site scans", off by default).
     The source publishes only its current scan and keeps no archive we can ask
     for: the tile URL names the site's *latest* scan, whatever time it is
     requested. So a kept scan is the exact layer that was drawn, left on the
     map at zero opacity like a cached composite frame, and frozen (mapgl.js
     freezeTiles(): held for good, in-flight tiles discarded) so it can never
     fetch again — any tile it re-fetched would be
     the source's newest scan under an older scan's label. Stepping is an
     opacity swap that costs nothing; a tile that was never loaded stays blank.
     Dropped on map:viewchange for the same reason as loop frames (§5.5). */
  const SITE_HISTORY_MAX = 30;
  let keepSiteHistory = false;
  let siteHistory = [];                 // oldest first: { layer, epoch, site }
  let siteHistIdx = null;               // index being viewed; null = live scan
  let siteHistNote = '';                // why kept scans were last cleared

  // Radar metadata is paid traffic regardless of which UI path requested it.
  // Coalesce identical requests and serialize different ones so refresh,
  // polling, and product switches never overlap metadata fetches.
  const metadataByKey = new Map();
  let metadataTail = Promise.resolve();
  function radarMetadata(key, load) {
    if (metadataByKey.has(key)) return metadataByKey.get(key);
    const request = metadataTail.catch(() => {}).then(load);
    metadataByKey.set(key, request);
    metadataTail = request.catch(() => {});
    request.then(() => {
      if (metadataByKey.get(key) === request) metadataByKey.delete(key);
    }, () => {
      if (metadataByKey.get(key) === request) metadataByKey.delete(key);
    });
    return request;
  }

  const poller = WX.Poller(check, { onState: renderPollNote });

  /* ================= the source clock =================
     Everything about radar freshness used to be measured against
     `Date.now()`. A machine an hour fast rejected a current scan as too old; a
     machine an hour slow accepted a scan almost two hours old as current and
     drew it. That is not a cosmetic clock error — the single-site loader makes
     a draw-or-refuse decision from it, and drawing an old raster is the single
     worst thing this app can do.

     A cross-origin `Date` response header is *not* CORS-safelisted. RainViewer
     and IEM both send one on the wire, but browser JavaScript sees null unless
     the service explicitly exposes it (or the request is routed through a
     same-origin proxy). Composite imagery may still be shown with an
     "unverified" age because it is a labelled history product. Single-site
     imagery has a hard one-hour safety cutoff, so it is refused when the
     response clock cannot be verified.

     IEM exposes nothing (#38), so its single-site metadata goes through
     serve.py's same-origin pass-through, which copies IEM's own `Date` into
     `X-Upstream-Date`. That response reads *only* the forwarded header: its
     `Date` is serve.py's, which is this laptop's clock again. */
  let radarClockSkewMs = null;      // client time minus the source clock

  // serve.py's same-origin pass-through for IEM single-site metadata (#38).
  // Registered so the DATA panel charges it to IEM, not to the shell.
  const IEM_RIDGE_PROXY = 'iem/ridge/';
  try {
    if (WX.registerApiPath && typeof location !== 'undefined') {
      WX.registerApiPath(new URL('iem/', location.href).href, 'iem');
    }
  } catch (e) { /* non-fatal: worst case it is attributed to "other" */ }

  const UPSTREAM_DATE = 'x-upstream-date';

  function sourceClockSkew(res, headerName) {
    // Return response-owned provenance. Async callers install it only after
    // their generation/product/layer wins; merely receiving a stale response
    // must never change the age of the imagery currently on screen.
    let header = null;
    try { header = res && res.headers ? res.headers.get(headerName || 'date') : null; }
    catch (e) { return null; }
    const serverNow = header ? Date.parse(header) : NaN;
    return Number.isFinite(serverNow) ? Date.now() - serverNow : null;
  }

  function radarNowS() {
    return (Date.now() - (Number.isFinite(radarClockSkewMs) ? radarClockSkewMs : 0)) / 1000;
  }

  function clockVerified() { return Number.isFinite(radarClockSkewMs); }

  function P() { return PRODUCTS[product]; }
  function isSiteProduct() { return P().kind === 'site'; }
  // A product whose source publishes a dated series rather than one current
  // image. The timeline, the loop, the loop's price and the view-change frame
  // drop all key off this and not off which product is selected.
  function isFrameProduct() { return P().kind === 'frames'; }
  function isSatProduct() { return P().source === 'gibs'; }
  // The data saver is RainViewer-specific: it is a property of that tile API,
  // not of frame products in general, and GIBS publishes one size only.
  function isCompositeProduct() { return P().source === 'rainviewer'; }
  function saverActive() { return dataSaver && isCompositeProduct(); }
  function compositeTilePx() { return dataSaver ? REFL_SAVER_TILE_PX : REFL_TILE_PX; }
  // The metadata object the current frame list came from. showFrame refuses to
  // run without one, because a frame list outliving its metadata is how a
  // layer gets built against the wrong host.
  function frameMeta() { return isSatProduct() ? satMeta : reflMeta; }

  function staleWarnS() { return P().staleWarnS || STALE_WARN_S; }
  function staleBadS() { return P().staleBadS || STALE_BAD_S; }

  /* ---------- which satellite ---------- */
  function defaultGoes(lon) {
    // The western half of the globe from 104°W continues past the date line
    // to 76°E. Guam and the western Aleutians have positive longitudes.
    if (!Number.isFinite(lon)) return 'east';
    return lon < GOES_WEST_LON || lon > GOES_WEST_LON + 180 ? 'west' : 'east';
  }
  function goesSat() { return goesOverride || defaultGoes(WX.state.lon); }
  function satLayerId() { return P().layers[goesSat()]; }
  function goesLabel(which) { return which === 'west' ? 'GOES-West' : 'GOES-East'; }

  function compositeData(value) {
    if (!value || typeof value !== 'object') return null;
    let host;
    try {
      const u = new URL(String(value.host));
      if (u.protocol !== 'https:' || !(u.hostname === 'rainviewer.com' || u.hostname.endsWith('.rainviewer.com'))) return null;
      host = u.origin;
    } catch (e) { return null; }
    const raw = value.radar && value.radar.past;
    // RainViewer historically used decimal frame ids and switched to
    // hexadecimal ids in August 2026. Keep the segment narrowly constrained
    // while accepting both published forms.
    if (!Array.isArray(raw) || !raw.length || raw.length > COMPOSITE_MAX_FRAMES) return null;
    const latestAllowed = Math.floor(Date.now() / 1000) + COMPOSITE_MAX_FUTURE_S;
    const past = [];
    let previousTime = -Infinity;
    for (const frame of raw) {
      if (!frame || typeof frame !== 'object' || typeof frame.time !== 'number' ||
          !Number.isFinite(frame.time) || !Number.isInteger(frame.time) ||
          frame.time < COMPOSITE_EARLIEST_EPOCH || frame.time > latestAllowed ||
          frame.time <= previousTime || typeof frame.path !== 'string' ||
          !/^\/v\d+\/radar\/[0-9a-f]+$/i.test(frame.path)) return null;
      past.push({ time: frame.time, path: frame.path });
      previousTime = frame.time;
    }
    return { host: host, radar: { past: past } };
  }

  function loadCompositeMetadata() {
    const url = 'https://api.rainviewer.com/public/weather-maps.json';
    return radarMetadata(url, async () => {
      const res = await WX.trackedFetch(url);
      const clockSkewMs = sourceClockSkew(res);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = compositeData(await res.json());
      if (!data) throw new Error('no valid frames published');
      data.clockSkewMs = clockSkewMs;
      return data;
    });
  }

  /* ================= satellite metadata =================
     One HEAD against the zoom-0 tile, asking for the reserved time `default`.
     GIBS answers with `Layer-Time-Actual`, which is the newest imagery it
     actually holds for this layer, and exposes that header to cross-origin
     JavaScript. No body crosses the wire.

     Two things this deliberately does not do. It does not read the available
     time range from GetCapabilities: the smallest form of that document for
     one layer is a megabyte of ten-minute timestamps, which is a fifth of the
     cap this app exists to defend. And it does not fall back to the device
     clock when the header is missing — without a source-stated time there is
     no imagery identity, so there is nothing to draw. */
  function satelliteTimeOf(res) {
    const stated = res && res.headers ? res.headers.get('layer-time-actual') : null;
    const ms = stated ? Date.parse(stated) : NaN;
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }

  // The tile the layer will ask for over the user's location, in the standard
  // slippy scheme GIBS uses for GoogleMapsCompatible. Keyed off the saved
  // location rather than the live map centre so panning does not churn the
  // metadata cache: this only has to name a tile that is genuinely in view.
  function tileAt(lat, lon, z) {
    const n = Math.pow(2, z);
    const clampLat = Math.max(-85.05, Math.min(85.05, Number(lat) || 0));
    const latRad = clampLat * Math.PI / 180;
    const x = Math.floor(((Number(lon) || 0) + 180) / 360 * n);
    const y = Math.floor((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n);
    const bound = v => Math.max(0, Math.min(n - 1, v));
    return { x: bound(x), y: bound(y) };
  }

  function satTileUrl(layerId, tms, time, z, tile) {
    return GIBS_BASE + '/' + layerId + '/default/' + time + '/' + tms +
      '/' + z + '/' + tile.y + '/' + tile.x + '.png';
  }

  function satHead(url) {
    return radarMetadata('HEAD ' + url, async () => {
      const res = await WX.trackedFetch(url, { method: 'HEAD' });
      // A HEAD has no body, but trackedFetch settles its timeout and the
      // connection indicator on the first body read — every other caller in
      // this app reads json() or text(). Drain the empty body here or the
      // request sits at "fetching…" until its own timeout reports a failure
      // that never happened.
      try { await res.arrayBuffer(); } catch (e) { /* no body, by definition */ }
      return { ok: res.ok, status: res.status, epoch: satelliteTimeOf(res),
        clockSkewMs: sourceClockSkew(res) };
    });
  }

  function isoOf(epoch) {
    return new Date(epoch * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
  }

  /* Two probes, not one, and the second is the one that took a live service to
     discover. `default` advances to a new ten-minute slice as soon as GIBS
     begins writing it, so the newest *stated* time regularly cannot be
     fetched: measured on 2026-08-23, `default` reported 02:20Z while an
     explicit request for 02:20Z answered 404 at every zoom, and 02:10Z was
     served at one tile and 404 at its neighbour. The stated time is a
     high-water mark, not a promise.

     Finding that out by asking for the tiles is the expensive way to learn it.
     Four 404s per attempt do not just waste requests — Resource Timing cannot
     see an HTTP status, so the meter would charge each of them a full tile and
     invent hundreds of kilobytes of spend that never happened, in the one part
     of this app that must never overstate what it took. So walk back on HEADs
     instead: headers only, no body, no phantom tiles, and the answer is exact
     because it probes the very tile the layer is about to request. */
  const SAT_MAX_TIME_PROBES = 7;

  /* How far behind its own stated time the source was actually serving, last
     time we looked, per layer. Without this the poll re-derives the same lag
     from scratch every couple of minutes: measured against the live service
     that was five HEADs a poll where two will do, and this app does not spend
     four times over to re-learn something it already knows.

     Deliberately starts one slice fresher than remembered, so a lag that
     shortens is picked up on the next poll rather than being locked in for the
     session. It is a hint about where to start looking, never a substitute for
     looking: nothing is drawn on the strength of it. */
  const satLagSlices = Object.create(null);
  const satelliteMetadataFlights = new Map();

  function loadSatelliteMetadata(layerId, tms, nativeZoom, isCurrent) {
    const zoom = Math.min(nativeZoom || P().nativeZoom, 6);
    const lat = WX.state.lat, lon = WX.state.lon;
    const key = [layerId, tms, lat, lon, zoom].join('|');
    const active = satelliteMetadataFlights.get(key);
    if (active && active.live()) {
      active.owners.add(isCurrent);
      return active.promise;
    }
    const flight = { owners: new Set([isCurrent]) };
    flight.live = () => Array.from(flight.owners).some(owner => !owner || owner());
    const request = probeSatelliteMetadata(layerId, tms, zoom, tileAt(lat, lon, zoom), flight.live);
    flight.promise = request;
    satelliteMetadataFlights.set(key, flight);
    const clear = () => { if (satelliteMetadataFlights.get(key) === flight) satelliteMetadataFlights.delete(key); };
    request.then(clear, clear);
    return request;
  }

  async function probeSatelliteMetadata(layerId, tms, zoom, tile, live) {
    // A shared HEAD already on the wire may finish and is still metered. Once
    // every consumer has abandoned this flight, do not buy another time probe.
    const requireOwner = () => { if (!live()) throw new Error('Satellite request cancelled'); };
    requireOwner();
    const stated = await satHead(
      GIBS_BASE + '/' + layerId + '/default/default/' + tms + '/0/0/0.png');
    requireOwner();
    if (!stated.ok) throw new Error('HTTP ' + stated.status);
    if (stated.epoch == null) throw new Error('source did not state the imagery time');

    // Walk back from the stated time until a slice is actually being served at
    // this location. Every candidate sits on the source's own ten-minute grid,
    // so nothing here invents a time the source never published.
    const hint = satLagSlices[layerId] || 0;
    const from = Math.max(0, Math.min(hint - 1, SAT_MAX_TIME_PROBES - 1));
    for (let back = from; back < SAT_MAX_TIME_PROBES; back++) {
      requireOwner();
      const candidate = stated.epoch - back * SAT_CADENCE_S;
      const probe = await satHead(satTileUrl(layerId, tms, isoOf(candidate), zoom, tile));
      requireOwner();
      if (probe.ok) {
        satLagSlices[layerId] = back;
        return {
          layer: layerId, latest: candidate, stated: stated.epoch,
          slicesBehind: back,
          clockSkewMs: Number.isFinite(probe.clockSkewMs) ? probe.clockSkewMs : stated.clockSkewMs
        };
      }
      // A 404 means "not published here yet" and is worth stepping back from.
      // Anything else is the service failing to answer, and more probes would
      // prove nothing but cost the same.
      if (probe.status !== 404 && probe.status !== 410) {
        throw new Error('HTTP ' + probe.status);
      }
    }
    throw new Error('nothing published in the last ' +
      SAT_MAX_TIME_PROBES * (SAT_CADENCE_S / 60) + ' minutes');
  }

  /* Frame times are arithmetic on the source's own newest timestamp, never on
     this device's clock — a machine an hour out would otherwise build a list
     of times that do not exist and 404 every one of them. A gap in the grid
     (GIBS does drop slices) fails that frame's tiles, and the existing
     tile-health path keeps the last verified frame and says the imagery is
     degraded rather than presenting a hole as clear sky. */
  function buildSatFrames(latest) {
    const out = [];
    for (let i = SAT_FRAME_COUNT - 1; i >= 0; i--) {
      const t = latest - i * SAT_CADENCE_S;
      out.push({ time: t, iso: isoOf(t) });
    }
    return out;
  }

  function renderAccessibleImageryNames() {
    // These controls outlive product switches. Neutral names cannot leave
    // GOES imagery exposed as "radar" while a switch or failed reload is in an
    // explicit empty state.
    $('map').setAttribute('aria-label', 'Interactive weather map');
    $('refreshBtn').setAttribute('aria-label', 'Refresh visible weather layers');
    $('histPrevBtn').setAttribute('aria-label', 'Previous imagery frame');
    $('histNextBtn').setAttribute('aria-label', 'Next imagery frame');
    $('histPlayBtn').setAttribute('aria-label', histPlaying ? 'Pause imagery loop' : 'Play imagery loop');
    $('histSlider').setAttribute('aria-label', 'Imagery frame history');
  }

  function renderProductSelection() {
    RADAR_PRODUCT_KEYS.forEach(k => {
      const btn = $(PRODUCT_BUTTON_ID[k]);
      const selected = k === product;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-pressed', String(selected));
    });
    // The production UI gives these buttons to the independent GOES overlay.
    // Keep the legacy branch for the focused radar harnesses and for callers
    // using the old setProduct('sat') API during a rolling update.
    if (!WX.goes) {
      SATELLITE_PRODUCT_KEYS.forEach(k => {
        const btn = $(PRODUCT_BUTTON_ID[k]);
        const selected = k === product;
        btn.classList.toggle('active', selected);
        btn.setAttribute('aria-pressed', String(selected));
      });
      $('goesRow').hidden = !isSatProduct();
      if (isSatProduct()) $('goesSelect').value = goesSat();
    }
    renderAccessibleImageryNames();
  }

  const PRODUCT_BUTTON_ID = {
    refl: 'prodReflBtn', site: 'prodSiteBtn', vel: 'prodVelBtn',
    sat: 'prodSatBtn', satir: 'prodSatIrBtn'
  };

  /* ================= load generations =================
     Every path that loads a product is async, and the user can start another
     one mid-flight (1 then 2, a poll landing during a switch, three R presses).
     Without this, the loser of the race finishes last and wins the map: two
     products stacked together, or none at all, under a caption naming the
     other one. Each load takes a ticket; anything holding a stale ticket must
     bail before it touches shared state. */
  let loadGen = 0;
  let opening = false;              // guards the R key, which bypasses the button disable
  let refreshSeq = 0;
  let refreshBusy = null;
  let switchBusy = null;
  let refreshFlight = null;
  let openingRun = null;
  let radarFailure = '';
  let radarSlowTimer = null;
  let radarWaiting = false;

  function radarBusy() {
    return opening || refreshBusy === refreshSeq || switchBusy === loadGen || !!siteTransition;
  }

  // §5.10: the view-spend gate holds every radar tile layer, including one a
  // load or frame step is still waiting on (#41). That wait is paused for this
  // view, not slow and not failing, and the switch and strip must say so.
  let heldWaits = 0;                // whenReady() waits currently held by the gate

  function spendHeld() {
    if (!(WX.viewspend && WX.viewspend.holding)) return false;
    return (open && !!activeLayer()) || heldWaits > 0;
  }

  // Diagnostics (HTTP status, timeout text) live behind the radar card's
  // Details disclosure beside Retry, not inline in the explanation. They
  // share radarFailure's lifetime: clearing the failure clears them.
  let radarFailureDetail = '';
  function failRadar(summary, error) {
    radarFailure = summary;
    radarFailureDetail = error && error.message ? error.message : '';
  }
  function renderFailureDetails() {
    const summary = $('radarFailureText');
    // A live region: rewrite only on change, never on routine repaints.
    if (summary && summary.textContent !== radarFailure) {
      summary.textContent = radarFailure;
      summary.hidden = !radarFailure;
    }
    const details = $('radarFailureDetails'), text = $('radarFailureDetailText');
    if (!details || !text) return;
    if (!radarFailure) radarFailureDetail = '';
    text.textContent = radarFailureDetail;
    details.hidden = !radarFailureDetail;
  }

  // The shared toolbar belongs to both independent layer lifecycles. A GOES
  // age/selection repaint must never release a still-running radar request.
  function renderRefreshState() {
    const ownBusy = radarBusy();
    if (ownBusy && radarSlowTimer == null && !radarWaiting) {
      radarSlowTimer = setTimeout(() => {
        radarSlowTimer = null;
        // Held by the gate is not slow: look again later instead.
        if (radarBusy()) { if (!spendHeld()) radarWaiting = true; renderRefreshState(); }
      }, 8000);
    } else if (!ownBusy) {
      clearTimeout(radarSlowTimer);
      radarSlowTimer = null;
      radarWaiting = false;
    }
    const busy = ownBusy || !!(WX.goes && WX.goes.loading);
    $('refreshBtn').disabled = busy || !(open || (WX.goes && WX.goes.open));
    $('refreshBtn').setAttribute('aria-busy', String(busy));
    const refresh = $('radarRefreshBtn');
    if (refresh) {
      refresh.hidden = !open && !radarFailure;
      refresh.disabled = radarBusy() || !WX.hasLocation();
      refresh.textContent = radarWaiting ? 'Still waiting for radar…' : ownBusy ? 'Loading radar…' :
        radarFailure || tileHealth || siteUnconfirmed || (open && !activeLayer()) ? 'Retry radar' : 'Refresh radar';
    }
    const cancel = $('radarCancelBtn');
    if (cancel) cancel.hidden = !radarBusy();
    // A size change mid-load would leave the frame an in-flight open is about
    // to commit built against the size the user just turned off, under quotes
    // describing the other one. The control waits for the load to settle.
    const saver = $('radarSaverToggle');
    if (saver) saver.disabled = radarBusy();
    const tag = $('radarStateTag');
    // A held layer is not simply "on": nothing has been loaded for the view the
    // user is looking at, and the switch must say so (§5.10).
    if (tag) tag.textContent = spendHeld() ? 'Radar · paused · ' + P().tag :
      radarBusy() ? 'Radar · loading ' + P().tag + '…' :
      open && activeLayer() ? 'Radar · on · ' + P().tag : open ? 'Radar · no image' : 'Radar · off';
    renderFailureDetails();
    renderMapStatus();
  }

  // Age severity, worst-wins. '' is fine, 'warn' is amber, 'bad' is red.
  const SEV_RANK = { '': 0, warn: 1, bad: 2 };
  function worseSev(a, b) { return SEV_RANK[b] > SEV_RANK[a] ? b : a; }

  // The frame's age classified once, so the title-bar readout and the
  // always-visible on-map strip cannot disagree about it. Before this the strip
  // did its own bare `fmtAge()`, which never said STALE and printed a
  // future-stamped frame as "0s old" because fmtAge clamps negatives.
  // `normal` marks the ordinary "N old" case: the freshness suffixes
  // (unverified, unconfirmed) belong only there, since neither an unknown age
  // nor a timestamp we refuse to believe is a frame whose age can be qualified.
  function ageState() {
    const epoch = shownEpoch();
    if (epoch == null) return { text: 'age unknown', sev: 'warn', normal: false };
    const age = radarNowS() - epoch;
    if (age < -SITE_MAX_FUTURE_S) {
      // Ahead of the source's own clock: the timestamp cannot be believed,
      // and printing "0s old" for it would be the most misleading option.
      return { text: 'timestamp ahead of source', sev: 'bad', normal: false };
    }
    if (viewingHistory()) {
      // Deliberately scrubbed back — old is the point, so don't cry stale.
      return { text: WX.fmtAge(age) + ' back', sev: 'warn', normal: false };
    }
    let text = WX.fmtAge(age) + ' old', sev = '';
    if (age > staleBadS()) { sev = 'bad'; text += ' · STALE'; }
    else if (age > staleWarnS()) { sev = 'warn'; }
    return { text: text, sev: sev, normal: true };
  }

  function renderMapStatus() {
    const el = $('radarMapStatus');
    if (!el) return;
    const shown = open && activeLayer() && shownEpoch() != null;
    let text = 'Radar · ' + (spendHeld() ? 'paused for this view' : radarWaiting ? 'still waiting…' : radarBusy() ? 'loading ' + P().tag + '…' : radarFailure ? 'update failed' : shown ? P().tag : open ? 'no image' : 'off');
    if (pendingIdx != null && frames[pendingIdx]) text += ' · loading frame ' + WX.timeOf(frames[pendingIdx].time);
    let sev = radarFailure ? 'bad' : '';
    if (shown) {
      const st = ageState();
      text += ' · ' + (viewingKeptScan() ? 'Kept scan, not live · ' : viewingHistory() ? 'History · ' : '') +
        P().readout + ' ' + WX.timeOf(shownEpoch()) + ' · ' + st.text;
      sev = worseSev(sev, st.sev);
      if (st.normal && !clockVerified()) { text += ' · unverified'; sev = worseSev(sev, 'warn'); }
      // tileHealth describes the live layer, so under a kept scan it says so.
      if (tileHealth) text += (viewingKeptScan() ? ' · live scan:' : ' ·') +
        (tileHealth.state === 'partial' ? ' gaps unknown' : ' imagery unavailable here');
      if (st.normal && siteUnconfirmed) { text += ' · source unconfirmed'; sev = worseSev(sev, 'warn'); }
    }
    // Tile health colours the strip even when no frame is on screen to describe.
    if (tileHealth) sev = tileHealth.state === 'partial' ? worseSev(sev, 'warn') : 'bad';
    if (open && WX.data.capHit) text += ' · automatic updates paused';
    el.textContent = text;
    // `warn-note` needs a `note` element to mean anything; the strip is a
    // `.layer-status`, whose own colour classes are `warn` and `alarm`.
    el.className = 'layer-status' + (sev === 'bad' ? ' alarm' : sev === 'warn' ? ' warn' : '');
  }

  function newGen() { return ++loadGen; }
  function stale(gen) { return gen !== loadGen; }

  async function settleSelection(readSelection, takeTicket, ticketIsStale, load) {
    while (true) {
      const selected = readSelection();
      const ticket = takeTicket();
      try {
        await load(selected, ticket);
      } catch (e) {
        if (ticketIsStale(ticket) || readSelection() !== selected) continue;
        throw e;
      }
      if (!ticketIsStale(ticket) && readSelection() === selected) return selected;
    }
  }

  /* ================= cost estimates ================= */

  // Tiles a layer needs to cover the current window. The subtlety that makes or
  // breaks this number: a layer whose pyramid stops at maxNativeZoom serves one
  // tile stretched over 2^(zoom-native) screen tiles, so past zoom 7 a single
  // RainViewer tile can cover the entire window. Counting screen tiles instead
  // overstates the radar cost by more than an order of magnitude.
  const DEFAULT_ZOOM = 11;

  function tilesForLayer(maxNativeZoom, padding, zoomCap) {
    const map = WX.mapview.map;
    let zoom = map ? map.getZoom() : DEFAULT_ZOOM;
    if (zoomCap != null) zoom = Math.min(zoom, zoomCap);
    const px = 256 * Math.pow(2, Math.max(0, zoom - maxNativeZoom));
    const el = $('map');
    const scale = 1 + 2 * (padding || 0);
    const w = (el.clientWidth || 1200) * scale, h = (el.clientHeight || 700) * scale;
    // +1 on each axis: the window rarely lines up with tile boundaries.
    return (Math.ceil(w / px) + 1) * (Math.ceil(h / px) + 1);
  }

  // These stay worst cases even once the meter has measured real tiles: a
  // measurement is an average, and this number is a promise that reality will
  // come in under it. So a measurement can only ever raise the ceiling —
  // which is the case that matters, because a ceiling that is too low is a
  // lie and one that is too high is merely cautious.
  function ceilingFor(sourceKey, assumed) {
    const measured = WX.measuredTileBytes(sourceKey);
    return measured ? Math.max(assumed, measured) : assumed;
  }

  /* The ceiling, the meter's average and the learned measurement all have to
     move together with the tile size, or the saver quotes the sharp view's
     price (or worse, the sharp view quotes the saver's). `productSourceKey()`
     is the bucket key, not the host: core.js keys a learned average by size. */
  function productSourceKey() { return saverActive() ? REFL_SAVER_SOURCE : P().source; }
  function productAssumedBytes() { return saverActive() ? REFL_SAVER_TILE_BYTES : P().tileBytes; }
  function productTileBytes() { return ceilingFor(productSourceKey(), productAssumedBytes()); }
  function productMeanBytes() {
    return typeof WX.tileMeanBytes === 'function'
      ? WX.tileMeanBytes(productSourceKey()) : productTileBytes();
  }
  function basemapTileBytes() { return ceilingFor('openfreemap', BASEMAP_TILE_FALLBACK_BYTES); }
  function basemapQuote() {
    if (WX.mapview && typeof WX.mapview.basemapCost === 'function') {
      try {
        const quote = WX.mapview.basemapCost();
        if (quote && Number.isFinite(quote.tiles) && Number.isFinite(quote.ceiling)) return quote;
      } catch (e) { /* compatibility fallback below */ }
    }
    const tiles = tilesForLayer(8, 0.1);
    return { tiles: tiles, ceiling: tiles * basemapTileBytes() };
  }
  function productNativeZoom() { return P().nativeZoom; }
  /* #52: opening a site product zooms the map out to SITE_VIEW_ZOOM (openSiteProduct,
     fit:true), so the tiles bought are the ones the z9 view covers, not the
     current closer view's. Quote the destination. Once a site layer is showing
     no fit happens and the current view is what a refresh buys. A product
     switch or location change while open also fits, so a quote is destination-
     priced whenever the next load will fit (no layer showing, or a switch in
     flight); the buttons price their own target the same way. */
  function quoteZoomCap() {
    return isSiteProduct() && !(open && activeLayer() && !switchBusy) ? SITE_VIEW_ZOOM : null;
  }
  const productButtonTitles = {};
  function renderProductButtonPrices() {
    ['site', 'vel'].forEach(k => {
      const btn = $(PRODUCT_BUTTON_ID[k]);
      if (!btn || typeof btn.setAttribute !== 'function') return;
      if (!(k in productButtonTitles)) productButtonTitles[k] = btn.title || '';
      const prod = PRODUCTS[k];
      const bytes = tilesForLayer(prod.nativeZoom, 0, SITE_VIEW_ZOOM) * ceilingFor(prod.source, prod.tileBytes);
      const price = 'up to ~' + WX.fmtBytes(bytes) + ' tiles at storm-scale view';
      btn.title = (productButtonTitles[k] ? productButtonTitles[k] + ' - ' : '') + price;
      btn.setAttribute('aria-label', (k === 'site' ? 'Single-site' : 'Velocity') + ', ' + price);
    });
  }

  /* ---------- the loop window ----------
     Filling all thirteen frames is the single most expensive thing this app can
     do — over a megabyte at the worst-case weight, a fifth of a 5 MB cap, from
     one press of Space. Capping the loop to the most recent few keeps playback
     useful at a quarter of the price. The scrubber still reaches every frame,
     but commits only the frame where the user releases it. */
  function loopStart() {
    if (!loopLen || loopLen >= frames.length) return 0;
    return frames.length - loopLen;
  }

  function loopWindow() { return frames.slice(loopStart()); }

  function unloadedFrameCount() {
    if (!isFrameProduct() || !frames.length) return 0;
    return loopWindow().filter(f => !frameLayers.has(f.time)).length;
  }

  function renderCosts() {
    const baseQuote = basemapQuote();
    const baseTiles = baseQuote.tiles;
    const radarTiles = tilesForLayer(productNativeZoom(), 0, quoteZoomCap());
    renderProductButtonPrices();
    const base = baseQuote.ceiling;
    const frame = radarTiles * productTileBytes();
    const overhead = isSiteProduct() ? 'up to ' + SITE_MAX_PROBES + ' small site metadata requests' :
      isSatProduct() ? '2–' + (1 + SAT_MAX_TIME_PROBES) + ' small header probes' : 'small metadata request';
    const actionQuote = '~' + WX.fmtBytes(frame) + ' tiles + ' + overhead;
    // The visible quote names the selected product, because satellite tiles are
    // the heaviest thing here at low zoom and calling them "radar tiles" would
    // hide which choice made the number big.
    const actionDetail = '~' + WX.fmtBytes(frame) + ' ' +
      (isSatProduct() ? 'satellite' : 'radar') + ' tiles + ' + overhead;
    const actionCost = $('radarActionCost');
    if (actionCost) actionCost.textContent = actionDetail +
      (WX.data.capHit ? ' · manual action allowed over cap' : '');
    const startRadar = $('startRadarBtn');
    if (startRadar) {
      startRadar.textContent = opening ? 'Loading radar…' : open ? 'Hide radar' : 'Show radar' + priceTag(' · ' + actionQuote);
      startRadar.disabled = opening || !WX.hasLocation();
    }
    const load = BASEMAP_SETUP_BYTES + base + frame;
    const mapBase = WX.mapview.basemapEnabled === false ? 0 : BASEMAP_SETUP_BYTES + base;
    const goesView = WX.goes && WX.goes.open && WX.goes.estimate
      ? WX.goes.estimate().bytes : 0;
    const pan = mapBase + (open && activeLayer() ? frame : 0) + goesView;
    const pending = unloadedFrameCount();

    // The standing table in the DATA panel.
    const set = (rowId, valId, text, spent) => {
      $(valId).textContent = text;
      $(rowId).classList.toggle('spent', !!spent);
    };
    const imageryLoaded = open && !!activeLayer();
    set('costLoadRow', 'costLoad', (imageryLoaded ? 'loaded · refresh ' : '') + actionQuote, imageryLoaded);
    set('costPanRow', 'costPan', pan ? '~' + WX.fmtBytes(pan) : 'no active tile layers', !pan);
    set('costPollRow', 'costPoll', open ? '~' + WX.fmtBytes(frame) + ' if it changed' : 'radar off', !open);
    if (!isFrameProduct() || !open || !frames.length) {
      set('costLoopRow', 'costLoop', isFrameProduct() ? '—' :
        keepSiteHistory && open && siteHistory.length
          ? siteHistory.length + ' kept scan' + (siteHistory.length === 1 ? '' : 's') + ' · stepping free'
          : 'single scan only', true);
    } else {
      set('costLoopRow', 'costLoop',
        pending ? '~' + WX.fmtBytes(pending * frame) + ' · ' + pending + ' left' : 'already loaded',
        !pending);
    }

    // And a nudge right next to the transport controls.
    const tl = $('loopCost');
    if (!open || !isFrameProduct() || !frames.length) { tl.hidden = true; }
    else {
      tl.hidden = false;
      tl.className = 'tl-cost' + (pending ? '' : ' cached');
      tl.textContent = pending ? 'loop ~' + WX.fmtBytes(pending * frame) : 'loop cached';
    }

    const loadWord = 'Show ' + (isSatProduct() ? 'satellite' : 'radar');
    $('loadRadarBtn').textContent = !WX.hasLocation()
      ? 'Enter coordinates'
      : (opening ? 'Loading radar…' : loadWord + ' · ' + actionQuote);
    const range = $('loopRange');
    if (range) range.textContent = open && isFrameProduct() && frames.length ?
      'Loop ' + WX.timeOf(frames[loopStart()].time) + '–' + WX.timeOf(frames[frames.length - 1].time) : '';
    const cacheHelp = $('frameCacheHelp');
    if (cacheHelp) cacheHelp.textContent = 'Filled marks: cached, free. Hollow marks: download one frame (~' + WX.fmtBytes(frame) + '). Preview is free.';
    renderSaverNote(radarTiles);
    renderFrameTicks();
    renderSiteHistory();
    renderRefreshState();
  }

  /* The data-saver control is a visible trigger like every other one here, so
     it quotes before it is touched: what the two sizes weigh, and — while the
     radar is open on the composite — what flipping it costs right now, because
     every cached frame is discarded and the visible one is bought again. */
  function renderSaverNote(radarTiles) {
    const note = $('radarSaverNote');
    if (!note) return;
    if (!isCompositeProduct()) {
      note.textContent = 'Composite only. Single-site and velocity tiles come from IEM at one size.';
      return;
    }
    const otherCeiling = dataSaver
      ? ceilingFor(P().source, P().tileBytes)
      : ceilingFor(REFL_SAVER_SOURCE, REFL_SAVER_TILE_BYTES);
    const size = dataSaver
      ? '256px tiles now: roughly a third of the bytes, and softer past zoom 7.'
      : '512px tiles now: the sharp default. 256px is roughly a third of the bytes.';
    const swap = open && frames.length
      ? ' Switching discards every cached frame and reloads this one (~' +
        WX.fmtBytes(radarTiles * otherCeiling) + ').'
      : '';
    note.textContent = size + swap;
  }

  /* One mark per frame under the scrubber: filled if its tiles are already
     loaded and therefore free to revisit, hollow if reaching it would spend.
     Marks outside the chosen loop window are dimmed, because the loop will not
     play them however many of them happen to be cached.

     This is drawn from `frameLayers`, which is the same map the loop price is
     computed from, so the picture and the number in the DATA panel cannot
     disagree — they are two renderings of one fact. It is aria-hidden: the
     slider already announces which frame it is on, and thirteen unlabelled
     marks would only add noise to that. */
  function renderFrameTicks() {
    const el = $('histTicks');
    if (!el) return;
    if (!open || !isFrameProduct() || frames.length < 2) {
      el.textContent = '';
      el.hidden = true;
      return;
    }
    el.hidden = false;
    const start = loopStart();
    const marks = frames.map((f, i) => {
      const cached = frameLayers.has(f.time);
      const cls = 'tl-tick' + (cached ? ' held' : '') + (i < start ? ' outside' : '') +
        (f.time === frameEpoch ? ' now' : '');
      return '<i class="' + cls + '"></i>';
    });
    el.innerHTML = marks.join('');
  }

  /* ================= layer plumbing ================= */

  const TILE_OPTS = { maxZoom: 17, minZoom: 4, tileSize: 256, updateWhenIdle: true, updateWhenZooming: false };

  function activeLayer() {
    if (isSiteProduct()) return viewingKeptScan() ? siteHistory[siteHistIdx].layer : siteLayer;
    if (frameEpoch != null && frameLayers.has(frameEpoch)) return frameLayers.get(frameEpoch);
    return frames.length ? frameLayers.get(frames[frameIdx] && frames[frameIdx].time) : null;
  }

  function clearSiteMarker() {
    const map = WX.mapview.map;
    if (siteMarker && map) map.removeLayer(siteMarker);
    siteMarker = null;
  }

  function dropFrameLayers(keepTime) {
    const map = WX.mapview.map;
    for (const [time, lyr] of frameLayers) {
      if (time === keepTime) continue;
      if (map) map.removeLayer(lyr);
      frameLayers.delete(time);
    }
  }

  /* ================= opacity ================= */
  // One number, applied to whichever layer is currently the visible one.
  function radarOpacity() { return parseInt($('opacityRange').value, 10) / 100; }

  function applyOpacity() {
    const o = radarOpacity();
    $('opacityValue').textContent = Math.round(o * 100) + '%';
    WX.store.set('radarOpacity', parseInt($('opacityRange').value, 10));
    if (isSiteProduct()) { paintSiteOpacity(); return; }
    // During a rolling-window replacement, frameIdx may already point into the
    // new metadata while frameEpoch still owns the verified visible layer.
    const active = frameEpoch;
    for (const [time, lyr] of frameLayers) lyr.setOpacity(time === active ? o : 0);
  }

  /* ================= colour key =================
     The composite key is RainViewer's "Universal Blue" palette, read from the
     table RainViewer publishes (rainviewer.com/files/rainviewer_api_colors_table.csv,
     rain section). Every colour in live tiles matched it exactly (checked
     2026-09-23 over 16 z6 tiles), so the stops sit at real dBZ and the ticks
     carry numbers. The free API ignores the colour-scheme path segment: every
     scheme id returns this palette (§6). The single-site keys are IEM's own ramps, read row by row off the
     legends IEM publishes (GIS/legends/N0B.gif, N0S.gif) and checked against
     the pixels of live tiles: IEM does not use the NWS standard ramp, and a key
     that assumed it showed cyan where the map shows grey-blue. N0B is
     positioned linearly over 0-80 dBZ, so its stops sit at real thresholds and
     the ticks can carry numbers. */
  const LEGENDS = {
    // Positioned over 0-70 dBZ with hard edges where the palette jumps:
    // translucent tan below 15 (drizzle, clutter and virga that most apps
    // hide), light to dark blue 15-34, yellow to orange 35-44, red to dark red
    // 45-54, pink 55-64, white from 65. There is no green for ordinary rain.
    refl: {
      title: 'composite reflectivity \u00b7 dBZ',
      stops: ['#827b69 0%', '#ded097 21.43%', '#88ddee 21.43%', '#004768 50%', '#ffee00 50%', '#ff8100 64.29%', '#ff4400 64.29%', '#5d0000 78.57%', '#ffaaff 78.57%', '#ff4eff 92.86%', '#ffffff 92.86%', '#ffffff 100%'],
      ticks: ['0', '10', '20', '30', '40', '50', '60', '70']
    },
    // IEM's N0B ramp as positioned stops over 0-80 dBZ: grey-blue below 10,
    // light blue to 20, greens to 35, yellow to orange at 40-50, red to dark
    // red at 50-60, white to magenta at 60-70, purple, then cyan above 75.
    siteRefl: {
      title: 'base reflectivity (single site) \u00b7 dBZ',
      stops: ['#949bb5 0%', '#415b9e 12.5%', '#6fd6e8 23.25%', '#35d65b 27.5%', '#11d518 28.1%',
        '#08620a 43.75%', '#ead204 50.9%', '#ffe200 51.25%', '#ff8000 62.9%', '#ff0000 63.25%',
        '#710000 75%', '#ffffff 75.6%', '#e10be3 87.75%', '#b200ff 88.1%', '#6300d6 94.1%',
        '#05ecf0 94.5%', '#023f40 100%'],
      ticks: ['0', '20', '40', '60', '80']
    },
    // IEM's N0S ramp, strongest toward the radar on the left: magenta,
    // purple, blue, cyan, greens, a grey band near zero, then dark red, red,
    // pink, pale yellow and orange to brown for the strongest away.
    vel: {
      title: 'storm-relative velocity',
      stops: ['#fc0084', '#5d0599', '#1717a0', '#2182c3', '#3ae0e3', '#03fa03', '#028302', '#036602',
        '#8a7281', '#6e0000', '#c30004', '#fa3751', '#ff95d0', '#ffe8a3', '#ff8a4f', '#c0532f', '#670602'],
      lo: 'toward radar', hi: 'away'
    },
    // Reflected sunlight, so the ramp is a real quantity: how much of it came
    // back. Bright is cloud, snow or sand; dark is ocean, forest or night.
    visible: {
      title: 'red visible · band 2',
      stops: ['#000000', '#3c3c3c', '#787878', '#b4b4b4', '#ffffff'],
      lo: 'dark · little reflected', hi: 'bright · cloud, snow'
    },
    // Band 13 arrives from GIBS as greyscale, verified off the pixels rather
    // than assumed: bright is a cold, high cloud top and dark is warm ground.
    ir: {
      title: 'clean infrared · band 13',
      stops: ['#000000', '#3c3c3c', '#787878', '#b4b4b4', '#ffffff'],
      lo: 'warm · low', hi: 'cold · high tops'
    }
  };

  function renderLegend() {
    const el = $('legend');
    // Keyed off the layer, not `open`: the first frame is drawn from inside
    // openRadar while `open` is still false, and testing it here left the key
    // missing until something else happened to re-render it.
    const on = $('legendToggle').checked && !!activeLayer();
    el.hidden = !on;
    if (!on) return;
    const key = LEGENDS[P().legend] || LEGENDS.refl;
    $('legendTitle').textContent = key.title;
    const scaled = !!key.stops;
    $('legendScale').hidden = !scaled;
    const ticks = scaled && !!key.ticks;
    $('legendEnds').hidden = !scaled || ticks;
    $('legendTicks').hidden = !ticks;
    $('legendNote').hidden = scaled;
    if (scaled) {
      $('legendScale').style.background = 'linear-gradient(90deg,' + key.stops.join(',') + ')';
      $('legendLo').textContent = key.lo || '';
      $('legendHi').textContent = key.hi || '';
      if (ticks) {
        $('legendTicks').replaceChildren(...key.ticks.map((t) => {
          const span = document.createElement('span');
          span.textContent = t;
          return span;
        }));
      }
    } else {
      $('legendNote').textContent = key.note;
    }
  }

  /* ================= caption =================
     Split into two setters because the single-site auto-poll swaps in a newer
     scan without re-running the open path: it needs to correct the timestamp in
     the caption without rebuilding the explanation, and previously it didn't,
     leaving the caption minutes behind the picture it labelled. */
  function captionShort(text) { $('captionText').textContent = text || 'radar off'; }

  function tileHealthText() {
    if (!tileHealth) return '';
    if (tileHealth.state === 'partial') {
      return 'WEATHER IMAGERY DEGRADED: ' + tileHealth.failures + ' visible tile' +
        (tileHealth.failures === 1 ? '' : 's') + ' failed to load. Gaps are unknown, not confirmed clear sky.';
    }
    const retained = tileHealth.retained
      ? ' The previous verified weather image remains on screen.'
      : ' No weather image was accepted for this view.';
    const total = tileHealth.successes + tileHealth.failures;
    const why = tileHealth.timedOut
      ? 'the visible tile load timed out'
      : (tileHealth.successes > 0
        ? 'too few visible imagery tiles loaded successfully (' + tileHealth.successes + ' of ' + total + ')'
        : 'no visible imagery tile loaded successfully');
    return 'WEATHER IMAGERY DEGRADED: ' + why + '.' + retained +
      ' Blank areas are unknown, not confirmed clear sky.';
  }

  function renderLayerAbout() {
    const warning = tileHealthText();
    const text = [layerAboutBase, warning].filter(Boolean).join(' ');
    $('layerAbout').textContent = text;
    const details = $('layerAboutDetails');
    if (details) {
      details.hidden = !text;
      if (warning) details.open = true;
      const summary = $('layerAboutSummary');
      if (summary) summary.textContent = warning ? 'Radar layer issue' : 'About this radar layer';
    }
  }

  function captionAbout(text) {
    layerAboutBase = text || '';
    renderLayerAbout();
  }

  function setTileHealth(next) {
    tileHealth = next || null;
    renderLayerAbout();
    renderAge();
  }

  function caption(short, about) { captionShort(short); captionAbout(about); }

  function siteCaptionShort(site, epoch) {
    return site + ' ' + P().name + ' · ' + WX.timeOf(epoch) +
      (siteUnconfirmed ? ' · UNCONFIRMED' : '');
  }

  function satCaptionShort(epoch) {
    // The visible band at night is a black rectangle, and the explanation for
    // that lives in a panel the user can collapse. The caption is the one line
    // that is always on screen, so it carries the short version too — same
    // reason it carries UNCONFIRMED for a single-site scan.
    const night = product === 'sat' && WX.sun.isDark(WX.state.lat, WX.state.lon)
      ? ' · NIGHT SIDE, NO SUNLIGHT TO SEE' : '';
    return goesLabel(goesSat()) + ' ' + P().tag + ' · ' + WX.timeOf(epoch) + night;
  }

  /* The explanation is assembled rather than fixed, because the two things a
     satellite picture most often gets misread as — "it is broken, everything
     is grey" and "it is stale, it says 40 minutes" — both depend on facts we
     already have: whether it is dark there, and what this source's normal lag
     is. Saying them here costs nothing and answers the question before it is
     asked. */
  function satAbout() {
    const which = goesLabel(goesSat());
    const dark = WX.sun.isDark(WX.state.lat, WX.state.lon);
    // The visible band measures reflected sunlight, so after dark it is
    // genuinely, correctly black. Saying so is the whole reason this app
    // computes a sun position: without it a blank picture is indistinguishable
    // from a broken one, and the alternative — GeoColor, which paints invented
    // city lights over the dark side — is exactly the kind of convincing
    // fiction the rest of this file refuses.
    const nightNote = product === 'sat' && dark
      ? ' It is dark at your location right now, so there is no sunlight for this band to measure and the black is real rather than a fault. INFRARED reads cloud by its temperature and works all night.'
      : '';
    const band = product === 'sat'
      ? 'Band 2 is 0.64 um reflected sunlight, the sharpest thing this satellite measures and the closest to what your own eye would see from orbit, rendered in grey. Bright is cloud, snow or sand; dark is ocean, forest or unlit ground. Nothing in the picture is painted on: what is not being observed stays black.'
      : 'Band 13 is "clean" longwave infrared, so it reads the same by day and by night. Bright is a cold cloud top, which usually means a tall one; dark is warm ground. It sees cloud the radar cannot and misses the rain the radar is for.';
    return which + ' · ' + band + nightNote +
      ' This is imagery of cloud, not of precipitation — for what is actually falling, the radar products are the ones that measure it.' +
      ' Frames are ten minutes apart and NASA GIBS publishes them roughly half an hour behind real time, so a healthy picture here is tens of minutes old and is not marked stale until well past that.' +
      ' The time shown is the satellite observation time, stated by the source in its own response.' +
      ' Native tiles stop at zoom ' + P().nativeZoom + ', so tighter views are upscaled.' +
      ' Source: NASA GIBS / NOAA GOES.';
  }

  /* ================= staleness ================= */
  function viewingKeptScan() {
    return isSiteProduct() && siteHistIdx != null && !!siteHistory[siteHistIdx];
  }
  // The scan whose age every surface describes: a kept scan while one is
  // being viewed, otherwise the committed frame.
  function shownEpoch() {
    return viewingKeptScan() ? siteHistory[siteHistIdx].epoch : frameEpoch;
  }

  function viewingHistory() {
    if (viewingKeptScan()) return true;
    return isFrameProduct() && frames.length > 0 && frameIdx < frames.length - 1;
  }

  function renderAge() {
    const el = $('frameAge');
    renderMapStatus();
    const history = $('historyState');
    if (history) history.textContent = open && shownEpoch() != null ?
      // The time itself is right beside this in #histTime; this only names the state.
      (viewingKeptScan() ? 'Kept scan, not live' : viewingHistory() ? 'History' : 'Latest') : '';
    const latest = $('latestFrameBtn');
    if (latest) latest.disabled = !open || !isFrameProduct() || !frames.length || (!viewingHistory() && pendingIdx == null);
    if (!open || !activeLayer()) { $('frameReadout').hidden = true; return; }
    $('frameReadout').hidden = false;
    $('frameReadoutKey').textContent = P().readout + ' age';
    const st = ageState();
    let text = st.text, sev = st.sev;
    if (st.normal) {
      // Say so rather than presenting a device-clock figure as established.
      if (!clockVerified()) { text += ' · unverified'; sev = worseSev(sev, 'warn'); }
      if (siteUnconfirmed) { text += ' · unconfirmed'; sev = worseSev(sev, 'warn'); }
    }
    if (tileHealth) {
      // tileHealth describes the live layer; a kept scan on screen is not it.
      text += (viewingKeptScan() ? ' · LIVE SCAN' : ' ·') +
        (tileHealth.state === 'partial' ? ' TILE GAPS' : ' TILES FAILED');
      sev = tileHealth.state === 'partial' ? worseSev(sev, 'warn') : 'bad';
    }
    el.textContent = text;
    el.className = sev ? 'age ' + sev : 'age';
  }

  function startAgeTicker() {
    clearInterval(ageTimer);
    renderAge();
    ageTimer = setInterval(() => {
      // Retire an over-age single-site scan even when no poll or load runs
      // (auto-refresh off, data cap hit). Only the not-fresh branch of
      // ageSiteFrame runs here, and it removes imagery without fetching.
      if (open && isSiteProduct() && activeSite && frameEpoch != null &&
          !isFresh(frameEpoch, radarClockSkewMs)) {
        ageSiteFrame('This single-site scan aged past the one-hour limit.');
      }
      renderAge();
    }, 15000);
  }

  function setTimelineEnabled(on) {
    ['histSlider', 'histPlayBtn', 'histPrevBtn', 'histNextBtn']
      .forEach(id => { $(id).disabled = !on; });
    if (!on) {
      $('histTime').textContent = '—';
      $('histSlider').value = 0;
      $('histSlider').max = 0;
      $('histSlider').setAttribute('aria-valuetext', 'No imagery history frame');
      $('histTicks').textContent = '';
      $('histTicks').hidden = true;
    }
  }

  function frameValueText(frame, i, preview) {
    return (preview ? 'Preview ' : '') + 'imagery frame ' + (i + 1) + ' of ' + frames.length +
      ', ' + WX.timeOf(frame.time) + (i < frames.length - 1 ? ', History' : ', Latest available') +
      (frameLayers.has(frame.time) ? ', cached, free' : ', download ~' + WX.fmtBytes(tilesForLayer(productNativeZoom()) * productTileBytes()));
  }

  function exposeFrameTime(frame, i, announce) {
    const text = frameValueText(frame, i, false);
    $('histSlider').setAttribute('aria-valuetext', text);
    if (announce) $('radarFrameAnnounce').textContent = text;
  }

  function restoreCommittedTimeline() {
    if (!isFrameProduct() || frameEpoch == null) return;
    $('histTime').textContent = WX.timeOf(frameEpoch);
    const committedIndex = frames.findIndex(frame => frame.time === frameEpoch);
    if (committedIndex >= 0) {
      frameIdx = committedIndex;
      $('histSlider').value = committedIndex;
      exposeFrameTime(frames[committedIndex], committedIndex, false);
    } else {
      $('histSlider').setAttribute('aria-valuetext', 'Displayed retained imagery frame ' +
        WX.timeOf(frameEpoch) + '; no longer in the current source history window');
    }
  }

  /* ================= composite reflectivity ================= */

  function trackedTileLayer(url, options) {
    const lyr = L.tileLayer(url, options);
    const stats = { cycle: 0, successes: 0, failures: 0, settled: false };
    lyr._wxTileStats = stats;
    const begin = () => {
      stats.cycle++;
      stats.successes = 0;
      stats.failures = 0;
      stats.settled = false;
    };
    // Leaflet emits aggregate `load` after errors as well as successes. The
    // individual events are the only way to distinguish usable radar from an
    // all-transparent failure surface.
    lyr.on('loading', begin);
    lyr.on('tileload', () => { stats.successes++; });
    lyr.on('tileerror', () => { stats.failures++; });
    lyr.on('load', () => {
      stats.settled = true;
      reconcileActiveTileCycle(lyr);
    });
    // §5.10 / #41: every radar tile layer is born here — frames, the site
    // layer, rebuilds after a poll or product switch. One built while the
    // view-spend gate is up joins its hold instead of buying the gated view.
    if (WX.viewspend && typeof WX.viewspend.adopt === 'function') WX.viewspend.adopt(lyr);
    return lyr;
  }

  function tileOutcome(lyr, timedOut) {
    const stats = lyr && lyr._wxTileStats;
    const successes = stats ? stats.successes : 0;
    const failures = stats ? stats.failures : 0;
    const settled = !!(stats && stats.settled) && !timedOut;
    const total = successes + failures;
    const adequate = settled && successes > 0 && total > 0 &&
      successes / total >= MIN_TILE_SUCCESS_RATIO;
    return {
      ok: adequate,
      partial: adequate && failures > 0,
      successes: successes,
      failures: failures,
      timedOut: !!timedOut
    };
  }

  // Once a layer is committed, pans and zooms start new visible-tile cycles on
  // that same object. Those later failures need the same warning discipline as
  // an incoming replacement; otherwise a CDN outage after a pan looks clear.
  function reconcileActiveTileCycle(lyr) {
    const stats = lyr && lyr._wxTileStats;
    if (!stats || lyr._wxAcceptedCycle == null || stats.cycle === lyr._wxAcceptedCycle) return;
    if (!open || activeLayer() !== lyr) return;
    lyr._wxAcceptedCycle = stats.cycle;
    const outcome = tileOutcome(lyr, false);
    if (!outcome.ok) {
      setTileHealth({
        state: 'failed', failures: outcome.failures, successes: outcome.successes,
        timedOut: false, retained: false
      });
    } else if (outcome.partial) {
      setTileHealth({
        state: 'partial', failures: outcome.failures, successes: outcome.successes,
        timedOut: false, retained: false
      });
    } else setTileHealth(null);
  }

  // RainViewer's tile pyramid only goes to z=7 natively. Requesting 512px source
  // images (while keeping Leaflet's own tileSize at 256) gives 2x the pixel
  // density to upscale from at high zoom instead of blurring out a 256px tile.
  // maxNativeZoom must match their real ceiling — higher just requests tiles
  // that don't exist.
  // Never calls mapview.ensure(): a late poll or refresh resolving after radar
  // was hidden must not resurrect a map/layer. Map creation belongs only to
  // explicit current entry points (saved/new location, radar open, GOES show);
  // background continuations work with the map that exists or give up.
  /* GIBS is REST WMTS, so the path segments are {TileMatrix}/{TileRow}/{TileCol}
     — row before column, which is {z}/{y}/{x} and not the {z}/{x}/{y} every
     other tile source in this app uses. Getting that backwards does not error;
     it silently draws a transposed world, which still looks like weather. The
     frame's own timestamp is in the path, so a tile can only ever be the
     moment the caption names it. */
  function frameTileUrl(frame) {
    if (isSatProduct()) {
      return GIBS_BASE + '/' + satMeta.layer + '/default/' + frame.iso + '/' +
        P().tms + '/{z}/{y}/{x}.png';
    }
    return reflMeta.host + frame.path + '/' + compositeTilePx() + '/{z}/{x}/{y}/2/1_1.png';
  }

  function frameLayerFor(frame) {
    const map = WX.mapview.map;
    if (!map || !frameMeta()) return null;
    let lyr = frameLayers.get(frame.time);
    if (lyr) return lyr;
    lyr = trackedTileLayer(frameTileUrl(frame),
      Object.assign({}, TILE_OPTS, {
        opacity: 0, maxNativeZoom: P().nativeZoom, className: 'wx-frame'
      }));
    lyr.addTo(map);
    frameLayers.set(frame.time, lyr);
    return lyr;
  }

  // A layer held by the view-spend gate (#41) has requested nothing, so the
  // time it spends held is not time the source had to answer: timing it out
  // would report a paused frame as failed imagery. The wait stops counting
  // while the layer is held and starts again in full once it is released. A
  // held layer that leaves the map (a newer view dropped it) ends the wait;
  // its caller sees the layer gone and backs out without a failure.
  function whenReady(lyr) {
    if (lyr && lyr._wxTileStats && lyr._wxTileStats.settled) {
      return Promise.resolve(tileOutcome(lyr, false));
    }
    return new Promise(resolve => {
      let timer = null;
      let paused = false;
      const setPaused = next => {
        if (next === paused) return;
        paused = next;
        heldWaits += next ? 1 : -1;
        renderRefreshState();
      };
      const onMap = () => !!WX.mapview.map && WX.mapview.map.hasLayer(lyr);
      // A background tab (or a map whose style is still loading) requests no
      // tiles at all; waiting that out like a hold beats reporting a failure
      // the user comes back to.
      const stalled = () => (typeof document !== 'undefined' && document.hidden) ||
        (!!WX.mapview.map && WX.mapview.map._styleReady === false);
      const done = timedOut => {
        clearTimeout(timer);
        lyr.off('load', loaded);
        setPaused(false);
        resolve(tileOutcome(lyr, timedOut));
      };
      const loaded = () => done(false);
      const wait = () => {
        if ((lyr.held || stalled()) && onMap()) {
          setPaused(true);
          timer = setTimeout(wait, HOLD_RECHECK_MS);
          return;
        }
        if (paused && onMap()) {
          setPaused(false);
          timer = setTimeout(wait, TILE_WAIT_MS);
          return;
        }
        done(true);
      };
      lyr.on('load', loaded);
      if (lyr.held) wait();
      else timer = setTimeout(wait, TILE_WAIT_MS);
    });
  }

  // Every replacement waits for its visible tiles. Leaflet's aggregate `load`
  // event also fires when every tile errored, so readiness includes at least
  // one individual tile success; otherwise the verified frame stays visible.
  async function showFrame(i, opts) {
    if (!isFrameProduct() || !frameMeta() || !frames.length) return null;
    // A frame list belongs to the product that built it. Capture that identity
    // now: every bail-out below re-checks it, because a satellite frame
    // committing after a switch to the composite would put one product's
    // imagery under the other's caption, tag, legend and price.
    const forProduct = product;
    if (opts && opts.gen != null && stale(opts.gen)) return null;
    i = Math.max(0, Math.min(frames.length - 1, i));
    let frame = frames[i];
    const alreadyRequested = frameLayers.has(frame.time);
    // A cap crossing stops automatic playback immediately. This second gate is
    // still required for the race where the cap lands after metadata but before
    // a tile layer is constructed, and for starting playback while already at
    // the cap. Cached frames remain free; a new paid frame needs a fresh,
    // explicit user action carrying allowCap.
    if (WX.data.capHit && !alreadyRequested && !(opts && opts.allowCap)) {
      restoreCommittedTimeline();
      $('radarFrameAnnounce').textContent =
        'Data cap reached. Playback paused before loading another imagery frame.';
      return false;
    }
    // Two separate problems with fast repeated presses, and both need solving.
    // pendingIdx is published synchronously so the *next* press computes its
    // target from the frame being loaded rather than the one still on screen.
    // showSeq then ensures only the newest request commits — otherwise all
    // three resolve in tile-load order and whichever finishes last wins, which
    // is frequently the oldest.
    const seq = ++showSeq;
    pendingIdx = i;
    pendingSeq = seq;
    renderMapStatus();
    // Only the request that published pendingIdx may clear it. An older load
    // can finish after a newer keypress and must not erase the newer target.
    const clearPending = () => {
      if (pendingSeq === seq) {
        pendingIdx = null;
        pendingSeq = 0;
        renderMapStatus();
      }
    };
    const previousLayer = activeLayer();
    let lyr = frameLayerFor(frame);
    if (!lyr) { clearPending(); return null; }

    const outcome = await whenReady(lyr);
    // Note the bail-out conditions: teardown, not `open`. The very first
    // showFrame of a session runs *inside* openRadar, before `open` is true.
    if (seq !== showSeq) { clearPending(); return null; } // a newer frame was asked for
    if (opts && opts.gen != null && stale(opts.gen)) { clearPending(); return null; }
    if (product !== forProduct || !WX.mapview.map) { clearPending(); return null; }
    // A poll rebuilds every frame object, so match by time, not identity, and
    // adopt the current object and index. Only a frame that left the window
    // bails, and then the slider must go back to what is really on screen.
    const nowIdx = frames.findIndex(f => f.time === frame.time);
    if (nowIdx < 0) { restoreCommittedTimeline(); clearPending(); return null; }
    i = nowIdx;
    frame = frames[i];
    // A view change deliberately drops pending layers before their old-view
    // tiles can spend more data. Do not recreate the target and immediately
    // reveal it: that replacement has not passed readiness for the new view.
    // Cancelling this swap leaves the already-verified current frame visible.
    if (frameLayers.get(frame.time) !== lyr) {
      restoreCommittedTimeline();
      clearPending();
      return null;
    }
    if (!outcome.ok) {
      if (lyr !== previousLayer) {
        WX.mapview.map.removeLayer(lyr);
        if (frameLayers.get(frame.time) === lyr) frameLayers.delete(frame.time);
      }
      restoreCommittedTimeline();
      setTileHealth({
        state: 'failed', failures: outcome.failures, successes: outcome.successes,
        timedOut: outcome.timedOut, retained: !!previousLayer
      });
      clearPending();
      return false;
    }

    frameIdx = i;
    clearPending();
    frameEpoch = frame.time;
    lyr._wxAcceptedCycle = lyr._wxTileStats.cycle;
    const meta = frameMeta();
    radarClockSkewMs = meta && Number.isFinite(meta.clockSkewMs) ? meta.clockSkewMs : null;
    tileHealth = outcome.partial
      ? { state: 'partial', failures: outcome.failures, successes: outcome.successes,
          timedOut: false, retained: false }
      : null;
    for (const [time, other] of frameLayers) other.setOpacity(time === frame.time ? radarOpacity() : 0);
    clearSiteMarker();
    renderLegend();

    $('histSlider').value = i;
    $('histTime').textContent = WX.timeOf(frame.time);
    exposeFrameTime(frame, i, !!(opts && opts.announce));
    if (isSatProduct()) caption(satCaptionShort(frame.time), satAbout());
    else caption('composite image · ' + WX.timeOf(frame.time),
      'National composite: every radar in the network merged into one picture, which is why it has no ' +
      'single site and works worldwide. Native tiles stop at zoom 7, so tighter views are upscaled and ' +
      'look soft — the SITE product is the sharp one at close range. Frames stay loaded once you have ' +
      'seen them, so a second pass of the loop is free — but moving the map discards them, because tiles ' +
      'for the old view are no use for the new one. The displayed time is RainViewer\'s map-generation ' +
      'time; contributing radar images can have different, older valid times. Source: RainViewer.');
    renderAge();
    renderCosts();
    renderMotionHint();
    return true;
  }

  function pruneStaleFrames(keepTime) {
    const live = new Set(frames.map(f => f.time));
    if (keepTime != null) live.add(keepTime);
    const map = WX.mapview.map;
    for (const [time, lyr] of frameLayers) {
      if (live.has(time)) continue;
      if (map) map.removeLayer(lyr);
      frameLayers.delete(time);
    }
  }

  async function openReflectivity(ticket, opts) {
    const gen = ticket || newGen();
    const data = await loadCompositeMetadata();
    // Every mutation below is after this line on purpose: a superseded load
    // must not remove the winner's layer, re-enable the timeline, or rewrite
    // the caption on its way out.
    if (stale(gen)) return;
    if (!data) throw new Error('no valid frames published');
    const past = data.radar.past;

    $('siteRow').hidden = true;
    if (siteLayer && WX.mapview.map) { WX.mapview.map.removeLayer(siteLayer); siteLayer = null; }
    activeSite = null;
    clearSiteMarker();

    satMeta = null;
    if (!WX.goes) $('goesRow').hidden = true;
    reflMeta = data;
    frames = past;
    pruneStaleFrames();
    setTimelineEnabled(true);
    $('histSlider').max = frames.length - 1;
    const shown = await showFrame(frames.length - 1,
      { gen: gen, allowCap: !!(opts && opts.allowCap) });
    if (stale(gen)) return;
    if (shown === false) throw new Error('visible radar tiles did not load');
  }

  /* ================= satellite (GOES via GIBS) ================= */
  async function openSatellite(ticket, opts) {
    const gen = ticket || newGen();
    const layerId = satLayerId();
    const tms = P().tms;
    const meta = await loadSatelliteMetadata(layerId, tms);
    // Every mutation is below this line for the same reason it is in
    // openReflectivity: a superseded load must not remove the winner's layer
    // or rewrite the caption on its way out.
    if (stale(gen)) return;
    if (!meta || !Number.isFinite(meta.latest)) throw new Error('no imagery time published');

    $('siteRow').hidden = true;
    if (siteLayer && WX.mapview.map) { WX.mapview.map.removeLayer(siteLayer); siteLayer = null; }
    activeSite = null;
    clearSiteMarker();

    reflMeta = null;
    satMeta = meta;
    frames = buildSatFrames(meta.latest);
    pruneStaleFrames();
    setTimelineEnabled(true);
    $('histSlider').max = frames.length - 1;
    const shown = await showFrame(frames.length - 1,
      { gen: gen, allowCap: !!(opts && opts.allowCap) });
    if (stale(gen)) return;
    if (shown === false) throw new Error('visible satellite tiles did not load');
    // Do not let the picture quietly be older than the source claims to have
    // without saying why. This is normal and lasts a slice or two.
    if (shown === true && meta.slicesBehind > 0) {
      captionAbout(satAbout() + ' The source lists ' + WX.timeOf(meta.stated) +
        ' as its newest imagery, but is not serving it for this area yet, so this is ' +
        meta.slicesBehind * (SAT_CADENCE_S / 60) + ' minutes further back.');
    }
  }

  function failSatelliteReload(gen, wantedProduct, requestedSatellite, error, context) {
    if (stale(gen) || !open || product !== wantedProduct || !isSatProduct()) return;
    // Metadata may already have installed a new frame list before a tile
    // failure, so make the empty state complete rather than leaving a null
    // summary beside controls/costs that still claim imagery is loaded.
    discardProduct(wantedProduct);
    renderProductSelection();
    const reason = WX.data.capHit
      ? 'The automatic reload paused at the data cap before another uncached frame was loaded. ' +
        'Use the refresh control for an explicit retry.'
      : 'Could not load ' + requestedSatellite + ' imagery (' + error.message + '). ' +
        (context || 'Nothing is drawn rather than leaving imagery from the wrong satellite under this label.');
    caption('no ' + P().tag + ' on screen', reason);
    renderLegend();
    renderAge();
    renderCosts();
    renderMotionHint();
  }

  // Shared entry point for the two frame-series products, so open, refresh and
  // product-switch cannot drift apart over which one they know how to load.
  function openFrameProduct(gen, opts) {
    return isSatProduct() ? openSatellite(gen, opts) : openReflectivity(gen, opts);
  }

  /* ================= single-site products (N0B, N0S) ================= */

  /* Answers two different questions that used to collapse into one `null`:
     "this site is not publishing a current product" and "the metadata service
     is unreachable". Conflating them turned every outage into a successful
     "no data" check — three extra site probes per poll, the last verified
     layer removed, the poller's failure count never incremented and its
     exponential backoff never engaged, all while the comment promised that
     real network failures returned false.

       {ok:true,  epoch}  the source answered about this site
                          (epoch null = nothing current published)
       {ok:false}         the request itself failed: transport error, timeout,
                          5xx, or a body that would not parse.

     Also the availability probe for a site: IEM answers unknown sites with a
     transparent tile, so the metadata file is the only cheap way to tell
     "clear skies" from "wrong site id". */
  async function fetchValidTime(siteId, code) {
    // serve.py fetches IEM's data/gis/images/4326/ridge/<SITE>/<CODE>_0.json
    // and forwards its clock (#38). Relative, so the page's own origin serves it.
    const url = IEM_RIDGE_PROXY + siteId + '/' + code + '_0.json';
    try {
      return await radarMetadata(url, async () => {
        let res;
        try { res = await WX.trackedFetch(url); }
        catch (e) { return { ok: false }; }
        const clockSkewMs = sourceClockSkew(res, UPSTREAM_DATE);
        // A missing product is an answer about the site; anything else that is
        // not OK is the service failing to answer at all. A 404 with no
        // forwarded clock did not come from IEM through serve.py — a server
        // without the pass-through answers every /iem/ path that way — so it
        // says nothing about the site.
        if ((res.status === 404 || res.status === 410) && !Number.isFinite(clockSkewMs)) {
          return { ok: false };
        }
        if (res.status === 404 || res.status === 410) {
          return { ok: true, epoch: null, clockVerified: Number.isFinite(clockSkewMs), clockSkewMs };
        }
        if (!res.ok) return { ok: false };
        let meta;
        try { meta = await res.json(); }
        catch (e) { return { ok: false }; }
        const valid = meta && meta.meta && meta.meta.valid;
        const epoch = valid ? Math.floor(new Date(valid).getTime() / 1000) : null;
        return {
          ok: true,
          epoch: Number.isFinite(epoch) ? epoch : null,
          clockVerified: Number.isFinite(clockSkewMs),
          clockSkewMs: clockSkewMs
        };
      });
    } catch (e) {
      return { ok: false };
    }
  }

  // Measured only against a clock established by the response being judged.
  // A missing source clock must not fall back to the device clock or to a
  // clock left behind by an earlier request. Implausibly future timestamps are
  // also rejected outright — their negative age otherwise looks freshest.
  function isFresh(epoch, clockSkewMs) {
    if (epoch === null || !Number.isFinite(epoch) || !Number.isFinite(clockSkewMs)) return false;
    const age = (Date.now() - clockSkewMs) / 1000 - epoch;
    if (age < -SITE_MAX_FUTURE_S) return false;
    return age <= SITE_MAX_SOURCE_AGE_S;
  }

  // Walk out from the nearest site until one is actually publishing a current
  // scan. Costs one ~100-byte JSON per site tried, and usually stops at the
  // first — cheaper than showing an empty map and letting the user guess.
  async function resolveSite(pool, code, gen, respectCap) {
    const ordered = [];
    const preferred = pool.find(c => c.site === siteOverride);
    if (preferred) ordered.push(preferred);
    pool.forEach(c => { if (!ordered.includes(c)) ordered.push(c); });

    const tried = [];
    for (const cand of ordered.slice(0, SITE_MAX_PROBES)) {
      if (stale(gen) || (respectCap && WX.data.capHit)) {
        return { cancelled: true, site: null, epoch: null, tried: tried };
      }
      const result = await fetchValidTime(WX.nexrad.iemId(cand.site), code);
      if (stale(gen) || (respectCap && WX.data.capHit)) {
        return { cancelled: true, site: null, epoch: null, tried: tried };
      }
      tried.push(cand.site);
      // The service is down, not this site. Probing the next two sites would
      // triple an outage's request count and prove nothing; stop and report a
      // real failure so the caller can back off.
      if (!result.ok) return { failed: true, site: null, epoch: null, tried: tried };
      // A timestamp without a trustworthy response clock cannot satisfy the
      // one-hour cutoff. Every other IEM response comes through the same
      // pass-through, which would be missing the same forwarded clock, so stop
      // after one instead of buying two more metadata probes that cannot
      // change the decision.
      if (result.epoch != null && !result.clockVerified) {
        return { clockUnverified: true, site: null, epoch: null, tried: tried };
      }
      if (isFresh(result.epoch, result.clockSkewMs)) {
        return { site: cand, epoch: result.epoch, clockSkewMs: result.clockSkewMs, tried: tried };
      }
    }
    return { site: null, epoch: null, tried: tried };
  }

  async function applySiteFrame(site, validEpoch, clockSkewMs, gen, code) {
    const map = WX.mapview.map;
    if (!map) return { cancelled: true };
    const previousLayer = siteLayer;
    const nextLayer = trackedTileLayer(
      'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/ridge::' +
        WX.nexrad.iemId(site.site) + '-' + code + '-0/{z}/{x}/{y}.png?t=' + validEpoch,
      Object.assign({}, TILE_OPTS, { opacity: 0, maxNativeZoom: 9 })
    ).addTo(map);
    const outcome = await whenReady(nextLayer);
    if (stale(gen) || WX.mapview.map !== map || !isSiteProduct() || P().code !== code) {
      map.removeLayer(nextLayer);
      return { cancelled: true };
    }
    if (!outcome.ok) {
      map.removeLayer(nextLayer);
      captionAbout('Could not load usable visible radar tiles for ' + site.site + '.');
      setTileHealth({
        state: 'failed', failures: outcome.failures, successes: outcome.successes,
        timedOut: outcome.timedOut, retained: !!previousLayer
      });
      return { ok: false };
    }

    // With "keep earlier scans" on, the outgoing verified layer of the same
    // site is kept (held, invisible) instead of removed. Another site's scans
    // are not this site's history, so a site change clears them.
    // A kept scan the user stepped back to while this scan loaded stays on
    // screen: the new scan becomes Live behind it (and the outgoing one is
    // still kept), but only the user moves the view. Re-found by identity,
    // since the 30-scan cap can shift indices.
    const viewedEntry = viewingKeptScan() ? siteHistory[siteHistIdx] : null;
    if (previousLayer && previousLayer !== nextLayer &&
        !keepSiteScan(previousLayer, site, validEpoch)) map.removeLayer(previousLayer);
    if (activeSite && activeSite.site !== site.site) clearSiteHistory('');
    const keptIdx = viewedEntry ? siteHistory.indexOf(viewedEntry) : -1;
    siteHistIdx = keptIdx >= 0 ? keptIdx : null;
    siteLayer = nextLayer;
    paintSiteOpacity();
    siteLayer._wxAcceptedCycle = siteLayer._wxTileStats.cycle;
    activeSite = site;
    radarClockSkewMs = Number.isFinite(clockSkewMs) ? clockSkewMs : null;
    tileHealth = outcome.partial
      ? { state: 'partial', failures: outcome.failures, successes: outcome.successes,
          timedOut: false, retained: false }
      : null;

    clearSiteMarker();
    if (site.lat != null) {
      siteMarker = L.circleMarker([site.lat, site.lon], {
        radius: 5, color: '#4cc2ff', fillColor: '#4cc2ff', fillOpacity: 0.85, weight: 2
      }).bindTooltip(site.site + ' (radar site)', { direction: 'top', offset: [0, -4] }).addTo(map);
    }

    frameEpoch = validEpoch;
    siteUnconfirmed = false;
    if (viewingKeptScan()) paintSiteView();     // the kept scan keeps its caption
    else {
      $('histTime').textContent = WX.timeOf(validEpoch);
      captionShort(siteCaptionShort(site.site, validEpoch));
      renderAge();
    }
    renderLegend();
    renderCosts();
    renderMotionHint();
    return { ok: true, partial: outcome.partial };
  }

  /* ================= kept single-site scans ================= */
  function paintSiteOpacity() {
    const o = radarOpacity();
    const viewing = viewingKeptScan();
    if (siteLayer) siteLayer.setOpacity(viewing ? 0 : o);
    siteHistory.forEach((entry, i) => entry.layer.setOpacity(viewing && i === siteHistIdx ? o : 0));
  }

  // Called at the commit of a new scan, while frameEpoch/activeSite still
  // describe the outgoing layer. Returns true when the layer was kept.
  function keepSiteScan(lyr, nextSite, nextEpoch) {
    if (!keepSiteHistory || lyr !== siteLayer || !activeSite || frameEpoch == null) return false;
    if (activeSite.site !== nextSite.site || frameEpoch === nextEpoch) return false;
    // Only a layer that was committed as verified imagery is a scan.
    if (lyr._wxAcceptedCycle == null) return false;
    // freezeTiles() also discards tiles already in flight, which would land
    // with the source's newer scan; releaseTiles() never lifts it.
    if (typeof lyr.freezeTiles === 'function') lyr.freezeTiles();
    else if (typeof lyr.holdTiles === 'function') lyr.holdTiles();
    lyr.setOpacity(0);
    siteHistory.push({ layer: lyr, epoch: frameEpoch, site: activeSite.site });
    const map = WX.mapview.map;
    while (siteHistory.length > SITE_HISTORY_MAX) {
      const oldest = siteHistory.shift();
      if (map) map.removeLayer(oldest.layer);
    }
    siteHistNote = '';
    return true;
  }

  // Removes every kept scan. When one was on screen and the live scan is
  // still there, the live scan comes back with its own caption and age.
  function clearSiteHistory(reason) {
    const map = WX.mapview.map;
    const had = siteHistory.length > 0;
    const wasViewing = siteHistIdx != null;
    for (const entry of siteHistory) if (map) map.removeLayer(entry.layer);
    siteHistory = [];
    siteHistIdx = null;
    siteHistNote = had && reason ? reason : '';
    if (wasViewing && open && isSiteProduct() && siteLayer) paintSiteView();
    else renderSiteHistory();
  }

  function paintSiteView() {
    if (!open || !isSiteProduct()) { renderSiteHistory(); return; }
    paintSiteOpacity();
    if (viewingKeptScan()) {
      const entry = siteHistory[siteHistIdx];
      $('histTime').textContent = WX.timeOf(entry.epoch);
      captionShort(entry.site + ' ' + P().name + ' · ' + WX.timeOf(entry.epoch) + ' · KEPT SCAN, NOT LIVE');
    } else if (activeSite && frameEpoch != null) {
      $('histTime').textContent = WX.timeOf(frameEpoch);
      captionShort(siteCaptionShort(activeSite.site, frameEpoch));
    }
    renderAge();
    renderCosts();       // ends in renderSiteHistory() and renderRefreshState()
  }

  // dir -1 is earlier, +1 later; stepping past the newest kept scan is Live.
  function stepSiteHistory(dir) {
    if (!open || !isSiteProduct() || !siteHistory.length) return;
    const live = siteHistory.length;
    const from = siteHistIdx == null ? live : siteHistIdx;
    const to = Math.max(0, Math.min(live, from + dir));
    siteHistIdx = to === live ? null : to;
    paintSiteView();
  }

  function siteHistoryLive() {
    if (siteHistIdx == null) return;
    siteHistIdx = null;
    paintSiteView();
  }

  // §5.7a: read strictly. Turning it on spends nothing; turning it off
  // releases every kept layer.
  function setKeepSiteHistory(on) {
    keepSiteHistory = on === true;
    WX.store.set('radarSiteHistory', keepSiteHistory);
    const toggle = $('siteHistoryToggle');
    if (toggle) toggle.checked = keepSiteHistory;
    if (!keepSiteHistory) clearSiteHistory('');
    else renderSiteHistory();
    renderCosts();
  }

  // The label is a status region: rewrite only on change.
  function setStatusText(el, text) { if (el && el.textContent !== text) el.textContent = text; }

  function renderSiteHistory() {
    const row = $('siteHistRow');
    if (!row) return;
    const show = keepSiteHistory && open && isSiteProduct();
    row.hidden = !show;
    if (!show) { setStatusText($('siteHistLabel'), ''); return; }
    const n = siteHistory.length;
    const viewing = viewingKeptScan();
    $('siteHistPrevBtn').disabled = !n || (viewing && siteHistIdx === 0);
    $('siteHistNextBtn').disabled = !viewing;
    $('siteHistLiveBtn').disabled = !viewing;
    let text;
    if (viewing) {
      // The time is the source's own scan time, kept from when it was live;
      // its age is in the readout and on-map strip, from the source clock.
      const entry = siteHistory[siteHistIdx];
      text = 'Kept scan ' + (siteHistIdx + 1) + ' of ' + n + ' · ' + entry.site + ' scan ' +
        WX.timeOf(entry.epoch) + ' · NOT LIVE. Already-loaded tiles only, nothing re-downloaded. ' +
        'Auto-refresh waits for Live.';
    } else if (!siteLayer || frameEpoch == null) {
      text = 'No scan on screen to keep.';
    } else if (n) {
      text = 'Live · scan ' + WX.timeOf(frameEpoch) + ' · ' + n + ' earlier scan' + (n === 1 ? '' : 's') +
        ' kept (up to ' + SITE_HISTORY_MAX + '). Stepping back is free.';
    } else {
      text = 'Live · scan ' + WX.timeOf(frameEpoch) + ' · no earlier scans kept yet. Each newer scan ' +
        'drawn this session keeps the one before it.';
    }
    if (siteHistNote && !viewing) text += ' ' + siteHistNote;
    setStatusText($('siteHistLabel'), text);
  }

  // Shared exit for "we are not going to draw a layer". Always tears the old
  // layer down first: leaving the previous site's tiles up while the caption
  // says something else is how you misread a storm.
  function showNoSiteData(message) {
    const map = WX.mapview.map;
    if (!map) return;
    if (siteLayer) { map.removeLayer(siteLayer); siteLayer = null; }
    clearSiteHistory('');
    clearSiteMarker();
    frameEpoch = null;
    radarClockSkewMs = null;
    siteUnconfirmed = false;
    tileHealth = null;
    renderAge();
    renderLegend();
    caption('no live ' + P().name + ' here', message);
    // The poll path reaches here without renderCosts(), so the Layers tag, the
    // Refresh/Retry label and the DATA rows would keep describing the layer
    // that was just removed. renderCosts() ends in renderRefreshState().
    renderCosts();
  }

  /* A transport failure is not evidence that the picture on screen is wrong,
     and blanking the map on every dropped connection is its own kind of lie.
     Keep the last verified scan, say plainly that it could not be confirmed,
     and let the existing display policy retire it: it comes off the map like
     any other stale scan at the next ageSiteFrame call after it crosses
     SITE_MAX_SOURCE_AGE_S (poll backoff can stretch that to 8x the interval;
     it already shows red STALE in the meantime). */
  function ageSiteFrame(message) {
    const map = WX.mapview.map;
    if (!map) return;
    if (!siteLayer || frameEpoch == null || !activeSite) { showNoSiteData(message); return; }
    if (!isFresh(frameEpoch, radarClockSkewMs)) {
      activeSite = null;
      showNoSiteData(message + ' The scan that was on screen has now aged past the ' +
        'one-hour limit, so it has been removed rather than left to look current.');
      return;
    }
    siteUnconfirmed = true;
    captionShort(siteCaptionShort(activeSite.site, frameEpoch));
    captionAbout(message);
    renderAge();
    // siteUnconfirmed is one of the inputs to the Retry label; repaint it.
    renderRefreshState();
  }

  // Distances and speeds follow the app-wide units choice (WX.units). The
  // fallback only serves test harnesses that load this file without core.js.
  const distText = km => typeof WX.fmtDistKm === 'function' ? WX.fmtDistKm(km) : Math.round(km) + ' km';
  const speedText = kmh => typeof WX.fmtSpeed === 'function' ? WX.fmtSpeed(kmh) : Math.round(kmh) + ' km/h';
  let sitePickerPool = null;
  let siteAboutFellBack = '';

  function populateSitePicker(candidates, selected) {
    const sel = $('siteSelect');
    sitePickerPool = candidates;
    sel.innerHTML = candidates.map(c =>
      '<option value="' + c.site + '">' + c.site + ' · ' + distText(c.distKm) + '</option>').join('');
    sel.value = selected;
    $('siteRow').hidden = false;
  }

  const COUPLET_TIP = ' Rotation shows as a tight couplet: a bright green (inbound) patch immediately next to a ' +
    'bright red (outbound) patch, close enough together to look like one feature. If NWS has issued a Tornado ' +
    'Warning (red outline) or Severe T-storm Warning (orange outline) nearby, its polygon is drawn on the map — ' +
    'that is the officially confirmed signal, more reliable than eyeballing colour alone.';

  function siteAbout(site, far, fellBack) {
    if (product === 'vel') {
      return 'Single-site, not a composite: ' + site + far + '. Storm-relative subtracts the radar\'s ' +
        'estimated mean storm motion, which makes rotation easier to spot but can mislead when storms in view ' +
        'are moving in different directions. Base velocity is not available — this source stopped publishing it ' +
        'in 2022.' + fellBack + COUPLET_TIP + ' Source: IEM/NWS.';
    }
    return 'Single-site, not a composite: ' + site + far + '. This is one radar\'s own base reflectivity ' +
      'scan, rendered natively to zoom 9 against the composite\'s 7 — so it stays sharp where the composite ' +
      'blurs, and it shows the beam\'s own coverage, including the cone of silence directly overhead and the ' +
      'shadow behind terrain. There is only ever the current scan, so the timeline is off: this source keeps ' +
      'no archive.' + fellBack + ' Source: IEM/NWS.';
  }

  function siteDistanceText(site) {
    return site.distKm > GOOD_DOPPLER_RANGE_KM
      ? ' (' + distText(site.distKm) + ' away — outside good Doppler range, coverage may be thin or absent)'
      : ' (' + distText(site.distKm) + ' away)';
  }

  function confirmExistingSite(clockSkewMs) {
    if (!activeSite || frameEpoch == null) return;
    radarClockSkewMs = Number.isFinite(clockSkewMs) ? clockSkewMs : null;
    siteUnconfirmed = false;
    // A kept scan the user is viewing keeps its own caption.
    if (!viewingKeptScan()) captionShort(siteCaptionShort(activeSite.site, frameEpoch));
    captionAbout(siteAbout(activeSite.site, siteDistanceText(activeSite), ''));
    renderAge();
  }

  // fit:true means the user just switched into a single-site product, so it's
  // fair to pull the view back — a velocity field zoomed to street level is a
  // wall of ground clutter, and the couplet you're looking for only reads at
  // storm scale.
  // Returns false when the *source* failed rather than answering, so a poll can
  // back off instead of treating an outage as a successful "no data" check.
  async function openSiteProduct(opts, ticket) {
    const gen = ticket || newGen();
    const code = P().code;
    const map0 = WX.mapview.map;
    if (!map0) return true;
    setTimelineEnabled(false);   // the source publishes one scan; there is nothing to scrub
    stopHistPlay();
    // Any load of the site product is an explicit request for the newest
    // scan, so a kept scan being viewed gives way to the live one first.
    siteHistoryLive();
    dropFrameLayers(null);
    if (opts && opts.fit && map0.getZoom() > SITE_VIEW_ZOOM) map0.setZoom(SITE_VIEW_ZOOM);

    const candidates = WX.nexrad.nearest(WX.state.lat, WX.state.lon, 8);
    if (!candidates.length || candidates[0].distKm > NO_SITE_COVERAGE_KM) {
      $('siteRow').hidden = true;
      const nearest = candidates[0];
      activeSite = null;
      showNoSiteData('No free public single-site radar covers this location (nearest NEXRAD site is ' +
        (nearest ? nearest.site + ', ' + distText(nearest.distKm) + ' away' : 'none') +
        '). Coverage is the US NEXRAD network only. The composite still works worldwide.');
      return true;
    }

    const inRange = candidates.filter(c => c.distKm <= SITE_PICKER_RANGE_KM);
    const pool = inRange.length ? inRange : [candidates[0]];
    populateSitePicker(pool, (pool.find(c => c.site === siteOverride) || pool[0]).site);

    const respectCap = !!(opts && opts.respectCap);
    const resolved = await resolveSite(pool, code, gen, respectCap);
    // Up to three sequential metadata probes happened above; the user may well
    // have switched product by now, and P() would name a different one.
    if (resolved.cancelled || stale(gen) || !WX.mapview.map || P().code !== code ||
        (respectCap && WX.data.capHit)) return true;
    if (resolved.failed) {
      // The service did not answer. Say that, keep whatever was verified last,
      // and tell the caller this was a failure so the poller backs off.
      ageSiteFrame('Could not reach the single-site radar source (tried ' +
        resolved.tried.join(', ') + '). This is a connection or server failure, not a report ' +
        'that there is no weather — anything still on screen is the last confirmed scan and ' +
        'carries its own age. The composite is unaffected.');
      return false;
    }
    if (resolved.clockUnverified) {
      activeSite = null;
      showNoSiteData('The single-site radar source supplied a scan time, but no source clock came with it. ' +
        'IEM\'s clock reaches the page only through the app\'s own server (start it with run.cmd or ' +
        'serve.py). The one-hour freshness limit cannot be verified, so nothing is drawn rather than ' +
        'trusting this device\'s clock. The composite remains available with an explicitly unverified age.');
      return false;
    }
    if (!resolved.site) {
      activeSite = null;
      showNoSiteData('No current ' + P().name + ' scan from ' + resolved.tried.join(', ') +
        ' — the source answered but is not publishing these sites right now. Nothing is drawn rather ' +
        'than showing you an old scan. The composite is unaffected.');
      return true;
    }

    const applied = await applySiteFrame(resolved.site, resolved.epoch, resolved.clockSkewMs, gen, code);
    if (applied.cancelled || stale(gen) || !WX.mapview.map || P().code !== code) return true;
    if (!applied.ok) {
      // A picker transition is a transaction: if its tiles cannot prove they
      // contain usable imagery, roll the control back to the still-rendered
      // verified site instead of leaving control and picture contradictory.
      if (activeSite) {
        siteOverride = activeSite.site;
        $('siteSelect').value = activeSite.site;
      }
      return false;
    }
    $('siteSelect').value = activeSite.site;

    const far = siteDistanceText(activeSite);
    const fellBack = resolved.tried.length > 1
      ? ' ' + resolved.tried.slice(0, -1).join(' and ') + ' had no current scan, so this fell back to the next site.'
      : '';

    siteAboutFellBack = fellBack;
    captionAbout(siteAbout(activeSite.site, far, fellBack));
    return true;
  }

  /* ================= storm motion =================
     The question people actually have is not "where is the rain" but "when
     does it get here". Two clicks on the same cell in two different frames
     answer it, and both frames are already on screen and already paid for — so
     this is the rare feature that costs nothing at all.

     Deliberately manual. Automatic cell tracking off rendered tiles would mean
     guessing at correlation between two upscaled images, and this app does not
     show you a number it cannot stand behind. */
  let motionMode = false;
  let motionA = null;               // {lat, lon, time}
  let lastMotion = null;            // {a, b, text}: the result on screen, repainted on a units change
  const MOTION_MIN_KM = 1.5;        // below this the two clicks are the same point
  const MOTION_MISS_KM = 15;        // beyond this it passes to the side rather than over

  function motionAvailable() { return open && product === 'refl' && frames.length > 1; }

  function renderMotionHint() {
    const btn = $('motionBtn');
    btn.disabled = !motionAvailable();
    btn.classList.toggle('active', motionMode);
    btn.setAttribute('aria-pressed', String(motionMode));
    if (!motionAvailable()) {
      $('motionOut').textContent = open
        ? 'Storm motion needs the composite loop — it measures a cell between two frames.'
        : '';
      return;
    }
    if (!motionMode) return;
    $('motionOut').textContent = motionA
      ? 'Now step to a different frame (← →) and click the same cell again.'
      : 'Click a cell on the map, then change frame and click it again.';
  }

  function setMotionMode(on) {
    if (on && !motionAvailable()) return;
    if (on && WX.mapview && WX.mapview.measuring) WX.mapview.cancelMeasure();
    motionMode = on;
    const cancel = $('motionCancelBtn');
    if (cancel) cancel.hidden = !on;
    motionA = null;
    document.body.classList.toggle('motion', on);
    if (on) WX.location.cancelPicking();
    else WX.mapview.clearMotion();
    if (!on) $('motionOut').textContent = '';
    renderMotionHint();
  }

  function describeMotion(a, b) {
    const dt = b.time - a.time;                    // seconds, guaranteed positive by the caller
    const d = WX.geo.offsetKm(a.lat, a.lon, b.lat, b.lon);
    const travelled = Math.hypot(d.x, d.y);
    if (travelled < MOTION_MIN_KM) {
      return { text: 'Those two clicks are within ' + distText(MOTION_MIN_KM) + ' of each other — either the cell ' +
        'is near-stationary, or the second click missed it. Try again on a clear, distinct feature.' };
    }
    const speedKmh = travelled / (dt / 3600);
    const heading = WX.geo.bearingOf(d.x, d.y);
    const speedTxt = speedText(speedKmh);

    // Where the cell is relative to the user, resolved along and across its track.
    const u = WX.geo.offsetKm(b.lat, b.lon, WX.state.lat, WX.state.lon);
    const along = (u.x * d.x + u.y * d.y) / travelled;        // km still to cover toward you
    const across = Math.abs(u.x * d.y - u.y * d.x) / travelled;  // km it misses you by

    let verdict;
    if (along <= 0) {
      verdict = 'Moving away from you.';
    } else {
      // The cell was at b when that frame was made, not now, so the frame's age
      // comes off the countdown. A frame stamped ahead of this clock is age zero.
      const arrival = b.time + along / speedKmh * 3600;       // epoch seconds
      const mins = Math.round((arrival - Math.max(radarNowS(), b.time)) / 60);
      const time = WX.timeOf(arrival);
      const ago = ' (~' + -mins + ' min ago)';
      if (across > MOTION_MISS_KM) {
        const side = distText(across) + ' to the side.';
        verdict = mins >= 1
          ? 'Closest approach around ' + time + ' (in ~' + mins + ' min), passing about ' + side
          : mins <= -1
            ? 'Closest approach would already have been around ' + time + ago + ', about ' + side
            : 'Closest approach about now (' + time + '), passing about ' + side;
      } else {
        verdict = mins >= 1
          ? 'Reaches you around ' + time + ' (in ~' + mins + ' min) if it holds this track and speed.'
          : mins <= -1
            ? 'On this track it would already have reached you around ' + time + ago + '.'
            : 'Reaches you about now (' + time + ') if it holds this track and speed.';
      }
    }

    return {
      speedKmh: speedKmh, heading: heading, along: along, across: across,
      label: '~' + heading + ' ' + speedText(speedKmh),
      text: 'Approximate cell motion ' + heading + ' at ' + speedTxt + ', using ' +
        WX.fmtAge(dt) + ' between two composite generation times. Constituent radar images can be from ' +
        'different times, so speed and arrival timing are not exact. ' + verdict +
        ' This is a straight-line projection of two points you picked, not a forecast — ' +
        'storms turn, grow and die.'
    };
  }

  function onMotionClick(e) {
    if (!motionMode || !e || !e.latlng) return;
    if (WX.location.picking) return;             // location picking owns the click
    if (frameEpoch == null) return;
    const point = { lat: e.latlng.lat, lon: e.latlng.lng, time: frameEpoch };

    if (!motionA) {
      motionA = point;
      WX.mapview.markMotionStart(e.latlng);
      $('motionOut').textContent = 'First point marked at ' + WX.timeOf(point.time) +
        '. Step to a different frame (← →) and click the same cell.';
      return;
    }
    if (point.time === motionA.time) {
      $('motionOut').textContent = 'Both clicks are on the same frame (' + WX.timeOf(point.time) +
        '). Step the timeline first — the motion is measured between two times.';
      return;
    }

    // Clicking the older frame second is a perfectly reasonable way to work.
    const a = point.time < motionA.time ? point : motionA;
    const b = point.time < motionA.time ? motionA : point;
    const result = describeMotion(a, b);
    lastMotion = result.speedKmh ? { a: a, b: b, text: result.text } : null;
    $('motionOut').textContent = result.text;

    paintMotion(a, b, result);
    motionA = null;
  }

  function paintMotion(a, b, result) {
    if (!result.speedKmh) return;
    WX.mapview.drawMotion(a, b, result.label);
    if (result.along > 0) {
      // Extend the track ahead by exactly the distance the text claims is
      // left to cover, so the dotted line on screen ends where the sentence
      // does rather than at some arbitrary length.
      const d = WX.geo.offsetKm(a.lat, a.lon, b.lat, b.lon);
      const len = Math.hypot(d.x, d.y);
      WX.mapview.drawProjection(b, WX.geo.movedBy(b.lat, b.lon,
        d.x / len * result.along, d.y / len * result.along));
    }
  }

  /* ================= open / close / refresh ================= */
  function setChrome(on) {
    $('radarToggleBtn').textContent = on ? 'Hide radar' : 'Show radar';
    $('radarToggleBtn').setAttribute('aria-pressed', String(!!on));
    $('radarStateTag').textContent = on ? 'radar · ' + P().tag : 'radar off';
    renderRefreshState();
    if (!on) {
      tileHealth = null;
      layerAboutBase = '';
      $('siteRow').hidden = true;
      setTimelineEnabled(false);
      caption(WX.goes && WX.goes.open
        ? 'radar off · ' + WX.goes.shortLabel() + ' overlay'
        : null, null);
      setMotionMode(false);
    }
    renderLegend();
    renderCosts();
    renderMotionHint();
  }

  async function openRadar() {
    // `open` is only set at the end, and the R key calls toggle() directly
    // without the button's disabled state — three fast presses used to launch
    // three concurrent loads.
    if (open || opening) return;
    if (!WX.hasLocation()) {
      $('emptyNote').textContent = 'Set a location first — the LOCATION panel is on the left.';
      return;
    }
    if (typeof L === 'undefined') {
      $('emptyNote').textContent = 'Map library did not load. Alerts still work.';
      return;
    }
    opening = true;
    const run = {};
    openingRun = run;
    radarFailure = '';
    $('loadRadarBtn').disabled = true;
    $('radarToggleBtn').disabled = true;
    $('emptyNote').textContent = '';
    $('loadRadarBtn').innerHTML = '<span class="spin"></span>Loading radar…';
    try {
      setChrome(true);
      caption('loading ' + P().tag + '…', 'Loading radar. Satellite clouds remain independent.');
      WX.mapview.ensure();     // idempotent: location and GOES may already own the persistent map
      // Product changes during opening invalidate the current ticket. Keep the
      // opening transaction alive and load the newest selection before `open`
      // may commit, so layer, tag, caption, and controls cannot disagree.
      while (openingRun === run) {
        const selected = product, gen = newGen();
        try {
          if (PRODUCTS[selected].kind === 'site') await openSiteProduct({ fit: true }, gen);
          else await openFrameProduct(gen, { allowCap: true });
        } catch (error) {
          if (openingRun !== run) return;
          if (stale(gen) || product !== selected) continue;
          throw error;
        }
        if (!stale(gen) && product === selected) break;
      }
      if (openingRun !== run) return;
      open = true;
      WX.mapview.invalidate(60);
      startAgeTicker();
      WX.emit('radar', { open: true });
    } catch (e) {
      if (openingRun !== run) return;
      failRadar('Could not load radar. No radar image was added.', e);
      setChrome(false);
      discardProduct(product);
      $('emptyNote').textContent = 'Weather imagery failed to load. Use Retry radar in Layers; details are listed there.';
    } finally {
      if (openingRun !== run) return;
      openingRun = null;
      opening = false;
      $('loadRadarBtn').disabled = false;
      $('radarToggleBtn').disabled = false;
      renderCosts();
      renderMotionHint();
    }
  }

  function closeRadar() {
    if (!open && !opening) return;
    openingRun = null;
    opening = false;
    newGen();                 // invalidate anything still in flight
    siteTransition = null;
    refreshSeq++;
    refreshBusy = null;
    switchBusy = null;
    radarFailure = '';
    siteUnconfirmed = false;  // describes the scan just dropped; must not leak into a reopen
    $('loadRadarBtn').disabled = false;
    $('radarToggleBtn').disabled = false;
    pendingIdx = null;
    pendingSeq = 0;
    $('radarAutoToggle').checked = false;
    poller.stop();
    stopHistPlay();
    clearInterval(ageTimer);
    setMotionMode(false);

    // Radar leaves without taking the map or the independent GOES layer with
    // it. Warning polygons and the location pin remain useful on their own.
    dropFrameLayers(null);
    if (siteLayer && WX.mapview.map) WX.mapview.map.removeLayer(siteLayer);
    siteLayer = null;
    clearSiteHistory('');
    clearSiteMarker();
    frameEpoch = null;
    radarClockSkewMs = null;
    reflMeta = null;
    satMeta = null;
    frames = [];
    open = false;
    setChrome(false);
    renderAge();
    renderPollNote();
    WX.emit('radar', { open: false });
  }

  // Pulls the current product's newest scan and leaves the UI alone.
  function refreshFrame() {
    if (!open) return Promise.resolve(false);
    const key = [product, siteOverride, WX.state.lat, WX.state.lon].join('|');
    if (refreshFlight && refreshFlight.key === key && refreshFlight.seq === refreshSeq) return refreshFlight.promise;
    const flight = { key: key };
    refreshFlight = flight;
    flight.promise = performRefresh().finally(() => { if (refreshFlight === flight) refreshFlight = null; });
    flight.seq = refreshSeq;
    return flight.promise;
  }

  async function performRefresh() {
    if (!open) return;
    const gen = newGen();
    const seq = ++refreshSeq;
    const live = () => open && !stale(gen) && seq === refreshSeq && !!WX.mapview.map;
    // Button ownership is intentionally independent of loadGen. An automatic
    // poll may take a newer generation, but it never owns this manual button;
    // the manual operation must still release it when its joined/stale work
    // settles. Explicit user/location transitions bump refreshSeq and release
    // the old owner themselves.
    const ownsButton = () => seq === refreshSeq;
    refreshBusy = seq;
    radarFailure = '';
    renderRefreshState();
    try {
      if (isSiteProduct()) { await openSiteProduct(undefined, gen); }
      else if (isSatProduct()) {
        const wanted = product;
        const meta = await loadSatelliteMetadata(satLayerId(), P().tms);
        if (!live() || product !== wanted) return;
        if (!meta || !Number.isFinite(meta.latest)) throw new Error('no imagery time published');
        satMeta = meta;
        // Satellite frame times sit on a fixed ten-minute grid, so a rebuilt
        // list shares most of its times with the old one and the layers
        // already paid for are reused rather than re-fetched.
        frames = buildSatFrames(meta.latest);
        const stillPublished = frames.some(f => f.time === frameEpoch);
        pruneStaleFrames(stillPublished ? null : frameEpoch);
        $('histSlider').max = frames.length - 1;
        stopHistPlay();
        const shown = await showFrame(frames.length - 1, { gen: gen, allowCap: true });
        if (shown === true) pruneStaleFrames();
      } else {
        const data = await loadCompositeMetadata();
        if (!live() || product !== 'refl') return;
        const past = data.radar.past;
        reflMeta = data; frames = past;
        const currentStillPublished = frames.some(f => f.time === frameEpoch);
        pruneStaleFrames(currentStillPublished ? null : frameEpoch);
        $('histSlider').max = frames.length - 1;
        stopHistPlay();
        const shown = await showFrame(frames.length - 1, { gen: gen, allowCap: true });
        if (shown === true) pruneStaleFrames();
      }
    } catch (e) {
      if (seq === refreshSeq && live()) {
        failRadar('Could not refresh radar.', e);
        captionShort('Radar refresh failed' + (frameEpoch != null ? ' · showing ' + WX.timeOf(frameEpoch) : ' · no image'));
        captionAbout(radarFailure + (frameEpoch != null ? ' The previous dated image remains visible.' : ' No image is available.') +
          ' Use Retry radar beside the quoted cost.');
      }
    } finally {
      if (ownsButton()) { refreshBusy = null; renderRefreshState(); }
    }
  }

  /* ================= background poll =================
     Fetches only small metadata and pulls new tiles only when the underlying
     scan actually changed. Returns false on a real network failure so the
     poller backs off instead of hammering a dead connection every interval. */
  async function check() {
    if (!open || WX.data.capHit) return true;
    // A manual picker change owns its transaction. Starting a poll here would
    // take a newer load generation and could undo the user's selection with
    // the previously active site.
    if (siteTransition) return true;
    // Likewise a product switch / tile-size reload / manual refresh in flight
    // owns the current generation; a poll must not steal it (#54).
    if (switchBusy != null || refreshBusy != null) return true;
    const gen = newGen();
    // A poll resolving after the radar was unloaded, or after a product switch,
    // must touch nothing at all.
    const live = () => open && !stale(gen) && !!WX.mapview.map;
    try {
      if (isSiteProduct()) {
        // A kept scan is on screen by the user's choice. Replacing it, or
        // buying a new scan behind it, would be the poll overriding them;
        // Live resumes checking on the next tick.
        if (viewingKeptScan()) return true;
        const code = P().code;
        // No activeSite means the last attempt found nothing live; re-run the
        // full resolve so a site coming back online is picked up.
        if (!activeSite) {
          if (WX.data.capHit) return true;
          return await openSiteProduct({ respectCap: true }, gen) !== false;
        }
        if (WX.data.capHit) return true;
        const result = await fetchValidTime(WX.nexrad.iemId(activeSite.site), code);
        if (!live() || P().code !== code || WX.data.capHit) return true;
        // The user may have stepped back while the request was out. A step
        // takes no load generation, so check again rather than rely on stale().
        // (applySiteFrame keeps a kept scan chosen during its own wait.)
        if (viewingKeptScan()) return true;
        if (!result.ok) {
          // A transport failure. Do not probe three more sites, do not remove
          // the last verified layer, and do report the failure so the interval
          // backs off instead of hammering a dead connection.
          ageSiteFrame('Could not reach the single-site radar source on the last automatic check. ' +
            'The scan on screen is the last confirmed one and carries its own age.');
          return false;
        }
        if (result.epoch != null && !result.clockVerified) {
          activeSite = null;
          showNoSiteData('The automatic check received a scan time but no source clock. ' +
            'The freshness cutoff cannot be verified, so the single-site image has been removed rather than ' +
            'trusted against this device\'s clock.');
          return false;
        }
        if (!isFresh(result.epoch, result.clockSkewMs)) {
          if (WX.data.capHit) return true;
          return await openSiteProduct({ respectCap: true }, gen) !== false;
        }
        if (result.epoch !== frameEpoch) {
          const applied = await applySiteFrame(activeSite, result.epoch, result.clockSkewMs, gen, code);
          if (applied && applied.ok === false) return false;
          if (applied && applied.ok) confirmExistingSite(result.clockSkewMs);
        } else confirmExistingSite(result.clockSkewMs);
      } else if (isSatProduct()) {
        if (WX.data.capHit) return true;
        const wanted = product;
        const meta = await loadSatelliteMetadata(satLayerId(), P().tms);
        if (!live() || product !== wanted || WX.data.capHit) return true;
        if (!meta || !Number.isFinite(meta.latest)) return false;
        satMeta = meta;
        const wasAtLatest = frameIdx === frames.length - 1;
        frames = buildSatFrames(meta.latest);
        // Same rolling-window trap as the composite: a position into the old
        // array names a different observation in the new one, so re-find the
        // displayed frame by its time before anything reads frameIdx.
        const j = frames.findIndex(f => f.time === frameEpoch);
        $('histSlider').max = frames.length - 1;
        if (j >= 0) { frameIdx = j; $('histSlider').value = j; }
        pruneStaleFrames(j < 0 ? frameEpoch : null);

        let shown = true;
        if (j < 0) shown = await showFrame(frames.length - 1, { gen: gen });
        else if (frames[frames.length - 1].time !== frameEpoch && wasAtLatest) {
          shown = await showFrame(frames.length - 1, { gen: gen });
        } else renderCosts();
        if (shown === false) return false;
        if (shown === true) pruneStaleFrames();
      } else {
        if (WX.data.capHit) return true;
        const data = await loadCompositeMetadata();
        if (!live() || product !== 'refl' || WX.data.capHit) return true;
        const past = data.radar.past;

        const wasAtLatest = frameIdx === frames.length - 1;
        const latest = past[past.length - 1];
        reflMeta = data;
        frames = past;

        // RainViewer's window rolls — the oldest scan drops off, a new one
        // appends — so a *position* into the old array names a different scan
        // in the new one. Re-find the displayed scan by its time before
        // anything uses frameIdx, or pruneStaleFrames can delete the layer
        // that is on screen and leave the map blank under a caption still
        // naming it.
        const j = frames.findIndex(f => f.time === frameEpoch);
        $('histSlider').max = frames.length - 1;
        if (j >= 0) { frameIdx = j; $('histSlider').value = j; }

        // If the displayed generation just rolled out of the metadata window,
        // retain its verified layer until the replacement has real tile
        // successes. An all-error replacement is not authority to blank it.
        pruneStaleFrames(j < 0 ? frameEpoch : null);

        let shown = true;
        if (j < 0) shown = await showFrame(frames.length - 1, { gen: gen }); // ours rolled off entirely
        else if (latest.time !== frameEpoch && wasAtLatest) shown = await showFrame(frames.length - 1, { gen: gen });
        else renderCosts();
        if (shown === false) return false;
        if (shown === true) pruneStaleFrames();
      }
    } catch (e) {
      // Silent on a background poll — the connection dot and the poll note
      // already say it — but reported upward so the interval backs off.
      if (!live()) return true;
      renderAge();
      return false;
    }
    if (live()) renderAge();
    return true;
  }

  /* ================= product switching =================
     A switch changed `product`, the selected button, the product tag and
     `frameEpoch` immediately, but only removed the outgoing layer once the
     incoming product's metadata had arrived. If that request failed, the old
     single-site image stayed on the map while the interface said COMPOSITE and
     `activeLayer()` no longer recognised it, so its age readout vanished too:
     a weather image on screen under another product's identity and with no
     age at all, which is the one outcome this app must never produce.

     So the switch is transactional. The outgoing product's imagery comes off
     the map *before* the new identity is adopted, and every failure path
     leaves layer, tag, legend, caption, controls and age derived from the same
     committed product — an explicit empty state rather than a mislabelled
     picture. */
  function discardProduct(key) {
    const map = WX.mapview.map;
    if (!PRODUCTS[key]) return;
    tileHealth = null;
    radarClockSkewMs = null;
    if (PRODUCTS[key].kind === 'site') {
      if (siteLayer && map) map.removeLayer(siteLayer);
      siteLayer = null;
      clearSiteHistory('');
      clearSiteMarker();
      activeSite = null;
      siteUnconfirmed = false;
      $('siteRow').hidden = true;
    } else {
      stopHistPlay();
      dropFrameLayers(null);
      frames = [];
      reflMeta = null;
      satMeta = null;
      frameIdx = 0;
      setTimelineEnabled(false);
      if (PRODUCTS[key].source === 'gibs' && !WX.goes) $('goesRow').hidden = true;
    }
    frameEpoch = null;
  }

  async function switchProduct(next) {
    // Old callers may still use radar.setProduct('sat'). Route that intent to
    // the independent overlay in the current app instead of re-entering the
    // retired mutually-exclusive satellite mode. Focused legacy harnesses,
    // which do not load goes.js, continue to exercise the source path below.
    if (WX.goes && SATELLITE_PRODUCT_KEYS.includes(next)) {
      return WX.goes.setBand(next, true);
    }
    if (next === product || !PRODUCTS[next]) return;
    const previous = product;
    product = next;
    const gen = newGen();
    siteTransition = null;
    refreshSeq++;
    refreshBusy = null;
    switchBusy = open ? gen : null;
    radarFailure = '';
    renderRefreshState();
    WX.store.set('radarProduct', product);
    renderProductSelection();
    setMotionMode(false);
    if (opening) { $('radarStateTag').textContent = P().tag; renderCosts(); renderMotionHint(); return; }
    if (!open) { renderCosts(); renderMotionHint(); return; }   // just remember the preference

    // Commit the teardown before the relabel: nothing incompatible may still
    // be on the map once the tag names the new product.
    discardProduct(previous);
    $('radarStateTag').textContent = P().tag;
    caption('loading ' + P().tag + '…', '');
    renderLegend();
    renderAge();
    renderCosts();
    try {
      if (isSiteProduct()) await openSiteProduct({ fit: true }, gen);
      else await openFrameProduct(gen, { allowCap: true });
      if (stale(gen) || !open || product !== next) return;
      startAgeTicker();
    } catch (e) {
      if (!stale(gen) && open && product === next) {
        // Explicit empty state. The old product's tiles are already gone.
        discardProduct(next);
        failRadar('Could not load ' + P().tag + '.', e);
        caption('no ' + P().tag + ' on screen', 'Could not load ' + P().tag +
          '. Nothing is drawn rather than leaving another product\'s image under this label. ' +
          'Use Retry radar to try again.');
        renderLegend();
        renderAge();
      }
    } finally {
      if (switchBusy === gen) switchBusy = null;
      if (!stale(gen) && open && product === next) { renderCosts(); renderMotionHint(); }
    }
  }

  /* ================= polling ================= */
  function pollSeconds(value) {
    const seconds = Number(value);
    return RADAR_POLL_SECONDS.includes(seconds) ? seconds : DEFAULT_RADAR_POLL_SECONDS;
  }

  function baseIntervalMs() { return pollSeconds($('radarAutoInterval').value) * 1000; }

  function urgentActive() {
    return (WX.alerts.activeFeatures || []).some(f => {
      const s = (f.properties && f.properties.severity) || '';
      return s === 'Extreme' || s === 'Severe';
    });
  }

  function effectiveMs() {
    const base = baseIntervalMs();
    return ($('radarAdaptToggle').checked && urgentActive()) ? Math.min(base, URGENT_POLL_MS) : base;
  }

  function retune() {
    if (poller.running) poller.retune(effectiveMs());
    renderPollNote();
  }

  function renderPollNote() {
    const el = $('radarPollNote');
    if (!el) return;
    if (WX.data.capHit && $('radarAutoToggle').checked) {
      el.textContent = 'data cap reached — automatic imagery polling is paused until the cap clears.';
      el.className = 'note warn-note';
      return;
    }
    if (!poller.running || !open) {
      el.textContent = '';
      el.className = 'note';
      return;
    }
    const secs = Math.round(poller.intervalMs / 1000);
    const every = secs >= 60 ? Math.round(secs / 60) + 'm' : secs + 's';
    const why = poller.fails
      ? ' — backed off after ' + poller.fails + ' failed poll' + (poller.fails === 1 ? '' : 's')
      : ($('radarAdaptToggle').checked && urgentActive() ? ' — sped up, severe weather active' : '');
    el.textContent = 'polling every ' + every + why + '.';
    el.className = 'note' + (poller.fails ? ' warn-note' : '');
  }

  function syncPoller() {
    const on = $('radarAutoToggle').checked;
    poller.stop();
    // Preserve the requested state while the cap blocks paid polling. The
    // current checkbox, including edits made while paused, owns resumption.
    if (on && !WX.data.capHit) { poller.start(effectiveMs()); poller.runNow(); }
    WX.store.set('radarPollSec', pollSeconds($('radarAutoInterval').value));
    WX.store.set('radarAdapt', $('radarAdaptToggle').checked);
    renderPollNote();
  }

  /* ================= playback ================= */
  function stopHistPlay() {
    histPlaying = false;
    clearTimeout(histTimer);
    $('histPlayBtn').innerHTML = '&#9654;';
    $('histPlayBtn').setAttribute('aria-label', 'Play imagery loop');
  }

  // A self-scheduling chain rather than setInterval: each frame waits for its
  // own tiles before it is shown and before the clock for the next one starts,
  // so a slow frame delays the loop instead of dropping it half-drawn.
  async function playStep(allowCap) {
    if (!histPlaying) return;
    const next = frameIdx + 1 >= frames.length ? loopStart() : frameIdx + 1;
    const frame = frames[next];
    const alreadyRequested = !!(frame && frameLayers.has(frame.time));
    const shown = await showFrame(next, { allowCap: !!allowCap });
    // false is a tile failure, timeout, or cap gate; null is an ownership or
    // teardown cancellation. None is a displayed frame, so none may advance
    // the automatic chain or retry the same paid URL forever.
    if (shown !== true) { stopHistPlay(); return; }
    if (!histPlaying) return;
    const dwell = next === frames.length - 1 ? HIST_FRAME_MS * HIST_END_DWELL : HIST_FRAME_MS;
    // One explicit Play press authorizes at most one new paid frame at the cap.
    // Free cached frames do not consume that authorization.
    const carryCapAuthorization = !!allowCap && alreadyRequested;
    histTimer = setTimeout(() => playStep(carryCapAuthorization), dwell);
  }

  function toggleHistPlay() {
    if (histPlaying) { stopHistPlay(); return; }
    if (!frames.length || !isFrameProduct() || !open) return;
    histPlaying = true;
    $('histPlayBtn').innerHTML = '&#10073;&#10073;';
    $('histPlayBtn').setAttribute('aria-label', 'Pause imagery loop');
    // Scrubbed back behind the loop window? Start the loop where the loop is,
    // rather than playing frames the cost readout said we weren't going to.
    if (frameIdx < loopStart()) {
      const start = loopStart();
      const first = frames[start];
      const alreadyRequested = !!(first && frameLayers.has(first.time));
      showFrame(start, { allowCap: true }).then(shown => {
        if (shown !== true) { stopHistPlay(); return; }
        if (histPlaying) playStep(alreadyRequested);
      }, stopHistPlay);
    } else playStep(true);
  }

  /* ================= data saver (#17) =================
     Changing tile size invalidates every cached frame: their layers were built
     against the other size's URL template and Leaflet will not rewrite it. So
     this is a deliberate teardown, not an optimisation to skip — leaving the
     old frames on the map would let a later pan quietly buy 512px tiles while
     the interface said data saver, which is the kind of lie §5.5 and §5.7
     exist to prevent.

     The switch therefore costs one frame when the radar is open, and the
     control says so before it is touched. Everything else the user had cached
     is gone, and the loop price in the DATA panel goes back up to say so. */
  async function reloadForTileSize() {
    if (!open || !isCompositeProduct() || !frames.length) { renderCosts(); return; }
    stopHistPlay();
    const gen = newGen();
    refreshSeq++;
    const committed = frames.findIndex(f => f.time === frameEpoch);
    const target = committed >= 0 ? committed : frames.length - 1;
    // Busy for the same reason a product switch is: the map is deliberately
    // empty for a moment, and "no image" would read as a failure rather than
    // as the reload the user just asked for.
    switchBusy = gen;
    dropFrameLayers(null);
    // Nothing is on the map between here and the reload, so nothing may claim
    // to be: an age, a caption or a legend describing a layer that was just
    // removed is exactly the mislabelled-picture failure the product switch
    // was made transactional to avoid.
    frameEpoch = null;
    tileHealth = null;
    captionShort('loading ' + P().tag + '…');
    renderLegend();
    renderAge();
    renderRefreshState();
    renderCosts();
    // allowCap: the user pressed this, and manual actions stay allowed over
    // the cap. A failed reload leaves an explicit empty state, not old imagery.
    let shown = null;
    try {
      shown = await showFrame(target, { gen: gen, allowCap: true, announce: true });
    } finally {
      if (switchBusy === gen) switchBusy = null;
      renderRefreshState();
    }
    // Only the reload that is still the current one, and still left the map
    // empty, may write the empty state. A newer request that has already
    // committed a frame owns the caption.
    if (shown === true || stale(gen) || frameEpoch != null) return;
    captionShort('No radar image is shown.');
    renderCosts();
  }

  function setDataSaver(on) {
    const next = on === true;
    if (next === dataSaver) { renderCosts(); return Promise.resolve(); }
    dataSaver = next;
    WX.store.set('radarDataSaver', dataSaver);
    const toggle = $('radarSaverToggle');
    if (toggle) toggle.checked = dataSaver;
    return reloadForTileSize();
  }

  function applyLoopLen() {
    loopLen = parseInt($('loopLenSelect').value, 10) || 0;
    WX.store.set('loopFrames', loopLen);
    renderCosts();
  }

  /* ================= public ================= */
  WX.radar = {
    get open() { return open; },
    get loading() { return radarBusy(); },
    // SITE and velocity are single scans with the timeline disabled, so the cap
    // is holding back no playback for them (§J02: name only real paused work).
    get hasLoop() { return open && isFrameProduct() && frames.length > 1; },
    renderRefreshState: renderRefreshState,
    toggle() { open ? closeRadar() : openRadar(); },
    openRadar: openRadar,
    closeRadar: closeRadar,
    refreshFrame: refreshFrame,
    togglePlay: toggleHistPlay,
    setProduct: switchProduct,
    get dataSaver() { return dataSaver; },
    setDataSaver: setDataSaver,
    renderCosts: renderCosts,
    latestFrame() {
      if (!open || !isFrameProduct() || !frames.length) return;
      stopHistPlay();
      return showFrame(frames.length - 1, { announce: true, allowCap: true });
    },
    cancel() {
      if (!radarBusy()) return;
      if (opening) closeRadar();
      else {
        // A cancelled manual site change never loaded. Put the picker (and the
        // preference later refreshes read) back on the site still drawn, so
        // the control cannot name imagery that is not on the map.
        const cancelledSite = !!siteTransition && isSiteProduct() && !!activeSite;
        if (cancelledSite) {
          siteOverride = activeSite.site;
          $('siteSelect').value = activeSite.site;
          captionAbout(siteAbout(activeSite.site, siteDistanceText(activeSite), ''));
        }
        newGen();
        refreshSeq++;
        refreshBusy = null;
        switchBusy = null;
        siteTransition = null;
        pendingIdx = null;
        stopHistPlay();
        dropFrameLayers(frameEpoch);
        failRadar('Radar update cancelled.');
        captionShort(radarFailure + (frameEpoch != null ? ' Showing ' + WX.timeOf(frameEpoch) + '.' : ' No radar image is shown.'));
        renderCosts();
      }
      const button = $('radarRefreshBtn');
      if (button && typeof button.focus === 'function') button.focus();
    },
    toggleMotion() { setMotionMode(!motionMode); },
    get measuring() { return motionMode; },
    cancelMotion() { if (motionMode) setMotionMode(false); },
    stopPolling(options) {
      poller.stop();
      if (!(options && options.preserveIntent)) $('radarAutoToggle').checked = false;
      renderPollNote();
    },
    // Only worth resuming if there is still a radar on screen to poll for;
    // returns whether it actually restarted so the caller can say so honestly.
    resumePolling() {
      if (!open) {
        $('radarAutoToggle').checked = false;
        renderPollNote();
        return false;
      }
      if (WX.data.capHit) { renderPollNote(); return false; }
      $('radarAutoToggle').checked = true;
      syncPoller();
      return poller.running;
    },
    // Used by the clipboard summary in ui.js.
    summary() {
      // Describes the scan on screen: a kept scan while one is viewed (its
      // own time and age, marked not live), otherwise the committed frame.
      const epoch = shownEpoch();
      if (!open || epoch == null) return null;
      const kept = viewingKeptScan() ? siteHistory[siteHistIdx] : null;
      const age = radarNowS() - epoch;
      const stated = age < -SITE_MAX_FUTURE_S
        ? 'timestamp is ahead of the source clock'
        : WX.fmtAge(age) + ' old' + (clockVerified() ? '' : ', age unverified');
      // Unconfirmed and tile health describe the live scan, so under a kept
      // scan they are labelled as such.
      const liveTag = kept ? ', live scan ' : ', ';
      return P().tag + ' ' + P().readout + ' ' + WX.timeOf(epoch) +
        ' (' + (kept ? 'KEPT SCAN, NOT LIVE, ' : '') + stated + ')' +
        (siteUnconfirmed ? liveTag + 'UNCONFIRMED — source unreachable' : '') +
        (tileHealth ? liveTag + (tileHealth.state === 'partial'
          ? 'DEGRADED — some visible imagery tiles failed'
          : 'DEGRADED — visible imagery tiles failed') : '') +
        (kept ? ', site ' + kept.site : isSiteProduct() && activeSite ? ', site ' + activeSite.site : '') +
        (isSatProduct() ? ', ' + goesLabel(goesSat()) : '');
    },
    stepFrame(delta) {
      if (!open || !isFrameProduct() || !frames.length) return;
      stopHistPlay();
      // Step from the frame being loaded, not the one still on screen, so
      // presses during a slow load queue up instead of all targeting the same
      // frame and collapsing into one.
      const from = pendingIdx != null ? pendingIdx : frameIdx;
      showFrame(from + delta, { announce: true, allowCap: true });
    },

    initUI() {
      $('loadRadarBtn').onclick = () => {
        if (WX.hasLocation()) { openRadar(); return; }
        const panel = $('panelLocation');
        if (panel) panel.open = true;
        const field = $('latIn');
        if (field && typeof field.focus === 'function') field.focus();
        $('emptyNote').textContent = 'Choose a location first; the map will open automatically.';
      };
      $('radarToggleBtn').onclick = () => WX.radar.toggle();
      if ($('radarRefreshBtn')) $('radarRefreshBtn').onclick = () => open ? refreshFrame() : openRadar();
      if ($('radarCancelBtn')) $('radarCancelBtn').onclick = () => WX.radar.cancel();
      if ($('motionCancelBtn')) $('motionCancelBtn').onclick = () => {
        setMotionMode(false);
        const button = $('motionBtn');
        if (button && typeof button.focus === 'function') button.focus();
      };
      if ($('latestFrameBtn')) $('latestFrameBtn').onclick = () => WX.radar.latestFrame();
      $('refreshBtn').onclick = () => {
        if (open) refreshFrame();
        if (WX.goes && WX.goes.open) WX.goes.refresh();
      };
      RADAR_PRODUCT_KEYS.forEach(key => { $(PRODUCT_BUTTON_ID[key]).onclick = () => switchProduct(key); });
      // During a rolling update without goes.js, preserve the old exclusive
      // satellite controls. The normal app gives them to the overlay module.
      if (!WX.goes) SATELLITE_PRODUCT_KEYS.forEach(key => {
        $(PRODUCT_BUTTON_ID[key]).onclick = () => switchProduct(key);
      });

      /* Switching satellite is a product reload, not a filter: the layer id is
         part of every tile URL, so the frames already on the map belong to the
         other spacecraft and cannot be reused. Tear them down first — leaving
         GOES-East imagery up while the caption reads GOES-West is the same
         mislabelling the product switch goes to such lengths to prevent. */
      if (!WX.goes) $('goesSelect').onchange = e => {
        goesOverride = e.target.value === 'west' ? 'west' : 'east';
        WX.store.set('goesSat', goesOverride);
        if (!open || !isSatProduct()) return;
        const gen = newGen();
        const wanted = product;
        const requested = goesLabel(goesOverride);
        refreshSeq++;
        refreshBusy = null;
        renderRefreshState();
        discardProduct(wanted);
        renderProductSelection();
        caption('loading ' + requested + ' ' + P().tag + '…', '');
        renderAge();
        renderLegend();
        openSatellite(gen, { allowCap: true }).catch(e => {
          failSatelliteReload(gen, wanted, requested, e,
            'Nothing is drawn rather than leaving the picture from the other satellite under this label.');
        }).finally(() => {
          if (!stale(gen) && open && product === wanted) { renderCosts(); renderMotionHint(); }
        });
      };
      $('zoomInBtn').onclick = () => WX.mapview.zoomBy(1);
      $('zoomOutBtn').onclick = () => WX.mapview.zoomBy(-1);
      $('recenterBtn').onclick = () => WX.mapview.recenter();
      $('motionBtn').onclick = () => setMotionMode(!motionMode);

      $('siteSelect').onchange = e => {
        siteOverride = e.target.value;
        if (open && isSiteProduct()) {
          const gen = newGen();
          const transition = { gen: gen, site: siteOverride };
          siteTransition = transition;
          refreshSeq++;
          refreshBusy = null;
          renderRefreshState();
          captionAbout('Loading manually selected radar site ' + siteOverride + '. The current verified ' +
            'site remains visible until the replacement has successful tiles.');
          Promise.resolve(openSiteProduct(undefined, gen)).catch(() => false).then(result => {
            if (siteTransition !== transition || stale(gen)) return;
            if (result === false && activeSite) {
              siteOverride = activeSite.site;
              $('siteSelect').value = activeSite.site;
            }
          }).finally(() => {
            if (siteTransition === transition) siteTransition = null;
            renderRefreshState();
          });
        }
      };

      $('histSlider').oninput = e => {
        stopHistPlay();
        const i = parseInt(e.target.value, 10);
        const frame = frames[i];
        if (frame) {
          const cost = frameLayers.has(frame.time) ? 'cached · free' :
            'download ~' + WX.fmtBytes(tilesForLayer(productNativeZoom()) * productTileBytes());
          $('histTime').textContent = 'Preview ' + WX.timeOf(frame.time) + ' · ' + cost + ' · release to show';
          $('histSlider').setAttribute('aria-valuetext', frameValueText(frame, i, true));
        }
      };
      $('histSlider').onchange = e => {
        stopHistPlay();
        showFrame(parseInt(e.target.value, 10),
          { wait: false, announce: true, allowCap: true });
      };
      $('histPlayBtn').onclick = toggleHistPlay;
      $('histPrevBtn').onclick = () => WX.radar.stepFrame(-1);
      $('histNextBtn').onclick = () => WX.radar.stepFrame(1);
      $('loopLenSelect').onchange = applyLoopLen;

      $('opacityRange').oninput = applyOpacity;
      $('legendToggle').onchange = () => { WX.store.set('legend', $('legendToggle').checked); renderLegend(); };
      $('radarAutoToggle').onchange = syncPoller;
      $('radarAutoInterval').onchange = () => { if ($('radarAutoToggle').checked) syncPoller(); };
      $('radarAdaptToggle').onchange = syncPoller;
      $('radarSaverToggle').onchange = () => setDataSaver($('radarSaverToggle').checked);
      $('siteHistoryToggle').onchange = () => setKeepSiteHistory($('siteHistoryToggle').checked);
      $('siteHistPrevBtn').onclick = () => stepSiteHistory(-1);
      $('siteHistNextBtn').onclick = () => stepSiteHistory(1);
      $('siteHistLiveBtn').onclick = siteHistoryLive;

      WX.on('map:click', onMotionClick);

      // Moving the map invalidates every cached frame: their tiles cover the old
      // view. Dropping them here, before Leaflet asks them for tiles, is the
      // difference between one frame's worth of traffic and thirteen.
      WX.on('map:viewchange', () => {
        // Kept scans are tile layers for the old view; held, they would show
        // gaps, and released they would fetch the source's newest scan.
        if (siteHistory.length) {
          clearSiteHistory('Kept scans were cleared because the map moved: a kept scan is a tile layer ' +
            'and would have to re-download for the new view, and the source would send its latest scan, ' +
            'not the one kept.');
        }
        if (!isFrameProduct() || frameLayers.size < 2) return;
        stopHistPlay();
        // frameIdx belongs to the newest metadata array and can already name a
        // replacement while a rolled-off, verified frame is still visible.
        // The committed identity is frameEpoch.
        dropFrameLayers(frameEpoch);
      });
      // The pre-move event deliberately sees the old zoom. Reprice only once
      // Leaflet has committed the destination view.
      WX.on('map:viewsettled', renderCosts);

      // §5.10 / #30: the frame drop above stops the *loop* from re-buying itself
      // on a gesture, but the one surviving frame is still a tile layer Leaflet
      // will refill for the new view — 449 KB at z7, measured in #15, with
      // nothing quoted first. viewspend.js owns the hold and the combined price;
      // radar only says what it would cost and which layers would spend.
      if (WX.viewspend && WX.viewspend.register) {
        WX.viewspend.register({
          key: 'radar',
          get label() { return isSatProduct() ? 'satellite imagery' : 'radar'; },
          quote() {
            if (!open || !activeLayer()) return null;
            const tiles = tilesForLayer(productNativeZoom());
            const mean = productMeanBytes();
            return {
              expected: tiles * mean,
              ceiling: tiles * productTileBytes(),
              // What the *next* Play would cost at the destination zoom. The
              // gesture does not spend it, but quoting the still frame alone
              // understates the real price of moving a loaded loop by 2-3x
              // (#15), and the user would meet that bill on a keypress they
              // reasonably believe they have already paid for.
              pending: unloadedFrameCount() * tiles * productTileBytes()
            };
          },
          /* #17: a view priced above the threshold has exactly two answers
             today — pay it, or don't see it. The composite has a third, so it
             is offered here at its own price. Offered, never taken on the
             app's initiative: this flips a stored preference and gives up
             sharpness, which is the user's call, and the sharp imagery stays
             the default for anyone who does not answer. */
          cheaper() {
            if (!open || !activeLayer() || !isCompositeProduct() || dataSaver) return null;
            const tiles = tilesForLayer(productNativeZoom());
            const mean = typeof WX.tileMeanBytes === 'function'
              ? WX.tileMeanBytes(REFL_SAVER_SOURCE) : REFL_SAVER_TILE_BYTES;
            return {
              label: 'Load smaller radar tiles',
              note: 'Smaller radar tiles',
              expected: tiles * mean,
              ceiling: tiles * ceilingFor(REFL_SAVER_SOURCE, REFL_SAVER_TILE_BYTES),
              // The reload builds the replacement layer before viewspend hands
              // the view back, so the tiles bought here are the 256px ones.
              apply() { return setDataSaver(true); }
            };
          },
          targets() {
            const out = Array.from(frameLayers.values());
            if (siteLayer) out.push(siteLayer);
            return out;
          },
          onHoldChange() { renderRefreshState(); }
        });
      }

      // A severe warning appearing is exactly when a two-minute-old picture
      // stops being good enough.
      WX.on('alerts', retune);

      // Polling is stopped by ui.js, but playback owns its own asynchronous
      // chain and must stop at the cap independently. A later explicit Play,
      // scrub, or step action may authorize one uncached frame at a time.
      WX.on('data:cap', () => {
        stopHistPlay();
        renderCosts();
      });
      WX.on('metered', () => renderCosts());

      // A new location invalidates any manually-picked site, and any motion
      // measurement, which was relative to the old one.
      WX.on('location', () => {
        const gen = newGen();
        refreshSeq++;
        refreshBusy = null;
        switchBusy = null;
        renderRefreshState();
        siteTransition = null;
        siteOverride = null;
        activeSite = null;
        setMotionMode(false);
        $('emptyNote').textContent = '';
        // A site layer belongs to the old coordinates and must not survive
        // under the new location identity. While opening, settleSelection sees
        // the invalidated ticket and retries against the current coordinates.
        if ((open || opening) && isSiteProduct()) {
          showNoSiteData('Location changed; selecting a radar site for the new coordinates.');
          if (open) openSiteProduct({ fit: true }, gen).catch(() => {});
        }
        // The proposed satellite follows the longitude whether or not anything
        // is loaded: this is the control saying which one it would use, and it
        // was left showing the previous coast's answer when the radar happened
        // to be off. An explicit manual pick still wins.
        renderProductSelection();
        // Crossing into the other satellite's better view also changes which
        // layer every tile URL names, so imagery already on screen is now the
        // wrong spacecraft for this location.
        if (open && isSatProduct()) {
          if (!goesOverride && satMeta && satMeta.layer !== satLayerId()) {
            const wanted = product;
            const requested = goesLabel(goesSat());
            discardProduct(wanted);
            renderProductSelection();
            caption('loading ' + requested + ' ' + P().tag + '…', '');
            renderAge();
            renderLegend();
            renderCosts();
            renderMotionHint();
            if (WX.data.capHit) {
              failSatelliteReload(gen, wanted, requested, new Error('data cap'));
            } else {
              openSatellite(gen).catch(e => {
                failSatelliteReload(gen, wanted, requested, e,
                  'Nothing is drawn rather than leaving imagery from the wrong satellite for this location.');
              }).finally(() => {
                if (!stale(gen) && open && product === wanted) {
                  renderCosts();
                  renderMotionHint();
                }
              });
            }
          } else {
            // Same spacecraft, new caption: the night note and the sun state
            // in it are both about where you are, not about the imagery.
            if (frameEpoch != null) caption(satCaptionShort(frameEpoch), satAbout());
          }
        }
      });

      // One app-wide units choice: repaint every distance and speed this
      // module printed — site picker, site caption and a measured motion.
      WX.on('units', () => {
        if (sitePickerPool && !$('siteRow').hidden) {
          const selected = $('siteSelect').value;
          populateSitePicker(sitePickerPool, selected);
        }
        if (open && isSiteProduct() && activeSite && !siteUnconfirmed) {
          captionAbout(siteAbout(activeSite.site, siteDistanceText(activeSite), siteAboutFellBack));
        }
        if (lastMotion && $('motionOut').textContent === lastMotion.text) {
          const result = describeMotion(lastMotion.a, lastMotion.b);
          lastMotion.text = result.text;
          $('motionOut').textContent = result.text;
          paintMotion(lastMotion.a, lastMotion.b, result);
        }
      });

      // Captions and frame times are printed in the location's zone.
      WX.on('timezone', () => {
        if (!open) return;
        if (frameEpoch != null) $('histTime').textContent = WX.timeOf(frameEpoch);
        if (isFrameProduct() && frameEpoch != null) {
          const committedIndex = frames.findIndex(frame => frame.time === frameEpoch);
          if (committedIndex >= 0) exposeFrameTime(frames[committedIndex], committedIndex, false);
          captionShort(isSatProduct()
            ? satCaptionShort(frameEpoch)
            : 'composite image · ' + WX.timeOf(frameEpoch));
        } else if (isSiteProduct() && activeSite && frameEpoch != null) {
          captionShort(siteCaptionShort(activeSite.site, frameEpoch));
          if (viewingKeptScan()) paintSiteView();
          else renderSiteHistory();
        }
      });

      // A measured tile weight can move the quoted ceiling.
      WX.on('tiles:measured', renderCosts);

      window.addEventListener('resize', renderCosts);

      // Restore preferences, but never auto-open the radar or auto-start
      // polling: nothing here should spend data you didn't ask it to.
      // Every restored preference is parsed strictly. Truthiness on a stored
      // JSON value treats the string "false" as true, which is how a disabled
      // adaptive poll came back enabled and tightened the interval on its own.
      const restoredProduct = WX.store.pick('radarProduct', PRODUCT_KEYS, 'refl');
      if (WX.goes && PRODUCTS[restoredProduct].source === 'gibs') {
        // Migrate the former exclusive satellite product into the independent
        // overlay's band preference without auto-loading any paid tiles.
        WX.store.set('goesBand', restoredProduct);
        product = 'refl';
        WX.store.set('radarProduct', product);
      } else product = restoredProduct;
      // A stored satellite preference is a preference, not a location: leaving
      // it unset lets the longitude choose, which is right far more often than
      // a pick made on the other side of the country.
      goesOverride = WX.store.pick('goesSat', ['east', 'west'], null);
      renderProductSelection();
      const savedPollSeconds = pollSeconds(WX.store.get('radarPollSec', DEFAULT_RADAR_POLL_SECONDS));
      $('radarAutoInterval').value = String(savedPollSeconds);
      WX.store.set('radarPollSec', savedPollSeconds);
      $('radarAdaptToggle').checked = WX.store.bool('radarAdapt', true);
      $('opacityRange').value = String(WX.store.int('radarOpacity', 20, 100, 65));
      $('opacityValue').textContent = $('opacityRange').value + '%';
      $('legendToggle').checked = WX.store.bool('legend', true);
      // §5.7a. A saver flag read by truthiness would leave the cheap tiles
      // selected while every quote on screen described the expensive ones.
      dataSaver = WX.store.bool('radarDataSaver', false);
      $('radarSaverToggle').checked = dataSaver;
      keepSiteHistory = WX.store.bool('radarSiteHistory', false);
      $('siteHistoryToggle').checked = keepSiteHistory;
      $('loopLenSelect').value = String(loopLen);

      setChrome(false);
      // Every quote above was rendered before the stored preferences were
      // read. Price them again now that the tile size is the restored one.
      renderCosts();
    }
  };

  /* Source adapter for the independent GOES overlay. Keeping timestamp
     discovery here preserves the single HEAD-only, source-clock-verified path
     and its remembered publication lag; goes.js owns only presentation and
     Leaflet layer lifecycle. */
  WX.goesSource = {
    product(key) {
      const selected = PRODUCTS[key];
      return selected && selected.source === 'gibs' ? selected : PRODUCTS.satir;
    },
    defaultSatellite: defaultGoes,
    satelliteLabel: goesLabel,
    layerId(key, satellite) {
      const selected = this.product(key);
      return selected.layers[satellite === 'west' ? 'west' : 'east'];
    },
    latest(key, satellite, isCurrent) {
      const selected = this.product(key);
      return loadSatelliteMetadata(this.layerId(key, satellite), selected.tms, selected.nativeZoom, isCurrent);
    },
    tileUrl(key, satellite, epoch) {
      const selected = this.product(key);
      return GIBS_BASE + '/' + this.layerId(key, satellite) + '/default/' + isoOf(epoch) + '/' +
        selected.tms + '/{z}/{y}/{x}.png';
    },
    cadenceS: SAT_CADENCE_S,
    maxMetadataProbes: 1 + SAT_MAX_TIME_PROBES
  };

  WX.test = WX.test || {};
  WX.test.settleSelection = settleSelection;
  WX.test.radarDataSaver = () => dataSaver;
  WX.test.radarSiteHistory = () => ({
    count: siteHistory.length, index: siteHistIdx, epochs: siteHistory.map(e => e.epoch),
    max: SITE_HISTORY_MAX, keep: keepSiteHistory
  });
  WX.test.radarTileUrl = frameTileUrl;
  WX.test.radarProductSourceKey = productSourceKey;
  WX.test.radarProductTileBytes = productTileBytes;
  WX.test.reflSaverTileBytes = REFL_SAVER_TILE_BYTES;
  WX.test.defaultLoopLength = 4;
  WX.test.compositeData = compositeData;
  WX.test.radarPollSeconds = pollSeconds;
  WX.test.radarMetadata = radarMetadata;
  WX.test.radarFetchValidTime = fetchValidTime;
  WX.test.radarResolveSite = resolveSite;
  WX.test.radarIsFresh = function (epoch, skewMs) {
    return isFresh(epoch, skewMs === undefined ? null : skewMs);
  };
  WX.test.radarCommittedClockSkew = function () { return radarClockSkewMs; };
  WX.test.satelliteFrames = buildSatFrames;
  WX.test.satelliteTimeOf = satelliteTimeOf;
  WX.test.satelliteDefaultGoes = defaultGoes;
  WX.test.satelliteTileAt = tileAt;
  WX.test.satelliteLayerIds = function () {
    const out = {};
    PRODUCT_KEYS.filter(k => PRODUCTS[k].layers).forEach(k => {
      out[k] = { east: PRODUCTS[k].layers.east, west: PRODUCTS[k].layers.west };
    });
    return out;
  };
  WX.test.satelliteMaxTimeProbes = SAT_MAX_TIME_PROBES;
  WX.test.satelliteLoadMetadata = loadSatelliteMetadata;
  WX.test.satelliteLagHint = function (layerId) { return satLagSlices[layerId]; };
  WX.test.satelliteCadenceS = SAT_CADENCE_S;
  WX.test.satelliteFrameCount = SAT_FRAME_COUNT;
  WX.test.radarProductShape = function () {
    const shape = {};
    PRODUCT_KEYS.forEach(key => {
      const spec = PRODUCTS[key];
      shape[key] = {
        kind: spec.kind, source: spec.source, family: spec.family,
        nativeZoom: spec.nativeZoom, readout: spec.readout,
        staleWarnS: spec.staleWarnS || STALE_WARN_S,
        staleBadS: spec.staleBadS || STALE_BAD_S
      };
    });
    return shape;
  };

})(window.WX);
