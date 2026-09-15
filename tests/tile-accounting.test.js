'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const storage = new Map([
  ['wxscope.tileBytes', JSON.stringify({ rainviewer: { n: 3, avg: 500 } })]
]);
const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, className: '', textContent: '', hidden: false, checked: false, value: '', disabled: false,
    style: {}, classList: { add() {}, remove() {}, toggle() {} }
  });
  return elements.get(id);
}

const pending = [];
function fetchMock(url, opts) {
  return new Promise(resolve => pending.push({ url, opts, resolve }));
}

let timerId = 0;
const windowListeners = {};
const windowObject = { addEventListener(name, fn) { windowListeners[name] = fn; } };
const context = {
  window: windowObject,
  document: {
    hidden: false,
    getElementById: element,
    addEventListener() {}
  },
  localStorage: {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); }
  },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, AbortController, DOMException, console, fetch: fetchMock,
  setTimeout() { return ++timerId; }, clearTimeout() {},
  setInterval() { return ++timerId; }, clearInterval() {},
  PerformanceObserver: undefined
};
windowObject.window = windowObject;

vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8'), context,
  { filename: 'core.js' });

const WX = windowObject.WX;
WX.data.setMeasuring(true);

function response(ok, length) {
  return { ok, headers: { get(name) { return name === 'content-length' ? String(length) : null; } } };
}

function take(fragment) {
  const i = pending.findIndex(p => p.url.includes(fragment));
  if (i < 0) throw new Error('no pending request matching ' + fragment);
  return pending.splice(i, 1)[0];
}

(async () => {
  const bad = WX.recordTileTraffic('https://tile.rainviewer.com/bad.png', 0, 0);
  const first = WX.recordTileTraffic('https://tile.rainviewer.com/first.png', 0, 0);
  const second = WX.recordTileTraffic('https://tile.rainviewer.com/second.png', 0, 0);

  // Resolve successes before the failed claim. The old algorithm divided both
  // by three, then rolled the failed claim back after the average was damaged.
  take('first').resolve(response(true, 90000));
  take('second').resolve(response(true, 60000));
  take('bad').resolve(response(false, 500));
  await Promise.all([bad, first, second]);

  const third = WX.recordTileTraffic('https://tile.rainviewer.com/third.png', 0, 0);
  take('third').resolve(response(true, 120000));
  await third;

  const saved = JSON.parse(storage.get('wxscope.tileBytesV2'));
  const rec = saved && saved.rainviewer;
  if (!rec || rec.n !== 3 || rec.sum !== 270000 || rec.avg !== 90000) {
    throw new Error('concurrent measurement average was corrupted: ' + JSON.stringify(rec));
  }
  if (WX.measuredTileBytes('rainviewer') !== 90000) {
    throw new Error('measured tile weight was not exposed accurately');
  }
  if (WX.test.tileBytesFor('https://mesonet.agron.iastate.edu/example.png') !== 6 * 1024 ||
      WX.test.tileBytesFor('https://tiles.openfreemap.org/example.pbf') !== 88 * 1024) {
    throw new Error('meter weights are not the measured averages');
  }
  if (WX.test.tileBytesFor('https://tiles.openfreemap.org/planet/build-20260823/3/1/2.pbf') !== 260 * 1024 ||
      WX.test.tileBytesFor('https://tiles.openfreemap.org/planet/7/1/2.pbf') !== 85 * 1024 ||
      WX.test.tileBytesFor('https://tiles.openfreemap.org/planet/9/1/2.pbf') !== 88 * 1024) {
    throw new Error('OpenFreeMap accounting did not use its measured source-zoom weights');
  }
  if (!storage.has('wxscope.tileBytes') || saved.rainviewer.avg === 500) {
    throw new Error('the invalid v1 measurement was reused');
  }

  console.log('PASS concurrent tile averaging, non-2xx rejection, and versioned estimates');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
