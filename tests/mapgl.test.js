'use strict';

// mapgl.js regressions (#22): the Leaflet-shaped shim over MapLibre GL.
//
// mapgl.js is the only place that talks to `window.maplibregl` directly; every
// other module (radar.js, goes.js, mapview.js) calls the Leaflet-shaped `L`
// this file defines. These tests fake just enough of MapLibre's API — a Map,
// a Marker, and the `wxtile://` protocol handler — to pin the translations
// the header comment calls out: the ZOOM_OFFSET, the per-tile fetch/charge
// behind the raster source, the §5.10 hold gate, and the resize-vs-move event
// filter mapview.js depends on to avoid re-downloading the basemap.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let asserted = 0;
function ok(cond, message) {
  asserted++;
  assert.ok(cond, message);
}
function eq(actual, expected, message) {
  asserted++;
  assert.strictEqual(actual, expected, message);
}
function deepEq(actual, expected, message) {
  asserted++;
  // Loose (not strict) equality: values crossing from the vm.runInNewContext
  // realm (arrays/objects built by mapgl.js) are never reference-equal to a
  // literal built in this file's realm, even with identical contents.
  assert.deepEqual(actual, expected, message);
}

/* ---------------------------------------------------------------------- *
 * Fake DOM
 * ---------------------------------------------------------------------- */

const containers = new Map();
function fakeContainer(id) {
  return {
    id: id,
    style: {},
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600 }; },
    appendChild() {}
  };
}
const document = {
  getElementById(id) {
    if (!containers.has(id)) containers.set(id, fakeContainer(id));
    return containers.get(id);
  },
  createElement(tag) {
    return {
      tagName: tag,
      style: {},
      className: '',
      innerHTML: '',
      hidden: false,
      appendChild() {},
      addEventListener() {},
      removeEventListener() {}
    };
  }
};

/* ---------------------------------------------------------------------- *
 * Fake MapLibre GL
 * ---------------------------------------------------------------------- */

let protocolFn = null;
const mapInstances = [];
const markerInstances = [];

function handlerKey(a, b) {
  // MapLibre's on()/off() accept either (type, fn) or (type, layerId, fn).
  return typeof a === 'function' ? { layerId: null, fn: a } : { layerId: a, fn: b };
}

class FakeMap {
  constructor(options) {
    this.options = options;
    this._sources = new Map();
    this._layers = new Map(); // id -> { layer, beforeId }
    this._layerOrder = [];
    this._handlers = new Map(); // type -> [{layerId, fn}]
    this._onceHandlers = new Map();
    this._zoom = options.zoom;
    this._center = { lng: options.center[0], lat: options.center[1] };
    this._bounds = { getSouth: () => -1, getWest: () => -1, getNorth: () => 1, getEast: () => 1 };
    this._cameraForBoundsResult = { center: { lng: 0, lat: 0 }, zoom: 5 };
    this.touchZoomRotate = { disableRotation() {} };
    this._moving = false;
    this._removed = false;
    mapInstances.push(this);
  }
  once(type, cb) {
    if (!this._onceHandlers.has(type)) this._onceHandlers.set(type, []);
    this._onceHandlers.get(type).push(cb);
  }
  // Test hook: MapLibre parses its (inline) style asynchronously; this lets
  // a test choose the moment 'style.load' fires, to exercise the queue.
  fireStyleLoad() {
    const list = this._onceHandlers.get('style.load') || [];
    this._onceHandlers.set('style.load', []);
    for (const cb of list) cb({});
    // mapgl.js listens with on(): style.load fires again after a WebGL
    // context restore re-applies the style.
    for (const h of (this._handlers.get('style.load') || [])) h.fn({});
  }
  on(type, a, b) {
    const h = handlerKey(a, b);
    if (!this._handlers.has(type)) this._handlers.set(type, []);
    this._handlers.get(type).push(h);
    return this;
  }
  off(type, a, b) {
    const h = handlerKey(a, b);
    const list = this._handlers.get(type);
    if (!list) return this;
    this._handlers.set(type, list.filter(entry => !(entry.fn === h.fn && entry.layerId === h.layerId)));
    return this;
  }
  fire(type, e) {
    const list = this._handlers.get(type) || [];
    for (const h of list.slice()) h.fn(e);
  }
  addSource(id, def) { this._sources.set(id, def); }
  removeSource(id) { this._sources.delete(id); }
  getSource(id) { return this._sources.get(id); }
  addLayer(layer, beforeId) {
    this._layers.set(layer.id, { layer, beforeId });
    this._layerOrder.push(layer.id);
  }
  removeLayer(id) {
    this._layers.delete(id);
    this._layerOrder = this._layerOrder.filter(x => x !== id);
  }
  getLayer(id) { const rec = this._layers.get(id); return rec ? rec.layer : undefined; }
  setPaintProperty(id, prop, value) {
    const rec = this._layers.get(id);
    if (!rec) throw new Error('setPaintProperty: no such layer ' + id);
    rec.layer.paint = rec.layer.paint || {};
    rec.layer.paint[prop] = value;
    this._paintCalls = this._paintCalls || [];
    this._paintCalls.push([id, prop, value]);
  }
  jumpTo(opts) {
    this._lastJumpTo = opts;
    if (opts.zoom != null) this._zoom = opts.zoom;
    if (opts.center) {
      this._center = Array.isArray(opts.center) ? { lng: opts.center[0], lat: opts.center[1] } : opts.center;
    }
  }
  easeTo(opts) { this.jumpTo(opts); }
  panBy(offset, opts) { this._lastPanBy = [offset, opts]; }
  getZoom() { return this._zoom; }
  getCenter() { return this._center; }
  getBounds() { return this._bounds; }
  cameraForBounds() { return this._cameraForBoundsResult; }
  resize(eventData) {
    this.fire('movestart', eventData);
    this.fire('moveend', eventData);
  }
  isMoving() { return this._moving; }
  unproject(point) { return { lng: point[0], lat: point[1] }; }
  remove() { this._removed = true; }
}

class FakeMarker {
  constructor(opts) {
    this.element = opts.element;
    this.anchor = opts.anchor;
    this.added = false;
    markerInstances.push(this);
  }
  setLngLat(ll) { this.lngLat = ll; return this; }
  addTo(map) { this.map = map; this.added = true; return this; }
  remove() { this.added = false; return this; }
}

const maplibregl = {
  addProtocol(name, fn) {
    eq(name, 'wxtile', 'the protocol was registered under a different scheme than mapgl.js fetches');
    protocolFn = fn;
  },
  Map: FakeMap,
  Marker: FakeMarker
};

/* ---------------------------------------------------------------------- *
 * Fake fetch / createImageBitmap, switchable per test section
 * ---------------------------------------------------------------------- */

const fetchCalls = [];
let fetchImpl = () => Promise.reject(new Error('no fetch behaviour configured'));
function fetch(url, opts) {
  fetchCalls.push({ url, opts });
  return fetchImpl(url, opts);
}

let createImageBitmapImpl = () => Promise.resolve({ wxBitmap: true });
function createImageBitmap(blob) { return createImageBitmapImpl(blob); }

class FakeBlob {
  constructor(parts) { this.parts = parts; }
}

/* ---------------------------------------------------------------------- *
 * Fake WX (only the tile-accounting hooks mapgl.js calls)
 * ---------------------------------------------------------------------- */

const wxCalls = { begin: [], record: [] };
let occSeq = 0;
const WX = {
  beginTileOccurrence(url) {
    wxCalls.begin.push(url);
    return 'occ-' + (++occSeq);
  },
  recordTileTraffic(url, bytes, dupBytes, occurrence, counted) {
    wxCalls.record.push({ url, bytes, dupBytes, occurrence, counted });
  }
};

/* ---------------------------------------------------------------------- *
 * Load mapgl.js
 * ---------------------------------------------------------------------- */

// Resource Timing entries the handler may consult for an affirmative cache hit.
const perfEntries = [];
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

const windowObject = { maplibregl, WX };
windowObject.window = windowObject;

vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'mapgl.js'), 'utf8'), {
  window: windowObject,
  document: document,
  fetch: fetch,
  createImageBitmap: createImageBitmap,
  Blob: FakeBlob,
  DOMException: DOMException,
  AbortController: AbortController,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  atob: atob,
  Uint8Array: Uint8Array,
  performance: { getEntriesByName: url => perfEntries.filter(e => e.name === url) },
  Promise: Promise,
  Math: Math,
  Number: Number,
  Object: Object,
  Array: Array,
  String: String,
  JSON: JSON,
  Map: Map,
  Set: Set,
  Date: Date,
  console: console
}, { filename: 'mapgl.js' });

const L = windowObject.L;
ok(L && typeof L.map === 'function', 'js/mapgl.js did not install window.L');

async function main() {

/* ---------------------------------------------------------------------- *
 * 1. map construction and the ZOOM_OFFSET translation
 * ---------------------------------------------------------------------- */
{
  const transformRequest = () => {};
  const map = L.map('c1', { minZoom: 2, maxZoom: 15, transformRequest: transformRequest });
  eq(mapInstances.length, 1, 'L.map did not construct exactly one MapLibre map');
  const glOpts = mapInstances[0].options;
  eq(glOpts.minZoom, 1, 'minZoom was not offset one level below the Leaflet minZoom');
  eq(glOpts.maxZoom, 14, 'maxZoom was not offset one level below the Leaflet maxZoom');
  eq(glOpts.keyboard, false, 'keyboard navigation was not disabled');
  map.panBy([10, -5]);
  deepEq(mapInstances[0]._lastPanBy[0], [10, -5], 'panBy did not reach the MapLibre camera');
  eq(glOpts.scrollZoom, false, 'the built-in continuous scroll zoom was not disabled');
  eq(glOpts.dragRotate, false, 'drag-rotate was not disabled');
  eq(glOpts.transformRequest, transformRequest, 'transformRequest was not passed through to MapLibre');

  map.setView([40.5, -105.2], 11);
  const gl = map.getMaplibreMap();
  eq(gl._lastJumpTo.zoom, 10, 'setView(_, 11) did not offset the MapLibre zoom to 10');
  deepEq(gl._lastJumpTo.center, [-105.2, 40.5], 'setView did not pass MapLibre a [lng, lat] center');
  eq(map.getZoom(), 11, 'getZoom() did not add ZOOM_OFFSET back for the Leaflet-facing zoom');
}

/* ---------------------------------------------------------------------- *
 * 2. tile layers queue until style.load, then land in the right pane
 * ---------------------------------------------------------------------- */
let map2, gl2, tilesLayerId, satLayerId;
{
  map2 = L.map('c2', { minZoom: 0, maxZoom: 18 });
  gl2 = map2.getMaplibreMap();

  const layer = L.tileLayer('https://example.test/{z}/{x}/{y}.png', { maxNativeZoom: 8 });
  layer.addTo(map2);
  eq(gl2._sources.size, 0, 'addSource ran before style.load fired');
  eq(gl2._layerOrder.length, 0, 'addLayer ran before style.load fired');

  const satLayer = L.tileLayer('https://example.test/sat/{z}/{x}/{y}.png', { pane: 'satellitePane', maxZoom: 12 });
  satLayer.addTo(map2);

  gl2.fireStyleLoad();
  eq(gl2._sources.size, 2, 'tile sources were not added once style.load fired');
  eq(gl2._layerOrder.length, 2, 'tile layers were not added once style.load fired');

  tilesLayerId = gl2._layerOrder[0];
  const src = gl2.getSource(tilesLayerId);
  eq(src.tiles[0], 'wxtile://' + tilesLayerId + '/{z}/{x}/{y}', 'the raster source did not point at the wxtile protocol with the layer id');
  eq(src.tileSize, 256, 'the raster source tileSize was not 256 (needed so MapLibre requests Leaflet-shaped z/x/y)');
  eq(src.maxzoom, 8, 'the raster source maxzoom did not come from maxNativeZoom');
  eq(gl2._layers.get(tilesLayerId).beforeId, 'wx-pane-overlayPane',
    'a default-pane (tilePane) tile layer was not inserted before the overlayPane anchor');

  satLayerId = gl2._layerOrder[1];
  // The SPC outlook pane (js/spc.js) sits between GOES and radar.
  eq(gl2._layers.get(satLayerId).beforeId, 'wx-pane-outlookPane',
    'a satellitePane tile layer was not inserted before the outlookPane anchor');

  L.__t2 = { layer, satLayer };
}

/* ---------------------------------------------------------------------- *
 * 3. the wxtile:// protocol handler: fetch, decode, charge, and events
 * ---------------------------------------------------------------------- */
{
  ok(typeof protocolFn === 'function', 'addProtocol was never called for wxtile://');
  const layer = L.__t2.layer;

  const events = [];
  layer.on('loading', () => events.push('loading'));
  layer.on('tileload', e => events.push('tileload:' + e.url));
  layer.on('load', () => events.push('load'));

  fetchImpl = (url) => Promise.resolve({
    ok: true, status: 200,
    headers: { get: (name) => name === 'content-length' ? '12345' : null },
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
  });
  const bitmap = { fromFetch: true };
  createImageBitmapImpl = () => Promise.resolve(bitmap);

  const before = fetchCalls.length;
  const ac = new AbortController();
  const result = await protocolFn({ url: 'wxtile://' + tilesLayerId + '/7/29/50' }, ac);
  await tick();   // `load` settles on a later task (one cycle per MapLibre batch)

  eq(fetchCalls.length, before + 1, 'the protocol handler did not fetch the real tile URL');
  eq(fetchCalls[before].url, 'https://example.test/7/29/50.png',
    'the {z}/{x}/{y} placeholders were not substituted in the fetched URL');
  deepEq(events, ['loading', 'tileload:https://example.test/7/29/50.png', 'load'],
    'loading/tileload/load did not fire in order for a successful tile');
  eq(result.data, bitmap, 'the resolved tile data was not the decoded ImageBitmap');

  eq(wxCalls.begin.length, 1, 'beginTileOccurrence was not called exactly once for a successful tile');
  eq(wxCalls.begin[0], 'https://example.test/7/29/50.png', 'beginTileOccurrence was not called with the fetched URL');
  eq(wxCalls.record.length, 1, 'recordTileTraffic was not called exactly once for a successful tile');
  const rec = wxCalls.record[0];
  eq(rec.url, 'https://example.test/7/29/50.png', 'recordTileTraffic was not called with the fetched URL');
  eq(rec.bytes, 12345, 'recordTileTraffic was not charged the Content-Length');
  ok(Number.isNaN(rec.dupBytes), 'recordTileTraffic was not called with NaN for the duplicate-byte argument');
  eq(rec.occurrence, 'occ-1', 'recordTileTraffic was not called with the occurrence id from beginTileOccurrence');
  eq(rec.counted, true, 'recordTileTraffic was not told to count this tile');
}

/* ---------------------------------------------------------------------- *
 * 4. HTTP errors and undecodable tiles are tileerror, not tileload
 * ---------------------------------------------------------------------- */
{
  const layer = L.__t2.layer;

  // 4a. HTTP 404: still charged (the error page crossed the wire), fires
  // tileerror and never tileload, and resolves with a transparent tile rather
  // than an error: an errored tile makes MapLibre fetch its parent instead.
  {
    const events = [];
    layer.on('tileload', () => events.push('tileload'));
    layer.on('tileerror', () => events.push('tileerror'));
    fetchImpl = () => Promise.resolve({
      ok: false, status: 404,
      headers: { get: () => null },
      arrayBuffer: () => Promise.reject(new Error('should not be read on a 404'))
    });
    const before = wxCalls.record.length;
    let threw = null, result = null;
    try { result = await protocolFn({ url: 'wxtile://' + tilesLayerId + '/8/1/1' }, new AbortController()); }
    catch (e) { threw = e; }
    ok(!threw && result && result.data, 'a 404 tile was handed to MapLibre as an error, not a transparent tile');
    deepEq(events, ['tileerror'], 'a 404 tile fired tileload, or did not fire tileerror');
    eq(wxCalls.record.length, before + 1, 'a 404 tile was not charged exactly once');
  }

  // 4b. createImageBitmap rejects (a corrupt body): tileerror, not tileload.
  {
    const events = [];
    layer.on('tileload', () => events.push('tileload'));
    layer.on('tileerror', () => events.push('tileerror'));
    fetchImpl = () => Promise.resolve({
      ok: true, status: 200,
      headers: { get: (name) => name === 'content-length' ? '99' : null },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(4))
    });
    createImageBitmapImpl = () => Promise.reject(new Error('corrupt image'));
    const before = wxCalls.record.length;
    let threw = null, result = null;
    try { result = await protocolFn({ url: 'wxtile://' + tilesLayerId + '/8/1/2' }, new AbortController()); }
    catch (e) { threw = e; }
    ok(!threw && result && result.data, 'an undecodable tile was handed to MapLibre as an error, not a transparent tile');
    deepEq(events, ['tileerror'], 'an undecodable tile fired tileload, or did not fire tileerror');
    eq(wxCalls.record.length, before + 1, 'an undecodable tile was not charged exactly once');
    eq(wxCalls.record[before].bytes, 99, 'an undecodable tile was not charged its Content-Length');
  }

  // 4c. A cycle whose only tiles were aborted has no outcome, so it must not
  // close with `load` (radar would read zero successes as a failed layer).
  {
    await tick();
    const events = [];
    layer.on('load', () => events.push('load'));
    const ac = new AbortController();
    fetchImpl = (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
    const pending = protocolFn({ url: 'wxtile://' + tilesLayerId + '/8/2/2' }, ac).catch(e => e);
    await tick();
    ac.abort();
    const outcome = await pending;
    await tick();
    eq(outcome && outcome.name, 'AbortError', 'an aborted tile did not reject as an abort');
    deepEq(events, [], 'a cycle of only aborted tiles fired load');
  }

  // 4d. The browser's affirmative "served from cache" report makes a tile free.
  {
    createImageBitmapImpl = () => Promise.resolve({ ok: true });
    fetchImpl = () => Promise.resolve({
      ok: true, status: 200,
      headers: { get: (name) => name === 'content-length' ? '5000' : null },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
    });
    perfEntries.push({ name: 'https://example.test/8/3/3.png', deliveryType: 'cache' });
    const before = wxCalls.record.length;
    await protocolFn({ url: 'wxtile://' + tilesLayerId + '/8/3/3' }, new AbortController());
    const rec = wxCalls.record[before];
    ok(rec && rec.bytes === 0, 'a tile the browser served from cache was charged its Content-Length');
    await tick();
  }

  // 4e. A body cut off after the headers arrived is still paid for (#56).
  // A layer of its own, so its events and its freeze touch nothing later.
  {
    await tick();
    const cut = L.tileLayer('https://example.test/cut/{z}/{x}/{y}.png');
    cut.addTo(map2);
    const id = gl2._layerOrder.find(k => gl2.getSource(k) && k !== tilesLayerId && k !== satLayerId);
    const events = [];
    cut.on('tileload', () => events.push('tileload'));
    cut.on('tileerror', () => events.push('tileerror'));
    const abortErr = () => new DOMException('Aborted', 'AbortError');
    // Headers arrive at once; the body stays pending until aborted or failed.
    let failBody = null;
    const headersThenPending = length => (url, init) => Promise.resolve({
      ok: true, status: 200,
      headers: { get: name => name === 'content-length' ? length : null },
      arrayBuffer: () => new Promise((resolve, reject) => {
        failBody = reject;
        init.signal.addEventListener('abort', () => reject(abortErr()));
      })
    });
    const start = (y, ac) => protocolFn({ url: 'wxtile://' + id + '/8/4/' + y }, ac)
      .then(value => ({ value }), error => ({ error }));
    const charges = from => wxCalls.record.slice(from);

    // MapLibre aborts while the body is in flight.
    for (const [y, length, bytes] of [[1, '50000', 50000], [2, null, 0]]) {
      fetchImpl = headersThenPending(length);
      const ac = new AbortController();
      const before = wxCalls.record.length;
      const pending = start(y, ac);
      await tick();
      ac.abort();
      const out = await pending;
      eq(out.error && out.error.name, 'AbortError', 'a tile aborted mid-body did not reject as an abort');
      eq(charges(before).length, 1, 'a tile aborted mid-body was not charged exactly once');
      eq(charges(before)[0].bytes, bytes, 'a tile aborted mid-body was charged the wrong size');
    }
    deepEq(events, [], 'a tile aborted mid-body fired tileload or tileerror');

    // The network drops the body.
    {
      fetchImpl = headersThenPending('700');
      const before = wxCalls.record.length;
      const pending = start(3, new AbortController());
      await tick();
      failBody(new TypeError('network error'));
      const out = await pending;
      ok(out.value && out.value.data, 'a dropped body did not resolve with a transparent tile');
      deepEq(events, ['tileerror'], 'a dropped body did not fire exactly tileerror');
      eq(charges(before).length, 1, 'a dropped body was not charged exactly once');
      eq(charges(before)[0].bytes, 700, 'a dropped body was not charged its Content-Length');
      events.length = 0;
    }

    // Aborted before any headers: nothing to charge.
    {
      fetchImpl = (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(abortErr()));
      });
      const ac = new AbortController();
      const before = wxCalls.record.length;
      const pending = start(4, ac);
      await tick();
      ac.abort();
      await pending;
      eq(charges(before).length, 0, 'a tile aborted before headers was charged');
    }

    // freezeTiles() cuts off a body in flight.
    {
      fetchImpl = headersThenPending('900');
      const before = wxCalls.record.length;
      const pending = start(5, new AbortController());
      await tick();
      cut.freezeTiles();
      const out = await pending;
      ok(out.value && out.value.data, 'a body cut off by freezeTiles() was not handed back transparent');
      deepEq(events, [], 'a body cut off by freezeTiles() fired tileload or tileerror');
      eq(charges(before).length, 1, 'a body cut off by freezeTiles() was not charged exactly once');
      eq(charges(before)[0].bytes, 900, 'a body cut off by freezeTiles() was not charged its Content-Length');
    }
    map2.removeLayer(cut);
    await tick();
  }

  // restore a working fetch/decode pair for later sections
  fetchImpl = () => Promise.resolve({
    ok: true, status: 200,
    headers: { get: (name) => name === 'content-length' ? '111' : null },
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
  });
  createImageBitmapImpl = () => Promise.resolve({ ok: true });
}

/* ---------------------------------------------------------------------- *
 * 5. §5.10 hold/release gate on tile requests
 * ---------------------------------------------------------------------- */
{
  const layer = L.__t2.layer;

  layer.holdTiles();
  const before = fetchCalls.length;
  const ac = new AbortController();
  const pending = protocolFn({ url: 'wxtile://' + tilesLayerId + '/9/1/1' }, ac);
  // Give any stray microtask a turn; a held request must still not have fetched.
  await Promise.resolve();
  await Promise.resolve();
  eq(fetchCalls.length, before, 'a held tile layer fetched before being released');

  layer.releaseTiles();
  await pending;
  eq(fetchCalls.length, before + 1, 'releaseTiles() did not let the queued request through');

  // A held request whose controller is aborted must reject without ever
  // fetching, and without a tileerror (the caller gave up, the tile did not fail).
  layer.holdTiles();
  const events = [];
  layer.on('tileerror', () => events.push('tileerror'));
  const before2 = fetchCalls.length;
  const ac2 = new AbortController();
  const pending2 = protocolFn({ url: 'wxtile://' + tilesLayerId + '/9/2/2' }, ac2);
  ac2.abort();
  let threw = null;
  try { await pending2; } catch (e) { threw = e; }
  ok(threw, 'a held-then-aborted request did not reject');
  eq(fetchCalls.length, before2, 'a held-then-aborted request fetched anyway');
  deepEq(events, [], 'a held-then-aborted request fired a spurious tileerror');
  layer.releaseTiles();

  // A plain hold leaves a fetch already in flight alone (it is still the
  // right image); freezeTiles() (a kept scan, §5.5) aborts it and discards
  // the tile: it must not land under the kept layer as a tileload.
  {
    const loads = [];
    const onLoad = () => loads.push('tileload');
    const onErr = () => loads.push('tileerror');
    layer.on('tileload', onLoad);
    layer.on('tileerror', onErr);
    const savedFetch = fetchImpl;
    let fetchSignal = null;
    fetchImpl = (url, init) => new Promise((resolve, reject) => {
      fetchSignal = init.signal;
      init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
    const ac3 = new AbortController();
    const pending3 = protocolFn({ url: 'wxtile://' + tilesLayerId + '/9/3/3' }, ac3);
    await tick();
    ok(fetchSignal && !fetchSignal.aborted, 'the in-flight tile fetch did not start');
    layer.holdTiles();
    ok(!fetchSignal.aborted, 'holdTiles() aborted a tile fetch already in flight');
    layer.freezeTiles();
    ok(fetchSignal.aborted, 'freezeTiles() did not abort a tile fetch already in flight');
    let threw3 = null, result3 = null;
    try { result3 = await pending3; } catch (e) { threw3 = e; }
    ok(!threw3 && result3 && result3.data, 'a tile cut off by freezeTiles() was not handed back transparent');
    deepEq(loads, [], 'a tile cut off by freezeTiles() fired tileload or tileerror');
    layer.off('tileload', onLoad);
    layer.off('tileerror', onErr);
    fetchImpl = savedFetch;
    // releaseTiles() (the view hold ending) must not lift a freeze.
    layer.releaseTiles();
    ok(layer._held === true, 'releaseTiles() lifted a freeze');
    layer._frozen = false;
    layer.releaseTiles();
  }
}

/* ---------------------------------------------------------------------- *
 * 6. setOpacity, removeLayer, and a protocol call for a removed layer
 * ---------------------------------------------------------------------- */
{
  const layer = L.__t2.layer;
  layer.setOpacity(0.5);
  const rec = gl2._paintCalls[gl2._paintCalls.length - 1];
  deepEq(rec, [tilesLayerId, 'raster-opacity', 0.5], 'setOpacity did not call setPaintProperty(id, raster-opacity, value)');

  map2.removeLayer(layer);
  ok(!gl2.getLayer(tilesLayerId), 'removeLayer left the MapLibre layer in place');
  ok(!gl2.getSource(tilesLayerId), 'removeLayer left the MapLibre source in place');

  let threw = null;
  try { await protocolFn({ url: 'wxtile://' + tilesLayerId + '/9/1/1' }, new AbortController()); }
  catch (e) { threw = e; }
  ok(threw, 'a protocol request for a removed tile layer did not reject');
}

/* ---------------------------------------------------------------------- *
 * 7. moveend reaches listeners; invalidateSize's tagged resize does not
 * ---------------------------------------------------------------------- */
{
  const moves = [];
  map2.on('moveend', e => moves.push(e));

  gl2.fire('moveend', { lngLat: undefined });
  eq(moves.length, 1, 'a genuine MapLibre moveend did not reach the L.Map listener');

  map2.invalidateSize();
  eq(moves.length, 1, 'invalidateSize (a tagged resize) reached the moveend listener, and would trigger a basemap re-download (see mapgl.js header, point 1)');

  // MapLibre's own resize observer would call resize() untagged; it must be off.
  eq(gl2.options.trackResize, false, 'MapLibre trackResize was left on; its untagged resize() reads as a gesture');

  // A WebGL context restore rebuilds every source. It is relayed as a view
  // change (movestart now, moveend once the style is back) so the §5.10 gate
  // and the basemap rule price it like any gesture.
  const starts = [];
  map2.on('movestart', () => starts.push('movestart'));
  gl2.fire('webglcontextlost', {});
  gl2.fire('webglcontextrestored', {});
  eq(starts.length, 1, 'a WebGL context restore was not relayed as movestart');
  eq(moves.length, 1, 'moveend was relayed before the restored style loaded');
  gl2.fireStyleLoad();
  eq(moves.length, 2, 'moveend was not relayed once the restored style loaded');

  // #58: opacity set while the context is gone must be re-applied on restore,
  // since MapLibre restores the style as it was at the moment of loss.
  const tl = Array.from(map2._layers)[0];
  tl.setOpacity(0.9);
  gl2.fire('webglcontextlost', {});
  tl.setOpacity(0.3); // skipped: style not ready
  eq(gl2.getLayer(tl._id).paint['raster-opacity'], 0.9, 'precondition: paint should be stale during loss');
  gl2.fire('webglcontextrestored', {});
  gl2.fireStyleLoad();
  eq(gl2.getLayer(tl._id).paint['raster-opacity'], 0.3, 'opacity set during context loss was not re-applied on restore');

  // #80: held must be a live getter on a real instance, not a copied undefined.
  eq(tl.held, false, 'TileLayer.held was not false on a fresh layer');
  tl.holdTiles();
  eq(tl.held, true, 'TileLayer.held did not reflect holdTiles()');
  tl.releaseTiles();
  eq(tl.held, false, 'TileLayer.held did not reflect releaseTiles()');
}

/* ---------------------------------------------------------------------- *
 * 8. click events carry a Leaflet-shaped latlng
 * ---------------------------------------------------------------------- */
{
  const clicks = [];
  map2.on('click', e => clicks.push(e));
  gl2.fire('click', { lngLat: { lat: 39.5, lng: -104.9 } });
  eq(clicks.length, 1, 'a MapLibre click did not reach the L.Map click listener');
  deepEq(clicks[0].latlng, { lat: 39.5, lng: -104.9 }, 'the click event did not carry a Leaflet-shaped latlng');
}

/* ---------------------------------------------------------------------- *
 * 9. polygons: fill + line layers, dash-array scaling, ring closing
 * ---------------------------------------------------------------------- */
{
  const rings = [[[40, -105], [41, -105], [41, -104]]]; // unclosed
  const poly = L.polygon(rings, { color: '#123456', weight: 2, fillOpacity: 0.08, dashArray: '6 4' });
  poly.addTo(map2);

  const sourceEntry = Array.from(gl2._sources.entries()).find(([id]) => id.startsWith('wx-polygon-'));
  ok(sourceEntry, 'L.polygon did not add a geojson source');
  const [polyId, src] = sourceEntry;
  eq(src.type, 'geojson', 'the polygon source was not a geojson source');
  const ring = src.data.geometry.coordinates[0];
  deepEq(ring[0], ring[ring.length - 1], 'an unclosed ring was not closed before being handed to MapLibre');

  const fillLayer = gl2.getLayer(polyId + '-fill');
  ok(fillLayer, 'L.polygon did not add a fill layer');
  eq(fillLayer.paint['fill-opacity'], 0.08, 'the fill layer did not use the given fillOpacity');

  const lineLayer = gl2.getLayer(polyId + '-line');
  ok(lineLayer, 'L.polygon did not add a line layer');
  deepEq(lineLayer.paint['line-dasharray'], [3, 2],
    'dashArray "6 4" at weight 2 was not scaled to [3, 2] line-dasharray units');
  // A default polygon (NWS warnings) draws at the top of overlayPane; one
  // that names outlookPane (SPC risk areas) goes beneath radar and warnings.
  eq(gl2._layers.get(polyId + '-fill').beforeId, undefined, 'a default-pane polygon was not drawn in overlayPane (top)');
  const outlookPoly = L.polygon(rings, { pane: 'outlookPane', color: '#005500', fillColor: '#66a366' });
  outlookPoly.addTo(map2);
  const outlookId = Array.from(gl2._sources.keys()).filter(id => id.startsWith('wx-polygon-')).pop();
  eq(gl2._layers.get(outlookId + '-fill').beforeId, 'wx-pane-tilePane',
    'an outlookPane polygon fill was not inserted before the tilePane anchor');
  eq(gl2._layers.get(outlookId + '-line').beforeId, 'wx-pane-tilePane',
    'an outlookPane polygon line was not inserted before the tilePane anchor');
  map2.removeLayer(outlookPoly);
}

/* ---------------------------------------------------------------------- *
 * 10. L.geoJSON(...).getBounds()
 * ---------------------------------------------------------------------- */
{
  const multi = {
    type: 'MultiPolygon',
    coordinates: [
      [[[-105, 40], [-104, 40], [-104, 41], [-105, 41], [-105, 40]]],
      [[[-110, 35], [-109, 35], [-109, 36], [-110, 36], [-110, 35]]]
    ]
  };
  const bounds = L.geoJSON(multi).getBounds();
  eq(bounds.getSouth(), 35, 'MultiPolygon bounds south was wrong');
  eq(bounds.getWest(), -110, 'MultiPolygon bounds west was wrong');
  eq(bounds.getNorth(), 41, 'MultiPolygon bounds north was wrong');
  eq(bounds.getEast(), -104, 'MultiPolygon bounds east was wrong');
  ok(bounds.isValid(), 'a real MultiPolygon\'s bounds were reported invalid');

  // An alert split at the date line should fit a few degrees, not the whole world.
  const islands = L.geoJSON({
    type: 'MultiPolygon',
    coordinates: [
      [[[178, 51], [180, 51], [180, 53], [178, 51]]],
      [[[-180, 51], [-179, 52], [-180, 53], [-180, 51]]]
    ]
  }).getBounds();
  ok(islands.isValid(), 'date-line bounds must be ordered for fitBounds');
  eq(islands.getWest(), 178, 'lost the western edge of a split alert');
  eq(islands.getEast(), 181, 'the eastern edge should be just past 180');
  eq(islands.getSouth(), 51, 'wrapping changed the southern edge');
  eq(islands.getNorth(), 53, 'wrapping changed the northern edge');

  const greenwich = L.geoJSON({ type: 'MultiPoint', coordinates: [[-1, 50], [1, 51]] }).getBounds();
  eq(greenwich.getWest(), -1, 'wrapped an ordinary western longitude');
  eq(greenwich.getEast(), 1, 'expanded a small span across Greenwich');

  const empty = L.geoJSON({ type: 'Polygon', coordinates: [] }).getBounds();
  ok(!empty.isValid(), 'an empty geometry was reported as valid bounds');
}

/* ---------------------------------------------------------------------- *
 * 11. layerGroup with a circleMarker child
 * ---------------------------------------------------------------------- */
{
  const group = L.layerGroup();
  const marker = L.circleMarker([40, -105], { radius: 6 });
  group.addLayer(marker);

  const before = markerInstances.length;
  group.addTo(map2);
  eq(markerInstances.length, before + 1, 'adding a layerGroup with a circleMarker child did not create a MapLibre Marker');
  const created = markerInstances[markerInstances.length - 1];
  eq(created.added, true, 'the Marker created for the circleMarker was never added to the map');

  group.clearLayers();
  eq(created.added, false, 'clearLayers() did not remove the Marker created for the circleMarker');
}

console.log('PASS mapgl.js (' + asserted + ' assertions): ZOOM_OFFSET, tile-layer panes, wxtile:// protocol '
  + 'fetch/charge/events, §5.10 hold gate, resize-vs-move filtering, polygons, and geoJSON bounds');

}

main().catch(e => { console.error(e); process.exit(1); });
