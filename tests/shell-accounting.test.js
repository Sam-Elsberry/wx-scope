'use strict';

// H01: real core in independent tabs over shared localStorage. No Web Locks
// are available, so idempotence comes from operation/receipt keys themselves.
const assert = require('assert');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const source = fs.readFileSync(path.join(__dirname, '..', 'js/core.js'), 'utf8');
const storage = new Map();
const tabs = [];
let failedKey = null;
function tab() {
  const events = {};
  const elements = new Map();
  const window = { addEventListener(type, fn) { events[type] = fn; } };
  const localStorage = {
    get length() { return storage.size; }, key(i) { return [...storage.keys()][i] || null; },
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { if (k === failedKey) throw new Error('storage full'); storage.set(k, String(v)); },
    removeItem(k) { storage.delete(k); }
  };
  vm.runInNewContext(source, { window, localStorage, navigator: {},
    document: { hidden: false, addEventListener() {}, getElementById(id) {
      if (!elements.has(id)) elements.set(id, { textContent: '', style: {}, classList: { add() {}, remove() {}, toggle() {} } });
      return elements.get(id);
    } }, location: { href: 'http://localhost/', origin: 'http://localhost' },
    Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL, Promise,
    AbortController, DOMException, console, setTimeout() { return 1; }, clearTimeout() {},
    performance: { now() { return 0; } }
  });
  window.WX.initCore();
  const result = { WX: window.WX, events };
  tabs.push(result);
  return result;
}
function sync() {
  for (const t of tabs) t.events.storage({ key: 'wxscope.shellUsage.sync' });
}
const a = tab(), b = tab();
const receipt = (operationId, seq, spent, settled = true) => ({
  operationId, version: 'test-build', seq, spent, settled, at: Date.now()
});
function reserve(operationId) {
  assert(a.WX.data.reserveShell(operationId, 'test-build', 1000000));
  sync();
}
reserve('early-failure');
assert.equal(a.WX.data.todayBytes, 1000000);
assert.equal(b.WX.data.todayBytes, 1000000, 'peer cap sees provisional hold');
assert(b.WX.data.reserveShell('early-failure', 'test-build', 1000000));
assert.equal(b.WX.data.todayBytes, 1000000, 'peer rejoin must not debit twice');
a.WX.data.reconcileShell(receipt('early-failure', 1, 0));
b.WX.data.reconcileShell(receipt('early-failure', 1, 0));
sync();
assert.equal(a.WX.data.todayBytes, 0, 'failure before fetch releases the full unused hold');
reserve('partial-failure');
a.WX.data.reconcileShell(receipt('partial-failure', 1, 210000, false));
const reloaded = tab();
assert.equal(reloaded.WX.data.todayBytes, 1000000, 'reload retains an active hold');
const partial = receipt('partial-failure', 2, 210000);
reloaded.WX.data.reconcileShell(partial);
b.WX.data.reconcileShell(partial);
sync();
assert.equal(a.WX.data.todayBytes, 210000, 'partial transfer remains charged once');
a.WX.data.reconcileShell(receipt('partial-failure', 1, 900000, false));
assert.equal(a.WX.data.todayBytes, 210000, 'late progress cannot resurrect the hold');
reserve('retry');
a.WX.addData(700, 'api', 'https://api.weather.gov/test', false);
a.WX.data.flush();
a.WX.data.reconcileShell(receipt('retry', 2, 800000));
sync();
assert.equal(b.WX.data.todayBytes, 1010700, 'retry bills its real transfer plus earlier partial work');

reserve('during-reset');
a.WX.data.reconcileShell(receipt('during-reset', 1, 100000, false));
a.WX.resetData();
assert.equal(a.WX.data.totalBytes, 900000, 'session reset clears spent bytes but keeps remaining reservation');
assert(a.WX.data.clearHistory().ok);
sync();
assert.equal(b.WX.data.todayBytes, 900000, 'history clear retains only remaining active hold');
b.WX.data.reconcileShell(receipt('during-reset', 2, 300000));
a.WX.data.reconcileShell(receipt('retry', 2, 800000));
sync();
assert.equal(a.WX.data.totalBytes, 200000, 'settlement after session reset counts only later transfer');
assert.equal(b.WX.data.todayBytes, 200000, 'old settlement cannot restore cleared history');
assert.equal(tab().WX.data.todayBytes, 200000, 'history-reset baseline survives reload');

failedKey = 'wxscope.shellUsage.no-storage.reserve';
assert.equal(a.WX.data.reserveShell('no-storage', 'test-build', 1000000), false);
failedKey = null;
assert.equal(a.WX.data.todayBytes, 200000, 'failed reserve does not fabricate spent usage');
a.WX.data.setCap(0.5, 'today');
reserve('at-cap');
assert(a.WX.data.capHit);
a.WX.data.reconcileShell(receipt('at-cap', 1, 1024));
assert.equal(a.WX.data.capHit, false, 'settlement releases automatic cap pause');

// J05: an install publishes ~50 receipts; storage keeps the reservation and
// only the latest receipt, late/duplicate receipts add nothing, and records
// that can no longer count toward any total are pruned instead of growing.
a.WX.data.setCap(0, 'today');
const keysFor = id => [...storage.keys()].filter(k => k.startsWith('wxscope.shellUsage.' + id + '.'));
reserve('many-steps');
for (let seq = 1; seq <= 50; seq++) a.WX.data.reconcileShell(receipt('many-steps', seq, seq * 1000, false));
assert.deepStrictEqual(keysFor('many-steps').sort(),
  ['wxscope.shellUsage.many-steps.receipt.50', 'wxscope.shellUsage.many-steps.reserve']);
const beforeLate = a.WX.data.todayBytes;
assert.strictEqual(a.WX.data.reconcileShell(receipt('many-steps', 12, 5, true)), true);
assert.strictEqual(keysFor('many-steps').length, 2, 'a late receipt was stored');
assert.strictEqual(a.WX.data.todayBytes, beforeLate, 'a late receipt changed the charge');
a.WX.data.reconcileShell(receipt('many-steps', 51, 51000, true));
sync();
assert.strictEqual(keysFor('many-steps').length, 2);
assert.strictEqual(b.WX.data.todayBytes, a.WX.data.todayBytes, 'compaction diverged peer totals');

// Seed debris as an older build would have left it: every intermediate
// receipt of a settled install from three months ago, plus a recent one.
const old = new Date(); old.setDate(1); old.setMonth(old.getMonth() - 3);
const seed = (id, at, count) => {
  storage.set('wxscope.shellUsage.' + id + '.reserve', JSON.stringify({ v: 1, kind: 'reserve',
    operationId: id, version: 'test-build', bytes: 1000000, at: at }));
  for (let seq = 1; seq <= count; seq++) storage.set('wxscope.shellUsage.' + id + '.receipt.' + seq, JSON.stringify({
    v: 1, kind: 'receipt', operationId: id, version: 'test-build', seq, spent: seq * 100,
    settled: seq === count, at: at }));
};
seed('ancient', old.getTime(), 52);
seed('recent', Date.now(), 52);
storage.set('wxscope.shellUsage.orphan.receipt.3', JSON.stringify({ v: 1, kind: 'receipt',
  operationId: 'orphan', version: 'test-build', seq: 3, spent: 1, settled: true, at: Date.now() }));
const dayBefore = a.WX.data.todayBytes;
// A fresh load's session baseline already covers every settled install, so
// that load may drop the old one without changing any total it reports.
const later = tab();
assert.deepStrictEqual(keysFor('recent').sort(),
  ['wxscope.shellUsage.recent.receipt.52', 'wxscope.shellUsage.recent.reserve'],
  'a settled install from this month was not kept as reservation plus latest receipt');
assert.strictEqual(keysFor('ancient').length, 0, 'a settled install from three months ago was kept forever');
assert.strictEqual(keysFor('orphan').length, 0, 'an orphan receipt survived compaction');
assert.strictEqual(later.WX.data.todayBytes, dayBefore + 5200, 'compaction changed today\'s total');
assert.strictEqual(later.WX.data.totalBytes, 0, 'compaction changed a fresh session total');

a.WX.data.clearHistory();
a.WX.data.clearHistory();
assert.strictEqual([...storage.keys()].filter(k => k.startsWith('wxscope.shellUsageReset.')).length, 1,
  'superseded offline reset baselines accumulated');
console.log('PASS H01 provisional shell holds, partial/retry billing, two tabs, reload, reset and cap reconciliation');
