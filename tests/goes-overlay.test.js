'use strict';

// GOES is a map overlay now, not a radar product. Pin the three user-visible
// consequences: it is off by default, it uses the pane beneath radar, and
// hiding it leaves both the map and radar lifecycle untouched.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function classList() {
  const values = new Set();
  return {
    toggle(value, on) { if (on) values.add(value); else values.delete(value); },
    contains(value) { return values.has(value); }
  };
}

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, value: '', checked: false, hidden: false, disabled: false,
    _text: '', textWrites: 0,
    get textContent() { return this._text; },
    set textContent(value) { this._text = value; this.textWrites++; },
    className: '', classList: classList(),
    clientWidth: id === 'map' ? 900 : 0, clientHeight: id === 'map' ? 600 : 0,
    setAttribute(name, value) { this[name] = String(value); }
  });
  return elements.get(id);
}

const listeners = Object.create(null);
const removed = [];
const map = {
  getZoom() { return mapZoom; },
  removeLayer(layer) { removed.push(layer); layer.removed = true; },
  hasLayer(layer) { return layer.map === map && !layer.removed; }
};
let mapZoom = 11;
let ensureCalls = 0;
let sourceCalls = 0;
let failLatest = false;
let metadataClockSkewMs = null;
const products = {
  sat: { nativeZoom: 7, tileBytes: 70 * 1024, staleWarnS: 5400, staleBadS: 9000 },
  satir: { nativeZoom: 6, tileBytes: 100 * 1024, staleWarnS: 5400, staleBadS: 9000 }
};

const WX = {
  $(id) { return element(id); },
  state: { lat: 35.47, lon: -97.52 },
  hasLocation() { return true; },
  data: { capHit: false },
  radar: { open: false },
  mapview: {
    map,
    ensure() { ensureCalls++; return map; }
  },
  goesSource: {
    product(key) { return products[key] || products.satir; },
    defaultSatellite() { return WX.state.lon < -105 ? 'west' : 'east'; },
    satelliteLabel(which) { return which === 'west' ? 'GOES-West' : 'GOES-East'; },
    async latest(key, satellite) {
      sourceCalls++;
      if (failLatest) throw new Error('metadata unavailable');
      const result = { latest: 2000000000, stated: 2000000600, slicesBehind: 1,
        layer: key + '-' + satellite };
      if (Number.isFinite(metadataClockSkewMs)) result.clockSkewMs = metadataClockSkewMs;
      return result;
    },
    tileUrl(key, satellite, epoch) { return 'https://gibs.test/' + key + '/' + satellite + '/' + epoch + '/{z}/{y}/{x}'; },
    cadenceS: 600
  },
  store: {
    values: new Map(),
    set(key, value) { this.values.set(key, value); },
    del(key) { this.values.delete(key); },
    pick(key, allowed, fallback) {
      const value = this.values.get(key);
      return allowed.includes(value) ? value : fallback;
    },
    int(key, min, max, fallback) {
      const value = this.values.get(key);
      return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
    }
  },
  on(type, fn) { (listeners[type] || (listeners[type] = [])).push(fn); },
  emit(type, payload) { for (const fn of listeners[type] || []) fn(payload); },
  measuredTileBytes() { return 0; },
  fmtBytes(bytes) { return bytes + 'B'; },
  fmtAge(seconds) { return Math.round(seconds) + 's'; },
  timeOf(epoch) { return 'time-' + epoch; },
  sun: { isDark() { return false; } }
};

const layers = [];
let nextLayerMode = 'success';
const L = {
  tileLayer(url, options) {
    const handlers = Object.create(null);
    const mode = nextLayerMode;
    nextLayerMode = 'success';
    const layer = {
      url, options, opacity: options.opacity, mode,
      on(type, fn) { (handlers[type] || (handlers[type] = [])).push(fn); return this; },
      off(type, fn) {
        if (handlers[type]) handlers[type] = handlers[type].filter(handler => handler !== fn);
        return this;
      },
      emit(type) { for (const fn of (handlers[type] || []).slice()) fn(); },
      addTo(target) {
        this.map = target;
        Promise.resolve().then(() => {
          if (this.removed || this.mode === 'pending') return;
          this.emit('loading');
          if (this.mode === 'failure') {
            this.emit('tileerror');
            this.emit('tileerror');
          } else if (this.mode === 'partial') {
            this.emit('tileload');
            this.emit('tileerror');
          } else {
            this.emit('tileload');
            this.emit('tileload');
          }
          this.emit('load');
        });
        return this;
      },
      setOpacity(value) { this.opacity = value; },
      // mapgl.js's §5.10 hold (#22).
      holdTiles() { this.held = true; },
      releaseTiles() { this.held = false; }
    };
    layers.push(layer);
    return layer;
  }
};

let fakeNow = 2000001800 * 1000;
let timerSeq = 0;
const timers = new Map();
function setTimer(fn, ms) {
  const id = ++timerSeq;
  timers.set(id, { fn, ms });
  return id;
}
function clearTimer(id) { timers.delete(id); }
function runTimer(delay) {
  const entry = Array.from(timers.entries()).find(([, timer]) => timer.ms === delay);
  if (!entry) throw new Error('no scheduled timer for ' + delay + 'ms');
  timers.delete(entry[0]);
  entry[1].fn();
}
async function flush(count) {
  for (let i = 0; i < (count || 8); i++) await Promise.resolve();
}

const windowObject = { WX, addEventListener() {} };
windowObject.window = windowObject;
const context = {
  window: windowObject, document: { getElementById: element }, L,
  Date: class extends Date { static now() { return fakeNow; } },
  Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, console, setTimeout: setTimer, clearTimeout: clearTimer
};

vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'goes.js'), 'utf8'),
  context, { filename: 'goes.js' });

(async () => {
  WX.goes.initUI();
  assert.strictEqual(WX.goes.open, false, 'GOES auto-opened and spent tiles at boot');
  assert.strictEqual(sourceCalls, 0, 'GOES probed metadata before the user enabled it');
  assert.strictEqual(element('goesOverlayOptions').hidden, true, 'off state exposed secondary controls');

  assert.strictEqual(await WX.goes.show(), true, 'explicit overlay load did not commit');
  assert.strictEqual(WX.goes.open, true);
  assert.strictEqual(ensureCalls, 1, 'overlay did not use the persistent map');
  assert.strictEqual(layers.length, 1);
  assert.strictEqual(layers[0].options.pane, 'satellitePane', 'GOES is not in the pane beneath radar');
  assert.strictEqual(layers[0].options.maxNativeZoom, 6, 'infrared native zoom changed');
  assert.strictEqual(layers[0].opacity, 0.45, 'saved overlay opacity was not applied');
  assert.match(element('goesStatus').textContent, /Clouds are not precipitation/);
  assert.match(element('captionText').textContent, /radar off · GOES-East infrared overlay/);

  // Age is a live safety property, not text painted only when some unrelated
  // control changes. The ticker must repaint and reschedule while open.
  assert.match(element('goesStatus').textContent, /1800s old/);
  const announcementsAfterLoad = element('goesAnnouncements').textWrites;
  fakeNow += 30 * 1000;
  runTimer(15000);
  assert.match(element('goesStatus').textContent, /1830s old/,
    'the committed GOES age did not repaint on its own');
  assert.ok(Array.from(timers.values()).some(timer => timer.ms === 15000),
    'the age ticker did not continue after its first repaint');
  assert.strictEqual(element('goesAnnouncements').textWrites, announcementsAfterLoad,
    'I06: ordinary GOES age ticks repeated a live announcement');

  // Prices belong to the destination zoom. The pre-move event intentionally
  // tears down against the old view; only the settled event may reprice it.
  const closeCost = element('costGoes').textContent;
  mapZoom = 7;
  WX.emit('map:viewchange');
  assert.strictEqual(element('costGoes').textContent, closeCost,
    'GOES repriced against an unsettled/old map view');
  WX.emit('map:viewsettled');
  assert.notStrictEqual(element('costGoes').textContent, closeCost,
    'GOES did not reprice after the destination view settled');
  mapZoom = 11;
  WX.emit('map:viewsettled');

  assert.strictEqual(await WX.goes.setBand('sat', true), true, 'visible-band replacement failed');
  assert.strictEqual(layers.length, 2);
  assert.strictEqual(layers[1].options.pane, 'satellitePane');
  assert.strictEqual(layers[1].options.maxNativeZoom, 7, 'visible native zoom changed');
  assert.ok(removed.includes(layers[0]), 'verified replacement did not remove the old GOES layer');

  // Every post-commit pan/zoom cycle needs its own health result. A successful
  // first view cannot make later all-error tiles look like clear sky.
  const visible = layers[1];
  visible.emit('loading');
  visible.emit('tileerror');
  visible.emit('tileerror');
  visible.emit('load');
  assert.match(element('goesStatus').textContent, /no usable visible tile set loaded/);
  assert.match(element('goesStatus').textContent, /observed time-2000000000/,
    'tile failure masked the date of the imagery still on screen');
  assert.match(element('goesStatus').className, /alarm/);
  assert.match(WX.goes.summary(), /no usable visible tile set loaded/,
    'I02: exported summary concealed total visible tile failure');
  assert.match(element('goesMapStatus').textContent, /imagery unavailable/,
    'Q06: closed Layers concealed unusable satellite imagery');
  // K04: the strip used to take `warn-note`, which only styles `.note`
  // elements, so it stayed neutral grey while saying imagery was unavailable.
  assert.match(element('goesMapStatus').className, /\balarm\b/,
    'K04: the on-map strip stayed grey while reporting unusable imagery');
  assert.doesNotMatch(element('goesMapStatus').className, /warn-note/,
    'K04: the strip still uses a class the stylesheet does not apply to it');
  const failedAnnouncement = element('goesAnnouncements').textWrites;
  runTimer(15000);
  assert.strictEqual(element('goesAnnouncements').textWrites, failedAnnouncement);

  visible.emit('loading');
  visible.emit('tileload');
  visible.emit('tileerror');
  visible.emit('load');
  assert.match(element('goesStatus').textContent, /1 of 2 visible tiles failed/);
  assert.match(WX.goes.summary(), /1 of 2 visible tiles failed/);
  // Degraded, not dead: warning colour rather than the alarm above.
  assert.match(element('goesMapStatus').className, /\bwarn\b/,
    'K04: a partial tile failure left the strip unmarked');
  assert.doesNotMatch(element('goesMapStatus').className, /alarm/,
    'K04: a partial tile failure was escalated to the alarm colour');
  visible.emit('loading');
  visible.emit('tileload');
  visible.emit('tileload');
  visible.emit('load');
  assert.doesNotMatch(element('goesStatus').textContent, /DEGRADED/,
    'a later healthy tile cycle did not clear the view-specific warning');
  assert.doesNotMatch(WX.goes.summary(), /DEGRADED/);
  assert.ok(element('goesAnnouncements').textWrites > failedAnnouncement,
    'I06: recovery did not announce a meaningful health change');

  // A failed refresh keeps both the old date and the policy that selected its
  // spacecraft. Automatic GOES-East must not silently become a stored manual
  // override merely because the replacement failed.
  failLatest = true;
  assert.strictEqual(await WX.goes.setBand('satir', true), false,
    'a failed refresh reported success');
  assert.match(element('goesStatus').textContent, /Could not update GOES/);
  assert.match(element('goesStatus').textContent, /observed time-2000000000/,
    'refresh failure hid the retained overlay timestamp');
  assert.strictEqual(WX.store.values.has('goesSat'), false,
    'failed auto selection was persisted as a manual satellite override');
  assert.match(WX.goes.summary(), /Failed refresh.*previous dated overlay remains visible/,
    'I02: copied summary omitted failed refresh retention');
  // J09: the raw diagnostic sits behind Details, not in the visible status.
  assert.doesNotMatch(element('goesStatus').textContent, /metadata unavailable/,
    'raw GOES diagnostic was left inline in the status');
  assert.strictEqual(element('goesFailureDetails').hidden, false);
  assert.strictEqual(element('goesFailureDetailText').textContent, 'metadata unavailable');
  assert.match(WX.goes.summary(), /metadata unavailable/, 'copied summary lost the failure reason');

  // Because the automatic policy survived, crossing the longitude boundary
  // replaces the old East layer with West without asking the user to repair it.
  failLatest = false;
  WX.state.lon = -120;
  WX.emit('location', { lat: WX.state.lat, lon: WX.state.lon });
  await flush(12);
  assert.match(layers[layers.length - 1].url, /\/west\//,
    'automatic satellite selection did not follow the new location after a failed refresh');
  assert.strictEqual(WX.store.values.has('goesSat'), false);
  assert.strictEqual(element('goesFailureDetails').hidden, true, 'a successful load kept stale GOES diagnostics');

  // The copied situation summary must use the same source-clock correction and
  // provenance as the live status, rather than always claiming device-clock age.
  metadataClockSkewMs = 600 * 1000;
  assert.strictEqual(await WX.goes.refresh(), true);
  assert.match(WX.goes.summary(), /1230s old/);
  assert.doesNotMatch(WX.goes.summary(), /unverified/,
    'summary discarded readable source-clock provenance');

  // I01/I05: toolbar/keyboard-style overlap joins the same candidate even at
  // the cap, while the dedicated button reflects busy rather than cap policy.
  WX.data.capHit = true;
  WX.emit('data:cap');
  assert.strictEqual(element('goesRefreshBtn').disabled, false,
    'manual satellite refresh was incorrectly disabled at the cap');
  assert.match(element('goesActionCost').textContent, /manual refresh allowed over cap/);
  const callsBeforeJoin = sourceCalls, layersBeforeJoin = layers.length;
  nextLayerMode = 'pending';
  const joinedFirst = WX.goes.refresh();
  const joinedSecond = WX.goes.refresh();
  assert.strictEqual(joinedFirst, joinedSecond, 'identical paid refreshes did not share their promise');
  assert.strictEqual(element('goesRefreshBtn').disabled, true);
  await flush();
  assert.strictEqual(sourceCalls, callsBeforeJoin + 1);
  assert.strictEqual(layers.length, layersBeforeJoin + 1);
  const joinedLayer = layers[layers.length - 1];
  joinedLayer.emit('loading'); joinedLayer.emit('tileload'); joinedLayer.emit('load');
  assert.deepStrictEqual(await Promise.all([joinedFirst, joinedSecond]), [true, true]);
  assert.strictEqual(element('goesRefreshBtn').disabled, false);
  WX.data.capHit = false;
  WX.emit('data:uncap');

  // Q03: manual policy survives a cross-country move, and Automatic clears
  // that policy and resolves the current location immediately.
  element('goesSelect').onchange({ target: { value: 'east' } });
  await flush(12);
  WX.state.lon = -122;
  const manualCalls = sourceCalls;
  WX.emit('location');
  await flush();
  assert.strictEqual(sourceCalls, manualCalls);
  assert.strictEqual(WX.store.values.get('goesSat'), 'east');
  element('goesSelect').onchange({ target: { value: 'auto' } });
  await flush(12);
  assert.strictEqual(WX.store.values.has('goesSat'), false);
  assert.strictEqual(element('goesSelect').value, 'auto');
  assert.match(layers[layers.length - 1].url, /\/west\//);

  // A stale-threshold transition speaks once; elapsed seconds alone do not.
  const beforeStale = element('goesAnnouncements').textWrites;
  const priorNow = fakeNow;
  fakeNow = (2000000000 + 600 + 9100) * 1000;
  runTimer(15000);
  assert.strictEqual(element('goesAnnouncements').textWrites, beforeStale + 1);
  fakeNow += 15000;
  runTimer(15000);
  assert.strictEqual(element('goesAnnouncements').textWrites, beforeStale + 1);
  fakeNow = priorNow;

  // Superseding a candidate removes it immediately instead of leaving a
  // hidden layer fetching until its five-second verification timeout.
  nextLayerMode = 'pending';
  const firstPending = WX.goes.setBand('satir', true);
  await flush();
  const superseded = layers[layers.length - 1];
  assert.strictEqual(superseded.mode, 'pending');
  const replacement = WX.goes.setBand('sat', true);
  const results = await Promise.all([firstPending, replacement]);
  assert.deepStrictEqual(results, [false, true]);
  assert.ok(removed.includes(superseded), 'superseded GOES candidate kept fetching');

  // #41: a band switch made while the view-spend gate is up joins its hold.
  // Its wait is paused rather than timed out, the strip says so, and the
  // candidate commits normally once the view is bought.
  {
    const gate = {
      holding: true, adopted: [],
      adopt(layer) { if (this.holding) { layer.holdTiles(); this.adopted.push(layer); } }
    };
    WX.viewspend = gate;
    const committed = layers[layers.length - 1];
    nextLayerMode = 'pending';
    const switching = WX.goes.setBand('satir', true);
    await flush();
    const candidate = layers[layers.length - 1];
    assert.notStrictEqual(candidate, committed, 'setup: the band switch built no candidate');
    assert.strictEqual(candidate.held, true, 'a GOES candidate built under the gate requested the gated view');
    assert.deepStrictEqual(gate.adopted, [candidate], 'the GOES candidate was not handed to the gate');
    assert.ok(!Array.from(timers.values()).some(timer => timer.ms === 5000),
      'a held GOES candidate\'s tile wait was counting down');
    for (let i = 0; i < 20; i++) runTimer(250);
    assert.ok(!candidate.removed, 'a held GOES candidate was discarded as a timeout');
    assert.match(element('goesMapStatus').textContent, /paused for this view/,
      'the GOES strip said loading while the gate held the candidate');
    gate.holding = false;
    candidate.releaseTiles();
    runTimer(250);
    assert.ok(Array.from(timers.values()).some(timer => timer.ms === 5000),
      'release did not restart the full GOES tile wait');
    candidate.emit('loading');
    candidate.emit('tileload');
    candidate.emit('load');
    assert.strictEqual(await switching, true, 'the released GOES candidate never committed');
    assert.strictEqual(WX.goes.open, true);
    delete WX.viewspend;
    // Back to the band the next case switches away from.
    assert.strictEqual(await WX.goes.setBand('sat', true), true);
  }

  // Hiding during another pending replacement has the same immediate cleanup
  // guarantee and also stops the recurring age repaint.
  nextLayerMode = 'pending';
  const hiddenPending = WX.goes.setBand('satir', true);
  await flush();
  const pendingAtHide = layers[layers.length - 1];
  assert.strictEqual(pendingAtHide.mode, 'pending');

  WX.goes.hide();
  assert.strictEqual(await hiddenPending, false);
  assert.ok(removed.includes(pendingAtHide), 'hide left a pending GOES layer attached');
  assert.strictEqual(WX.goes.open, false);
  assert.strictEqual(WX.mapview.map, map, 'hiding GOES destroyed the actual map');
  assert.strictEqual(WX.radar.open, false, 'GOES mutated radar state');
  assert.strictEqual(element('goesOverlayOptions').hidden, true);
  assert.match(element('captionText').textContent, /^radar off$/);
  assert.strictEqual(timers.size, 0, 'GOES hide left verification/age timers alive');

  console.log('PASS GOES opt-in layering, live/source-clock age, recurring tile health, policy rollback, and pending cleanup');
})().catch(error => {
  console.error('FAIL ' + (error && error.stack || error));
  process.exitCode = 1;
});
