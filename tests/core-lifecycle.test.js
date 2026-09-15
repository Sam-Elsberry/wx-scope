'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

class FakeClock {
  constructor(now) {
    this.now = now;
    this.nextId = 0;
    this.timers = new Map();
  }
  setTimeout(fn, ms, ...args) {
    const id = ++this.nextId;
    this.timers.set(id, { fn, args, due: this.now + Math.max(0, Number(ms) || 0) });
    return id;
  }
  clearTimeout(id) { this.timers.delete(id); }
  tick(ms) {
    const target = this.now + ms;
    for (;;) {
      let nextId = null, next = null;
      for (const [id, timer] of this.timers) {
        if (timer.due <= target && (!next || timer.due < next.due ||
            (timer.due === next.due && id < nextId))) {
          nextId = id;
          next = timer;
        }
      }
      if (!next) break;
      this.now = next.due;
      this.timers.delete(nextId);
      next.fn(...next.args);
    }
    this.now = target;
  }
  delays() { return Array.from(this.timers.values()).map(timer => timer.due - this.now); }
}

const clock = new FakeClock(new Date(2026, 7, 12, 12, 0, 0).getTime());
class FakeDate extends Date {
  constructor(...args) { super(...(args.length ? args : [clock.now])); }
  static now() { return clock.now; }
}

const storage = new Map();
const now = new FakeDate();
const day = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' +
  String(now.getDate()).padStart(2, '0');
const month = day.slice(0, 7);
storage.set('wxscope.usage', JSON.stringify({ day, month, dayBytes: 3 * 1048576,
  monthBytes: 3 * 1048576, dayEstimated: true, monthEstimated: true }));
storage.set('wxscope.dataCap', '2');
storage.set('wxscope.dataCapScope', '"today"');

const documentListeners = {};
const windowListeners = {};
const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, className: '', textContent: '', hidden: false, checked: false, value: '', disabled: false,
    style: {}, classList: { add() {}, remove() {}, toggle() {} }
  });
  return elements.get(id);
}

const windowObject = {
  addEventListener(name, fn) { windowListeners[name] = fn; }
};
const context = {
  window: windowObject,
  document: {
    hidden: false,
    getElementById: element,
    addEventListener(name, fn) { documentListeners[name] = fn; }
  },
  localStorage: {
    get length() { return storage.size; },
    key(i) { return Array.from(storage.keys())[i] || null; },
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); }
  },
  navigator: {},
  Date: FakeDate, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, AbortController, DOMException, console,
  setTimeout: clock.setTimeout.bind(clock),
  clearTimeout: clock.clearTimeout.bind(clock),
  PerformanceObserver: undefined
};
windowObject.window = windowObject;

vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8'), context,
  { filename: 'core.js' });

const WX = windowObject.WX;
let capped = 0, uncapped = 0;
WX.on('data:cap', () => capped++);
WX.on('data:uncap', () => uncapped++);
WX.initCore();

function persistedDayBytes() {
  const epoch = JSON.parse(storage.get('wxscope.usageEpochV2') || '"base"');
  const baseKey = 'wxscope.usageBase.' + epoch;
  const base = JSON.parse(storage.get(baseKey) || storage.get('wxscope.usage'));
  let total = base.day === day ? base.dayBytes : 0;
  for (const [key, raw] of storage) {
    if (!key.startsWith('wxscope.usageLedger.')) continue;
    const rec = JSON.parse(raw);
    if (rec.epoch === epoch && rec.day === day) total += rec.dayBytes;
  }
  return total;
}

if (capped !== 1 || !WX.data.capHit) throw new Error('reload-over-cap was not observed after listeners attached');

// Tightening an already-hit cap must not emit a false uncap. That edge used to
// resume radar immediately, spend data, and only then trip the lower cap again.
WX.data.setCap(1, 'today');
if (!WX.data.capHit || uncapped !== 0 || capped !== 1) {
  throw new Error('tightening an active cap emitted a false state transition');
}
WX.data.setCap(4, 'today');
if (WX.data.capHit || uncapped !== 1) throw new Error('raising the cap did not uncap exactly once');
WX.data.setCap(2, 'today');
if (!WX.data.capHit || capped !== 2) throw new Error('lowering below usage did not re-cap');

const before = persistedDayBytes();
WX.addData(1234, 'api', 'https://api.weather.gov/test', true);
clock.tick(1999);
if (persistedDayBytes() !== before) {
  throw new Error('usage batching flushed before its 2 second delay');
}
clock.tick(1);
const timedFlush = persistedDayBytes();
if (timedFlush !== WX.data.todayBytes || timedFlush <= before) {
  throw new Error('2 second usage flush did not run');
}

WX.addData(111, 'api', 'https://api.weather.gov/pagehide', true);
const batched = persistedDayBytes();
if (batched === WX.data.todayBytes) throw new Error('pagehide setup was not batched');
windowListeners.pagehide();
const flushed = persistedDayBytes();
if (flushed !== WX.data.todayBytes) throw new Error('pagehide did not flush usage');

WX.addData(4321, 'api', 'https://api.weather.gov/test2', true);
context.document.hidden = true;
documentListeners.visibilitychange();
const hiddenFlush = persistedDayBytes();
if (hiddenFlush !== WX.data.todayBytes) throw new Error('visibilitychange did not flush usage');

// Drive the actual scheduleMidnight timer rather than the rolloverAt test seam.
const at = new FakeDate();
const nextMidnight = new FakeDate(at.getFullYear(), at.getMonth(), at.getDate() + 1).getTime();
const untilMidnightTimer = nextMidnight - clock.now + 50;
clock.tick(untilMidnightTimer - 1);
if (WX.data.todayBytes === 0) throw new Error('midnight rollover fired early');
clock.tick(1);
if (uncapped !== 2 || WX.data.capHit || WX.data.todayBytes !== 0) {
  throw new Error('scheduled midnight rollover did not clear the daily cap');
}
const rearmed = clock.delays();
if (rearmed.length !== 1 || rearmed[0] !== 24 * 60 * 60 * 1000) {
  throw new Error('midnight timer did not re-arm for the next local midnight');
}

// Browsers without Web Locks cannot safely compact a shared read/modify/write
// snapshot. Repeated bursts must still overwrite one owner record rather than
// leaking one permanent localStorage key per flush.
for (let i = 0; i < 64; i++) {
  WX.addData(1, 'api', 'https://api.weather.gov/no-lock-' + i, false);
  WX.data.flush();
}
const noLockLedgers = Array.from(storage.keys())
  .filter(key => key.startsWith('wxscope.usageLedger.'));
if (noLockLedgers.length !== 1 || WX.data.todayBytes !== 64) {
  throw new Error('no-lock usage persistence was unbounded or lost additive bytes: ' +
    noLockLedgers.length + '/' + WX.data.todayBytes);
}

// A successful durable clear reports its result, then emits the authoritative
// uncap transition. The button's generic confirmation belongs in a toast, so it
// cannot overwrite the status that tells the user polling resumed.
const clearOrder = [];
let resumed = 0, toastText = '';
WX.on('data:history-clear', result => { clearOrder.push('history:' + result.ok); });
WX.on('data:uncap', () => {
  clearOrder.push('uncap');
  resumed++;
  element('capNote').textContent = 'Back under the cap — polling resumed.';
});
WX.toast = text => { toastText = text; };
WX.data.setCap(0.000001, 'today');
if (!WX.data.capHit) throw new Error('successful-clear fixture did not cross the cap');
const clearResult = element('dataClearBtn').onclick();
if (!clearResult.ok || !clearResult.durable || !clearResult.cleared ||
    clearResult.transition !== 'uncap' || WX.data.capHit || WX.data.todayBytes !== 0 || resumed !== 1) {
  throw new Error('successful history clear did not report durability and uncap once');
}
if (clearOrder.join(',') !== 'history:true,uncap' ||
    element('capNote').textContent !== 'Back under the cap — polling resumed.' ||
    !/totals cleared/.test(toastText)) {
  throw new Error('generic clear confirmation overwrote the authoritative cap-resumption status');
}

console.log('PASS cap reload, real timer flush, midnight re-arm, bounded no-lock usage, and durable clear transition');
