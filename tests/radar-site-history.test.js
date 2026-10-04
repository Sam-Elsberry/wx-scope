'use strict';

// Kept single-site scans ("Keep earlier single-site scans", Radar settings).
//
// IEM's single-site tile URL always names the site's *latest* scan, so a kept
// scan is the exact layer that was drawn, left on the map at zero opacity and
// held so it can never fetch again (a re-fetch would be a newer scan under an
// older label). What has to hold:
//   - off by default; on, each scan replaced by a newer one of the same site
//     is kept, up to 30, oldest dropped;
//   - stepping back/forward/Live is an opacity swap: no request, no new layer;
//   - every surface says a kept scan is not live, with the source scan time;
//   - an automatic poll never replaces a kept scan the user is looking at;
//   - map:viewchange, product switch, site change, closing radar and turning
//     the toggle off all drop the kept layers (§5.5);
//   - the preference is persisted and read strictly (§5.7a).
// Offline: every response is a local fake.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'radar.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function headers(extra) {
  const values = Object.create(null);
  for (const [name, value] of Object.entries(extra || {})) values[String(name).toLowerCase()] = value;
  return { get(name) { const k = String(name).toLowerCase(); return k in values ? values[k] : null; } };
}

// serve.py forwards IEM's clock as X-Upstream-Date (#38).
function site(epoch) {
  const clock = new Date().toUTCString();
  return {
    ok: true, status: 200,
    headers: headers({ date: clock, 'X-Upstream-Date': clock }),
    async json() { return { meta: { valid: new Date(epoch * 1000).toISOString() } }; },
    async arrayBuffer() { return new ArrayBuffer(0); }
  };
}

function composite(times) {
  return {
    ok: true, status: 200, headers: headers({ date: new Date().toUTCString() }),
    async json() {
      return { host: 'https://tile.rainviewer.com',
        radar: { past: times.map(time => ({ time, path: '/v2/radar/' + time.toString(16) })) } };
    },
    async arrayBuffer() { return new ArrayBuffer(0); }
  };
}

async function until(test, message) {
  for (let i = 0; i < 100; i++) {
    if (test()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(message);
}

function harness(stored) {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, textContent: '', innerHTML: '', className: '', hidden: false,
      checked: false, value: '', disabled: false, style: {},
      clientWidth: id === 'map' ? 1200 : 0, clientHeight: id === 'map' ? 700 : 0,
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute(name, value) { this[name] = String(value); },
      replaceChildren(...kids) { this.children = kids; }
    });
    return elements.get(id);
  }

  const tileLayers = [];
  class Layer {
    constructor(url, options, tile) {
      this._url = url;
      this.options = Object.assign({}, options);
      this.opacity = Number(options && options.opacity) || 0;
      this.tile = tile;
      this.events = new Map();
      this.removed = false;
      this.held = false;
    }
    on(name, fn) {
      if (!this.events.has(name)) this.events.set(name, []);
      this.events.get(name).push(fn);
      return this;
    }
    off(name, fn) {
      if (!this.events.has(name)) return this;
      this.events.set(name, this.events.get(name).filter(item => item !== fn));
      return this;
    }
    fire(name, value) {
      for (const fn of (this.events.get(name) || []).slice()) fn(value);
      return this;
    }
    addTo(map) {
      this.map = map;
      map.layers.add(this);
      if (this.tile) { tileLayers.push(this); this.fire('loading'); }
      return this;
    }
    setOpacity(value) { this.opacity = value; return this; }
    bindTooltip() { return this; }
    holdTiles() { this.held = true; }
    freezeTiles() { this.held = true; this.frozen = true; }
    releaseTiles() { if (!this.frozen) this.held = false; }
  }
  class FakeMap {
    constructor() { this.layers = new Set(); this.zoom = 9; }
    getZoom() { return this.zoom; }
    setZoom(value) { this.zoom = value; }
    removeLayer(layer) { this.layers.delete(layer); layer.removed = true; return this; }
    hasLayer(layer) { return this.layers.has(layer); }
  }
  const L = {
    tileLayer(url, options) { return new Layer(url, options, true); },
    circleMarker() { return new Layer('', {}, false); }
  };

  const events = new Map();
  const store = new Map(stored || []);
  let fetcher = async () => { throw new Error('no fetch response installed'); };
  const fetchUrls = [];
  let pollCheck;
  const mapview = {
    map: null,
    ensure() { if (!this.map) this.map = new FakeMap(); return this.map; },
    invalidate() {}, zoomBy() {}, recenter() {},
    clearProjection() {}, clearMotion() {}, drawProjection() {}
  };
  let nearest = [{ site: 'KAAA', lat: 35, lon: -97, distKm: 20 }, { site: 'KCCC', lat: 36, lon: -98, distKm: 120 }];

  const WX = {
    $: element,
    state: { lat: 35, lon: -97 },
    data: { capHit: false },
    alerts: { activeFeatures: [] },
    location: { picking: false, cancelPicking() {} },
    geo: { movedBy() { return {}; }, distanceKm() { return 0; }, bearing() { return 0; }, motion() { return {}; } },
    mapview,
    store: {
      get(key, fallback) { return store.has(key) ? store.get(key) : fallback; },
      set(key, value) { store.set(key, value); }, del(key) { store.delete(key); },
      typed(key, accept, fallback) { return fallback; },
      // core.js: strict, so the string "true" is not true (§5.7a).
      bool(key, fallback) { const v = store.get(key); return v === true || v === false ? v : fallback; },
      pick(key, allowed, fallback) { return fallback; },
      int(key, min, max, fallback) { return fallback; }
    },
    nexrad: { iemId(value) { return String(value).replace(/^K/, ''); }, nearest() { return nearest; } },
    Poller(fn) {
      pollCheck = fn;
      return { running: false, stop() { this.running = false; }, start() { this.running = true; },
        runNow() {}, retune() {} };
    },
    hasLocation() { return true; },
    measuredTileBytes() { return null; },
    sun: { times() { return {}; }, isDark() { return false; } },
    fmtAge(value) { return Math.round(value) + 's'; },
    fmtBytes(value) { return value + ' B'; },
    timeOf(value) { return 'T' + String(value); },
    on(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); },
    emit(name, value) { for (const fn of (events.get(name) || []).slice()) fn(value); },
    async trackedFetch(url) { fetchUrls.push(url); return fetcher(url); },
    test: {}
  };

  vm.runInNewContext(source, {
    window: { WX, addEventListener() {} },
    document: { body: { classList: { toggle() {} } }, createElement: () => ({ textContent: '' }) },
    L, URL, Date, Math, Number, Object, Array, Set, Map, String, Promise, console,
    setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {}
  }, { filename: 'radar.js' });
  WX.radar.initUI();

  return {
    WX, elements, tileLayers, fetchUrls, store,
    el: element,
    setFetcher(next) { fetcher = next; },
    setNearest(next) { nearest = next; },
    poll() { return pollCheck(); },
    settle(layer) { layer.fire('tileload'); layer.fire('tileload'); layer.fire('load'); },
    hist() { return JSON.parse(JSON.stringify(WX.test.radarSiteHistory())); },
    visible() {
      const map = WX.mapview.map;
      return tileLayers.filter(layer => map && map.layers.has(layer) && layer.opacity > 0);
    }
  };
}

async function openSite(h, epoch) {
  await h.WX.radar.setProduct('site');
  h.setFetcher(() => site(epoch));
  const opening = h.WX.radar.openRadar();
  await until(() => h.tileLayers.length === 1, 'site tile layer was not created');
  h.settle(h.tileLayers[0]);
  await opening;
  assert.strictEqual(h.WX.radar.open, true);
}

// One automatic poll that finds a newer scan and draws it.
async function newerScan(h, epoch) {
  const before = h.tileLayers.length;
  h.setFetcher(() => site(epoch));
  const polling = h.poll();
  await until(() => h.tileLayers.length === before + 1, 'newer scan layer was not requested');
  h.settle(h.tileLayers[before]);
  assert.strictEqual(await polling, true);
}

function enable(h) {
  h.el('siteHistoryToggle').checked = true;
  h.el('siteHistoryToggle').onchange();
}

(async () => {
  const now = Math.floor(Date.now() / 1000);

  /* Markup matches the friend's spec ids. */
  for (const id of ['siteHistoryToggle', 'siteHistRow', 'siteHistPrevBtn', 'siteHistLabel',
    'siteHistNextBtn', 'siteHistLiveBtn']) {
    assert.ok(html.includes('id="' + id + '"'), 'index.html is missing #' + id);
  }

  /* Off by default: a newer scan replaces the old one exactly as before. */
  {
    const h = harness();
    assert.strictEqual(h.hist().keep, false);
    await openSite(h, now - 600);
    assert.strictEqual(h.el('siteHistRow').hidden, true, 'row shown while the feature is off');
    await newerScan(h, now - 300);
    assert.strictEqual(h.hist().count, 0);
    assert.ok(h.tileLayers[0].removed, 'old scan stayed on the map with the feature off');
  }

  /* On: scans are kept, held and invisible; stepping costs nothing. */
  {
    const h = harness();
    await openSite(h, now - 900);
    enable(h);
    assert.strictEqual(h.store.get('radarSiteHistory'), true, 'preference not persisted');
    assert.strictEqual(h.el('siteHistRow').hidden, false);
    assert.match(h.el('siteHistLabel').textContent, /^Live · scan/);
    assert.strictEqual(h.el('siteHistPrevBtn').disabled, true, 'nothing to step back to yet');

    await newerScan(h, now - 600);
    await newerScan(h, now - 300);
    assert.deepStrictEqual(h.hist().epochs, [now - 900, now - 600]);
    for (const kept of [h.tileLayers[0], h.tileLayers[1]]) {
      assert.strictEqual(kept.removed, false, 'kept scan left the map');
      assert.strictEqual(kept.opacity, 0, 'kept scan drawn under the live one');
      assert.strictEqual(kept.held, true, 'kept scan can still fetch the source\'s newest tiles');
      assert.strictEqual(kept.frozen, true, 'kept scan was only held: in-flight tiles could still land');
    }
    const live = h.tileLayers[2];
    assert.deepStrictEqual(h.visible(), [live]);
    assert.match(h.el('siteHistLabel').textContent, /2 earlier scans kept/);
    assert.match(h.el('costLoop').textContent, /2 kept scans · stepping free/);

    const requests = h.fetchUrls.length, layers = h.tileLayers.length;
    h.el('siteHistPrevBtn').onclick();
    assert.deepStrictEqual(h.visible(), [h.tileLayers[1]], 'step back did not show the newest kept scan');
    assert.strictEqual(h.hist().index, 1);
    assert.match(h.el('captionText').textContent, /T\d+ · KEPT SCAN, NOT LIVE/);
    assert.ok(h.el('captionText').textContent.includes('T' + (now - 600)), 'caption names the wrong scan time');
    assert.match(h.el('siteHistLabel').textContent, /Kept scan 2 of 2 .* NOT LIVE/);
    assert.match(h.el('frameAge').textContent, / back$/, 'age readout presented a kept scan as current');
    assert.match(h.el('radarMapStatus').textContent, /Kept scan, not live/);
    assert.strictEqual(h.el('siteHistLiveBtn').disabled, false);

    h.el('siteHistPrevBtn').onclick();
    assert.deepStrictEqual(h.visible(), [h.tileLayers[0]]);
    assert.strictEqual(h.el('siteHistPrevBtn').disabled, true, 'could step before the oldest kept scan');
    h.el('siteHistNextBtn').onclick();
    assert.deepStrictEqual(h.visible(), [h.tileLayers[1]]);
    assert.strictEqual(h.fetchUrls.length, requests, 'stepping made a request');
    assert.strictEqual(h.tileLayers.length, layers, 'stepping built a tile layer');

    /* The automatic poll must not replace or buy behind a viewed kept scan. */
    h.setFetcher(() => site(now - 60));
    assert.strictEqual(await h.poll(), true);
    assert.strictEqual(h.fetchUrls.length, requests, 'poll spent while a kept scan was viewed');
    assert.deepStrictEqual(h.visible(), [h.tileLayers[1]], 'poll replaced the kept scan on screen');

    /* Next past the newest kept scan is Live; Live button also returns. */
    h.el('siteHistNextBtn').onclick();
    assert.deepStrictEqual(h.visible(), [live]);
    assert.strictEqual(h.hist().index, null);
    assert.doesNotMatch(h.el('captionText').textContent, /KEPT/);
    h.el('siteHistPrevBtn').onclick();
    h.el('siteHistLiveBtn').onclick();
    assert.deepStrictEqual(h.visible(), [live]);
    assert.doesNotMatch(h.el('frameAge').textContent, /back/);

    /* Opacity follows the scan on screen. */
    h.el('siteHistPrevBtn').onclick();
    h.el('opacityRange').value = '40';
    h.el('opacityRange').oninput();
    assert.strictEqual(h.tileLayers[1].opacity, 0.4);
    assert.strictEqual(live.opacity, 0);

    /* Moving the map drops every kept scan and brings Live back. */
    h.WX.emit('map:viewchange');
    assert.strictEqual(h.hist().count, 0);
    assert.ok(h.tileLayers[0].removed && h.tileLayers[1].removed, 'kept scans survived a map move');
    assert.deepStrictEqual(h.visible(), [live], 'map move left no live scan on screen');
    assert.strictEqual(live.removed, false);
    assert.match(h.el('siteHistLabel').textContent, /cleared because the map moved/);
    assert.doesNotMatch(h.el('captionText').textContent, /KEPT/);
  }

  /* A poll already in flight when the user steps back never takes the view. */
  {
    // Stepped back while the scan-time request is out: nothing is bought.
    const h = harness([['radarSiteHistory', true]]);
    await openSite(h, now - 600);
    await newerScan(h, now - 300);
    let answer;
    h.setFetcher(() => new Promise(resolve => { answer = resolve; }));
    const polling = h.poll();
    await until(() => typeof answer === 'function', 'poll did not ask for the scan time');
    h.el('siteHistPrevBtn').onclick();
    answer(site(now - 60));
    assert.strictEqual(await polling, true);
    assert.strictEqual(h.tileLayers.length, 2, 'poll bought a scan behind a kept scan chosen mid-request');
    assert.strictEqual(h.hist().index, 0, 'poll moved the view off the kept scan');
    assert.deepStrictEqual(h.visible(), [h.tileLayers[0]]);

    /* summary() describes the kept scan on screen, not the live one. */
    const text = h.WX.radar.summary();
    assert.ok(text.includes('T' + (now - 600)), 'summary named the live scan time under a kept scan: ' + text);
    assert.match(text, /KEPT SCAN, NOT LIVE/);
    assert.match(text, /site KAAA/);
    h.el('siteHistLiveBtn').onclick();
    assert.doesNotMatch(h.WX.radar.summary(), /KEPT/);
  }
  {
    // Stepped back while the new scan's tiles load: the scan is still kept
    // and becomes Live behind it, but the kept scan stays on screen.
    const h = harness([['radarSiteHistory', true]]);
    await openSite(h, now - 600);
    await newerScan(h, now - 300);
    h.setFetcher(() => site(now - 60));
    const polling = h.poll();
    await until(() => h.tileLayers.length === 3, 'newer scan layer was not requested');
    h.el('siteHistPrevBtn').onclick();
    h.settle(h.tileLayers[2]);
    assert.strictEqual(await polling, true);
    assert.deepStrictEqual(h.hist().epochs, [now - 600, now - 300], 'the outgoing live scan was not kept');
    assert.strictEqual(h.hist().index, 0, 'the poll jumped the view to Live');
    assert.deepStrictEqual(h.visible(), [h.tileLayers[0]], 'the poll replaced the kept scan on screen');
    assert.ok(h.el('captionText').textContent.includes('T' + (now - 600)) &&
      /KEPT SCAN, NOT LIVE/.test(h.el('captionText').textContent), 'caption left the kept scan');
    h.el('siteHistLiveBtn').onclick();
    assert.deepStrictEqual(h.visible(), [h.tileLayers[2]], 'Live did not show the scan the poll drew');
  }

  /* Manual refresh while viewing a kept scan returns to Live first. */
  {
    const h = harness([['radarSiteHistory', true]]);
    assert.strictEqual(h.el('siteHistoryToggle').checked, true, 'stored preference not restored');
    await openSite(h, now - 600);
    await newerScan(h, now - 300);
    h.el('siteHistPrevBtn').onclick();
    h.setFetcher(() => site(now - 60));
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 3, 'refresh did not request the newest scan');
    h.settle(h.tileLayers[2]);
    await refresh;
    assert.deepStrictEqual(h.visible(), [h.tileLayers[2]]);
    assert.deepStrictEqual(h.hist().epochs, [now - 600, now - 300]);
    assert.strictEqual(h.hist().index, null);
  }

  /* Up to 30, oldest dropped. */
  {
    const h = harness([['radarSiteHistory', true]]);
    await openSite(h, now - 3000);
    for (let i = 1; i <= 32; i++) await newerScan(h, now - 3000 + i * 60);
    assert.strictEqual(h.hist().count, 30);
    assert.strictEqual(h.hist().max, 30);
    assert.strictEqual(h.hist().epochs[0], now - 3000 + 2 * 60, 'oldest scans were not the ones dropped');
    assert.ok(h.tileLayers[0].removed && h.tileLayers[1].removed, 'dropped scans left on the map');
    assert.strictEqual(h.tileLayers[2].removed, false);
  }

  /* Toggle off, product switch, site change and close all clear. */
  {
    const h = harness([['radarSiteHistory', true]]);
    await openSite(h, now - 600);
    await newerScan(h, now - 300);
    h.el('siteHistPrevBtn').onclick();
    h.el('siteHistoryToggle').checked = false;
    h.el('siteHistoryToggle').onchange();
    assert.strictEqual(h.store.get('radarSiteHistory'), false);
    assert.strictEqual(h.hist().count, 0);
    assert.ok(h.tileLayers[0].removed);
    assert.deepStrictEqual(h.visible(), [h.tileLayers[1]], 'toggle off left the kept scan, not live, on screen');
    assert.strictEqual(h.el('siteHistRow').hidden, true);
  }
  {
    const h = harness([['radarSiteHistory', true]]);
    await openSite(h, now - 600);
    await newerScan(h, now - 300);
    h.setFetcher(() => composite([now - 600, now - 300]));
    const switching = h.WX.radar.setProduct('refl');
    await until(() => h.tileLayers.length === 3, 'composite layer not requested');
    h.settle(h.tileLayers[2]);
    await switching;
    assert.strictEqual(h.hist().count, 0);
    assert.ok(h.tileLayers[0].removed && h.tileLayers[1].removed, 'site scans survived a product switch');
    assert.strictEqual(h.el('siteHistRow').hidden, true);
  }
  {
    const h = harness([['radarSiteHistory', true]]);
    await openSite(h, now - 600);
    await newerScan(h, now - 300);
    // The site picker moves to another radar: KAAA's scans are not its history.
    h.setFetcher(() => site(now - 120));
    h.el('siteSelect').value = 'KCCC';
    h.el('siteSelect').onchange({ target: { value: 'KCCC' } });
    await until(() => h.tileLayers.length === 3, 'picked site not requested');
    h.settle(h.tileLayers[2]);
    await until(() => h.hist().count === 0, 'site change kept the other site\'s scans');
    assert.ok(h.tileLayers[0].removed && h.tileLayers[1].removed);
  }
  {
    const h = harness([['radarSiteHistory', true]]);
    await openSite(h, now - 600);
    await newerScan(h, now - 300);
    h.WX.radar.closeRadar();
    assert.strictEqual(h.hist().count, 0);
    assert.ok(h.tileLayers.every(layer => layer.removed), 'closing radar left kept scans on the map');
  }

  /* §5.7a: a stored string is not a yes. */
  {
    const h = harness([['radarSiteHistory', 'true']]);
    assert.strictEqual(h.hist().keep, false);
  }

  console.log('PASS kept single-site scans: off by default, held layers, free stepping, poll ' +
    'ownership, 30-scan cap, view/product/site/close/toggle teardown, strict preference');
})().catch(error => {
  console.error('FAIL ' + (error && error.stack || error));
  process.exitCode = 1;
});
