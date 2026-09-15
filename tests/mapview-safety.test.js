'use strict';

// Additional owned-path safety regressions: malformed alert coordinates must
// not coerce to (0,0), and paid Overpass labels must pause at the data cap even
// across debounce/retry boundaries without losing the user's preference.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const listeners = Object.create(null);
const elements = new Map();
function element(id) {
  if (!elements.has(id)) {
    const classes = new Set();
    elements.set(id, {
      id, checked: false, textContent: '', title: '', hidden: false, style: {},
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
let basemapOptions = null;
let leafletKeyboardHandler = null;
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
  removeLayer(layer) { removedLayers.push(layer); }
};

// The basemap is the app's most expensive source, so the test needs a real
// enough MapLibre stand-in to count how many times it is actually constructed.
let basemapBuilds = 0;
let basemapFails = false;
let glHandlers = Object.create(null);
function fakeGlMap() {
  glHandlers = Object.create(null);
  return { on(type, fn) { glHandlers[type] = fn; }, remove() {} };
}
function layer() { return { addTo() { return this; }, clearLayers() {}, setLatLng() { return this; },
  bindTooltip() { return this; } }; }
const markerPoints = [];
const L = {
  map(id, options) {
    mapOptions = options;
    // Fidelity-level stand-in for Leaflet's document listener: only install
    // the competing pan behavior when the app failed to disable it.
    if (!options || options.keyboard !== false) {
      leafletKeyboardHandler = event => {
        if (event.key === 'ArrowRight') mapCenter.lng += 1;
        if (event.key === 'ArrowLeft') mapCenter.lng -= 1;
      };
    }
    return fakeMap;
  },
  maplibreGL(options) {
    basemapOptions = options;
    if (basemapFails) throw new Error('renderer unavailable');
    basemapBuilds++;
    const gl = fakeGlMap();
    return { addTo() { return this; }, getMaplibreMap() { return gl; } };
  },
  circleMarker(point) { markerPoints.push(point); return layer(); },
  layerGroup() { return layer(); }, polygon() { return layer(); },
  polyline() { return layer(); },
  geoJSON() { return { getBounds() { return { isValid: () => true }; } }; }
};

let fetches = 0;
let responder = async () => ({ ok: true, status: 200, async json() { return { elements: [] }; } });
const stored = new Map();
const WX = {
  $(id) { return element(id); }, state: { lat: 39.5, lon: -75.5 }, hasLocation() { return true; },
  data: { capHit: false, cap: 0, capScope: 'today', todayBytes: 0, totalBytes: 0 },
  alerts: { activeFeatures: [] }, escapeHtml(value) { return String(value); },
  fmtBytes(bytes) { return Math.round(bytes / 1024) + ' KB'; },
  store: {
    set(key, value) { stored.set(key, value); return true; },
    bool(key, fallback) { return stored.has(key) ? stored.get(key) === true : fallback; }
  },
  on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
  emit(type, payload) { for (const fn of listeners[type] || []) fn(payload); },
  quietFetch() { fetches++; return responder(); }, toast() {}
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
  if (!mapOptions || mapOptions.minZoom !== 4 || mapOptions.keyboard !== false) {
    throw new Error('map did not enforce weather zoom 4 or reserve keyboard ownership for WX-SCOPE');
  }
  if (!basemapOptions || basemapOptions.minZoom !== 3 || basemapOptions.maxZoom !== 16) {
    throw new Error('MapLibre bounds do not match Leaflet\'s one-zoom camera offset');
  }
  const centerBeforeHistoryKey = JSON.stringify(fakeMap.getCenter());
  if (leafletKeyboardHandler) leafletKeyboardHandler({ key: 'ArrowRight' });
  if (JSON.stringify(fakeMap.getCenter()) !== centerBeforeHistoryKey) {
    throw new Error('a focused map panned while WX-SCOPE owned the history key');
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

  WX.data.capHit = true;
  WX.mapview.setLabelsEnabled(true);
  WX.test.scheduleLabels(50);
  await runTimers();
  if (fetches !== 0 || !/paused/.test(element('labelsStatus').textContent)) {
    throw new Error('cap-before-debounce still spent an Overpass request');
  }

  WX.data.capHit = false;
  WX.emit('data:uncap');
  await runTimers();
  if (fetches !== 1 || !WX.test.labelsMaySpend()) {
    throw new Error('uncap did not resume the enabled town-label preference');
  }

  for (const malformedPayload of [{}, { elements: {} }]) {
    now += 4000;
    const beforeMalformed = fetches;
    responder = async () => ({ ok: true, status: 200,
      async json() { return malformedPayload; } });
    WX.test.scheduleLabels(0);
    await runTimers();
    if (fetches !== beforeMalformed + 3 || !/malformed/.test(element('labelsStatus').textContent)) {
      throw new Error('malformed Overpass success was accepted instead of exhausting safe mirrors');
    }
  }
  // A *successful* Overpass payload can still carry junk elements. Number(null)
  // and Number('') are both 0, so "finite after coercion" put those labels on
  // Null Island and counted them as real towns; a null element threw straight
  // out of the render loop and reported the whole batch as a failure.
  now += 4000;
  markerPoints.length = 0;
  responder = async () => ({ ok: true, status: 200, async json() {
    return { elements: [
      { lat: null, lon: null, tags: { name: 'Null Coordinates', population: '9000' } },
      { lat: '', lon: '', tags: { name: 'Blank Coordinates', population: '9000' } },
      { lat: '39.5', lon: '-75.5', tags: { name: 'Stringly Typed', population: '9000' } },
      { lat: 91, lon: -75.5, tags: { name: 'Off The Globe', population: '9000' } },
      null,
      { lat: 39.5, lon: -75.5, tags: { name: 'Real Town', population: '9000' } }
    ] };
  } });
  WX.test.scheduleLabels(0);
  await runTimers();
  if (markerPoints.length !== 1 || markerPoints[0][0] !== 39.5 || markerPoints[0][1] !== -75.5) {
    throw new Error('malformed Overpass elements were drawn: ' + JSON.stringify(markerPoints));
  }
  if (!/^1 town labeled/.test(element('labelsStatus').textContent)) {
    throw new Error('malformed elements were counted or aborted the batch: ' +
      element('labelsStatus').textContent);
  }
  responder = async () => ({ ok: true, status: 200, async json() { return { elements: [] }; } });

  // Schedule work, then cap before the debounce fires. The cap handler must
  // cancel it and abort any live controller without unchecking the preference.
  now += 4000;
  const beforeDebounce = fetches;
  WX.test.scheduleLabels(50);
  WX.data.capHit = true;
  WX.emit('data:cap', { capMB: 1, scope: 'today' });
  await runTimers();
  if (fetches !== beforeDebounce || !element('labelsToggle').checked) {
    throw new Error('cap did not cancel debounce or it lost the label preference');
  }

  WX.data.capHit = false;
  WX.emit('data:uncap');
  await runTimers();
  now += 4000;
  const beforeFailure = fetches;
  responder = async () => {
    WX.data.capHit = true;
    WX.emit('data:cap', { capMB: 1, scope: 'today' });
    return { ok: false, status: 500, async json() { return {}; } };
  };
  WX.test.scheduleLabels(0);
  await runTimers();
  if (fetches !== beforeFailure + 1 || timers.size) {
    throw new Error('cap crossed between Overpass mirrors scheduled another paid retry');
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
  glHandlers.error();
  if (basemapGate.hidden || !/unavailable/.test(element('basemapGateTitle').textContent) ||
      element('basemapStateTag').textContent !== 'unavailable') {
    throw new Error('asynchronous renderer startup failure exposed a black surface');
  }

  console.log('PASS strict alert geometry, strict town elements, cap-safe labels, ' +
    'and priced/cap-aware basemap loading');
})().catch(error => {
  console.error('FAIL ' + error.message);
  process.exitCode = 1;
});
