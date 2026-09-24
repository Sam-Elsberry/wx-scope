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
function createImageBitmap(blob, opts) { return createImageBitmapImpl(blob, opts); }

class FakeBlob {
  constructor(parts) { this.parts = parts; }
}

// A canvas that records what a composed tile draws (#20).
const canvases = [];
class FakeCanvas {
  constructor(w, h) {
    this.width = w; this.height = h; this.ops = [];
    canvases.push(this);
  }
  getContext() {
    const ops = this.ops;
    const self = this;
    return {
      getImageData(x, y, w, h) { ops.push(['get', w, h]); return { data: new Uint8ClampedArray(w * h * 4).fill(7) }; },
      putImageData(img) { self.put = Array.from(img.data.slice(0, 4)); ops.push(['put']); },
      save() { ops.push(['save']); }, restore() { ops.push(['restore']); },
      beginPath() { ops.push(['beginPath']); }, clip() { ops.push(['clip']); },
      rect(x, y, w, h) { ops.push(['rect', x, y, w, h]); },
      drawImage(img, x, y, w, h) { ops.push(['draw', img instanceof FakeCanvas ? 'canvas' : img.src, x, y, w, h]); }
    };
  }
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
  OffscreenCanvas: FakeCanvas,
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
  eq(gl2._layers.get(satLayerId).beforeId, 'wx-pane-tilePane',
    'a satellitePane tile layer was not inserted before the tilePane anchor');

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
    let threw = null, result = null;
    try { result = await protocolFn({ url: 'wxtile://' + tilesLayerId + '/8/1/2' }, new AbortController()); }
    catch (e) { threw = e; }
    ok(!threw && result && result.data, 'an undecodable tile was handed to MapLibre as an error, not a transparent tile');
    deepEq(events, ['tileerror'], 'an undecodable tile fired tileload, or did not fire tileerror');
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

/* ---------------------------------------------------------------------- *
 * 12. composed tiles (#20): a per-tile plan, several parts, one outcome
 * ---------------------------------------------------------------------- */
{
  const plans = [];
  const composed = L.tileLayer((z, x, y) => {
    plans.push([z, x, y]);
    if (x === 0) return 'https://rv.test/' + z + '/' + x + '/' + y + '.png';
    return {
      size: 512,
      parts: [
        { url: 'https://rv.test/' + z + '/' + x + '/' + y + '.png', x: 0, y: 0, w: 512, h: 512 },
        { url: 'https://iem.test/a.png', x: 0, y: 0, w: 256, h: 256, clip: [[0, 0, 300, 512]] },
        { url: 'https://iem.test/b.png', x: 256, y: 0, w: 256, h: 256, clip: [[0, 0, 300, 512]] }
      ]
    };
  }, { maxNativeZoom: 7 });
  composed.addTo(map2);
  const id = gl2._layerOrder.find(l => !String(l).startsWith('wx-pane-') && gl2.getSource(l) &&
    gl2.getSource(l).maxzoom === 7);
  ok(id, 'the plan-driven tile layer was not added');
  const events = [];
  composed.on('tileload', e => events.push('tileload:' + e.url));
  composed.on('tileerror', () => events.push('tileerror'));
  fetchImpl = url => Promise.resolve({
    ok: true, status: 200,
    headers: { get: name => name === 'content-length' ? (url.includes('iem') ? null : '4000') : null },
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
  });
  createImageBitmapImpl = blobOrCanvas => Promise.resolve(blobOrCanvas instanceof FakeCanvas
    ? { composedFrom: blobOrCanvas } : { src: 'bitmap' });

  // A plan that is a plain URL behaves exactly like a template tile.
  const beforeFetch = fetchCalls.length;
  await protocolFn({ url: 'wxtile://' + id + '/7/0/5' }, new AbortController());
  eq(fetchCalls.length, beforeFetch + 1, 'a string plan did not fetch exactly its URL');
  eq(fetchCalls[beforeFetch].url, 'https://rv.test/7/0/5.png');

  // A composed plan: every part fetched and charged once, drawn in order,
  // clipped where asked, and handed over as one tile.
  const beforeRec = wxCalls.record.length;
  const beforeCanvases = canvases.length;
  const result = await protocolFn({ url: 'wxtile://' + id + '/7/1/5' }, new AbortController());
  await tick();
  eq(fetchCalls.length, beforeFetch + 4, 'a composed plan did not fetch each of its three parts');
  eq(wxCalls.record.length, beforeRec + 3, 'each part was not charged exactly once');
  deepEq(wxCalls.record.slice(beforeRec).map(r => r.url).sort(),
    ['https://iem.test/a.png', 'https://iem.test/b.png', 'https://rv.test/7/1/5.png'],
    'the parts were not charged under their own URLs');
  eq(canvases.length, beforeCanvases + 1, 'a composed tile did not draw into one canvas');
  const c = canvases[canvases.length - 1];
  eq(c.width, 512, 'the canvas was not the plan\'s size');
  const draws = c.ops.filter(op => op[0] === 'draw');
  deepEq(draws.map(op => op.slice(2)), [[0, 0, 512, 512], [0, 0, 256, 256], [256, 0, 256, 256]],
    'the parts were not drawn at their rectangles, in order');
  const firstClip = c.ops.findIndex(op => op[0] === 'clip');
  ok(firstClip > c.ops.findIndex(op => op[0] === 'draw'), 'the base part was clipped');
  deepEq(c.ops[firstClip - 1], ['rect', 0, 0, 300, 512], 'the clip rectangle was not applied');
  ok(result.data && result.data.composedFrom === c, 'the composed canvas was not what MapLibre received');
  ok(events.includes('tileload:https://rv.test/7/1/5.png') && !events.includes('tileerror'),
    'a composed tile did not end in exactly one tileload');

  // One failed part fails the whole tile: never a half-drawn picture, and
  // the parts that answered are still charged.
  events.length = 0;
  fetchImpl = url => Promise.resolve(url.includes('b.png')
    ? { ok: false, status: 503, headers: { get: () => null }, arrayBuffer: () => Promise.reject(new Error('no')) }
    : { ok: true, status: 200, headers: { get: () => '10' }, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)) });
  const beforeFail = wxCalls.record.length;
  const failed = await protocolFn({ url: 'wxtile://' + id + '/7/2/5' }, new AbortController());
  await tick();
  deepEq(events, ['tileerror'], 'a composed tile with a failed part was not a tileerror');
  eq(wxCalls.record.length, beforeFail + 3, 'parts of a failed composed tile went uncharged');
  ok(failed && failed.data && !failed.data.composedFrom, 'a failed composed tile was drawn anyway');
  deepEq(plans.slice(-3), [[7, 0, 5], [7, 1, 5], [7, 2, 5]], 'the plan was not asked for the requested z/x/y');
  fetchImpl = () => Promise.resolve({
    ok: true, status: 200, headers: { get: () => '111' }, arrayBuffer: () => Promise.resolve(new ArrayBuffer(8))
  });
  createImageBitmapImpl = () => Promise.resolve({ ok: true });
}

/* ---------------------------------------------------------------------- *
 * 13. a part's pixels are rewritten before it is drawn (#20 repaint)
 * ---------------------------------------------------------------------- */
{
  let seen = null, fail = false;
  const decodeOpts = [];
  const repainted = L.tileLayer(() => ({
    size: 256,
    parts: [{ url: 'https://rv.test/r.png', x: 0, y: 0, w: 256, h: 256,
      transform(data) { if (fail) throw new Error('unknown palette'); seen = data.length; data[0] = 42; } }]
  }), { maxNativeZoom: 6 });
  repainted.addTo(map2);
  const id = gl2._layerOrder.find(l => gl2.getSource(l) && gl2.getSource(l).maxzoom === 6);
  const events = [];
  repainted.on('tileload', () => events.push('tileload'));
  repainted.on('tileerror', () => events.push('tileerror'));
  createImageBitmapImpl = (src, opts) => {
    if (!(src instanceof FakeCanvas)) decodeOpts.push(opts);
    return Promise.resolve(src instanceof FakeCanvas ? { composedFrom: src } : { src: 'bitmap', width: 256, height: 256, close() { this.closed = true; } });
  };
  const beforeCanvases = canvases.length;
  await protocolFn({ url: 'wxtile://' + id + '/6/1/1' }, new AbortController());
  await tick();
  eq(seen, 256 * 256 * 4, 'the transform was not handed the part\'s full RGBA pixels');
  deepEq(decodeOpts[0], { premultiplyAlpha: 'none', colorSpaceConversion: 'none' },
    'a repainted part was decoded with premultiplication or colour conversion');
  const scratch = canvases[beforeCanvases];
  deepEq(scratch.put.slice(0, 1), [42], 'the rewritten pixels were not put back');
  const composite = canvases[canvases.length - 1];
  deepEq(composite.ops.filter(op => op[0] === 'draw').map(op => op[1]), ['canvas'],
    'the composite drew the original bitmap, not the repainted pixels');
  deepEq(events, ['tileload']);
  fail = true;
  events.length = 0;
  await protocolFn({ url: 'wxtile://' + id + '/6/1/2' }, new AbortController());
  await tick();
  deepEq(events, ['tileerror'], 'a transform that rejected the pixels did not fail the tile');
  createImageBitmapImpl = () => Promise.resolve({ ok: true });
}

console.log('PASS mapgl.js (' + asserted + ' assertions): ZOOM_OFFSET, tile-layer panes, wxtile:// protocol '
  + 'fetch/charge/events, §5.10 hold gate, resize-vs-move filtering, polygons, geoJSON bounds, and composed and repainted tiles');

}

main().catch(e => { console.error(e); process.exit(1); });
