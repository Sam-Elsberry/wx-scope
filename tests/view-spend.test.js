'use strict';

// View-spend gate regressions (§5.10, issues #16 / #30).
//
// The basemap has refused an expensive gesture since G01/E09; radar and GOES
// did not, and #15 measured the bill: 449 KB of radar and 625 KB of satellite
// for one zoom-out level at z7, spent on the gesture with nothing quoted first.
// These tests pin the four things that make the gate worth having — it stays
// out of the way of ordinary panning, it holds before the tiles are requested,
// it quotes the *combined* price including the loop refill that follows, and
// its threshold cannot be turned off by a corrupt stored value.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const listeners = Object.create(null);
const elements = new Map();
function element(id) {
  if (!elements.has(id)) {
    elements.set(id, { id, textContent: '', title: '', hidden: true, value: '',
      dataset: {}, onclick: null, onchange: null });
  }
  return elements.get(id);
}

const stored = new Map();
const WX = {
  $(id) { return element(id); },
  fmtBytes(bytes) { return Math.round(bytes / 1024) + ' KB'; },
  data: { capHit: false, cap: 0, capScope: 'session', todayBytes: 0, totalBytes: 0 },
  mapview: { zoomBy() {} },
  store: {
    set(key, value) { stored.set(key, value); return true; },
    del(key) { stored.delete(key); },
    // The real implementation deletes anything that fails the shape check and
    // returns the documented default; the stand-in has to do the same or the
    // strictness test would be testing itself.
    int(key, min, max, fallback) {
      const raw = stored.get(key);
      if (!Number.isInteger(raw) || raw < min || raw > max) { stored.delete(key); return fallback; }
      return raw;
    }
  },
  on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
  emit(type, payload) { for (const fn of listeners[type] || []) fn(payload); }
};
const windowObject = { WX };
windowObject.window = windowObject;
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'viewspend.js'), 'utf8'),
  { window: windowObject, Math, Number, Object, Array, JSON, String, console },
  { filename: 'viewspend.js' });

/* A mapgl.js tile layer stand-in: records hold and release (#22). */
function fakeLayer() {
  return {
    held: false, holds: 0, releases: 0,
    holdTiles() { this.held = true; this.holds++; },
    releaseTiles() { this.held = false; this.releases++; }
  };
}

let radarQuote = null;
let goesQuote = null;
const radarLayer = fakeLayer();
const goesLayer = fakeLayer();

WX.viewspend.register({
  key: 'radar',
  get label() { return 'radar'; },
  quote() { return radarQuote; },
  targets() { return [radarLayer]; }
});
WX.viewspend.register({
  key: 'goes', label: 'satellite clouds',
  quote() { return goesQuote; },
  targets() { return [goesLayer]; }
});
WX.viewspend.initUI();

const gate = () => element('viewSpendGate');
const detail = () => element('viewSpendGateDetail').textContent;
const move = () => { WX.emit('map:viewchange'); WX.emit('map:viewsettled'); };

/* ---- 1. the threshold is a spending preference, so it is parsed strictly ---- */
{
  // §5.7a: WX.store.get returns whatever valid JSON is there, so a hand-edited
  // or corrupt value must not be able to raise the threshold (or, worse, land
  // on the "never ask" option nobody chose).
  for (const bad of ['1024', true, null, 99999, 2.5, -1, {}, 300]) {
    stored.set('viewSpendLimitKB', bad);
    assert.strictEqual(WX.test.viewSpendReadLimit(), 384,
      'a stored threshold of ' + JSON.stringify(bad) + ' was not rejected for the default');
  }
  stored.set('viewSpendLimitKB', 1024);
  assert.strictEqual(WX.test.viewSpendReadLimit(), 1024, 'a valid stored threshold was discarded');
  // 0 is a real choice ("never ask"), not a missing value.
  stored.set('viewSpendLimitKB', 0);
  assert.strictEqual(WX.test.viewSpendReadLimit(), 0, '"never ask" was treated as unset');
  stored.delete('viewSpendLimitKB');
}

/* ---- 2. ordinary movement stays silent, and never touches the layers ---- */
{
  WX.viewspend.setLimit(384);
  radarQuote = { expected: 45 * 1024, ceiling: 90 * 1024 };
  goesQuote = { expected: 55 * 1024, ceiling: 100 * 1024 };
  move();
  assert.strictEqual(gate().hidden, true, 'a cheap view interrupted ordinary panning');
  assert.strictEqual(WX.test.viewSpendHeld(), false, 'a cheap view left the layers held');
  assert.strictEqual(radarLayer.held, false, 'a cheap view left tile requests queued');
}

/* ---- 3. an expensive view holds before the map can ask for tiles ---- */
{
  radarQuote = { expected: 300 * 1024, ceiling: 600 * 1024, pending: 1024 * 1024 };
  goesQuote = { expected: 200 * 1024, ceiling: 400 * 1024 };
  WX.emit('map:viewchange');
  // The hold has to be in place on the *pre-move* event. By the settled event
  // the map has already had its chance to request the destination's tiles.
  assert.strictEqual(radarLayer.held, true, 'radar tiles were not held on the pre-move event');
  assert.strictEqual(goesLayer.held, true, 'GOES tiles were not held on the pre-move event');

  WX.emit('map:viewsettled');
  assert.strictEqual(gate().hidden, false, 'an expensive view was not gated');
  assert.strictEqual(WX.test.viewSpendHeld(), true, 'an expensive view released the layers anyway');
  // The combined figure, not one layer's: 300 + 200 KB.
  assert.match(detail(), /500 KB/, 'the gate did not quote the combined expected cost');
  assert.match(detail(), /1000 KB/, 'the gate did not quote the combined ceiling');
  assert.match(detail(), /radar and satellite clouds/, 'the gate did not name both paid layers');
  // #15: quoting the still frame alone understates a loaded loop by 2-3x, and
  // the user meets that bill on a keypress they think they have already paid for.
  assert.match(detail(), /loop would cost about 1024 KB more/,
    'the gate hid the loop refill the next Play would buy');
  assert.strictEqual(element('viewSpendLoadBtn').hidden, false, 'the gate offered no way to load the view');
}

/* ---- 4. the offer is what authorizes the spend ---- */
{
  const releases = radarLayer.releases;
  element('viewSpendLoadBtn').onclick();
  assert.strictEqual(WX.test.viewSpendHeld(), false, 'accepting the price did not release the layers');
  assert.strictEqual(gate().hidden, true, 'the gate stayed up after the view was authorized');
  // The queued requests go out now: the user asked for this view.
  assert.strictEqual(radarLayer.releases, releases + 1, 'the authorized view never requested its tiles');
  assert.strictEqual(radarLayer.held, false, 'the authorized view left its tile requests queued');
}

/* ---- 5. a gesture is not a manual action, so the cap refuses it outright ---- */
{
  WX.data.capHit = true;
  move();
  assert.strictEqual(gate().hidden, false, 'a capped gesture was not refused');
  assert.strictEqual(WX.test.viewSpendHeld(), true, 'a capped gesture released the layers');
  assert.match(element('viewSpendGateTitle').textContent, /data cap/, 'the cap refusal did not say why');
  assert.strictEqual(element('viewSpendLoadBtn').hidden, true,
    'the cap refusal offered to spend anyway');
  WX.data.capHit = false;
}

/* ---- 6. the cap share tightens the threshold without the user configuring it ---- */
{
  WX.viewspend.setLimit(1024);
  WX.data.cap = 0;
  assert.strictEqual(WX.test.viewSpendAllowance(), 1024 * 1024, 'the uncapped allowance is not the threshold');
  // 5 MB cap, 4 MB already spent: a tenth of what is left is well under the
  // threshold, so a nearly exhausted cap starts asking about views it would
  // otherwise wave through.
  WX.data.cap = 5;
  WX.data.totalBytes = 4 * 1048576;
  assert.strictEqual(WX.test.viewSpendAllowance(), 1048576 * 0.1,
    'a nearly exhausted cap did not tighten the gate');
  // "Never ask" is absolute: it is a choice, and the cap has its own refusal.
  WX.viewspend.setLimit(0);
  assert.strictEqual(WX.test.viewSpendAllowance(), Infinity, '"never ask" still gated a view');
  WX.data.cap = 0;
  WX.data.totalBytes = 0;
  WX.viewspend.setLimit(384);
}

/* ---- 6b. unmetered stops asking, but a set cap still limits ---- */
{
  WX.viewspend.setLimit(384);
  WX.metered = { on: false };
  WX.data.cap = 0;
  assert.strictEqual(WX.test.viewSpendAllowance(), Infinity, 'unmetered still gated a view');
  radarQuote = { expected: 5000 * 1024, ceiling: 5000 * 1024 };
  move();
  assert.strictEqual(gate().hidden, true, 'unmetered still showed the gate');
  assert.strictEqual(WX.test.viewSpendHeld(), false, 'unmetered left the layers held');
  WX.data.cap = 5;
  WX.data.totalBytes = 4 * 1048576;
  assert.strictEqual(WX.test.viewSpendAllowance(), 1048576 * 0.1,
    'unmetered ignored a set cap');
  WX.data.cap = 0;
  WX.data.totalBytes = 0;
  radarQuote = null;
  delete WX.metered;
}

/* ---- 7. a layer with nothing drawn is not a paid layer ---- */
{
  radarQuote = null;
  goesQuote = null;
  move();
  assert.strictEqual(gate().hidden, true, 'the gate fired with no imagery loaded');
  assert.strictEqual(WX.test.viewSpendHeld(), false, 'layers stayed held with nothing to pay for');
}

/* ---- 8. closing the map clears the hold ---- */
{
  radarQuote = { expected: 900 * 1024, ceiling: 900 * 1024 };
  move();
  assert.strictEqual(WX.test.viewSpendHeld(), true, 'setup: the view should be held here');
  WX.emit('map', { open: false });
  assert.strictEqual(WX.test.viewSpendHeld(), false, 'a destroyed map left the gate holding');
  assert.strictEqual(gate().hidden, true, 'a destroyed map left its refusal on screen');
}

/* ---- 9. a layer created while the gate is up joins the hold (#41) ---- */
{
  // Outside a hold, adopting is a no-op: a new frame on a cheap view spends
  // at once like any other.
  const free = fakeLayer();
  radarQuote = null;
  goesQuote = null;
  move();
  WX.viewspend.adopt(free);
  assert.strictEqual(free.holds, 0, 'a layer created outside any hold was held');

  radarQuote = { expected: 900 * 1024, ceiling: 900 * 1024 };
  move();
  assert.strictEqual(gate().hidden, false, 'setup: the view should be gated here');
  // Stepping a frame, a poll, a product or band switch: a layer built now is
  // not in any entry's targets() yet — a candidate only joins once it commits.
  const late = fakeLayer();
  WX.viewspend.adopt(late);
  assert.strictEqual(late.held, true, 'a layer created under the gate requested the gated view');
  element('viewSpendLoadBtn').onclick();
  assert.strictEqual(late.held, false, 'authorizing the view left the adopted layer queued forever');
  assert.strictEqual(late.releases, 1, 'the adopted layer was not released exactly once');

  // Released once means forgotten: the next authorized view must not release
  // it again (it may belong to a layer that has since been removed).
  move();
  element('viewSpendLoadBtn').onclick();
  assert.strictEqual(late.releases, 1, 'an adopted layer was kept past the view it was held for');

  // Closing the map drops the hold, and with it the adopted layers.
  move();
  const orphan = fakeLayer();
  WX.viewspend.adopt(orphan);
  WX.emit('map', { open: false });
  radarQuote = null;
  move();
  assert.strictEqual(orphan.releases, 0, 'a destroyed map\'s adopted layer was released into the next view');
}

/* ---- 10. a GOES candidate still loading is held and priced (#57) ---- */
{
  // goes.js targets() is [layer, pendingLayer]; quote() prices a load in flight.
  const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'goes.js'), 'utf8');
  assert.ok(/targets\(\)\s*\{\s*return \[layer, pendingLayer\]\.filter\(Boolean\)/.test(src),
    'goes.js targets() no longer names the pending candidate');
  assert.ok(/requested && loading && pendingLayer/.test(src), 'goes.js quote() no longer prices a load in flight');
  // Gate behaviour with such an entry: the pending layer is held at the gesture
  // and released exactly once when the view is authorized.
  const pending = fakeLayer();
  let pendingNow = pending;
  WX.viewspend.register({
    key: 'goes-pending', label: 'satellite loading',
    quote() { return pendingNow ? { expected: 900 * 1024, ceiling: 900 * 1024 } : null; },
    targets() { return [pendingNow].filter(Boolean); }
  });
  radarQuote = null; goesQuote = null;
  move();
  assert.strictEqual(pending.held, true, 'a gesture during a GOES open did not hold the candidate');
  assert.strictEqual(gate().hidden, false, 'a loading candidate was not priced');
  element('viewSpendLoadBtn').onclick();
  assert.strictEqual(pending.held, false, 'authorizing left the candidate queued');
  assert.strictEqual(pending.releases, 1, 'the candidate was not released exactly once');
  // Aborted candidate: nothing to hold, no leaked hold, gate stays quiet.
  pendingNow = null;
  move();
  assert.strictEqual(WX.test.viewSpendHeld(), false, 'an aborted candidate leaked a hold');
  assert.strictEqual(pending.releases, 1, 'an aborted candidate was released again');
}

console.log('PASS view-spend gate (§5.10: radar/GOES quote a gesture before spending)');
