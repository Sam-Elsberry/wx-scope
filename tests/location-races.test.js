'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'location.js'), 'utf8');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function element(id) {
  const listeners = {};
  return {
    id, value: '', textContent: '', innerHTML: '', hidden: true, disabled: false,
    classList: { toggle() {} },
    setAttribute() {}, contains() { return false; },
    addEventListener(name, fn) { listeners[name] = fn; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    click() { if (this.onclick) this.onclick(); },
    submit() { if (this.onsubmit) this.onsubmit({ preventDefault() {} }); }
  };
}

function boot(options = {}) {
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id);
  };
  const stored = new Map(Object.entries(options.storage || {}));
  const handlers = {};
  const gps = [];
  const fetches = [];
  const apiPaths = [];
  const pendingFetch = deferred();
  const controllers = [];
  const NativeAbortController = AbortController;
  let zone = options.timeZone || null;
  class TrackedAbortController extends NativeAbortController {
    constructor() { super(); controllers.push(this); }
  }
  const WX = {
    $, state: { lat: null, lon: null }, mapview: { map: null },
    store: {
      get(key, fallback) { return stored.has(key) ? stored.get(key) : fallback; },
      set(key, value) { stored.set(key, value); }, del(key) { stored.delete(key); }
    },
    on(name, fn) { (handlers[name] || (handlers[name] = [])).push(fn); },
    emit(name, value) { (handlers[name] || []).forEach(fn => fn(value)); },
    hasLocation() { return Number.isFinite(WX.state.lat); },
    // Mirrors core.js: the zone is announced, never polled for.
    getTimeZone() { return zone; },
    setTimeZone(value) { zone = value || null; WX.emit('timezone', zone); },
    escapeHtml(value) { return String(value); },
    fmtBytes(bytes) { return (bytes / 1024).toFixed(1) + ' KB'; },
    registerApiPath(url, key) { apiPaths.push({ url, key }); },
    quietFetch(url, opts) { fetches.push({ url, opts }); return pendingFetch.promise; },
    // A minimal stand-in for js/gazetteer.js: available whenever not file://,
    // never pre-loaded, and a cache check that always misses so a first query
    // shows the download prompt without ever calling trackedFetch. The paid
    // download path itself is covered by tests/gazetteer-search.test.js.
    gazetteer: {
      available: () => (options.protocol || 'http:') !== 'file:',
      ready: () => false,
      kindFor: q => (/^\d{5}$/.test(String(q).trim()) ? 'zips' : 'places'),
      loadFromCache: async () => false,
      download: async () => ({ ok: false, error: 'not exercised in this test' }),
      search: () => [],
      PLACES_BYTES: 851867,
      ZIPS_BYTES: 648729
    }
  };
  const protocol = options.protocol || 'http:';
  const origin = protocol === 'file:' ? 'null' : 'http://localhost:8777';
  const location = { protocol, origin, href: protocol === 'file:' ? 'file:///wx-scope/index.html' : origin + '/' };
  const context = {
    window: { WX }, location, URL, DOMException, AbortController: TrackedAbortController, Promise,
    navigator: {
      geolocation: { getCurrentPosition(success, error) { gps.push({ success, error }); } }
    },
    document: { body: { classList: { toggle() {} } }, addEventListener() {} },
    setTimeout(fn) { fn(); return 1; }, clearTimeout() {}
  };
  context.window.WX_NOMINATIM_ENDPOINT = Object.prototype.hasOwnProperty.call(options, 'endpoint')
    ? options.endpoint : '/nominatim';
  vm.runInNewContext(source, context, { filename: 'location.js' });
  WX.location.initUI();
  return { WX, $, gps, fetches, apiPaths, pendingFetch, controllers, stored, context };
}

async function flush(count = 8) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

(async () => {
  // A newer manual choice invalidates both success and error callbacks from a
  // pending GPS request.
  const gps = boot();
  gps.$('locBtn').click();
  if (gps.gps.length !== 1) throw new Error('GPS request was not started');
  gps.$('latIn').value = '35';
  gps.$('lonIn').value = '-97';
  gps.$('locSetBtn').click();
  gps.gps[0].success({ coords: { latitude: 40, longitude: -75 } });
  if (gps.WX.state.lat !== 35 || gps.WX.state.lon !== -97) {
    throw new Error('late GPS success replaced a newer explicit location');
  }
  const before = gps.$('locText').textContent;
  gps.gps[0].error({ message: 'late failure' });
  if (gps.$('locText').textContent !== before) {
    throw new Error('late GPS failure replaced newer location status');
  }

  // Two immediate equivalent form submissions share one paid network request.
  const cancelledGps = boot({ storage: { location: { lat: 35, lon: -97, source: 'saved', name: 'Home' } } });
  cancelledGps.$('locBtn').click();
  cancelledGps.WX.location.cancelChange();
  cancelledGps.$('locText').textContent = 'Current place retained.';
  cancelledGps.gps[0].success({ coords: { latitude: 40, longitude: -75 } });
  cancelledGps.gps[0].error({ message: 'late failure after Cancel' });
  assert.strictEqual(cancelledGps.WX.state.lat, 35, 'Cancel allowed a late GPS result to move the map');
  assert.strictEqual(cancelledGps.$('locText').textContent, 'Current place retained.');

  const cancelledName = boot({ storage: { location: { lat: 35, lon: -97, source: 'saved', name: 'Home' } } });
  cancelledName.$('nameLocBtn').click();
  await flush();
  cancelledName.WX.location.cancelChange();
  assert(cancelledName.controllers[0].signal.aborted, 'Cancel did not abort reverse naming');
  cancelledName.pendingFetch.resolve({ ok: true, async json() { return { address: { city: 'Changed' } }; } });
  await flush();
  assert.strictEqual(cancelledName.WX.location.name, 'Home', 'Cancelled naming replaced the retained place name');

  // Two immediate equivalent form submissions share one paid network request.
  const search = boot();
  search.$('searchIn').value = 'New   York';
  search.$('searchForm').submit();
  search.$('searchForm').submit();
  await Promise.resolve();
  if (search.fetches.length !== 1) throw new Error('duplicate search submitted multiple fetches');
  search.pendingFetch.resolve({ ok: true, async json() { return []; } });
  await flush();
  assert.strictEqual(search.$('locText').textContent, 'No places found.',
    'a valid empty search instructed the user to pick a nonexistent result');
  assert.strictEqual(search.$('searchResults').hidden, false);
  assert.strictEqual(search.controllers.length, 1,
    'same-query duplicate created a second request controller instead of joining');

  // A different query owns the search immediately, even while it is queued
  // behind A by the rate limiter. Replacing activeSearch must abort A before a
  // later explicit location choice cancels B.
  const replacedSearch = boot();
  replacedSearch.$('searchIn').value = 'Query Alpha';
  replacedSearch.$('searchForm').submit();
  await flush(2);
  assert.strictEqual(replacedSearch.fetches.length, 1, 'query A did not start');
  const aSignal = replacedSearch.fetches[0].opts.signal;
  replacedSearch.$('searchIn').value = 'Query Beta';
  replacedSearch.$('searchForm').submit();
  assert.strictEqual(replacedSearch.controllers.length, 2, 'query B did not create its own controller');
  assert.strictEqual(aSignal.aborted, true,
    'submitting query B left query A downloading after it lost ownership');
  assert.strictEqual(replacedSearch.controllers[1].signal.aborted, false,
    'query B was born cancelled');
  replacedSearch.$('latIn').value = '35';
  replacedSearch.$('lonIn').value = '-97';
  replacedSearch.$('locSetBtn').click();
  assert.strictEqual(aSignal.aborted, true,
    'later manual apply lost the fact that overwritten query A was cancelled');
  assert.strictEqual(replacedSearch.controllers[1].signal.aborted, true,
    'later manual apply did not cancel queued query B');
  const manualStatus = replacedSearch.$('locText').textContent;
  replacedSearch.pendingFetch.resolve({ ok: true, async json() { return []; } });
  await flush();
  assert.strictEqual(replacedSearch.fetches.length, 1,
    'cancelled queued query B still started a paid request');
  assert.strictEqual(replacedSearch.$('locText').textContent, manualStatus,
    'cancelled search continuations overwrote the manual choice');

  // D16: geocoding is disabled by default and the public Nominatim endpoint is
  // rejected even when explicitly configured. Served use requires a practical
  // same-origin proxy path, which is registered as API traffic.
  const disabled = boot({ endpoint: null });
  disabled.$('searchIn').value = 'Philadelphia';
  disabled.$('searchForm').submit();
  await flush();
  assert(disabled.fetches.length === 0, 'an unconfigured deployment called public Nominatim');
  // City/ZIP search works from the offline gazetteer index even with no
  // proxy configured; only street-address search and reverse naming need one.
  assert(!disabled.$('searchIn').disabled && !disabled.$('searchBtn').disabled,
    'offline city/ZIP search was advertised as unusable without a proxy');
  assert(disabled.$('nameLocBtn').disabled && disabled.$('nameLocBtn').hidden,
    'reverse naming was offered without a configured geocoder proxy');
  disabled.WX.location.set(35, -97, 'manual');
  assert(disabled.$('nameLocBtn').hidden, 'setting a place re-showed the dead naming button');
  assert.strictEqual(disabled.$('costSearch').textContent, 'free after one-time index download',
    'offline search did not show its one-time-download cost label');
  assert.strictEqual(disabled.$('costName').textContent, 'proxy required',
    'reverse naming lost its proxy-required cost label');
  assert(/one-time download/.test(disabled.$('searchResults').innerHTML),
    'a first-time offline query did not offer the one-time index download');
  disabled.WX.location.set(35, -97, 'manual');
  assert(!disabled.$('searchBtn').disabled,
    'setting a location disabled offline city/ZIP search in an unconfigured deployment');
  assert(disabled.WX.test.resolveGeocoderEndpoint(undefined) === null,
    'missing geocoder configuration silently selected a public endpoint');
  assert(disabled.WX.test.resolveGeocoderEndpoint('https://nominatim.openstreetmap.org') === null,
    'direct public Nominatim configuration was accepted');
  assert(disabled.WX.test.resolveGeocoderEndpoint('https://nominatim.openstreetmap.org/custom-path') === null,
    'a path on public Nominatim bypassed direct-endpoint rejection');
  if (search.WX.test.resolveGeocoderEndpoint('/nominatim') !== 'http://localhost:8777/nominatim') {
    throw new Error('same-origin geocoder proxy path was rejected');
  }
  assert.strictEqual(search.WX.test.resolveGeocoderEndpoint('/'), null,
    'a root proxy was accepted even though core cannot attribute its child API paths');
  assert(!search.$('searchIn').disabled && search.$('costSearch').textContent === '~0.5 KB',
  'configured proxy did not enable and price place search');
  assert(search.apiPaths.length === 1 && search.apiPaths[0].key === 'nominatim',
    'configured same-origin geocoder proxy was not registered as API traffic');
  if (search.WX.test.resolveGeocoderEndpoint('https://proxy.example/geocode') !== null) {
    throw new Error('cross-origin configured proxy bypassed same-origin policy');
  }
  if (search.WX.test.resolveGeocoderEndpoint('/nominatim?token=secret') !== null) {
    throw new Error('an endpoint query was accepted even though path concatenation would corrupt it');
  }

  const portable = boot({ protocol: 'file:', endpoint: 'https://proxy.example/geocode' });
  assert(portable.WX.test.resolveGeocoderEndpoint('https://proxy.example/geocode') ===
    'https://proxy.example/geocode', 'an explicit identifying HTTPS proxy was rejected for file mode');
  assert(portable.WX.test.resolveGeocoderEndpoint('https://nominatim.openstreetmap.org') === null,
    'file mode accepted direct public Nominatim');

  // D15: every explicit location source owns the UI over both a late success
  // and a late failure. apply() also aborts the live request when supported.
  for (const source of ['manual', 'gps', 'saved']) {
    for (const outcome of ['success', 'failure']) {
      const raced = boot();
      raced.$('searchIn').value = 'Philadelphia';
      raced.$('searchForm').submit();
      await Promise.resolve();
      await Promise.resolve();
      assert(raced.fetches.length === 1, source + '/' + outcome + ' search did not start');

      if (source === 'manual') {
        raced.$('latIn').value = '35';
        raced.$('lonIn').value = '-97';
        raced.$('locSetBtn').click();
      } else if (source === 'gps') {
        raced.$('locBtn').click();
        raced.gps[0].success({ coords: { latitude: 35, longitude: -97 } });
      } else {
        raced.WX.location.set(35, -97, 'saved', { name: 'Saved Home' });
      }

      const chosenStatus = raced.$('locText').textContent;
      assert(raced.$('searchResults').hidden === true,
        source + ' choice left stale search results open');
      assert(raced.$('searchBtn').disabled === false,
        source + ' choice left the search button disabled');
      assert(raced.fetches[0].opts.signal.aborted === true,
        source + ' choice did not abort the stale geocoder request');

      if (outcome === 'success') {
        raced.pendingFetch.resolve({
          ok: true,
          async json() {
            return [{ display_name: 'Philadelphia, Pennsylvania', lat: '39.95', lon: '-75.16' }];
          }
        });
      } else {
        raced.pendingFetch.reject(new Error('late geocoder failure'));
      }
      for (let i = 0; i < 6; i++) await Promise.resolve();
      assert(raced.WX.state.lat === 35 && raced.WX.state.lon === -97,
        source + '/' + outcome + ' replaced the explicit coordinates');
      assert(raced.$('locText').textContent === chosenStatus,
        source + '/' + outcome + ' replaced the explicit location status');
      assert(raced.$('searchResults').hidden === true,
        source + '/' + outcome + ' reopened stale search results');
    }
  }

  // Additional audit: coordinate fields must reject partial numeric strings;
  // parseFloat previously accepted "35north" as latitude 35.
  const strictCoordinates = boot();
  strictCoordinates.$('latIn').value = '35north';
  strictCoordinates.$('lonIn').value = '-97';
  strictCoordinates.$('locSetBtn').click();
  assert(strictCoordinates.WX.state.lat === null, 'partial coordinate text was accepted');
  strictCoordinates.$('latIn').value = '';
  strictCoordinates.$('lonIn').value = '';
  strictCoordinates.$('locSetBtn').click();
  assert(strictCoordinates.WX.state.lat === null, 'blank coordinates were coerced to zero');

  // Persisted saved places use the shape written by this app: finite numeric
  // coordinates, a nonblank bounded name, and at most eight entries. Null and
  // empty strings must not become the real coordinate 0 through Number().
  const validPlaces = Array.from({ length: 10 }, (_, i) => ({
    lat: 30 + i / 10, lon: -90 - i / 10, name: i === 0 ? '  Home  ' : 'Place ' + i
  }));
  const saved = boot({
    storage: {
      savedPlaces: [
        { lat: null, lon: null, name: 'Null Island' },
        { lat: '', lon: '', name: 'Blank Island' },
        { lat: '35', lon: '-97', name: 'String coordinates' },
        { lat: 35, lon: -97, name: '   ' },
        { lat: 35, lon: -97, name: 7 },
        { lat: 35, lon: -97, name: 'x'.repeat(161) },
        ...validPlaces
      ]
    }
  });
  const savedList = saved.WX.location.savedPlaces();
  assert.strictEqual(savedList.length, 8, 'persisted saved-place collection was not bounded');
  assert.strictEqual(savedList[0].name, 'Home', 'saved-place names were not normalized');
  assert.ok(savedList.every(place => typeof place.lat === 'number' && place.lat >= 30),
    'malformed saved coordinates were coerced into valid points');

  /* #24: a saved place records the IANA zone of the place itself, so the
     watchlist can print its times in its own clock. The zone is learned for
     free from the /points response read while standing there — a watchlist
     that bought a request per place to pretty-print a timestamp would be the
     silent spending this app exists to refuse. */
  const zones = boot({
    storage: {
      savedPlaces: [
        { lat: 35.47, lon: -97.52, name: 'Home' },
        { lat: 40.71, lon: -74.01, name: 'Folks' },
        { lat: 30, lon: -90, name: 'Bad zone', zone: 'Mars/Olympus' }
      ]
    }
  });
  assert.ok(!('zone' in zones.WX.location.savedPlaces()[2]),
    'an unusable persisted zone was kept on a saved place');

  zones.WX.state.lat = 35.472;
  zones.WX.state.lon = -97.523;
  zones.WX.setTimeZone('America/Chicago');
  const stamped = zones.WX.location.savedPlaces();
  assert.strictEqual(stamped[0].zone, 'America/Chicago',
    'the place being stood in never learned its own zone');
  assert.ok(!stamped[1].zone,
    'a saved place elsewhere was stamped with the active location\'s zone');

  // Moving on must not rewrite the zone of a place left behind.
  zones.WX.state.lat = 40.71;
  zones.WX.state.lon = -74.01;
  zones.WX.setTimeZone('America/New_York');
  const moved = zones.WX.location.savedPlaces();
  assert.strictEqual(moved[0].zone, 'America/Chicago',
    'a saved place was restamped with a zone it does not sit in');
  assert.strictEqual(moved[1].zone, 'America/New_York',
    'the newly current saved place did not learn its zone');

  // A malformed HTTP 200 is a geocoder failure, never a cacheable no-match.
  for (const payload of [
    {},
    [{ display_name: 'Bad null', lat: null, lon: '-75' }],
    [{ display_name: 'Bad blank', lat: '', lon: '-75' }],
    [{ display_name: '', lat: '40', lon: '-75' }]
  ]) {
    const malformed = boot();
    malformed.$('searchIn').value = 'Malformed place';
    malformed.$('searchForm').submit();
    await flush(2);
    malformed.pendingFetch.resolve({ ok: true, async json() { return payload; } });
    await flush();
    assert.match(malformed.$('locText').textContent, /Search failed \(malformed response\)/);
    assert.strictEqual(malformed.$('searchResults').hidden, true,
      'malformed search left stale/selectable results visible');
    assert.strictEqual(malformed.$('searchBtn').disabled, false);
    assert.strictEqual(malformed.stored.has('geocodeCache'), false,
      'malformed forward payload poisoned the geocoder cache');
  }

  // A malformed cached search entry is evicted and retried rather than being
  // rendered as an authoritative empty result.
  const poisonedSearch = boot({
    storage: { geocodeCache: [{ key: 's:philadelphia', value: {} }] }
  });
  poisonedSearch.$('searchIn').value = 'Philadelphia';
  poisonedSearch.$('searchForm').submit();
  await flush(2);
  assert.strictEqual(poisonedSearch.fetches.length, 1, 'malformed cached search suppressed a retry');
  poisonedSearch.pendingFetch.resolve({
    ok: true,
    async json() { return [{ display_name: 'Philadelphia, Pennsylvania', lat: '39.95', lon: '-75.16' }]; }
  });
  await flush();
  assert.strictEqual(poisonedSearch.$('locText').textContent, '1 place found. Pick a result.');
  const repairedSearch = poisonedSearch.stored.get('geocodeCache')[0].value;
  assert.strictEqual(repairedSearch[0].lat, 39.95);

  // Moving while reverse naming is reading a paid response aborts that body,
  // immediately restores the control for the new unnamed point, and keeps all
  // late continuations from replacing the new location's UI.
  const movedDuringReverse = boot();
  movedDuringReverse.WX.location.set(35, -97, 'manual');
  movedDuringReverse.$('nameLocBtn').click();
  await flush(2);
  assert.strictEqual(movedDuringReverse.fetches.length, 1, 'reverse naming did not start');
  const reverseSignal = movedDuringReverse.fetches[0].opts.signal;
  assert.ok(reverseSignal, 'reverse naming did not pass an abort signal to quietFetch');
  assert.strictEqual(reverseSignal.aborted, false, 'reverse naming started with an aborted signal');
  movedDuringReverse.$('latIn').value = '36';
  movedDuringReverse.$('lonIn').value = '-98';
  movedDuringReverse.$('locSetBtn').click();
  assert.strictEqual(reverseSignal.aborted, true,
    'moving left the obsolete reverse-geocoder body running');
  assert.strictEqual(movedDuringReverse.$('nameLocBtn').disabled, false,
    'moving left naming disabled for the new point');
  const movedStatus = movedDuringReverse.$('locText').textContent;
  const movedCoords = movedDuringReverse.$('coordsLabel').textContent;
  movedDuringReverse.pendingFetch.resolve({
    ok: true,
    async json() { return { address: { city: 'Old Place', state: 'Oklahoma' } }; }
  });
  await flush();
  assert.strictEqual(movedDuringReverse.$('locText').textContent, movedStatus,
    'late reverse result replaced the new location status');
  assert.strictEqual(movedDuringReverse.$('coordsLabel').textContent, movedCoords,
    'late reverse result renamed the new coordinates');
  assert.strictEqual(movedDuringReverse.stored.has('geocodeCache'), false,
    'cancelled reverse result was cached after losing ownership');

  // Reverse `{}` and `[]` used to return early after caching, leaving the UI
  // stuck at Naming… forever. They now fail visibly and remain retryable.
  for (const payload of [{}, []]) {
    const malformed = boot();
    malformed.WX.location.set(35, -97, 'manual');
    malformed.$('nameLocBtn').click();
    await flush(2);
    malformed.pendingFetch.resolve({ ok: true, async json() { return payload; } });
    await flush();
    assert.match(malformed.$('locText').textContent,
      /Could not name this location \(malformed response\)\. Coordinates are unchanged\./);
    assert.strictEqual(malformed.$('nameLocBtn').disabled, false,
      'malformed reverse response left naming disabled');
    assert.strictEqual(malformed.stored.has('geocodeCache'), false,
      'malformed reverse payload poisoned the geocoder cache');
  }

  const poisonedReverse = boot({
    storage: { geocodeCache: [{ key: 'r:35.00,-97.00', value: {} }] }
  });
  poisonedReverse.WX.location.set(35, -97, 'manual');
  poisonedReverse.$('nameLocBtn').click();
  await flush(2);
  assert.strictEqual(poisonedReverse.fetches.length, 1, 'malformed cached reverse result suppressed a retry');
  poisonedReverse.pendingFetch.resolve({
    ok: true,
    async json() { return { address: { city: 'Norman', state: 'Oklahoma' } }; }
  });
  await flush();
  assert.strictEqual(poisonedReverse.$('locText').textContent, 'Norman, Oklahoma');
  const repairedReverse = poisonedReverse.stored.get('geocodeCache')[0].value;
  assert.strictEqual(repairedReverse.v, 1);
  assert.strictEqual(repairedReverse.label, 'Norman, Oklahoma');

  // Current-location persistence uses the same bounded name rule as saved
  // places and only restores source labels the app itself can produce.
  const oversizedRestore = boot({
    storage: { location: { lat: 35, lon: -97, source: 'manual', name: 'x'.repeat(161) } }
  });
  assert.strictEqual(oversizedRestore.$('locSourceTag').textContent, 'manual');
  assert.strictEqual(oversizedRestore.$('locText').textContent, 'Location set · weather not checked.');
  assert.strictEqual(oversizedRestore.stored.get('location').name, null,
    'oversized restored location name survived normalization');

  const invalidSourceRestore = boot({
    storage: { location: { lat: 35, lon: -97, source: { label: 'trusted' }, name: 'Home' } }
  });
  assert.strictEqual(invalidSourceRestore.$('locSourceTag').textContent, 'saved',
    'non-string restored source reached the UI');
  assert.strictEqual(invalidSourceRestore.$('locText').textContent, 'Home · weather not checked.');
  assert.strictEqual(invalidSourceRestore.stored.get('location').source, 'saved',
    'invalid restored source was not normalized in persistence');

  // #51: choosing the place already selected must not emit `location`
  // (listeners reset alerts/conditions), but still updates the label.
  const same = boot({ storage: { location: { lat: 35, lon: -97, source: 'manual', name: null } } });
  let moves = 0;
  same.WX.on('location', () => { moves++; });
  same.WX.location.set(35, -97, 'saved', { name: 'Home' });
  assert.strictEqual(moves, 0, 'same-place choice emitted location');
  assert.strictEqual(same.$('locSourceTag').textContent, 'saved');
  assert.strictEqual(same.stored.get('location').name, 'Home');
  // Wording is kept: checked state did not change on a same-place choice.
  assert.strictEqual(same.$('locText').textContent, 'Home · weather not checked.');
  same.WX.location.set(36, -97, 'saved', { name: 'Elsewhere' });
  assert.strictEqual(moves, 1, 'real move did not emit location');

  // #51: same place, previously "checked" wording is not flipped; and with no
  // map yet the same-place path creates it through the public ensure().
  const checked = boot({ storage: { location: { lat: 35, lon: -97, source: 'manual', name: null } } });
  checked.$('locText').textContent = 'Home.';
  let ensured = 0;
  checked.WX.mapview.ensure = () => { ensured++; return {}; };
  checked.WX.location.set(35, -97, 'saved', { name: 'Home' });
  assert.strictEqual(checked.$('locText').textContent, 'Home.', 'same-place flipped to not-checked');
  assert.strictEqual(ensured, 1, 'same-place with no map did not ensure() it');

  console.log('PASS location GPS/search races, strict saved places, schema-safe geocoding, and proxy policy');
})().catch(e => {
  console.error('FAIL ' + e.message);
  process.exitCode = 1;
});
