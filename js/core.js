/* core.js — shared plumbing: DOM helper, event bus, state, storage,
   network wrappers, the data meter, and pollers.
   Loaded first; everything else hangs off window.WX.

   These are plain (non-module) scripts on purpose. This app is meant to be
   savable and openable straight off the filesystem when you have no signal,
   and browsers refuse to load ES modules over file:// URLs. */

window.WX = window.WX || {};

(function (WX) {
  'use strict';

  WX.$ = id => document.getElementById(id);

  /* ---------- tiny event bus ---------- */
  const listeners = Object.create(null);
  WX.on = function (name, fn) {
    (listeners[name] || (listeners[name] = [])).push(fn);
  };
  WX.emit = function (name, payload) {
    (listeners[name] || []).forEach(fn => {
      try { fn(payload); } catch (e) { console.error('handler for "' + name + '" threw', e); }
    });
  };

  // Serialize any paid public action at the function boundary. Buttons,
  // shortcuts and pollers all call the same wrapper, so disabled UI is never
  // mistaken for a concurrency primitive.
  WX.singleFlight = function (fn, keyOf) {
    let active = null;
    const activeByKey = keyOf ? new Map() : null;
    return function () {
      const self = this, args = arguments;
      const key = keyOf ? keyOf.apply(self, args) : null;
      if (keyOf && activeByKey.has(key)) return activeByKey.get(key);
      if (!keyOf && active) return active;
      const request = Promise.resolve().then(() => fn.apply(self, args));
      if (keyOf) activeByKey.set(key, request); else active = request;
      request.then(() => {
        if (keyOf && activeByKey.get(key) === request) activeByKey.delete(key);
        else if (!keyOf && active === request) active = null;
      }, () => {
        if (keyOf && activeByKey.get(key) === request) activeByKey.delete(key);
        else if (!keyOf && active === request) active = null;
      });
      return request;
    };
  };

  /* ---------- shared state ---------- */
  WX.state = { lat: null, lon: null };
  WX.hasLocation = () => WX.state.lat !== null && WX.state.lon !== null;

  /* ---------- persistence ---------- */
  // Private browsing / disabled storage throws on access, so every call is guarded.
  const PREFIX = 'wxscope.';
  WX.store = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem(PREFIX + key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch (e) { return fallback; }
    },
    set(key, value) {
      try {
        localStorage.setItem(PREFIX + key, JSON.stringify(value));
        return true;
      } catch (e) { return false; }
    },
    del(key) {
      try { localStorage.removeItem(PREFIX + key); } catch (e) { /* ignore */ }
    },
    /* ---------- strict preference parsing ----------
       get() returns any valid JSON value, so a truthiness test on the result
       treats the *string* "false" as true. Several consumers gate automatic
       paid work on exactly that test, which meant a corrupt or hand-edited
       preference could restore polling, alert-linked refreshes or town-label
       requests. Anything that decides whether the app spends money must go
       through one of these instead: only the documented shape is accepted,
       anything else is deleted and the documented default applies. */
    typed(key, accept, fallback) {
      let raw = null;
      try { raw = localStorage.getItem(PREFIX + key); } catch (e) { return fallback; }
      if (raw === null) return fallback;
      let value;
      try { value = JSON.parse(raw); } catch (e) { WX.store.del(key); return fallback; }
      if (accept(value)) return value;
      WX.store.del(key);
      return fallback;
    },
    bool(key, fallback) {
      return WX.store.typed(key, v => v === true || v === false, fallback === true);
    },
    pick(key, allowed, fallback) {
      return WX.store.typed(key, v => allowed.indexOf(v) >= 0, fallback);
    },
    int(key, min, max, fallback) {
      return WX.store.typed(key, v => Number.isInteger(v) && v >= min && v <= max, fallback);
    },
    keys(start) {
      const found = [];
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith(PREFIX)) {
            const bare = key.slice(PREFIX.length);
            if (!start || bare.startsWith(start)) found.push(bare);
          }
        }
      } catch (e) { /* blocked storage looks empty */ }
      return found;
    }
  };

  /* ---------- formatting ---------- */
  WX.escapeHtml = s => String(s == null ? '' : s)
    .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  WX.fmtBytes = function (bytes) {
    const kb = bytes / 1024;
    return kb < 1024 ? kb.toFixed(1) + ' KB' : (kb / 1024).toFixed(2) + ' MB';
  };

  WX.fmtAge = function (seconds) {
    if (seconds < 60) return Math.max(0, Math.round(seconds)) + 's';
    const m = Math.floor(seconds / 60);
    if (m < 60) return m + 'm';
    return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  };

  /* ---------- units ----------
     One app-wide choice, stored under the existing 'units' key that the °F/°C
     button has always written. Every surface that prints a temperature, speed,
     distance or height reads WX.units() at render time and repaints on the
     `units` event, so a toggle never leaves half the app in the old system. */
  // Held in memory (read from storage once, on first use) so the toggle still
  // works when storage refuses the write (private mode, quota): persisting is
  // best-effort, the choice itself is not.
  let currentUnits = null;
  WX.units = () => currentUnits ||
    (currentUnits = WX.store.pick('units', ['imperial', 'metric'], 'imperial'));
  WX.setUnits = function (next) {
    if (next !== 'imperial' && next !== 'metric') return;
    if (next === WX.units()) return;
    currentUnits = next;
    WX.store.set('units', next);
    WX.emit('units', { units: next });
  };

  const KM_PER_MI = 1.609344;
  const finite = v => v != null && v !== '' && Number.isFinite(Number(v));

  WX.fmtSpeed = function (kmh, system) {
    if (!finite(kmh)) return null;
    kmh = Number(kmh);
    return (system || WX.units()) === 'imperial'
      ? Math.round(kmh / KM_PER_MI) + ' mph' : Math.round(kmh) + ' km/h';
  };

  // Short distances keep one decimal so "0.6 mi" does not read as "1 mi".
  WX.fmtDistKm = function (km, system) {
    if (!finite(km)) return null;
    km = Number(km);
    const v = (system || WX.units()) === 'imperial' ? km / KM_PER_MI : km;
    const unit = (system || WX.units()) === 'imperial' ? ' mi' : ' km';
    return (Math.abs(v) < 10 ? v.toFixed(1).replace(/\.0$/, '') : String(Math.round(v))) + unit;
  };

  WX.fmtHeightM = function (m, system) {
    if (!finite(m)) return null;
    m = Number(m);
    return (system || WX.units()) === 'imperial'
      ? Math.round(m / 0.3048).toLocaleString('en-US') + ' ft'
      : Math.round(m).toLocaleString('en-US') + ' m';
  };

  /* ---------- time zone ----------
     Every clock in this app used to read in the browser's zone. Watching a
     saved place two zones away, that silently mislabels every scan time and
     every alert expiry — "until 4:15" meaning 4:15 *here* while the storm is
     somewhere else. api.weather.gov's /points response carries the location's
     IANA zone and conditions.js already caches that response per location, so
     the correct zone is free; it just has to be used.

     Null means "no zone known, use the browser's", which is right for a
     location outside NWS coverage. */
  let zone = null;

  WX.setTimeZone = function (z) {
    z = z || null;
    if (z) {
      try { new Intl.DateTimeFormat(undefined, { timeZone: z }); }
      catch (e) { z = null; }
    }
    if (z === zone) return;
    zone = z;
    WX.emit('timezone', zone);
  };
  WX.getTimeZone = () => zone;

  /* `override` names a zone other than the active location's, for surfaces
     that print somewhere else's times — the watchlist reports on places you
     are not standing in. An empty override means "not known", which falls
     back to the active zone rather than silently claiming it is the place's
     own; every stamp carries a zone abbreviation, so the reader can tell. */
  function zoned(extra, override) {
    const o = Object.assign({}, extra);
    const z = override || zone;
    if (z) o.timeZone = z;
    return o;
  }

  /* The situation summary prints every time as 24-hour "1430 Hours". That is
     a property of the summary text only, so ui.js builds it inside
     WX.withHoursClock(); every formatter below honours the mode while that
     call is on the stack and the on-screen clocks are untouched. */
  let hoursClock = 0;
  WX.withHoursClock = function (fn) {
    hoursClock++;
    try { return fn(); } finally { hoursClock--; }
  };
  function hoursOf(d, withWeekday, withZone, override) {
    const parts = {};
    new Intl.DateTimeFormat('en-US', zoned(Object.assign(
      { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
      withWeekday ? { weekday: 'short' } : {}, withZone ? { timeZoneName: 'short' } : {}), override))
      .formatToParts(d).forEach(p => { parts[p.type] = p.value; });
    const hh = String(Number(parts.hour) % 24).padStart(2, '0');
    return (withWeekday ? parts.weekday + ' ' : '') + hh + parts.minute + ' Hours' +
      (withZone && parts.timeZoneName ? ' ' + parts.timeZoneName : '');
  }
  WX.hoursOf = (value, withZone) => {
    const d = value instanceof Date ? value : new Date(value);
    return isNaN(d.getTime()) ? 'n/a' : hoursOf(d, false, withZone !== false);
  };

  // Scans are published on a multiple of a minute; seconds were never meaningful.
  WX.timeOf = sec => hoursClock ? hoursOf(new Date(sec * 1000), false, true) : new Date(sec * 1000)
    .toLocaleTimeString([], zoned({ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }));

  // Same clock without the zone suffix, for places that repeat it a lot.
  WX.clockOf = sec => hoursClock ? hoursOf(new Date(sec * 1000), false, false) : new Date(sec * 1000)
    .toLocaleTimeString([], zoned({ hour: 'numeric', minute: '2-digit' }));

  // For alert onset/expiry, which routinely cross midnight: name the day when
  // it isn't today, because "until 3:00 AM" reads as "in the past" otherwise.
  WX.stampOf = function (value, overrideZone) {
    const d = value instanceof Date ? value : new Date(value);
    if (isNaN(d.getTime())) return 'n/a';
    // "Is it today" has to be asked in the same zone the time is printed in,
    // or a stamp can name a weekday it does not belong to.
    const dayOf = x => x.toLocaleDateString([], zoned({ year: 'numeric', month: '2-digit', day: '2-digit' }, overrideZone));
    const sameDay = dayOf(d) === dayOf(new Date());
    if (hoursClock) return hoursOf(d, !sameDay, true, overrideZone);
    return d.toLocaleString([], zoned(sameDay
      ? { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }
      : { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }, overrideZone));
  };

  // Empty unless the location's zone differs from this machine's, in which case
  // it needs saying out loud once rather than being inferred from a suffix.
  WX.zoneNote = function () {
    if (!zone) return '';
    let local = '';
    try { local = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch (e) { /* ancient engine */ }
    return zone === local ? '' : 'Times in ' + zone;
  };

  /* ---------- connection indicator ---------- */
  WX.setConn = function (state, label) {
    WX.$('connDot').className = 'dot' + (state === 'bad' ? ' bad' : state === 'warn' ? ' warn' : '');
    WX.$('connText').textContent = label;
  };

  /* ---------- sources ----------
     One table naming every host the app talks to. It drives three things that
     used to be guessed separately: the per-tile weight, the per-source spend
     breakdown, and whether a tile's real size can be read at all.

     `measurable` is a verified property, not an assumption: RainViewer sends
     Content-Length; OpenFreeMap vectors and IEM expose no dependable encoded
     size to ordinary browser JavaScript. */
  const SOURCES = [
    { key: 'shell', label: 'shell' },
    // `variants` splits the *learned* weight by tile size without splitting the
    // spend breakdown, which still says "RainViewer" for both. The composite is
    // requested at 512px normally and 256px under the radar's data saver (#17),
    // and the two differ by about 3x — one shared record would quote a saver
    // view at the sharp view's weight, which is the whole point of the setting.
    // Sampled 2026-09-21 across 60 CONUS positions at z5-z7, both sizes each:
    // on tiles heavy enough to matter (over 10 KB at 512px) the 512:256 ratio
    // ran 2.69-3.07, so 16 KB is the 45 KB average scaled by the middle of that
    // range. It is an average, like every figure in this table.
    { key: 'rainviewer', label: 'RainViewer', match: /rainviewer/, tile: 45 * 1024, measurable: true,
      variants: [{ id: '256', label: 'RainViewer 256px', tile: 16 * 1024,
                   match: /\/256\/\d+\/\d+\/\d+\/\d+\/\d+_\d+\.png(?:\?|$)/ }] },
    // NASA GIBS serves GOES ABI imagery as ordinary PNG tiles and sends a
    // Content-Length, which is CORS-safelisted — so unlike IEM and the vector
    // basemap, its real weight can be sampled. Sampled 2026-08-23 over CONUS:
    // the visible band ran 17-60 KB and clean infrared 14-97 KB; 55 KB is the
    // average across a typical window, not the ceiling radar.js quotes.
    { key: 'gibs', label: 'NASA GIBS', match: /gibs\.earthdata\.nasa\.gov/, tile: 55 * 1024, measurable: true },
    // Meter weights are averages, not the deliberately cautious pre-flight
    // ceilings. IEM TLX N0B/N0S tiles averaged 5.8 KB. OpenFreeMap varies
    // sharply by source zoom, so tileBytesFor() replaces this z8 fallback with
    // the per-zoom sample table below whenever a planet tile names its zoom.
    { key: 'iem', label: 'IEM', match: /mesonet\.agron\.iastate\.edu/, tile: 6 * 1024, measurable: false },
    { key: 'openfreemap', label: 'basemap', match: /tiles\.openfreemap\.org/, tile: 88 * 1024, measurable: false },
    { key: 'nws', label: 'NWS', match: /api\.weather\.gov/ },
    // The opt-in SPC outlook and storm-report files (js/spc.js).
    { key: 'spc', label: 'SPC', match: /^https:\/\/www\.spc\.noaa\.gov\// },
    { key: 'nominatim', label: 'Nominatim', match: /nominatim/ },
    // Overpass itself is gone (#19: town labels now read the offline
    // gazetteer places index instead). The entry stays so any 'overpass' key
    // already sitting in a persisted usage ledger (line 1219 below) keeps its
    // real label instead of silently falling back to "other" — removing it
    // would mislabel, not just stop growing, historical DATA-panel rows.
    { key: 'overpass', label: 'Overpass', match: /overpass/ },
    { key: 'gazetteer', label: 'search index', match: /\/data\/gazetteer-/ }
  ];
  const OTHER = { key: 'other', label: 'other', tile: 18 * 1024, measurable: false };
  // Browser-compressed samples from the current 2026-08-23 planet build,
  // measured 2026-08-26 across NYC, Seattle, Oklahoma City, and open ocean.
  // Broad tiles carry much more geometry than z8; a flat z8 average materially
  // undercounted the exact wide views where the app now asks before loading.
  const OPENFREEMAP_TILE_BYTES_BY_ZOOM = {
    3: 260 * 1024, 4: 130 * 1024, 5: 110 * 1024,
    6: 90 * 1024, 7: 85 * 1024, 8: 88 * 1024
  };

  function isSameOrigin(url) {
    try {
      return typeof location !== 'undefined' &&
        new URL(url, location.href).origin === location.origin;
    } catch (e) { return false; }
  }

  /* ---------- same-origin API paths ----------
     Not every same-origin request is a shell asset. A deployment may expose a
     compliant geocoder proxy at a same-origin path (see location.js), and its
     responses are API traffic: they go through a fetch wrapper that charges
     them, and charging them a second time as "shell" from Resource Timing both
     double-counted the transfer and named the wrong source in the breakdown.
     Paths are registered explicitly; nothing is inferred. */
  const apiPaths = [];

  function pathOf(url) {
    try { return new URL(url, location.href).pathname; } catch (e) { return null; }
  }

  WX.registerApiPath = function (endpoint, sourceKey) {
    if (!isSameOrigin(endpoint)) return false;
    const path = pathOf(endpoint);
    // Never claim the whole origin: that would relabel the shell itself.
    if (!path || path === '/') return false;
    const prefix = path.replace(/\/+$/, '');
    if (!prefix) return false;
    if (apiPaths.some(a => a.prefix === prefix)) return true;
    apiPaths.push({ prefix: prefix, key: sourceKey || OTHER.key });
    return true;
  };

  function apiPathFor(url) {
    if (!apiPaths.length) return null;
    const path = pathOf(url);
    if (!path) return null;
    return apiPaths.find(a => path === a.prefix || path.startsWith(a.prefix + '/')) || null;
  }

  /* ---------- measurement buckets ----------
     A learned average belongs to the tile *size*, not only to the host, so the
     records in `tileBytesV2` are keyed by source or by `source@variant`. Only
     the RainViewer composite has variants today. `sourceFor()` is deliberately
     untouched: attribution in the DATA panel is per host, and splitting it
     would invent a second provider the user never chose. */
  function variantFor(src, url) {
    if (!src || !src.variants) return null;
    return src.variants.find(v => v.match.test(url)) || null;
  }

  function measureKeyFor(url) {
    const src = sourceFor(url);
    const variant = variantFor(src, url);
    return variant ? src.key + '@' + variant.id : src.key;
  }

  // The reverse lookup: a stored or requested bucket key back to the weight and
  // label it describes, or null if nothing in SOURCES defines it. A record
  // whose key resolves to null is a record for a bucket this build does not
  // have, which is exactly what sanitizeMeasured() must discard.
  function bucketFor(key) {
    if (typeof key !== 'string' || !key) return null;
    const at = key.indexOf('@');
    const base = SOURCES.find(s => s.key === (at < 0 ? key : key.slice(0, at)));
    if (!base) return null;
    if (at < 0) return base;
    const variant = (base.variants || []).find(v => v.id === key.slice(at + 1));
    return variant
      ? { key: key, label: variant.label, tile: variant.tile, measurable: base.measurable }
      : null;
  }

  function sourceFor(url) {
    if (isSameOrigin(url)) {
      const api = apiPathFor(url);
      // Test endpoint patterns before falling back to the shell source, so a
      // proxied upstream is attributed to the upstream it proxies.
      if (api) return SOURCES.find(s => s.key === api.key) || OTHER;
      return SOURCES[0];
    }
    return SOURCES.find(s => s.match && s.match.test(url)) || OTHER;
  }

  /* ---------- data meter ----------
     The original only counted fetch() bodies, which meant the readout excluded
     map tiles — by far the largest cost in the app, and the entire reason the
     radar is opt-in. Tiles load as <img> through Leaflet, so we pick them up
     from resource timing instead.

     Cross-origin servers that don't send Timing-Allow-Origin report zeroes, so
     we fall back to a per-source size estimate for each distinct occurrence.
     Only affirmative Resource Timing cache evidence makes an occurrence free.

     Three totals, not one. The session figure answers "what is this sitting
     open costing me"; today and this month answer "am I going to regret this
     on the 28th". The last two persist, because a counter that forgets on
     every reload cannot guard a monthly allowance — and neither could the cap
     that was measured against it. */
  const meter = { api: 0, shell: 0, tiles: 0, tileCount: 0, bySource: Object.create(null), estimated: false };
  const seenShellResources = new Set();

  /* ---------- one request occurrence, charged once ----------
     Two independent mechanisms report the same transfer: a fetch wrapper
     charging from Content-Length, and Resource Timing reporting the same
     request moments later. Deduplicating by URL *for the session* solved the
     double charge but created a worse one — a genuine later transfer of the
     same URL (cache eviction, a destroyed map rebuilt, a changed cache policy)
     was silently free, so the cap could undercount exactly the tile traffic it
     exists to bound.

     Fetch-wrapper/API correlation still has no browser request identifier, so
     it uses a short claim only for the wrapper/resource-timing pair. Tiles do
     have an application-owned occurrence below: MapLibre announces a request
     before it starts, and Resource Timing supplies a stable start time for the
     remaining image requests. */
  const API_OCCURRENCE_MS = 10000;
  const apiCharged = new Map();       // url -> most recent API charge timestamp

  const apiHeld = new Map();          // url -> in-flight tracked requests holding a claim

  function apiChargedRecently(url, at) {
    if (apiHeld.get(url) > 0) return true;   // body still streaming: same occurrence (#49)
    const last = apiCharged.get(url);
    return last !== undefined && at - last < API_OCCURRENCE_MS;
  }
  // Hold the claim until the request settles, so a slow body finishing more
  // than API_OCCURRENCE_MS after headers is not charged again from Resource
  // Timing. Returns a release that restarts the short window from settle time.
  function holdApiClaim(url) {
    if (!url || !apiCharged.has(url)) return () => {};
    apiHeld.set(url, (apiHeld.get(url) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (apiHeld.get(url) || 1) - 1;
      if (n > 0) apiHeld.set(url, n); else apiHeld.delete(url);
      apiCharged.set(url, Date.now());
    };
  }
  function claimApiCharge(url, at) {
    if (url) apiCharged.set(url, at == null ? Date.now() : at);
  }

  function finiteNonnegative(value) {
    return Number.isFinite(value) && value >= 0 ? value : 0;
  }

  function sanitizeUsage(value) {
    const u = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return {
      day: typeof u.day === 'string' ? u.day : '',
      month: typeof u.month === 'string' ? u.month : '',
      dayBytes: finiteNonnegative(u.dayBytes),
      monthBytes: finiteNonnegative(u.monthBytes),
      dayEstimated: u.dayEstimated === true,
      monthEstimated: u.monthEstimated === true
    };
  }

  function uniqueToken(prefix) {
    return (prefix || '') + Date.now().toString(36) + '-' +
      Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
  }

  function validCapState(value) {
    return value && typeof value === 'object' && !Array.isArray(value) && value.v === 1 &&
      Number.isFinite(value.mb) && value.mb >= 0 &&
      (value.scope === 'today' || value.scope === 'session');
  }

  const storedCapState = WX.store.get('dataCapState', null);
  let capMB = validCapState(storedCapState)
    ? storedCapState.mb : finiteNonnegative(WX.store.get('dataCap', 0));
  let capScope = validCapState(storedCapState)
    ? storedCapState.scope : WX.store.pick('dataCapScope', ['today', 'session'], 'session');
  let capHit = false;
  let capPersistenceFailed = false;

  function syncCapControls() {
    const capControl = WX.$('dataCap'), scopeControl = WX.$('dataCapScope');
    if (capControl) capControl.value = String(capMB);
    if (scopeControl) scopeControl.value = capScope;
  }

  /* ---------- persistent totals ---------- */
  function dayKey(d) {
    d = d || new Date();
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }
  function monthKey(d) { return dayKey(d).slice(0, 7); }

  function rolled(u, at) {
    // Rolled on read *and* on every write: a window left open overnight must
    // not keep adding to yesterday's total.
    u.dayBytes = finiteNonnegative(u.dayBytes);
    u.monthBytes = finiteNonnegative(u.monthBytes);
    const d = at || new Date();
    if (u.day !== dayKey(d)) { u.day = dayKey(d); u.dayBytes = 0; u.dayEstimated = false; }
    if (u.month !== monthKey(d)) { u.month = monthKey(d); u.monthBytes = 0; u.monthEstimated = false; }
    return u;
  }

  /* Each document writes only its own additive ledger. LocalStorage has no
     atomic read/modify/write operation, so rewriting one shared snapshot from
     every tab necessarily loses a winner. Distinct keys make each write
     atomic without a spin lock; readers sum the current epoch and storage
     events pull peer writes into the live cap state. `usage` remains the
     immutable migration/base record for installs that predate the ledger. */
  const USAGE_LEDGER_PREFIX = 'usageLedger.';
  const USAGE_EPOCH_KEY = 'usageEpochV2';
  let usageEpoch = WX.store.get(USAGE_EPOCH_KEY, 'base');
  if (typeof usageEpoch !== 'string' || !usageEpoch) {
    usageEpoch = 'base';
    WX.store.set(USAGE_EPOCH_KEY, usageEpoch);
  }
  const usageOwner = uniqueToken('tab-');
  /* Without Web Locks nothing ever compacts the ledger, so the fallback record
     has to be one durable key per *tab* rather than one per document: a random
     per-document owner strands a permanent key on every single reload, and
     enough of them eventually fill localStorage and stop cap state persisting.
     sessionStorage is the browser's own per-tab identity — it survives reloads
     and is distinct between concurrently open tabs — so the fallback key comes
     from there, and that document writes it read/modify/write. Duplicating a
     tab copies sessionStorage, so two live documents can inherit one identity;
     writeOwnUsage() notices the foreign writer and moves to a private key
     without losing or double-counting either side's bytes. */
  const TAB_OWNER_KEY = PREFIX + 'tabOwner';
  function tabOwnerToken() {
    try {
      if (typeof sessionStorage === 'undefined' || !sessionStorage) return null;
      const existing = sessionStorage.getItem(TAB_OWNER_KEY);
      if (typeof existing === 'string' && existing) return existing;
      const fresh = uniqueToken('tab-');
      sessionStorage.setItem(TAB_OWNER_KEY, fresh);
      return fresh;
    } catch (e) { return null; }
  }
  // Identifies this document within the tab, so a duplicate is detectable.
  const fallbackWriter = uniqueToken('doc-');
  let fallbackOwner = tabOwnerToken() || usageOwner;
  let fallbackUsageKey = null;
  let fallbackWritten = false;
  let usageLogSeq = 0;
  let ownUsage = rolled(sanitizeUsage(null));
  let usage = rolled(sanitizeUsage(null));

  function usageLocksAvailable() {
    return typeof navigator !== 'undefined' && navigator.locks &&
      typeof navigator.locks.request === 'function';
  }

  function usageBaseKey(epoch) { return 'usageBase.' + epoch; }

  function fallbackKeyFor(epoch, month) {
    /* A fallback owner key used to be rewritten forever. That made cleanup
       unsafe without a lock: after cleanup inspected an old record, its live
       owner could rewrite the same key with a new month or reset epoch before
       removeItem(), and the cleanup would delete those current bytes. Scope
       the key by both immutable parts of a record's lifetime. A writer rolls
       to a different key before it can publish current bytes, so deleting an
       old key can no longer race a current write to that key. */
    return USAGE_LEDGER_PREFIX + encodeURIComponent(fallbackOwner) + '.' +
      encodeURIComponent(epoch) + '.' + encodeURIComponent(month) + '.owner';
  }

  function selectFallbackUsageKey() {
    const next = fallbackKeyFor(usageEpoch, ownUsage.month);
    if (fallbackUsageKey !== next) {
      fallbackUsageKey = next;
      fallbackWritten = false;
    }
    return fallbackUsageKey;
  }

  function baseUsage(epoch, at) {
    const stored = WX.store.get(usageBaseKey(epoch), null);
    // The original shared snapshot is a read-only migration base for the
    // initial epoch. Once compacted, every epoch owns a separate base key.
    const raw = stored || (epoch === 'base' ? WX.store.get('usage', null) : null);
    return rolled(sanitizeUsage(raw), at);
  }

  /* Offline transfers have one worker-owned operation, not one debit per
     listening page. Reservations never enter the additive usage ledger: an
     immutable reservation plus sequenced worker receipts contributes one
     replaceable amount. Older/out-of-order receipts cannot restore a hold or
     refund unrelated traffic. Keeping these records separate from compaction
     also makes reconciliation safe after a reload and without Web Locks. */
  const SHELL_USAGE_PREFIX = 'shellUsage.';
  let shellSessionBaseline = Object.create(null);
  function shellOperationKey(id) { return SHELL_USAGE_PREFIX + encodeURIComponent(id) + '.'; }
  function validShellId(id) { return typeof id === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(id); }
  function shellRecords() {
    const records = new Map();
    for (const key of WX.store.keys(SHELL_USAGE_PREFIX)) {
      const raw = WX.store.get(key, null);
      if (!raw || raw.v !== 1 || !validShellId(raw.operationId)) continue;
      let entry = records.get(raw.operationId);
      if (!entry) { entry = { reserve: null, receipt: null }; records.set(raw.operationId, entry); }
      if (raw.kind === 'reserve' && Number.isFinite(raw.bytes) && raw.bytes > 0) entry.reserve = raw;
      if (raw.kind === 'receipt' && Number.isInteger(raw.seq) && raw.seq >= 0 &&
          Number.isFinite(raw.spent) && raw.spent >= 0 &&
          (!entry.receipt || raw.seq > entry.receipt.seq)) entry.receipt = raw;
    }
    return records;
  }
  function shellSpentSnapshot() {
    const snapshot = Object.create(null);
    for (const [id, entry] of shellRecords()) snapshot[id] = entry.receipt ? entry.receipt.spent : 0;
    return snapshot;
  }
  shellSessionBaseline = shellSpentSnapshot();

  /* Only the highest-sequence receipt of an operation is ever read, but the
     worker publishes one per asset step (about fifty per install) and each
     used to stay in storage forever, scanned on every meter render. Keep the
     reservation plus its latest receipt. A settled operation older than the
     previous month contributes nothing to day or month totals; once this
     document's session baseline already covers its full amount it adds
     nothing here either, so the whole record can go. The month of slack keeps
     a long-lived peer tab's session meter from losing a recent install. */
  function shellReceiptRecord(raw) {
    return !!raw && raw.v === 1 && raw.kind === 'receipt' && validShellId(raw.operationId) &&
      Number.isInteger(raw.seq) && raw.seq >= 0 && Number.isFinite(raw.spent) && raw.spent >= 0;
  }
  function compactShellRecords(at) {
    const when = at || new Date();
    const recent = new Set([monthKey(when),
      monthKey(new Date(when.getFullYear(), when.getMonth() - 1, 1))]);
    const operations = new Map();
    for (const key of WX.store.keys(SHELL_USAGE_PREFIX)) {
      const raw = WX.store.get(key, null);
      if (!raw || raw.v !== 1 || !validShellId(raw.operationId)) continue;
      let entry = operations.get(raw.operationId);
      if (!entry) { entry = { reserve: null, reserveKey: null, receipts: [] }; operations.set(raw.operationId, entry); }
      if (raw.kind === 'reserve') { entry.reserve = raw; entry.reserveKey = key; }
      else if (shellReceiptRecord(raw)) entry.receipts.push({ key: key, raw: raw });
    }
    for (const [id, entry] of operations) {
      entry.receipts.sort((x, y) => y.raw.seq - x.raw.seq);
      // A receipt without its reservation is never counted (reconcileShell
      // refuses to create one), so it is debris rather than history.
      const superseded = entry.reserve ? entry.receipts.slice(1) : entry.receipts;
      superseded.forEach(receipt => WX.store.del(receipt.key));
      const latest = entry.reserve && entry.receipts[0] && entry.receipts[0].raw;
      if (!latest || latest.settled !== true) continue;
      const settledAt = new Date(latest.at || entry.reserve.at);
      if (recent.has(monthKey(settledAt))) continue;
      if (!Object.prototype.hasOwnProperty.call(shellSessionBaseline, id) ||
          shellSessionBaseline[id] !== latest.spent) continue;
      WX.store.del(entry.receipts[0].key);
      WX.store.del(entry.reserveKey);
    }
  }
  compactShellRecords();

  function shellTotals(at) {
    const when = at || new Date(), day = dayKey(when), month = monthKey(when);
    const reset = WX.store.get('shellUsageReset.' + usageEpoch, {});
    const totals = { session: 0, day: 0, month: 0, reserved: 0 };
    for (const [id, entry] of shellRecords()) {
      const reserve = entry.reserve, receipt = entry.receipt;
      if (!reserve) continue;
      const spent = receipt ? receipt.spent : 0;
      const amount = receipt && receipt.settled === true ? spent : Math.max(reserve.bytes, spent);
      const baseline = finiteNonnegative(reset && reset[id]);
      const historical = Math.max(0, amount - baseline);
      const date = new Date(receipt && receipt.at || reserve.at);
      const active = !receipt || receipt.settled !== true;
      totals.session += Math.max(0, amount - finiteNonnegative(shellSessionBaseline[id]));
      // A pending reservation still protects today's cap after midnight.
      if (active || dayKey(date) === day) totals.day += historical;
      if (active || monthKey(date) === month) totals.month += historical;
      if (active) totals.reserved += Math.max(0, reserve.bytes - spent);
    }
    return totals;
  }

  function reserveShell(operationId, version, bytes) {
    if (!validShellId(operationId) || typeof version !== 'string' || !finiteNonnegative(bytes)) return false;
    const key = shellOperationKey(operationId) + 'reserve';
    const existing = WX.store.get(key, null);
    if (existing) return existing.operationId === operationId && existing.version === version;
    const saved = WX.store.set(key, { v: 1, kind: 'reserve', operationId: operationId,
      version: version, bytes: bytes, at: Date.now() });
    renderMeter();
    return saved;
  }

  function reconcileShell(receipt) {
    if (!receipt || !validShellId(receipt.operationId) || !Number.isInteger(receipt.seq) || receipt.seq < 0 ||
        !Number.isFinite(receipt.spent) || receipt.spent < 0 || !Number.isFinite(receipt.at)) return false;
    const reservation = WX.store.get(shellOperationKey(receipt.operationId) + 'reserve', null);
    if (!reservation || reservation.version !== receipt.version) return false;
    const receiptPrefix = shellOperationKey(receipt.operationId) + 'receipt.';
    const stored = WX.store.keys(receiptPrefix).map(key => ({ key: key, raw: WX.store.get(key, null) }))
      .filter(entry => shellReceiptRecord(entry.raw));
    // A late or duplicate receipt is already superseded by a durable one;
    // storing it would only add a key that is never read.
    if (stored.some(entry => entry.raw.seq >= receipt.seq)) { renderMeter(); return true; }
    const saved = WX.store.set(receiptPrefix + receipt.seq,
      Object.assign({}, receipt, { v: 1, kind: 'receipt', settled: receipt.settled === true }));
    if (!saved) usagePersistenceFailed = true;
    // Drop older receipts only once the newer one is durable.
    else stored.forEach(entry => WX.store.del(entry.key));
    renderMeter();
    return saved;
  }

  function reconcileUsageEpoch() {
    const stored = WX.store.get(USAGE_EPOCH_KEY, 'base');
    if (typeof stored !== 'string' || !stored) {
      // Repair corruption in storage as well as in memory. Otherwise every
      // compactor rejects the invalid token and ledger keys grow forever.
      WX.store.set(USAGE_EPOCH_KEY, usageEpoch);
      return false;
    }
    if (stored === usageEpoch) return false;
    usageEpoch = stored;
    // A reset deliberately discards the pre-reset pending burst. Callers run
    // this before adding new bytes, so traffic after the reset is attributed
    // to the new epoch even if its storage event has not arrived yet.
    ownUsage = rolled(sanitizeUsage(null));
    // The fallback record under the previous epoch is no longer ours to carry
    // forward, so the next write starts the new epoch's record from nothing.
    fallbackWritten = false;
    return true;
  }

  function rollOwn(at) {
    const oldDay = ownUsage.day, oldMonth = ownUsage.month;
    rolled(ownUsage, at);
    return ownUsage.day !== oldDay || ownUsage.month !== oldMonth;
  }

  function usageAggregate(at) {
    const when = at || new Date();
    const day = dayKey(when), month = monthKey(when);
    const total = baseUsage(usageEpoch, when);
    for (const key of WX.store.keys(USAGE_LEDGER_PREFIX)) {
      const raw = WX.store.get(key, null);
      if (!raw || raw.v !== 1 || raw.epoch !== usageEpoch) continue;
      const rec = sanitizeUsage(raw);
      if (rec.day === day) {
        total.dayBytes += rec.dayBytes;
        if (rec.dayBytes && rec.dayEstimated) total.dayEstimated = true;
      }
      if (rec.month === month) {
        total.monthBytes += rec.monthBytes;
        if (rec.monthBytes && rec.monthEstimated) total.monthEstimated = true;
      }
    }
    // The current document's unflushed burst is authoritative locally.
    if (ownUsage.day === day) {
      total.dayBytes += ownUsage.dayBytes;
      if (ownUsage.dayBytes && ownUsage.dayEstimated) total.dayEstimated = true;
    }
    if (ownUsage.month === month) {
      total.monthBytes += ownUsage.monthBytes;
      if (ownUsage.monthBytes && ownUsage.monthEstimated) total.monthEstimated = true;
    }
    const shell = shellTotals(when);
    total.dayBytes += shell.day;
    total.monthBytes += shell.month;
    if (shell.day) total.dayEstimated = true;
    if (shell.month) total.monthEstimated = true;
    return total;
  }

  function writeOwnUsage() {
    if (!ownUsage.dayBytes && !ownUsage.monthBytes) return true;
    if (!usageLocksAvailable()) {
      selectFallbackUsageKey();
      // Read/modify/write of this tab's own key. The missing atomic RMW that
      // forces distinct keys between tabs is not a hazard here, because only
      // this document writes this key — and reading the persisted record back
      // instead of keeping a private cumulative is what lets a reload continue
      // the same record rather than strand it.
      const persisted = WX.store.get(fallbackUsageKey, null);
      let carried = null;
      if (persisted && persisted.v === 1 && persisted.epoch === usageEpoch) {
        if (fallbackWritten && persisted.writer !== fallbackWriter) {
          // A duplicated tab inherited this sessionStorage identity and has
          // taken over the key. Everything already contributed here is inside
          // its read/modify/write chain now, so carry only the unflushed delta
          // to a private key: neither side's bytes are lost or counted twice.
          fallbackOwner = usageOwner;
          fallbackUsageKey = fallbackKeyFor(usageEpoch, ownUsage.month);
          fallbackWritten = false;
        } else {
          carried = persisted;   // our own earlier writes, including a previous life
        }
      }
      const merged = rolled(sanitizeUsage(carried));
      if (ownUsage.day === merged.day) {
        merged.dayBytes += ownUsage.dayBytes;
        if (ownUsage.dayBytes && ownUsage.dayEstimated) merged.dayEstimated = true;
      }
      if (ownUsage.month === merged.month) {
        merged.monthBytes += ownUsage.monthBytes;
        if (ownUsage.monthBytes && ownUsage.monthEstimated) merged.monthEstimated = true;
      }
      const saved = WX.store.set(fallbackUsageKey, Object.assign({
        v: 1, epoch: usageEpoch, updatedAt: Date.now(), owner: true, writer: fallbackWriter
      }, merged));
      if (saved) {
        fallbackWritten = true;
        ownUsage = rolled(sanitizeUsage(null));
      }
      return saved;
    }
    const key = USAGE_LEDGER_PREFIX + usageOwner + '.' + (++usageLogSeq);
    const saved = WX.store.set(key, Object.assign({
      v: 1, epoch: usageEpoch, updatedAt: Date.now()
    }, ownUsage));
    if (saved) ownUsage = rolled(sanitizeUsage(null));
    return saved;
  }

  /* The no-lock path cannot compact — folding a peer's record into the shared
     base needs the mutual exclusion that is missing — but two classes of record
     can be deleted with no effect on any total at all, which is what makes this
     safe without knowing whether their owner is still live. A record from a
     foreign epoch is already excluded from every aggregate, and so is one whose
     day *and* month both fall outside the current windows. If such an owner is
     still running, its next flush rolls those stale windows to zero and writes
     in-window bytes to a new month-qualified key. Tabs that stopped being used
     therefore stop costing storage at the next month boundary. */
  function pruneDeadUsageLedgers(at) {
    const when = at || new Date();
    const day = dayKey(when), month = monthKey(when);
    const epoch = WX.store.get(USAGE_EPOCH_KEY, 'base');
    if (typeof epoch !== 'string' || !epoch) return;
    for (const key of WX.store.keys(USAGE_LEDGER_PREFIX)) {
      if (key === selectFallbackUsageKey()) continue; // this document's live record
      const raw = WX.store.get(key, null);
      if (raw && raw.v === 1 && raw.epoch === epoch) {
        const rec = sanitizeUsage(raw);
        if (rec.day === day || rec.month === month) continue;
      }
      // A peer may publish another epoch while this pass is running. Current
      // records use a different epoch/month-qualified key, so the key selected
      // above is immutable and cannot become current between this read/delete.
      if (WX.store.get(USAGE_EPOCH_KEY, 'base') !== epoch) return;
      WX.store.del(key);
    }
  }

  let usageCompactionRequested = false;
  function requestUsageCompaction() {
    if (!usageLocksAvailable()) { pruneDeadUsageLedgers(); return; }
    if (usageCompactionRequested) return;
    usageCompactionRequested = true;
    let request;
    try {
      request = navigator.locks.request('wxscope-usage-ledger-v2', { mode: 'exclusive' }, () => {
      const epoch = WX.store.get(USAGE_EPOCH_KEY, 'base');
      if (typeof epoch !== 'string' || !epoch) return;
      const base = baseUsage(epoch);
      const keys = WX.store.keys(USAGE_LEDGER_PREFIX);
      const consumed = [];
      for (const key of keys) {
        const raw = WX.store.get(key, null);
        if (!raw || raw.v !== 1) { consumed.push(key); continue; }
        // A clear may create the next epoch while this compactor is gated.
        // Never delete a valid record owned by a different generation.
        if (raw.epoch !== epoch) continue;
        const rec = sanitizeUsage(raw);
        if (rec.day === base.day) {
          base.dayBytes += rec.dayBytes;
          if (rec.dayBytes && rec.dayEstimated) base.dayEstimated = true;
        }
        if (rec.month === base.month) {
          base.monthBytes += rec.monthBytes;
          if (rec.monthBytes && rec.monthEstimated) base.monthEstimated = true;
        }
        consumed.push(key);
      }
      // A clear in another tab switches to a different base key, so even an
      // old compactor finishing late cannot republish cleared history.
      if (WX.store.get(USAGE_EPOCH_KEY, 'base') !== epoch) return;
      const baseKey = usageBaseKey(epoch);
      if (!WX.store.set(baseKey, base)) return;
      if (WX.store.get(USAGE_EPOCH_KEY, 'base') !== epoch) {
        WX.store.del(baseKey);
        return;
      }
      for (const key of consumed) {
        if (WX.store.get(USAGE_EPOCH_KEY, 'base') !== epoch) break;
        const raw = WX.store.get(key, null);
        // Do not delete a key that was replaced while the snapshot was built.
        if (!raw || raw.v !== 1 || raw.epoch === epoch) WX.store.del(key);
      }
      });
    } catch (e) {
      usageCompactionRequested = false;
      return;
    }
    Promise.resolve(request).then(() => {
      usageCompactionRequested = false;
      usage = usageAggregate();
      renderMeter();
    }, () => { usageCompactionRequested = false; });
  }

  usage = usageAggregate();
  // A boot that never spends anything still collects the previous months'
  // debris; without locks nothing else would ever run.
  if (!usageLocksAvailable()) pruneDeadUsageLedgers();

  // Tiles arrive in bursts of twenty; one ledger write per burst is plenty.
  let persistTimer = null;
  let usagePersistenceFailed = false;
  function flushUsage() {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    reconcileUsageEpoch();
    rollOwn();
    usagePersistenceFailed = !writeOwnUsage();
    usage = usageAggregate();
    requestUsageCompaction();
    renderMeter();
  }
  function persistUsage() {
    if (persistTimer) return;
    persistTimer = setTimeout(flushUsage, 2000);
  }

  function bumpUsage(bytes) {
    reconcileUsageEpoch();
    rollOwn();
    bytes = finiteNonnegative(bytes);
    if (!bytes) return;
    ownUsage.dayBytes += bytes;
    ownUsage.monthBytes += bytes;
    if (meter.estimated) { ownUsage.dayEstimated = true; ownUsage.monthEstimated = true; }
    usage = usageAggregate();
    if (document.hidden) flushUsage(); else persistUsage();
  }

  /* ---------- measured tile weights ----------
     TILE_ESTIMATES were always averages someone measured by hand once. The
     servers will tell us the real figure — Content-Length is CORS-safelisted —
     but only if we ask for the tile a second time, and an <img> request and a
     fetch() request are not guaranteed to share a cache entry. That is a real
     (small, one-off, bounded) cost, and this app does not spend without being
     asked. So it is opt-in, it stops after a few samples per source, the
     result persists forever, and the checkbox says what it may cost. */
  const MEASURE_SAMPLES = 3;
  // v1 records used the number of concurrent claims as the incremental-mean
  // divisor, so every persisted average from that shape is discarded.
  const TILE_BYTES_KEY = 'tileBytesV2';
  function sanitizeMeasured(raw) {
    const clean = {};
    let changed = !raw || typeof raw !== 'object' || Array.isArray(raw);
    if (!changed) {
      Object.keys(raw).forEach(key => {
        const rec = raw[key];
        const bucket = bucketFor(key);
        const known = !!(bucket && bucket.measurable);
        const n = rec && Number(rec.n);
        const sum = rec && Number(rec.sum);
        const avg = rec && Number(rec.avg);
        const consistent = Number.isInteger(n) && n > 0 && n <= MEASURE_SAMPLES &&
          Number.isFinite(sum) && sum > 0 && Number.isFinite(avg) && avg > 0 &&
          Math.abs(sum / n - avg) <= Math.max(0.5, avg * 1e-9);
        if (known && consistent) clean[key] = { n: n, sum: sum, avg: avg };
        else changed = true;
      });
    }
    return { value: clean, changed: changed };
  }

  const storedMeasured = WX.store.get(TILE_BYTES_KEY, {});
  const sanitizedMeasured = sanitizeMeasured(storedMeasured);
  let measured = sanitizedMeasured.value;
  if (sanitizedMeasured.changed) {
    if (Object.keys(measured).length) WX.store.set(TILE_BYTES_KEY, measured);
    else WX.store.del(TILE_BYTES_KEY);
  }
  let measuring = WX.store.bool('measureTiles', false);
  let measureSeq = 0;
  const measurePending = Object.create(null);

  function tileBytesFor(url) {
    const src = sourceFor(url);
    if (src.key === 'openfreemap' && /\/planet(?:\?|$)/.test(url) && !/\.pbf(?:\?|$)/.test(url)) {
      return 24 * 1024; // TileJSON metadata, not a vector tile.
    }
    const m = measured[measureKeyFor(url)];
    const measuredBytes = m && m.n && Number.isFinite(m.avg) && m.avg > 0
      ? Math.round(m.avg) : 0;
    if (src.key === 'openfreemap') {
      // Accept both TileJSON's versioned path and the unversioned form used by
      // test/proxy deployments: /planet/<build?>/<z>/<x>/<y>.pbf.
      const match = /\/planet\/(?:[^/?]+\/)?(\d+)\/\d+\/\d+\.pbf(?:\?|$)/.exec(url);
      const sampled = match && OPENFREEMAP_TILE_BYTES_BY_ZOOM[Number(match[1])];
      if (sampled) return measuredBytes ? Math.max(sampled, measuredBytes) : sampled;
    }
    if (measuredBytes) return measuredBytes;
    // A variant's own weight, where one applies: a 256px composite tile is not
    // a 512px one whose average nobody has measured yet.
    const variant = variantFor(src, url);
    return (variant && variant.tile) || src.tile || OTHER.tile;
  }

  /* ---------- tile occurrence identity ----------
     A URL and a time window cannot identify a request. Two fast retransfers
     may share the URL, while one slow request may report its fallback and real
     timing more than ten seconds apart. MapLibre calls beginTileOccurrence()
     at request creation; Resource Timing entries bind by their stable timing
     signature. Every reporter then settles the same state object exactly once.
  */
  const TILE_OCCURRENCE_TTL_MS = 10 * 60 * 1000;
  const tileOccurrences = new Map();       // id -> request state
  const tileQueues = new Map();            // url -> ids announced by MapLibre
  const tileTimingBindings = new Map();    // resource timing signature -> id
  let tileOccurrenceSeq = 0;

  function performanceNow() {
    try {
      return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? Number(performance.now()) : NaN;
    } catch (e) { return NaN; }
  }

  function pruneTileOccurrences(now) {
    if (tileOccurrences.size < 2000) return;
    for (const [id, state] of tileOccurrences) {
      if (now - state.createdAt <= TILE_OCCURRENCE_TTL_MS) continue;
      tileOccurrences.delete(id);
      if (state.timingKey) tileTimingBindings.delete(state.timingKey);
    }
    for (const [url, ids] of tileQueues) {
      const live = ids.filter(id => tileOccurrences.has(id));
      if (live.length) tileQueues.set(url, live); else tileQueues.delete(url);
    }
  }

  function newTileOccurrence(url, announced) {
    const now = Date.now();
    pruneTileOccurrences(now);
    const id = usageOwner + '-tile-' + (++tileOccurrenceSeq);
    tileOccurrences.set(id, {
      id: id, url: String(url), announced: announced === true,
      createdAt: now, perfStart: performanceNow(), order: tileOccurrenceSeq,
      timingKey: null, charged: false
    });
    if (announced) {
      const queue = tileQueues.get(String(url)) || [];
      queue.push(id);
      tileQueues.set(String(url), queue);
    }
    return id;
  }

  function discardTileOccurrence(id) {
    const state = tileOccurrences.get(id);
    if (!state || state.charged) return;
    tileOccurrences.delete(id);
    const queue = tileQueues.get(state.url) || [];
    const live = queue.filter(candidate => candidate !== id);
    if (live.length) tileQueues.set(state.url, live); else tileQueues.delete(state.url);
  }

  WX.beginTileOccurrence = function (url) {
    return url ? newTileOccurrence(url, true) : null;
  };

  // A caller that can show the request was cancelled before it transferred
  // anything (#56) drops its pending occurrence instead of charging the
  // fallback. No-op once charged. Never use this for a request that may have
  // completed: an unproven request must still be charged (§5, never undercount).
  WX.cancelTileOccurrence = function (id) {
    if (id) discardTileOccurrence(id);
  };

  function timingKey(entry) {
    if (!entry || !entry.name) return null;
    const start = Number(entry.startTime);
    if (!Number.isFinite(start)) return null;
    // MapLibre serializes fewer PerformanceResourceTiming fields than the
    // window observer, but both retain the request's startTime.
    return String(entry.name) + '|' + start;
  }

  function occurrenceForTiming(entry) {
    const url = String(entry.name || '');
    const key = timingKey(entry);
    if (key && tileTimingBindings.has(key)) return tileTimingBindings.get(key);
    const queue = tileQueues.get(url) || [];
    const start = Number(entry.startTime);
    const candidates = queue.map(candidate => tileOccurrences.get(candidate))
      .filter(state => state && !state.timingKey);
    let match = null;
    if (Number.isFinite(start)) {
      // beginTileOccurrence records performance.now() at transformRequest.
      // Match the timing to the nearest request start, not the oldest URL.
      // This keeps an old fallback-only request from swallowing a later real
      // transfer and also handles out-of-order completions.
      match = candidates
        .filter(state => Number.isFinite(state.perfStart) && Math.abs(state.perfStart - start) <= 2000)
        .sort((a, b) => Math.abs(a.perfStart - start) - Math.abs(b.perfStart - start) || b.order - a.order)[0] || null;
    }
    // Environments without a monotonic clock retain FIFO as a compatibility
    // fallback; production browsers always supply performance.now/startTime.
    if (!match && !Number.isFinite(start)) match = candidates[0] || null;
    let id = match && match.id;
    if (!id) id = newTileOccurrence(url, false);
    const state = tileOccurrences.get(id);
    if (key) {
      state.timingKey = key;
      tileTimingBindings.set(key, id);
    }
    return id;
  }

  function affirmativeTileCacheHit(entry) {
    if (!entry || Number(entry.transferSize) !== 0) return false;
    // With Timing-Allow-Origin (or a same-origin resource), a cached response
    // exposes the representation size while reporting zero transferred bytes.
    // An opaque cross-origin re-download exposes zero for every size, which is
    // indistinguishable from a cache hit and therefore must be charged as a
    // distinct conservative occurrence. Newer browsers can also say "cache"
    // explicitly through deliveryType.
    return entry.deliveryType === 'cache' || Number(entry.encodedBodySize) > 0 ||
      Number(entry.decodedBodySize) > 0;
  }

  WX.recordTileTiming = function (entry, workerTiming) {
    if (!entry || !entry.name) return;
    if (workerTiming) {
      // MapLibre's collectResourceTiming values come from a worker clock and,
      // without Timing-Allow-Origin, contain no proven wire bytes. They cannot
      // be matched against window performance.now or improve the five-second
      // fallback, so leave the announced occurrence for that fallback. Treat
      // only a positive transferSize as evidence worth binding.
      const transferred = Number(entry.transferSize);
      if (!Number.isFinite(transferred) || transferred <= 0) return;
      const url = String(entry.name);
      const workerKey = 'worker|' + (timingKey(entry) || uniqueToken('timing-'));
      let id = tileTimingBindings.get(workerKey);
      if (!id) {
        const queue = tileQueues.get(url) || [];
        const state = queue.map(candidate => tileOccurrences.get(candidate))
          .find(candidate => candidate && !candidate.timingKey && !candidate.charged);
        // Worker and window clocks have unrelated origins. Bind positive bytes
        // to an outstanding announced request by request order; never invent a
        // phantom occurrence that its five-second fallback would charge again.
        if (!state) return;
        id = state.id;
        state.timingKey = workerKey;
        tileTimingBindings.set(workerKey, id);
      }
      return WX.recordTileTraffic(entry.name, entry.transferSize, entry.encodedBodySize, id);
    }
    const id = occurrenceForTiming(entry);
    return WX.recordTileTraffic(entry.name, entry.transferSize, entry.encodedBodySize, id,
      false, affirmativeTileCacheHit(entry));
  };

  WX.recordTileTraffic = function (url, transferred, encoded, occurrenceId, estimated, cacheHit) {
    if (!url) return;
    let state = occurrenceId && tileOccurrences.get(occurrenceId);
    if (!state) {
      const id = occurrenceId || newTileOccurrence(url, false);
      state = { id: id, url: String(url), announced: !!occurrenceId,
        createdAt: Date.now(), perfStart: performanceNow(), order: ++tileOccurrenceSeq,
        timingKey: null, charged: false };
      tileOccurrences.set(id, state);
    }
    if (state.charged) return;

    const transfer = Number(transferred), body = Number(encoded);
    // An explicit zero transferSize is a cache hit, even when encodedBodySize
    // describes the cached representation. Use body size only when the caller
    // genuinely has no transfer-size field.
    const real = Number.isFinite(transfer)
      ? (transfer > 0 ? transfer : 0)
      : (Number.isFinite(body) && body > 0 ? body : 0);

    // Suppress only an affirmative cache hit. A zeroed opaque timing is not
    // affirmative evidence: it can equally be a cache-evicted re-download
    // whose bytes are hidden by the absence of Timing-Allow-Origin.
    if (!real && cacheHit === true) {
      state.charged = 'cache';
      return;
    }
    state.charged = true;
    WX.addData(real || tileBytesFor(url), 'tiles', url, estimated === true || !real);
    if (!real) return measureTile(url);
  };

  // Exposed so the pre-flight estimates in radar.js can use a measured weight
  // once one exists, instead of forever quoting the hand-measured ceiling.
  WX.measuredTileBytes = function (sourceKey) {
    const m = measured[sourceKey];
    return m && m.n && Number.isFinite(m.avg) && m.avg > 0 ? Math.round(m.avg) : null;
  };

  /* The *average* weight for a source, i.e. the meter's figure rather than a
     pre-flight ceiling (§5.7). The view-spend gate compares against this one on
     purpose: a threshold measured against worst cases would hold back views that
     will not actually cost that much, and a gate that cries wolf gets turned
     off. The ceiling still owns every number the user is shown as "up to".
     A real measurement is an average too, so here it may move the figure in
     either direction — unlike `ceilingFor`, which may only ever be raised. */
  WX.tileMeanBytes = function (sourceKey) {
    const real = WX.measuredTileBytes(sourceKey);
    if (real) return real;
    const bucket = bucketFor(sourceKey);
    return bucket && Number.isFinite(bucket.tile) ? bucket.tile : OTHER.tile;
  };

  /* The probe is a second request for a tile the browser already fetched as an
     <img>, and the two are not guaranteed to share a cache entry — which is
     precisely why measurement is opt-in. Leaving that possible transfer out of
     the meter defeated the accounting the opt-in exists to protect, so every
     probe that receives a response is charged exactly once. The browser cannot
     prove force-cache avoided the network, so the charge is explicitly an
     estimate rather than silently free.

     The cost of obtaining a sample is deliberately separate from the sample:
     only an OK response with a usable Content-Length moves the learned
     average, while opaque, error and header-less responses still cost. */
  function probeCharge(res, url) {
    if (!res) return { bytes: 0, len: NaN };
    let len = NaN;
    try { len = parseInt(res.headers.get('content-length'), 10); }
    catch (e) { len = NaN; }
    // An opaque or header-less response hides its size; fall back to the
    // source's own weight rather than pretending the probe was free.
    const bytes = Number.isFinite(len) && len > 0 ? len : tileBytesFor(url);
    return { bytes: bytes, len: len };
  }

  async function measureTile(url) {
    if (!measuring) return;
    const seq = measureSeq;
    const src = sourceFor(url);
    if (!src.measurable) return;
    // Each tile size learns its own average, and its own sample budget with it.
    const bucketKey = measureKeyFor(url);
    const rec = measured[bucketKey] || (measured[bucketKey] = { n: 0, sum: 0, avg: 0 });
    const pending = measurePending[bucketKey] || 0;
    if (rec.n + pending >= MEASURE_SAMPLES) return;
    // Claim separately from the successful sample count: twenty resource
    // entries can land together, and a late failure must not change the mean.
    measurePending[bucketKey] = pending + 1;
    const occurrenceId = WX.beginTileOccurrence(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    let res = null;
    try {
      res = await fetch(url, { cache: 'force-cache', signal: controller.signal });
    } catch (e) { res = null; }              // aborted or never reached the wire
    try {
      if (res) {
        // Charge before any early return. The probe owns a separate occurrence
        // id, so its later Resource Timing entry settles this same request.
        const charge = probeCharge(res, url);
        WX.recordTileTraffic(url, charge.bytes, NaN, occurrenceId, true);
        if (!measuring || seq !== measureSeq || !res.ok) return;
        if (!Number.isFinite(charge.len) || charge.len <= 0) return;
        rec.n++;
        rec.sum += charge.len;
        rec.avg = rec.sum / rec.n;
        WX.store.set(TILE_BYTES_KEY, measured);
        renderMeter();
        WX.emit('tiles:measured', { source: src.key, bucket: bucketKey, bytes: Math.round(rec.avg) });
      }
    } catch (e) { /* failed probes do not consume a sample */ }
    finally {
      clearTimeout(timer);
      if (!res) discardTileOccurrence(occurrenceId);
      measurePending[bucketKey] = Math.max(0, (measurePending[bucketKey] || 1) - 1);
    }
  }

  function totalBytes() { return meter.api + meter.shell + meter.tiles + shellTotals().session; }
  function scopeTotal() { return capScope === 'today' ? usage.dayBytes : totalBytes(); }

  function capTransition(total, capBytes, wasHit) {
    if (capBytes > 0 && total >= capBytes) return wasHit ? 'same' : 'cap';
    return wasHit ? 'uncap' : 'same';
  }

  function sourceLine() {
    const rows = Object.keys(meter.bySource)
      .map(k => ({ k: k, label: (SOURCES.find(s => s.key === k) || OTHER).label, b: meter.bySource[k] }))
      .filter(r => r.b > 0)
      .sort((a, b) => b.b - a.b);
    if (!rows.length) return 'nothing spent yet';
    return rows.map(r => r.label + ' ' + WX.fmtBytes(r.b)).join(' · ');
  }

  function renderMeter(at) {
    reconcileUsageEpoch();
    // A render can be the first thing to happen after midnight. Roll before
    // deriving the cap state so a daily cap clears without requiring a fetch.
    const ownRolled = rollOwn(at);
    if (ownRolled) {
      usagePersistenceFailed = !writeOwnUsage();
      requestUsageCompaction();
    }
    usage = usageAggregate(at);
    const total = totalBytes();
    const capBytes = capMB * 1048576;
    const over = !!capMB && scopeTotal() >= capBytes;

    const shell = shellTotals(at);
    const approx = (meter.estimated || shell.session) && total ? '≈' : '';
    const used = WX.$('dataUsed');
    // The title-bar figure is where the cap lives, not the connection dot: any
    // later fetch resets that dot to "online" and would erase the warning.
    if (used) {
      used.textContent = approx + WX.fmtBytes(total) +
        (capMB && capScope === 'session' ? ' / ' + capMB + ' MB' : '');
      used.className = over ? 'over' : '';
    }

    const set = (id, text, cls) => {
      const el = WX.$(id);
      if (!el) return;
      el.textContent = text;
      if (cls !== undefined) el.className = cls;
    };
    set('usageSession', approx + WX.fmtBytes(total) + (capMB && capScope === 'session' ? ' / ' + capMB + ' MB' : ''),
      'usage-v' + (over && capScope === 'session' ? ' over' : ''));
    set('usageToday', (usage.dayEstimated && usage.dayBytes ? '≈' : '') + WX.fmtBytes(usage.dayBytes) +
      (capMB && capScope === 'today' ? ' / ' + capMB + ' MB' : ''),
      'usage-v' + (over && capScope === 'today' ? ' over' : ''));
    set('usageMonth', (usage.monthEstimated && usage.monthBytes ? '≈' : '') + WX.fmtBytes(usage.monthBytes), 'usage-v');
    set('dataBreakdown', 'api ' + WX.fmtBytes(meter.api) +
      ' · shell ' + WX.fmtBytes(meter.shell + shell.session) +
      (shell.reserved ? ' (' + WX.fmtBytes(shell.reserved) + ' reserved)' : '') +
      ' · tiles ' + WX.fmtBytes(meter.tiles) + ' (' + meter.tileCount + ')' +
      (meter.estimated && total ? ' · estimated' : ''));
    set('dataBySource', sourceLine() + (usagePersistenceFailed
      ? ' · WARNING: daily and monthly totals could not be saved' : '') +
      (capPersistenceFailed
        ? ' · WARNING: data cap setting could not be saved; previous cap remains active' : ''));

    // An empty bar with no cap set is dead UI, so it only exists when it means
    // something.
    const bar = WX.$('budgetBar'), fill = WX.$('budgetFill');
    if (bar) bar.hidden = !capMB;
    if (fill && capMB) {
      const pct = Math.min(100, scopeTotal() / capBytes * 100);
      fill.style.width = pct + '%';
      fill.className = 'budget-fill' + (pct >= 100 ? ' over' : pct >= 80 ? ' warn' : '');
    }

    // Crossing the cap stops every recurring fetch. Manual actions are left
    // alone — the cap is a guard against silent drip, not a lockout.
    const transition = capTransition(scopeTotal(), capBytes, capHit);
    if (transition === 'cap') {
      capHit = true;
      WX.stopAllPollers();
      WX.emit('data:cap', { capMB: capMB, scope: capScope });
    } else if (transition === 'uncap') {
      capHit = false;
      WX.emit('data:uncap');
    }
    WX.emit('data:updated', { capBytes: capBytes, usedBytes: scopeTotal(),
      scope: capScope, capHit: capHit, reservedBytes: shell.reserved });
  }

  WX.addData = function (bytes, kind, url, estimated) {
    bytes = finiteNonnegative(bytes);
    if (estimated) meter.estimated = true;
    if (!bytes) { renderMeter(); return; }
    if (kind === 'tiles') { meter.tiles += bytes; meter.tileCount++; }
    else if (kind === 'shell') meter.shell += bytes;
    else { meter.api += bytes; }
    const key = url ? sourceFor(url).key : OTHER.key;
    meter.bySource[key] = (meter.bySource[key] || 0) + bytes;
    bumpUsage(bytes);
    renderMeter();
  };

  WX.resetData = function () {
    meter.api = 0; meter.shell = 0; meter.tiles = 0; meter.tileCount = 0;
    meter.bySource = Object.create(null);
    meter.estimated = false;
    shellSessionBaseline = shellSpentSnapshot();
    // The occurrence ledger is deliberately *not* cleared. A late timing entry
    // for a request charged just before reset must still bind to that request,
    // rather than fabricate a second occurrence after the visible counters
    // restart. Genuine later requests receive new occurrence identities.
    renderMeter();
  };

  WX.data = {
    reserveShell: reserveShell,
    reconcileShell: reconcileShell,
    get shellReservedBytes() { return shellTotals().reserved; },
    get totalBytes() { return totalBytes(); },
    get todayBytes() { return usage.dayBytes; },
    get monthBytes() { return usage.monthBytes; },
    get cap() { return capMB; },
    get capScope() { return capScope; },
    get capHit() { return capHit; },
    get capPersistenceFailed() { return capPersistenceFailed; },
    setCap(mb, scope) {
      const requestedCapMB = finiteNonnegative(mb);
      const requestedScope = scope === 'today' || scope === 'session' ? scope : capScope;
      // One combined record is the cross-tab commit point. Peers never observe
      // a new amount paired with the old scope (or vice versa). Do not mutate
      // this tab's live guard until that authoritative record is durable: a
      // failed write must not advertise a cap that peers and reloads cannot see.
      const saved = WX.store.set('dataCapState', {
        v: 1, mb: requestedCapMB, scope: requestedScope, revision: uniqueToken('cap-')
      });
      capPersistenceFailed = !saved;
      if (saved) {
        capMB = requestedCapMB;
        capScope = requestedScope;
        // Legacy mirrors are migration compatibility only. The combined record
        // above remains the commit even if either best-effort mirror fails.
        WX.store.set('dataCap', capMB);
        WX.store.set('dataCapScope', capScope);
      }
      syncCapControls();
      // renderMeter owns the transition. Tightening a cap while already over
      // it must not briefly announce an uncap and restart paid polling.
      renderMeter();
      const outcome = {
        ok: saved, durable: saved, capMB: capMB, scope: capScope,
        requestedCapMB: requestedCapMB, requestedScope: requestedScope
      };
      WX.emit('data:cap-save', outcome);
      return outcome;
    },
    setMeasuring(on) {
      measuring = on === true;
      measureSeq++;
      WX.store.set('measureTiles', measuring);
    },
    get measuring() { return measuring; },
    measuredSummary() {
      // Enumerated from SOURCES rather than from the stored object, so the order
      // is the table's and a variant sits next to the source it belongs to.
      const keys = [];
      SOURCES.filter(s => s.measurable).forEach(s => {
        keys.push(s.key);
        (s.variants || []).forEach(v => keys.push(s.key + '@' + v.id));
      });
      const rows = keys.filter(key => measured[key] && measured[key].n)
        .map(key => bucketFor(key).label + ' ' + WX.fmtBytes(measured[key].avg) + '/tile');
      return rows.join(' · ');
    },
    clearHistory() {
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
      const empty = rolled(sanitizeUsage(null));
      const nextEpoch = uniqueToken('reset-');
      const shellResetSaved = WX.store.set('shellUsageReset.' + nextEpoch, shellSpentSnapshot());
      const baseSaved = shellResetSaved && WX.store.set(usageBaseKey(nextEpoch), empty);
      const epochSaved = baseSaved && WX.store.set(USAGE_EPOCH_KEY, nextEpoch);
      if (baseSaved && !epochSaved) WX.store.del(usageBaseKey(nextEpoch));
      if (epochSaved) {
        usageEpoch = nextEpoch;
        ownUsage = rolled(sanitizeUsage(null));
        fallbackWritten = false;
      }
      // Old-epoch ledgers are ignored immediately; removing them keeps one
      // month of tab churn from becoming permanent storage debris. A peer that
      // races one final *old* write is harmless because its epoch differs.
      //
      // A peer that races a *newer* clear is not harmless. Once another tab
      // publishes its own reset epoch, this call's epoch is history and the
      // records under the new one are live data — deleting them silently
      // erases post-reset spending and defeats the cap. Pruning authority
      // therefore lasts only as long as the persisted epoch is still ours, so
      // re-read it before every delete, exactly as the compactor does.
      if (epochSaved) {
        const stillOurs = () => WX.store.get(USAGE_EPOCH_KEY, 'base') === nextEpoch;
        for (const key of WX.store.keys(USAGE_LEDGER_PREFIX)) {
          if (!stillOurs()) break;
          const rec = WX.store.get(key, null);
          const ours = rec && rec.v === 1 && rec.epoch === nextEpoch;
          // Re-read after inspecting the record: a peer may have published a
          // newer epoch and rewritten this very key in between.
          if (!ours && stillOurs()) WX.store.del(key);
        }
        for (const key of WX.store.keys('usageBase.')) {
          if (!stillOurs()) break;
          if (key !== usageBaseKey(nextEpoch) && stillOurs()) WX.store.del(key);
        }
        // Offline-shell baselines are read only for the current epoch.
        for (const key of WX.store.keys('shellUsageReset.')) {
          if (!stillOurs()) break;
          if (key !== 'shellUsageReset.' + nextEpoch && stillOurs()) WX.store.del(key);
        }
      }
      const saved = !!(baseSaved && epochSaved);
      usagePersistenceFailed = !saved;
      usage = usageAggregate();
      const transition = capTransition(scopeTotal(), capMB * 1048576, capHit);
      const outcome = {
        ok: saved, durable: saved, cleared: saved, transition: transition
      };
      // Report the storage result before renderMeter emits a possible uncap.
      // That keeps the authoritative cap-resumption event last for synchronous
      // status listeners while still giving programmatic callers a result.
      WX.emit('data:history-clear', outcome);
      renderMeter();
      return outcome;
    },
    // Deterministic seam used by selftest; production reaches the same path
    // from the local-midnight timer below.
    rolloverAt(date) {
      renderMeter(date);
    },
    flush: flushUsage
  };

  function syncSharedStorage(event) {
    const key = event && event.key;
    if (!key || !key.startsWith(PREFIX)) return;
    const bare = key.slice(PREFIX.length);
    if (bare === 'dataCapState') {
      const next = WX.store.get('dataCapState', null);
      if (!validCapState(next)) return;
      capMB = next.mb;
      capScope = next.scope;
      capPersistenceFailed = false;
      syncCapControls();
      renderMeter();
      return;
    }
    if (bare === USAGE_EPOCH_KEY) {
      const nextEpoch = WX.store.get(USAGE_EPOCH_KEY, 'base');
      if (typeof nextEpoch === 'string' && nextEpoch && nextEpoch !== usageEpoch) {
        usageEpoch = nextEpoch;
        ownUsage = rolled(sanitizeUsage(null));
        usagePersistenceFailed = !writeOwnUsage();
      }
      usage = usageAggregate();
      renderMeter();
      return;
    }
    if (bare === 'usage' || bare.startsWith('usageBase.') || bare.startsWith(USAGE_LEDGER_PREFIX) ||
        bare.startsWith(SHELL_USAGE_PREFIX) || bare.startsWith('shellUsageReset.')) {
      usage = usageAggregate();
      renderMeter();
    }
  }
  window.addEventListener('storage', syncSharedStorage);

  function watchResourceTraffic() {
    if (typeof PerformanceObserver === 'undefined') return;
    try {
      const obs = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          // Same-origin Resource Timing is complete enough to distinguish a
          // network transfer from a memory/disk/service-worker cache hit.
          // Count each shell asset only when bytes actually crossed the wire;
          // subsequent offline launches therefore remain free.
          if (isSameOrigin(entry.name)) {
            const transferred = Number(entry.transferSize);
            const proven = Number.isFinite(transferred) && transferred > 0 ? transferred : 0;
            // A same-origin API/proxy path is not a shell asset: a fetch
            // wrapper already charged this occurrence from Content-Length, and
            // charging the Resource Timing entry too both doubled the spend and
            // attributed it to the shell.
            if (apiPathFor(entry.name)) {
              if (apiChargedRecently(entry.name, Date.now())) continue;
              if (proven) {
                claimApiCharge(entry.name);
                WX.addData(proven, 'api', entry.name, false);
              }
              continue;
            }
            // Shell assets load once per document, so a repeated entry for one
            // is a duplicate report rather than a second download.
            if (seenShellResources.has(entry.name)) continue;
            seenShellResources.add(entry.name);
            if (proven) WX.addData(proven, 'shell', entry.name, false);
            continue;
          }
          // MapLibre owns its internal vector requests, so OpenFreeMap is the
          // explicit exception to trackedFetch-only API accounting.
          const src = sourceFor(entry.name);
          if (entry.initiatorType !== 'img' && src.key !== 'openfreemap') continue;
          WX.recordTileTiming(entry);
        }
      });
      obs.observe({ type: 'resource', buffered: true });
    } catch (e) { /* resource timing unavailable; api-only accounting still works */ }
  }

  /* ---------- network ----------
     trackedFetch drives the shared connection indicator: use it for anything
     the user explicitly asked for. quietFetch is for optional background work
     (town labels) where a slow public server shouldn't make the whole app
     look offline. Both count toward the data meter. */
  const DEFAULT_TIMEOUT_MS = 12000;
  const guardedResponses = new WeakMap();

  // Every API here is gzipped and none sends Timing-Allow-Origin, so resource
  // timing reports transferSize 0 and `arrayBuffer().byteLength` measures the
  // *decompressed* body — measured 13,140 bytes decoded for a 2,475 byte NWS
  // response, a 5.3x overcount that trips the data cap on bytes never spent.
  //
  // Content-Length is CORS-safelisted, so it is readable cross-origin and is
  // the encoded length. Use it whenever the server sends one; only chunked
  // responses (RainViewer's small JSON) need the ratio estimate.
  const ASSUMED_GZIP_RATIO = 0.25;

  function accountingCharge(status, declared, decoded, responded) {
    if (responded === false) return { bytes: 0, estimated: false };
    // A 304 Content-Length describes the selected representation as if a 200
    // had been sent; it is not the size of a response body on the wire.
    if (status === 304) return { bytes: 0, estimated: true };
    if (Number.isFinite(declared) && declared > 0) return { bytes: declared, estimated: true };
    return {
      bytes: Number.isFinite(decoded) && decoded > 0
        ? Math.round(decoded * ASSUMED_GZIP_RATIO) : 0,
      estimated: true
    };
  }

  /* A HEAD response carries no body, and HTTP requires its Content-Length to
     describe the body a GET *would* have returned. For a satellite tile probe
     that is 46 KB describing a few hundred bytes of headers — charging it
     would make the cheapest request in the app read as one of its most
     expensive, and would push a 5 MB cap over on metadata alone. Charge an
     estimate of the header exchange instead, and mark it estimated like every
     other figure the browser will not confirm. */
  const HEAD_EXCHANGE_BYTES = 700;

  async function countBody(res, url, method) {
    if (method && String(method).toUpperCase() === 'HEAD') {
      claimApiCharge(url);
      WX.addData(HEAD_EXCHANGE_BYTES, 'api', url, true);
      return;
    }
    const declared = parseInt(res.headers.get('content-length'), 10);
    // Even Content-Length cannot tell browser JS whether HTTP cache satisfied
    // this response, so totals stay explicitly approximate.
    let charge = accountingCharge(res.status, declared, 0, true);
    if (res.status === 304 || charge.bytes) {
      // Claim the occurrence so a same-origin Resource Timing entry for this
      // same request cannot charge it a second time. A zero charge is left
      // unclaimed on purpose: an observed transfer is better evidence.
      if (charge.bytes) claimApiCharge(url);
      WX.addData(charge.bytes, 'api', url, charge.estimated);
      return;
    }
    // clone() so the caller still gets an unread body. Await accounting before
    // handing the response to UI code, so an immediate close can flush it.
    try {
      const buf = await res.clone().arrayBuffer();
      charge = accountingCharge(res.status, declared, buf.byteLength, true);
      if (charge.bytes) claimApiCharge(url);
      WX.addData(charge.bytes, 'api', url, charge.estimated);
    } catch (e) { /* body size unavailable */ }
  }

  function guardResponseBody(res, success, failure) {
    // fetch() resolves when headers arrive, not when json()/text() finishes.
    // Keep the request timeout and any caller abort relay alive through the
    // body method actually used by every API consumer in this application.
    let guarded = false;
    let settled = false;
    const bodySuccess = () => {
      if (!settled) {
        settled = true;
        guardedResponses.delete(res);
        success();
      }
    };
    const bodyFailure = error => {
      if (!settled) {
        settled = true;
        guardedResponses.delete(res);
        failure(error);
      }
    };
    for (const name of ['json', 'text', 'arrayBuffer', 'blob', 'formData']) {
      if (!res || typeof res[name] !== 'function') continue;
      const original = res[name].bind(res);
      const wrapped = function () {
        let value;
        try { value = original.apply(null, arguments); }
        catch (e) { bodyFailure(e); throw e; }
        return Promise.resolve(value).then(result => {
          bodySuccess();
          return result;
        }, error => {
          bodyFailure(error);
          throw error;
        });
      };
      try {
        Object.defineProperty(res, name, { configurable: true, value: wrapped });
        guarded = true;
      } catch (e) { /* an exotic Response may reject own properties */ }
    }
    // Callers commonly branch on !ok and deliberately leave an error body
    // unread. Headers from that response still prove connectivity; keeping
    // the guard alive would turn a real HTTP 404/500 into a false timeout.
    if (guarded && res.ok && res.status !== 204 && res.status !== 205 && res.status !== 304) {
      guardedResponses.set(res, { discard: bodySuccess });
    } else {
      bodySuccess();
    }
    return res;
  }

  /* A generation/ownership check can make an HTTP-success response irrelevant
     before its body is read. Callers must settle that guarded success instead
     of merely returning: otherwise its live deadline later aborts and changes
     the shared connection state to a fabricated timeout. This operation is
     deliberately explicit at every stale continuation so real stalled-body
     deadlines remain protected. It is safe and idempotent; true means this
     call settled a still-guarded response. */
  WX.discardResponse = function (res) {
    if (!res || (typeof res !== 'object' && typeof res !== 'function')) return false;
    const guard = guardedResponses.get(res);
    if (!guard) return false;
    guard.discard();              // headers arrived: connectivity succeeded
    try {
      const body = res.body;
      if (body && typeof body.cancel === 'function' && !res.bodyUsed) {
        Promise.resolve(body.cancel()).catch(() => {});
      }
    } catch (e) { /* settling the guard is authoritative even if cancel fails */ }
    return true;
  };

  function settleTrackedBodyConnection(seq, error) {
    if (seq !== connSeq) return;
    if (!error) {
      WX.setConn('good', 'online');
    } else if (error.name === 'AbortError') {
      WX.setConn('bad', 'timed out');
    } else if (error.name === 'TypeError') {
      // A response-body stream TypeError is the fetch API's transport failure
      // signal. Parsing failures such as SyntaxError mean the bytes arrived;
      // leave connectivity online so malformed upstream data is not reported
      // as a network outage.
      WX.setConn('bad', 'offline');
    } else {
      WX.setConn('good', 'online');
    }
  }

  let connSeq = 0;
  WX.trackedFetch = async function (url, opts) {
    opts = Object.assign({}, opts);
    const controller = new AbortController();
    // Chain any caller-supplied signal into ours, as quietFetch does. This
    // used to overwrite opts.signal outright, so a caller that passed one got
    // an uncancellable request and no indication that its signal was ignored.
    const callerSignal = opts.signal;
    const relayAbort = () => controller.abort();
    let finished = false;
    let timer = null;
    let handedResponse = null;
    let releaseClaim = () => {};
    // opts.idleTimeoutMs: after headers arrive, the deadline becomes "no body
    // bytes for this long" instead of a fixed wall clock (large downloads, #49).
    const idleMs = opts.idleTimeoutMs;
    const finish = () => {
      if (finished) return;
      finished = true;
      releaseClaim();
      if (timer) clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', relayAbort);
      if (handedResponse && controller.signal.aborted) guardedResponses.delete(handedResponse);
    };
    const armTimer = ms => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        controller.abort();
        if (seq === connSeq) WX.setConn('bad', 'timed out');
        finish();
      }, ms);
    };
    armTimer(opts.timeoutMs || DEFAULT_TIMEOUT_MS);
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener('abort', relayAbort, { once: true });
    }
    delete opts.timeoutMs;
    delete opts.idleTimeoutMs;
    opts.signal = controller.signal;
    const seq = ++connSeq;
    let handedOff = false;
    WX.setConn('warn', 'fetching…');
    try {
      let res = await fetch(url, opts);
      await countBody(res, url, opts.method);
      releaseClaim = holdApiClaim(url);
      if (controller.signal.aborted) throw new DOMException('request timed out', 'AbortError');
      if (idleMs && res.ok && res.body && typeof res.body.getReader === 'function'
          && typeof ReadableStream === 'function') {
        // Re-arm on every chunk. The rewrapped Response keeps status/headers.
        const reader = res.body.getReader();
        const headers = res.headers, status = res.status, statusText = res.statusText;
        armTimer(idleMs);
        const stream = new ReadableStream({
          async pull(ctl) {
            try {
              const r = await reader.read();
              if (r.done) { ctl.close(); return; }
              armTimer(idleMs);
              ctl.enqueue(r.value);
            } catch (err) { ctl.error(err); }
          },
          cancel(reason) { return reader.cancel(reason); }
        });
        res = new Response(stream, { status, statusText, headers });
      }
      handedOff = true;
      handedResponse = guardResponseBody(res, () => {
        settleTrackedBodyConnection(seq, null);
        finish();
      }, error => {
        settleTrackedBodyConnection(seq, error || new TypeError('response body failed'));
        finish();
      });
      return handedResponse;
    } catch (e) {
      if (seq === connSeq) WX.setConn('bad', e.name === 'AbortError' ? 'timed out' : 'offline');
      throw e;
    } finally {
      if (!handedOff) finish();
    }
  };

  WX.quietFetch = async function (url, opts) {
    opts = Object.assign({}, opts);
    const controller = new AbortController();
    // Chain any caller-supplied signal into ours so callers can cancel too.
    const callerSignal = opts.signal;
    const relayAbort = () => controller.abort();
    let finished = false;
    let timer = null;
    let handedResponse = null;
    let releaseClaim = () => {};
    const finish = () => {
      if (finished) return;
      finished = true;
      releaseClaim();
      if (timer) clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', relayAbort);
      if (handedResponse && controller.signal.aborted) guardedResponses.delete(handedResponse);
    };
    timer = setTimeout(() => { controller.abort(); finish(); }, opts.timeoutMs || DEFAULT_TIMEOUT_MS);
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener('abort', relayAbort, { once: true });
    }
    delete opts.timeoutMs;
    opts.signal = controller.signal;
    let handedOff = false;
    try {
      const res = await fetch(url, opts);
      await countBody(res, url, opts.method);
      releaseClaim = holdApiClaim(url);
      if (controller.signal.aborted) throw new DOMException('request aborted', 'AbortError');
      handedOff = true;
      handedResponse = guardResponseBody(res, finish, finish);
      return handedResponse;
    } finally {
      if (!handedOff) finish();
    }
  };

  /* ---------- pollers ----------
     Every recurring fetch goes through this so background tabs never burn
     data. A poller that came due while hidden runs once on return instead of
     waiting out a fresh interval.

     Self-scheduling rather than setInterval, for two reasons that both need
     the gap between runs to be decided at run time:

     - Backoff. A dead connection used to mean a doomed request every interval
       forever. Consecutive failures double the gap (to a ceiling), and one
       success clears it.
     - Adaptive intervals. Callers retune the base interval live — tighter
       while a severe alert is active, back to the user's setting when it
       clears — without restarting the poller and losing its place. */
  const pollers = [];
  const BACKOFF_MAX = 8;

  WX.Poller = function (fn, opts) {
    opts = opts || {};
    let timer = null, baseMs = 0, lastRun = 0, fails = 0, on = false, runSeq = 0, firing = false;
    const isHidden = opts.isHidden || (() => document.hidden);
    const minMs = Number.isFinite(opts.minMs) && opts.minMs > 0 ? opts.minMs : 1000;

    function safeMs(ms) {
      ms = Number(ms);
      return Number.isFinite(ms) && ms > 0 ? Math.max(minMs, ms) : minMs;
    }

    function effectiveMs() {
      return baseMs * (fails ? Math.min(BACKOFF_MAX, Math.pow(2, fails)) : 1);
    }

    function schedule() {
      clearTimeout(timer);
      timer = on ? setTimeout(fire, effectiveMs()) : null;
    }

    async function fire() {
      if (!on) return;
      if (firing) { schedule(); return; }
      // A background window still costs data, so a tick that comes due while
      // hidden is skipped, not run — and deliberately does not touch lastRun,
      // so resume() knows it is owed one.
      if (isHidden()) { schedule(); return; }
      const seq = runSeq;
      firing = true;
      lastRun = Date.now();
      let failed = false;
      try {
        // A poll function reports a real network failure by returning false or
        // throwing. "Nothing to do" is a success: it cost nothing and proves
        // the connection works.
        const ok = await fn();
        failed = ok === false;
      } catch (e) {
        failed = true;
      }
      // stop/start must not pretend the old callback has settled. Releasing
      // ownership happens only here, after its promise really did settle.
      firing = false;
      if (!on || seq !== runSeq) return;
      fails = failed ? fails + 1 : 0;
      if (opts.onState) opts.onState({ fails: fails, intervalMs: effectiveMs(), baseMs: baseMs });
      schedule();
    }

    const p = {
      start(ms) {
        runSeq++;
        baseMs = safeMs(ms);
        on = true;
        fails = 0;
        // lastRun starts at "now", not 0: otherwise resume() sees an infinite
        // gap and fires an unscheduled fetch the first time you tab away and
        // back after starting a poller.
        lastRun = Date.now();
        schedule();
      },
      stop() { runSeq++; on = false; clearTimeout(timer); timer = null; fails = 0; },
      runNow() { if (!isHidden() && !firing) { clearTimeout(timer); fire(); } },
      // Retune without restarting: the elapsed time so far still counts.
      retune(ms) {
        ms = safeMs(ms);
        if (ms === baseMs || !on) { baseMs = ms; return; }
        baseMs = ms;
        const due = lastRun + effectiveMs() - Date.now();
        clearTimeout(timer);
        timer = setTimeout(fire, Math.max(0, due));
      },
      get running() { return on; },
      get fails() { return fails; },
      get intervalMs() { return effectiveMs(); },
      resume() { if (on && Date.now() - lastRun >= effectiveMs()) fire(); }
    };
    pollers.push(p);
    return p;
  };

  WX.stopAllPollers = function () { pollers.forEach(p => p.stop()); };

  // A background window still costs data, so polling pauses there too.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushUsage();
    else pollers.forEach(p => p.resume());
  });
  window.addEventListener('pagehide', flushUsage);

  let midnightTimer = null;
  function scheduleMidnight() {
    clearTimeout(midnightTimer);
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    midnightTimer = setTimeout(() => {
      renderMeter();
      scheduleMidnight();
    }, Math.max(1, next.getTime() - now.getTime() + 50));
  }

  /* ---------- geometry ----------
     Shared because two features need the same maths on the same ellipsoid-free
     approximation: nearest-NEXRAD-site lookup and storm motion. */
  const EARTH_KM = 6371;
  const rad = d => d * Math.PI / 180;

  WX.geo = {
    // Great-circle distance in km.
    distKm(la1, lo1, la2, lo2) {
      const dLat = rad(la2 - la1), dLon = rad(lo2 - lo1);
      const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(rad(la1)) * Math.cos(rad(la2)) * Math.sin(dLon / 2) ** 2;
      return EARTH_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    },
    // Local flat-earth offset in km from a to b, as {x: east, y: north}. Good
    // to a fraction of a percent over the tens of km a storm travels between
    // two radar frames, and it keeps the motion vector maths readable.
    offsetKm(la1, lo1, la2, lo2) {
      return {
        x: EARTH_KM * rad(lo2 - lo1) * Math.cos(rad((la1 + la2) / 2)),
        y: EARTH_KM * rad(la2 - la1)
      };
    },
    // The inverse of offsetKm: where you end up after travelling x km east and
    // y km north. Used to draw a projected storm track to a stated distance.
    movedBy(lat, lon, x, y) {
      return {
        lat: lat + (y / EARTH_KM) * 180 / Math.PI,
        lon: lon + (x / (EARTH_KM * Math.cos(rad(lat)))) * 180 / Math.PI
      };
    },
    COMPASS: ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
              'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'],
    // Compass point for a vector given as east/north components.
    bearingOf(x, y) {
      const deg = (Math.atan2(x, y) * 180 / Math.PI + 360) % 360;
      return WX.geo.COMPASS[Math.round(deg / 22.5) % 16];
    }
  };

  /* ---------- the sun ----------
     Sunrise, sunset and whether it is dark, computed from coordinates and the
     clock. Nothing here touches the network, which is most of why it is worth
     having: this is an app that charges you for a forecast, and "how long is
     there light left" is now a question it answers for nothing.

     The satellite products need it for a different reason. The visible band
     measures reflected sunlight, so after dark it is correctly and completely
     black — and a black picture is indistinguishable from a broken one unless
     something says which it is. The caption can now say so.

     Standard sunrise equation — mean solar noon, the equation of centre, and
     the hour angle at a horizon of -0.833 degrees, which is the geometric
     horizon plus refraction plus the sun's own radius. Good to about a minute,
     far past what anything here does with it. Two limits are real and are
     reported rather than papered over: it knows nothing about local terrain,
     and inside the polar circles the sun may not cross the horizon at all, so
     it names that case instead of inventing a time. */
  const SUN_HORIZON_DEG = -0.833;
  const J2000 = 2451545.0;
  const MS_PER_DAY = 86400000;
  const UNIX_EPOCH_JD = 2440587.5;

  function julianOf(ms) { return ms / MS_PER_DAY + UNIX_EPOCH_JD; }
  function unixSecondsOf(julian) { return Math.round((julian - UNIX_EPOCH_JD) * 86400); }

  function solarDay(lat, lon, atMs) {
    /* Julian day numbers are anchored at noon UT, so the whole-day count `n`
       already puts us at 12:00 UT and the longitude term is what carries us
       from there to *local* solar noon: six and a half hours later in
       Oklahoma, ten earlier in Sydney. That makes the term -lon/360 with the
       ordinary east-positive longitude this app uses everywhere else. Getting
       its sign backwards does not fail loudly — it returns a sunrise and a
       sunset from opposite halves of the day, which read as plausible times
       until you notice sunset comes first.

       Round rather than ceil so the solar day picked is the one whose noon is
       nearest: at 23:00 local that is tomorrow, which is what makes a plain
       "is now between sunrise and sunset" test correct at every hour rather
       than only in the afternoon. */
    const noonOffset = 0.0009 - lon / 360;
    // Pick the whole day whose mean solar noon is nearest to `atMs`, then
    // build that noon from the identical offset. Writing the offset once is
    // the point: when the two were spelled out separately the day-picking copy
    // carried the opposite sign, which put every afternoon on the following
    // solar day and reported a sunlit 1pm as night.
    const n = Math.round(julianOf(atMs) - J2000 - noonOffset);
    const meanNoon = n + noonOffset;
    const M = (357.5291 + 0.98560028 * meanNoon) % 360;
    const Mr = rad(M);
    const C = 1.9148 * Math.sin(Mr) + 0.02 * Math.sin(2 * Mr) + 0.0003 * Math.sin(3 * Mr);
    const lambda = rad((M + C + 180 + 102.9372) % 360);
    const transit = J2000 + meanNoon + 0.0053 * Math.sin(Mr) - 0.0069 * Math.sin(2 * lambda);
    const decl = Math.asin(Math.sin(lambda) * Math.sin(rad(23.4397)));
    const cosOmega = (Math.sin(rad(SUN_HORIZON_DEG)) - Math.sin(rad(lat)) * Math.sin(decl)) /
      (Math.cos(rad(lat)) * Math.cos(decl));
    return { transit: transit, cosOmega: cosOmega };
  }

  WX.sun = {
    /* {state, sunrise, sunset} with epoch seconds, or nulls when the sun does
       not rise or set on this day at this latitude. `state` is the answer to
       "is it light there now" and is always meaningful, which is why callers
       should read it rather than comparing the two times themselves. */
    times(lat, lon, at) {
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      const nowMs = at == null ? Date.now() : Number(at);
      if (!Number.isFinite(nowMs)) return null;
      const day = solarDay(lat, lon, nowMs);
      if (!Number.isFinite(day.transit) || !Number.isFinite(day.cosOmega)) return null;
      if (day.cosOmega < -1) {
        return { state: 'polar-day', sunrise: null, sunset: null, transit: unixSecondsOf(day.transit) };
      }
      if (day.cosOmega > 1) {
        return { state: 'polar-night', sunrise: null, sunset: null, transit: unixSecondsOf(day.transit) };
      }
      const omega = Math.acos(day.cosOmega) * 180 / Math.PI;
      const rise = day.transit - omega / 360;
      const set = day.transit + omega / 360;
      const nowJd = julianOf(nowMs);
      const night = nowJd < rise || nowJd > set;

      /* `sunrise` and `sunset` describe the solar day nearest to `at`, which
         is what a "today" readout wants. In the evening, though, that day's
         sunrise is already fifteen hours behind you: nearest-noon rounding
         cannot reach tomorrow's from 10pm, and a caller subtracting it from
         the clock gets a negative wait and prints nothing useful at exactly
         the hour someone asks how long until light. So resolve the *next*
         sunrise separately, from half a day ahead, and let the caller use
         whichever of the two it actually means. */
      let nextSunrise = unixSecondsOf(rise);
      if (night && nowJd > rise) {
        const ahead = solarDay(lat, lon, nowMs + MS_PER_DAY / 2);
        if (Number.isFinite(ahead.cosOmega) && Math.abs(ahead.cosOmega) <= 1) {
          const aheadOmega = Math.acos(ahead.cosOmega) * 180 / Math.PI;
          nextSunrise = unixSecondsOf(ahead.transit - aheadOmega / 360);
        }
      }

      return {
        state: night ? 'night' : 'day',
        sunrise: unixSecondsOf(rise),
        sunset: unixSecondsOf(set),
        nextSunrise: nextSunrise,
        transit: unixSecondsOf(day.transit)
      };
    },

    // Unknown coordinates are not darkness. Callers use this to add an
    // explanation, and an explanation invented from a missing location is
    // worse than none, so the honest answer to "no idea" is false.
    isDark(lat, lon, at) {
      const t = WX.sun.times(lat, lon, at);
      return !!t && (t.state === 'night' || t.state === 'polar-night');
    }
  };

  /* ---------- boot ---------- */
  WX.initCore = function () {
    WX.$('dataResetBtn').onclick = WX.resetData;
    WX.$('dataClearBtn').onclick = () => {
      const result = WX.data.clearHistory();
      const note = WX.$('capNote');
      if (!result.ok) {
        if (note) {
          note.className = 'note alarm';
          note.textContent = 'Could not clear stored totals — browser storage failed; ' +
            'the existing totals and data-cap state are unchanged.';
        }
      } else if (WX.toast) {
        WX.toast('stored daily and monthly totals cleared');
      } else if (result.transition !== 'uncap' && note) {
        // Core-only harnesses do not install the toast helper. Never use this
        // fallback when clearing the totals emitted data:uncap: that event owns
        // the more important "polling resumed" status on this surface.
        note.className = 'note';
        note.textContent = 'Stored daily and monthly totals cleared.';
      }
      return result;
    };

    const cap = WX.$('dataCap'), scope = WX.$('dataCapScope');
    syncCapControls();
    const applyCap = () => WX.data.setCap(parseInt(cap.value, 10) || 0, scope.value);
    cap.onchange = applyCap;
    scope.onchange = applyCap;

    const measure = WX.$('measureToggle');
    measure.checked = measuring;
    measure.onchange = e => {
      WX.data.setMeasuring(e.target.checked);
      renderMeasured();
    };
    WX.on('tiles:measured', renderMeasured);
    renderMeasured();

    renderMeter();
    requestUsageCompaction();
    scheduleMidnight();
    watchResourceTraffic();
    WX.setConn('good', 'ready');
    WX.emit('data:ready', { capHit: capHit });
  };

  /* ---------- metered connection ----------
     One switch for whether the owner is counting bytes right now. Unmetered
     is the default (owner's call): the view gates stop asking, prices drop off
     the buttons, and setting a location loads alerts, conditions and radar
     straight away (ui.js). Metered is the app as documented in §2: pan/zoom
     gates ask before a wide view, buttons quote their price, and nothing loads
     until it is asked for. The meter counts everything either way, and an
     explicit cap still wins — a cap is the user asking to be stopped, which
     outranks "don't ask me". */
  let metered = WX.store.bool('metered', false);
  WX.metered = {
    get on() { return metered; },
    set(on) {
      metered = on !== false;
      WX.store.set('metered', metered);
      if (document.body) document.body.classList.toggle('unmetered', !metered);
      WX.emit('metered', { on: metered });
      return metered;
    },
    // A price suffix for a button label, or nothing on an unmetered line.
    tag(text) { return metered ? text : ''; }
  };
  if (document.body) document.body.classList.toggle('unmetered', !metered);

  WX.test = WX.test || {};
  WX.test.rollUsage = (value, date) => rolled(Object.assign({}, value), date);
  WX.test.capTransition = capTransition;
  WX.test.accountingCharge = accountingCharge;
  WX.test.tileBytesFor = tileBytesFor;
  WX.test.tileMeasureKeyFor = measureKeyFor;
  WX.test.sanitizeMeasured = sanitizeMeasured;
  WX.test.sanitizeUsage = sanitizeUsage;
  WX.test.sourceKeyFor = url => sourceFor(url).key;
  WX.test.probeCharge = probeCharge;

  function renderMeasured() {
    const el = WX.$('measureNote');
    if (!el) return;
    const summary = WX.data.measuredSummary();
    el.textContent = summary
      ? 'measured: ' + summary + ' — each probe was charged to the totals as an estimate'
      : (WX.data.measuring
        ? 'waiting for tiles to sample — each probe is charged to the totals as an estimate'
        : 'off: tiles are counted from built-in averages');
  }

})(window.WX);
