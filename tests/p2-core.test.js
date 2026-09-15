'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const storage = new Map([
  ['wxscope.usage', JSON.stringify({ day: 7, month: {}, dayBytes: '0', monthBytes: null,
    dayEstimated: 'yes', monthEstimated: true })],
  ['wxscope.dataCap', JSON.stringify('not-a-number')],
  ['wxscope.dataCapScope', JSON.stringify('forever')]
]);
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
  observe(options) {
    if (!options || options.type !== 'resource' || options.buffered !== true) {
      throw new Error('resource observer was not started in buffered mode');
    }
  }
}

let timerId = 0;
const windowObject = { addEventListener() {} };
const context = {
  window: windowObject,
  location: { href: 'http://127.0.0.1:8777/index.html', origin: 'http://127.0.0.1:8777' },
  document: { hidden: false, getElementById: element, addEventListener() {} },
  localStorage: {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); }
  },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, AbortController, DOMException, console,
  setTimeout() { return ++timerId; }, clearTimeout() {},
  setInterval() { return ++timerId; }, clearInterval() {},
  PerformanceObserver: PerformanceObserverMock
};
windowObject.window = windowObject;

vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8'), context,
  { filename: 'core.js' });

const WX = windowObject.WX;
WX.initCore();

if (WX.data.cap !== 0 || WX.data.capScope !== 'session') {
  throw new Error('invalid persisted cap was accepted');
}
if (WX.data.todayBytes !== 0 || WX.data.monthBytes !== 0) {
  throw new Error('invalid persisted usage counters were accepted');
}
if (typeof observerCallback !== 'function') throw new Error('resource observer did not start');

observerCallback({ getEntries() { return [
  { name: 'http://127.0.0.1:8777/js/core.js', initiatorType: 'script', transferSize: 1000, encodedBodySize: 800 },
  { name: 'http://127.0.0.1:8777/css/wx.css', initiatorType: 'link', transferSize: 2000, encodedBodySize: 1800 },
  // A duplicate observer entry and a cache hit must not be charged.
  { name: 'http://127.0.0.1:8777/js/core.js', initiatorType: 'script', transferSize: 1000, encodedBodySize: 800 },
  { name: 'http://127.0.0.1:8777/js/radar.js', initiatorType: 'script', transferSize: 0, encodedBodySize: 900 }
]; } });

if (WX.data.totalBytes !== 3000 || WX.data.todayBytes !== 3000 || WX.data.monthBytes !== 3000) {
  throw new Error('shell transfer accounting was not exact');
}
if (!/shell 2\.9 KB/.test(element('dataBreakdown').textContent) ||
    !/shell 2\.9 KB/.test(element('dataBySource').textContent)) {
  throw new Error('shell transfer was not shown as a distinct source');
}

WX.addData(500, 'api', 'https://api.weather.gov/test', false);
if (WX.data.todayBytes !== 3500) throw new Error('usage counter concatenated instead of adding');
WX.data.setCap(Infinity, 'forever');
if (WX.data.cap !== 0 || WX.data.capScope !== 'session') throw new Error('invalid runtime cap was accepted');

console.log('PASS persisted numeric validation and first-load shell accounting');
