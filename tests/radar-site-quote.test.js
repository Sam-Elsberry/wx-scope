'use strict';

// #52: site/velocity quotes are priced at the SITE_VIEW_ZOOM destination whenever the next load will fit; runtime check.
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

(async () => {
  const h = harness();
  const map = h.WX.mapview.ensure();
  const cost = () => h.el('loadRadarBtn').textContent;
  const bytes = () => Number(/~(\d+) B tiles/.exec(cost())[1]);
  await h.WX.radar.setProduct('site');
  map.zoom = 12;
  h.WX.emit('metered', {});
  const z12 = bytes();
  map.zoom = 9;
  h.WX.emit('metered', {});
  assert.strictEqual(z12, bytes(), 'site quote at z12 is not priced at the z9 destination');
  map.zoom = 6;
  h.WX.emit('metered', {});
  assert.ok(bytes() <= z12 && bytes() > 0, 'zoomed-out quote must not be raised to z9');
  // The buttons price their targets at storm view regardless of current zoom.
  map.zoom = 12;
  h.WX.emit('metered', {});
  const siteTitle = h.el('prodSiteBtn').title, velTitle = h.el('prodVelBtn').title;
  assert.ok(/up to ~\d+ B tiles/.test(siteTitle) && /up to ~\d+ B tiles/.test(velTitle), 'product buttons carry no price');
  map.zoom = 9;
  h.WX.emit('metered', {});
  assert.strictEqual(h.el('prodSiteBtn').title, siteTitle, 'button price depends on live zoom');
  console.log('PASS site/velocity quotes price the destination zoom (#52)');
})().catch(e => { console.error('FAIL ' + e.message); process.exitCode = 1; });
