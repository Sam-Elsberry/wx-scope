/* location.js — four ways to say where you are: search an address, click the
   map, use GPS, or type coordinates.

   Emits 'location' whenever it changes; alerts/map/radar all listen rather
   than being called directly from here. */

(function (WX) {
  'use strict';

  const $ = WX.$;
  // Price suffix for a button label; empty on an unmetered connection.

  const priceTag = s => (WX.metered ? WX.metered.tag(s) : s);

  // Direct browser traffic cannot enforce Nominatim's aggregate request limit
  // across every tab and user of a deployment. Geocoding is therefore disabled
  // by default and the public endpoint is never called directly. A served build
  // may explicitly configure a same-origin proxy that identifies this app,
  // caches repeats and globally rate-limits upstream requests.
  const PUBLIC_NOMINATIM = 'https://nominatim.openstreetmap.org';
  function resolveGeocoderEndpoint(value) {
    value = typeof value === 'string' ? value.trim() : '';
    if (!value) return null;
    try {
      const endpoint = new URL(value, location.href);
      if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') return null;
      if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return null;
      // A root proxy would turn the request into `/search` or `/reverse`, but
      // core deliberately refuses to register `/` as an API prefix. Accepting
      // it here would mislabel those responses as shell traffic and allow the
      // fetch/timing reporters to charge them twice.
      if (endpoint.pathname === '/') return null;
      const clean = endpoint.href.replace(/\/$/, '');
      if (endpoint.origin === PUBLIC_NOMINATIM) return null;
      // Configured proxies are same-origin in served builds, matching the
      // shipped `connect-src 'self'` policy without widening it to a persisted
      // arbitrary host. A reverse proxy may expose any local path it chooses.
      if (location.protocol === 'http:' || location.protocol === 'https:') {
        return endpoint.origin === location.origin ? clean : null;
      }
      // file:// has no response CSP or same-origin proxy path; retain its
      // existing portable-build escape hatch for an identifying HTTPS proxy.
      return endpoint.protocol === 'https:' ? clean : null;
    } catch (_) {
      return null;
    }
  }
  const NOMINATIM = resolveGeocoderEndpoint(window.WX_NOMINATIM_ENDPOINT ||
    WX.store.get('geocoderEndpoint', null));
  // A same-origin proxy's responses are geocoder traffic, not application
  // shell. Registering the path stops the meter charging the transfer twice —
  // once through the fetch wrapper and again from Resource Timing — and puts
  // the spend under Nominatim in the per-source breakdown where it belongs.
  if (NOMINATIM && WX.registerApiPath) {
    WX.registerApiPath(NOMINATIM, 'nominatim');
  }
  const SEARCH_MIN_INTERVAL_MS = 1200;
  const SEARCH_TIMEOUT_MS = 12000;
  const MAX_RESULTS = 5;
  const MAX_SAVED = 8;
  const MAX_SAVED_NAME_LENGTH = 160;
  const MAX_GEOCODER_TEXT_LENGTH = 1000;
  const LOCATION_SOURCES = ['manual', 'gps', 'saved', 'search', 'map pin'];

  const GEOCODE_CACHE_MAX = 60;
  let lastGeocode = 0;
  let geocodeQueue = Promise.resolve();
  let searchSeq = 0;
  let reverseSeq = 0;
  let gpsSeq = 0;
  let activeSearch = null;
  let activeReverse = null;
  let picking = false;
  let placeName = null;

  function geocoderAllowed() {
    return !!NOMINATIM;
  }

  // City/ZIP search works from the offline Census Gazetteer index (js/gazetteer.js)
  // even with no proxy configured; only street-address search and reverse naming
  // need one. file:// has no data files to fetch, so it falls back to the old
  // proxy-only behaviour.
  function localSearchAllowed() {
    return !!(WX.gazetteer && WX.gazetteer.available());
  }

  function searchAllowed() {
    return geocoderAllowed() || localSearchAllowed();
  }

  function geocoderUnavailableText(action) {
    return action + ' is unavailable here (no proxy).';
  }

  function cacheRead(key) {
    const cache = WX.store.get('geocodeCache', []);
    const hit = Array.isArray(cache) && cache.find(x => x && typeof x === 'object' &&
      !Array.isArray(x) && x.key === key);
    return hit ? hit.value : undefined;
  }

  function cacheDelete(key) {
    const cache = WX.store.get('geocodeCache', []);
    if (!Array.isArray(cache)) { WX.store.del('geocodeCache'); return; }
    WX.store.set('geocodeCache', cache.filter(x => x && typeof x === 'object' &&
      !Array.isArray(x) && typeof x.key === 'string' && x.key !== key).slice(0, GEOCODE_CACHE_MAX));
  }

  function cacheWrite(key, value) {
    let cache = WX.store.get('geocodeCache', []);
    if (!Array.isArray(cache)) cache = [];
    cache = cache.filter(x => x && typeof x === 'object' && !Array.isArray(x) &&
      typeof x.key === 'string' && x.key !== key);
    cache.unshift({ key: key, value: value });
    WX.store.set('geocodeCache', cache.slice(0, GEOCODE_CACHE_MAX));
  }

  function queuedGeocode(path, isCurrent, signal) {
    const run = async () => {
      const wait = SEARCH_MIN_INTERVAL_MS - (Date.now() - lastGeocode);
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      if ((signal && signal.aborted) || (isCurrent && !isCurrent())) {
        throw new DOMException('superseded', 'AbortError');
      }
      lastGeocode = Date.now();
      return WX.quietFetch(NOMINATIM + path, { timeoutMs: SEARCH_TIMEOUT_MS, signal: signal });
    };
    const request = geocodeQueue.then(run, run);
    geocodeQueue = request.then(() => undefined, () => undefined);
    return request;
  }

  /* ---------- apply ---------- */
  function normaliseLongitude(value) {
    value = Number(value);
    return Number.isFinite(value) ? ((value + 180) % 360 + 360) % 360 - 180 : NaN;
  }

  // One plain-decimal pattern for typed boxes and share links: no hex, exponent or binary.
  const DECIMAL = /^[+-]?(\d{1,3}(\.\d{1,10})?|\.\d{1,10})$/;
  function coordinateInput(value) {
    value = String(value).trim();
    return DECIMAL.test(value) ? Number(value) : NaN;
  }

  function cancelSearch() {
    searchSeq++;
    if (activeSearch && activeSearch.controller) activeSearch.controller.abort();
    activeSearch = null;
    setSearchResultsOpen(false);
    $('searchBtn').disabled = !searchAllowed();
  }

  function setSearchResultsOpen(open) {
    $('searchResults').hidden = !open;
    $('searchBtn').setAttribute('aria-expanded', String(!!open));
  }

  function cancelReverse() {
    reverseSeq++;
    if (activeReverse && activeReverse.controller) activeReverse.controller.abort();
    activeReverse = null;
  }

  function apply(la, lo, source, opts) {
    opts = opts || {};
    la = Number(la);
    lo = normaliseLongitude(lo);
    if (!valid(la, lo)) {
      $('locText').textContent = 'Invalid coordinates — lat -90..90, lon -180..180.';
      return false;
    }
    source = locationSource(source);
    // An explicit location choice supersedes both queued and in-flight search.
    // Abort the request where possible and always invalidate its continuation,
    // dismiss its results and release the button before publishing the choice.
    cancelSearch();
    // Reverse naming is paid work too. Moving makes its result irrelevant, so
    // stop the body instead of merely discarding it after it finishes.
    cancelReverse();
    if (picking) setPicking(false);
    // A successful explicit choice owns the location. A GPS request already
    // in flight must not replace it when its callback eventually arrives.
    if (source !== 'gps') gpsSeq++;
    // Choosing the place already selected is not a move (#51): every
    // `location` listener treats the event as "new place, forget everything",
    // which would wipe a live alert list for a point that did not change.
    const same = Number.isFinite(WX.state.lat) && Number.isFinite(WX.state.lon) &&
      WX.state.lat === la && WX.state.lon === lo;
    // The checked/not-checked wording describes real state this call does not
    // change when the place is the same, so keep what was already shown.
    const wasUnchecked = /weather not checked\.$/.test($('locText').textContent || '');
    WX.state.lat = la;
    WX.state.lon = lo;
    placeName = locationName(opts.name);

    const coords = la.toFixed(3) + ', ' + lo.toFixed(3);
    $('coordsLabel').textContent = placeName ? placeName + '  ·  ' + coords : coords;
    $('coordsLabel').title = coords;
    $('locSourceTag').textContent = source;
    // Unmetered, ui.js loads the weather straight away, so don't claim otherwise.
    $('locText').textContent = (placeName || 'Location set') +
      ((same ? !wasUnchecked : WX.metered && !WX.metered.on) ? '.' : ' · weather not checked.');
    ['latIn','lonIn'].forEach(id => $(id).setAttribute('aria-invalid', 'false'));
    $('nameLocBtn').hidden = !!placeName || !geocoderAllowed();
    $('nameLocBtn').disabled = !geocoderAllowed();
    $('latIn').value = la.toFixed(4);
    $('lonIn').value = lo.toFixed(4);

    if (opts.persist !== false) {
      WX.store.set('location', { lat: la, lon: lo, source: source, name: placeName });
    }
    if (same) {
      // Label and persisted record are updated above; just bring the map back
      // to the place without resetting any module's data.
      const m = WX.mapview && WX.mapview.map;
      if (m) m.setView([la, lo], m.getZoom());
      else if (WX.mapview && typeof WX.mapview.ensure === 'function') {
        // mapview's `location` listener would have created the map here.
        const opened = WX.mapview.ensure();
        if (opened && WX.store.get('townLabels', false) === true &&
            typeof WX.mapview.setLabelsEnabled === 'function') WX.mapview.setLabelsEnabled(true);
      }
      refreshShareButton();
    } else {
      WX.emit('location', { lat: la, lon: lo, source: source, name: placeName });
    }

    // Naming is deliberately separate. Sending precise coordinates to a third
    // party is never an automatic consequence of GPS, a pin, restore, or typing.
    return true;
  }

  function valid(la, lo) {
    return Number.isFinite(la) && Number.isFinite(lo) &&
      la >= -90 && la <= 90 && lo >= -180 && lo <= 180;
  }

  function locationName(value) {
    if (typeof value !== 'string') return null;
    const name = value.trim();
    return name && name.length <= MAX_SAVED_NAME_LENGTH ? name : null;
  }

  function locationSource(value) {
    return LOCATION_SOURCES.indexOf(value) >= 0 ? value : 'saved';
  }

  function storedLocation(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        typeof value.lat !== 'number' || typeof value.lon !== 'number' ||
        !valid(value.lat, value.lon)) return null;
    return {
      lat: value.lat,
      lon: normaliseLongitude(value.lon),
      source: locationSource(value.source),
      name: locationName(value.name)
    };
  }

  function coordinateField(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    if (typeof value !== 'string' || !value.trim()) return NaN;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  function geocoderText(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed && trimmed.length <= MAX_GEOCODER_TEXT_LENGTH ? trimmed : null;
  }

  function searchPayload(value) {
    if (!Array.isArray(value) || value.length > MAX_RESULTS) return null;
    const normalized = [];
    for (const item of value) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const displayName = geocoderText(item.display_name);
      const lat = coordinateField(item.lat), lon = coordinateField(item.lon);
      if (!displayName || !valid(lat, lon)) return null;
      normalized.push({ display_name: displayName, lat: lat, lon: lon });
    }
    return normalized;
  }

  function reverseLabel(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.v === 1) return geocoderText(value.label);
    if (value.address != null && (typeof value.address !== 'object' || Array.isArray(value.address))) return null;
    const address = value.address || {};
    const firstText = values => {
      for (const candidate of values) {
        const text = geocoderText(candidate);
        if (text) return text;
      }
      return null;
    };
    const local = firstText([address.city, address.town, address.village, address.hamlet,
      address.county, value.name]);
    const region = firstText([address.state, address.region, address.country]);
    const label = [local, region].filter(Boolean).join(', ');
    return geocoderText(label);
  }

  /* ---------- reverse lookup ----------
     ~1KB, and it turns "32.780, -96.800" into somewhere you recognise. Failure
     is silent: the coordinates are the real answer, the name is a courtesy. */
  async function reverseLookup(la, lo) {
    if (!geocoderAllowed()) {
      $('locText').textContent = geocoderUnavailableText('Naming');
      return;
    }
    // A second naming attempt supersedes the first just as a new search does.
    // Abort before publishing the replacement controller so no overwritten
    // request can keep consuming a response body.
    cancelReverse();
    const seq = reverseSeq;
    const controller = new AbortController();
    activeReverse = { seq: seq, controller: controller };
    const key = 'r:' + la.toFixed(2) + ',' + lo.toFixed(2);
    const isCurrent = () => seq === reverseSeq &&
      WX.state.lat === la && WX.state.lon === lo;
    try {
      let data = cacheRead(key);
      let label = data !== undefined ? reverseLabel(data) : null;
      if (data !== undefined && !label) {
        // Old or corrupt cache entries must not strand the UI at "Naming…"
        // forever. Evict them and make one authoritative retry.
        cacheDelete(key);
        data = undefined;
      }
      if (!label) {
        $('nameLocBtn').disabled = true;
        $('locText').textContent = 'Naming this location…';
        const res = await queuedGeocode('/reverse?format=jsonv2&zoom=10&lat=' +
          la.toFixed(2) + '&lon=' + lo.toFixed(2),
          isCurrent, controller.signal);
        if (!isCurrent() || controller.signal.aborted) return;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        data = await res.json();
        if (!isCurrent() || controller.signal.aborted) return;
        label = reverseLabel(data);
        if (!label) throw new Error('malformed response');
        cacheWrite(key, { v: 1, label: label });
      }
      if (!isCurrent()) return;
      // Guard against a slow reply landing after the user has moved on.
      placeName = label;
      $('coordsLabel').textContent = label + '  ·  ' + la.toFixed(3) + ', ' + lo.toFixed(3);
      $('locText').textContent = label;
      const saved = WX.store.get('location', null);
      if (saved && typeof saved === 'object' && !Array.isArray(saved) &&
          typeof saved.lat === 'number' && typeof saved.lon === 'number' &&
          saved.lat === la && normaliseLongitude(saved.lon) === lo) {
        WX.store.set('location', Object.assign({}, saved, { name: label }));
      }
      $('nameLocBtn').hidden = true;
    } catch (e) {
      if (isCurrent()) {
        $('locText').textContent = 'Could not name this location (' + e.message + '). Coordinates are unchanged.';
      }
    } finally {
      if (activeReverse && activeReverse.seq === seq) activeReverse = null;
      if (isCurrent()) $('nameLocBtn').disabled = false;
    }
  }

  /* ---------- forward search ---------- */
  function renderResults(list) {
    const box = $('searchResults');
    // Network and cache paths validate before reaching this renderer. Keep the
    // renderer defensive without silently converting a malformed response to
    // an authoritative "no matches" result.
    list = searchPayload(list) || [];
    if (!list.length) {
      box.innerHTML = '<div class="result"><span>no matches</span></div>';
      setSearchResultsOpen(true);
      return;
    }
    box.innerHTML = list.map((r, i) => {
      const parts = r.display_name.split(',');
      const head = parts.shift().trim();
      return '<button class="result" data-i="' + i + '">' +
        '<b>' + WX.escapeHtml(head) + '</b>' +
        '<span>' + WX.escapeHtml(parts.join(',').trim()) + '</span></button>';
    }).join('');
    setSearchResultsOpen(true);
    box.querySelectorAll('.result').forEach(btn => {
      btn.onclick = () => {
        const r = list[parseInt(btn.dataset.i, 10)];
        const parts = r.display_name.split(',');
        apply(Number(r.lat), Number(r.lon), 'search',
          { name: parts.slice(0, 2).join(',').trim() });
        setSearchResultsOpen(false);
        $('searchIn').value = '';
      };
    });
  }

  function normaliseQuery(value) {
    return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  }

  async function runSearch(q, key, controller) {
    const seq = ++searchSeq;

    $('searchBtn').disabled = true;
    setSearchResultsOpen(false);
    $('locText').innerHTML = '<span class="spin"></span>searching…';
    try {
      let list = cacheRead('s:' + key);
      if (list !== undefined) {
        const normalized = searchPayload(list);
        if (!normalized) {
          cacheDelete('s:' + key);
          list = null;
        } else list = normalized;
      }
      if (!list) {
        const res = await queuedGeocode('/search?format=jsonv2&limit=' + MAX_RESULTS +
          '&q=' + encodeURIComponent(q),
          () => seq === searchSeq && normaliseQuery($('searchIn').value) === key,
          controller.signal);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        list = searchPayload(await res.json());
        if (!list) throw new Error('malformed response');
        cacheWrite('s:' + key, list);
      }
      if (seq !== searchSeq || normaliseQuery($('searchIn').value) !== key) return;
      renderResults(list);
      $('locText').textContent = list.length
        ? list.length + ' place' + (list.length === 1 ? '' : 's') + ' found. Pick a result.'
        : 'No places found.';
    } catch (e) {
      if (seq !== searchSeq || normaliseQuery($('searchIn').value) !== key) return;
      setSearchResultsOpen(false);
      $('locText').textContent = e.name === 'AbortError'
        ? 'Search timed out — OpenStreetMap\'s geocoder is busy, try again.'
        : 'Search failed (' + e.message + ').';
    } finally {
      if (seq === searchSeq) $('searchBtn').disabled = false;
    }
  }

  /* ---------- offline city/ZIP search (js/gazetteer.js) ----------
     Used whenever no Nominatim proxy is configured. City/ZIP lookups come
     from the committed Census Gazetteer index instead of street addresses;
     the first query that needs a dataset not yet downloaded shows its exact
     cost and a Download button in the same results area — nothing is fetched
     before that press. Results are shaped exactly like Nominatim's
     ({display_name, lat, lon}), so renderResults() and its click handler
     (which already applies with source 'search') are reused unchanged. */
  function renderDownloadPrompt(kind, bytes, onDownload) {
    const box = $('searchResults');
    const what = kind === 'zips' ? 'ZIP code' : 'city places';
    box.innerHTML = '<p class="note">' +
      WX.escapeHtml((kind === 'zips' ? 'ZIP' : 'City') + ' search needs a one-time download of the US ' +
        what + ' index (≈ ' + WX.fmtBytes(bytes) + ').') +
      '</p><button class="btn xs gaz-download" type="button">Download</button>';
    setSearchResultsOpen(true);
    const btn = box.querySelector('.gaz-download');
    if (btn) btn.onclick = onDownload;
  }

  function finishLocalSearch(q, isCurrent) {
    const list = WX.gazetteer.search(q);
    if (!isCurrent()) return;
    renderResults(list);
    $('locText').textContent = list.length
      ? list.length + ' place' + (list.length === 1 ? '' : 's') + ' found. Pick a result.'
      : 'No places found.';
  }

  async function runLocalSearch(q, key) {
    const seq = ++searchSeq;
    const isCurrent = () => seq === searchSeq && normaliseQuery($('searchIn').value) === key;

    $('searchBtn').disabled = true;
    setSearchResultsOpen(false);
    $('locText').innerHTML = '<span class="spin"></span>searching…';
    try {
      const kind = WX.gazetteer.kindFor(q);
      if (!WX.gazetteer.ready(kind)) {
        // Reading this app's own Cache Storage is free (no network); only a
        // miss needs the priced Download confirmation.
        const cached = await WX.gazetteer.loadFromCache(kind);
        if (!isCurrent()) return;
        if (!cached) {
          $('locText').textContent = 'Local search index not downloaded yet.';
          renderDownloadPrompt(kind, kind === 'zips' ? WX.gazetteer.ZIPS_BYTES : WX.gazetteer.PLACES_BYTES,
            async () => {
              if (!isCurrent()) return;
              const btn = $('searchResults').querySelector('.gaz-download');
              if (btn) { btn.disabled = true; btn.textContent = 'Downloading…'; }
              const result = await WX.gazetteer.download(kind);
              if (!isCurrent()) return;
              if (!result.ok) {
                setSearchResultsOpen(false);
                $('locText').textContent = result.capBlocked
                  ? 'Data cap reached. This download is unavailable until the cap resets.'
                  : 'Download failed (' + (result.error || 'unknown error') + ').';
                return;
              }
              finishLocalSearch(q, isCurrent);
            });
          return;
        }
      }
      finishLocalSearch(q, isCurrent);
    } finally {
      if (seq === searchSeq) $('searchBtn').disabled = false;
    }
  }

  function localSearch(q) {
    if (!localSearchAllowed()) {
      $('locText').textContent = geocoderAllowed()
        ? geocoderUnavailableText('Search')
        : 'City search needs the app launched with run.cmd or serve.py, not opened as a file. ' +
          'Use device location or coordinates.';
      return;
    }
    const key = normaliseQuery(q);
    if (activeSearch && activeSearch.key === key) return activeSearch.promise;
    if (activeSearch && activeSearch.controller) activeSearch.controller.abort();
    const promise = runLocalSearch(q, key);
    activeSearch = { key: key, promise: promise, controller: null };
    promise.then(clear, clear);
    return promise;

    function clear() {
      if (activeSearch && activeSearch.promise === promise) activeSearch = null;
    }
  }

  function search() {
    const q = $('searchIn').value.trim();
    if (q.length < 3) { $('locText').textContent = 'Type at least three characters.'; return; }

    if (!geocoderAllowed()) return localSearch(q);

    const key = normaliseQuery(q);
    // Enter can submit a form whose button is disabled. Share the existing
    // logical request so duplicate submissions cannot duplicate paid fetches.
    if (activeSearch && activeSearch.key === key) return activeSearch.promise;
    // A different query supersedes the previous request even though the
    // global rate limiter will serialize their network starts. Abort A before
    // publishing B so A cannot keep downloading a paid body after ownership
    // has moved, and so a later explicit location choice does not cancel only
    // B while the overwritten A controller remains live.
    if (activeSearch && activeSearch.controller) activeSearch.controller.abort();
    const controller = new AbortController();
    const promise = runSearch(q, key, controller);
    activeSearch = { key: key, promise: promise, controller: controller };
    promise.then(clear, clear);
    return promise;

    function clear() {
      if (activeSearch && activeSearch.promise === promise) activeSearch = null;
    }
  }

  /* ---------- saved places ----------
     Search and pin make it easy to move around, but the point of a weather
     console is usually two or three places you keep coming back to. */

  // A saved place may carry the IANA zone of the place itself, so the
  // watchlist can print its times in its own clock rather than this one's.
  // It is optional by construction: places saved before this existed, and
  // places whose /points response was never read, simply do not have one.
  function validZone(value) {
    if (typeof value !== 'string' || !value) return false;
    try { new Intl.DateTimeFormat(undefined, { timeZone: value }); return true; }
    catch (e) { return false; }
  }

  function savedPlace(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        typeof value.lat !== 'number' || typeof value.lon !== 'number' ||
        !valid(value.lat, value.lon)) return null;
    const name = locationName(value.name);
    if (!name) return null;
    const place = { lat: value.lat, lon: value.lon, name: name };
    if (validZone(value.zone)) place.zone = value.zone;
    return place;
  }

  function savedList() {
    const raw = WX.store.get('savedPlaces', []);
    if (!Array.isArray(raw)) return [];
    const clean = [];
    for (const value of raw) {
      const place = savedPlace(value);
      if (place) clean.push(place);
      if (clean.length === MAX_SAVED) break;
    }
    return clean;
  }

  // Saving the place you are standing in already treats this as the same
  // place, so zone stamping uses the same tolerance rather than a second one.
  const SAVED_MATCH_DEG = 0.01;
  function atCurrentLocation(place) {
    return WX.hasLocation() &&
      Math.abs(place.lat - WX.state.lat) < SAVED_MATCH_DEG &&
      Math.abs(place.lon - WX.state.lon) < SAVED_MATCH_DEG;
  }

  /* A saved place learns its own zone for free: conditions.js reads it from
     that place's /points response while you are standing there, and core.js
     announces it. Nothing is fetched to find one, because a watchlist that
     spent a request per place to pretty-print a timestamp would be exactly
     the kind of silent cost this app exists to refuse. */
  function applyCurrentZone(list) {
    const zone = typeof WX.getTimeZone === 'function' ? WX.getTimeZone() : null;
    if (!zone) return false;
    let changed = false;
    list.forEach(place => {
      if (atCurrentLocation(place) && place.zone !== zone) {
        place.zone = zone;
        changed = true;
      }
    });
    return changed;
  }

  function rememberZone() {
    const list = savedList();
    if (applyCurrentZone(list)) writeSaved(list);
  }

  // Anything that changes the saved list says so, because the alerts panel
  // prices its watchlist check off the length of it.
  function writeSaved(list) {
    const clean = [];
    (Array.isArray(list) ? list : []).forEach(value => {
      const place = savedPlace(value);
      if (place && clean.length < MAX_SAVED) clean.push(place);
    });
    applyCurrentZone(clean);
    WX.store.set('savedPlaces', clean);
    renderSaved();
    WX.emit('saved:changed', clean);
  }

  let savedEdit = null;
  let removedPlace = null;
  let savedReturnFocus = null;
  const focusNode = node => { if (node && typeof node.focus === 'function') node.focus(); };
  function sameSaved(a, b) {
    return !!a && !!b && a.lat === b.lat && a.lon === b.lon;
  }
  function renderSaved() {
    const box = $('savedList'), list = savedList();
    if ($('savedLimit')) $('savedLimit').textContent = list.length + ' of ' + MAX_SAVED + ' saved';
    box.innerHTML = list.length ? list.map((p, i) =>
      '<div class="saved-item">' +
        '<button class="saved-go" data-i="' + i + '" title="' + p.lat.toFixed(3) + ', ' + p.lon.toFixed(3) + '">' + WX.escapeHtml(p.name) + '</button>' +
        '<button class="saved-rename btn xs" data-rename="' + i + '" aria-label="Rename ' + WX.escapeHtml(p.name) + '">Rename</button>' +
        '<button class="saved-del" data-del="' + i + '" aria-label="Remove ' + WX.escapeHtml(p.name) + '" title="Remove ' + WX.escapeHtml(p.name) + '">×</button></div>'
    ).join('') : '<p class="note">No saved places yet.</p>';
    box.querySelectorAll('.saved-go').forEach(b => {
      b.onclick = () => { const p = savedList()[Number(b.dataset.i)]; if (p) { apply(p.lat, p.lon, 'saved', {name:p.name}); focusNode($('changeLocationBtn')); } };
    });
    box.querySelectorAll('.saved-rename').forEach(b => {
      b.onclick = () => { const p = savedList()[Number(b.dataset.rename)]; if (p) editSaved(p, true); };
    });
    box.querySelectorAll('.saved-del').forEach(b => {
      b.onclick = () => {
        const places = savedList(), index = Number(b.dataset.del);
        const place = places.splice(index, 1)[0];
        if (!place) return;
        removedPlace = {place:place, index:index};
        writeSaved(places);
        if ($('savedUndo')) {
          $('savedUndo').hidden = false;
          $('savedUndoText').textContent = 'Removed ' + place.name + '.';
        }
        const buttons = box.querySelectorAll('.saved-go');
        focusNode(buttons[Math.min(index, buttons.length - 1)] || $('saveLocBtn'));
        $('locText').textContent = 'Removed ' + place.name + '. Undo removal is available.';
      };
    });
  }
  function closeSavedDialog() {
    if (!$('savedDialog') || !$('savedDialog').open) return false;
    $('savedDialog').close(); savedEdit = null;
    focusNode(savedReturnFocus && savedReturnFocus.isConnected ? savedReturnFocus : $('saveLocBtn'));
    return true;
  }
  function editSaved(place, rename) {
    const dialog = $('savedDialog');
    if (!dialog || !dialog.showModal) return false;
    savedReturnFocus = document.activeElement;
    savedEdit = {place:Object.assign({},place), rename:!!rename, snapshot:savedList()};
    $('savedDialogTitle').textContent = rename ? 'Rename saved place' : 'Save place';
    $('savedNameIn').value = place.name;
    $('savedReplace').hidden = rename || savedEdit.snapshot.length < MAX_SAVED;
    $('savedReplaceSelect').innerHTML = '<option value="">Choose a place…</option>' +
      savedEdit.snapshot.map((p,i) => '<option value="' + i + '">' + WX.escapeHtml(p.name) + '</option>').join('');
    $('savedDialogStatus').textContent = '';
    $('savedConfirmBtn').textContent = rename ? 'Save nickname' : savedEdit.snapshot.length === MAX_SAVED ? 'Replace selected place' : 'Save place';
    dialog.showModal(); focusNode($('savedNameIn'));
    return true;
  }
  function confirmSaved() {
    if (!savedEdit) return;
    const name = locationName($('savedNameIn').value);
    if (!name) { $('savedDialogStatus').textContent = 'Enter a nickname from 1 to 160 characters.'; focusNode($('savedNameIn')); return; }
    const list = savedList(), place = Object.assign({},savedEdit.place,{name:name});
    if (savedEdit.rename) {
      const index = list.findIndex(p => sameSaved(p,savedEdit.place));
      if (index < 0) { $('savedDialogStatus').textContent = 'This place was removed in another window. Cancel and save it again.'; return; }
      list[index] = place;
    } else {
      if (list.some(p => sameSaved(p,place))) { $('savedDialogStatus').textContent = 'This location is already saved.'; return; }
      if (list.length === MAX_SAVED) {
        const raw = $('savedReplaceSelect').value;
        const target = raw === '' ? null : savedEdit.snapshot[Number(raw)];
        const index = list.findIndex(p => sameSaved(p,target));
        if (!target || index < 0) { $('savedDialogStatus').textContent = 'Choose a place to replace. Your saved list may have changed.'; return; }
        removedPlace = {place:list[index], index:index};
        list.splice(index,1);
      }
      list.unshift(place);
    }
    writeSaved(list);
    if (WX.state.lat === place.lat && WX.state.lon === place.lon) {
      placeName = name;
      $('coordsLabel').textContent = name + ' · ' + place.lat.toFixed(3) + ', ' + place.lon.toFixed(3);
      WX.store.set('location',{lat:place.lat,lon:place.lon,source:'saved',name:name});
    }
    closeSavedDialog();
    $('locText').textContent = 'Saved ' + name + '.';
  }
  function saveCurrent() {
    if (!WX.hasLocation()) { $('locText').textContent = 'Choose a location first.'; return; }
    const list = savedList();
    const existing = list.find(atCurrentLocation);
    const place = existing || {lat:WX.state.lat,lon:WX.state.lon,
      name:String(placeName || (WX.state.lat.toFixed(2)+', '+WX.state.lon.toFixed(2))).slice(0,MAX_SAVED_NAME_LENGTH)};
    editSaved(place,!!existing);
  }

  /* ---------- pick on map ---------- */
  function setPicking(on) {
    // Location owns the map independently of weather imagery.
    if (on && !WX.mapview.map) {
      $('locText').textContent = 'Set a location first to open the map.';
      return;
    }
    if (on && WX.mapview.measuring) WX.mapview.cancelMeasure();
    picking = on;
    document.body.classList.toggle('picking', on);
    $('pinHint').hidden = !on;
    $('pinBtn').classList.toggle('active', on);
    $('pinBtn').setAttribute('aria-pressed', String(on));
    if (on) $('locText').textContent = 'Click the map to use a new location. Cancel keeps the current place.';
    else { $('locText').textContent = 'Map picking ended. Location unchanged.'; focusNode($('pinBtn')); }
  }

  /* ---------- share link ----------
     A hash fragment is never sent to the server, and the link carries only the
     coordinates (4 dp, about 11 m) and one of the three radar products. Opening
     it sets the location as if typed in and remembers the product preference;
     it opens nothing and fetches nothing beyond what opening the app does. */
  const SHARE_PRODUCTS = ['refl', 'site', 'vel'];

  function buildShareLink(la, lo, product, base) {
    if (!valid(la, lo)) return null;
    const p = SHARE_PRODUCTS.indexOf(product) >= 0 ? product : 'refl';
    return String(base || '').split('#')[0] +
      '#lat=' + la.toFixed(4) + '&lon=' + lo.toFixed(4) + '&product=' + p;
  }

  // Returns {lat, lon, product} or null. Strict: every field must be a plain
  // decimal number, in range; an unknown product falls back to null product.
  function parseShareHash(hash) {
    const text = String(hash || '').replace(/^#/, '');
    if (!text || text.length > 200) return null;
    const fields = {};
    for (const part of text.split('&')) {
      const i = part.indexOf('=');
      if (i < 1) return null;
      fields[part.slice(0, i)] = part.slice(i + 1);
    }
    const num = v => (typeof v === 'string' && DECIMAL.test(v)) ? Number(v) : NaN;
    const la = num(fields.lat), lo = num(fields.lon);
    if (!valid(la, lo)) return null;
    const product = SHARE_PRODUCTS.indexOf(fields.product) >= 0 ? fields.product : null;
    return { lat: la, lon: lo, product: product };
  }

  function refreshShareButton() {
    const btn = $('shareLocBtn');
    if (!btn) return;
    const has = WX.hasLocation();
    btn.disabled = !has;
    btn.title = has ? 'Copy a link that reopens this location and radar product'
      : 'Set a location first; the link carries the location.';
  }

  async function copyShareLink() {
    const status = $('shareStatus');
    if (!WX.hasLocation()) { status.textContent = 'Set a location first.'; return; }
    const product = WX.store.pick ? WX.store.pick('radarProduct', SHARE_PRODUCTS, 'refl')
      : WX.store.get('radarProduct', 'refl');
    const url = buildShareLink(WX.state.lat, WX.state.lon, product, location.origin + location.pathname);
    if (!url) { status.textContent = 'Could not build a link.'; return; }
    try {
      if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard');
      await navigator.clipboard.writeText(url);
      status.textContent = 'Link copied. It holds only the coordinates and radar product.';
    } catch (e) {
      status.textContent = 'Could not copy automatically. Select this link: ';
      const input = document.createElement('input');
      input.type = 'text'; input.readOnly = true; input.value = url;
      input.setAttribute('aria-label', 'Link to this view');
      input.className = 'share-url';
      status.appendChild(input);
      input.focus(); input.select();
    }
  }

  function applyShareHash() {
    const parsed = parseShareHash(location.hash);
    if (!parsed) return;
    // Someone else's place: show it, but leave the saved home alone.
    if (apply(parsed.lat, parsed.lon, 'manual', { persist: false })) {
      // Kept persisted: it is the only channel radar.initUI reads, and a radar
      // product is a cheap preference, not saved data like the home location.
      if (parsed.product) WX.store.set('radarProduct', parsed.product);
    }
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
  }

  WX.location = {
    shareLink: { build: buildShareLink, parse: parseShareHash },
    set: apply,
    savedPlaces: savedList,
    get name() { return placeName; },
    get picking() { return picking; },
    get geocoderEndpoint() { return NOMINATIM; },
    cancelSearch: cancelSearch,
    cancelChange() {
      // GPS cannot be stopped by the browser API, but neither of its callbacks
      // may change the place after Cancel. Abort naming/search where supported.
      gpsSeq++;
      cancelSearch();
      cancelReverse();
      if (picking) setPicking(false);
      $('nameLocBtn').disabled = !geocoderAllowed();
    },
    closeSavedDialog: closeSavedDialog,
    togglePicking() { setPicking(!picking); },
    cancelPicking() { if (picking) setPicking(false); },
    // The results list had no way out but choosing something or reloading.
    closeResults() {
      const box = $('searchResults');
      if (box.hidden) return false;
      setSearchResultsOpen(false);
      return true;
    },

    initUI() {
      $('searchForm').onsubmit = e => { e.preventDefault(); search(); };
      const geocoding = geocoderAllowed();
      const localOnly = localSearchAllowed();
      const searching = geocoding || localOnly;
      $('searchIn').disabled = !searching;
      $('searchBtn').disabled = !searching;
      setSearchResultsOpen(false);
      $('searchBtn').textContent = geocoding ? 'Search' + priceTag(' · ~0.5 KB')
        : localOnly ? 'Search' : 'Search unavailable';
      $('searchBtn').title = localOnly && !geocoding ? 'Searches the offline city/ZIP index' : '';
      $('nameLocBtn').onclick = () => {
        if (WX.hasLocation()) reverseLookup(WX.state.lat, WX.state.lon);
      };
      $('nameLocBtn').disabled = !geocoding;
      $('nameLocBtn').hidden = !geocoding || !!placeName;
      $('nameLocBtn').textContent = 'Name this location' + priceTag(' · ~1 KB');
      if ($('costSearch')) $('costSearch').textContent = geocoding ? '~0.5 KB'
        : localOnly ? 'free after one-time index download' : 'proxy required';
      if ($('costName')) $('costName').textContent = geocoding ? '~1 KB' : 'proxy required';

      // Clicking anywhere that isn't the results or the box that produced them
      // dismisses them, which is what every other list on a desktop does.
      document.addEventListener('mousedown', e => {
        const box = $('searchResults');
        if (box.hidden) return;
        if (box.contains(e.target) || $('searchForm').contains(e.target)) return;
        setSearchResultsOpen(false);
      });
      $('pinBtn').onclick = () => setPicking(!picking);
      $('saveLocBtn').onclick = saveCurrent;
      if ($('savedConfirmBtn')) $('savedConfirmBtn').onclick = confirmSaved;
      if ($('savedCancelBtn')) $('savedCancelBtn').onclick = closeSavedDialog;
      if ($('pickCancelBtn')) $('pickCancelBtn').onclick = () => setPicking(false);
      if ($('savedUndoBtn')) $('savedUndoBtn').onclick = () => {
        if (!removedPlace) return;
        const list = savedList();
        if (list.length >= MAX_SAVED) { $('locText').textContent = 'Eight places are saved. Remove one to make room before Undo.'; return; }
        if (!list.some(p => sameSaved(p,removedPlace.place))) list.splice(Math.min(removedPlace.index,list.length),0,removedPlace.place);
        const name = removedPlace.place.name; removedPlace = null; writeSaved(list);
        $('savedUndo').hidden = true; $('locText').textContent = 'Restored ' + name + '.'; focusNode($('saveLocBtn'));
      };
      renderSaved();

      $('locBtn').onclick = () => {
        if (!navigator.geolocation) { $('locText').textContent = 'Geolocation is not available.'; return; }
        const seq = ++gpsSeq;
        $('locText').innerHTML = '<span class="spin"></span>requesting GPS fix…';
        navigator.geolocation.getCurrentPosition(
          pos => { if (seq === gpsSeq) apply(pos.coords.latitude, pos.coords.longitude, 'gps'); },
          err => { if (seq === gpsSeq) $('locText').textContent = 'GPS failed: ' + err.message; },
          { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 }
        );
      };

      $('locSetBtn').onclick = () => {
        // Number(), unlike parseFloat(), rejects trailing junk such as
        // "35north" instead of silently accepting a different coordinate.
        const la = coordinateInput($('latIn').value), lo = coordinateInput($('lonIn').value);
        if (!valid(la, lo)) {
          const badLat = !Number.isFinite(la) || la < -90 || la > 90;
          const badLon = !Number.isFinite(lo) || lo < -180 || lo > 180;
          $('latIn').setAttribute('aria-invalid', String(badLat));
          $('lonIn').setAttribute('aria-invalid', String(badLon));
          $('locText').textContent = badLat ? 'Latitude must be a number from −90 to 90.' : 'Longitude must be a number from −180 to 180.';
          focusNode($(badLat ? 'latIn' : 'lonIn'));
          return;
        }
        apply(la, lo, 'manual');
      };

      [$('latIn'), $('lonIn')].forEach(el => {
        el.addEventListener('keydown', e => { if (e.key === 'Enter') $('locSetBtn').click(); });
      });

      // The zone usually arrives after the place does: it is read from the
      // /points response, which is fetched when conditions are checked.
      WX.on('timezone', rememberZone);

      WX.on('map:click', e => {
        if (!picking || !e || !e.latlng) return;
        setPicking(false);
        apply(e.latlng.lat, e.latlng.lng, 'map pin');
      });

      // Picking belongs to the map, not to radar. The basemap and warning
      // polygons remain useful while every weather raster is switched off.
      WX.on('map', state => {
        $('pinBtn').disabled = !state.open;
        if (!state.open) setPicking(false);
      });
      $('pinBtn').disabled = true;

      const saved = WX.store.get('location', null);
      const restored = storedLocation(saved);
      if (restored) {
        apply(restored.lat, restored.lon, restored.source,
          { persist: false, name: restored.name });
        // Keep usable coordinates while removing fields that the app would
        // never write itself (unbounded names, arbitrary source values, or an
        // unnormalised longitude). Otherwise every reload reintroduces them.
        if (saved.lat !== restored.lat || saved.lon !== restored.lon ||
            saved.source !== restored.source || saved.name !== restored.name) {
          WX.store.set('location', restored);
        }
      } else if (saved !== null) {
        WX.store.del('location');
      }
      applyShareHash();
      if ($('shareLocBtn')) {
        $('shareLocBtn').onclick = copyShareLink;
        WX.on('location', refreshShareButton);
        refreshShareButton();
      }
      $('geocodeNote').textContent = geocoding
        ? 'Search is available.'
        : localOnly
          ? 'City/ZIP search works offline. Addresses need a proxy.'
          : 'Search unavailable here.';
      if ($('geocoderConfigStatus')) $('geocoderConfigStatus').textContent = geocoding
        ? 'Configured proxy: ' + NOMINATIM
        : localOnly
          ? 'No geocoder proxy is configured, so street-address search and naming a location are unavailable. ' +
            'City and ZIP search use the built-in offline index (a one-time download). Local nicknames work when saving a place.'
          : 'No valid geocoder proxy is configured. The included server serves local files only. ' +
            'Launch with run.cmd or serve.py for offline city/ZIP search.';
      if ($('emptyLocationCopy')) $('emptyLocationCopy').textContent = geocoding
        ? 'Or search for a place in the sidebar.'
        : localOnly
          ? 'Or search by city or ZIP in the sidebar.'
          : 'Search is unavailable here.';

    }
  };

  WX.test = WX.test || {};
  WX.test.normaliseLongitude = normaliseLongitude;
  WX.test.resolveGeocoderEndpoint = resolveGeocoderEndpoint;

})(window.WX);
