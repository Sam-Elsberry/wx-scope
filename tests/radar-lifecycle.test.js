'use strict';

// Browser-shaped radar regressions for D05/D06/D09/D10/D11. The fake Leaflet
// layer preserves the real event contract that matters here: individual
// tileload/tileerror events followed by aggregate load, including all-error
// loads. No upstream requests are made.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'radar.js'), 'utf8');

function headers(date, extra) {
  const values = Object.create(null);
  if (date != null) values.date = date;
  for (const [name, value] of Object.entries(extra || {})) values[String(name).toLowerCase()] = value;
  return { get(name) { return Object.prototype.hasOwnProperty.call(values, String(name).toLowerCase())
    ? values[String(name).toLowerCase()] : null; } };
}

function response(body, options) {
  const opts = options || {};
  return {
    ok: opts.ok !== false,
    status: opts.status == null ? 200 : opts.status,
    headers: headers(opts.exposeDate === false ? null : (opts.date || new Date().toUTCString()), opts.headers),
    async json() { return body; },
    async arrayBuffer() { return new ArrayBuffer(0); }
  };
}

function composite(times, exposeDate) {
  return response({
    host: 'https://tile.rainviewer.com',
    radar: { past: times.map(time => ({ time, path: '/v2/radar/' + time.toString(16) })) }
  }, { exposeDate });
}

// #38: single-site metadata comes through serve.py, which forwards IEM's own
// clock as X-Upstream-Date. Its plain Date is serve.py's (the device clock),
// so `exposeDate === false` models a response that carries only that one.
function site(epoch, exposeDate, date) {
  const clock = date || new Date().toUTCString();
  return response({ meta: { valid: new Date(epoch * 1000).toISOString() } }, {
    date: clock,
    headers: exposeDate === false ? {} : { 'X-Upstream-Date': clock }
  });
}

function satellite(epoch, options) {
  const opts = options || {};
  return response({}, {
    ok: opts.ok !== false,
    status: opts.status == null ? 200 : opts.status,
    exposeDate: opts.exposeDate,
    headers: { 'layer-time-actual': new Date(epoch * 1000).toISOString() }
  });
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function until(test, message) {
  for (let i = 0; i < 100; i++) {
    if (test()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(message);
}

function harness() {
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
    }
    on(name, fn) {
      if (!this.events.has(name)) this.events.set(name, []);
      this.events.get(name).push(fn);
      return this;
    }
    once(name, fn) {
      const wrapped = (...args) => { this.off(name, wrapped); fn(...args); };
      return this.on(name, wrapped);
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
      this.removed = false;
      map.layers.add(this);
      if (this.tile) {
        tileLayers.push(this);
        this.fire('loading');
      }
      return this;
    }
    setOpacity(value) { this.opacity = value; this.options.opacity = value; return this; }
    bindTooltip() { return this; }
    // mapgl.js's §5.10 hold: while held, the layer requests nothing (#22).
    holdTiles() { this.held = true; }
    releaseTiles() { this.held = false; }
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
  let fetcher = async () => { throw new Error('no fetch response installed'); };
  const fetchUrls = [];
  const pollers = [];
  let pollCheck;
  let timerSeq = 0;
  const timers = new Map();
  function setTimer(fn, ms) {
    const id = ++timerSeq;
    timers.set(id, { fn, ms: Number(ms) || 0 });
    return id;
  }
  function clearTimer(id) { timers.delete(id); }
  const mapview = {
    map: null,
    ensure() { if (!this.map) this.map = new FakeMap(); return this.map; },
    destroy() { this.map = null; },
    invalidate() {}, zoomBy() {}, recenter() {},
    clearProjection() {}, clearMotion() {}, drawProjection() {}
  };

  const WX = {
    $: element,
    state: { lat: 35, lon: -97 },
    data: { capHit: false },
    alerts: { activeFeatures: [] },
    location: { picking: false, cancelPicking() {} },
    geo: { movedBy() { return {}; }, distanceKm() { return 0; }, bearing() { return 0; }, motion() { return {}; } },
    mapview,
    store: {
      get(key, fallback) { return fallback; }, set() {}, del() {},
      typed(key, accept, fallback) { return fallback; },
      bool(key, fallback) { return fallback === true; },
      pick(key, allowed, fallback) { return fallback; },
      int(key, min, max, fallback) { return fallback; }
    },
    nexrad: {
      iemId(value) { return String(value).replace(/^K/, ''); },
      nearest(lat) {
        return lat < 40
          ? [{ site: 'KAAA', lat: 35, lon: -97, distKm: 20 }, { site: 'KCCC', lat: 36, lon: -98, distKm: 120 }]
          : [{ site: 'KBBB', lat: 41, lon: -75, distKm: 25 }, { site: 'KDDD', lat: 42, lon: -76, distKm: 140 }];
      }
    },
    Poller(fn) {
      pollCheck = fn;
      const poller = {
        running: false, fails: 0, intervalMs: 0, immediateRuns: 0,
        stop() { this.running = false; },
        start(ms) { this.running = true; this.intervalMs = ms; },
        runNow() { this.immediateRuns++; }, retune(ms) { this.intervalMs = ms; }
      };
      pollers.push(poller);
      return poller;
    },
    hasLocation() { return Number.isFinite(this.state.lat) && Number.isFinite(this.state.lon); },
    measuredTileBytes() { return null; },
    // core.js provides this; the satellite caption uses it to explain a
    // night-time visible-band scene.
    sun: { times() { return { state: 'day', sunrise: 1, sunset: 2, nextSunrise: 1, transit: 1 }; },
           isDark() { return false; } },
    fmtAge(value) { return Math.round(value) + 's'; },
    fmtBytes(value) { return value + ' B'; },
    timeOf(value) { return String(value); },
    on(name, fn) {
      if (!events.has(name)) events.set(name, []);
      events.get(name).push(fn);
    },
    emit(name, value) { for (const fn of (events.get(name) || []).slice()) fn(value); },
    async trackedFetch(url) { fetchUrls.push(url); return fetcher(url); },
    test: {}
  };

  const intervals = [];
  const clock = { offsetMs: 0 };
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(Date.now() + clock.offsetMs); }
    static now() { return Date.now() + clock.offsetMs; }
  }
  const windowObject = { WX, addEventListener() {} };
  vm.runInNewContext(source, {
    window: windowObject, document: { body: { classList: { toggle() {} } }, createElement: () => ({ textContent: '' }) },
    L, URL, Date: FakeDate, Math, Number, Object, Array, Set, Map, String, Promise, console,
    setTimeout: setTimer, clearTimeout: clearTimer, setInterval(fn) { intervals.push(fn); return 1; }, clearInterval() {}
  }, { filename: 'radar.js' });
  WX.radar.initUI();

  return {
    WX, elements, tileLayers, fetchUrls, pollers, intervals, clock,
    setFetcher(next) { fetcher = next; },
    poll() { return pollCheck(); },
    fireTimer(ms) {
      const entry = Array.from(timers.entries()).find(([, timer]) => timer.ms === ms);
      if (!entry) return false;
      timers.delete(entry[0]);
      entry[1].fn();
      return true;
    },
    timerCount(ms) {
      return Array.from(timers.values()).filter(timer => ms == null || timer.ms === ms).length;
    },
    settle(layer, successes, failures) {
      for (let i = 0; i < successes; i++) layer.fire('tileload');
      for (let i = 0; i < failures; i++) layer.fire('tileerror');
      layer.fire('load');
    },
    visibleTiles() {
      const map = WX.mapview.map;
      return tileLayers.filter(layer => map && map.layers.has(layer) && layer.opacity > 0);
    }
  };
}

async function openComposite(h, times) {
  h.setFetcher(() => composite(times));
  const opening = h.WX.radar.openRadar();
  await until(() => h.tileLayers.length === 1, 'composite tile layer was not created');
  h.settle(h.tileLayers[0], 2, 0);
  await opening;
  assert.strictEqual(h.WX.radar.open, true);
}

async function openSite(h, epoch) {
  await h.WX.radar.setProduct('site');
  h.setFetcher(() => site(epoch));
  const opening = h.WX.radar.openRadar();
  await until(() => h.tileLayers.length === 1, 'site tile layer was not created');
  h.settle(h.tileLayers[0], 2, 0);
  await opening;
  assert.strictEqual(h.WX.radar.open, true);
}

async function openSatellite(h, epoch, product) {
  await h.WX.radar.setProduct(product || 'sat');
  h.setFetcher(() => satellite(epoch));
  const opening = h.WX.radar.openRadar();
  await until(() => h.tileLayers.length === 1, 'satellite tile layer was not created');
  h.settle(h.tileLayers[0], 2, 0);
  await opening;
  assert.strictEqual(h.WX.radar.open, true);
}

(async () => {
  const now = Math.floor(Date.now() / 1000);

  /* Q08: cap pauses retain checkbox intent, and edits cannot restart paid work. */
  {
    const h = harness();
    await openComposite(h, [now - 600, now - 300]);
    const toggle = h.elements.get('radarAutoToggle');
    toggle.checked = true;
    toggle.onchange();
    const poller = h.pollers[0];
    assert.strictEqual(poller.running, true);
    const immediateRuns = poller.immediateRuns;
    const requests = h.fetchUrls.length;
    h.WX.data.capHit = true;
    h.WX.radar.stopPolling({ preserveIntent: true });
    assert.strictEqual(toggle.checked, true);
    assert.strictEqual(poller.running, false);
    assert.match(h.elements.get('radarPollNote').textContent, /paused until the cap clears/);
    assert.strictEqual(h.WX.radar.resumePolling(), false);
    assert.strictEqual(toggle.checked, true);
    h.elements.get('radarAutoInterval').value = '120';
    h.elements.get('radarAutoInterval').onchange();
    assert.strictEqual(poller.running, false);
    assert.strictEqual(poller.immediateRuns, immediateRuns);
    await h.poll();
    assert.strictEqual(h.fetchUrls.length, requests, 'a queued imagery poll spent through the cap');
    toggle.checked = false;
    toggle.onchange();
    assert.doesNotMatch(h.elements.get('radarPollNote').textContent, /paused/);
    toggle.checked = true;
    toggle.onchange();
    assert.strictEqual(toggle.checked, true);
    assert.strictEqual(poller.running, false);
    assert.strictEqual(poller.immediateRuns, immediateRuns);
    h.WX.data.capHit = false;
    assert.strictEqual(h.WX.radar.resumePolling(), true);
    assert.strictEqual(poller.intervalMs, 120000);
    assert.strictEqual(poller.immediateRuns, immediateRuns + 1);
    h.WX.radar.stopPolling();
    assert.strictEqual(toggle.checked, false);
    assert.strictEqual(poller.running, false);
  }

  /* H03/Q15: initial opening immediately replaces an old GOES-only caption,
     supports a truthful slow state, and cancellation cannot resurrect radar. */
  {
    const h = harness();
    const metadata = deferred();
    h.elements.get('captionText').textContent = 'radar off · GOES-East overlay';
    h.setFetcher(() => metadata.promise);
    const opening = h.WX.radar.openRadar();
    assert.match(h.elements.get('captionText').textContent, /^loading reflectivity/);
    assert.match(h.elements.get('radarStateTag').textContent, /loading/);
    assert.strictEqual(h.elements.get('radarCancelBtn').hidden, false);
    assert.strictEqual(h.fireTimer(8000), true);
    assert.match(h.elements.get('radarMapStatus').textContent, /still waiting/);
    h.WX.radar.cancel();
    metadata.resolve(composite([now - 600]));
    await opening;
    assert.strictEqual(h.WX.radar.open, false);
    assert.strictEqual(h.tileLayers.length, 0, 'cancelled open created an obsolete tile layer');
    assert.strictEqual(h.elements.get('radarToggleBtn').disabled, false);
  }

  /* I01: repeated manual refreshes share one flight, and shared-button busy
     ownership cannot be released by a satellite repaint or completion. */
  {
    const h = harness();
    await openComposite(h, [now - 600]);
    const metadata = deferred();
    h.setFetcher(() => metadata.promise);
    const first = h.WX.radar.refreshFrame();
    const second = h.WX.radar.refreshFrame();
    assert.strictEqual(first, second);
    h.WX.goes = { open: true, loading: false, estimate() { return { bytes: 0 }; } };
    h.WX.radar.renderRefreshState();
    assert.strictEqual(h.elements.get('refreshBtn').disabled, true);
    await until(() => h.fetchUrls.length === 2, 'joined radar metadata did not start');
    metadata.resolve(composite([now - 600, now - 300]));
    await until(() => h.tileLayers.length === 2, 'joined radar candidate did not start');
    h.WX.goes.loading = true;
    h.settle(h.tileLayers[1], 2, 0);
    await Promise.all([first, second]);
    assert.strictEqual(h.fetchUrls.length, 2);
    assert.strictEqual(h.tileLayers.length, 2);
    assert.strictEqual(h.elements.get('refreshBtn').disabled, true,
      'radar completion released the shared button while GOES remained busy');
    h.WX.goes.loading = false;
    h.WX.radar.renderRefreshState();
    assert.strictEqual(h.elements.get('refreshBtn').disabled, false);
  }

  /* #54: a background poll fired while a refresh/switch/reload owns the load
     generation must do nothing (no fetch, no newGen stealing the load). */
  {
    const h = harness();
    await openComposite(h, [now - 600]);
    const metadata = deferred();
    h.setFetcher(() => metadata.promise);
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.fetchUrls.length === 2, 'refresh metadata did not start');
    const before = h.fetchUrls.length;
    const polled = h.poll();
    assert.strictEqual(await Promise.race([polled, new Promise(r => setTimeout(() => r('hung'), 100))]), true,
      'the poll took the load generation mid-refresh');
    assert.strictEqual(h.fetchUrls.length, before, 'a poll ran while a refresh was in flight');
    metadata.resolve(composite([now - 600, now - 300]));
    await until(() => h.tileLayers.length === 2, 'refresh candidate did not start after the skipped poll');
    h.settle(h.tileLayers[1], 2, 0);
    await refresh;
    assert.strictEqual(h.WX.radar.open, true);
  }

  /* I01 source adapter: the entire location-specific sequence is shared,
     in addition to coalescing individual HEAD requests. */
  {
    const h = harness();
    h.setFetcher(() => satellite(now - 1800));
    const first = h.WX.goesSource.latest('satir', 'east');
    const second = h.WX.goesSource.latest('satir', 'east');
    assert.strictEqual(first, second);
    await Promise.all([first, second]);
    assert.strictEqual(h.fetchUrls.length, 2, 'identical GOES metadata repeated a probe sequence');
  }

  /* Q15: cancellation stops the metadata probe chain once no consumer needs
     it, while abandoning one shared owner must not cancel another's result. */
  {
    const h = harness();
    const pending = deferred();
    let current = true;
    h.setFetcher(() => pending.promise);
    const loading = h.WX.goesSource.latest('satir', 'east', () => current);
    current = false;
    const rejected = assert.rejects(loading, /Satellite request cancelled/);
    pending.resolve(satellite(now - 1800));
    await rejected;
    assert.strictEqual(h.fetchUrls.length, 1,
      'abandoned GOES metadata bought another probe after the in-flight HEAD');
  }
  {
    const h = harness();
    const pending = deferred();
    let firstCurrent = true;
    h.setFetcher(url => url.includes('/default/default/') ? pending.promise : satellite(now - 1800));
    const first = h.WX.goesSource.latest('satir', 'east', () => firstCurrent);
    const second = h.WX.goesSource.latest('satir', 'east', () => true);
    firstCurrent = false;
    pending.resolve(satellite(now - 1800));
    const metadata = await second;
    await first;
    assert.strictEqual(metadata.latest, now - 1800);
    assert.strictEqual(h.fetchUrls.length, 2,
      'a remaining GOES metadata consumer did not finish its shared probe');
  }

  /* Q14: preview costs nothing, identifies uncached price, and Latest returns
     to the newest known image without a hidden metadata refresh. */
  {
    const h = harness();
    await openComposite(h, [now - 1200, now - 600]);
    const fetched = h.fetchUrls.length;
    h.elements.get('histSlider').oninput({ target: { value: '0' } });
    assert.strictEqual(h.tileLayers.length, 1);
    assert.strictEqual(h.fetchUrls.length, fetched);
    assert.match(h.elements.get('histTime').textContent, /Preview.*download ~/);
    h.WX.radar.stepFrame(-1);
    await until(() => h.tileLayers.length === 2, 'history tile did not load');
    h.settle(h.tileLayers[1], 2, 0);
    await until(() => /History/.test(h.elements.get('historyState').textContent), 'history status did not commit');
    assert.match(h.elements.get('radarMapStatus').textContent, /History/);
    assert.match(h.elements.get('histSlider')['aria-valuetext'], /History/);
    await h.WX.radar.latestFrame();
    assert.match(h.elements.get('historyState').textContent, /^Latest$/);
    assert.strictEqual(h.tileLayers.length, 2);
    assert.strictEqual(h.fetchUrls.length, fetched);
    assert.match(h.elements.get('loopRange').textContent, /Loop/);
    assert.match(h.elements.get('frameCacheHelp').textContent, /cached, free/);
  }

  /* D05 — without IEM's forwarded clock, single-site imagery is refused. The
     response's own Date is the local server's clock and must not stand in. */
  {
    const h = harness();
    await h.WX.radar.setProduct('site');
    h.setFetcher(() => site(now - 120, false));
    await h.WX.radar.openRadar();
    assert.strictEqual(h.tileLayers.length, 0,
      'single-site tiles were requested with no forwarded source clock');
    assert.match(h.elements.get('layerAbout').textContent, /freshness limit cannot be verified/i);
  }

  /* #38 — a verified forwarded clock draws single-site imagery, measured
     against IEM's clock rather than the device's. */
  {
    const h = harness();
    await h.WX.radar.setProduct('site');
    // The device runs an hour fast. Against its own clock this 10-minute-old
    // scan would read 70 minutes old and be refused.
    const iemNow = new Date(Date.now() - 3600 * 1000);
    h.setFetcher(() => site(Math.floor(iemNow.getTime() / 1000) - 600, true, iemNow.toUTCString()));
    const opening = h.WX.radar.openRadar();
    await until(() => h.tileLayers.length === 1, 'a forwarded source clock did not draw single-site imagery');
    assert.ok(h.fetchUrls.every(url => /^iem\/ridge\/[A-Z]{3}\/N0B_0\.json$/.test(url)),
      'single-site metadata went somewhere other than the same-origin pass-through: ' + h.fetchUrls.join(', '));
    h.settle(h.tileLayers[0], 2, 0);
    await opening;
    assert.strictEqual(h.WX.radar.open, true);
    assert.strictEqual(h.visibleTiles().length, 1, 'the verified single-site scan was not drawn');
    assert.match(h.tileLayers[0]._url, /^https:\/\/mesonet\.agron\.iastate\.edu\/cache\/tile\.py\//,
      'single-site tiles no longer come straight from IEM');
    assert.doesNotMatch(h.elements.get('radarMapStatus').textContent, /unverified/,
      'a forwarded IEM clock was not treated as verified');
  }

  /* D06 — composite all-error retains verified imagery; partial is explicit. */
  {
    const h = harness();
    await openComposite(h, [now - 600]);
    const verified = h.visibleTiles()[0];
    // The current generation has rolled out of the new metadata array, so
    // frameIdx no longer identifies the verified layer while this loads.
    h.setFetcher(() => composite([now - 300]));
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'replacement composite was not requested');
    h.settle(h.tileLayers[1], 0, 3);
    await refresh;
    assert.strictEqual(h.visibleTiles()[0], verified, 'all-error composite replaced the verified frame');
    assert.ok(h.tileLayers[1].removed, 'all-error composite layer was left on the map');
    assert.match(h.elements.get('frameAge').textContent, /TILES FAILED/);
    assert.match(h.elements.get('layerAbout').textContent, /not confirmed clear sky/i);
  }
  {
    const h = harness();
    await openComposite(h, [now - 600]);
    h.setFetcher(() => composite([now - 600, now - 300]));
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'partial composite was not requested');
    h.settle(h.tileLayers[1], 2, 1);
    await refresh;
    assert.strictEqual(h.visibleTiles()[0], h.tileLayers[1], 'usable partial composite did not commit');
    assert.match(h.elements.get('frameAge').textContent, /TILE GAPS/);
    assert.match(h.elements.get('layerAbout').textContent, /gaps are unknown/i);
  }
  {
    const h = harness();
    await openComposite(h, [now - 600]);
    const verified = h.visibleTiles()[0];
    h.setFetcher(() => composite([now - 600, now - 300]));
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'severely incomplete composite was not requested');
    h.settle(h.tileLayers[1], 1, 3);
    await refresh;
    assert.strictEqual(h.visibleTiles()[0], verified,
      'one successful tile allowed a mostly failed composite to replace verified imagery');
    assert.match(h.elements.get('layerAbout').textContent, /too few visible imagery tiles/i);
  }
  {
    const h = harness();
    await openComposite(h, [now - 300]);
    const active = h.visibleTiles()[0];
    active.fire('loading');
    h.settle(active, 0, 2);
    assert.match(h.elements.get('frameAge').textContent, /TILES FAILED/,
      'composite tile failures after a pan were not surfaced');
    active.fire('loading');
    h.settle(active, 2, 0);
    assert.doesNotMatch(h.elements.get('frameAge').textContent, /TILE/,
      'a later successful composite view did not clear degradation');
  }
  {
    const h = harness();
    await openComposite(h, [now - 600, now - 300]);
    // The composite key is RainViewer's published Universal Blue table, so it
    // is numbered in dBZ and its band edges sit at the table's jumps.
    assert.match(h.elements.get('legendTitle').textContent, /dBZ/);
    assert.deepStrictEqual(h.elements.get('legendTicks').children.map(t => t.textContent),
      ['0', '10', '20', '30', '40', '50', '60', '70']);
    const bar = h.elements.get('legendScale').style.background;
    for (const edge of ['#88ddee 21.43%', '#ffee00 50%', '#ff4400 64.29%', '#ffaaff 78.57%', '#ffffff 92.86%']) {
      assert(bar.includes(edge), 'composite key is missing the published band edge ' + edge);
    }
    const slider = h.elements.get('histSlider');
    slider.value = '0';
    slider.onchange({ target: slider });
    await until(() => h.tileLayers.length === 2, 'scrubbed composite was not requested');
    h.settle(h.tileLayers[1], 0, 2);
    await until(() => /TILES FAILED/.test(h.elements.get('frameAge').textContent),
      'failed scrub did not report tile failure');
    assert.strictEqual(slider.value, 1, 'failed scrub left the timeline naming the rejected frame');
    assert.strictEqual(h.elements.get('histTime').textContent, String(now - 300));
  }

  /* D06 — site all-error retains verified imagery; partial is explicit. */
  {
    const h = harness();
    await openSite(h, now - 300);
    // #25: the single-site key is IEM's own N0B ramp, numbered in dBZ.
    assert.match(h.elements.get('legendTitle').textContent, /dBZ/);
    assert.strictEqual(h.elements.get('legendTicks').hidden, false, 'dBZ ticks hidden on the site key');
    assert.deepStrictEqual(h.elements.get('legendTicks').children.map(t => t.textContent),
      ['0', '20', '40', '60', '80']);
    assert.strictEqual(h.elements.get('legendEnds').hidden, true, 'word ends shown beside dBZ ticks');
    const verified = h.visibleTiles()[0];
    h.setFetcher(() => site(now - 120));
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'replacement site layer was not requested');
    h.settle(h.tileLayers[1], 0, 2);
    await refresh;
    assert.strictEqual(h.visibleTiles()[0], verified, 'all-error site layer replaced verified imagery');
    assert.ok(h.tileLayers[1].removed, 'all-error site layer was left on the map');
    assert.match(h.elements.get('frameAge').textContent, /TILES FAILED/);
  }
  {
    const h = harness();
    await openSite(h, now - 300);
    h.setFetcher(() => site(now - 120));
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'partial site layer was not requested');
    h.settle(h.tileLayers[1], 1, 1);
    await refresh;
    assert.strictEqual(h.visibleTiles()[0], h.tileLayers[1], 'usable partial site layer did not commit');
    assert.ok(h.tileLayers[0].removed, 'partial site commit left the old product stacked');
    assert.match(h.elements.get('frameAge').textContent, /TILE GAPS/);
  }
  {
    const h = harness();
    await openSite(h, now - 300);
    const verified = h.visibleTiles()[0];
    h.setFetcher(() => site(now - 120));
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'severely incomplete site layer was not requested');
    h.settle(h.tileLayers[1], 1, 3);
    await refresh;
    assert.strictEqual(h.visibleTiles()[0], verified,
      'one successful tile allowed a mostly failed site layer to replace verified imagery');
    assert.match(h.elements.get('layerAbout').textContent, /too few visible imagery tiles/i);
  }
  {
    const h = harness();
    await openSite(h, now - 300);
    const active = h.visibleTiles()[0];
    active.fire('loading');
    h.settle(active, 1, 2);
    assert.match(h.elements.get('frameAge').textContent, /TILES FAILED/,
      'site tile failures after a pan were not surfaced');
  }

  /* F04 — playback stops on every non-commit and never spends through a cap. */
  {
    const h = harness();
    await openComposite(h, [now - 900, now - 600, now - 300]);
    h.WX.radar.togglePlay();
    await until(() => h.tileLayers.length === 2, 'playback did not request its first history frame');
    h.settle(h.tileLayers[1], 0, 2);
    await until(() => h.elements.get('histPlayBtn')['aria-label'] === 'Play imagery loop',
      'failed playback frame did not pause the loop');
    assert.strictEqual(h.timerCount(620) + h.timerCount(1860), 0,
      'tile failure scheduled another playback attempt');
    assert.strictEqual(h.tileLayers.length, 2, 'tile failure endlessly retried the same paid frame');
  }
  {
    const h = harness();
    await openComposite(h, [now - 900, now - 600, now - 300]);
    h.WX.radar.togglePlay();
    await until(() => h.tileLayers.length === 2, 'timeout playback frame was not requested');
    assert.strictEqual(h.fireTimer(4000), true, 'pending frame had no readiness deadline');
    await until(() => h.elements.get('histPlayBtn')['aria-label'] === 'Play imagery loop',
      'timed-out playback frame did not pause the loop');
    assert.strictEqual(h.tileLayers.length, 2, 'timed-out frame was retried automatically');
    assert.match(h.elements.get('frameAge').textContent, /TILES FAILED/);
  }
  {
    const h = harness();
    await openComposite(h, [now - 900, now - 600, now - 300]);
    h.WX.radar.togglePlay();
    await until(() => h.tileLayers.length === 2, 'cap-crossing playback frame was not requested');
    h.WX.data.capHit = true;
    h.WX.emit('data:cap', { capMB: 1, scope: 'today' });
    assert.strictEqual(h.elements.get('histPlayBtn')['aria-label'], 'Play imagery loop',
      'data cap did not stop playback immediately');
    h.settle(h.tileLayers[1], 2, 0);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(h.timerCount(620) + h.timerCount(1860), 0,
      'playback continued after crossing the cap');
  }
  {
    const h = harness();
    await openComposite(h, [now - 900, now - 600, now - 300]);
    h.WX.data.capHit = true;
    h.WX.emit('data:cap', { capMB: 1, scope: 'today' });
    h.WX.radar.togglePlay(); // explicit authorization for one uncached frame
    await until(() => h.tileLayers.length === 2,
      'explicit Play at the cap did not authorize one uncached frame');
    h.settle(h.tileLayers[1], 2, 0);
    await until(() => h.timerCount(620) === 1, 'successful frame did not reach its dwell');
    h.fireTimer(620);
    await until(() => h.elements.get('histPlayBtn')['aria-label'] === 'Play imagery loop',
      'cap gate did not pause before the next uncached frame');
    assert.strictEqual(h.tileLayers.length, 2,
      'one explicit cap retry authorized more than one paid frame');
    assert.match(h.elements.get('radarFrameAnnounce').textContent, /data cap reached/i);
  }

  /* F16 — a poll generation never owns the manual refresh button. */
  {
    const h = harness();
    await openComposite(h, [now - 900]);
    const shared = deferred();
    h.setFetcher(() => shared.promise);
    const manual = h.WX.radar.refreshFrame();
    await until(() => h.fetchUrls.length === 2, 'manual-first refresh metadata did not start');
    const polling = h.poll();
    shared.resolve(composite([now - 600]));
    await until(() => h.tileLayers.length === 2, 'manual-first winner did not request replacement tiles');
    h.settle(h.tileLayers[1], 2, 0);
    await Promise.all([manual, polling]);
    assert.strictEqual(h.elements.get('refreshBtn').disabled, false,
      'poll superseded a manual refresh and left its button disabled');
  }
  {
    const h = harness();
    await openComposite(h, [now - 900]);
    const shared = deferred();
    h.setFetcher(() => shared.promise);
    const polling = h.poll();
    await until(() => h.fetchUrls.length === 2, 'poll-first metadata did not start');
    const manual = h.WX.radar.refreshFrame();
    shared.resolve(composite([now - 600]));
    await until(() => h.tileLayers.length === 2, 'poll-first/manual-second winner did not request tiles');
    h.settle(h.tileLayers[1], 2, 0);
    await Promise.all([polling, manual]);
    assert.strictEqual(h.elements.get('refreshBtn').disabled, false,
      'manual refresh did not release its button after superseding a poll');
  }

  /* F17 — a verified same-epoch answer clears an outage completely. */
  {
    const h = harness();
    await openSite(h, now - 300);
    h.setFetcher(() => Promise.reject(new Error('network down')));
    assert.strictEqual(await h.poll(), false, 'site outage did not report failure');
    assert.match(h.WX.radar.summary(), /UNCONFIRMED/);
    assert.match(h.elements.get('layerAbout').textContent, /could not reach/i);
    h.setFetcher(() => site(now - 300));
    assert.strictEqual(await h.poll(), true, 'same-epoch recovery did not report success');
    assert.doesNotMatch(h.WX.radar.summary(), /UNCONFIRMED|source unreachable/i);
    assert.doesNotMatch(h.elements.get('captionText').textContent, /UNCONFIRMED/i);
    assert.doesNotMatch(h.elements.get('frameAge').textContent, /unconfirmed/i);
    assert.match(h.elements.get('layerAbout').textContent, /Single-site, not a composite/i);
    assert.doesNotMatch(h.elements.get('layerAbout').textContent, /could not reach/i);
  }

  /* #53 — closing radar drops the unconfirmed flag; a later composite reopen is clean. */
  {
    const h = harness();
    await openSite(h, now - 300);
    h.setFetcher(() => Promise.reject(new Error('network down')));
    assert.strictEqual(await h.poll(), false, 'site outage did not report failure');
    assert.match(h.WX.radar.summary(), /UNCONFIRMED/);
    h.WX.radar.closeRadar();
    assert.strictEqual(h.WX.radar.open, false);
    await h.WX.radar.setProduct('refl');
    h.setFetcher(() => composite([now - 600, now - 300]));
    const reopening = h.WX.radar.openRadar();
    await until(() => h.tileLayers.length === 2, 'composite tile layer was not created on reopen');
    h.settle(h.tileLayers[1], 2, 0);
    await reopening;
    assert.strictEqual(h.WX.radar.open, true);
    assert.doesNotMatch(h.WX.radar.summary(), /UNCONFIRMED|source unreachable/i);
    assert.doesNotMatch(h.elements.get('captionText').textContent, /unconfirmed/i);
    assert.doesNotMatch(h.elements.get('radarRefreshBtn').textContent, /Retry/);
  }

  /* D09 — changing location while metadata is pending cannot commit old site. */
  {
    const h = harness();
    await h.WX.radar.setProduct('site');
    const aaa = deferred(), bbb = deferred();
    h.setFetcher(url => url.includes('/AAA/') ? aaa.promise : bbb.promise);
    const opening = h.WX.radar.openRadar();
    await until(() => h.fetchUrls.some(url => url.includes('/AAA/')), 'old-site metadata did not start');
    h.WX.state.lat = 41;
    h.WX.state.lon = -75;
    h.WX.emit('location');
    aaa.resolve(site(now - 180));
    await until(() => h.fetchUrls.some(url => url.includes('/BBB/')), 'new location did not restart site selection');
    bbb.resolve(site(now - 120));
    await until(() => h.tileLayers.length === 1, 'new-site tile layer was not created');
    h.settle(h.tileLayers[0], 2, 0);
    await opening;
    assert.match(h.tileLayers[0]._url, /ridge::BBB-N0B/);
    assert.match(h.WX.radar.summary(), /site KBBB/);
    assert.ok(!h.tileLayers.some(layer => /ridge::AAA-N0B/.test(layer._url)),
      'old-location radar tiles were allowed to start after ownership changed');
  }

  /* D10 — a poll after a manual choice cannot supersede that transaction. */
  {
    const h = harness();
    await openSite(h, now - 300);
    const bbb = deferred();
    h.setFetcher(url => url.includes('/BBB/') ? bbb.promise : site(now - 240));
    const select = h.elements.get('siteSelect');
    // Expose KBBB as a manual candidate in this browser harness.
    h.WX.nexrad.nearest = () => [
      { site: 'KAAA', lat: 35, lon: -97, distKm: 20 },
      { site: 'KBBB', lat: 36, lon: -96, distKm: 80 }
    ];
    select.value = 'KBBB';
    select.onchange({ target: select });
    await until(() => h.fetchUrls.some(url => url.includes('/BBB/')), 'manual-site metadata did not start');
    const requests = h.fetchUrls.length;
    assert.strictEqual(await h.poll(), true, 'poll reported failure while a manual transition owned the load');
    assert.strictEqual(h.fetchUrls.length, requests, 'poll superseded the manual transition with another request');
    bbb.resolve(site(now - 120));
    await until(() => h.tileLayers.length === 2, 'manual-site tile layer was not created');
    h.settle(h.tileLayers[1], 2, 0);
    await until(() => /site KBBB/.test(h.WX.radar.summary() || ''), 'manual site did not commit');
    assert.strictEqual(select.value, 'KBBB');
    assert.strictEqual(h.visibleTiles()[0], h.tileLayers[1]);
  }

  // Response clocks are request-owned. A poll invalidated by a subsequent
  // manual choice may finish while the verified old image is still visible;
  // its wildly different Date must not change that image's stated age.
  {
    const h = harness();
    await openSite(h, now - 300);
    const baselineSkew = h.WX.test.radarCommittedClockSkew();
    const stalePoll = deferred(), manual = deferred();
    h.WX.nexrad.nearest = () => [
      { site: 'KAAA', lat: 35, lon: -97, distKm: 20 },
      { site: 'KBBB', lat: 36, lon: -96, distKm: 80 }
    ];
    h.setFetcher(url => url.includes('/AAA/') ? stalePoll.promise : manual.promise);
    const polling = h.poll();
    await until(() => h.fetchUrls.filter(url => url.includes('/AAA/')).length === 2,
      'stale poll metadata did not start');
    const select = h.elements.get('siteSelect');
    select.value = 'KBBB';
    select.onchange({ target: select });
    stalePoll.resolve(site(now - 240, true, new Date(Date.now() - 3600 * 1000).toUTCString()));
    await polling;
    await until(() => h.fetchUrls.some(url => url.includes('/BBB/')), 'manual request did not follow stale poll');
    assert.strictEqual(h.WX.test.radarCommittedClockSkew(), baselineSkew,
      'a stale response clobbered the clock provenance of committed imagery');
    manual.resolve(site(now - 120));
    await until(() => h.tileLayers.length === 2, 'manual replacement layer was not created');
    h.settle(h.tileLayers[1], 2, 0);
    await until(() => /site KBBB/.test(h.WX.radar.summary() || ''), 'manual replacement did not commit');
  }

  /* J07 — cancelling a manual site change puts the picker back on the site
     still drawn, and a later refresh keeps that site. */
  {
    const h = harness();
    await openSite(h, now - 300);
    const bbb = deferred();
    h.WX.nexrad.nearest = () => [
      { site: 'KAAA', lat: 35, lon: -97, distKm: 20 },
      { site: 'KBBB', lat: 36, lon: -96, distKm: 80 }
    ];
    h.setFetcher(url => url.includes('/BBB/') ? bbb.promise : site(now - 240));
    const select = h.elements.get('siteSelect');
    select.value = 'KBBB';
    select.onchange({ target: select });
    await until(() => h.fetchUrls.some(url => url.includes('/BBB/')), 'manual-site metadata did not start');
    assert.strictEqual(h.elements.get('radarCancelBtn').hidden, false);
    h.WX.radar.cancel();
    assert.strictEqual(select.value, 'KAAA', 'cancel left the picker naming a site that is not drawn');
    assert.doesNotMatch(h.elements.get('layerAbout').textContent, /Loading manually selected/,
      'cancel left the explanation describing the abandoned site load');
    bbb.resolve(site(now - 120));
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(h.tileLayers.length, 1, 'a cancelled site change still requested tiles');
    h.setFetcher(() => site(now - 60));
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'refresh after cancel did not request tiles');
    assert.match(h.tileLayers[1]._url, /ridge::AAA-N0B/, 'refresh after cancel switched to the abandoned site');
    h.settle(h.tileLayers[1], 2, 0);
    await refresh;
    assert.match(h.WX.radar.summary(), /site KAAA/);
  }

  /* J09 — a refresh failure keeps its HTTP diagnostic behind Details beside
     Retry, and a later success clears it. */
  {
    const h = harness();
    await openComposite(h, [now - 600]);
    h.setFetcher(() => response({}, { ok: false, status: 503 }));
    await h.WX.radar.refreshFrame();
    assert.doesNotMatch(h.elements.get('layerAbout').textContent, /HTTP 503/,
      'raw diagnostic was left inline in the layer explanation');
    assert.match(h.elements.get('layerAbout').textContent, /Could not refresh radar/);
    assert.strictEqual(h.elements.get('radarFailureDetails').hidden, false);
    assert.strictEqual(h.elements.get('radarFailureDetailText').textContent, 'HTTP 503');
    assert.strictEqual(h.elements.get('radarFailureText').textContent, 'Could not refresh radar.');
    assert.strictEqual(h.elements.get('radarFailureText').hidden, false);
    assert.strictEqual(h.elements.get('radarRefreshBtn').textContent, 'Retry radar');
    h.setFetcher(() => composite([now - 600, now - 300]));
    const retry = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'retry did not request tiles');
    h.settle(h.tileLayers[1], 2, 0);
    await retry;
    assert.strictEqual(h.elements.get('radarFailureDetails').hidden, true, 'a successful retry kept stale diagnostics');
    assert.strictEqual(h.elements.get('radarFailureDetailText').textContent, '');
    assert.strictEqual(h.elements.get('radarFailureText').hidden, true, 'a successful retry kept the failure line');
  }

  /* D11 — a view change cancels, rather than reveals, an unready replacement. */
  {
    const h = harness();
    await openComposite(h, [now - 600]);
    const verified = h.visibleTiles()[0];
    h.setFetcher(() => composite([now - 300]));
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'pending frame was not created');
    const pending = h.tileLayers[1];
    h.WX.emit('map:viewchange');
    assert.ok(pending.removed, 'view change did not discard the old-view pending layer');
    h.settle(pending, 2, 0);
    await refresh;
    assert.strictEqual(h.tileLayers.length, 2, 'showFrame recreated an unverified replacement after the view changed');
    assert.strictEqual(h.visibleTiles()[0], verified, 'view change hid the verified current frame');
    assert.strictEqual(verified.opacity, 0.65);
    h.WX.emit('timezone');
    assert.match(h.elements.get('captionText').textContent, new RegExp(String(now - 600)));
    assert.doesNotMatch(h.elements.get('captionText').textContent, new RegExp(String(now - 300)),
      'timezone rerender relabelled retained imagery as the unloaded replacement');
    const opacity = h.elements.get('opacityRange');
    opacity.value = '70';
    opacity.oninput();
    assert.strictEqual(verified.opacity, 0.7,
      'opacity rerender hid the retained frame using the replacement metadata index');
  }

  /* #41 — a frame built while the view-spend gate is up joins the hold, reads
     as paused rather than failed, and loads normally once the view is bought. */
  {
    const h = harness();
    await openComposite(h, [now - 600]);
    const verified = h.visibleTiles()[0];
    // The viewspend.js contract radar relies on: `holding`, and adopt() holding
    // a layer built under the gate. The gate itself is tested in view-spend.test.js.
    const gate = {
      holding: true, adopted: [],
      adopt(layer) { if (this.holding) { layer.holdTiles(); this.adopted.push(layer); } }
    };
    h.WX.viewspend = gate;
    h.setFetcher(() => composite([now - 300]));
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'the new frame layer was not created');
    const pending = h.tileLayers[1];
    assert.strictEqual(pending.held, true, 'a frame built under the gate requested the gated view');
    assert.deepStrictEqual(gate.adopted, [pending], 'the new frame was not handed to the gate');

    // Far past the tile wait: a held frame has asked for nothing, so its wait
    // is paused, not timed out.
    assert.strictEqual(h.timerCount(4000), 0, 'a held frame\'s tile wait was counting down');
    for (let i = 0; i < 20; i++) assert.ok(h.fireTimer(250), 'a held wait stopped rechecking the hold');
    assert.strictEqual(h.elements.get('radarFailureText').textContent, '',
      'a frame paused by the gate was reported as failed imagery');
    assert.match(h.elements.get('radarStateTag').textContent, /paused/,
      'the switch said loading while the gate held the frame');
    assert.match(h.elements.get('radarMapStatus').textContent, /paused for this view/,
      'the strip did not say the frame is paused for this view');
    assert.strictEqual(h.visibleTiles()[0], verified, 'the gate hid the verified frame');

    // The view is bought: the frame gets the full tile wait from here.
    gate.holding = false;
    pending.releaseTiles();
    assert.ok(h.fireTimer(250), 'setup: the held recheck was not armed');
    assert.strictEqual(h.timerCount(4000), 1, 'release did not restart the full tile wait');
    h.settle(pending, 2, 0);
    await refresh;
    assert.strictEqual(h.visibleTiles()[0], pending, 'the released frame never committed');
    assert.strictEqual(h.elements.get('radarFailureText').textContent, '');
    assert.doesNotMatch(h.elements.get('radarStateTag').textContent, /paused/);
    delete h.WX.viewspend;
  }

  /* F05/F21 — every raster shares z4 and satellite UI names stay truthful. */
  {
    const h = harness();
    await openComposite(h, [now - 600]);
    assert.strictEqual(h.tileLayers[0].options.minZoom, 4, 'composite raster still permits zoom 3');

    async function changeProduct(key, fetcher, label) {
      const before = h.tileLayers.length;
      h.setFetcher(fetcher);
      const changing = h.WX.radar.setProduct(key);
      await until(() => h.tileLayers.length === before + 1, label + ' tile layer was not created');
      const layer = h.tileLayers[h.tileLayers.length - 1];
      assert.strictEqual(layer.options.minZoom, 4, label + ' raster still permits zoom 3');
      h.settle(layer, 2, 0);
      await changing;
    }

    await changeProduct('site', () => site(now - 300), 'SITE');
    await changeProduct('vel', () => site(now - 240), 'velocity');
    await changeProduct('sat', () => satellite(now - 1800), 'visible satellite');
    for (const id of ['map', 'refreshBtn', 'histPrevBtn', 'histPlayBtn', 'histNextBtn', 'histSlider']) {
      assert.doesNotMatch(String(h.elements.get(id)['aria-label'] || ''), /radar/i,
        id + ' still exposes satellite mode as radar');
    }
    assert.match(h.elements.get('histSlider')['aria-valuetext'], /imagery frame/i);
    assert.doesNotMatch(h.elements.get('histSlider')['aria-valuetext'], /radar/i);
    // K11: this assertion used to read #priceDetail, a permanently-hidden span.
    // The same guarantee now lives on the visible quote.
    assert.match(h.elements.get('radarActionCost').textContent, /satellite tile/i,
      'satellite cost detail was labelled as radar');
    assert.match(h.elements.get('loadRadarBtn').textContent, /Show satellite/i,
      'satellite load action was labelled as radar');
    await changeProduct('satir', () => satellite(now - 1800), 'infrared satellite');
  }

  /* F18 — an automatic east/west boundary failure reaches an explicit empty state. */
  {
    const h = harness();
    await openSatellite(h, now - 1800, 'sat');
    assert.match(h.WX.radar.summary(), /GOES-East/);
    h.setFetcher(() => satellite(now - 1800, { ok: false, status: 503 }));
    h.WX.state.lat = 47.61;
    h.WX.state.lon = -122.33;
    h.WX.emit('location', { lat: 47.61, lon: -122.33 });
    await until(() => /^no visible on screen/.test(h.elements.get('captionText').textContent),
      'boundary reload failure stayed at loading');
    assert.strictEqual(h.visibleTiles().length, 0,
      'failed GOES-West boundary reload left a weather layer visible');
    assert.strictEqual(h.WX.radar.summary(), null,
      'failed boundary reload retained a stale satellite summary');
    assert.match(h.elements.get('layerAbout').textContent, /Could not load GOES-West imagery.*HTTP 503/i);
    assert.strictEqual(h.elements.get('frameReadout').hidden, true,
      'failed boundary reload retained an age for absent imagery');
    assert.strictEqual(h.elements.get('costLoop').textContent, '—',
      'failed boundary reload claimed an empty loop was cached');
    assert.strictEqual(h.elements.get('loopCost').hidden, true,
      'failed boundary reload retained a loop cost control');
    assert.strictEqual(h.elements.get('motionBtn').disabled, true,
      'failed boundary reload retained motion controls');
    assert.strictEqual(h.elements.get('goesRow').hidden, false,
      'failed boundary reload hid the satellite recovery control');
  }

  /* ---------- the satellite picker follows the location while nothing is
     loaded ----------
     This control states which spacecraft the app would use here, and choosing
     it is free — no probe, no tiles, nothing to tear down. It was only being
     re-rendered on the path that also swaps live imagery, so with the radar
     off it went on proposing the previous coast's answer: move from Seattle to
     Miami and it still read GOES-West, which is both wrong and, because the
     value is what a later load reads, wrong in a way that would have stuck. */
  {
    const h = harness();
    const select = h.elements.get('goesSelect');
    const row = h.elements.get('goesRow');

    h.WX.radar.setProduct('sat');
    assert.strictEqual(row.hidden, false, 'the satellite picker should be offered before loading');

    h.WX.state.lat = 47.61; h.WX.state.lon = -122.33;   // Seattle
    h.WX.emit('location');
    assert.strictEqual(select.value, 'west', 'the west coast should be proposed GOES-West');

    h.WX.state.lat = 25.76; h.WX.state.lon = -80.19;    // Miami
    h.WX.emit('location');
    assert.strictEqual(select.value, 'east',
      'moving east left the picker on the previous location answer');

    // An explicit choice is a preference about imagery, not about geography,
    // so a later move must not quietly overrule it.
    select.value = 'west';
    select.onchange({ target: select });
    h.WX.state.lat = 25.76; h.WX.state.lon = -80.19;
    h.WX.emit('location');
    assert.strictEqual(select.value, 'west', 'a manual satellite pick was overwritten by a location change');

    // And a radar product owns the row instead.
    h.WX.radar.setProduct('refl');
    assert.strictEqual(row.hidden, true, 'the satellite picker outlived the satellite product');
  }

  /* K01 — the on-map strip classifies the frame's age, not just prints it.
     The strip used to call fmtAge() directly: it never said STALE, and because
     fmtAge clamps a negative age it showed a future-stamped frame as "0s old"
     while the title-bar readout for the same frame said "ahead of source". */
  {
    const h = harness();
    // 31 minutes: past STALE_BAD_S (30 min) for the composite product.
    await openComposite(h, [now - 31 * 60]);
    const age = h.elements.get('frameAge'), strip = h.elements.get('radarMapStatus');
    assert.match(age.textContent, /STALE/, 'the readout stopped classifying a 31-minute-old frame');
    assert.match(strip.textContent, /STALE/,
      'the on-map strip printed a 31-minute-old frame as an ordinary age');
    assert.match(age.className, /\bbad\b/);
    assert.match(strip.className, /\balarm\b/,
      'the strip stayed neutral grey while the readout was red');
    assert.doesNotMatch(strip.className, /warn-note/,
      'the strip still uses a class that only styles .note elements');
  }
  {
    const h = harness();
    // 10 minutes ahead: past SITE_MAX_FUTURE_S (5 min), inside the composite
    // 24-hour admission bound, so the frame loads and must then be disowned.
    await openComposite(h, [now + 10 * 60]);
    const age = h.elements.get('frameAge'), strip = h.elements.get('radarMapStatus');
    assert.match(age.textContent, /ahead of source/);
    assert.match(strip.textContent, /ahead of source/,
      'the on-map strip printed a future-stamped frame as "0s old"');
    assert.doesNotMatch(strip.textContent, /0s old/);
    assert.match(strip.className, /\balarm\b/);
  }

  /* K03 — a poll that takes single-site imagery down repaints every surface
     that was describing it, not just the map, caption and strip. */
  {
    const h = harness();
    await openSite(h, now - 300);
    assert.match(h.elements.get('radarStateTag').textContent, /Radar · on/);
    assert.strictEqual(h.elements.get('radarRefreshBtn').textContent, 'Refresh radar');
    // Metadata that answers with no current scan at all.
    h.setFetcher(() => response({ meta: {} }));
    await h.poll();
    assert.match(h.elements.get('radarStateTag').textContent, /no image/,
      'the Layers tag still called a removed layer "on"');
    assert.strictEqual(h.elements.get('radarRefreshBtn').textContent, 'Retry radar',
      'the button still offered Refresh for imagery that is no longer on the map');
    assert.doesNotMatch(h.elements.get('costLoadRow').textContent, /loaded/,
      'the DATA row still described a loaded layer after the poll removed it');
  }

  /* A poll rebuilds every frame object; a scrub waiting on tiles must still
     commit (matched by time), not be dropped with the slider left on it. */
  {
    const h = harness();
    await openComposite(h, [now - 600, now - 300]);
    h.WX.radar.stepFrame(-1);
    await until(() => h.tileLayers.length === 2, 'scrubbed frame layer was not created');
    h.setFetcher(() => composite([now - 600, now - 300]));
    await h.poll();
    h.settle(h.tileLayers[1], 2, 0);
    await until(() => h.visibleTiles().includes(h.tileLayers[1]), 'scrubbed frame was dropped after a mid-load poll');
    assert.match(h.elements.get('histTime').textContent, /./);
    assert.strictEqual(h.elements.get('histSlider').value, 0);
  }

  /* Section 5.2: a single-site scan must come off the map once over an hour
     old even when no poll or load runs. */
  {
    const h = harness();
    await openSite(h, now - 60);
    const layer = h.tileLayers[0];
    assert.ok(h.visibleTiles().includes(layer));
    h.clock.offsetMs = 3700 * 1000;
    const fetches = h.fetchUrls.length;
    h.intervals.forEach(fn => fn());
    assert.ok(layer.removed, 'an over-age site scan stayed drawn');
    h.intervals.forEach(fn => fn());
    assert.strictEqual(h.fetchUrls.length, fetches, 'the age ticker spent data');
  }

  /* Storm motion counts down from now, not from the second frame's timestamp.
     Due east at constant latitude, the user is nine click-spacings past the
     second point, so 600 s between frames means 90 min of travel. Every case
     sits on a whole minute, far from a rounding edge. */
  for (const c of [
    { name: 'arrival already passed', age: 6600, lat: 35,
      want: /On this track it would already have reached you around (\S+) \(~20 min ago\)\./ },
    { name: 'recent frame', age: 360, lat: 35,
      want: /Reaches you around (\S+) \(in ~84 min\) if it holds/ },
    { name: 'arriving now', age: 5400, lat: 35,
      want: /Reaches you about now \((\S+)\) if it holds/ },
    { name: 'side pass ahead', age: 360, lat: 35.3,
      want: /Closest approach around (\S+) \(in ~84 min\), passing about 33 km to the side\./ },
    { name: 'side pass gone by', age: 6600, lat: 35.3,
      want: /Closest approach would already have been around (\S+) \(~20 min ago\), about 33 km to the side\./ }
  ]) {
    const h = harness();
    const rad = Math.PI / 180;
    h.WX.geo = {
      offsetKm(lat1, lon1, lat2, lon2) {
        return { x: 6371 * (lon2 - lon1) * rad * Math.cos((lat1 + lat2) / 2 * rad),
          y: 6371 * (lat2 - lat1) * rad };
      },
      bearingOf() { return 'E'; },
      movedBy() { return {}; }
    };
    h.WX.mapview.markMotionStart = () => {};
    h.WX.mapview.drawMotion = () => {};
    h.WX.fmtDistKm = km => Math.round(km) + ' km';
    h.WX.fmtSpeed = kmh => Math.round(kmh) + ' km/h';
    const at = Math.floor(Date.now() / 1000);
    const times = [at - c.age - 600, at - c.age];
    await openComposite(h, times);

    h.elements.get('motionBtn').onclick();
    // A frame switch finishes asynchronously once its tiles have loaded.
    const show = async dir => {
      h.WX.radar.stepFrame(dir);
      for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
      h.settle(h.tileLayers[h.tileLayers.length - 1], 2, 0);
      for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve));
    };
    await show(-1);
    h.WX.emit('map:click', { latlng: { lat: c.lat, lng: -98 } });
    await show(1);
    h.WX.emit('map:click', { latlng: { lat: c.lat, lng: -97.9 } });

    const text = h.elements.get('motionOut').textContent;
    const found = c.want.exec(text);
    assert.ok(found, c.name + ': ' + text);
    assert.ok(Math.abs(Number(found[1]) - (times[1] + 5400)) < 30, c.name + ' clock time: ' + text);
  }

  console.log('PASS radar CORS clock safety, tile outcomes, location/site ownership, ' +
    'view-change retention, satellite picker ownership, age classification, and poll teardown repaints');
})().catch(error => {
  console.error('FAIL ' + (error && error.stack || error));
  process.exitCode = 1;
});
