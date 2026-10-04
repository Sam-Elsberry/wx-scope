/* gazetteer.js — offline city/ZIP search index, built once from the US
   Census Bureau's 2024 Gazetteer files plus a Population Estimates Program
   (PEP) population join (scripts/build-gazetteer.py).

   Two independent datasets, each a priced, user-confirmed, one-time download:
     data/gazetteer-places-2024.txt  — city/place names + population, needed
                                        for name queries and for mapview.js's
                                        offline town labels (issue #19)
     data/gazetteer-zips-2024.txt    — ZIP code tabulation areas, only needed
                                        for a bare 5-digit query

   Neither file is part of the offline app shell (see sw.js SHELL): it would
   blow OFFLINE_SHELL_BYTES for a feature most sessions never touch. Instead,
   the first search or map view that needs a dataset shows its cost and a
   Download button (location.js, mapview.js); nothing here ever fetches
   without that explicit confirm. A successful download is kept in its own
   Cache Storage entry (`wx-gazetteer-2024`, not `wx-shell-*`) so later
   sessions read local — and both features share one download, so a session
   that has already searched a city never has to download again to see labels
   (or vice versa). */
(function (WX) {
  'use strict';

  // Exact byte sizes of the committed data files. tests/gazetteer-search.test.js
  // asserts these equal fs.statSync(...).size, so a rebuilt file with a stale
  // constant fails CI instead of silently mis-quoting the cost.
  const PLACES_BYTES = 955200;
  const ZIPS_BYTES = 648729;

  const DATASETS = {
    places: { path: 'data/gazetteer-places-2024.txt', bytes: PLACES_BYTES,
      header: '# US Census Bureau 2024 Gazetteer (public domain): places' },
    zips: { path: 'data/gazetteer-zips-2024.txt', bytes: ZIPS_BYTES,
      header: '# US Census Bureau 2024 Gazetteer (public domain): ZIP code tabulation areas' }
  };

  const CACHE_NAME = 'wx-gazetteer-2024';
  const MAX_RESULTS = 5;

  // { places: [{name, normalized, usps, lat, lon}], zips: [{zip, lat, lon}] }
  const parsed = { places: null, zips: null };

  function available() {
    return typeof location !== 'undefined' && location.protocol !== 'file:';
  }

  function ready(kind) {
    return Array.isArray(parsed[kind]);
  }

  function dataUrl(kind) {
    return new URL(DATASETS[kind].path, location.href).href;
  }

  // Registered once, at load time, so a same-origin fetch of the data
  // directory is attributed to its own DATA-panel row rather than "shell".
  if (available() && WX.registerApiPath) {
    try {
      WX.registerApiPath(new URL('data/', location.href).href, 'gazetteer');
    } catch (e) { /* non-fatal: worst case it is attributed to "other" */ }
  }

  function stripDiacritics(value) {
    try { return value.normalize('NFD').replace(/[̀-ͯ]/g, ''); }
    catch (e) { return value; }
  }

  function normalizeName(value) {
    return stripDiacritics(String(value))
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function parsePlaces(text) {
    const lines = text.split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || line.charCodeAt(0) === 0x23 /* '#' */) continue;
      const parts = line.split('\t');
      if (parts.length < 4) continue;
      const name = parts[0], usps = parts[1];
      const lat = Number(parts[2]) / 1000, lon = Number(parts[3]) / 1000;
      if (!name || !usps || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      // The 5th column (population, #19) is optional: older fixtures and any
      // row the Census PEP program does not estimate (mainly CDPs) omit it.
      const rawPop = parts.length > 4 ? parts[4] : '';
      const pop = rawPop && /^\d+$/.test(rawPop) ? parseInt(rawPop, 10) : null;
      out.push({ name: name, normalized: normalizeName(name), usps: usps, lat: lat, lon: lon, pop: pop });
    }
    return out;
  }

  function parseZips(text) {
    const lines = text.split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line || line.charCodeAt(0) === 0x23) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const zip = parts[0];
      const lat = Number(parts[1]) / 1000, lon = Number(parts[2]) / 1000;
      if (!/^\d{5}$/.test(zip) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      out.push({ zip: zip, lat: lat, lon: lon });
    }
    return out;
  }

  function parse(kind, text) {
    parsed[kind] = kind === 'places' ? parsePlaces(text) : parseZips(text);
    return true;
  }

  // Cache Storage is unavailable on file:// and in some private modes. Every
  // call here is guarded: failure just means "not stored", never an error.
  async function cacheGet(kind) {
    if (typeof caches === 'undefined') return null;
    try {
      const cache = await caches.open(CACHE_NAME);
      const res = await cache.match(dataUrl(kind));
      return res ? await res.text() : null;
    } catch (e) { return null; }
  }

  async function cachePut(kind, text) {
    if (typeof caches === 'undefined') return false;
    try {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(dataUrl(kind), new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
      return true;
    } catch (e) { return false; }
  }

  // Free: reads only from this origin's own Cache Storage, no network. Safe
  // to call on every search attempt before deciding whether a paid download
  // is needed.
  async function loadFromCache(kind) {
    if (ready(kind)) return true;
    if (!available()) return false;
    const text = await cacheGet(kind);
    if (typeof text !== 'string' || !text) return false;
    parse(kind, text);
    return true;
  }

  // Paid: only called after location.js has shown the cost and the user
  // pressed Download. Refuses outright at the data cap, the same way the
  // offline-shell save button refuses rather than silently fetching anyway
  // (see js/ui.js reconcileOfflineControl / WX.data.capHit).
  // One shared fetch per kind (#48): concurrent callers (map-labels button,
  // search prompt) get the same promise instead of buying the file twice.
  const inFlight = new Map();
  function downloading(kind) { return inFlight.has(kind); }
  function download(kind) {
    if (inFlight.has(kind)) return inFlight.get(kind);
    const p = downloadOnce(kind);
    inFlight.set(kind, p);
    const clear = () => { if (inFlight.get(kind) === p) inFlight.delete(kind); };
    p.then(clear, clear);
    return p;
  }

  async function downloadOnce(kind) {
    if (!available()) return { ok: false, error: 'unavailable' };
    if (ready(kind)) return { ok: true };
    if (WX.data && WX.data.capHit) return { ok: false, capBlocked: true };
    try {
      const res = await WX.trackedFetch(dataUrl(kind), { idleTimeoutMs: 15000 }); // headers: 12 s; body: 15 s without progress (#49)
      if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
      const text = await res.text();
      if (!text || text.indexOf(DATASETS[kind].header) !== 0) {
        return { ok: false, error: 'malformed response' };
      }
      parse(kind, text);
      await cachePut(kind, text);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e && e.message || 'request failed' };
    }
  }

  const STATES = new Set(['AK','AL','AR','AZ','CA','CO','CT','DC','DE','FL','GA','HI','IA','ID','IL',
    'IN','KS','KY','LA','MA','MD','ME','MI','MN','MO','MS','MT','NC','ND','NE','NH','NJ','NM','NV',
    'NY','OH','OK','OR','PA','PR','RI','SC','SD','TN','TX','UT','VA','VT','WA','WI','WV','WY']);

  // Full state names, accepted after a comma ("Portland, Oregon").
  const STATE_NAMES = {
    'alabama':'AL','alaska':'AK','arizona':'AZ','arkansas':'AR','california':'CA','colorado':'CO',
    'connecticut':'CT','delaware':'DE','district of columbia':'DC','florida':'FL','georgia':'GA',
    'hawaii':'HI','idaho':'ID','illinois':'IL','indiana':'IN','iowa':'IA','kansas':'KS','kentucky':'KY',
    'louisiana':'LA','maine':'ME','maryland':'MD','massachusetts':'MA','michigan':'MI','minnesota':'MN',
    'mississippi':'MS','missouri':'MO','montana':'MT','nebraska':'NE','nevada':'NV','new hampshire':'NH',
    'new jersey':'NJ','new mexico':'NM','new york':'NY','north carolina':'NC','north dakota':'ND',
    'ohio':'OH','oklahoma':'OK','oregon':'OR','pennsylvania':'PA','puerto rico':'PR','rhode island':'RI',
    'south carolina':'SC','south dakota':'SD','tennessee':'TN','texas':'TX','utah':'UT','vermont':'VT',
    'virginia':'VA','washington':'WA','west virginia':'WV','wisconsin':'WI','wyoming':'WY'
  };

  function parseQuery(q) {
    let city = q, state = null;
    const commaIndex = q.indexOf(',');
    if (commaIndex >= 0) {
      city = q.slice(0, commaIndex);
      state = q.slice(commaIndex + 1).trim().toUpperCase();
      if (!STATES.has(state)) state = STATE_NAMES[normalizeName(state)] || state;
    } else {
      const words = q.trim().split(/\s+/);
      if (words.length > 1) {
        const last = words[words.length - 1].toUpperCase();
        if (STATES.has(last)) {
          state = last;
          city = words.slice(0, -1).join(' ');
        }
      }
    }
    if (state && !STATES.has(state)) state = null;
    return { city: normalizeName(city), state: state };
  }

  function isZipQuery(q) {
    return /^\d{5}$/.test(q.trim());
  }

  // Result shape matches location.js's existing Nominatim result objects
  // ({display_name, lat, lon}) exactly, so the same renderResults()/apply()
  // path handles both — identical keyboard and screen-reader behaviour.
  function search(rawQuery) {
    const q = String(rawQuery || '').trim();
    if (!q) return [];
    if (isZipQuery(q)) {
      if (!ready('zips')) return [];
      const hit = parsed.zips.find(z => z.zip === q);
      return hit ? [{ display_name: 'ZIP ' + hit.zip, lat: hit.lat, lon: hit.lon }] : [];
    }
    if (!ready('places')) return [];
    const { city, state } = parseQuery(q);
    if (!city) return [];
    const pool = state ? parsed.places.filter(p => p.usps === state) : parsed.places;
    // Rank at query time (#47): exact before prefix, then population
    // descending (no estimate last), then file order. Keeps only the best
    // MAX_RESULTS by insertion, so a one-letter query never sorts thousands.
    const best = [];
    const better = (a, b) => a.tier !== b.tier ? a.tier < b.tier
      : (a.pop === b.pop ? false : a.pop > b.pop);
    for (const p of pool) {
      let tier;
      if (p.normalized === city) tier = 0;
      else if (p.normalized.indexOf(city) === 0) tier = 1;
      else continue;
      const cand = { tier: tier, pop: typeof p.pop === 'number' ? p.pop : -1, p: p };
      if (best.length >= MAX_RESULTS && !better(cand, best[best.length - 1])) continue;
      let i = best.length;
      while (i > 0 && better(cand, best[i - 1])) i--;
      best.splice(i, 0, cand);
      if (best.length > MAX_RESULTS) best.pop();
    }
    const combined = best.map(c => c.p);
    return combined.map(p => ({ display_name: p.name + ', ' + p.usps, lat: p.lat, lon: p.lon }));
  }

  // Synchronous, no fetch: every place already parsed into memory (from a
  // prior loadFromCache()/download()) whose point falls in the given bounds
  // and whose population exceeds minPop. Returns null, not [], when the
  // places dataset is not loaded — a caller must tell "no towns here" apart
  // from "nothing to search yet" (mapview.js's download prompt depends on it).
  // Places with no PEP estimate (`pop === null`) never pass a minPop > 0 filter.
  function placesIn(south, west, north, east, minPop) {
    if (!ready('places')) return null;
    const min = Number(minPop) || 0;
    const out = [];
    for (const p of parsed.places) {
      if (p.lat < south || p.lat > north || p.lon < west || p.lon > east) continue;
      if (typeof p.pop !== 'number' || p.pop <= min) continue;
      out.push({ name: p.name, st: p.usps, lat: p.lat, lon: p.lon, pop: p.pop });
    }
    return out;
  }

  WX.gazetteer = {
    PLACES_BYTES: PLACES_BYTES,
    ZIPS_BYTES: ZIPS_BYTES,
    MAX_RESULTS: MAX_RESULTS,
    available: available,
    ready: ready,
    isZipQuery: isZipQuery,
    kindFor(q) { return isZipQuery(q) ? 'zips' : 'places'; },
    loadFromCache: loadFromCache,
    download: download,
    downloading: downloading,
    search: search,
    placesIn: placesIn
  };

  WX.test = WX.test || {};
  WX.test.gazetteerParse = { parsePlaces: parsePlaces, parseZips: parseZips, normalizeName: normalizeName };

})(window.WX);
