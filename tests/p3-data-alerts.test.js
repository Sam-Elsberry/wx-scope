'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const storage = new Map();
const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, className: '', textContent: '', hidden: false, checked: false, value: '', disabled: false,
    style: {}, classList: { add() {}, remove() {}, toggle() {} }
  });
  return elements.get(id);
}

let fetched = null;
const windowObject = { addEventListener() {} };
const localStorage = {
  get length() { return storage.size; },
  key(index) { return Array.from(storage.keys())[index] || null; },
  getItem(key) { return storage.has(key) ? storage.get(key) : null; },
  setItem(key, value) { storage.set(key, String(value)); },
  removeItem(key) { storage.delete(key); }
};
const context = {
  window: windowObject,
  location: { href: 'http://127.0.0.1:8777/index.html', origin: 'http://127.0.0.1:8777' },
  document: { hidden: false, getElementById: element, addEventListener() {} },
  localStorage,
  fetch: async (url, opts) => {
    fetched = { url, opts };
    return {
      status: 200,
      headers: { get() { return '1'; } },
      clone() { return this; },
      async arrayBuffer() { return new ArrayBuffer(1); }
    };
  },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, AbortController, DOMException, console,
  setTimeout() { return 1; }, clearTimeout() {},
  setInterval() { return 1; }, clearInterval() {},
  PerformanceObserver: undefined
};
windowObject.window = windowObject;

vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8'), context,
  { filename: 'core.js' });

const WX = windowObject.WX;

(async () => {
  let place = 'A';
  const calls = [];
  const paid = WX.singleFlight(async () => {
    calls.push(place);
    await Promise.resolve();
    return place;
  }, () => place);

  const a1 = paid(), a2 = paid();
  if (a1 !== a2) throw new Error('same-location calls did not coalesce');
  await Promise.resolve();
  place = 'B';
  const b = paid();
  if (b === a1) throw new Error('new-location call was suppressed by the old flight');
  await Promise.all([a1, b]);
  if (calls.join(',') !== 'A,B') {
    throw new Error('both keyed flights did not execute: ' + calls.join(','));
  }

  const caller = new AbortController();
  await WX.quietFetch('https://example.test/data', {
    method: 'POST', headers: { Accept: 'application/json' }, cache: 'no-store',
    signal: caller.signal, timeoutMs: 50
  });
  if (!fetched || fetched.opts.method !== 'POST' || fetched.opts.cache !== 'no-store' ||
      fetched.opts.headers.Accept !== 'application/json' || fetched.opts.timeoutMs !== undefined ||
      fetched.opts.signal === caller.signal) {
    throw new Error('quietFetch did not preserve caller options while owning its timeout signal');
  }

  // trackedFetch owns its own timeout controller, but it used to assign that
  // controller's signal straight over opts.signal. A caller that passed one got
  // an uncancellable request and no sign that its signal had been dropped —
  // the opposite of quietFetch, three lines away.
  const preAborted = new AbortController();
  preAborted.abort();
  let refused = null;
  try {
    await WX.trackedFetch('https://example.test/pre-aborted', {
      signal: preAborted.signal, timeoutMs: 50
    });
  } catch (e) { refused = e.name; }
  if (refused !== 'AbortError' || fetched.opts.signal === preAborted.signal ||
      !fetched.opts.signal.aborted) {
    throw new Error('trackedFetch discarded an already-aborted caller signal');
  }

  const originalFetch = context.fetch;
  let releaseHanging = null;
  context.fetch = (url, opts) => {
    fetched = { url, opts };
    return new Promise((_, reject) => {
      releaseHanging = () => reject(new DOMException('aborted', 'AbortError'));
    });
  };
  const liveCaller = new AbortController();
  const liveFlight = WX.trackedFetch('https://example.test/in-flight', {
    signal: liveCaller.signal, timeoutMs: 50
  });
  await Promise.resolve();
  const liveSignal = fetched.opts.signal;
  if (liveSignal.aborted) throw new Error('a tracked request aborted before its caller asked');
  liveCaller.abort();
  if (!liveSignal.aborted) {
    throw new Error('an in-flight tracked request could not be cancelled by its caller');
  }
  releaseHanging();
  await liveFlight.catch(() => {});
  context.fetch = originalFetch;

  storage.set('wxscope.wx.one', '{}');
  storage.set('another-app', '{}');
  if (WX.store.keys('wx.').join(',') !== 'wx.one') {
    throw new Error('prefixed storage enumeration escaped its namespace');
  }

  console.log('PASS location-keyed flights, fetch wrapper signal ownership, and scoped storage keys');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
