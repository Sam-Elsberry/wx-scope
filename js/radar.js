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
  // Raised from 90 KB on 2026-09-23 (#20): a 512px tile over active weather
  // measured 93,568 bytes, above the old ceiling, which §5.7 calls a lie.
  const REFL_TILE_BYTES = 96 * 1024;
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

  /* ---------- regional composite sources (#20) ----------
     The composite is RainViewer everywhere, except where a regional source
     listed here covers the tile: there that source is drawn instead. The
     list is the extension point for another region (Canada, Europe): give it
     coverage boxes, a scan listing with a readable clock, and a tile URL, and
     radar.js composes it with no other change. Today the list holds one
     source, IEM's NWS NEXRAD mosaic for the contiguous US.

     Four facts about IEM's composite decide how it is used, all verified
     against the live service on 2026-09-23 (docs/handoff/06):

     1. Only the timestamped tile layer is trustworthy. The time-offset layers
        (`nexrad-n0q-900913-m05m` ...) lag and repeat: `-m20m` and `-m25m`
        came back byte-identical over active weather, the same trap as the
        single-site `_1` "archive". `ridge::USCOMP-N0Q-YYYYMMDDHHMI` is bound
        to its time instead: every time is distinct imagery, 15:43 resolves to
        the 15:40 frame, and a time not yet produced answers 503.
     2. The listing, `json/radar.py?operation=list`, names every five-minute
        scan and carries `generated_at`, IEM's own clock, in the body. Browser
        JavaScript can read a body, so this is the response-owned clock that
        `Date` never was (§5.2a). The server memoizes the listing for about a
        minute, so ages read up to a minute young; see the note in 06.
     3. IEM names a composite about a minute before its nominal valid time,
        and both the listing and `n0q_0.json` announce it while its tiles still
        answer 503. A scan is therefore admitted only once IEM's own clock has
        reached its valid time, which never met a 503 in 45 polls.
     4. Coverage has to be modelled: the mosaic PNG writes 0 both for "no
        echo" and "no radar here". See IEM_COVERAGE. */
  const IEM_BASE = 'https://mesonet.agron.iastate.edu';
  const IEM_LIST_SITE = 'USCOMP';
  // Frames on this grid from a regional source may run ahead of RainViewer's
  // newest; at most this many are appended, so a RainViewer outage cannot
  // grow the timeline (or the loop's price) without bound.
  const COMPOSITE_CADENCE_S = 10 * 60;
  const REGIONAL_MAX_AHEAD_FRAMES = 2;
  const REGIONAL_MAX_SCANS = 200;
  /* IEM's coverage, as boxes [west, south, east, north]. The mosaic's own
     bounds (126W-65W, 23N-50N) are the wrong answer: inside them RainViewer
     also merges Canadian and Mexican radars, which NEXRAD cannot see, so
     drawing IEM there would blank real rain. The only places IEM can lose
     data RainViewer has are foreign land beyond NEXRAD reach, so every point
     of these boxes is either within 230 km of a contiguous-US WSR-88D in
     nexrad.js (low-level coverage) or inside the contiguous US, where
     RainViewer's data is NEXRAD too. Eight boxes cover 98.2% of the
     contiguous US; northern Maine, the Big Bend and a strip along the 49th
     parallel stay RainViewer's. Built by scripts/iem-coverage.py and
     checked point by point by tests/radar-regional.test.js. Alaska, Hawaii
     and Puerto Rico are not here: IEM's listing has no scans for their
     composites, so no past frame there has a readable valid time. */
  const IEM_COVERAGE = [
    [-118.6, 31.4, -85.5, 48.0], [-122.4, 33.8, -74.8, 43.8], [-124.2, 36.4, -94.7, 48.8],
    [-102.5, 29.0, -79.5, 33.8], [-76.0, 40.8, -68.9, 45.8], [-104.4, 29.8, -82.5, 46.2],
    [-83.2, 23.2, -80.1, 29.0], [-99.4, 25.0, -95.4, 49.0]
  ];
  // Ceiling per displayed tile, which is four IEM tiles (see `parts` below).
  // Worst measured 2026-09-23 over active weather: see docs/handoff/06.
  // 192 KB: the worst displayed tile measured was 147.3 KB, but four
  // children at the worst single request measured (46.7 KB) is 187 KB.
  const IEM_COMPOSITE_TILE_BYTES = 192 * 1024;
  const IEM_COMPOSITE_SOURCE = 'iem@comp';

  /* ---------- one colour scheme for the whole composite (#20) ----------
     IEM and RainViewer draw different ramps and neither lets you choose:
     RainViewer's free API ignores its colour parameter and IEM has one
     palette. Both are published exactly, though, and every pixel of live
     tiles matched them (2026-09-23: six IEM tiles, and four RainViewer 512px
     tiles smoothed and unsmoothed, ~214,000 pixels, no misses). So each
     composite tile is repainted as it arrives: a RainViewer pixel is decoded
     to dBZ through RainViewer's table and drawn in IEM's ramp, the NWS-style
     green-yellow-red one most radar apps use; an IEM pixel keeps its colour.
     Below COMPOSITE_MIN_DBZ both are cleared, because the two sources draw
     different amounts of drizzle and clutter (RainViewer from -10 dBZ in a
     tan wash, IEM from about -20 in grey-blue) and the seam would show it.
     No bytes change; the key is one ramp. Tables built by
     scripts/radar-palettes.py from RainViewer's colour table ("Universal
     Blue", rain and snow) and the palette embedded in IEM's USCOMP n0q PNG. */
  const COMPOSITE_MIN_DBZ = 10;
  // "rrggbbaa:dBZ", rain then snow. A colour repeated over a run (white from
  // 65, one colour from 75) reads as the lowest dBZ of its run.
  const RV_COLORS = (
    '63615914:-10,66635a19:-9,69665c1e:-8,6c685d24:-7,6f6b5f29:-6,726e612e:-5,75706234:-4,78736439:-3' +
    ',7c75653e:-2,7f786744:-1,827b6949:0,857d6a4e:1,88806c54:2,8b826d59:3,8e856f5e:4,92887164:5,9e937' +
    '56e:6,aa9e7978:7,b6a97e82:8,c2b4828c:9,cec08796:10,d2c48ba0:11,d6c88faa:12,dacc93b4:13,ded097be:' +
    '14,88ddeeff:15,6cd1ebff:16,51c5e8ff:17,36bae5ff:18,1baee2ff:19,00a3e0ff:20,009ad5ff:21,0091caff:' +
    '22,0088bfff:23,007fb4ff:24,0077aaff:25,0070a3ff:26,00699cff:27,006295ff:28,005b8eff:29,005588ff:' +
    '30,005180ff:31,004e78ff:32,004a70ff:33,004768ff:34,ffee00ff:35,ffe000ff:36,ffd200ff:37,ffc500ff:' +
    '38,ffb700ff:39,ffaa00ff:40,ff9f00ff:41,ff9500ff:42,ff8b00ff:43,ff8100ff:44,ff4400ff:45,f23600ff:' +
    '46,e62800ff:47,d91b00ff:48,cd0d00ff:49,c10000ff:50,a80000ff:51,8f0000ff:52,760000ff:53,5d0000ff:' +
    '54,ffaaffff:55,ff9fffff:56,ff95ffff:57,ff8bffff:58,ff81ffff:59,ff77ffff:60,ff6cffff:61,ff62ffff:' +
    '62,ff58ffff:63,ff4effff:64,ffffffff:65,00ff00ff:75,ceffff0c:-9,cdffff19:-8,ccffff26:-7,cbffff33:' +
    '-6,cbffff3f:-5,caffff4c:-4,c9ffff59:-3,c8ffff66:-2,c7ffff72:-1,c7ffff7f:0,c6ffff8c:1,c5ffff99:2,' +
    'c4ffffa5:3,c3ffffb2:4,c3ffffbf:5,c2ffffcc:6,c1ffffd8:7,c0ffffe5:8,bffffff2:9,bfffffff:10,b8f8fff' +
    'f:11,b2f2ffff:12,abebffff:13,a5e5ffff:14,9fdfffff:15,98d8ffff:16,92d2ffff:17,8bcbffff:18,85c5fff' +
    'f:19,7fbfffff:20,78b8ffff:21,72b2ffff:22,6babffff:23,65a5ffff:24,5f9fffff:25,5b9bffff:26,5898fff' +
    'f:27,5595ffff:28,5292ffff:29,4f8fffff:30,4b8bffff:31,4888ffff:32,4585ffff:33,4282ffff:34,3f7ffff' +
    'f:35,3b7bffff:36,3878ffff:37,3575ffff:38,3272ffff:39,2f6fffff:40,2b6bffff:41,2868ffff:42,2565fff' +
    'f:43,2262ffff:44,1f5fffff:45,1b5bffff:46,1858ffff:47,1555ffff:48,1252ffff:49,0f4fffff:50,0c4bfff' +
    'f:51,0948ffff:52,0645ffff:53,0242ffff:54,003fffff:55,003bffff:56,0038ffff:57,0035ffff:58,0032fff' +
    'f:59,002fffff:60,002bffff:61,0028ffff:62,0025ffff:63,0022ffff:64,001fffff:65,001bffff:66,0018fff' +
    'f:67,0015ffff:68,0012ffff:69,000fffff:70,000cffff:71,0009ffff:72,0006ffff:73,0002ffff:74,0000fff' +
    'f:75'
  );
  // IEM N0Q palette, 256 x rrggbb; index i is i / 2 - 32 dBZ, 0 is no data.
  const IEM_N0Q_PALETTE = (
    '00000085718f85728f86738d87758b87768b887789897987897a878a7b858b7d848b7e848c7f828d81808d82808e837e' +
    '8f847c8f857c90877b918879918979928b77938d759691539894579b975b9d9a60a09d64a3a068a5a36da8a671aaa976' +
    'adac7ab0af7eb2b283b7b88cbabb90bdbe94bfc199c2c49dc4c7a2c7caa6cacdaaccd0afd2d4b4cfd2b4c9ccb4c6c9b4' +
    'c3c7b4c0c4b4bdc1b4b9beb4b6bbb4b3b9b4b0b6b4adb3b4aab0b4a4abb4a0a8b49da5b49aa2b497a0b4949db4919ab4' +
    '949bb59098b48c95b38892b2808cb07c89af7886ae7483ac7080ab6c7daa6779a96376a85f73a75b70a6576da44f67a2' +
    '4b64a14761a0435e9f415b9e4361a24568a6486faa4a76ae4d7db24f84b6518bbb5699c3599fc75ba6cb5eadcf60b4d4' +
    '62bbd865c2dc67c9e06ad0e46fd6e868d6d759d6b352d6a24bd69043d67e3cd66d35d65b11d51811d11710cd1710c816' +
    '10c4160fbc150fb7140eb3140eaf130eab130da6120da2120d9e110c99110c95100c91100b880f0b840e0a800e0a7c0d' +
    '0a770d09730c096f0c096b0b08660b08620a095e09327308467d085b88076f9207849d0698a806adb205c1bd05d6c704' +
    'ead204ffe200ffd800ffd300ffce00ffc900ffc400ffc000ffbb00ffb600ffb100ffac00ffa700ffa200ff9900ff9400' +
    'ff8f00ff8a00ff8500ff8000ff0000f80000f10000ea0000e30000d50000cd0000c60000bf0000b80000b10000aa0000' +
    'a300009b00009400008d00007f0000780000710000fffffffff5ffffeaffffdfffffd4ffffc9ffffbeffffb3ffff9dff' +
    'ff92ffff75fffc6bfdf960faf656f7f34bf4f040f1ed36efea2bece720e9e10be3b200ffac00fca400f79b00f49300ef' +
    '8800ea8300e87900e27200dd6900db05ecf005ebf005eaf005dde005dce005dbe005cdd005ccd004bdc004bcc004bbc0' +
    '04aeb004adb0049ea0049da0049ca0038e90038d90038c90037e80037d80036f70036e70036d70025f60025e60024f50' +
    '024e50024d50023f40023e40023d40013030012f30012020011f20011e203a67b53a66b53a65b53a64b53a63b53a62b5'
  );
  const REGIONAL_SOURCES = [{
    id: 'iem',
    label: 'IEM',
    title: 'IEM NWS NEXRAD composite (US)',
    region: 'US',
    readout: 'valid',
    boxes: IEM_COVERAGE,
    sourceKey: IEM_COMPOSITE_SOURCE,
    tileBytes: IEM_COMPOSITE_TILE_BYTES,
    listUrl(startS, endS) {
      return IEM_BASE + '/json/radar.py?operation=list&radar=' + IEM_LIST_SITE +
        '&product=N0Q&start=' + isoMinute(startS) + '&end=' + isoMinute(endS);
    },
    parse: iemListing,
    // Its own palette is the composite's scheme; only the cutoff applies.
    repaint: data => repaintIem(data),
    // IEM tiles are 256px. RainViewer's are requested at 512px for sharpness,
    // so one displayed IEM tile is its four children one zoom deeper, drawn
    // into a 512px canvas: the same detail at the same size. IEM's grid is
    // 0.005 degrees, about zoom 8, so the children are native resolution.
    parts(epoch, z, x, y) {
      const stamp = isoOf(epoch).replace(/[-:TZ]/g, '').slice(0, 12);
      const out = [];
      for (const dy of [0, 1]) {
        for (const dx of [0, 1]) {
          out.push({
            url: IEM_BASE + '/cache/tile.py/1.0.0/ridge::' + IEM_LIST_SITE + '-N0Q-' + stamp +
              '/' + (z + 1) + '/' + (2 * x + dx) + '/' + (2 * y + dy) + '.png',
            x: 256 * dx, y: 256 * dy, w: 256, h: 256
          });
        }
      }
      return out;
    },
    partsPerTile: 4
  }];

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
      name: 'composite reflectivity', readout: 'generation'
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
      name: 'GOES red visible', readout: 'observed',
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
      name: 'GOES clean infrared', readout: 'observed',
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
  // The committed frame's content identity (frameKey): what frameLayers is
  // keyed by. Equal to frameEpoch except for composite frames (#20).
  let shownKey = null;
  let shownFrame = null;                // the committed frame object itself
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
    return Number.isFinite(lon) && lon < GOES_WEST_LON ? 'west' : 'east';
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

  /* RainViewer first, because its window decides which scans to ask the
     regional sources about; then each regional source. A regional failure
     never fails the composite: those tiles simply stay RainViewer's, and the
     caption says why (`data.regional[id].error`). */
  function loadCompositeMetadata() {
    const url = 'https://api.rainviewer.com/public/weather-maps.json';
    return radarMetadata(url, async () => {
      const res = await WX.trackedFetch(url);
      const clockSkewMs = sourceClockSkew(res);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = compositeData(await res.json());
      if (!data) throw new Error('no valid frames published');
      data.clockSkewMs = clockSkewMs;
      data.regional = {};
      const past = data.radar.past;
      const startS = past[0].time;
      const endS = past[past.length - 1].time + (REGIONAL_MAX_AHEAD_FRAMES + 1) * COMPOSITE_CADENCE_S;
      for (const src of REGIONAL_SOURCES) {
        // Nothing in view is this source's: its listing would be bytes
        // spent on imagery nobody sees, on every poll. Its tiles stay
        // RainViewer's until an update made over its coverage asks.
        const fresh = regionalInView(src)
          ? await loadRegionalListing(src, startS, endS)
          : { ok: false, skipped: true, times: [], clockSkewMs: null };
        data.regional[src.id] = carryForward(src, fresh);
      }
      return data;
    });
  }

  async function loadRegionalListing(src, startS, endS) {
    try {
      const res = await WX.trackedFetch(src.listUrl(startS, endS));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const body = await res.json();
      const listing = src.parse(body, Date.now());
      if (!listing) throw new Error('no usable scan listing');
      return Object.assign({ ok: true }, listing);
    } catch (e) {
      return { ok: false, times: [], clockSkewMs: null, error: (e && e.message) || 'request failed' };
    }
  }

  /* A skipped or failed listing does not un-publish the scans an earlier one
     listed: those frames still exist and their tiles are archived. Keeping
     them keeps every frame's content key (and so its cached layer) stable;
     without this, one failed or skipped poll changed every key, jumped a
     history view to the newest frame and re-bought a cached loop. Only scans
     newer than the last good listing are missing, and those frames stay
     RainViewer's until a listing names them. The note says so. */
  function carryForward(src, fresh) {
    if (fresh.ok) return fresh;
    const prev = reflMeta && reflMeta.regional && reflMeta.regional[src.id];
    if (!prev || !prev.ok || !prev.times.length) return fresh;
    return Object.assign({}, prev, { carried: true, skipped: !!fresh.skipped, error: fresh.error || null });
  }

  function regionalInView(src) {
    return viewTiles(PRODUCTS.refl.nativeZoom).some(t => t && tileCoverage(src.boxes, t.z, t.x, t.y) !== 'out');
  }

  function isoMinute(epochS) { return isoOf(epochS).replace(/:\d\dZ$/, 'Z'); }

  /* IEM's listing: {"scans":[{"ts":"2026-09-23T14:00Z"}, ...],
     "generated_at":"2026-09-23T16:08:26Z"}. Strict about shape, because the
     times become frame identities and the clock becomes the age. A scan is
     admitted only if IEM's own clock has reached it (fact 3 above): named
     early, its tiles can still be 503s. */
  const IEM_SCAN_TS = /^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/;
  const IEM_NOW_TS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  function iemListing(value, receivedMs) {
    if (!value || typeof value !== 'object' || !Array.isArray(value.scans)) return null;
    if (value.scans.length > REGIONAL_MAX_SCANS) return null;
    const stated = typeof value.generated_at === 'string' && IEM_NOW_TS.test(value.generated_at)
      ? Date.parse(value.generated_at) : NaN;
    if (!Number.isFinite(stated)) return null;
    const serverNowS = stated / 1000;
    const times = [];
    let previous = -Infinity;
    for (const scan of value.scans) {
      const ts = scan && typeof scan.ts === 'string' && IEM_SCAN_TS.test(scan.ts) ? Date.parse(scan.ts) / 1000 : NaN;
      if (!Number.isFinite(ts) || ts < COMPOSITE_EARLIEST_EPOCH || ts % 300 !== 0 || ts <= previous) return null;
      previous = ts;
      if (ts <= serverNowS) times.push(ts);
    }
    return { times: times, serverNowS: serverNowS, clockSkewMs: receivedMs - stated };
  }

  /* The composite timeline. RainViewer's frames, plus up to
     REGIONAL_MAX_AHEAD_FRAMES newer ten-minute marks a regional source
     already has. IEM names a composite about a minute before its time and
     RainViewer publishes about half a minute after its own, so this is a
     short window, but a RainViewer delay or outage would otherwise hold the
     US picture back with it. Each frame then says, per source, what it shows:
     `rvTime`/`path` is RainViewer's newest generation at or before the frame
     time, and `regional[id]` is true when that source has a scan at exactly
     the frame time. A regional tile is drawn only then; otherwise the tile
     is RainViewer's, so a regional outage degrades to today's picture.

     `key` is the frame's content identity, and it is what frame layers are
     cached under. The time alone is not enough: the frame at 16:10 first
     shows RainViewer's 16:00 outside the US and changes content when
     RainViewer publishes 16:10. A new key makes that a new frame, which the
     rolling-window logic already handles (§5.6), instead of a cached layer
     quietly keeping the old picture under the new description. */
  function buildCompositeFrames(data) {
    const past = data.radar.past;
    const newestRv = past[past.length - 1].time;
    const regional = [];
    for (const src of REGIONAL_SOURCES) {
      const r = data.regional && data.regional[src.id];
      if (r && r.ok && src.boxes.length) regional.push({ src: src, times: new Set(r.times) });
    }
    const times = past.map(f => f.time);
    const ahead = new Set();
    for (const r of regional) {
      for (const t of r.times) {
        if (t > newestRv && t % COMPOSITE_CADENCE_S === 0 &&
            t <= newestRv + REGIONAL_MAX_AHEAD_FRAMES * COMPOSITE_CADENCE_S) ahead.add(t);
      }
    }
    times.push(...Array.from(ahead).sort((a, b) => a - b));
    let r = 0;
    return times.map(t => {
      while (r + 1 < past.length && past[r + 1].time <= t) r++;
      const rv = past[r];
      const present = {};
      const ids = [];
      for (const g of regional) {
        present[g.src.id] = g.times.has(t);
        if (present[g.src.id]) ids.push(g.src.id);
      }
      return {
        time: t, path: rv.path, rvTime: rv.time, regional: present,
        key: t + '|' + rv.time + '|' + ids.join(',')
      };
    });
  }

  function frameKey(f) { return f ? (f.key != null ? f.key : f.time) : null; }

  /* ---------- what the composite has on screen (#20) ----------
     Everything that describes the picture (caption, timeline time, age,
     clock, key, storm-motion times) reads these, and these read the same
     per-tile rule the tiles were drawn by. Two sources state two different
     things: IEM a composite's *valid* time, RainViewer its *generation* time.
     Neither is ever printed under the other's imagery. */
  function compositeOnScreen(frame) {
    const f = frame || shownFrame;
    if (!isCompositeProduct() || !f || f.rvTime == null) return null;
    const view = compositeView(f, true);
    return { frame: f, rv: view.rv > 0, regional: REGIONAL_SOURCES.filter(s => view.regional[s.id] > 0) };
  }

  // The time a frame shows in this view. A frame that runs ahead of
  // RainViewer shows RainViewer's newest outside the US; viewed wholly
  // outside, that is the only imagery on screen, so it is the time printed.
  function frameShownTime(frame) {
    const on = compositeOnScreen(frame);
    if (!on) return frame ? frame.time : null;
    return on.regional.length ? frame.time : frame.rvTime;
  }

  // The committed picture's time as printed: frameShownTime for the
  // composite, the frame time for everything else.
  function shownEpoch() {
    return shownFrame && isCompositeProduct() ? frameShownTime(shownFrame) : frameEpoch;
  }

  // The age belongs to the oldest part of the picture.
  function ageEpoch() {
    const on = compositeOnScreen();
    return on && on.rv ? Math.min(frameEpoch, on.frame.rvTime) : frameEpoch;
  }

  // IEM's clock is readable (its listing states it); RainViewer's is not. The
  // age is verified only when every part on screen has a readable clock.
  function applyCompositeClock() {
    const on = compositeOnScreen();
    if (!on || !reflMeta) return;
    if (!on.rv && on.regional.length) {
      const skews = on.regional.map(src => {
        const r = reflMeta.regional && reflMeta.regional[src.id];
        return r ? r.clockSkewMs : null;
      });
      radarClockSkewMs = skews.every(Number.isFinite) ? skews[0] : null;
    } else {
      radarClockSkewMs = Number.isFinite(reflMeta.clockSkewMs) ? reflMeta.clockSkewMs : null;
    }
  }

  function readoutWord() {
    const on = compositeOnScreen();
    if (!on) return P().readout;
    return on.rv ? 'generation' : on.regional[0].readout;
  }

  function compositeTimesText(on) {
    const parts = on.regional.map(src => src.label + ' ' + src.readout + ' ' + WX.timeOf(on.frame.time));
    if (on.rv) parts.push((on.regional.length ? 'RainViewer ' : '') + 'generation ' + WX.timeOf(on.frame.rvTime));
    return parts.join(' · ');
  }

  function compositeCaptionShort(on) {
    if (!on.regional.length) return 'composite generation · ' + WX.timeOf(on.frame.rvTime);
    if (!on.rv) return on.regional.map(s => s.region).join(' + ') + ' composite ' + on.regional[0].readout +
      ' · ' + WX.timeOf(on.frame.time) + ' · ' + on.regional.map(s => s.label).join(' + ');
    return 'composite · ' + on.regional.map(s => s.region + ' ' + s.readout + ' ' + WX.timeOf(on.frame.time) + ' (' + s.label + ')').join(' · ') +
      ' · elsewhere generation ' + WX.timeOf(on.frame.rvTime) + ' (RainViewer)';
  }

  function compositeAbout(on) {
    const rvText = 'RainViewer\'s national composite: every radar in its network merged into one picture, which ' +
      'is why it works worldwide. Its displayed time is a map-generation time; contributing radar images can ' +
      'have different, older valid times.';
    const iemText = 'Over the contiguous US the composite is IEM\'s mosaic of the NWS NEXRAD network, labelled ' +
      'with its valid time and dated by IEM\'s own clock. IEM names each five-minute composite about a minute ' +
      'before that time, so the label can run slightly ahead of the newest scan inside it.';
    const failures = REGIONAL_SOURCES.map(src => {
      const r = reflMeta && reflMeta.regional && reflMeta.regional[src.id];
      if (r && r.ok && r.carried && r.error) {
        return ' The latest ' + src.title + ' listing failed (' + r.error + '); frames it had already listed stay ' +
          src.label + '\'s, newer ones are RainViewer\'s.';
      }
      if (!r || r.ok) return '';
      if (r.skipped) {
        // Asked for only when its coverage is in view; say when it will be.
        return regionalInView(src) ? ' ' + src.title + ' loads with the next radar update; until then RainViewer is drawn there.' : '';
      }
      return ' ' + src.title + ' is unavailable (' + r.error + '), so RainViewer is drawn there instead.';
    }).join('');
    let text;
    if (on.regional.length && on.rv) {
      text = iemText + ' Outside that coverage it is ' + rvText + ' The seam is the coverage edge. Both ' +
        'sources are drawn in one colour scheme, so what still differs across it is the data, and the ' +
        'caption names each source\'s own time.';
    } else if (on.regional.length) {
      text = iemText;
    } else {
      text = rvText;
      if (on.frame.rvTime !== on.frame.time) text += ' This frame\'s newer US imagery is outside the view.';
    }
    return text + failures + ' Both sources are drawn in the same NWS-style colours from ' + COMPOSITE_MIN_DBZ +
      ' dBZ up; weaker returns (mostly drizzle, clutter and virga) are not shown.' + ' Native tiles stop at zoom 7, so tighter views are upscaled and look ' +
      'soft — the SITE product is the sharp one at close range. Frames stay loaded once you have seen them, ' +
      'so a second pass of the loop is free — but moving the map discards them, because tiles for the old ' +
      'view are no use for the new one. Source: ' +
      on.regional.map(s => s.label).concat(on.rv ? ['RainViewer'] : []).join(' and ') + '.';
  }

  // The view moved, so a straddling picture may now be one source, or the
  // other way round. Re-describe the committed frame without re-fetching.
  function renderCompositeLabels() {
    const on = compositeOnScreen();
    if (!on || !open && !activeLayer()) return;
    applyCompositeClock();
    caption(compositeCaptionShort(on), compositeAbout(on));
    restoreCommittedTimeline();
    renderLegend();
    renderAge();
  }

  /* ---------- per-tile source ----------
     Web Mercator maps a latitude/longitude box to an axis-aligned rectangle,
     so "which source draws this pixel" is exact rectangle arithmetic. A tile
     wholly inside one box is the regional source's alone. A tile that only
     touches boxes is RainViewer underneath with the regional source clipped
     to the boxes on top: the seam is exactly the box edge, whatever the zoom,
     and nothing outside a box is ever drawn from the regional source. */
  function tileBounds(z, x, y) {
    const n = Math.pow(2, z);
    const lat = v => Math.atan(Math.sinh(Math.PI * (1 - 2 * v / n))) * 180 / Math.PI;
    return { w: x / n * 360 - 180, e: (x + 1) / n * 360 - 180, n: lat(y), s: lat(y + 1) };
  }
  function mercY(lat) {
    const r = Math.max(-85.05, Math.min(85.05, lat)) * Math.PI / 180;
    return Math.log(Math.tan(Math.PI / 4 + r / 2));
  }
  // 'in' (wholly inside the union of the boxes), 'edge' (partly), or 'out'.
  // Exact: the boxes overlap, and a tile covered only by two of them together
  // is still wholly the regional source's, so no RainViewer tile is bought to
  // sit hidden underneath it. Coordinate compression over at most a few
  // boxes: every cell of the grid their edges cut the tile into must be
  // inside some box.
  function tileCoverage(boxes, z, x, y) {
    const b = tileBounds(z, x, y);
    const hit = boxes.filter(box => !(box[0] >= b.e || box[2] <= b.w || box[1] >= b.n || box[3] <= b.s));
    if (!hit.length) return 'out';
    const cut = (lo, hi, a, c) => Array.from(new Set([lo, hi].concat(
      hit.map(box => box[a]).concat(hit.map(box => box[c])).filter(v => v > lo && v < hi)))).sort((p, q) => p - q);
    const xs = cut(b.w, b.e, 0, 2), ys = cut(b.s, b.n, 1, 3);
    for (let i = 0; i + 1 < xs.length; i++) {
      for (let j = 0; j + 1 < ys.length; j++) {
        const mx = (xs[i] + xs[i + 1]) / 2, my = (ys[j] + ys[j + 1]) / 2;
        if (!hit.some(box => mx >= box[0] && mx <= box[2] && my >= box[1] && my <= box[3])) return 'edge';
      }
    }
    return 'in';
  }
  // The boxes a tile overlaps, as [x, y, w, h] pixel rectangles in `size`.
  function boxRects(boxes, z, x, y, size) {
    const b = tileBounds(z, x, y);
    const top = mercY(b.n), bottom = mercY(b.s);
    const out = [];
    for (const box of boxes) {
      const w = Math.max(box[0], b.w), e = Math.min(box[2], b.e);
      const s = Math.max(box[1], b.s), n = Math.min(box[3], b.n);
      if (w >= e || s >= n) continue;
      const px0 = (w - b.w) / (b.e - b.w) * size, px1 = (e - b.w) / (b.e - b.w) * size;
      const py0 = (top - mercY(n)) / (top - bottom) * size, py1 = (top - mercY(s)) / (top - bottom) * size;
      out.push([px0, py0, px1 - px0, py1 - py0]);
    }
    return out;
  }

  /* Which sources a frame draws on a tile. Pure, and the one place the
     per-tile rule lives: the tile plan, the price, the caption and the legend
     all read it, so they cannot disagree about what is on screen. */
  function tileSources(frame, z, x, y) {
    const regional = [];
    let rv = true;
    for (const src of REGIONAL_SOURCES) {
      if (!frame || !frame.regional || !frame.regional[src.id]) continue;
      const cover = tileCoverage(src.boxes, z, x, y);
      if (cover === 'out') continue;
      regional.push({ src: src, cover: cover });
      if (cover === 'in') { rv = false; break; }
    }
    return { rv: rv, regional: regional };
  }

  /* The repaint (see COMPOSITE_MIN_DBZ). Pixels are compared as 32-bit words
     read through the same Uint32Array view the canvas buffer is read with, so
     byte order never matters. RainViewer's 10-14 dBZ colours are
     semi-transparent, and a canvas stores colour premultiplied by alpha, so
     their RGB can come back a step or two off; alpha survives exactly and is
     distinct within each of RainViewer's two sections, so an inexact pixel is
     matched on its alpha and then the nearest colour, within the rounding
     that alpha allows. Anything still unknown is cleared, and a tile with
     more than RECOLOR_MAX_UNKNOWN of them fails as a tile: a provider that
     changed its palette must read as degraded imagery, never as a quietly
     wrong key. */
  const RECOLOR_MAX_UNKNOWN = 0.001;
  function packRGBA(r, g, b, a) { return new Uint32Array(new Uint8Array([r, g, b, a]).buffer)[0]; }
  let paint = null;
  function compositePaint() {
    if (paint) return paint;
    const hex = (h, i) => parseInt(h.substr(i, 2), 16);
    const ramp = dbz => {
      if (!(dbz >= COMPOSITE_MIN_DBZ)) return 0;
      const i = Math.max(1, Math.min(255, Math.round((dbz + 32) * 2)));
      const h = IEM_N0Q_PALETTE.substr(i * 6, 6);
      return packRGBA(hex(h, 0), hex(h, 2), hex(h, 4), 255);
    };
    const rv = new Map(), rvByAlpha = new Map();
    for (const entry of RV_COLORS.split(',')) {
      const parts = entry.split(':');
      const h = parts[0];
      const r = hex(h, 0), g = hex(h, 2), b = hex(h, 4), a = hex(h, 6);
      const out = ramp(Number(parts[1]));
      rv.set(packRGBA(r, g, b, a), out);
      if (a < 255) {
        if (!rvByAlpha.has(a)) rvByAlpha.set(a, []);
        rvByAlpha.get(a).push({ r: r, g: g, b: b, out: out });
      }
    }
    const iem = new Map();
    for (let i = 1; i < 256; i++) {
      const h = IEM_N0Q_PALETTE.substr(i * 6, 6);
      const key = packRGBA(hex(h, 0), hex(h, 2), hex(h, 4), 255);
      if (!iem.has(key)) iem.set(key, ramp(i / 2 - 32));
    }
    paint = { rv: rv, rvByAlpha: rvByAlpha, iem: iem };
    return paint;
  }

  function repaint(data, lut, byAlpha) {
    const px = new Uint32Array(data.buffer, data.byteOffset, data.length >> 2);
    let drawn = 0, unknown = 0;
    for (let i = 0; i < px.length; i++) {
      const a = data[i * 4 + 3];
      if (a === 0) continue;
      drawn++;
      let out = lut.get(px[i]);
      if (out === undefined && byAlpha && a < 255) {
        const list = byAlpha.get(a);
        const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2];
        let best = null, bestD = Infinity;
        for (const e of list || []) {
          const d = Math.max(Math.abs(r - e.r), Math.abs(g - e.g), Math.abs(b - e.b));
          if (d < bestD) { bestD = d; best = e; }
        }
        if (best && bestD <= Math.ceil(255 / a) + 1) {
          out = best.out;
          lut.set(px[i], out);
        }
      }
      if (out === undefined) { unknown++; out = 0; }
      px[i] = out;
    }
    if (drawn && unknown / drawn > RECOLOR_MAX_UNKNOWN) {
      throw new Error('composite tile in an unrecognised colour scheme (' + unknown + ' of ' + drawn + ' pixels)');
    }
  }
  function repaintRainViewer(data) { const p = compositePaint(); repaint(data, p.rv, p.rvByAlpha); }
  function repaintIem(data) { repaint(data, compositePaint().iem, null); }

  // `host` and `px` are bound when the frame's layer is built, like the
  // template string they replace: a layer never changes what it asks for.
  function rvTileUrl(host, px, frame, z, x, y) {
    return host + frame.path + '/' + px + '/' + z + '/' + x + '/' + y + '/2/1_1.png';
  }

  // Every composite tile is a plan, even a plain RainViewer one, because
  // every pixel is repainted into the one colour scheme.
  function compositeTilePlan(host, px, frame, z, x, y) {
    const use = tileSources(frame, z, x, y);
    if (!use.regional.length) {
      return { size: px, parts: [{ url: rvTileUrl(host, px, frame, z, x, y), x: 0, y: 0, w: px, h: px,
        transform: repaintRainViewer }] };
    }
    const parts = [];
    if (use.rv) {
      parts.push({ url: rvTileUrl(host, px, frame, z, x, y), x: 0, y: 0, w: 512, h: 512,
        transform: repaintRainViewer });
    }
    for (const r of use.regional) {
      const clip = r.cover === 'in' ? null : boxRects(r.src.boxes, z, x, y, 512);
      for (const p of r.src.parts(frame.time, z, x, y)) {
        parts.push(Object.assign(p, { transform: r.src.repaint }, clip ? { clip: clip } : {}));
      }
    }
    return { size: 512, parts: parts };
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
    if (frameEpoch == null) return { text: 'age unknown', sev: 'warn', normal: false };
    const age = radarNowS() - ageEpoch();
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
    const shown = open && activeLayer() && frameEpoch != null;
    let text = 'Radar · ' + (spendHeld() ? 'paused for this view' : radarWaiting ? 'still waiting…' : radarBusy() ? 'loading ' + P().tag + '…' : radarFailure ? 'update failed' : shown ? P().tag : open ? 'no image' : 'off');
    if (pendingIdx != null && frames[pendingIdx]) text += ' · loading frame ' + WX.timeOf(frameShownTime(frames[pendingIdx]));
    let sev = radarFailure ? 'bad' : '';
    if (shown) {
      const st = ageState();
      const on = compositeOnScreen();
      text += ' · ' + (viewingHistory() ? 'History · ' : '') +
        (on ? compositeTimesText(on) : P().readout + ' ' + WX.timeOf(frameEpoch)) + ' · ' + st.text;
      sev = worseSev(sev, st.sev);
      if (st.normal && !clockVerified()) { text += ' · unverified'; sev = worseSev(sev, 'warn'); }
      if (tileHealth) text += tileHealth.state === 'partial' ? ' · gaps unknown' : ' · imagery unavailable here';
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

  function tilesForLayer(maxNativeZoom, padding) {
    const map = WX.mapview.map;
    const zoom = map ? map.getZoom() : DEFAULT_ZOOM;
    const px = 256 * Math.pow(2, Math.max(0, zoom - maxNativeZoom));
    const el = $('map');
    const scale = 1 + 2 * (padding || 0);
    const w = (el.clientWidth || 1200) * scale, h = (el.clientHeight || 700) * scale;
    // +1 on each axis: the window rarely lines up with tile boundaries.
    return (Math.ceil(w / px) + 1) * (Math.ceil(h / px) + 1);
  }

  /* The same tiles tilesForLayer counts, as coordinates laid out around the
     map centre (the saved location before a map exists). The composite needs
     to know *which* tiles, because each one's source decides its price and
     what the caption, the age and the key describe (#20). Rows past the
     poles are kept as `null` so the count still matches tilesForLayer. */
  function viewTiles(maxNativeZoom) {
    const map = WX.mapview.map;
    const zoom = map ? map.getZoom() : DEFAULT_ZOOM;
    const z = Math.max(0, Math.min(Math.round(zoom), maxNativeZoom));
    let c = null;
    try { c = map && typeof map.getCenter === 'function' ? map.getCenter() : null; } catch (e) { c = null; }
    const lat = c && Number.isFinite(c.lat) ? c.lat : Number(WX.state.lat) || 0;
    const lon = c && Number.isFinite(c.lng) ? c.lng : Number(WX.state.lon) || 0;
    const px = 256 * Math.pow(2, Math.max(0, zoom - maxNativeZoom));
    const el = $('map');
    const w = el.clientWidth || 1200, h = el.clientHeight || 700;
    // The window spans W x H source tiles around the centre; the +1 in the
    // count is margin for misalignment, so the grid is anchored on the span
    // (cx - W/2), not on the count, or it slides a column off screen.
    const W = w / px, H = h / px;
    const cols = Math.ceil(W) + 1, rows = Math.ceil(H) + 1;
    const n = Math.pow(2, z);
    const cx = (lon + 180) / 360 * n;
    const cy = (1 - mercY(lat) / Math.PI) / 2 * n;
    const x0 = Math.floor(cx - W / 2), y0 = Math.floor(cy - H / 2);
    // The extra column/row is priced (a sliver may be requested) but can lie
    // wholly off screen, so labels read `visible` and prices read every tile.
    const xLast = Math.floor(cx + W / 2 - 1e-9), yLast = Math.floor(cy + H / 2 - 1e-9);
    const out = [];
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const y = y0 + j;
        out.push(y < 0 || y >= n ? null : {
          z: z, x: ((x0 + i) % n + n) % n, y: y, visible: x0 + i <= xLast && y <= yLast
        });
      }
    }
    return out;
  }

  // Which sources a composite frame draws in the current view, and how many
  // tiles each. `frame` null means "every regional source present", which is
  // the ceiling case: in every tile class a regional source costs at least
  // as much as RainViewer alone.
  const ALL_REGIONAL = { regional: REGIONAL_SOURCES.reduce((o, s) => { o[s.id] = true; return o; }, {}) };
  function compositeView(frame, visibleOnly) {
    const f = frame || ALL_REGIONAL;
    const view = { tiles: 0, rv: 0, regional: {} };
    for (const t of viewTiles(PRODUCTS.refl.nativeZoom)) {
      if (visibleOnly && t && !t.visible) continue;
      view.tiles++;
      const use = t ? tileSources(f, t.z, t.x, t.y) : { rv: true, regional: [] };
      if (use.rv) view.rv++;
      for (const r of use.regional) view.regional[r.src.id] = (view.regional[r.src.id] || 0) + 1;
    }
    return view;
  }

  // A measurement is per request, and a regional tile is several requests.
  function regionalCeiling(src) {
    const measured = WX.measuredTileBytes(src.sourceKey);
    return measured ? Math.max(src.tileBytes, measured * src.partsPerTile) : src.tileBytes;
  }
  function regionalMean(src) {
    const per = typeof WX.tileMeanBytes === 'function' ? WX.tileMeanBytes(src.sourceKey) : src.tileBytes / src.partsPerTile;
    return per * src.partsPerTile;
  }

  /* One frame's price in the current view: {ceiling, mean}. For the
     composite it is summed per source, because an IEM tile (four requests)
     and a RainViewer tile weigh differently and the data saver changes only
     RainViewer's. `saver` prices the other RainViewer size, for the saver's
     own quote. */
  function framePrice(frame, saver) {
    if (!isCompositeProduct()) {
      const tiles = tilesForLayer(productNativeZoom());
      return { ceiling: tiles * productTileBytes(), mean: tiles * productMeanBytes() };
    }
    const useSaver = saver === undefined ? dataSaver : saver;
    const rvKey = useSaver ? REFL_SAVER_SOURCE : PRODUCTS.refl.source;
    const rvCeiling = useSaver ? ceilingFor(REFL_SAVER_SOURCE, REFL_SAVER_TILE_BYTES) : ceilingFor(rvKey, REFL_TILE_BYTES);
    const rvMean = typeof WX.tileMeanBytes === 'function' ? WX.tileMeanBytes(rvKey) : rvCeiling;
    const view = compositeView(frame);
    let ceiling = view.rv * rvCeiling, mean = view.rv * rvMean;
    for (const src of REGIONAL_SOURCES) {
      const n = view.regional[src.id] || 0;
      ceiling += n * regionalCeiling(src);
      mean += n * regionalMean(src);
    }
    return { ceiling: ceiling, mean: mean };
  }

  // The frame a quote describes: the one on screen, else the newest listed,
  // else (nothing loaded yet) the every-source ceiling case.
  function pricingFrame() {
    if (!isCompositeProduct()) return null;
    if (shownFrame) return shownFrame;
    return frames.length ? frames[frames.length - 1] : null;
  }

  function pendingLoopPrice() {
    if (!isFrameProduct() || !frames.length) return 0;
    return loopWindow().filter(f => !frameLayers.has(frameKey(f)))
      .reduce((sum, f) => sum + framePrice(isCompositeProduct() ? f : null).ceiling, 0);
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
    return loopWindow().filter(f => !frameLayers.has(frameKey(f))).length;
  }

  function renderCosts() {
    const baseQuote = basemapQuote();
    const baseTiles = baseQuote.tiles;
    const radarTiles = tilesForLayer(productNativeZoom());
    const base = baseQuote.ceiling;
    const frame = framePrice(pricingFrame()).ceiling;
    const overhead = isSiteProduct() ? 'up to ' + SITE_MAX_PROBES + ' small site metadata requests' :
      isSatProduct() ? '2–' + (1 + SAT_MAX_TIME_PROBES) + ' small header probes' :
      'up to ' + (1 + REGIONAL_SOURCES.length) + ' small metadata requests';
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
    const pendingBytes = pendingLoopPrice();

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
      set('costLoopRow', 'costLoop', isFrameProduct() ? '—' : 'single scan only', true);
    } else {
      set('costLoopRow', 'costLoop',
        pending ? '~' + WX.fmtBytes(pendingBytes) + ' · ' + pending + ' left' : 'already loaded',
        !pending);
    }

    // And a nudge right next to the transport controls.
    const tl = $('loopCost');
    if (!open || !isFrameProduct() || !frames.length) { tl.hidden = true; }
    else {
      tl.hidden = false;
      tl.className = 'tl-cost' + (pending ? '' : ' cached');
      tl.textContent = pending ? 'loop ~' + WX.fmtBytes(pendingBytes) : 'loop cached';
    }

    const loadWord = 'Show ' + (isSatProduct() ? 'satellite' : 'radar');
    $('loadRadarBtn').textContent = !WX.hasLocation()
      ? 'Enter coordinates'
      : (opening ? 'Loading radar…' : loadWord + ' · ' + actionQuote);
    const range = $('loopRange');
    if (range) range.textContent = open && isFrameProduct() && frames.length ?
      'Loop ' + WX.timeOf(frameShownTime(frames[loopStart()])) + '–' + WX.timeOf(frameShownTime(frames[frames.length - 1])) : '';
    const cacheHelp = $('frameCacheHelp');
    if (cacheHelp) cacheHelp.textContent = 'Filled marks: cached, free. Hollow marks: download one frame (~' + WX.fmtBytes(frame) + '). Preview is free.';
    renderSaverNote();
    renderFrameTicks();
    renderRefreshState();
  }

  /* The data-saver control is a visible trigger like every other one here, so
     it quotes before it is touched: what the two sizes weigh, and — while the
     radar is open on the composite — what flipping it costs right now, because
     every cached frame is discarded and the visible one is bought again. */
  function renderSaverNote() {
    const note = $('radarSaverNote');
    if (!note) return;
    if (!isCompositeProduct()) {
      note.textContent = 'RainViewer composite tiles only. Single-site and velocity tiles come from IEM at one size.';
      return;
    }
    const size = dataSaver
      ? 'RainViewer tiles at 256px now: roughly a third of their bytes, and softer past zoom 7.'
      : 'RainViewer tiles at 512px now: the sharp default. 256px is roughly a third of their bytes.';
    // The saver is a property of RainViewer's tile API (#17). IEM's US tiles
    // come at one size, so over the US it changes nothing, and it says so.
    const scope = ' IEM\'s US composite tiles have one size and are not affected.';
    const swap = open && frames.length
      ? ' Switching discards every cached frame and reloads this one (~' +
        WX.fmtBytes(framePrice(pricingFrame(), !dataSaver).ceiling) + ').'
      : '';
    note.textContent = size + scope + swap;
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
      const cached = frameLayers.has(frameKey(f));
      const cls = 'tl-tick' + (cached ? ' held' : '') + (i < start ? ' outside' : '') +
        (frameKey(f) === shownKey ? ' now' : '');
      return '<i class="' + cls + '"></i>';
    });
    el.innerHTML = marks.join('');
  }

  /* ================= layer plumbing ================= */

  const TILE_OPTS = { maxZoom: 17, minZoom: 4, tileSize: 256, updateWhenIdle: true, updateWhenZooming: false };

  function activeLayer() {
    if (isSiteProduct()) return siteLayer;
    if (shownKey != null && frameLayers.has(shownKey)) return frameLayers.get(shownKey);
    return frames.length ? frameLayers.get(frameKey(frames[frameIdx])) : null;
  }

  function clearSiteMarker() {
    const map = WX.mapview.map;
    if (siteMarker && map) map.removeLayer(siteMarker);
    siteMarker = null;
  }

  function dropFrameLayers(keepKey) {
    const map = WX.mapview.map;
    for (const [key, lyr] of frameLayers) {
      if (key === keepKey) continue;
      if (map) map.removeLayer(lyr);
      frameLayers.delete(key);
    }
  }

  /* ================= opacity ================= */
  // One number, applied to whichever layer is currently the visible one.
  function radarOpacity() { return parseInt($('opacityRange').value, 10) / 100; }

  function applyOpacity() {
    const o = radarOpacity();
    $('opacityValue').textContent = Math.round(o * 100) + '%';
    WX.store.set('radarOpacity', parseInt($('opacityRange').value, 10));
    if (isSiteProduct()) { if (siteLayer) siteLayer.setOpacity(o); return; }
    // During a rolling-window replacement, frameIdx may already point into the
    // new metadata while shownKey still owns the verified visible layer.
    const active = shownKey;
    for (const [key, lyr] of frameLayers) lyr.setOpacity(key === active ? o : 0);
  }

  /* ================= colour key =================
     The composite has one key (#20): both of its sources are repainted into
     IEM's N0Q ramp, the NWS-style green-yellow-red one, from
     COMPOSITE_MIN_DBZ up (see the repaint above). The stops sit exactly where
     that palette jumps, so the ticks carry real dBZ. RainViewer states 65-74
     dBZ as one white and 75+ as one colour, so its pixels there are drawn at
     65 and 75. The single-site keys are IEM's own ramps, read row by row off
     the legends IEM publishes (GIS/legends/N0B.gif, N0S.gif) and checked
     against the pixels of live tiles: IEM does not use the NWS standard ramp,
     and a key that assumed it showed cyan where the map shows grey-blue. N0B
     is positioned linearly over 0-80 dBZ, so its stops sit at real thresholds
     and the ticks can carry numbers. */
  const LEGENDS = {
    // 10-80 dBZ: blues to 18, greens 22-35, yellow at 40, orange to 49.5, red
    // 50-59, white to magenta 59.5-69, purple, cyan from 74.5.
    refl: {
      title: 'composite reflectivity \u00b7 dBZ',
      stops: ['#4361a2 0%', '#6fd6e8 11.43%', '#35d65b 16.43%', '#11d518 17.14%', '#08620a 35%',
        '#095e09 35.71%', '#ead204 42.86%', '#ffe200 43.57%', '#ff8000 56.43%', '#ff0000 57.14%',
        '#710000 70%', '#ffffff 70.71%', '#e10be3 84.29%', '#b200ff 85%', '#6900db 91.43%',
        '#05ecf0 92.14%', '#04aeb0 100%'],
      ticks: ['10', '20', '30', '40', '50', '60', '70', '80']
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
  function viewingHistory() {
    return isFrameProduct() && frames.length > 0 && frameIdx < frames.length - 1;
  }

  function renderAge() {
    const el = $('frameAge');
    renderMapStatus();
    const history = $('historyState');
    if (history) history.textContent = open && frameEpoch != null ?
      (viewingHistory() ? 'History · ' : 'Latest available · ') +
      WX.timeOf(shownEpoch()) : '';
    const latest = $('latestFrameBtn');
    if (latest) latest.disabled = !open || !isFrameProduct() || !frames.length || (!viewingHistory() && pendingIdx == null);
    if (!open || !activeLayer()) { $('frameReadout').hidden = true; return; }
    $('frameReadout').hidden = false;
    $('frameReadoutKey').textContent = readoutWord();
    const st = ageState();
    let text = st.text, sev = st.sev;
    if (st.normal) {
      // Say so rather than presenting a device-clock figure as established.
      if (!clockVerified()) { text += ' · unverified'; sev = worseSev(sev, 'warn'); }
      if (siteUnconfirmed) { text += ' · unconfirmed'; sev = worseSev(sev, 'warn'); }
    }
    if (tileHealth) {
      text += tileHealth.state === 'partial' ? ' · TILE GAPS' : ' · TILES FAILED';
      sev = tileHealth.state === 'partial' ? worseSev(sev, 'warn') : 'bad';
    }
    el.textContent = text;
    el.className = sev ? 'age ' + sev : 'age';
  }

  function startAgeTicker() {
    clearInterval(ageTimer);
    renderAge();
    ageTimer = setInterval(renderAge, 15000);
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
      ', ' + WX.timeOf(frameShownTime(frame)) + (i < frames.length - 1 ? ', History' : ', Latest available') +
      (frameLayers.has(frameKey(frame)) ? ', cached, free' : ', download ~' + WX.fmtBytes(framePrice(isCompositeProduct() ? frame : null).ceiling));
  }

  function exposeFrameTime(frame, i, announce) {
    const text = frameValueText(frame, i, false);
    $('histSlider').setAttribute('aria-valuetext', text);
    if (announce) $('radarFrameAnnounce').textContent = text;
  }

  function restoreCommittedTimeline() {
    if (!isFrameProduct() || frameEpoch == null) return;
    $('histTime').textContent = WX.timeOf(shownEpoch());
    const committedIndex = frames.findIndex(frame => frameKey(frame) === shownKey);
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
    // A function, not a template: each tile picks its own source (#20).
    const host = reflMeta.host, px = compositeTilePx();
    const plan = (z, x, y) => compositeTilePlan(host, px, frame, z, x, y);
    // What a {z}/{x}/{y} template would have said for a RainViewer tile, for
    // diagnostics and tests that read a layer's source.
    plan.rainviewerTemplate = host + frame.path + '/' + px + '/{z}/{x}/{y}/2/1_1.png';
    return plan;
  }

  function frameLayerFor(frame) {
    const map = WX.mapview.map;
    if (!map || !frameMeta()) return null;
    let lyr = frameLayers.get(frameKey(frame));
    if (lyr) return lyr;
    lyr = trackedTileLayer(frameTileUrl(frame),
      Object.assign({}, TILE_OPTS, {
        opacity: 0, maxNativeZoom: P().nativeZoom, className: 'wx-frame'
      }));
    lyr.addTo(map);
    frameLayers.set(frameKey(frame), lyr);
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
      const done = timedOut => {
        clearTimeout(timer);
        lyr.off('load', loaded);
        setPaused(false);
        resolve(tileOutcome(lyr, timedOut));
      };
      const loaded = () => done(false);
      const wait = () => {
        if (lyr.held && onMap()) {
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
    const frame = frames[i];
    const alreadyRequested = frameLayers.has(frameKey(frame));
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
    if (product !== forProduct || !frames.includes(frame) || !WX.mapview.map) {
      clearPending();
      return null;
    }
    // A view change deliberately drops pending layers before their old-view
    // tiles can spend more data. Do not recreate the target and immediately
    // reveal it: that replacement has not passed readiness for the new view.
    // Cancelling this swap leaves the already-verified current frame visible.
    if (frameLayers.get(frameKey(frame)) !== lyr) {
      restoreCommittedTimeline();
      clearPending();
      return null;
    }
    if (!outcome.ok) {
      if (lyr !== previousLayer) {
        WX.mapview.map.removeLayer(lyr);
        if (frameLayers.get(frameKey(frame)) === lyr) frameLayers.delete(frameKey(frame));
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
    shownKey = frameKey(frame);
    shownFrame = frame;
    lyr._wxAcceptedCycle = lyr._wxTileStats.cycle;
    const meta = frameMeta();
    radarClockSkewMs = meta && Number.isFinite(meta.clockSkewMs) ? meta.clockSkewMs : null;
    applyCompositeClock();
    tileHealth = outcome.partial
      ? { state: 'partial', failures: outcome.failures, successes: outcome.successes,
          timedOut: false, retained: false }
      : null;
    for (const [key, other] of frameLayers) other.setOpacity(key === shownKey ? radarOpacity() : 0);
    clearSiteMarker();
    renderLegend();

    $('histSlider').value = i;
    $('histTime').textContent = WX.timeOf(frameShownTime(frame));
    exposeFrameTime(frame, i, !!(opts && opts.announce));
    if (isSatProduct()) caption(satCaptionShort(frame.time), satAbout());
    else {
      const on = compositeOnScreen();
      caption(compositeCaptionShort(on), compositeAbout(on));
    }
    renderAge();
    renderCosts();
    renderMotionHint();
    return true;
  }

  function pruneStaleFrames(keepKey) {
    const live = new Set(frames.map(frameKey));
    if (keepKey != null) live.add(keepKey);
    const map = WX.mapview.map;
    for (const [key, lyr] of frameLayers) {
      if (live.has(key)) continue;
      if (map) map.removeLayer(lyr);
      frameLayers.delete(key);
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

    $('siteRow').hidden = true;
    if (siteLayer && WX.mapview.map) { WX.mapview.map.removeLayer(siteLayer); siteLayer = null; }
    activeSite = null;
    clearSiteMarker();

    satMeta = null;
    if (!WX.goes) $('goesRow').hidden = true;
    reflMeta = data;
    frames = buildCompositeFrames(data);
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

    if (previousLayer && previousLayer !== nextLayer) map.removeLayer(previousLayer);
    siteLayer = nextLayer;
    siteLayer.setOpacity(radarOpacity());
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
    shownKey = null;
    shownFrame = null;
    siteUnconfirmed = false;
    $('histTime').textContent = WX.timeOf(validEpoch);
    captionShort(siteCaptionShort(site.site, validEpoch));
    renderAge();
    renderLegend();
    renderCosts();
    renderMotionHint();
    return { ok: true, partial: outcome.partial };
  }

  // Shared exit for "we are not going to draw a layer". Always tears the old
  // layer down first: leaving the previous site's tiles up while the caption
  // says something else is how you misread a storm.
  function showNoSiteData(message) {
    const map = WX.mapview.map;
    if (!map) return;
    if (siteLayer) { map.removeLayer(siteLayer); siteLayer = null; }
    clearSiteMarker();
    frameEpoch = null;
    shownKey = null;
    shownFrame = null;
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
     and let the existing display policy retire it: the moment it crosses
     SITE_MAX_SOURCE_AGE_S it comes off the map like any other stale scan. */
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

  function populateSitePicker(candidates, selected) {
    const sel = $('siteSelect');
    sel.innerHTML = candidates.map(c =>
      '<option value="' + c.site + '">' + c.site + ' · ' + Math.round(c.distKm) + ' km</option>').join('');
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
      ? ' (' + Math.round(site.distKm) + ' km away — outside good Doppler range, coverage may be thin or absent)'
      : ' (' + Math.round(site.distKm) + ' km away)';
  }

  function confirmExistingSite(clockSkewMs) {
    if (!activeSite || frameEpoch == null) return;
    radarClockSkewMs = Number.isFinite(clockSkewMs) ? clockSkewMs : null;
    siteUnconfirmed = false;
    captionShort(siteCaptionShort(activeSite.site, frameEpoch));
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
    dropFrameLayers(null);
    if (opts && opts.fit && map0.getZoom() > SITE_VIEW_ZOOM) map0.setZoom(SITE_VIEW_ZOOM);

    const candidates = WX.nexrad.nearest(WX.state.lat, WX.state.lon, 8);
    if (!candidates.length || candidates[0].distKm > NO_SITE_COVERAGE_KM) {
      $('siteRow').hidden = true;
      const nearest = candidates[0];
      activeSite = null;
      showNoSiteData('No free public single-site radar covers this location (nearest NEXRAD site is ' +
        (nearest ? nearest.site + ', ' + Math.round(nearest.distKm) + ' km away' : 'none') +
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
      return { text: 'Those two clicks are within ' + MOTION_MIN_KM + ' km of each other — either the cell ' +
        'is near-stationary, or the second click missed it. Try again on a clear, distinct feature.' };
    }
    const speedKmh = travelled / (dt / 3600);
    const heading = WX.geo.bearingOf(d.x, d.y);
    const speedTxt = Math.round(speedKmh) + ' km/h (' + Math.round(speedKmh / 1.609344) + ' mph)';

    // Where the cell is relative to the user, resolved along and across its track.
    const u = WX.geo.offsetKm(b.lat, b.lon, WX.state.lat, WX.state.lon);
    const along = (u.x * d.x + u.y * d.y) / travelled;        // km still to cover toward you
    const across = Math.abs(u.x * d.y - u.y * d.x) / travelled;  // km it misses you by

    let verdict;
    if (along <= 0) {
      verdict = 'Moving away from you.';
    } else {
      const mins = Math.round(along / speedKmh * 60);
      verdict = across > MOTION_MISS_KM
        ? 'Closest approach in ~' + mins + ' min, passing about ' + Math.round(across) + ' km to the side.'
        : 'Reaches you in ~' + mins + ' min if it holds this track and speed.';
    }

    // Which clocks the two times came from (#20): a click inside IEM's US
    // coverage is timed by IEM's valid time, one outside by RainViewer's
    // generation time, and they measure different things.
    const clocks = a.kind === 'valid' && b.kind === 'valid'
      ? 'between two IEM composite valid times. Each is a nominal five-minute label, so speed and ' +
        'arrival timing are approximate. '
      : a.kind === 'valid' || b.kind === 'valid'
        ? 'between an IEM valid time and a RainViewer generation time, which measure different things, ' +
          'so speed and arrival timing are rough. '
        : 'between two composite generation times. Constituent radar images can be from ' +
          'different times, so speed and arrival timing are not exact. ';
    return {
      speedKmh: speedKmh, heading: heading, along: along, across: across,
      label: '~' + heading + ' ' + Math.round(speedKmh) + ' km/h',
      text: 'Approximate cell motion ' + heading + ' at ' + speedTxt + ', using ' +
        WX.fmtAge(dt) + ' ' + clocks + verdict +
        ' This is a straight-line projection of two points you picked, not a forecast — ' +
        'storms turn, grow and die.'
    };
  }

  /* The time of the imagery under a click. On a composite frame that runs
     across IEM's coverage edge, the two sides are different sources with
     different times, so the frame time alone would mis-time a click outside
     the US by up to twenty minutes (#20). */
  function motionTimeAt(lat, lon) {
    const f = isCompositeProduct() ? shownFrame : null;
    if (!f || f.rvTime == null) return { time: frameEpoch, kind: 'generation' };
    for (const src of REGIONAL_SOURCES) {
      if (!f.regional[src.id]) continue;
      if (src.boxes.some(b => lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3])) {
        return { time: f.time, kind: src.readout };
      }
    }
    return { time: f.rvTime, kind: 'generation' };
  }

  function onMotionClick(e) {
    if (!motionMode || !e || !e.latlng) return;
    if (WX.location.picking) return;             // location picking owns the click
    if (frameEpoch == null) return;
    const point = Object.assign({ lat: e.latlng.lat, lon: e.latlng.lng, frame: shownKey }, motionTimeAt(e.latlng.lat, e.latlng.lng));

    if (!motionA) {
      motionA = point;
      WX.mapview.markMotionStart(e.latlng);
      $('motionOut').textContent = 'First point marked at ' + WX.timeOf(point.time) +
        '. Step to a different frame (← →) and click the same cell.';
      return;
    }
    // Same frame, or two frames whose imagery at these points has one time
    // (outside the US a frame IEM ran ahead with shows RainViewer's newest).
    if (point.frame === motionA.frame || point.time === motionA.time) {
      $('motionOut').textContent = 'Both clicks are on the same frame (' + WX.timeOf(point.time) +
        '). Step the timeline first — the motion is measured between two times.';
      return;
    }

    // Clicking the older frame second is a perfectly reasonable way to work.
    const a = point.time < motionA.time ? point : motionA;
    const b = point.time < motionA.time ? motionA : point;
    const result = describeMotion(a, b);
    $('motionOut').textContent = result.text;

    if (result.speedKmh) {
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
    motionA = null;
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
    clearSiteMarker();
    frameEpoch = null;
    shownKey = null;
    shownFrame = null;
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
        const stillPublished = frames.some(f => frameKey(f) === shownKey);
        pruneStaleFrames(stillPublished ? null : shownKey);
        $('histSlider').max = frames.length - 1;
        stopHistPlay();
        const shown = await showFrame(frames.length - 1, { gen: gen, allowCap: true });
        if (shown === true) pruneStaleFrames();
      } else {
        const data = await loadCompositeMetadata();
        if (!live() || product !== 'refl') return;
        reflMeta = data; frames = buildCompositeFrames(data);
        const currentStillPublished = frames.some(f => frameKey(f) === shownKey);
        pruneStaleFrames(currentStillPublished ? null : shownKey);
        $('histSlider').max = frames.length - 1;
        stopHistPlay();
        const shown = await showFrame(frames.length - 1, { gen: gen, allowCap: true });
        if (shown === true) pruneStaleFrames();
      }
    } catch (e) {
      if (seq === refreshSeq && live()) {
        failRadar('Could not refresh radar.', e);
        captionShort('Radar refresh failed' + (frameEpoch != null ? ' · showing ' + WX.timeOf(shownEpoch()) : ' · no image'));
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
    const gen = newGen();
    // A poll resolving after the radar was unloaded, or after a product switch,
    // must touch nothing at all.
    const live = () => open && !stale(gen) && !!WX.mapview.map;
    try {
      if (isSiteProduct()) {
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
        const j = frames.findIndex(f => frameKey(f) === shownKey);
        $('histSlider').max = frames.length - 1;
        if (j >= 0) { frameIdx = j; $('histSlider').value = j; }
        pruneStaleFrames(j < 0 ? shownKey : null);

        let shown = true;
        if (j < 0) shown = await showFrame(frames.length - 1, { gen: gen });
        else if (frameKey(frames[frames.length - 1]) !== shownKey && wasAtLatest) {
          shown = await showFrame(frames.length - 1, { gen: gen });
        } else renderCosts();
        if (shown === false) return false;
        if (shown === true) pruneStaleFrames();
      } else {
        if (WX.data.capHit) return true;
        const data = await loadCompositeMetadata();
        if (!live() || product !== 'refl' || WX.data.capHit) return true;

        const wasAtLatest = frameIdx === frames.length - 1;
        reflMeta = data;
        frames = buildCompositeFrames(data);
        const latest = frames[frames.length - 1];

        // RainViewer's window rolls — the oldest scan drops off, a new one
        // appends — so a *position* into the old array names a different scan
        // in the new one. Re-find the displayed scan by its time before
        // anything uses frameIdx, or pruneStaleFrames can delete the layer
        // that is on screen and leave the map blank under a caption still
        // naming it.
        const j = frames.findIndex(f => frameKey(f) === shownKey);
        $('histSlider').max = frames.length - 1;
        if (j >= 0) { frameIdx = j; $('histSlider').value = j; }

        // If the displayed generation just rolled out of the metadata window,
        // retain its verified layer until the replacement has real tile
        // successes. An all-error replacement is not authority to blank it.
        pruneStaleFrames(j < 0 ? shownKey : null);

        let shown = true;
        if (j < 0) shown = await showFrame(frames.length - 1, { gen: gen }); // ours rolled off entirely
        else if (frameKey(latest) !== shownKey && wasAtLatest) shown = await showFrame(frames.length - 1, { gen: gen });
        else {
          renderCosts();
          // The frame on screen is unchanged, but what the metadata says about
          // its sources (a failed or carried IEM listing, #20) may not be.
          if (activeLayer()) renderCompositeLabels();
        }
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
    shownKey = null;
    shownFrame = null;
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
    const alreadyRequested = !!(frame && frameLayers.has(frameKey(frame)));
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
      const alreadyRequested = !!(first && frameLayers.has(frameKey(first)));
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
    const committed = frames.findIndex(f => frameKey(f) === shownKey);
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
    shownKey = null;
    shownFrame = null;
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
        dropFrameLayers(shownKey);
        failRadar('Radar update cancelled.');
        captionShort(radarFailure + (frameEpoch != null ? ' Showing ' + WX.timeOf(shownEpoch()) + '.' : ' No radar image is shown.'));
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
      if (!open || frameEpoch == null) return null;
      const age = radarNowS() - ageEpoch();
      const stated = age < -SITE_MAX_FUTURE_S
        ? 'timestamp is ahead of the source clock'
        : WX.fmtAge(age) + ' old' + (clockVerified() ? '' : ', age unverified');
      const on = compositeOnScreen();
      return P().tag + ' ' + (on ? compositeTimesText(on) : P().readout + ' ' + WX.timeOf(frameEpoch)) +
        ' (' + stated + ')' +
        (siteUnconfirmed ? ', UNCONFIRMED — source unreachable' : '') +
        (tileHealth ? (tileHealth.state === 'partial'
          ? ', DEGRADED — some visible imagery tiles failed'
          : ', DEGRADED — visible imagery tiles failed') : '') +
        (isSiteProduct() && activeSite ? ', site ' + activeSite.site : '') +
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
          const cost = frameLayers.has(frameKey(frame)) ? 'cached · free' :
            'download ~' + WX.fmtBytes(framePrice(isCompositeProduct() ? frame : null).ceiling);
          $('histTime').textContent = 'Preview ' + WX.timeOf(frameShownTime(frame)) + ' · ' + cost + ' · release to show';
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

      WX.on('map:click', onMotionClick);

      // Moving the map invalidates every cached frame: their tiles cover the old
      // view. Dropping them here, before Leaflet asks them for tiles, is the
      // difference between one frame's worth of traffic and thirteen.
      WX.on('map:viewchange', () => {
        if (!isFrameProduct() || frameLayers.size < 2) return;
        stopHistPlay();
        // frameIdx belongs to the newest metadata array and can already name a
        // replacement while a rolled-off, verified frame is still visible.
        // The committed identity is frameEpoch.
        dropFrameLayers(shownKey);
      });
      // The pre-move event deliberately sees the old zoom. Reprice only once
      // Leaflet has committed the destination view.
      WX.on('map:viewsettled', () => {
        renderCosts();
        // A straddling view may have become one source, or the reverse (#20).
        if (open && isCompositeProduct() && activeLayer()) renderCompositeLabels();
      });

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
            const price = framePrice(pricingFrame());
            return {
              expected: price.mean,
              ceiling: price.ceiling,
              // What the *next* Play would cost at the destination zoom. The
              // gesture does not spend it, but quoting the still frame alone
              // understates the real price of moving a loaded loop by 2-3x
              // (#15), and the user would meet that bill on a keypress they
              // reasonably believe they have already paid for.
              pending: pendingLoopPrice()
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
            // The saver shrinks only RainViewer's tiles. A view drawn wholly
            // from IEM would cost the same, and an offer that is not cheaper
            // is not an offer (§5.10).
            const smaller = framePrice(pricingFrame(), true);
            if (!(smaller.ceiling < framePrice(pricingFrame(), false).ceiling)) return null;
            return {
              label: 'Load smaller radar tiles',
              note: 'Smaller radar tiles',
              expected: smaller.mean,
              ceiling: smaller.ceiling,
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

      // Captions and frame times are printed in the location's zone.
      WX.on('timezone', () => {
        if (!open) return;
        if (frameEpoch != null) $('histTime').textContent = WX.timeOf(shownEpoch());
        if (isFrameProduct() && frameEpoch != null) {
          const committedIndex = frames.findIndex(frame => frameKey(frame) === shownKey);
          if (committedIndex >= 0) exposeFrameTime(frames[committedIndex], committedIndex, false);
          captionShort(isSatProduct()
            ? satCaptionShort(frameEpoch)
            : compositeCaptionShort(compositeOnScreen()));
        } else if (isSiteProduct() && activeSite && frameEpoch != null) {
          captionShort(siteCaptionShort(activeSite.site, frameEpoch));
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
  WX.test.radarTileUrl = frameTileUrl;
  WX.test.radarProductSourceKey = productSourceKey;
  WX.test.radarProductTileBytes = productTileBytes;
  WX.test.reflSaverTileBytes = REFL_SAVER_TILE_BYTES;
  WX.test.defaultLoopLength = 4;
  WX.test.compositeData = compositeData;
  // #20: the regional (IEM) composite.
  WX.test.regionalSources = REGIONAL_SOURCES;
  WX.test.iemCoverage = IEM_COVERAGE;
  WX.test.iemListing = iemListing;
  WX.test.buildCompositeFrames = buildCompositeFrames;
  WX.test.tileCoverage = tileCoverage;
  WX.test.tileSources = tileSources;
  WX.test.boxRects = boxRects;
  WX.test.compositeTilePlan = compositeTilePlan;
  WX.test.framePrice = (frame, saver) => framePrice(frame, saver);
  WX.test.compositeOnScreen = () => compositeOnScreen();
  WX.test.shownFrame = () => shownFrame;
  WX.test.viewTiles = z => viewTiles(z);
  WX.test.repaintRainViewer = repaintRainViewer;
  WX.test.repaintIem = repaintIem;
  WX.test.compositeMinDbz = COMPOSITE_MIN_DBZ;
  WX.test.legends = LEGENDS;
  WX.test.reflTileBytes = REFL_TILE_BYTES;
  WX.test.iemCompositeTileBytes = IEM_COMPOSITE_TILE_BYTES;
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
