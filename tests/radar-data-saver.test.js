'use strict';

// Data-saver composite tiles (#17).
//
// The composite is requested at 512px so that upscaling past RainViewer's z7
// native ceiling stays sharp, and that sharpness is what the app promises
// unless the user chooses otherwise. The saver buys the same tile at 256px for
// roughly a third of the bytes. Three things have to hold for that to be worth
// having rather than a way to make the numbers on screen wrong:
//
//   1. every cost figure moves with the tile size — the ceiling, the meter's
//      average and the *learned* measurement alike (§5.7). A 512px average
//      quoted against a 256px view is the same lie in the cautious direction,
//      and it would make the setting look like it saves nothing;
//   2. the preference is parsed strictly (§5.7a), because a truthy "false"
//      here leaves the cheap tiles selected under the expensive quote;
//   3. switching sizes drops every cached frame (§5.5), because a frame layer
//      is built against one size's URL template and Leaflet will not rewrite
//      it — a retained one would quietly buy 512px tiles on the next pan while
//      the interface said data saver.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const coreSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8');
const radarSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'radar.js'), 'utf8');
const viewspendSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'viewspend.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

const TILE_512 = 'https://tilecache.rainviewer.com/v2/radar/6dfbae1c906a/512/7/33/48/2/1_1.png';
const TILE_256 = 'https://tilecache.rainviewer.com/v2/radar/6dfbae1c906a/256/7/33/48/2/1_1.png';

/* ---------- a core.js instance with its own storage ---------- */
function bootCore(seed) {
  const storage = new Map(seed || []);
  const elements = new Map();
  const pending = [];
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, { id, className: '', textContent: '', hidden: false, checked: false,
        value: '', disabled: false, style: {}, classList: { add() {}, remove() {}, toggle() {} } });
    }
    return elements.get(id);
  }
  const windowObject = { addEventListener() {} };
  windowObject.window = windowObject;
  let timerId = 0;
  vm.runInNewContext(coreSource, {
    window: windowObject,
    document: { hidden: false, getElementById: element, addEventListener() {} },
    localStorage: {
      getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key, value) { storage.set(key, String(value)); },
      removeItem(key) { storage.delete(key); }
    },
    Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
    Promise, AbortController, DOMException, console,
    fetch(url, opts) { return new Promise(resolve => pending.push({ url, opts, resolve })); },
    setTimeout() { return ++timerId; }, clearTimeout() {},
    setInterval() { return ++timerId; }, clearInterval() {},
    PerformanceObserver: undefined
  }, { filename: 'core.js' });
  return { WX: windowObject.WX, storage, pending };
}

function respond(pending, fragment, length) {
  const i = pending.findIndex(p => p.url.includes(fragment));
  if (i < 0) throw new Error('no pending probe matching ' + fragment);
  pending.splice(i, 1)[0].resolve({
    ok: true,
    headers: { get(name) { return name === 'content-length' ? String(length) : null; } }
  });
}

// Spend one bucket's whole sample budget at a fixed size.
async function sample(core, url, bytes) {
  for (let i = 0; i < 3; i++) {
    const tagged = url.replace('/1_1.png', '/1_1.png?probe=' + i);
    const claim = core.WX.recordTileTraffic(tagged, 0, 0);
    respond(core.pending, 'probe=' + i, bytes);
    await claim;
  }
}

(async () => {

/* ---- 1. a learned average belongs to the tile size, not just the host ---- */
{
  const core = bootCore();
  core.WX.data.setMeasuring(true);

  // Before anything is measured, each size quotes its own hand-measured
  // average. The 256px figure is not the host's 45 KB one.
  assert.strictEqual(core.WX.test.tileMeasureKeyFor(TILE_512), 'rainviewer',
    'the default composite tile was not attributed to the plain RainViewer bucket');
  assert.strictEqual(core.WX.test.tileMeasureKeyFor(TILE_256), 'rainviewer@256',
    'a 256px composite tile was not attributed to its own bucket');
  assert.strictEqual(core.WX.test.tileBytesFor(TILE_256), 16 * 1024,
    'a 256px tile was metered at the 512px weight');
  assert.strictEqual(core.WX.test.tileBytesFor(TILE_512), 45 * 1024,
    'the default composite weight changed');

  await sample(core, TILE_512, 90000);
  assert.strictEqual(core.WX.measuredTileBytes('rainviewer'), 90000,
    'the 512px average was not learned');
  // The point of the split: three 512px samples must not price a saver view.
  assert.strictEqual(core.WX.measuredTileBytes('rainviewer@256'), null,
    'a 512px measurement leaked into the 256px bucket');
  assert.strictEqual(core.WX.tileMeanBytes('rainviewer@256'), 16 * 1024,
    'an unmeasured 256px bucket fell back to the wrong average');
  assert.strictEqual(core.WX.test.tileBytesFor(TILE_256), 16 * 1024,
    'the meter charged a 256px tile at the measured 512px average');

  await sample(core, TILE_256, 30000);
  assert.strictEqual(core.WX.measuredTileBytes('rainviewer@256'), 30000,
    'the 256px average was not learned in its own bucket');
  assert.strictEqual(core.WX.measuredTileBytes('rainviewer'), 90000,
    'learning a 256px average disturbed the 512px one');

  const saved = JSON.parse(core.storage.get('wxscope.tileBytesV2'));
  assert.ok(saved.rainviewer && saved['rainviewer@256'],
    'both buckets were not persisted: ' + JSON.stringify(saved));

  const summary = core.WX.data.measuredSummary();
  assert.match(summary, /RainViewer .*RainViewer 256px/,
    'the measured summary did not name both tile sizes: ' + summary);

  console.log('PASS each composite tile size learns, persists and quotes its own average');
}

/* ---- 2. a stored record for a bucket this build has no idea about ---- */
{
  // Same discipline as the v1 records: a record whose key does not resolve to a
  // bucket in SOURCES cannot be trusted to describe anything, so it is dropped
  // rather than carried forward under a key someone may reuse later.
  const core = bootCore([
    ['wxscope.tileBytesV2', JSON.stringify({
      rainviewer: { n: 1, sum: 80000, avg: 80000 },
      'rainviewer@128': { n: 1, sum: 9000, avg: 9000 },
      'iem@256': { n: 1, sum: 5000, avg: 5000 },
      'nws@256': { n: 1, sum: 5000, avg: 5000 }
    })]
  ]);
  assert.strictEqual(core.WX.measuredTileBytes('rainviewer'), 80000,
    'a valid record was discarded with the invalid ones');
  for (const bogus of ['rainviewer@128', 'iem@256', 'nws@256']) {
    assert.strictEqual(core.WX.measuredTileBytes(bogus), null,
      'a record for an undefined bucket (' + bogus + ') was kept');
  }
  const saved = JSON.parse(core.storage.get('wxscope.tileBytesV2'));
  assert.deepStrictEqual(Object.keys(saved), ['rainviewer'],
    'the rewritten record kept a bucket this build does not define');
  console.log('PASS records for undefined measurement buckets are discarded on read');
}

/* ---- 3. the gate offers the cheaper view without taking it ---- */
{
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
  vm.runInNewContext(viewspendSource,
    { window: windowObject, Math, Number, Object, Array, JSON, String, console },
    { filename: 'viewspend.js' });

  const layer = { _update() {}, _pruneTiles() {} };
  let radarQuote = null;
  let offer = null;
  let applied = 0;
  WX.viewspend.register({
    key: 'radar',
    get label() { return 'radar'; },
    quote() { return radarQuote; },
    cheaper() { return offer; },
    targets() { return [layer]; }
  });
  WX.viewspend.register({
    key: 'goes', label: 'satellite clouds',
    quote() { return { expected: 200 * 1024, ceiling: 400 * 1024 }; },
    targets() { return [{ _update() {}, _pruneTiles() {} }]; }
  });
  WX.viewspend.initUI();
  const move = () => { WX.emit('map:viewchange'); WX.emit('map:viewsettled'); };
  const cheaper = element('viewSpendCheaperBtn');

  radarQuote = { expected: 300 * 1024, ceiling: 600 * 1024 };
  offer = {
    label: 'Load smaller radar tiles', note: 'Smaller radar tiles',
    expected: 100 * 1024, ceiling: 200 * 1024,
    apply() { applied++; }
  };
  move();
  assert.strictEqual(element('viewSpendGate').hidden, false, 'the expensive view was not gated');
  assert.strictEqual(cheaper.hidden, false, 'no cheaper option was offered on an expensive view');
  // The substitution replaces radar's share only: 100 + 200 KB, not 100 KB.
  assert.match(cheaper.textContent, /300 KB/,
    'the offer quoted radar alone instead of the combined view: ' + cheaper.textContent);
  assert.match(cheaper.title, /600 KB/, 'the offer did not carry its own ceiling: ' + cheaper.title);
  assert.match(element('viewSpendGateDetail').textContent, /Smaller radar tiles would bring it to about 300 KB/,
    'the live region did not announce the cheaper option');
  // Offered, not taken: nothing changes until the user presses it.
  assert.strictEqual(applied, 0, 'the cheaper option was applied without being chosen');
  assert.strictEqual(WX.test.viewSpendHeld(), true, 'the offer released the view on its own');

  cheaper.onclick();
  assert.strictEqual(applied, 1, 'choosing the cheaper option did not apply it');
  assert.strictEqual(WX.test.viewSpendHeld(), false, 'the cheaper view was never authorized');
  assert.strictEqual(element('viewSpendGate').hidden, true, 'the gate stayed up after the cheaper view loaded');

  // An "offer" that saves nothing is not an offer.
  offer = { label: 'Load smaller radar tiles', expected: 300 * 1024, apply() { applied++; } };
  move();
  assert.strictEqual(element('viewSpendGate').hidden, false, 'the expensive view was not gated');
  assert.strictEqual(cheaper.hidden, true, 'an option that saves nothing was still offered');

  // A cap refusal offers nothing at all, including the cheaper option.
  offer = { label: 'Load smaller radar tiles', expected: 100 * 1024, apply() { applied++; } };
  move();
  assert.strictEqual(cheaper.hidden, false, 'the cheaper option was not restored');
  WX.data.capHit = true;
  WX.emit('data:cap');
  assert.match(element('viewSpendGateTitle').textContent, /data cap/, 'the cap refusal did not appear');
  assert.strictEqual(cheaper.hidden, true, 'a capped gesture still offered a way to spend');
  assert.strictEqual(WX.test.viewSpendPendingOffer(), null, 'a refused gesture kept a live offer');
  WX.data.capHit = false;

  console.log('PASS the view-spend gate offers the cheaper view, priced in combination, and never takes it');
}

/* ---- 4. radar.js wires the size, the price and the teardown together ---- */
{
  // The URL template is the only place the size reaches the wire.
  // #20: tiles are planned per tile now, but the size is still bound once,
  // when the frame's layer is built, and reaches every RainViewer URL.
  assert.ok(/const host = reflMeta\.host, px = compositeTilePx\(\);/.test(radarSource) &&
    /return host \+ frame\.path \+ '\/' \+ px \+ '\/'/.test(radarSource),
    'the composite tile URL no longer follows the selected tile size');
  assert.ok(!/'\/512\/\{z\}/.test(radarSource), 'a hard-coded 512px tile path survived');

  // Ceiling, learned bucket and average all switch together, or one of them
  // ends up describing the other size (§5.7).
  assert.ok(/function productSourceKey\(\) \{ return saverActive\(\) \? REFL_SAVER_SOURCE : P\(\)\.source; \}/.test(radarSource),
    'the measurement bucket does not follow the tile size');
  assert.ok(/function productAssumedBytes\(\) \{ return saverActive\(\) \? REFL_SAVER_TILE_BYTES : P\(\)\.tileBytes; \}/.test(radarSource),
    'the assumed ceiling does not follow the tile size');
  assert.ok(/function productTileBytes\(\) \{ return ceilingFor\(productSourceKey\(\), productAssumedBytes\(\)\); \}/.test(radarSource),
    'the quoted ceiling is no longer built from the size-specific bucket and weight');
  assert.ok(/WX\.tileMeanBytes\(productSourceKey\(\)\)/.test(radarSource),
    'the view-spend average is no longer read from the size-specific bucket');
  assert.ok(!/WX\.tileMeanBytes\(P\(\)\.source\)/.test(radarSource),
    'a quote still reads the average by host, which cannot tell the sizes apart');

  // The saver is RainViewer-specific: GIBS publishes one size, and IEM's
  // single-site tiles are not this API at all.
  assert.ok(/function saverActive\(\) \{ return dataSaver && isCompositeProduct\(\); \}/.test(radarSource),
    'the saver is not scoped to the composite product');

  // §5.7a.
  assert.ok(/dataSaver = WX\.store\.bool\('radarDataSaver', false\)/.test(radarSource),
    'the data-saver preference is not read strictly, or no longer defaults off');
  assert.ok(!/WX\.store\.get\('radarDataSaver'/.test(radarSource),
    'the data-saver preference is read by truthiness');

  // §5.5: the cached frames go before the replacement is asked for, and the
  // map never keeps a caption, legend or age describing a layer just removed.
  const reloadStart = radarSource.indexOf('async function reloadForTileSize()');
  const reloadEnd = radarSource.indexOf('\n  function setDataSaver(', reloadStart);
  assert.ok(reloadStart > 0 && reloadEnd > reloadStart, 'reloadForTileSize() is gone');
  const reload = radarSource.slice(reloadStart, reloadEnd);
  const dropAt = reload.indexOf('dropFrameLayers(null)');
  const showAt = reload.indexOf('showFrame(target');
  assert.ok(dropAt > 0, 'changing tile size no longer drops the cached frames (§5.5)');
  assert.ok(showAt > dropAt, 'the replacement frame is requested before the stale frames are dropped');
  assert.ok(reload.indexOf('frameEpoch = null') > dropAt && reload.indexOf('frameEpoch = null') < showAt,
    'the committed frame identity outlives the layer it named');
  assert.ok(/allowCap: true/.test(reload),
    'a deliberate size change is not treated as the manual action it is');

  // The toggle is a visible trigger, so it carries a price (ground rules §2).
  assert.ok(/renderSaverNote\(\)/.test(radarSource) && /function renderSaverNote\(\)/.test(radarSource),
    'the data-saver control no longer quotes before it is used');
  assert.ok(/Switching discards every cached frame and reloads this one/.test(radarSource),
    'the control does not say what switching costs');

  assert.ok(/const REFL_SAVER_TILE_BYTES = Math\.ceil\(REFL_TILE_BYTES \/ 2\.5\)/.test(radarSource),
    'the 256px ceiling is no longer derived from the measured size ratio');
  assert.ok(/const REFL_SAVER_SOURCE = 'rainviewer@256'/.test(radarSource),
    'the saver bucket key no longer matches the one core.js defines');

  console.log('PASS radar switches tile size, price, measurement bucket and cached frames together');
}

/* ---- 5. the control exists, is off by default, and is described ---- */
{
  assert.ok(/<input type="checkbox" id="radarSaverToggle">/.test(html),
    'the data-saver checkbox is missing, or ships checked');
  assert.ok(/id="radarSaverNote"[^>]*role="status"[^>]*aria-live="polite"/.test(html),
    'the data-saver note is not a live region, so its price changes silently');
  assert.ok(/id="viewSpendCheaperBtn"[^>]*hidden/.test(html),
    'the cheaper-view button is missing, or starts visible');
  assert.ok(/\$\('radarSaverToggle'\)\.onchange = \(\) => setDataSaver/.test(radarSource),
    'the data-saver checkbox is not wired');
  console.log('PASS the data-saver control ships off by default with its own live description');
}

})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
