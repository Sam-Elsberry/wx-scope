'use strict';

// D12-D14: failed products must not remain authoritative, production-style
// CORS filtering must exercise the unverified clock path, and observations may
// commit only under the metadata generation they started with.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, innerHTML: '', textContent: '', hidden: false, checked: false,
    disabled: false, onclick: null, onchange: null,
    attributes: Object.create(null), scrollLeft: 0,
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name]; },
    focus() { context.document.activeElement = this; },
    contains(node) { return node && (node === this ||
      (id === 'hourlyCells' && /^hourlyPeriod/.test(node.id)) ||
      (id === 'hourlyDetail' && /^hourlyDetail/.test(node.id))); }
  });
  return elements.get(id);
}

const storage = new Map();
const listeners = Object.create(null);
let route = url => { throw new Error('unexpected request ' + url); };
let discardedResponses = 0;
const requestedUrls = [];
let timerSequence = 0;
const timers = new Map();
function setFakeTimeout(fn) {
  const id = ++timerSequence;
  timers.set(id, fn);
  return id;
}
function clearFakeTimeout(id) { timers.delete(id); }

// Date may exist on the wire, but it is not exposed by NWS CORS. This models
// what browser JavaScript receives instead of Node's unrestricted headers.
function response(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get() { return null; } },
    async json() { return body; }
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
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
  // core.js owns these formatters; the exact strings are tested in conditions-units.
  fmtSpeed: kmh => Math.round(kmh) + ' km/h',
  fmtDistKm: km => km + ' km',
  fmtHeightM: m => Math.round(m) + ' m',
  setUnits(next) { WX.store.set('units', next); WX.emit('units', { units: next }); },
  discardResponse() { discardedResponses++; },
  geo: { COMPASS: ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE',
    'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'] },
  on(name, fn) { (listeners[name] || (listeners[name] = [])).push(fn); },
  emit(name, payload) { (listeners[name] || []).forEach(fn => fn(payload)); },
  singleFlight(fn, keyOf) {
    const active = new Map();
    return function (...args) {
      const key = keyOf ? keyOf(...args) : '';
      if (active.has(key)) return active.get(key);
      const promise = Promise.resolve().then(() => fn(...args));
      active.set(key, promise);
      promise.then(
        () => { if (active.get(key) === promise) active.delete(key); },
        () => { if (active.get(key) === promise) active.delete(key); }
      );
      return promise;
    };
  },
  store: {
    get(key, fallback) { return storage.has(key) ? JSON.parse(storage.get(key)) : fallback; },
    set(key, value) { storage.set(key, JSON.stringify(value)); },
    del(key) { storage.delete(key); },
    keys(prefix) { return Array.from(storage.keys()).filter(key => key.startsWith(prefix)); },
    typed(key, accept, fallback) {
      if (!storage.has(key)) return fallback;
      let value;
      try { value = JSON.parse(storage.get(key)); }
      catch (e) { storage.delete(key); return fallback; }
      if (accept(value)) return value;
      storage.delete(key);
      return fallback;
    },
    bool(key, fallback) { return this.typed(key, v => v === true || v === false, fallback === true); },
    pick(key, allowed, fallback) { return this.typed(key, v => allowed.includes(v), fallback); },
    int(key, min, max, fallback) {
      return this.typed(key, v => Number.isInteger(v) && v >= min && v <= max, fallback);
    }
  },
  trackedFetch(url) { requestedUrls.push(url); return route(url); }
};

const OLD_FORECAST = 'https://api.weather.gov/gridpoints/OLD/1,1/forecast';
const OLD_HOURLY = OLD_FORECAST + '/hourly';
const NEW_FORECAST = 'https://api.weather.gov/gridpoints/NEW/2,2/forecast';
const NEW_HOURLY = NEW_FORECAST + '/hourly';
const OLD_OBS = 'https://api.weather.gov/stations/KOLD/observations/latest';
const NEW_OBS = 'https://api.weather.gov/stations/KNEW/observations/latest';
const POINTS = 'https://api.weather.gov/points/40.0000,-75.0000';
const STATIONS = 'https://api.weather.gov/gridpoints/NEW/2,2/stations';

storage.set('wx.40.0000,-75.0000', JSON.stringify({
  v: 4,
  cachedAt: Date.now(),
  station: 'KOLD',
  stationName: 'Old Field',
  city: 'Old City, PA',
  timeZone: 'America/New_York',
  forecastUrl: OLD_FORECAST,
  hourlyUrl: OLD_HOURLY
}));

const context = {
  window: { WX }, document: { getElementById: element },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, DOMException, console, setTimeout: setFakeTimeout, clearTimeout: clearFakeTimeout,
  setInterval: () => 1, clearInterval() {}
};
vm.runInNewContext(
  fs.readFileSync(path.join(__dirname, '..', 'js', 'conditions.js'), 'utf8'),
  context,
  { filename: 'conditions.js' }
);

function observation(description) {
  return response(200, { properties: {
    timestamp: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    textDescription: description,
    temperature: { value: 20 },
    windSpeed: { value: null }
  } });
}

(async () => {
  WX.conditions.initUI();

  // K05: the start card in ui.js has always subscribed to `conditions`, but
  // nothing emitted it, so a conditions-only check left the card saying
  // "Weather not checked for X" over a panel showing current conditions.
  const checkedEvents = [];
  WX.on('conditions', payload => checkedEvents.push(payload));

  // D12 observation: the failed attempt replaces both DOM and model.
  route = url => {
    assert.strictEqual(url, OLD_OBS);
    return observation('Clear');
  };
  await WX.conditions.refresh();
  assert.match(element('condBody').innerHTML, /Clear/);
  assert.match(WX.conditions.summary(), /Clear/);
  assert.strictEqual(checkedEvents.length, 1,
    'K05: a committed observation announced nothing, so the start card never learned of it');
  assert.strictEqual(checkedEvents[0].checked, true);

  route = url => {
    assert.strictEqual(url, OLD_OBS);
    return response(503, {});
  };
  await WX.conditions.refresh();
  const observationFailure = element('condBody').innerHTML;
  assert.match(observationFailure, /Could not read conditions/);
  assert.strictEqual(WX.conditions.summary(), null,
    'failed refresh left the old observation authoritative to summaries');
  assert.strictEqual(checkedEvents.length, 2,
    'K05: a failed refresh cleared the observation without telling the start card');
  assert.strictEqual(checkedEvents[1].checked, false,
    'K05: a failed refresh left the card claiming this place had been checked');
  element('unitsToggle').onclick();
  assert.strictEqual(element('condBody').innerHTML, observationFailure,
    'unit toggle resurrected the observation replaced by a failure');

  // D12 / I03: retained periods keep their dates and a persistent failed-refresh
  // warning; unit changes cannot replace the failure with a success claim.
  route = url => {
    assert.strictEqual(url, OLD_FORECAST);
    return response(200, { properties: { periods: [{
      startTime: new Date().toISOString(), endTime: new Date(Date.now() + 3600000).toISOString(),
      name: 'Tonight', temperature: 68, temperatureUnit: 'F', shortForecast: 'Clear'
    }] } });
  };
  await element('forecastRefreshBtn').onclick();
  assert.match(element('forecastBox').innerHTML, /Tonight/);
  // These are paid actions whose only other feedback is repainted markup.
  assert.match(element('condAnnounce').textContent, /^Forecast updated: 1 period\./,
    'a completed forecast was never announced');
  route = () => response(200, { properties: { periods: [null] } });
  await element('forecastRefreshBtn').onclick();
  const forecastFailure = element('forecastStatus').innerHTML;
  assert.match(forecastFailure, /could not update.*retained forecast/);
  assert.match(element('forecastBox').innerHTML, /Tonight/);
  assert.match(element('condAnnounce').textContent, /^Forecast unavailable:/,
    'a failed forecast was left announced as a success');
  const afterForecastFailure = element('condAnnounce').textContent;
  element('unitsToggle').onclick();
  assert.strictEqual(element('forecastStatus').innerHTML, forecastFailure,
    'unit toggle erased the retained forecast failure/provenance');
  assert.strictEqual(element('condAnnounce').textContent, afterForecastFailure,
    'a unit repaint spoke over the live region without any new result');

  route = url => {
    assert.strictEqual(url, OLD_HOURLY);
    return response(200, { properties: { periods: [{
      startTime: new Date().toISOString(), endTime: new Date(Date.now() + 3600000).toISOString(), temperature: 68, temperatureUnit: 'F',
      shortForecast: 'Rain', probabilityOfPrecipitation: { value: 80 }
    }] } });
  };
  await element('hourlyRefreshBtn').onclick();
  assert.match(element('hourlyCells').innerHTML, /80%/);
  assert.match(element('condAnnounce').textContent, /^Hourly forecast updated: 1 hour\./,
    'a completed hourly forecast was never announced');
  route = () => response(200, { properties: { periods: [null] } });
  await element('hourlyRefreshBtn').onclick();
  const hourlyFailure = element('hourlyStatus').innerHTML;
  assert.match(hourlyFailure, /could not update.*retained forecast/);
  assert.match(element('condAnnounce').textContent, /^Hourly forecast unavailable:/,
    'a failed hourly forecast was left announced as a success');
  element('unitsToggle').onclick();
  assert.strictEqual(element('hourlyStatus').innerHTML, hourlyFailure,
    'unit toggle erased the retained hourly failure/provenance');

  // D13: a successful live-shaped response has no script-readable Date and
  // must say explicitly that its age comes only from the device clock.
  route = () => observation('Mostly Clear');
  await WX.conditions.refresh();
  assert.match(element('condBody').innerHTML, /unverified/,
    'CORS-filtered NWS response asserted a verified source-clock age');
  assert.match(WX.conditions.summary(), /unverified/,
    'clipboard summary discarded the observation freshness warning');

  // Observation age must keep advancing without a unit toggle or another
  // network request. Run the scheduled minute repaint against a later clock.
  const beforeAge = element('condBody').innerHTML;
  const ageTimer = Array.from(timers.values()).at(-1);
  assert.strictEqual(typeof ageTimer, 'function', 'observation age repaint was not scheduled');
  const realNow = Date.now;
  const then = realNow();
  Date.now = () => then + 2 * 60 * 60 * 1000;
  try { ageTimer(); } finally { Date.now = realNow; }
  assert.notStrictEqual(element('condBody').innerHTML, beforeAge,
    'observation age stayed frozen after its scheduled repaint');

  route = () => response(200, {});
  await WX.conditions.refresh();
  assert.match(element('condBody').innerHTML, /unreadable response/);
  assert.match(element('condStatus').innerHTML, /malformed observation response/);
  assert.strictEqual(WX.conditions.summary(), null,
    'malformed successful observation retained authoritative data');

  // D14: while KOLD observation JSON is delayed, a forecast 404 remaps the
  // same coordinates to KNEW. The old response must not overwrite that map.
  const oldObservation = deferred();
  route = url => {
    if (url === OLD_OBS) return oldObservation.promise;
    if (url === OLD_FORECAST) return response(404, {});
    if (url === POINTS) return response(200, { properties: {
      observationStations: STATIONS,
      timeZone: 'America/New_York',
      forecast: NEW_FORECAST,
      forecastHourly: NEW_HOURLY,
      relativeLocation: { properties: { city: 'New City', state: 'PA' } }
    } });
    if (url.startsWith(STATIONS)) return response(200, { features: [{ properties: {
      stationIdentifier: 'KNEW', name: 'New Field'
    } }] });
    if (url === NEW_FORECAST) return response(200, { properties: { periods: [{
      startTime: new Date().toISOString(), endTime: new Date(Date.now() + 3600000).toISOString(),
      name: 'Today', temperature: 70, temperatureUnit: 'F', shortForecast: 'Sunny'
    }] } });
    throw new Error('unexpected request ' + url);
  };

  const pendingObservation = WX.conditions.refresh();
  await Promise.resolve();
  await Promise.resolve();
  const remap = element('forecastRefreshBtn').onclick();
  await remap;
  oldObservation.resolve(observation('Old-station rain'));
  await pendingObservation;

  assert.strictEqual(WX.conditions.summary(), null,
    'delayed KOLD observation became authoritative after KNEW remap');
  assert.doesNotMatch(element('condBody').innerHTML, /Old-station rain|KOLD/,
    'delayed observation painted the old station after metadata changed');
  assert.match(element('condBody').innerHTML, /Station mapping changed/);
  assert.match(element('forecastBox').innerHTML, /Today/);

  /* The mirror of D14, and the reason these flights are keyed the way they are.
     While a forecast response is delayed, an ordinary observation refresh
     remaps the same coordinates. The forecast continuation must discard its
     result — it belongs to a mapping that no longer exists — but a press made
     during that window joins the very same flight, so both presses resolve
     having done nothing. Discarding is correct; discarding *silently* is not. */
  // H02: an equivalent remap does not invalidate the paid response. A generation
  // change protects metadata writes; product commits use their resource URL.
  const delayedForecast = deferred();
  route = url => {
    if (url === NEW_FORECAST) return delayedForecast.promise;
    if (url === NEW_OBS) return response(404, {});          // forces the refresh to remap
    if (url === POINTS) return response(200, { properties: {
      observationStations: STATIONS,
      timeZone: 'America/New_York',
      forecast: NEW_FORECAST,
      forecastHourly: NEW_HOURLY,
      relativeLocation: { properties: { city: 'New City', state: 'PA' } }
    } });
    if (url.startsWith(STATIONS)) return response(200, { features: [{ properties: {
      stationIdentifier: 'KNEW', name: 'New Field'
    } }] });
    throw new Error('unexpected request ' + url);
  };
  element('condAnnounce').textContent = '';
  const abandonedForecast = element('forecastRefreshBtn').onclick();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  const joinedPress = element('forecastRefreshBtn').onclick();
  await WX.conditions.refresh();                            // remaps underneath it
  delayedForecast.resolve(response(200, { properties: { periods: [{
    startTime: new Date().toISOString(), endTime: new Date(Date.now() + 3600000).toISOString(),
    name: 'Same mapping Today', temperature: 70, temperatureUnit: 'F', shortForecast: 'Sunny'
  }] } }));
  await abandonedForecast;
  await joinedPress;
  assert.match(element('forecastBox').innerHTML, /Same mapping Today/,
    'an equivalent mapping discarded the already-downloaded forecast');
  assert.match(element('condAnnounce').textContent, /^Forecast updated:/,
    'the retained same-resource response was not announced');

  // Coordinates are not a location lifetime. Returning A -> B -> A while the
  // first A observation is pending must start a new read, not join the stale
  // promise merely because its raw coordinate key matches again.
  const firstVisitA = deferred();
  let returnCalls = 0;
  route = url => {
    assert.strictEqual(url, NEW_OBS);
    return ++returnCalls === 1 ? firstVisitA.promise : observation('Current return to A');
  };
  const staleVisit = WX.conditions.refresh();
  for (let i = 0; i < 8 && returnCalls < 1; i++) await Promise.resolve();
  WX.state.lat = 41; WX.state.lon = -76;
  WX.emit('location', { lat: 41, lon: -76 });
  WX.state.lat = 40; WX.state.lon = -75;
  WX.emit('location', { lat: 40, lon: -75 });
  await WX.conditions.refresh();
  assert.strictEqual(returnCalls, 2, 'returning to A joined the first visit\'s stale flight');
  assert.match(WX.conditions.summary(), /Current return to A/);
  firstVisitA.resolve(observation('Stale first visit to A'));
  await staleVisit;
  assert.doesNotMatch(WX.conditions.summary(), /Stale first visit/,
    'the first visit to A overwrote the later A lifetime');

  // F09: metadata persistence needs the same exact location lifetime as the
  // UI continuation. An old A resolver can reach its station-list await, then
  // A -> B -> A can install a newer mapping under the same coordinate key.
  // Resolving the old station list last must not roll the cache back.
  const CACHE_RACE_KEY = 'wx.44.0000,-79.0000';
  const CACHE_RACE_POINTS = 'https://api.weather.gov/points/44.0000,-79.0000';
  const OLD_STATIONS_2 = 'https://api.weather.gov/gridpoints/OLD2/1,1/stations';
  const NEW_STATIONS_2 = 'https://api.weather.gov/gridpoints/NEW2/2,2/stations';
  const NEW_OBS_2 = 'https://api.weather.gov/stations/KNEW2/observations/latest';
  const staleStationList = deferred();
  let cacheRacePoints = 0, oldStationCalls = 0;
  storage.delete(CACHE_RACE_KEY);
  WX.state.lat = 44; WX.state.lon = -79;
  WX.emit('location', { lat: 44, lon: -79 });
  route = url => {
    if (url === CACHE_RACE_POINTS) {
      const old = ++cacheRacePoints === 1;
      const office = old ? 'OLD2' : 'NEW2';
      return response(200, { properties: {
        observationStations: old ? OLD_STATIONS_2 : NEW_STATIONS_2,
        timeZone: 'America/New_York',
        forecast: 'https://api.weather.gov/gridpoints/' + office + '/1,1/forecast',
        forecastHourly: 'https://api.weather.gov/gridpoints/' + office + '/1,1/forecast/hourly',
        relativeLocation: { properties: { city: old ? 'Old Two' : 'New Two', state: 'PA' } }
      } });
    }
    if (url.startsWith(OLD_STATIONS_2)) {
      oldStationCalls++;
      return staleStationList.promise;
    }
    if (url.startsWith(NEW_STATIONS_2)) return response(200, { features: [{ properties: {
      stationIdentifier: 'KNEW2', name: 'New Field Two'
    } }] });
    if (url === NEW_OBS_2) return observation('New A lifetime');
    throw new Error('unexpected request ' + url);
  };
  const discardedBeforeCacheRace = discardedResponses;
  const staleMetadata = WX.conditions.refresh();
  for (let i = 0; i < 16 && oldStationCalls < 1; i++) await Promise.resolve();
  assert.strictEqual(oldStationCalls, 1, 'old A metadata did not reach its station-list await');
  WX.state.lat = 45; WX.state.lon = -80;
  WX.emit('location', { lat: 45, lon: -80 });
  WX.state.lat = 44; WX.state.lon = -79;
  WX.emit('location', { lat: 44, lon: -79 });
  await WX.conditions.refresh();
  assert.strictEqual(WX.store.get(CACHE_RACE_KEY, null).station, 'KNEW2');
  staleStationList.resolve(response(200, { features: [{ properties: {
    stationIdentifier: 'KOLD2', name: 'Old Field Two'
  } }] }));
  await staleMetadata;
  assert.strictEqual(WX.store.get(CACHE_RACE_KEY, null).station, 'KNEW2',
    'the first A lifetime overwrote the returned-to-A metadata cache');
  assert.strictEqual(discardedResponses, discardedBeforeCacheRace + 1,
    'the stale A station-list response was abandoned without being discarded');
  assert.match(WX.conditions.summary(), /New A lifetime/);

  function installOverlapMeta(lat, lon, station, office) {
    storage.set('wx.' + lat.toFixed(4) + ',' + lon.toFixed(4), JSON.stringify({
      v: 4, cachedAt: Date.now(), station: station, stationName: station,
      city: 'Overlap, PA', timeZone: 'America/New_York',
      forecastUrl: 'https://api.weather.gov/gridpoints/' + office + '/1,1/forecast',
      hourlyUrl: 'https://api.weather.gov/gridpoints/' + office + '/1,1/forecast/hourly'
    }));
    WX.state.lat = lat; WX.state.lon = lon;
    WX.emit('location', { lat: lat, lon: lon });
    return 'https://api.weather.gov/stations/' + station + '/observations/latest';
  }

  // F07, manual -> automatic: the alert-linked request joins the button's
  // operation. There is one paid request, one owner and no early button release.
  const MANUAL_FIRST_OBS = installOverlapMeta(46, -81, 'KMAN1', 'MAN1');
  const manualFirstResponse = deferred();
  let manualFirstCalls = 0;
  route = url => {
    assert.strictEqual(url, MANUAL_FIRST_OBS);
    manualFirstCalls++;
    return manualFirstResponse.promise;
  };
  const manualFirst = WX.conditions.refresh();
  for (let i = 0; i < 8 && manualFirstCalls < 1; i++) await Promise.resolve();
  assert.strictEqual(element('condBtn').disabled, true);
  const automaticJoin = WX.conditions.refresh({ auto: true });
  assert.strictEqual(automaticJoin, manualFirst,
    'automatic conditions did not join the live manual operation');
  for (let i = 0; i < 4; i++) await Promise.resolve();
  assert.strictEqual(manualFirstCalls, 1, 'manual -> automatic overlap duplicated the observation');
  assert.strictEqual(element('condBtn').disabled, true, 'the live owner released its button early');
  manualFirstResponse.resolve(observation('Manual-first overlap'));
  await Promise.all([manualFirst, automaticJoin]);
  assert.match(WX.conditions.summary(), /Manual-first overlap/);
  assert.strictEqual(element('condBtn').disabled, false);

  // F07, automatic -> manual: a manual press promotes and joins usable
  // automatic work instead of superseding it and discarding its paid result.
  const AUTO_FIRST_OBS = installOverlapMeta(47, -82, 'KAUTO1', 'AUTO1');
  const autoFirstResponse = deferred();
  let autoFirstCalls = 0;
  route = url => {
    assert.strictEqual(url, AUTO_FIRST_OBS);
    autoFirstCalls++;
    return autoFirstResponse.promise;
  };
  const autoFirst = WX.conditions.refresh({ auto: true });
  for (let i = 0; i < 8 && autoFirstCalls < 1; i++) await Promise.resolve();
  const manualJoin = WX.conditions.refresh();
  assert.strictEqual(manualJoin, autoFirst,
    'manual conditions did not join the usable automatic operation');
  for (let i = 0; i < 4; i++) await Promise.resolve();
  assert.strictEqual(autoFirstCalls, 1, 'automatic -> manual overlap duplicated the observation');
  autoFirstResponse.resolve(observation('Auto-first overlap'));
  await Promise.all([autoFirst, manualJoin]);
  assert.match(WX.conditions.summary(), /Auto-first overlap/,
    'the joined automatic result was discarded by the manual press');
  assert.strictEqual(element('condBtn').disabled, false);

  // Crossing the cap while an automatic request is already on the wire does
  // not make that paid response worthless. A manual press promotes and joins
  // the owner, authorizing it to finish without issuing an identical request.
  // Supersession remains reserved for an owner that actually reached a cap
  // guard and marked itself stopped.
  const CAP_POINTS = 'https://api.weather.gov/points/42.0000,-77.0000';
  const CAP_STATIONS = 'https://api.weather.gov/gridpoints/CAP/1,1/stations';
  const CAP_FORECAST = 'https://api.weather.gov/gridpoints/CAP/1,1/forecast';
  const CAP_HOURLY = CAP_FORECAST + '/hourly';
  const CAP_OBS = 'https://api.weather.gov/stations/KCAP/observations/latest';
  WX.state.lat = 42; WX.state.lon = -77;
  WX.emit('location', { lat: 42, lon: -77 });
  const autoPoints = deferred(), manualObservation = deferred();
  let pointCalls = 0, stationCalls = 0, observationCalls = 0;
  route = url => {
    if (url === CAP_POINTS) {
      pointCalls++;
      if (pointCalls === 1) return autoPoints.promise;
      return response(200, { properties: {
        observationStations: CAP_STATIONS, timeZone: 'America/New_York',
        forecast: CAP_FORECAST, forecastHourly: CAP_HOURLY,
        relativeLocation: { properties: { city: 'Cap City', state: 'PA' } }
      } });
    }
    if (url.startsWith(CAP_STATIONS)) {
      stationCalls++;
      return response(200, { features: [{ properties: {
        stationIdentifier: 'KCAP', name: 'Cap Field'
      } }] });
    }
    if (url === CAP_OBS) { observationCalls++; return manualObservation.promise; }
    throw new Error('unexpected request ' + url);
  };
  WX.data.capHit = false;
  const discardedBeforeCapOwner = discardedResponses;
  const pendingAuto = WX.conditions.refresh({ auto: true });
  for (let i = 0; i < 8 && pointCalls < 1; i++) await Promise.resolve();
  WX.data.capHit = true;
  const pendingManual = WX.conditions.refresh();
  assert.strictEqual(pendingManual, pendingAuto,
    'cap crossing made a manual press duplicate a still-usable automatic request');
  for (let i = 0; i < 4; i++) await Promise.resolve();
  assert.strictEqual(pointCalls, 1, 'cap crossing duplicated the live points request');
  autoPoints.resolve(response(200, { properties: {
    observationStations: CAP_STATIONS, timeZone: 'America/New_York',
    forecast: CAP_FORECAST, forecastHourly: CAP_HOURLY,
    relativeLocation: { properties: { city: 'Cap City', state: 'PA' } }
  } }));
  for (let i = 0; i < 16 && observationCalls < 1; i++) await Promise.resolve();
  assert.strictEqual(pointCalls, 1, 'the promoted owner restarted metadata resolution');
  assert.strictEqual(stationCalls, 1, 'the promoted manual owner did not finish metadata resolution');
  assert.strictEqual(observationCalls, 1, 'the promoted manual observation did not start');
  assert.strictEqual(discardedResponses, discardedBeforeCapOwner,
    'the usable in-flight points response was discarded during promotion');
  assert.strictEqual(element('condBtn').disabled, true,
    'the promoted owner released the button while its observation was live');
  manualObservation.resolve(observation('Manual-authorized cap crossing'));
  await Promise.all([pendingAuto, pendingManual]);
  assert.match(WX.conditions.summary(), /Manual-authorized cap crossing/,
    'the promoted automatic result was discarded');
  assert.strictEqual(element('condBtn').disabled, false);
  assert.strictEqual(WX.test.conditionsRefreshDecision({ auto: true, capStopped: false }, false),
    'promote', 'a usable automatic owner is not promoted');
  assert.strictEqual(WX.test.conditionsRefreshDecision({ auto: true, capStopped: true }, false),
    'supersede', 'an actually cap-stopped automatic owner cannot be superseded');
  WX.data.capHit = false;

  // H02 in both directions: a forecast/hourly remap that keeps the station
  // must accept its in-flight observation and preserve the newer product URLs.
  for (const [index, product] of ['forecast', 'hourly'].entries()) {
    const lat = 48 + index, lon = -83 - index;
    const obsUrl = installOverlapMeta(lat, lon, 'KSAME' + index, 'SAME' + index);
    const oldBase = 'https://api.weather.gov/gridpoints/SAME' + index + '/1,1/forecast';
    const newBase = 'https://api.weather.gov/gridpoints/SAME' + index + '/2,2/forecast';
    const delayed = deferred();
    const pointsUrl = 'https://api.weather.gov/points/' + lat.toFixed(4) + ',' + lon.toFixed(4);
    const stationsUrl = 'https://api.weather.gov/gridpoints/SAME' + index + '/2,2/stations';
    const productUrl = base => base + (product === 'hourly' ? '/hourly' : '');
    route = url => {
      if (url === obsUrl) return delayed.promise;
      if (url === productUrl(oldBase)) return response(404, {});
      if (url === pointsUrl) return response(200, { properties: {
        observationStations: stationsUrl, timeZone: 'America/New_York',
        forecast: newBase, forecastHourly: newBase + '/hourly'
      } });
      if (url.startsWith(stationsUrl)) return response(200, { features: [{ properties: {
        stationIdentifier: 'KSAME' + index, name: 'Same station'
      } }] });
      if (url === productUrl(newBase)) return response(200, { properties: { periods: [{
        name: 'Tonight', startTime: new Date().toISOString(),
        endTime: new Date(Date.now() + 3600000).toISOString(),
        temperature: 70, temperatureUnit: 'F', shortForecast: 'New grid, same station'
      }] } });
      throw new Error('unexpected same-station request ' + url);
    };
    const pending = WX.conditions.refresh();
    for (let n = 0; n < 8; n++) await Promise.resolve();
    await element(product + 'RefreshBtn').onclick();
    delayed.resolve(observation('Retained ' + product + ' sibling observation'));
    await pending;
    assert.match(WX.conditions.summary(), new RegExp('Retained ' + product));
    assert.doesNotMatch(element('condBody').innerHTML, /reading nearest|spin/);
    assert.strictEqual(element('condStatus').textContent, '');
    assert.strictEqual(WX.store.get('wx.' + lat.toFixed(4) + ',' + lon.toFixed(4)).forecastUrl, newBase,
      'the observation rolled newer sibling metadata back');
  }

  // I03 / I04 / Q07 / Q16: dated forecasts expire locally and visibility is an
  // independent, free action. This clock crosses midnight in New York.
  const originalNow = Date.now;
  let now = Date.parse('2030-01-02T04:30:00Z');
  Date.now = () => now;
  try {
    installOverlapMeta(52, -85, 'KTIME', 'TIME');
    if (element('unitsToggle').textContent === '°C') element('unitsToggle').onclick();
    const record = (start, end, name = 'Tonight') => ({
      name, startTime: start, endTime: end, temperature: 68, temperatureUnit: 'F',
      shortForecast: 'Light rain', detailedForecast: 'A long forecast that remains fully readable without a hover or another request.',
      probabilityOfPrecipitation: { value: 0 }
    });
    const past = record('2029-12-31T04:30:00Z', '2029-12-31T05:30:00Z');
    route = () => response(200, { properties: { generatedAt: '2029-12-31T04:00:00Z', periods: [past] } });
    await element('forecastBtn').onclick();
    assert.match(element('forecastBox').innerHTML, /Dec 30, 2029/);
    assert.match(element('forecastBox').innerHTML, /Expired/);
    assert.match(element('forecastStatus').textContent, /Expired forecast.*Issued.*retrieved.*unverified/);
    assert.match(element('condAnnounce').textContent, /all periods have expired/,
      'an expired successful response announced an ordinary update');
    assert.match(element('forecastBox').innerHTML, /fully readable without a hover/);
    await element('hourlyBtn').onclick();
    assert.match(element('hourlyCells').innerHTML, /Expired/);
    assert.match(element('hourlyCells').innerHTML, /Chance of precipitation 0%/);
    const beforeHide = requestedUrls.length;
    element('hourlyCloseBtn').onclick();
    assert.strictEqual(element('hourlyRow').hidden, true);
    assert.strictEqual(context.document.activeElement.id, 'hourlyBtn');
    element('unitsToggle').onclick();
    assert.strictEqual(element('hourlyRow').hidden, true, 'unit changes reopened a dismissed strip');
    assert.match(element('hourlyCells').innerHTML, /20°C/);
    await element('hourlyBtn').onclick();
    assert.strictEqual(element('hourlyRow').hidden, false);
    assert.strictEqual(requestedUrls.length, beforeHide, 'showing cached hourly made a paid request');
    element('forecastCloseBtn').onclick();
    element('unitsToggle').onclick();
    assert.strictEqual(element('forecastBox').hidden, true);
    await element('forecastBtn').onclick();
    assert.strictEqual(requestedUrls.length, beforeHide, 'showing cached forecast made a paid request');
    assert.match(element('forecastBtn').textContent, /Hide forecast · free/);
    assert.match(element('forecastRefreshBtn').textContent, /Refresh forecast \(~1.5 KB; up to ~10.5 KB remap/);

    const future = [
      record('2030-01-02T04:00:00Z', '2030-01-02T05:00:00Z'),
      record('2030-01-02T05:00:00Z', '2030-01-02T06:00:00Z', 'Early morning')
    ];
    route = () => response(200, { properties: { updateTime: '2030-01-02T03:00:00Z', periods: future } });
    await element('forecastRefreshBtn').onclick();
    await element('hourlyRefreshBtn').onclick();
    assert.match(element('hourlyCells').innerHTML, /Jan 1, 2030/);
    assert.match(element('hourlyCells').innerHTML, /Jan 2, 2030/);
    assert.doesNotMatch(element('forecastStatus').textContent, /Expired forecast/);

    // Buttons expose already-fetched detail to keyboard activation. Repainting
    // units keeps the same selected hour and the focus target/scroll position.
    const hourButton = element('hourlyPeriod0');
    hourButton.setAttribute('data-hour', '0');
    hourButton.closest = () => hourButton;
    element('hourlyCells').onclick({ target: hourButton });
    assert.strictEqual(element('hourlyDetail').hidden, false);
    assert.strictEqual(context.document.activeElement.id, 'hourlyDetail');
    assert.match(element('hourlyDetailBody').textContent, /Chance of precipitation: 0%/);
    element('unitsToggle').onclick();
    assert.strictEqual(context.document.activeElement.id, 'hourlyDetail');
    assert.match(element('hourlyDetailBody').textContent, /20°C/);
    assert.match(element('hourlyCells').innerHTML, /aria-expanded="true"/);
    let prevented = false, stopped = false;
    element('hourlyDetail').onkeydown({ key: 'Escape', preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; } });
    assert.ok(prevented && stopped, 'Escape leaked out of the innermost detail');
    assert.strictEqual(element('hourlyDetail').hidden, true);
    assert.strictEqual(context.document.activeElement.id, 'hourlyPeriod0');
    element('hourlyCells').scrollLeft = 180;
    element('unitsToggle').onclick();
    assert.strictEqual(context.document.activeElement.id, 'hourlyPeriod0');
    assert.strictEqual(element('hourlyCells').scrollLeft, 180);

    const beforeAging = requestedUrls.length;
    const lastAnnouncement = element('condAnnounce').textContent;
    now = Date.parse('2030-01-02T06:01:00Z');
    const dueTimers = Array.from(timers.values());
    for (const timer of dueTimers) timer();
    assert.match(element('forecastStatus').textContent, /Expired forecast/);
    assert.match(element('hourlyStatus').textContent, /Expired forecast/);
    assert.match(element('hourlyCells').innerHTML, /Expired/);
    assert.strictEqual(requestedUrls.length, beforeAging, 'local expiry caused a request');
    assert.strictEqual(element('condAnnounce').textContent, lastAnnouncement,
      'ordinary age ticks overwrote the action announcement');
    assert.strictEqual(context.document.activeElement.id, 'hourlyPeriod0');

    // A failed replacement keeps the old issue time and visible failure even
    // after units/timers; no result can look newly current merely from a retry.
    route = () => response(503, {});
    await element('forecastRefreshBtn').onclick();
    assert.match(element('forecastStatus').innerHTML, /could not update.*retained forecast.*Expired forecast/);
    assert.match(element('forecastStatus').innerHTML, /<summary[^>]*>Details<\/summary>/);
    assert.match(element('forecastRefreshBtn').textContent, /^Retry forecast/);
    element('unitsToggle').onclick();
    assert.match(element('forecastStatus').innerHTML, /Issued Jan 1, 2030/);

    // Source correction is response-owned. generatedAt never verifies a clock;
    // a future issue timestamp is warned about instead of described as fresh.
    const periods = [past];
    const verified = WX.test.conditionsProductProvenance(periods, {
      retrievedAt: now, issuedAt: now - 3600000, skewMs: 0
    });
    assert.match(verified, /source-clock age/);
    assert.doesNotMatch(verified, /unverified/);
    const futureIssue = WX.test.conditionsProductProvenance(periods, {
      retrievedAt: now, issuedAt: now + 3600000, skewMs: null
    });
    assert.match(futureIssue, /issue time is in the future.*cannot be confirmed/);
    assert.match(futureIssue, /unverified/);
    assert.strictEqual(WX.test.validatedPeriods([{ ...past, endTime: 'not a date' }], 4, false), null);
    assert.strictEqual(WX.test.validatedPeriods([{ ...past, endTime: past.startTime }], 4, false), null);

    // Q15: duplicate refreshes share one operation; slow feedback persists,
    // hiding is allowed during work, and completion respects that newer choice.
    const slow = deferred();
    route = () => slow.promise;
    const beforeSlow = requestedUrls.length;
    const first = element('hourlyRefreshBtn').onclick();
    const second = element('hourlyRefreshBtn').onclick();
    assert.strictEqual(first, second);
    for (let n = 0; n < 4; n++) await Promise.resolve();
    assert.strictEqual(requestedUrls.length, beforeSlow + 1);
    assert.strictEqual(element('hourlyRefreshBtn').disabled, true);
    const waiting = Array.from(timers.values()).at(-1);
    waiting();
    assert.match(element('hourlyStatus').textContent, /Still waiting/);
    element('hourlyCloseBtn').onclick();
    slow.resolve(response(200, { properties: { periods: future } }));
    await Promise.all([first, second]);
    assert.strictEqual(element('hourlyRow').hidden, true, 'a late success reopened a strip hidden while loading');
    assert.strictEqual(element('hourlyRefreshBtn').disabled, false);
  } finally { Date.now = originalNow; }
  // Both buttons fill a region elsewhere in the document, so they have to say
  // which one; without that the relationship exists only visually.
  const markup = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(markup, /id="forecastBtn"[^>]*aria-controls="forecastBox"/,
    'the forecast button does not identify the region it fills');
  assert.match(markup, /id="hourlyBtn"[^>]*aria-controls="hourlyRow"/,
    'the hourly button does not identify the strip it fills');

  console.log('PASS conditions failure provenance, CORS clock, refresh coordination, metadata ownership, and result announcements');
})().catch(error => {
  console.error('FAIL ' + (error && error.stack || error));
  process.exitCode = 1;
});
