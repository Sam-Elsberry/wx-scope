'use strict';

// (harness copied from mapview-safety) Additional owned-path safety regressions: malformed alert coordinates must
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
      id, checked: false, disabled: false, setAttribute(k, v) { this['attr:' + k] = v; }, textContent: '', title: '', hidden: false, style: {},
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
    if (gazDownloadResult.ok) { gazReady = true; gazCacheHasData = true; }
    return gazDownloadResult;
  },
  placesIn(south, west, north, east, minPop) {
    if (!gazReady) return null;
    return gazPlaces.filter(p =>
      p.lat >= south && p.lat <= north && p.lon >= west && p.lon <= east && p.pop > minPop);
  }
};

const GEO = {
  distKm(la1, lo1, la2, lo2) {
    const r = d => d * Math.PI / 180, dLat = r(la2 - la1), dLon = r(lo2 - lo1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(r(la1)) * Math.cos(r(la2)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }
};
const stored = new Map();
const WX = {
  $(id) { return element(id); }, state: { lat: 39.5, lon: -75.5 }, hasLocation() { return true; },
  data: { capHit: false, cap: 0, capScope: 'today', todayBytes: 0, totalBytes: 0 },
  alerts: { activeFeatures: [] }, geo: GEO, location: { picking: false, cancelPicking() { this.picking = false; } },
  radar: { measuring: false, cancelMotion() { this.measuring = false; } }, escapeHtml(value) { return String(value); },
  fmtBytes(bytes) { return Math.round(bytes / 1024) + ' KB'; },
  gazetteer: fakeGazetteer,
  store: {
    set(key, value) { stored.set(key, value); return true; },
    pick(key, ok, fb) { return stored.has(key) && ok.includes(stored.get(key)) ? stored.get(key) : fb; },
    bool(key, fallback) { return stored.has(key) ? stored.get(key) === true : fallback; }
  },
  on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
  emit(type, payload) { for (const fn of listeners[type] || []) fn(payload); },
  toast() {}
};
const windowObject = { WX };
windowObject.window = windowObject;
const context = { window: windowObject, document: { body: { classList: { toggle() {} } } }, L, maplibregl: {}, Date: FakeDate,
  Math, Number, Object, Array,
  Set, Map, String, JSON, RegExp, URL, Promise, AbortController, console,
  setTimeout: setTimer, clearTimeout: clearTimer };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'mapview.js'), 'utf8'), context,
  { filename: 'mapview.js' });

WX.mapview.initUI();
WX.mapview.ensure();
const M = WX.test.measure;
const assert = (c, m) => { if (!c) throw new Error(m); };
const near = (a, b, tol, m) => assert(Math.abs(a - b) <= tol, m + ' (got ' + a + ', want ' + b + ')');

// Maths: 1 degree of latitude ~ 111.19 km; a 1x1 degree box at the equator ~ 12364 km2.
near(M.pathKm([{ lat: 0, lon: 0 }, { lat: 1, lon: 0 }], false), 111.19, 0.1, 'one degree of latitude');
const box = [{ lat: 0, lon: 0 }, { lat: 0, lon: 1 }, { lat: 1, lon: 1 }, { lat: 1, lon: 0 }];
near(M.polygonAreaKm2(box), 12364, 30, 'one-degree box area');
near(M.polygonAreaKm2(box.slice().reverse()), M.polygonAreaKm2(box), 1e-6, 'winding independent');
assert(M.polygonAreaKm2(box.slice(0, 2)) === 0, 'two points have no area');
near(M.pathKm(box, true), M.pathKm(box, false) + M.pathKm([box[3], box[0]], false), 1e-9, 'closed adds the closing edge');

// Formatting
assert(M.fmtDistance(0.02, 'imperial') === '66 ft', 'ft under 0.1 mi: ' + M.fmtDistance(0.02, 'imperial'));
assert(M.fmtDistance(1.609344, 'imperial') === '1.00 mi', 'one mile');
assert(M.fmtDistance(0.5, 'metric') === '500 m', 'm under 1 km');
assert(M.fmtDistance(2.5, 'metric') === '2.50 km', 'km');
assert(M.fmtArea(5.179976, 'imperial') === '2.00 sq mi', 'sq mi: ' + M.fmtArea(2.589988, 'imperial'));
assert(/km\u00B2$/.test(M.fmtArea(12, 'metric')), 'km2');

// Modes
const click = (lat, lng) => WX.emit('map:click', { latlng: { lat, lng } });
const out = () => WX.$('measureOut').textContent;
assert(WX.$('measureBtn').disabled === false, 'button enabled once the map exists');
WX.mapview.toggleMeasure();
assert(WX.mapview.measuring && WX.$('measureBtn')['attr:aria-pressed'] === 'true', 'measuring + aria-pressed');
click(0, 0); click(0, 1);
assert(/^Distance 69\.\d\d mi/.test(out()), 'imperial distance shown: ' + out());
WX.store.set('units', 'metric'); WX.emit('units');
assert(/^Distance 111\.\d km/.test(out()), 're-rendered on units event: ' + out());
WX.mapview.measureClose();
assert(/at least 3/.test(out()), 'close needs 3 points');
click(1, 1); click(1, 0);
WX.mapview.measureUndo();
assert(/3 points/.test(out()), 'undo removed a point: ' + out());
click(1, 0);
WX.mapview.measureClose();
assert(/area 1\d{4}\.\d km/.test(out()) || /area 1\d{4}\.\d km\u00B2/.test(out()), 'area shown: ' + out());
click(5, 5);
assert(/4 points/.test(out()), 'closed polygon ignores further clicks');
WX.mapview.cancelMeasure();
assert(!WX.mapview.measuring && out() === '', 'cancel clears');

// Exclusivity
WX.location.picking = true;
WX.mapview.toggleMeasure();
assert(WX.mapview.measuring && !WX.location.picking, 'measuring cancels picking');
WX.location.picking = true;
click(0, 0);
assert(/^Click the map/.test(out()), 'click ignored while picking owns it');
WX.location.picking = false;
WX.mapview.cancelMeasure();
WX.radar.measuring = true;
WX.mapview.toggleMeasure();
assert(WX.mapview.measuring && !WX.radar.measuring, 'measuring cancels storm motion');
WX.emit('map', { open: false });
assert(!WX.mapview.measuring, 'map closing ends measuring');
console.log('measure tool tests passed');
