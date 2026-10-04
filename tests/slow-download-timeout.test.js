'use strict';

// #49: a large download on a slow link must not abort while bytes still arrive
// (idleTimeoutMs), and a body finishing long after headers must be charged once
// (API occurrence claim held until the request settles).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ORIGIN = 'http://127.0.0.1:8777';
let now = 1000000;
class FakeDate extends Date { static now() { return now; } }
const timers = new Map();
let tid = 0;
function tick(ms) {
  const target = now + ms;
  for (;;) {
    let w = null;
    for (const [id, t] of timers) if (t.due <= target && (!w || t.due < w.t.due)) w = { id, t };
    if (!w) break;
    now = w.t.due; timers.delete(w.id); w.t.fn();
  }
  now = target;
}
const storage = new Map();
const els = new Map();
function element(id) {
  if (!els.has(id)) els.set(id, { id, className: '', textContent: '', hidden: false, checked: false,
    value: '', disabled: false, style: {}, classList: { add() {}, remove() {}, toggle() {} } });
  return els.get(id);
}
let observerCallback = null;
class PO { constructor(cb) { observerCallback = cb; } observe() {} }
let respond = null;
const windowObject = { addEventListener() {} };
const context = {
  window: windowObject,
  location: { href: ORIGIN + '/index.html', origin: ORIGIN },
  document: { hidden: false, getElementById: element, addEventListener() {} },
  localStorage: {
    get length() { return storage.size; }, key(i) { return Array.from(storage.keys())[i] || null; },
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); }, removeItem(k) { storage.delete(k); }
  },
  fetch(url, opts) { return respond(String(url), opts); },
  Date: FakeDate, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, AbortController, DOMException, console, Response, ReadableStream, TextEncoder,
  setTimeout(fn, ms) { const id = ++tid; timers.set(id, { fn, due: now + Number(ms) }); return id; },
  clearTimeout(id) { timers.delete(id); },
  setInterval() { return 1; }, clearInterval() {},
  performance: { now() { return now; } }, PerformanceObserver: PO
};
windowObject.window = windowObject;
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8'), context,
  { filename: 'core.js' });
const WX = windowObject.WX;
WX.initCore();
WX.registerApiPath('/data', 'nominatim');

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function entries(list) { observerCallback({ getEntries() { return list; } }); }

// A controllable chunked network body that errors when the request aborts.
function slowResponse(signal, len) {
  let ctl;
  const stream = new ReadableStream({
    start(c) {
      ctl = c;
      signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')),
        { once: true });
    }
  });
  const res = new Response(stream, { status: 200, headers: { 'content-length': String(len) } });
  return { res, push: s => ctl.enqueue(new TextEncoder().encode(s)), end: () => ctl.close() };
}

(async () => {
  const url = ORIGIN + '/data/places.csv';

  // 1. Bytes keep arriving every 10 s for 60 s: no abort, one charge.
  let net = null;
  respond = async (u, opts) => { net = slowResponse(opts.signal, 4000); return net.res; };
  const res = await WX.trackedFetch(url, { idleTimeoutMs: 15000 });
  assert.strictEqual(WX.data.totalBytes, 4000, 'headers were not charged once');
  const textP = res.text();
  for (let i = 0; i < 6; i++) { tick(10000); net.push('abcd'); await flush(); }
  net.end();
  const text = await textP;
  assert.strictEqual(text, 'abcd'.repeat(6), 'body was cut short or aborted while bytes arrived');
  entries([{ name: url, initiatorType: 'fetch', transferSize: 4000, encodedBodySize: 4000 }]);
  assert.strictEqual(WX.data.totalBytes, 4000, 'a body finishing >10 s after headers was charged twice');

  // 2. No progress for the idle window aborts.
  const res2 = await WX.trackedFetch(url + '?b', { idleTimeoutMs: 15000 });
  const p2 = res2.text().then(() => null, e => e);
  tick(14000); await flush();
  net.push('x'); await flush();
  tick(14000); await flush();
  tick(1500); await flush();
  const err = await p2;
  assert.ok(err && err.name === 'AbortError', 'a stalled body was not aborted by the idle timeout');

  // 3. Without idleTimeoutMs the fixed 12 s wall clock still applies.
  const res3 = await WX.trackedFetch(url + '?c');
  const p3 = res3.text().then(() => null, e => e);
  tick(12001); await flush();
  const err3 = await p3;
  assert.ok(err3 && err3.name === 'AbortError', 'default deadline changed');
  console.log('slow-download-timeout: ok');
})().catch(e => { console.error(e); process.exit(1); });
