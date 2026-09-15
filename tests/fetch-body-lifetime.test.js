'use strict';

// Additional confirmed core defect: fetch resolves at headers. Request timeout
// and quietFetch's caller-abort relay must remain active until body consumption
// settles, including the Content-Length fast accounting path.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

class Clock {
  constructor() { this.now = 0; this.id = 0; this.timers = new Map(); }
  setTimeout(fn, ms) {
    const id = ++this.id;
    this.timers.set(id, { fn, due: this.now + Number(ms) });
    return id;
  }
  clearTimeout(id) { this.timers.delete(id); }
  tick(ms) {
    const target = this.now + ms;
    for (;;) {
      let winner = null;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && (!winner || timer.due < winner.timer.due)) winner = { id, timer };
      }
      if (!winner) break;
      this.now = winner.timer.due;
      this.timers.delete(winner.id);
      winner.timer.fn();
    }
    this.now = target;
  }
}

const clock = new Clock();
const storage = new Map();
const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, { id, className: '', textContent: '', hidden: false,
    value: '', checked: false, style: {}, classList: { add() {}, remove() {}, toggle() {} } });
  return elements.get(id);
}

let lastSignal = null;
let lastBodyCancelled = false;
let responseMode = 'stalled';
function stalledResponse(signal) {
  lastSignal = signal;
  lastBodyCancelled = false;
  return {
    ok: true, status: 200,
    headers: { get(name) { return name.toLowerCase() === 'content-length' ? '123' : null; } },
    body: { cancel() { lastBodyCancelled = true; return Promise.resolve(); } },
    json() {
      return new Promise((resolve, reject) => {
        if (signal.aborted) { reject(new DOMException('aborted', 'AbortError')); return; }
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    }
  };
}

function immediateResponse(signal, options) {
  lastSignal = signal;
  return {
    ok: options.ok, status: options.status,
    headers: { get(name) { return name.toLowerCase() === 'content-length' ? '12' : null; } },
    json() { return options.json(); }
  };
}

const windowObject = { addEventListener() {} };
const context = {
  window: windowObject,
  document: { hidden: false, getElementById: element, addEventListener() {} },
  localStorage: {
    get length() { return storage.size; }, key(i) { return Array.from(storage.keys())[i] || null; },
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); }, removeItem(key) { storage.delete(key); }
  },
  location: { href: 'http://localhost/index.html', origin: 'http://localhost' },
  navigator: {},
  fetch(_url, options) {
    if (responseMode === 'http-error') return Promise.resolve(immediateResponse(options.signal, {
      ok: false, status: 404, json: () => Promise.resolve({ error: 'not found' })
    }));
    if (responseMode === 'syntax') return Promise.resolve(immediateResponse(options.signal, {
      ok: true, status: 200, json: () => Promise.reject(new SyntaxError('bad json'))
    }));
    return Promise.resolve(stalledResponse(options.signal));
  },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, AbortController, DOMException, console,
  setTimeout: clock.setTimeout.bind(clock), clearTimeout: clock.clearTimeout.bind(clock),
  PerformanceObserver: undefined, performance: { now() { return clock.now; } }
};
windowObject.window = windowObject;
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8'), context,
  { filename: 'core.js' });

const WX = windowObject.WX;

(async () => {
  const timed = await WX.trackedFetch('https://api.weather.gov/stalled', { timeoutMs: 100 });
  if (element('connText').textContent !== 'fetching…') {
    throw new Error('trackedFetch reported online before the guarded body settled');
  }
  let timedError = null;
  const timedBody = timed.json().catch(error => { timedError = error; });
  clock.tick(99);
  await Promise.resolve();
  if (timedError || lastSignal.aborted) throw new Error('response body timed out before the request deadline');
  clock.tick(1);
  await timedBody;
  if (!timedError || timedError.name !== 'AbortError' || !lastSignal.aborted) {
    throw new Error('trackedFetch timeout ended at headers instead of aborting the stalled body');
  }
  if (element('connText').textContent !== 'timed out' ||
      !element('connDot').className.includes('bad')) {
    throw new Error('guarded body timeout left the shared connection indicator online');
  }

  const caller = new AbortController();
  const quiet = await WX.quietFetch('https://api.weather.gov/caller-abort', {
    timeoutMs: 1000, signal: caller.signal
  });
  let quietError = null;
  const quietBody = quiet.json().catch(error => { quietError = error; });
  caller.abort();
  await quietBody;
  if (!quietError || quietError.name !== 'AbortError' || !lastSignal.aborted) {
    throw new Error('quietFetch detached caller abort after headers but before body completion');
  }

  // An HTTP error is a completed connection and callers often never consume
  // its body. It must settle at headers instead of becoming a false timeout.
  responseMode = 'http-error';
  const notFound = await WX.trackedFetch('https://api.weather.gov/missing', { timeoutMs: 50 });
  const errorSignal = lastSignal;
  if (notFound.status !== 404 || element('connText').textContent !== 'online') {
    throw new Error('non-OK response did not settle connectivity at headers');
  }
  clock.tick(100);
  if (errorSignal.aborted || element('connText').textContent !== 'online') {
    throw new Error('unread HTTP error body later became a false timeout');
  }

  // A successful response can also become irrelevant before its body helper is
  // called (for example, when a newer location generation owns the panel).
  // Explicit discard must settle the live guard as a successful connection,
  // clear its deadline, and be idempotent instead of fabricating a timeout.
  responseMode = 'stalled';
  const discarded = await WX.trackedFetch('https://api.weather.gov/stale-success', { timeoutMs: 50 });
  const discardedSignal = lastSignal;
  if (!WX.discardResponse(discarded) || WX.discardResponse(discarded)) {
    throw new Error('successful response discard was unavailable or not idempotent');
  }
  await Promise.resolve();
  if (!lastBodyCancelled || element('connText').textContent !== 'online') {
    throw new Error('discard did not cancel the unread body and settle connectivity');
  }
  clock.tick(100);
  if (discardedSignal.aborted || element('connText').textContent !== 'online') {
    throw new Error('discarded successful response retained an orphan timeout');
  }

  const quietDiscarded = await WX.quietFetch('https://api.weather.gov/stale-quiet', { timeoutMs: 50 });
  const quietDiscardedSignal = lastSignal;
  if (!WX.discardResponse(quietDiscarded)) {
    throw new Error('quiet response did not expose the shared discard operation');
  }
  clock.tick(100);
  if (quietDiscardedSignal.aborted) {
    throw new Error('discarded quiet response retained an orphan timeout');
  }

  // Malformed JSON is an upstream payload failure after bytes arrived, not a
  // transport outage. Preserve the parse error while keeping connectivity up.
  responseMode = 'syntax';
  const malformed = await WX.trackedFetch('https://api.weather.gov/malformed', { timeoutMs: 50 });
  let syntaxError = null;
  await malformed.json().catch(error => { syntaxError = error; });
  if (!syntaxError || syntaxError.name !== 'SyntaxError' ||
      element('connText').textContent !== 'online' ||
      element('connDot').className.includes('bad')) {
    throw new Error('malformed JSON was misreported as a network outage');
  }
  clock.tick(100);
  if (element('connText').textContent !== 'online') {
    throw new Error('settled malformed response retained an orphan timeout');
  }

  console.log('PASS body-lifetime timeout/abort and response-aware connection state');
})().catch(error => {
  console.error('FAIL ' + error.message);
  process.exitCode = 1;
});
