'use strict';

// D07: persisted usage and cap controls are shared facts. Two independent VM
// contexts model browser tabs with one LocalStorage area and one Web Locks
// origin. Writes are delivered as queued storage events, as browsers do.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8');
const storage = new Map();
const tabs = [];
const storageEvents = [];
let nowMs = new Date(2026, 7, 15, 12, 0, 0).getTime();
let lockTail = Promise.resolve();
let nextLockGate = null;
let getItemHook = null;
let storageKeyHook = null;
let failedSetKey = null;

function dateKey(value) {
  return value.getFullYear() + '-' + String(value.getMonth() + 1).padStart(2, '0') + '-' +
    String(value.getDate()).padStart(2, '0');
}

const initial = new Date(nowMs);
storage.set('wxscope.usage', JSON.stringify({
  day: dateKey(initial), month: dateKey(initial).slice(0, 7),
  dayBytes: 0, monthBytes: 0, dayEstimated: false, monthEstimated: false
}));

function element(id) {
  return { id, className: '', textContent: '', hidden: false, checked: false,
    value: '', disabled: false, style: {}, classList: { add() {}, remove() {}, toggle() {} } };
}

function createTab(name) {
  const listeners = Object.create(null);
  const elements = new Map();
  const windowObject = {
    addEventListener(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); }
  };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }
  const localStorage = {
    get length() { return storage.size; },
    key(i) {
      if (storageKeyHook) storageKeyHook();
      return Array.from(storage.keys())[i] || null;
    },
    getItem(key) {
      if (getItemHook) getItemHook(key);
      return storage.has(key) ? storage.get(key) : null;
    },
    setItem(key, value) {
      if (key === failedSetKey) throw new Error('injected storage failure');
      const oldValue = storage.has(key) ? storage.get(key) : null;
      const newValue = String(value);
      storage.set(key, newValue);
      for (const tab of tabs) if (tab.name !== name) {
        storageEvents.push(() => (tab.listeners.storage || []).forEach(fn =>
          fn({ key, oldValue, newValue })));
      }
    },
    removeItem(key) {
      const oldValue = storage.has(key) ? storage.get(key) : null;
      storage.delete(key);
      for (const tab of tabs) if (tab.name !== name) {
        storageEvents.push(() => (tab.listeners.storage || []).forEach(fn =>
          fn({ key, oldValue, newValue: null })));
      }
    }
  };
  const context = {
    window: windowObject,
    document: {
      hidden: false,
      getElementById(id) { if (!elements.has(id)) elements.set(id, element(id)); return elements.get(id); },
      addEventListener() {}
    },
    navigator: {
      locks: {
        request(_key, _options, callback) {
          const gate = nextLockGate;
          nextLockGate = null;
          const run = lockTail.then(() => gate ? gate.then(() => callback()) : callback());
          lockTail = run.catch(() => {});
          return run;
        }
      }
    },
    location: { href: 'http://localhost/index.html', origin: 'http://localhost' },
    localStorage, Date: FakeDate, Intl, Math, Number, Object, Array, Set, Map,
    String, JSON, RegExp, URL, Promise, AbortController, DOMException, console,
    setTimeout() { return 1; }, clearTimeout() {}, PerformanceObserver: undefined,
    performance: { now() { return 0; } }
  };
  windowObject.window = windowObject;
  const tab = { name, listeners, context, elements };
  tabs.push(tab);
  vm.runInNewContext(source, context, { filename: 'core.js' });
  tab.WX = windowObject.WX;
  tab.WX.initCore();
  return tab;
}

async function settle() {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
    while (storageEvents.length) storageEvents.shift()();
  }
}

(async () => {
  const a = createTab('a');
  const b = createTab('b');
  await settle();

  // Both tabs increment before either sees a peer write. Distinct additive
  // ledger records plus serialized compaction must persist all 300 bytes.
  a.WX.addData(100, 'api', 'https://api.weather.gov/a', false);
  b.WX.addData(200, 'api', 'https://api.weather.gov/b', false);
  a.WX.data.flush();
  b.WX.data.flush();
  await settle();
  if (a.WX.data.todayBytes !== 300 || b.WX.data.todayBytes !== 300) {
    throw new Error('concurrent tab increments lost bytes: ' +
      a.WX.data.todayBytes + '/' + b.WX.data.todayBytes);
  }
  if (Array.from(storage.keys()).filter(key => key.startsWith('wxscope.usageLedger.')).length !== 0) {
    throw new Error('usage ledger was not compacted under the shared lock');
  }

  // Cap state is committed as one record, so amount/scope arrive together.
  a.WX.data.setCap(0.0002, 'today');
  await settle();
  if (!a.WX.data.capHit || !b.WX.data.capHit || b.WX.data.capScope !== 'today') {
    throw new Error('peer tab did not apply a tightened shared cap');
  }
  a.WX.data.setCap(1, 'today');
  await settle();
  if (a.WX.data.capHit || b.WX.data.capHit) throw new Error('peer tab did not clear a raised cap');

  // The combined state is the commit point. If it cannot be written, the live
  // tab must retain and visibly report the last durable cap; peers and a reload
  // must observe that same state rather than a split-brain requested value.
  let capSaveReport = null;
  a.WX.on('data:cap-save', result => { capSaveReport = result; });
  failedSetKey = 'wxscope.dataCapState';
  const failedCap = a.WX.data.setCap(2, 'session');
  failedSetKey = null;
  await settle();
  if (failedCap.ok || failedCap.durable || !capSaveReport || capSaveReport.ok ||
      !a.WX.data.capPersistenceFailed || a.WX.data.cap !== 1 || a.WX.data.capScope !== 'today' ||
      b.WX.data.cap !== 1 || b.WX.data.capScope !== 'today') {
    throw new Error('failed cap commit changed or failed to report the live/peer durable state');
  }
  if (a.elements.get('dataCap').value !== '1' || a.elements.get('dataCapScope').value !== 'today' ||
      !/data cap setting could not be saved/.test(a.elements.get('dataBySource').textContent)) {
    throw new Error('failed cap commit did not reconcile controls and persistent warning');
  }
  a.WX.data.rolloverAt(new Date(nowMs));
  if (!a.WX.data.capPersistenceFailed ||
      !/data cap setting could not be saved/.test(a.elements.get('dataBySource').textContent)) {
    throw new Error('cap persistence failure disappeared on an unrelated render');
  }

  const reloaded = createTab('cap-reload');
  await settle();
  if (reloaded.WX.data.cap !== 1 || reloaded.WX.data.capScope !== 'today') {
    throw new Error('reload adopted a cap whose authoritative write failed');
  }

  const recoveredCap = a.WX.data.setCap(2, 'session');
  await settle();
  if (!recoveredCap.ok || !recoveredCap.durable || a.WX.data.capPersistenceFailed ||
      a.WX.data.cap !== 2 || a.WX.data.capScope !== 'session' ||
      b.WX.data.cap !== 2 || b.WX.data.capScope !== 'session' ||
      reloaded.WX.data.cap !== 2 || reloaded.WX.data.capScope !== 'session') {
    throw new Error('successful retry did not durably reconcile live, peer, and reloaded cap state');
  }

  // Both open contexts roll independently at local midnight, then their first
  // new-day writes still merge instead of restoring yesterday's counter.
  nowMs = new Date(2026, 7, 16, 0, 0, 1).getTime();
  const next = new Date(nowMs);
  a.WX.data.rolloverAt(next);
  b.WX.data.rolloverAt(next);
  await settle();
  if (a.WX.data.todayBytes !== 0 || b.WX.data.todayBytes !== 0) {
    throw new Error('cross-tab midnight rollover retained yesterday usage');
  }
  a.WX.addData(50, 'api', 'https://api.weather.gov/a2', false);
  b.WX.addData(70, 'api', 'https://api.weather.gov/b2', false);
  a.WX.data.flush();
  b.WX.data.flush();
  await settle();
  if (a.WX.data.todayBytes !== 120 || b.WX.data.todayBytes !== 120) {
    throw new Error('new-day concurrent totals did not merge after rollover');
  }

  // Delay delivery of the reset storage event. bumpUsage must consult the
  // persisted epoch before adding post-clear traffic and discard only the old
  // pending burst.
  b.WX.addData(9, 'api', 'https://api.weather.gov/pre-clear', false);
  a.WX.data.clearHistory();
  b.WX.addData(40, 'api', 'https://api.weather.gov/post-clear', false);
  b.WX.data.flush();
  await settle();
  if (a.WX.data.todayBytes !== 40 || b.WX.data.todayBytes !== 40) {
    throw new Error('delayed reset event lost post-clear traffic or restored pre-clear traffic');
  }

  // Interleave a peer write while clearHistory enumerates old ledger keys.
  // The new-epoch record may appear in that enumeration but must be retained.
  let wroteDuringClear = false;
  const beforeInterleavedClear = storage.get('wxscope.usageEpochV2');
  storageKeyHook = () => {
    if (wroteDuringClear) return;
    if (storage.get('wxscope.usageEpochV2') === beforeInterleavedClear) return;
    wroteDuringClear = true;
    storageKeyHook = null;
    b.WX.addData(41, 'api', 'https://api.weather.gov/during-clear', false);
    b.WX.data.flush();
  };
  a.WX.data.clearHistory();
  await settle();
  if (!wroteDuringClear || a.WX.data.todayBytes !== 41 || b.WX.data.todayBytes !== 41) {
    throw new Error('clearHistory deleted a peer record written in the new epoch');
  }

  // Two clears can overlap. While A is still pruning, B publishes its own
  // newer reset epoch and records traffic under it. A's pruning authority
  // ended the moment its epoch stopped being the persisted one: it must not
  // delete B's base or B's post-reset ledger.
  let overlappedClear = false;
  const beforeOverlappedClear = storage.get('wxscope.usageEpochV2');
  storageKeyHook = () => {
    if (overlappedClear) return;
    if (storage.get('wxscope.usageEpochV2') === beforeOverlappedClear) return;
    overlappedClear = true;
    storageKeyHook = null;
    b.WX.data.clearHistory();
    b.WX.addData(41, 'api', 'https://api.weather.gov/after-newer-clear', false);
    b.WX.data.flush();
  };
  a.WX.data.clearHistory();
  const survivingEpoch = JSON.parse(storage.get('wxscope.usageEpochV2'));
  if (!storage.has('wxscope.usageBase.' + survivingEpoch)) {
    throw new Error('an older overlapping clear deleted the newer epoch base');
  }
  await settle();
  if (!overlappedClear || a.WX.data.todayBytes !== 41 || b.WX.data.todayBytes !== 41) {
    throw new Error('overlapping clears erased usage recorded after the newer clear: a=' +
      a.WX.data.todayBytes + ' b=' + b.WX.data.todayBytes);
  }
  if (Array.from(storage.keys()).filter(key => key.startsWith('wxscope.usageBase.')).length !== 1) {
    throw new Error('overlapping clears left more than one usage base');
  }

  // Gate a compactor, then clear and write a new-epoch record while it holds an
  // old snapshot. The old compactor must neither publish nor consume E2 data.
  let releaseCompactor;
  nextLockGate = new Promise(resolve => { releaseCompactor = resolve; });
  a.WX.addData(5, 'api', 'https://api.weather.gov/gated-old', false);
  a.WX.data.flush();
  let interleaved = false;
  getItemHook = key => {
    if (interleaved || !key.startsWith('wxscope.usageLedger.')) return;
    interleaved = true;
    getItemHook = null;
    b.WX.data.clearHistory();
    a.WX.addData(77, 'api', 'https://api.weather.gov/gated-new', false);
    a.WX.data.flush();
  };
  releaseCompactor();
  await settle();
  a.WX.data.flush(); // schedule compaction for the surviving new-epoch log
  await settle();
  if (!interleaved || a.WX.data.todayBytes !== 77 || b.WX.data.todayBytes !== 77) {
    throw new Error('old compactor consumed or obscured a new-epoch write');
  }

  a.WX.data.clearHistory();
  a.WX.data.clearHistory();
  await settle();
  const bases = Array.from(storage.keys()).filter(key => key.startsWith('wxscope.usageBase.'));
  if (bases.length !== 1) {
    throw new Error('repeated history clears leaked ' + bases.length + ' permanent usage bases');
  }

  storage.set('wxscope.usageEpochV2', JSON.stringify({ corrupt: true }));
  for (let i = 0; i < 5; i++) {
    a.WX.addData(1, 'api', 'https://api.weather.gov/corrupt-' + i, false);
    a.WX.data.flush();
    await settle();
  }
  const repairedEpoch = JSON.parse(storage.get('wxscope.usageEpochV2'));
  const leakedLogs = Array.from(storage.keys()).filter(key => key.startsWith('wxscope.usageLedger.'));
  if (typeof repairedEpoch !== 'string' || !repairedEpoch || leakedLogs.length) {
    throw new Error('malformed usage epoch was not repaired and bounded by compaction');
  }

  a.WX.data.setCap(0.000001, 'today');
  await settle();
  if (!a.WX.data.capHit || !b.WX.data.capHit) {
    throw new Error('failed-clear fixture did not begin over the shared cap');
  }

  let releaseFailedClearCompactor;
  nextLockGate = new Promise(resolve => { releaseFailedClearCompactor = resolve; });
  a.WX.addData(13, 'api', 'https://api.weather.gov/failed-clear', false);
  a.WX.data.flush();
  b.WX.addData(7, 'api', 'https://api.weather.gov/failed-clear-pending', false);
  const beforeFailedClear = b.WX.data.todayBytes;
  let historyReport = null;
  b.WX.on('data:history-clear', result => { historyReport = result; });
  failedSetKey = 'wxscope.usageEpochV2';
  const failedClear = b.elements.get('dataClearBtn').onclick();
  failedSetKey = null;
  const retained = Array.from(storage.keys()).filter(key => key.startsWith('wxscope.usageLedger.'));
  if (!retained.length) throw new Error('failed epoch switch deleted active usage ledgers');
  if (failedClear.ok || failedClear.durable || failedClear.cleared ||
      !historyReport || historyReport.ok || b.WX.data.todayBytes !== beforeFailedClear ||
      !b.WX.data.capHit) {
    throw new Error('failed epoch switch did not report failure or preserve usage/cap state');
  }
  if (!/Could not clear stored totals/.test(b.elements.get('capNote').textContent) ||
      /totals cleared\.?$/i.test(b.elements.get('capNote').textContent)) {
    throw new Error('clear button claimed success after durable storage failed');
  }
  releaseFailedClearCompactor();
  await settle();
  if (Array.from(storage.keys()).filter(key => key.startsWith('wxscope.usageBase.')).length !== 1) {
    throw new Error('failed epoch switch leaked an unreachable usage base');
  }

  console.log('PASS cross-tab usage merge/compaction, cap synchronization, and midnight rollover');
})().catch(error => {
  console.error('FAIL ' + error.message);
  process.exitCode = 1;
});
