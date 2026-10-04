'use strict';

// C07, C09 and C10: what the conditions metadata cache is allowed to contain,
// how often a permanently-404ing product is allowed to buy a fresh mapping,
// and which clock decides whether "current conditions" are current.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, innerHTML: '', textContent: '', hidden: false, checked: false,
    disabled: false, onclick: null, onchange: null, setAttribute() {}
  });
  return elements.get(id);
}

const storage = new Map();
const listeners = Object.create(null);
const requests = [];
let route = () => { throw new Error('no route installed'); };

function response(status, body) {
  return {
    status, ok: status >= 200 && status < 300,
    headers: { get(name) { return name === 'date' ? new Date().toUTCString() : null; } },
    async json() { return body; }
  };
}

const WX = {
  state: { lat: 40, lon: -75 },
  data: { capHit: false },
  $: element,
  hasLocation() { return true; },
  escapeHtml(value) { return String(value == null ? '' : value); },
  fmtAge(seconds) { return Math.round(seconds / 60) + 'm'; },
  clockOf() { return '1 PM'; },
  // core.js supplies this; conditions.js prints the daylight line from it and
  // radar.js uses it to explain a night-time satellite scene.
  sun: {
    times() { return { state: 'day', sunrise: 1000, sunset: 2000, transit: 1500 }; },
    isDark() { return false; }
  },
  stampOf(value) { return String(value); },
  setTimeZone() {},
  // core.js owns the app-wide units choice; mirror its contract here.
  units() { return WX.store.pick('units', ['imperial', 'metric'], 'imperial'); },
  setUnits(next) { WX.store.set('units', next); WX.emit('units', { units: next }); },
  discardResponse() {},
  geo: { COMPASS: ['N'] },
  on(name, fn) { (listeners[name] || (listeners[name] = [])).push(fn); },
  emit(name, payload) { (listeners[name] || []).forEach(fn => fn(payload)); },
  singleFlight(fn, keyOf) {
    const active = new Map();
    return function (...args) {
      const key = keyOf ? keyOf(...args) : '';
      if (active.has(key)) return active.get(key);
      const p = Promise.resolve().then(() => fn(...args));
      active.set(key, p);
      p.then(() => { if (active.get(key) === p) active.delete(key); },
        () => { if (active.get(key) === p) active.delete(key); });
      return p;
    };
  },
  store: {
    get(key, fallback) { return storage.has(key) ? JSON.parse(storage.get(key)) : fallback; },
    set(key, value) { storage.set(key, JSON.stringify(value)); },
    del(key) { storage.delete(key); },
    keys(prefix) { return Array.from(storage.keys()).filter(k => k.startsWith(prefix)); },
    typed(key, accept, fallback) {
      if (!storage.has(key)) return fallback;
      let value;
      try { value = JSON.parse(storage.get(key)); } catch (e) { storage.delete(key); return fallback; }
      if (accept(value)) return value;
      storage.delete(key);
      return fallback;
    },
    bool(key, fallback) { return this.typed(key, v => v === true || v === false, fallback === true); },
    pick(key, allowed, fallback) { return this.typed(key, v => allowed.indexOf(v) >= 0, fallback); },
    int(key, min, max, fallback) {
      return this.typed(key, v => Number.isInteger(v) && v >= min && v <= max, fallback);
    }
  },
  async trackedFetch(url) { requests.push(url); return route(url); }
};

const context = {
  window: { WX }, document: { getElementById: element },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, DOMException, console,
  // The daylight line re-renders on a plain interval; it spends nothing.
  setInterval: () => 1, clearInterval() {}
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'conditions.js'), 'utf8'),
  context, { filename: 'conditions.js' });

const T = WX.test;
const KEY = 'wx.40.0000,-75.0000';

function goodMeta(extra) {
  return Object.assign({
    v: 4, cachedAt: Date.now(), station: 'KTEST', stationName: 'Test Field', city: 'Test, PA',
    timeZone: 'America/New_York',
    forecastUrl: 'https://api.weather.gov/gridpoints/PHI/1,1/forecast',
    hourlyUrl: 'https://api.weather.gov/gridpoints/PHI/1,1/forecast/hourly'
  }, extra || {});
}

(async () => {
  /* ---------- C07: cached records obey the rules fresh ones do ---------- */

  assert.ok(T.validateConditionsMeta(goodMeta()), 'a valid record was rejected');
  assert.notStrictEqual(T.conditionsCacheKey(40.00004, -75), T.conditionsCacheKey(40.00014, -75),
    'nearby /points query identities still shared one metadata cache entry');

  const rejected = {
    'a version from another shape': goodMeta({ v: 2 }),
    'a non-numeric timestamp': goodMeta({ cachedAt: 'yesterday' }),
    'a timestamp far in the future': goodMeta({ cachedAt: Date.now() + 60 * 60 * 1000 }),
    'a record past its TTL': goodMeta({ cachedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 }),
    'a station identifier that is not one': goodMeta({ station: 'K TEST!' }),
    'a missing station': goodMeta({ station: undefined }),
    'a cross-origin forecast URL': goodMeta({ forecastUrl: 'https://evil.test/forecast' }),
    'an insecure NWS URL': goodMeta({ hourlyUrl: 'http://api.weather.gov/x/forecast/hourly' }),
    'a time zone no formatter accepts': goodMeta({ timeZone: 'Not/AZone' }),
    'a city that is not text': goodMeta({ city: 42 }),
    'a station name that is not text': goodMeta({ stationName: { name: 'x' } })
  };
  for (const why of Object.keys(rejected)) {
    assert.strictEqual(T.validateConditionsMeta(rejected[why]), null, 'accepted ' + why);
  }

  // A future-stamped record used to have a negative age and stay valid forever.
  storage.set(KEY, JSON.stringify(goodMeta({ cachedAt: Date.now() + 60 * 60 * 1000 })));
  WX.conditions.initUI();
  assert.strictEqual(storage.has(KEY), false,
    'a future-dated metadata record survived and would have been trusted indefinitely');

  /* ---------- C10: observation freshness follows the response clock ---------- */

  const HOUR = 3600 * 1000;
  const fiveMinutesAgoAtSource = new Date(Date.now() - HOUR - 5 * 60 * 1000).toISOString();

  let age = T.observationAge(fiveMinutesAgoAtSource, HOUR);   // device one hour fast
  assert.strictEqual(age.state, 'current', 'a current reading was marked stale by a fast device clock');
  assert.strictEqual(age.minutes, 5);

  age = T.observationAge(fiveMinutesAgoAtSource, null);
  assert.strictEqual(age.state, 'unverified',
    'an age with no corroborating source clock was asserted as established');
  assert.strictEqual(age.minutes, 65);
  assert.match(T.observationAgeText(age), /unverified/);

  const twoHoursAgo = new Date(Date.now() + HOUR - 2 * HOUR).toISOString();
  assert.strictEqual(T.observationAge(twoHoursAgo, -HOUR).state, 'stale',
    'an old reading was presented as current by a slow device clock');

  const ahead = T.observationAge(new Date(Date.now() + HOUR).toISOString(), 0);
  assert.strictEqual(ahead.state, 'future',
    'an implausibly future observation was clamped to zero minutes and shown as perfectly current');
  assert.strictEqual(ahead.minutes, null);
  assert.match(T.observationAgeText(ahead), /cannot be confirmed/);

  assert.strictEqual(T.observationAge(null, 0).state, 'unknown');
  assert.strictEqual(T.observationAge(new Date(Date.now() - 60 * 1000).toISOString(), 0).state, 'current');
  assert.strictEqual(T.conditionsResponseSkew({ headers: { get() {
    return new Date(Date.now() - 25 * HOUR).toUTCString();
  } } }), null, 'an implausible exposed response clock was trusted');

  /* ---------- C09: a permanent 404 must not buy a remap every attempt ---------- */

  const points = 'https://api.weather.gov/points/40.0000,-75.0000';
  const stations = 'https://api.weather.gov/gridpoints/PHI/1,1/stations';
  function metadataRoute(url) {
    if (url.startsWith(points)) {
      return response(200, { properties: {
        observationStations: stations, timeZone: 'America/New_York',
        forecast: 'https://api.weather.gov/gridpoints/PHI/1,1/forecast',
        forecastHourly: 'https://api.weather.gov/gridpoints/PHI/1,1/forecast/hourly',
        relativeLocation: { properties: { city: 'Test', state: 'PA' } }
      } });
    }
    if (url.startsWith(stations)) {
      return response(200, { features: [{ properties: { stationIdentifier: 'KTEST', name: 'Test Field' } }] });
    }
    return null;
  }

  function countPoints() { return requests.filter(url => url.startsWith(points)).length; }

  // Observations: the station is real, it simply has nothing recent.
  storage.clear();
  storage.set(KEY, JSON.stringify(goodMeta()));
  requests.length = 0;
  route = url => metadataRoute(url) || response(404, {});
  await WX.conditions.refresh();
  const firstRemaps = countPoints();
  assert.strictEqual(firstRemaps, 1, 'the first observation 404 did not re-resolve once as intended');
  await WX.conditions.refresh();
  assert.strictEqual(countPoints(), firstRemaps,
    'every later attempt paid for another points/stations remap to reach the same 404');
  assert.ok(storage.has(KEY), 'a valid mapping was discarded because the station had no observation');

  // The same asymmetry on a first visit: a freshly resolved station that 404s
  // was cached, so the *next* attempt started the remap cycle.
  storage.clear();
  requests.length = 0;
  await WX.conditions.refresh();
  const firstVisitRemaps = countPoints();
  assert.strictEqual(firstVisitRemaps, 1, 'the first visit did not resolve the mapping once');
  await WX.conditions.refresh();
  assert.strictEqual(countPoints(), firstVisitRemaps,
    'a freshly resolved station that 404s still triggered a remap on the next attempt');

  // Forecast and hourly: same rule, and the mapping the user just paid for is
  // kept rather than invalidated straight back out again.
  for (const product of ['forecast', 'hourly']) {
    storage.clear();
    storage.set(KEY, JSON.stringify(goodMeta()));
    requests.length = 0;
    route = url => metadataRoute(url) || response(410, {});
    WX.conditions.initUI();
    const load = product === 'forecast' ? element('forecastBtn').onclick : element('hourlyBtn').onclick;
    await load();
    const remaps = countPoints();
    assert.strictEqual(remaps, 1, product + ' did not re-resolve once on a 410');
    await load();
    assert.strictEqual(countPoints(), remaps,
      product + ' paid for another remap on every retry of a permanently missing product');
    assert.ok(storage.has(KEY),
      product + ' invalidated the mapping it had just paid to refresh');
  }

  // Audit regression: fresh metadata must pass the persisted-cache contract
  // before it can be stored or installed (not merely on the next page load).
  storage.clear();
  requests.length = 0;
  route = url => {
    if (url.startsWith(points)) return response(200, { properties: {
      observationStations: stations,
      timeZone: 'Not/AZone',
      forecast: 'https://api.weather.gov/gridpoints/PHI/1,1/forecast',
      forecastHourly: 'https://api.weather.gov/gridpoints/PHI/1,1/forecast/hourly'
    } });
    if (url.startsWith(stations)) return response(200, { features: [{ properties: {
      stationIdentifier: 'KTEST', name: 'Test Field'
    } }] });
    return response(500, {});
  };
  await WX.conditions.refresh();
  assert.strictEqual(storage.has(KEY), false,
    'invalid fresh metadata was persisted before validation');
  assert.match(element('condBody').innerHTML, /unreadable response/);
  assert.match(element('condStatus').innerHTML, /invalid conditions metadata/);

  console.log('PASS conditions cache/fresh validation, query identity, source clock, and bounded remaps');
})().catch(err => {
  console.error('FAIL ' + (err && err.message));
  process.exitCode = 1;
});
