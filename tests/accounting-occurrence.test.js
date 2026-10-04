'use strict';

// C08, C11 and C12 are all the same underlying question: what counts as one
// charge. A same-origin proxy was charged twice and labelled shell; a tile URL
// was charged once for the whole session even when it genuinely crossed the
// wire again; and the opt-in measurement probe was never charged at all.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ORIGIN = 'http://127.0.0.1:8777';

let clock = Date.now();
let performanceClock = 0;
class FakeDate extends Date {
  static now() { return clock; }
}

const storage = new Map();
const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, className: '', textContent: '', hidden: false, checked: false, value: '', disabled: false,
    style: {}, classList: { add() {}, remove() {}, toggle() {} }
  });
  return elements.get(id);
}

let observerCallback = null;
class PerformanceObserverMock {
  constructor(callback) { observerCallback = callback; }
  observe() {}
}

let respond = null;
let fetchCount = 0;

const windowObject = { addEventListener() {} };
const context = {
  window: windowObject,
  location: { href: ORIGIN + '/index.html', origin: ORIGIN },
  document: { hidden: false, getElementById: element, addEventListener() {} },
  localStorage: {
    get length() { return storage.size; },
    key(i) { return Array.from(storage.keys())[i] || null; },
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); }
  },
  fetch(url) { fetchCount++; return respond(String(url)); },
  Date: FakeDate, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, AbortController, DOMException, console,
  setTimeout() { return 1; }, clearTimeout() {},
  setInterval() { return 1; }, clearInterval() {},
  performance: { now() { return performanceClock; } },
  PerformanceObserver: PerformanceObserverMock
};
windowObject.window = windowObject;

vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8'), context,
  { filename: 'core.js' });

const WX = windowObject.WX;
WX.initCore();

function headers(map) {
  return { get(name) { return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null; } };
}

function entries(list) {
  observerCallback({ getEntries() { return list; } });
}

(async () => {
  /* ---------- C08: a same-origin proxy is not shell ---------- */

  assert.strictEqual(WX.registerApiPath('/', 'nominatim'), false,
    'registering the whole origin as an API path would relabel the shell itself');
  assert.strictEqual(WX.registerApiPath('https://elsewhere.test/nominatim', 'nominatim'), false,
    'a cross-origin endpoint was accepted as a same-origin API path');
  assert.strictEqual(WX.registerApiPath('/nominatim', 'nominatim'), true);

  assert.strictEqual(WX.test.sourceKeyFor(ORIGIN + '/nominatim/search?q=denver'), 'nominatim',
    'proxied geocoder traffic is still attributed to the shell');
  assert.strictEqual(WX.test.sourceKeyFor(ORIGIN + '/js/core.js'), 'shell');
  assert.strictEqual(WX.test.sourceKeyFor(ORIGIN + '/nominatimsomethingelse'), 'shell',
    'the path prefix matched a different path that merely starts with the same characters');

  const proxyUrl = ORIGIN + '/nominatim/search?q=denver';
  respond = async () => ({ ok: true, status: 200, headers: headers({ 'content-length': '512' }) });
  await WX.quietFetch(proxyUrl);
  assert.strictEqual(WX.data.totalBytes, 512, 'the proxy response was not charged once');
  assert.match(element('dataBySource').textContent, /Nominatim/,
    'proxied traffic was not attributed to Nominatim in the breakdown');

  // The same transfer now arrives through Resource Timing. It is one request.
  entries([{ name: proxyUrl, initiatorType: 'fetch', transferSize: 512, encodedBodySize: 480 }]);
  assert.strictEqual(WX.data.totalBytes, 512,
    'the proxy transfer was charged twice — once by the fetch wrapper and again by the observer');

  // A genuine shell asset still counts, and a duplicate report of it does not.
  entries([
    { name: ORIGIN + '/js/core.js', initiatorType: 'script', transferSize: 1000, encodedBodySize: 900 },
    { name: ORIGIN + '/js/core.js', initiatorType: 'script', transferSize: 1000, encodedBodySize: 900 }
  ]);
  assert.strictEqual(WX.data.totalBytes, 1512, 'shell accounting changed');
  assert.match(element('dataBreakdown').textContent, /shell 1000 B|shell 1\.0 KB/,
    'the shell category no longer receives ordinary application assets');

  /* ---------- C11: one occurrence, not one URL for the session ---------- */

  const before = WX.data.totalBytes;
  const tile = 'https://tilecache.rainviewer.com/v2/radar/1/512/7/1/2/2/1_1.png';

  // MapLibre's fallback and the window observer report the same announced
  // request. Its occurrence identity, not its URL, suppresses the duplicate.
  performanceClock = 10;
  const tileOccurrence = WX.beginTileOccurrence(tile);
  WX.recordTileTraffic(tile, 0, 0, tileOccurrence);
  const afterFirst = WX.data.totalBytes;
  assert.strictEqual(afterFirst - before, 45 * 1024, 'the first tile occurrence was not charged');
  WX.recordTileTiming({ name: tile, startTime: 10, transferSize: 0, encodedBodySize: 0 });
  assert.strictEqual(WX.data.totalBytes, afterFirst,
    'the second reporting path charged the same occurrence again');

  // Without Timing-Allow-Origin, zero transfer/body sizes do not prove a cache
  // hit: they can hide a cache-evicted network re-download. Each distinct
  // timing occurrence therefore receives the conservative source estimate.
  const opaqueTile = 'https://tilecache.rainviewer.com/v2/radar/1/512/7/3/4/2/1_1.png';
  const opaqueStart = WX.data.totalBytes;
  WX.recordTileTiming({ name: opaqueTile, startTime: 100, transferSize: 0, encodedBodySize: 0 });
  WX.recordTileTiming({ name: opaqueTile, startTime: 200, transferSize: 0, encodedBodySize: 0 });
  assert.strictEqual(WX.data.totalBytes - opaqueStart, 2 * 45 * 1024,
    'distinct opaque timings were permanently treated as URL cache hits');

  // A visible representation size alongside zero transfer bytes is affirmative
  // cache evidence and remains free.
  WX.recordTileTiming({ name: opaqueTile, startTime: 300, transferSize: 0,
    encodedBodySize: 12345, decodedBodySize: 14000 });
  assert.strictEqual(WX.data.totalBytes - opaqueStart, 2 * 45 * 1024,
    'an affirmative Resource Timing cache hit was charged');

  // But a later report with a proven transfer is a genuine second download.
  const provenRetransferStart = WX.data.totalBytes;
  WX.recordTileTraffic(tile, 31337, 0);
  assert.strictEqual(WX.data.totalBytes - provenRetransferStart, 31337,
    'a proven later transfer of the same tile was silently free, so the cap undercounts');

  /* ---------- D08: identity survives rapid repeats and slow timing ---------- */

  const repeated = 'https://tiles.openfreemap.org/planet/7/1/2.pbf';
  performanceClock = 100;
  const rapidA = WX.beginTileOccurrence(repeated);
  performanceClock = 101;
  const rapidB = WX.beginTileOccurrence(repeated);
  const rapidStart = WX.data.totalBytes;
  WX.recordTileTraffic(repeated, 111, 0, rapidA);
  WX.recordTileTraffic(repeated, 222, 0, rapidB);
  assert.strictEqual(WX.data.totalBytes - rapidStart, 333,
    'two proven rapid retransfers sharing one URL were collapsed into one charge');

  performanceClock = 500;
  const slow = WX.beginTileOccurrence(repeated);
  const slowStart = WX.data.totalBytes;
  WX.recordTileTraffic(repeated, 0, 0, slow); // five-second cautious fallback
  clock += 15000;
  WX.recordTileTiming({ name: repeated, startTime: 500, transferSize: 333, encodedBodySize: 333 });
  assert.strictEqual(WX.data.totalBytes - slowStart, 85 * 1024,
    'one slow request was charged once for fallback and again for its late timing');

  // Request A never produces timing. B starts much later and does. FIFO URL
  // matching used to bind B's real bytes to already-charged A and undercount B.
  const orphaned = 'https://tiles.openfreemap.org/planet/8/3/4.pbf';
  performanceClock = 1000;
  const requestA = WX.beginTileOccurrence(orphaned);
  const orphanStart = WX.data.totalBytes;
  WX.recordTileTraffic(orphaned, 0, 0, requestA);
  performanceClock = 20000;
  const requestB = WX.beginTileOccurrence(orphaned);
  WX.recordTileTiming({ name: orphaned, startTime: 20000, transferSize: 123456,
    encodedBodySize: 120000 });
  WX.recordTileTraffic(orphaned, 0, 0, requestB);
  assert.strictEqual(WX.data.totalBytes - orphanStart, 88 * 1024 + 123456,
    'a later real transfer was swallowed by an older fallback-only occurrence');
  WX.recordTileTiming({ name: orphaned, startTime: 20000, transferSize: 123456,
    encodedBodySize: 120000 });
  assert.strictEqual(WX.data.totalBytes - orphanStart, 88 * 1024 + 123456,
    'two timing reporters charged request B twice');

  // MapLibre worker timing uses a different monotonic-clock origin and OFM
  // hides transfer bytes. It is not a second occurrence; the explicit request
  // id remains pending for its one fallback charge.
  const workerRelative = 'https://tiles.openfreemap.org/planet/9/5/6.pbf';
  performanceClock = 50000;
  const workerRequest = WX.beginTileOccurrence(workerRelative);
  const workerStart = WX.data.totalBytes;
  WX.recordTileTiming({ name: workerRelative, startTime: 10,
    transferSize: 0, encodedBodySize: 0 }, true);
  WX.recordTileTraffic(workerRelative, 0, 0, workerRequest);
  assert.strictEqual(WX.data.totalBytes - workerStart, 88 * 1024,
    'worker-relative hidden timing created a phantom occurrence before fallback');

  const workerProven = 'https://tiles.openfreemap.org/planet/10/7/8.pbf';
  performanceClock = 60000;
  const workerProvenId = WX.beginTileOccurrence(workerProven);
  const provenStart = WX.data.totalBytes;
  WX.recordTileTiming({ name: workerProven, startTime: 3,
    transferSize: 777, encodedBodySize: 700 }, true);
  WX.recordTileTraffic(workerProven, 0, 0, workerProvenId);
  assert.strictEqual(WX.data.totalBytes - provenStart, 777,
    'positive worker timing and its announced fallback were charged separately');

  const workerOrphan = 'https://tiles.openfreemap.org/planet/11/9/10.pbf';
  performanceClock = 70000;
  const workerOld = WX.beginTileOccurrence(workerOrphan);
  const workerOrphanStart = WX.data.totalBytes;
  WX.recordTileTraffic(workerOrphan, 0, 0, workerOld);
  performanceClock = 71000;
  const workerNew = WX.beginTileOccurrence(workerOrphan);
  WX.recordTileTiming({ name: workerOrphan, startTime: 1,
    transferSize: 90000, encodedBodySize: 88000 }, true);
  WX.recordTileTraffic(workerOrphan, 0, 0, workerNew);
  assert.strictEqual(WX.data.totalBytes - workerOrphanStart, 88 * 1024 + 90000,
    'worker timing for a later request was swallowed by an older charged fallback');

  /* ---------- C12: the measurement probe costs something, so it is counted ---------- */

  WX.data.setMeasuring(true);

  async function probe(url, responder) {
    respond = responder;
    fetchCount = 0;
    const start = WX.data.totalBytes;
    clock += 60000;
    await WX.recordTileTraffic(url, 0, 0);
    return { charged: WX.data.totalBytes - start, fetches: fetchCount };
  }

  const estimate = 45 * 1024;    // the built-in RainViewer weight

  const aborted = await probe('https://tilecache.rainviewer.com/a.png',
    async () => { throw new Error('aborted'); });
  assert.strictEqual(aborted.fetches, 1, 'the probe did not run');
  assert.strictEqual(aborted.charged, estimate,
    'an aborted probe that never reached the wire was charged anyway');

  const opaque = await probe('https://tilecache.rainviewer.com/b.png',
    async () => ({ ok: true, status: 200, headers: headers({}) }));
  assert.strictEqual(opaque.charged, estimate * 2,
    'a probe whose size the browser hides was treated as free');

  const failed = await probe('https://tilecache.rainviewer.com/c.png',
    async () => ({ ok: false, status: 500, headers: headers({ 'content-length': '700' }) }));
  assert.strictEqual(failed.charged, estimate + 700,
    'an error response body crossed the wire but was not charged');
  assert.strictEqual(WX.measuredTileBytes('rainviewer'), null,
    'a failed probe contributed to the learned average');

  const sampled = await probe('https://tilecache.rainviewer.com/d.png',
    async () => ({ ok: true, status: 200, headers: headers({ 'content-length': '90000' }) }));
  assert.strictEqual(sampled.charged, estimate + 90000,
    'a successful probe was not charged as the second request it is');
  assert.strictEqual(WX.measuredTileBytes('rainviewer'), 90000,
    'the sample itself was lost while charging for it');

  /* ---------- C13: a HEAD is charged for its headers, not for the body it
     describes ----------
     HTTP requires a HEAD response to carry the Content-Length a GET would
     have returned. The satellite freshness probe is a HEAD against a tile, so
     that figure is tens of kilobytes describing an exchange of headers. Charge
     it and the cheapest request in the app becomes one of the most expensive:
     a poll every two minutes would spend more than a megabyte an hour on
     metadata alone and drive a 5 MB cap into the ground without a single
     picture being drawn. */

  const gibs = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/' +
    'GOES-East_ABI_GeoColor/default/default/GoogleMapsCompatible_Level7/0/0/0.png';

  const beforeHead = WX.data.totalBytes;
  respond = async () => ({
    ok: true, status: 200,
    // The real service sends exactly this: a large Content-Length and no body.
    headers: headers({ 'content-length': '46642', 'layer-time-actual': '2026-08-23T01:40:00Z' }),
    async arrayBuffer() { return new ArrayBuffer(0); }
  });
  const headRes = await WX.trackedFetch(gibs, { method: 'HEAD' });
  await headRes.arrayBuffer();
  const headCharge = WX.data.totalBytes - beforeHead;
  assert.ok(headCharge > 0, 'a HEAD still costs an exchange of headers and must be charged something');
  assert.ok(headCharge < 4096,
    'a HEAD was charged its Content-Length (' + headCharge + ' B) rather than its headers');

  // The header the whole satellite product depends on survives the wrapper.
  assert.strictEqual(headRes.headers.get('layer-time-actual'), '2026-08-23T01:40:00Z',
    'the stated imagery time was lost between fetch and caller');

  // A GET of the same shape is still charged in full: the exemption is about
  // the method, not about this host.
  const beforeGet = WX.data.totalBytes;
  respond = async () => ({
    ok: true, status: 200,
    headers: headers({ 'content-length': '46642' }),
    async arrayBuffer() { return new ArrayBuffer(0); }
  });
  const getRes = await WX.trackedFetch(gibs);
  await getRes.arrayBuffer();
  assert.strictEqual(WX.data.totalBytes - beforeGet, 46642,
    'an ordinary GET stopped being charged its Content-Length');

  // #56: a request cancelled before transfer is dropped, not charged; an
  // ordinary one still takes its fallback charge.
  const cancelUrl = 'https://tiles.openfreemap.org/planet/8/7/7.pbf';
  const cancelled = WX.beginTileOccurrence(cancelUrl);
  const cancelStart = WX.data.totalBytes;
  WX.cancelTileOccurrence(cancelled);
  WX.cancelTileOccurrence(null);
  assert.strictEqual(WX.data.totalBytes, cancelStart, 'cancelling charged bytes');
  const kept = WX.beginTileOccurrence(cancelUrl);
  WX.recordTileTraffic(cancelUrl, 0, 0, kept);
  assert.strictEqual(WX.data.totalBytes - cancelStart, 88 * 1024, 'uncancelled request lost its fallback charge');
  WX.cancelTileOccurrence(kept);
  WX.recordTileTraffic(cancelUrl, 0, 0, kept);
  assert.strictEqual(WX.data.totalBytes - cancelStart, 88 * 1024, 'cancel after charge changed the total');
  const mv = fs.readFileSync(path.join(__dirname, '..', 'js', 'mapview.js'), 'utf8');
  assert(/WX\.cancelTileOccurrence\(occurrenceId\)/.test(mv) && /basemapGeneration\+\+/.test(mv),
    'mapview no longer skips the fallback for aborted basemap requests');

  console.log('PASS same-origin API attribution, tile occurrence accounting, metered measurement probes, ' +
    'and bodiless HEAD charging');
})().catch(err => {
  console.error('FAIL ' + (err && err.message));
  process.exitCode = 1;
});
