'use strict';

// Browsers without Web Locks can never compact the usage ledger, so whatever
// identity owns a fallback record owns it permanently. A per-document identity
// therefore strands one localStorage key on every reload until storage fills
// and cap state stops persisting. Each boot below is a fresh VM context over
// one shared localStorage, exactly as a reload is a fresh document over the
// same storage area.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8');
const storage = new Map();
let nowMs = new Date(2026, 7, 15, 12, 0, 0).getTime();
let beforeLedgerRemove = null;

function element(id) {
  return { id, className: '', textContent: '', hidden: false, checked: false,
    value: '', disabled: false, style: {}, classList: { add() {}, remove() {}, toggle() {} } };
}

// `session` is the tab's sessionStorage area: the same Map across reloads of one
// tab, a copy when a tab is duplicated, and null where sessionStorage is absent.
function boot(session) {
  const elements = new Map();
  const windowObject = { addEventListener() {} };
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }
  const context = {
    window: windowObject,
    document: {
      hidden: false,
      getElementById(id) { if (!elements.has(id)) elements.set(id, element(id)); return elements.get(id); },
      addEventListener() {}
    },
    navigator: {},   // no navigator.locks
    location: { href: 'http://localhost/index.html', origin: 'http://localhost' },
    localStorage: {
      get length() { return storage.size; },
      key(i) { return Array.from(storage.keys())[i] || null; },
      getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key, value) { storage.set(key, String(value)); },
      removeItem(key) {
        if (beforeLedgerRemove && key.startsWith('wxscope.usageLedger.')) {
          const hook = beforeLedgerRemove;
          beforeLedgerRemove = null;
          hook(key);
        }
        storage.delete(key);
      }
    },
    Date: FakeDate, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
    Promise, AbortController, DOMException, console,
    setTimeout() { return 1; }, clearTimeout() {}, PerformanceObserver: undefined,
    performance: { now() { return 0; } }
  };
  if (session) {
    context.sessionStorage = {
      getItem(key) { return session.has(key) ? session.get(key) : null; },
      setItem(key, value) { session.set(key, String(value)); }
    };
  }
  windowObject.window = windowObject;
  vm.runInNewContext(source, context, { filename: 'core.js' });
  windowObject.WX.initCore();
  return windowObject.WX;
}

function ledgerKeys() {
  return Array.from(storage.keys()).filter(key => key.startsWith('wxscope.usageLedger.'));
}

function spend(wx, bytes, label) {
  wx.addData(bytes, 'api', 'https://api.weather.gov/' + label, false);
  wx.data.flush();
}

// One tab, twelve reloads. sessionStorage survives them, so all twelve documents
// continue one record instead of leaving eleven behind.
const tabA = new Map();
let latest = null;
for (let i = 0; i < 12; i++) {
  latest = boot(tabA);
  spend(latest, 1, 'reload-' + i);
}
if (ledgerKeys().length !== 1 || latest.data.todayBytes !== 12) {
  throw new Error('reloads leaked ledger keys or lost bytes: ' +
    ledgerKeys().length + ' keys / ' + latest.data.todayBytes + ' bytes');
}

// A second tab is a genuinely concurrent writer and must keep its own key,
// because two documents cannot safely read/modify/write one record.
const tabB = new Map();
const second = boot(tabB);
spend(second, 5, 'second-tab');
if (ledgerKeys().length !== 2 || second.data.todayBytes !== 17) {
  throw new Error('a concurrent tab did not add its own additive record: ' +
    ledgerKeys().length + ' keys / ' + second.data.todayBytes + ' bytes');
}

// Duplicating a tab copies sessionStorage, so two live documents inherit one
// identity. The displaced document must move to a private key carrying only its
// unflushed delta: the shared history is neither lost nor counted twice.
const live = boot(tabA);
spend(live, 2, 'before-duplicate');
const duplicate = boot(new Map(tabA));
spend(duplicate, 3, 'duplicate-tab');
spend(live, 4, 'after-duplicate');
if (ledgerKeys().length !== 3) {
  throw new Error('duplicated tab did not settle on three writers: ' + ledgerKeys().length);
}
const auditor = boot(new Map());   // reads only, so it writes no record of its own
if (auditor.data.todayBytes !== 26) {
  throw new Error('duplicated tab lost or double-counted bytes: ' + auditor.data.todayBytes);
}
if (ledgerKeys().length !== 3) throw new Error('a read-only boot created a ledger record');

// A record from an earlier day still carries this month's bytes, so crossing
// midnight must not collect it.
nowMs = new Date(2026, 7, 16, 12, 0, 0).getTime();
const nextDay = boot(new Map());
if (ledgerKeys().length !== 3 || nextDay.data.todayBytes !== 0 || nextDay.data.monthBytes !== 26) {
  throw new Error('a same-month record was collected at the day boundary: ' +
    ledgerKeys().length + ' keys / ' + nextDay.data.monthBytes + ' month bytes');
}

// Once a record's day *and* month are both outside the current windows it can
// be collected. Interleave a still-live owner writing current-month bytes
// after cleanup inspected its old record but immediately before removeItem().
// The new write must use an immutable month-qualified key and survive.
nowMs = new Date(2026, 8, 16, 12, 0, 0).getTime();
let pruneRaceWrote = false;
beforeLedgerRemove = () => {
  pruneRaceWrote = true;
  spend(live, 5, 'during-month-prune');
};
const nextMonth = boot(new Map());
const afterPrune = boot(new Map());
if (!pruneRaceWrote || ledgerKeys().length !== 1 ||
    afterPrune.data.todayBytes !== 5 || afterPrune.data.monthBytes !== 5) {
  throw new Error('month pruning deleted a peer current-month rewrite: ' +
    ledgerKeys().length + ' keys / ' + afterPrune.data.monthBytes + ' month bytes');
}

// Clearing has the same no-lock interleaving. A peer that observes the new
// epoch and writes after inspection must publish to a different epoch-qualified
// key, so deleting the inspected old key cannot erase post-clear spend.
let clearRaceWrote = false;
beforeLedgerRemove = () => {
  clearRaceWrote = true;
  spend(live, 7, 'during-history-clear');
};
const clearResult = nextMonth.data.clearHistory();
const afterClear = boot(new Map());
if (!clearResult.ok || !clearRaceWrote || ledgerKeys().length !== 1 ||
    afterClear.data.todayBytes !== 7 || afterClear.data.monthBytes !== 7) {
  throw new Error('history clearing deleted a peer post-clear rewrite: ' +
    ledgerKeys().length + ' keys / ' + afterClear.data.monthBytes + ' month bytes');
}

// Reset the focused race fixture before exercising the no-session fallback.
if (!afterClear.data.clearHistory().ok || ledgerKeys().length !== 0) {
  throw new Error('race fixture cleanup failed');
}

// Where sessionStorage is unavailable the per-document fallback still has to be
// additive; it simply cannot bound its keys any further than before.
const blindOne = boot(null);
spend(blindOne, 6, 'no-session-one');
const blindTwo = boot(null);
spend(blindTwo, 7, 'no-session-two');
if (ledgerKeys().length !== 2 || blindTwo.data.todayBytes !== 13) {
  throw new Error('documents without sessionStorage lost additive bytes: ' +
    ledgerKeys().length + ' keys / ' + blindTwo.data.todayBytes + ' bytes');
}

console.log('PASS no-lock ledger identity, immutable cleanup keys, additive tabs/duplicates, and bounded old records');
