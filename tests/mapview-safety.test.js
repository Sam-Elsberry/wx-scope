'use strict';

// Additional owned-path safety regressions: malformed alert coordinates must
// not coerce to (0,0), and offline town labels (#19, WX.gazetteer.placesIn())
// never touch the network on pan/zoom, only prompt for the one-time places
// index download when it is not yet loaded, and filter correctly by zoom,
// bounds and population.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const listeners = Object.create(null);
const elements = new Map();
function element(id) {
  if (!elements.has(id)) {
    const classes = new Set();
    elements.set(id, {
      id, checked: false, disabled: false, setAttribute() {}, textContent: '', title: '', hidden: false, style: {},
      classList: {
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
        contains(name) { return classes.has(name); }
      }
    });
  }
  return elements.get(id);
}

let now = 100000;
class FakeDate extends Date { static now() { return now; } }
let timerId = 0;
const timers = new Map();
function setTimer(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; }
function clearTimer(id) { timers.delete(id); }
async function runTimers() {
  while (timers.size) {
    const batch = Array.from(timers.values());
    timers.clear();
    for (const timer of batch) { now += Number(timer.ms) || 0; timer.fn(); await Promise.resolve(); }
    for (let i = 0; i < 8; i++) await Promise.resolve();
  }
}

const mapHandlers = Object.create(null);
let mapZoom = 11;
let mapCenter = { lat: 39.5, lng: -75.5 };
let mapOptions = null;
let basemapSource = null;
let basemapBefore = null;
const removedLayers = [];
const fakeMap = {
  setView(center, zoom) {
    if (Array.isArray(center)) mapCenter = { lat: center[0], lng: center[1] };
    else if (center && Number.isFinite(center.lat)) mapCenter = { lat: center.lat, lng: center.lng };
    if (Number.isFinite(zoom)) mapZoom = zoom;
    return this;
  },
  setZoom(value) { mapZoom = value; return this; },
  fitBounds() { mapZoom = 3; return this; },
  createPane() {}, getPane() { return { style: {} }; },
  on(names, fn) { for (const name of names.split(/\s+/)) mapHandlers[name] = fn; return this; },
  getZoom() { return mapZoom; },
  getBounds() { return { getSouth: () => 39, getWest: () => -76, getNorth: () => 40, getEast: () => -75 }; },
  getCenter() { return { lat: mapCenter.lat, lng: mapCenter.lng }; }, remove() {},
  removeLayer(layer) { removedLayers.push(layer); },
  // mapgl.js (#22): the basemap is a vector source plus style layers added to
  // the one MapLibre map, placed below the satellite pane.
  getMaplibreMap() { return fakeGl; },
  whenReady(fn) { fn(); return this; },
  beforeIdFor(pane) { return pane === 'basemapPane' ? 'wx-pane-satellite' : undefined; }
};

// The basemap is the app's most expensive source, so the test needs a real
// enough MapLibre stand-in to count how many times it is actually added.
let basemapBuilds = 0;
let basemapFails = false;
const glHandlers = Object.create(null);
const glSources = new Map();
const glLayers = new Set();
const fakeGl = {
  on(type, fn) { glHandlers[type] = fn; },
  addSource(id, spec) {
    if (basemapFails) throw new Error('renderer unavailable');
    if (glSources.has(id)) throw new Error('source ' + id + ' added twice');
    glSources.set(id, spec);
    if (id === 'openmaptiles') { basemapBuilds++; basemapSource = spec; }
  },
  addLayer(layer, before) { glLayers.add(layer.id); if (/^basemap-/.test(layer.id)) basemapBefore = before; },
  getLayer(id) { return glLayers.has(id) ? { id } : undefined; },
  removeLayer(id) { glLayers.delete(id); },
  getSource(id) { return glSources.get(id); },
  removeSource(id) { glSources.delete(id); }
};
function layer() { return { addTo() { return this; }, clearLayers() {}, setLatLng() { return this; },
  bindTooltip() { return this; } }; }
const markerPoints = [];
const L = {
  map(id, options) {
    mapOptions = options;
    return fakeMap;
  },
  circleMarker(point) { markerPoints.push(point); return layer(); },
  layerGroup() { return layer(); }, polygon() { return layer(); },
  polyline() { return layer(); },
  geoJSON() { return { getBounds() { return { isValid: () => true }; } }; }
};

// Fake WX.gazetteer (js/gazetteer.js): controllable availability, an
// in-memory "cache" the town-label path may find for free, and a "download"
// the test can make succeed, fail, or refuse at the cap — mapview.js must
// never call anything else on it and never fetch directly for labels.
let gazAvailable = true;
let gazReady = false;
let gazCacheHasData = false;
let gazPlaces = [];
let gazDownloadResult = { ok: true };
let loadFromCacheCalls = 0;
let downloadCalls = 0;
let downloadGate = null;
const fakeGazetteer = {
  PLACES_BYTES: 955200,
  available: () => gazAvailable,
  ready: kind => kind === 'places' && gazReady,
  async loadFromCache(kind) {
    if (kind !== 'places') return false;
    loadFromCacheCalls++;
    if (gazCacheHasData) { gazReady = true; return true; }
    return false;
  },
  async download(kind) {
    if (kind !== 'places') return { ok: false, error: 'unexpected kind' };
    downloadCalls++;
    if (downloadGate) await downloadGate;
    if (gazDownloadResult.ok) { gazReady = true; gazCacheHasData = true; }
    return gazDownloadResult;
  },
  placesIn(south, west, north, east, minPop) {
    if (!gazReady) return null;
    return gazPlaces.filter(p =>
      p.lat >= south && p.lat <= north && p.lon >= west && p.lon <= east && p.pop > minPop);
  }
};

const stored = new Map();
const WX = {
  $(id) { return element(id); }, state: { lat: 39.5, lon: -75.5 }, hasLocation() { return true; },
  data: { capHit: false, cap: 0, capScope: 'today', todayBytes: 0, totalBytes: 0 },
  alerts: { activeFeatures: [] }, escapeHtml(value) { return String(value); },
  fmtBytes(bytes) { return Math.round(bytes / 1024) + ' KB'; },
  gazetteer: fakeGazetteer,
  store: {
    set(key, value) { stored.set(key, value); return true; },
    bool(key, fallback) { return stored.has(key) ? stored.get(key) === true : fallback; }
  },
  on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
  emit(type, payload) { for (const fn of listeners[type] || []) fn(payload); },
  toast() {}
};
const windowObject = { WX };
windowObject.window = windowObject;
const context = { window: windowObject, document: {}, L, maplibregl: {}, Date: FakeDate,
  Math, Number, Object, Array,
  Set, Map, String, JSON, RegExp, URL, Promise, AbortController, console,
  setTimeout: setTimer, clearTimeout: clearTimer };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'mapview.js'), 'utf8'), context,
  { filename: 'mapview.js' });

WX.mapview.initUI();
let settledEvents = 0;
WX.on('map:viewsettled', () => { settledEvents++; });
WX.mapview.ensure();

(async () => {
  if (!mapOptions || mapOptions.minZoom !== 4 || typeof mapOptions.transformRequest !== 'function') {
    throw new Error('map did not enforce weather zoom 4 or route basemap requests through accounting');
  }
  // Keyboard ownership (no MapLibre keyboard handler) is pinned in mapgl.test.js.
  if (!basemapSource || basemapSource.maxzoom !== 8 || basemapSource.collectResourceTiming !== true ||
      basemapBefore !== 'wx-pane-satellite') {
    throw new Error('basemap source is not capped at z8, lacks resource timing, or is not under the weather panes');
  }
  mapZoom = 4;
  WX.mapview.zoomBy(-1);
  if (mapZoom !== 4) throw new Error('direct zoom bypassed the weather-layer lower bound');
  mapZoom = 11;
  WX.mapview.fitGeometry({ type: 'Polygon', coordinates: [] });
  if (mapZoom !== 4) throw new Error('geometry fitting selected weather-blanking zoom 3');
  mapZoom = 11;

  const valid = WX.test.ringsFromGeometry({ type: 'Polygon', coordinates: [[
    [-75, 39], [-74, 39], [-74, 40], [-75, 39]
  ]] });
  if (valid.length !== 1 || valid[0].length !== 4) throw new Error('valid alert polygon was rejected');
  const malformed = WX.test.ringsFromGeometry({ type: 'Polygon', coordinates: [[
    [null, 39], ['', 40], [181, 20], [-75, 91], [-75, 39]
  ]] });
  if (malformed.length !== 0) {
    throw new Error('malformed/non-numeric alert coordinates were coerced into a drawable polygon');
  }

  /* ---------- offline town labels (#19): index lookup, never a per-view fetch ---------- */
  mapZoom = 8;
  WX.mapview.setLabelsEnabled(true);
  await runTimers();
  if (loadFromCacheCalls !== 0 || downloadCalls !== 0 ||
      !/zoom in/.test(element('labelsStatus').textContent)) {
    throw new Error('below MIN_LABEL_ZOOM still touched the places index: ' +
      element('labelsStatus').textContent);
  }
  if (!element('labelsIndexBtn').hidden) throw new Error('the download button showed below the zoom gate');

  // At a genuine city zoom with no dataset loaded and no local cache hit, the
  // index must be checked for free exactly once and never fetch anything —
  // only the Download button (a user press) may ever call download().
  mapZoom = 11;
  gazReady = false; gazCacheHasData = false;
  WX.test.scheduleLabels(0);
  await runTimers();
  if (loadFromCacheCalls !== 1 || downloadCalls !== 0) {
    throw new Error('checking the local places cache was skipped, or something fetched without a press: ' +
      JSON.stringify({ loadFromCacheCalls, downloadCalls }));
  }
  if (element('labelsIndexBtn').hidden || !/one-time download/.test(element('labelsStatus').textContent) ||
      !new RegExp(WX.fmtBytes(fakeGazetteer.PLACES_BYTES)).test(element('labelsIndexBtn').textContent)) {
    throw new Error('the places-index download prompt did not show its exact price: ' +
      JSON.stringify({ status: element('labelsStatus').textContent, btn: element('labelsIndexBtn').textContent }));
  }

  // A cap-blocked download must refuse outright, say so, and never mark the
  // index loaded.
  gazDownloadResult = { ok: false, capBlocked: true };
  await element('labelsIndexBtn').onclick();
  if (downloadCalls !== 1 || gazReady || !/cap/.test(element('labelsStatus').textContent)) {
    throw new Error('a cap-blocked places-index download was not reported: ' +
      element('labelsStatus').textContent);
  }
  if (!element('labelsIndexBtn').hidden) throw new Error('a cap-blocked download left the button offering a retry');

  // Pressing it for real downloads exactly once, and the current view renders
  // immediately from the now-loaded index — no second network step.
  gazDownloadResult = { ok: true };
  gazPlaces = [
    { name: 'Realtown', st: 'PA', lat: 39.5, lon: -75.5, pop: 9000 },   // in bounds, over threshold
    { name: 'Smallville', st: 'PA', lat: 39.6, lon: -75.6, pop: 3000 }, // in bounds, under threshold
    { name: 'Faraway', st: 'PA', lat: 5, lon: 5, pop: 90000 }           // over threshold, out of bounds
  ];
  markerPoints.length = 0;
  await element('labelsIndexBtn').onclick();
  if (downloadCalls !== 2) throw new Error('the successful press did not call download() exactly once more');
  if (markerPoints.length !== 1 || markerPoints[0][0] !== 39.5 || markerPoints[0][1] !== -75.5) {
    throw new Error('the places index did not filter by bounds and population: ' + JSON.stringify(markerPoints));
  }
  if (!/^1 town labeled/.test(element('labelsStatus').textContent)) {
    throw new Error('a successful render did not report its count: ' + element('labelsStatus').textContent);
  }

  // Panning mid-download bumps labelsSeq. The bytes are spent, so the finished
  // download must still draw labels and release the button.
  gazReady = false; gazCacheHasData = false;
  WX.test.scheduleLabels(0);
  await runTimers();
  let finishDownload;
  downloadGate = new Promise(r => { finishDownload = r; });
  markerPoints.length = 0;
  const pressed = element('labelsIndexBtn').onclick();
  WX.test.scheduleLabels(0);   // the pan: updateLabels() bumps labelsSeq
  await runTimers();
  finishDownload(); downloadGate = null;
  await pressed;
  if (!element('labelsIndexBtn').hidden || markerPoints.length !== 1) {
    throw new Error('a pan during the places download left no labels or a stuck button: ' +
      JSON.stringify({ hidden: element('labelsIndexBtn').hidden, markers: markerPoints.length }));
  }

  // A session where the index was already downloaded (e.g. via the search
  // box) must render immediately with no cache probe and no download at all.
  loadFromCacheCalls = 0; downloadCalls = 0;
  WX.mapview.setLabelsEnabled(false);
  WX.mapview.setLabelsEnabled(true);
  await runTimers();
  if (loadFromCacheCalls !== 0 || downloadCalls !== 0 || !element('labelsIndexBtn').hidden) {
    throw new Error('an already-loaded index still probed the cache or prompted for a download');
  }

  // Turning the toggle off clears the layer and the status line.
  WX.mapview.setLabelsEnabled(false);
  if (element('labelsStatus').textContent !== '') {
    throw new Error('disabling labels left a stale status message');
  }

  /* ---------- the basemap has to be asked for, and has to obey the cap ----------
     It used to be the one source with no capHit check anywhere, and pan/zoom
     were the only actions in the app that spent without quoting a price. */
  const basemapBtn = element('basemapLoadBtn');
  const basemapGate = element('basemapGate');
  const basemapGateBtn = element('basemapGateLoadBtn');
  const basemapGateZoom = element('basemapGateZoomInBtn');
  const viewChange = () => { mapHandlers.movestart(); mapHandlers.moveend(); };
  WX.data.capHit = false;                 // the cap-crossing scenario above left it set
  WX.emit('data:uncap');

  // A close-in view is a few tiles, so it loads without interrupting anyone.
  mapZoom = 11;
  basemapBuilds = 0;
  viewChange();
  if (basemapBuilds !== 1 || !basemapBtn.hidden) {
    throw new Error('a cheap view did not load the basemap silently: ' +
      basemapBuilds + ' builds, offer hidden=' + basemapBtn.hidden);
  }
  if (settledEvents !== 1) throw new Error('moveend did not emit one settled-view event');

  // Zooming out crosses the source's truncation zoom: 35 tiles instead of 4.
  // That must be offered at a price rather than simply spent.
  mapZoom = 8;
  basemapBuilds = 0;
  viewChange();
  if (basemapBuilds !== 0 || basemapBtn.hidden) {
    throw new Error('an expensive zoom-out spent without asking: ' +
      basemapBuilds + ' builds, offer hidden=' + basemapBtn.hidden);
  }
  if (!/KB|MB/.test(basemapBtn.textContent)) {
    throw new Error('the basemap offer did not quote a price: ' + basemapBtn.textContent);
  }
  const wideQuote = WX.mapview.basemapCost();
  if (wideQuote.tiles !== 12 || wideQuote.fetchZoom !== 7 ||
      wideQuote.expected !== 12 * 85 * 1024) {
    throw new Error('wide-view quote does not model the 512px, offset renderer: ' +
      JSON.stringify(wideQuote));
  }
  if (basemapGate.hidden || basemapGateBtn.hidden || basemapGateZoom.hidden ||
      !/wide view/.test(element('basemapGateTitle').textContent) ||
      element('basemapStateTag').textContent !== 'paused' ||
      !element('map').classList.contains('basemap-paused')) {
    throw new Error('wide-view refusal still looks like an unexplained black map');
  }

  // Pressing it is the authorization, and only for the view it was quoted for.
  WX.mapview.loadBasemapHere();
  if (basemapBuilds !== 1 || !basemapBtn.hidden || !basemapGate.hidden ||
      element('map').classList.contains('basemap-paused')) {
    throw new Error('the priced offer did not load the basemap when pressed');
  }
  basemapBuilds = 0;
  viewChange();
  if (basemapBuilds !== 0 || basemapBtn.hidden) {
    throw new Error('authorizing one expensive view authorized the next one too');
  }

  // A small remaining allowance makes even an ordinary view worth asking about,
  // without the user having configured anything beyond their cap.
  mapZoom = 11;
  WX.data.cap = 5;
  WX.data.todayBytes = 4.9 * 1048576;
  basemapBuilds = 0;
  viewChange();
  if (basemapBuilds !== 0 || basemapBtn.hidden) {
    throw new Error('a nearly exhausted cap still auto-loaded the basemap');
  }
  WX.data.cap = 0;
  WX.data.todayBytes = 0;

  // At the cap it stops outright, like every other source in the app.
  basemapBuilds = 0;
  WX.data.capHit = true;
  WX.emit('data:cap', { capMB: 1, scope: 'today' });
  viewChange();
  if (basemapBuilds !== 0 || !basemapBtn.hidden ||
      !/paused by data cap/.test(element('basemapStatus').textContent) ||
      basemapGate.hidden || !basemapGateBtn.hidden) {
    throw new Error('the basemap kept loading past the data cap');
  }
  WX.data.capHit = false;
  WX.emit('data:uncap');
  if (basemapBuilds !== 1) throw new Error('uncap did not restore the basemap');

  // The low-data switch removes the heaviest source entirely and survives a
  // view change; radar, warnings and town names are unaffected.
  WX.mapview.setBasemapEnabled(false);
  basemapBuilds = 0;
  viewChange();
  WX.mapview.loadBasemapHere();
  if (basemapBuilds !== 0 || !basemapBtn.hidden || stored.get('basemap') !== false ||
      basemapGate.hidden || !basemapGateBtn.hidden ||
      element('basemapStateTag').textContent !== 'off') {
    throw new Error('the basemap loaded while switched off');
  }
  WX.mapview.setBasemapEnabled(true);
  if (basemapBuilds !== 1 || stored.get('basemap') !== true) {
    throw new Error('re-enabling the basemap did not restore it');
  }

  // A missing WebGL/adapter path must retain the same explicit zero-network
  // surface instead of dismissing the notice and exposing a black map.
  mapHandlers.movestart();
  basemapFails = true;
  mapHandlers.moveend();
  if (basemapGate.hidden || !/unavailable/.test(element('basemapGateTitle').textContent) ||
      element('basemapStateTag').textContent !== 'unavailable') {
    throw new Error('synchronous basemap failure hid the persistent fallback state');
  }
  basemapFails = false;
  WX.mapview.loadBasemapHere();
  if (typeof glHandlers.error !== 'function') throw new Error('MapLibre startup errors are not observed');
  glHandlers.error({ sourceId: 'openmaptiles' });
  if (basemapGate.hidden || !/unavailable/.test(element('basemapGateTitle').textContent) ||
      element('basemapStateTag').textContent !== 'unavailable') {
    throw new Error('asynchronous renderer startup failure exposed a black surface');
  }

  // #59: a rebuild after a successful first load must not inherit "ready".
  // Load OK, pan (drops the basemap), rebuild, then the new source errors.
  WX.mapview.setBasemapEnabled(true);
  glHandlers.data({ sourceId: 'openmaptiles', isSourceLoaded: true });
  mapHandlers.movestart();
  mapHandlers.moveend();
  glHandlers.error({ sourceId: 'openmaptiles' });
  if (basemapGate.hidden || !/unavailable/.test(element('basemapGateTitle').textContent) ||
      element('basemapStateTag').textContent !== 'unavailable') {
    throw new Error('a failed basemap rebuild after a good load left the black map still "on"');
  }

  console.log('PASS strict alert geometry, offline places-index town labels, ' +
    'and priced/cap-aware basemap loading');
})().catch(error => {
  console.error('FAIL ' + error.message);
  process.exitCode = 1;
});
