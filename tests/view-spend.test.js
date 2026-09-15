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

/* A Leaflet GridLayer stand-in that counts the two calls the hold suppresses. */
function fakeLayer() {
  return {
    updates: 0, prunes: 0,
    _update() { this.updates++; },
    _pruneTiles() { this.prunes++; }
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
  const updatesBefore = radarLayer.updates;
  move();
  assert.strictEqual(gate().hidden, true, 'a cheap view interrupted ordinary panning');
  assert.strictEqual(WX.test.viewSpendHeld(), false, 'a cheap view left the layers held');
  assert.strictEqual(radarLayer._wxSpendHeld, false, 'a cheap view left tile updates suppressed');
  assert.ok(radarLayer.updates >= updatesBefore, 'the release did not leave the layer usable');
}

/* ---- 3. an expensive view holds before Leaflet can ask for tiles ---- */
{
  radarQuote = { expected: 300 * 1024, ceiling: 600 * 1024, pending: 1024 * 1024 };
  goesQuote = { expected: 200 * 1024, ceiling: 400 * 1024 };
  WX.emit('map:viewchange');
  // The hold has to be in place on the *pre-move* event. By the settled event
  // Leaflet has already had its chance to request the destination's tiles.
  assert.strictEqual(radarLayer._wxSpendHeld, true, 'radar tiles were not held on the pre-move event');
  assert.strictEqual(goesLayer._wxSpendHeld, true, 'GOES tiles were not held on the pre-move event');
  const updates = radarLayer.updates;
  const prunes = radarLayer.prunes;
  radarLayer._update();
  radarLayer._pruneTiles();
  assert.strictEqual(radarLayer.updates, updates, 'a held layer still requested tiles');
  // Pruning has to be suppressed with it: it retains only neighbours of tiles at
  // the current tile zoom, and a suppressed update leaves none, so an allowed
  // prune would drop every retained tile and blank the layer.
  assert.strictEqual(radarLayer.prunes, prunes, 'a held layer pruned its retained tiles away');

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
  const updates = radarLayer.updates;
  element('viewSpendLoadBtn').onclick();
  assert.strictEqual(WX.test.viewSpendHeld(), false, 'accepting the price did not release the layers');
  assert.strictEqual(gate().hidden, true, 'the gate stayed up after the view was authorized');
  // The suppressed update is replayed: the user asked for this view now, and the
  // next Leaflet event might be minutes away.
  assert.strictEqual(radarLayer.updates, updates + 1, 'the authorized view never requested its tiles');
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

console.log('PASS view-spend gate (§5.10: radar/GOES quote a gesture before spending)');
