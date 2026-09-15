'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

class FakeClock {
  constructor() { this.now = 0; this.next = 0; this.timers = new Map(); }
  setTimeout(fn, ms) {
    const id = ++this.next;
    this.timers.set(id, { fn, due: this.now + Math.max(0, Number(ms) || 0) });
    return id;
  }
  clearTimeout(id) { this.timers.delete(id); }
  tick(ms) {
    const target = this.now + ms;
    for (;;) {
      let picked = null;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && (!picked || timer.due < picked.timer.due)) picked = { id, timer };
      }
      if (!picked) break;
      this.now = picked.timer.due;
      this.timers.delete(picked.id);
      picked.timer.fn();
    }
    this.now = target;
  }
  delays() { return Array.from(this.timers.values()).map(t => t.due - this.now); }
}

const clock = new FakeClock();
class FakeDate extends Date { static now() { return clock.now; } }
const storage = new Map([
  ['wxscope.tileBytesV2', JSON.stringify({ rainviewer: { n: 1, sum: 0, avg: 0 } })],
  ['wxscope.measureTiles', JSON.stringify('false')]
]);
const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, textContent: '', className: '', hidden: false, checked: false, value: '', disabled: false,
    style: {}, classList: { add() {}, remove() {}, toggle() {} }
  });
  return elements.get(id);
}

let probeCount = 0;
const windowObject = { addEventListener() {} };
const context = {
  window: windowObject, location: { href: 'https://example.test/', origin: 'https://example.test' },
  document: { hidden: false, getElementById: element, addEventListener() {} },
  localStorage: {
    get length() { return storage.size; }, key(i) { return Array.from(storage.keys())[i] || null; },
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); }, removeItem(key) { storage.delete(key); }
  },
  fetch() { probeCount++; return Promise.resolve({ ok: true, headers: { get() { return '100'; } } }); },
  Date: FakeDate, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, AbortController, DOMException, console,
  setTimeout: clock.setTimeout.bind(clock), clearTimeout: clock.clearTimeout.bind(clock),
  setInterval() { return 1; }, clearInterval() {}, PerformanceObserver: undefined
};
windowObject.window = windowObject;

const root = path.join(__dirname, '..');
vm.runInNewContext(fs.readFileSync(path.join(root, 'js', 'core.js'), 'utf8'), context,
  { filename: 'core.js' });
const WX = windowObject.WX;

(async () => {
  if (WX.data.measuring || storage.has('wxscope.measureTiles') ||
      WX.test.tileBytesFor('https://tile.rainviewer.com/example.png') !== 45 * 1024) {
    throw new Error('corrupt tile measurement state was trusted');
  }
  await WX.recordTileTraffic('https://tile.rainviewer.com/example.png', 0, 0);
  if (probeCount !== 0 || WX.data.totalBytes !== 45 * 1024) {
    throw new Error('corrupt opt-in launched a probe or bypassed cautious tile accounting');
  }

  let calls = 0, release;
  const poller = new WX.Poller(() => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  }, { isHidden: () => false });
  poller.start(NaN);
  if (!clock.delays().includes(1000)) throw new Error('invalid interval was not clamped away from zero');
  poller.runNow();
  if (calls !== 1) throw new Error('explicit immediate run did not start exactly once');
  poller.stop();
  poller.start(60000);
  poller.runNow();
  if (calls !== 1) throw new Error('stop/start lost ownership of the pending callback');
  release(true);
  await new Promise(resolve => setImmediate(resolve));
  clock.tick(59999);
  if (calls !== 1) throw new Error('restarted poller fired before its advertised interval');
  clock.tick(1);
  if (calls !== 2) throw new Error('restarted poller did not fire at its advertised interval');

  const radarWX = {
    $: element,
    store: {
      get(key, fallback) { return fallback; }, set() {}, del() {},
      typed(key, accept, fallback) { return fallback; },
      bool(key, fallback) { return fallback === true; },
      pick(key, allowed, fallback) { return fallback; },
      int(key, min, max, fallback) { return fallback; }
    },
    Poller() { return { running: false, fails: 0, intervalMs: 0, stop() {}, start() {}, runNow() {}, retune() {} }; },
    on() {}, emit() {}, test: {}
  };
  const radarWindow = { WX: radarWX, addEventListener() {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'js', 'radar.js'), 'utf8'), {
    window: radarWindow, document: { body: { classList: { toggle() {} } } },
    URL, Date, Math, Number, Object, Array, Set, Map, String, Promise, console,
    setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {}
  }, { filename: 'radar.js' });

  if (radarWX.test.radarPollSeconds('bogus') !== 120 || radarWX.test.radarPollSeconds(60) !== 60) {
    throw new Error('radar poll preference was not allowlisted');
  }
  let loads = 0, firstResolve, secondResolve;
  const first = radarWX.test.radarMetadata('same', () => {
    loads++; return new Promise(resolve => { firstResolve = resolve; });
  });
  const duplicate = radarWX.test.radarMetadata('same', () => { loads++; return Promise.resolve('bad'); });
  const second = radarWX.test.radarMetadata('different', () => {
    loads++; return new Promise(resolve => { secondResolve = resolve; });
  });
  if (first !== duplicate) throw new Error('identical radar metadata requests were not coalesced');
  await new Promise(resolve => setImmediate(resolve));
  if (loads !== 1) throw new Error('different radar metadata requests overlapped: ' + loads);
  firstResolve('first');
  await first; await new Promise(resolve => setImmediate(resolve));
  if (loads !== 2) throw new Error('serialized radar metadata request did not start after settlement');
  secondResolve('second');
  await second;

  console.log('PASS poller ownership, radar metadata serialization, interval validation, and tile-state sanitation');
})().catch(err => { console.error(err); process.exitCode = 1; });
