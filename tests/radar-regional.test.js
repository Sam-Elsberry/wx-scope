'use strict';

// The hybrid composite (#20): IEM's NWS NEXRAD mosaic inside its US coverage,
// RainViewer everywhere else. Offline: every response is a fixture.
//
//   1. IEM's scan listing is parsed strictly, admits only scans IEM's own
//      clock has reached, and yields a readable source clock (§5.2a).
//   2. The timeline and each frame's per-source content, including frames
//      that run ahead of RainViewer and the content key that changes when
//      RainViewer catches up.
//   3. Per-tile source selection and the coverage edge: inside, edge and
//      outside tiles, the union of overlapping boxes, and the rule every
//      coverage box must satisfy (no foreign radar area is ever blanked).
//   4. Tile plans: IEM stitched from four children, RainViewer untouched
//      outside, both with a clip at the seam.
//   5. In the running module: caption, age, clock, key and storm-motion times
//      name the source actually on screen, in a US view, a straddling view
//      and a non-US view; an IEM outage falls back to RainViewer.
//   6. Costs: per-source ceilings, the data saver scoped to RainViewer, and
//      the cheaper-view offer withheld where it would save nothing.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
// Values built inside the VM have that realm's Array prototype, which
// deepStrictEqual rejects; their JSON is what matters.
const same = (a, b, msg) => assert.strictEqual(JSON.stringify(a), JSON.stringify(b), msg);
const source = fs.readFileSync(path.join(ROOT, 'js', 'radar.js'), 'utf8');

/* ---------- fixtures ---------- */
function headers(extra) {
  const values = Object.create(null);
  for (const [name, value] of Object.entries(extra || {})) values[String(name).toLowerCase()] = value;
  return { get(name) { const k = String(name).toLowerCase(); return k in values ? values[k] : null; } };
}
function response(body, opts) {
  const o = opts || {};
  return {
    ok: o.ok !== false, status: o.status == null ? 200 : o.status, headers: headers(o.headers),
    async json() { return body; }, async arrayBuffer() { return new ArrayBuffer(0); }
  };
}
const iso = s => new Date(s * 1000).toISOString();
const isoMin = s => iso(s).replace(/:\d\d\.\d+Z$/, 'Z');
const isoSec = s => iso(s).replace(/\.\d+Z$/, 'Z');
function rainviewer(times) {
  return response({
    host: 'https://tilecache.rainviewer.com',
    radar: { past: times.map(t => ({ time: t, path: '/v2/radar/' + t.toString(16) })) }
  });
}
function listing(times, generatedAt) {
  return response({ scans: times.map(t => ({ ts: isoMin(t) })), generated_at: isoSec(generatedAt) });
}
async function until(test, message) {
  for (let i = 0; i < 200; i++) {
    if (test()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(message);
}

// A fixed ten-minute mark, so frame times are predictable.
const T0 = Math.floor(Date.now() / 1000 / 600) * 600 - 3600;

/* ---------- a radar.js instance ---------- */
function harness(opts) {
  const o = opts || {};
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, textContent: '', innerHTML: '', className: '', hidden: false,
      checked: id === 'legendToggle', value: id === 'opacityRange' ? '65' : '', disabled: false, style: {},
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
      this._url = url; this.options = Object.assign({}, options);
      this.opacity = Number(options && options.opacity) || 0; this.tile = tile;
      this.events = new Map(); this.removed = false;
    }
    on(name, fn) { if (!this.events.has(name)) this.events.set(name, []); this.events.get(name).push(fn); return this; }
    off(name, fn) { if (this.events.has(name)) this.events.set(name, this.events.get(name).filter(f => f !== fn)); return this; }
    fire(name, value) { for (const fn of (this.events.get(name) || []).slice()) fn(value); return this; }
    addTo(map) { this.map = map; map.layers.add(this); if (this.tile) { tileLayers.push(this); this.fire('loading'); } return this; }
    setOpacity(v) { this.opacity = v; return this; }
    bindTooltip() { return this; }
    holdTiles() { this.held = true; } releaseTiles() { this.held = false; }
  }
  class FakeMap {
    constructor() { this.layers = new Set(); this.zoom = o.zoom || 7; this.center = o.center || { lat: 38, lng: -97 }; }
    getZoom() { return this.zoom; }
    getCenter() { return this.center; }
    removeLayer(layer) { this.layers.delete(layer); layer.removed = true; return this; }
    hasLayer(layer) { return this.layers.has(layer); }
  }
  const L = { tileLayer: (u, op) => new Layer(u, op, true), circleMarker: () => new Layer('', {}, false) };
  const events = new Map();
  let rvFetch = async () => rainviewer([T0]);
  let iemFetch = async () => response({}, { ok: false, status: 404 });
  const urls = [];
  const measured = Object.create(null);
  let pollCheck = null, gate = null;
  const WX = {
    $: element,
    state: { lat: o.center ? o.center.lat : 38, lon: o.center ? o.center.lng : -97 },
    data: { capHit: false },
    alerts: { activeFeatures: [] },
    location: { picking: false, cancelPicking() {} },
    geo: {
      offsetKm(a, b, c, d) { return { x: (d - b) * 88, y: (c - a) * 111 }; },
      bearingOf() { return 'NE'; }, movedBy() { return {}; }
    },
    mapview: {
      map: null,
      ensure() { if (!this.map) this.map = new FakeMap(); return this.map; },
      destroy() { this.map = null; }, invalidate() {}, zoomBy() {}, recenter() {},
      clearProjection() {}, clearMotion() {}, drawProjection() {}, drawMotion() {}, markMotionStart() {}
    },
    store: {
      get(k, f) { return f; }, set() {}, del() {}, typed(k, a, f) { return f; },
      bool(k, f) { return f === true; }, pick(k, a, f) { return f; }, int(k, mn, mx, f) { return f; }
    },
    nexrad: { iemId: v => String(v).slice(1), nearest: () => [] },
    Poller(fn) { pollCheck = fn; return { running: false, stop() {}, start() {}, runNow() {}, retune() {} }; },
    viewspend: { register(entry) { gate = entry; }, adopt() {} },
    hasLocation() { return true; },
    measuredTileBytes(key) { return measured[key] || null; },
    tileMeanBytes(key) { return measured[key] || ({ rainviewer: 45 * 1024, 'rainviewer@256': 16 * 1024, 'iem@comp': 8 * 1024 })[key]; },
    sun: { isDark() { return false; } },
    fmtAge: v => Math.round(v) + 's',
    fmtBytes: v => v + ' B',
    timeOf: v => 'T' + v,
    on(name, fn) { if (!events.has(name)) events.set(name, []); events.get(name).push(fn); },
    emit(name, value) { for (const fn of (events.get(name) || []).slice()) fn(value); },
    async trackedFetch(url) {
      urls.push(url);
      return /\/json\/radar\.py\?/.test(url) ? iemFetch(url) : rvFetch(url);
    },
    test: {}
  };
  const windowObject = { WX, addEventListener() {} };
  vm.runInNewContext(source, {
    window: windowObject,
    document: { body: { classList: { toggle() {} } }, createElement: () => ({ textContent: '' }) },
    L, URL, Date, Math, Number, Object, Array, Set, Map, String, Promise, console,
    setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {}
  }, { filename: 'radar.js' });
  WX.radar.initUI();
  return {
    WX, elements, tileLayers, urls, measured,
    poll() { return pollCheck(); },
    get gate() { return gate; },
    text: id => element(id).textContent,
    setRainViewer(fn) { rvFetch = fn; },
    setIem(fn) { iemFetch = fn; },
    settle(layer, ok) { for (let i = 0; i < (ok || 2); i++) layer.fire('tileload'); layer.fire('load'); },
    async open() {
      const opening = WX.radar.openRadar();
      await until(() => tileLayers.length >= 1, 'composite layer was not created');
      this.settle(tileLayers[tileLayers.length - 1]);
      await opening;
      assert.strictEqual(WX.radar.open, true, 'radar did not open');
    },
    moveTo(center, zoom) {
      WX.mapview.map.center = center;
      if (zoom != null) WX.mapview.map.zoom = zoom;
      WX.emit('map:viewsettled');
    }
  };
}

(async () => {
  const bare = harness();
  const t = bare.WX.test;
  const IEM = t.regionalSources[0];

  /* ---- 1. the listing and its clock ---- */
  {
    const gen = T0 + 3600 + 20;
    const scans = [T0 + 3000, T0 + 3300, T0 + 3600, T0 + 3900];
    const body = { scans: scans.map(s => ({ ts: isoMin(s) })), generated_at: isoSec(gen) };
    const received = gen * 1000 + 4000;
    const got = t.iemListing(body, received);
    same(Array.from(got.times), [T0 + 3000, T0 + 3300, T0 + 3600],
      'a scan named ahead of IEM\'s own clock was admitted (its tiles can still be 503s)');
    assert.strictEqual(got.clockSkewMs, 4000, 'the skew is not device time minus IEM\'s stated time');
    const bad = [
      [{ scans: [{ ts: isoMin(T0) }] }, 'no generated_at'],
      [{ scans: [{ ts: isoMin(T0) }], generated_at: 'soon' }, 'a non-ISO clock'],
      [{ scans: [{ ts: 'yesterday' }], generated_at: isoSec(gen) }, 'a non-ISO scan'],
      [{ scans: [{ ts: isoMin(T0 + 60) }], generated_at: isoSec(gen) }, 'a scan off the five-minute grid'],
      [{ scans: [{ ts: isoMin(T0 + 300) }, { ts: isoMin(T0) }], generated_at: isoSec(gen) }, 'descending scans'],
      [{ scans: Array.from({ length: 201 }, (_, i) => ({ ts: isoMin(T0 - 300 * (201 - i)) })), generated_at: isoSec(gen) }, 'an oversized listing'],
      [{ generated_at: isoSec(gen) }, 'no scans array'],
      [null, 'no body']
    ];
    for (const [value, what] of bad) assert.strictEqual(t.iemListing(value, received), null, 'accepted ' + what);
    console.log('PASS the IEM listing is strict, admits only scans IEM\'s clock has reached, and yields a readable clock');
  }

  /* ---- 2. the timeline ---- */
  const rvTimes = [T0, T0 + 600, T0 + 1200];
  function meta(iemTimes, ok) {
    return {
      host: 'https://tilecache.rainviewer.com',
      radar: { past: rvTimes.map(x => ({ time: x, path: '/v2/radar/' + x.toString(16) })) },
      regional: { iem: ok === false ? { ok: false, times: [], error: 'HTTP 404' } : { ok: true, times: iemTimes, clockSkewMs: 0 } }
    };
  }
  {
    const iemTimes = [T0, T0 + 300, T0 + 600, T0 + 1200, T0 + 1500, T0 + 1800, T0 + 2100, T0 + 2400, T0 + 3000];
    const frames = t.buildCompositeFrames(meta(iemTimes));
    same(frames.map(f => f.time), [T0, T0 + 600, T0 + 1200, T0 + 1800, T0 + 2400],
      'the timeline is not RainViewer\'s frames plus at most two ten-minute marks IEM already has');
    assert.strictEqual(frames[3].rvTime, T0 + 1200, 'a frame ahead of RainViewer does not show RainViewer\'s newest outside IEM');
    assert.strictEqual(frames[3].regional.iem, true);
    same(frames.map(f => f.regional.iem), [true, true, true, true, true]);
    // A gap in IEM's archive: that frame is RainViewer's alone.
    const gap = t.buildCompositeFrames(meta([T0, T0 + 1200]));
    same(gap.map(f => f.regional.iem), [true, false, true], 'a missing IEM scan was drawn anyway');
    // An IEM outage: every frame is RainViewer's, with no frames ahead.
    const down = t.buildCompositeFrames(meta([], false));
    same(down.map(f => f.time), rvTimes);
    assert.ok(down.every(f => !f.regional.iem), 'an IEM outage still drew IEM tiles');
    // The content key changes when RainViewer catches up to a frame IEM ran
    // ahead with, so a cached layer is never reused for different imagery.
    const before = t.buildCompositeFrames(meta([T0 + 1200, T0 + 1800])).find(f => f.time === T0 + 1800);
    rvTimes.push(T0 + 1800);
    const after = t.buildCompositeFrames(meta([T0 + 1200, T0 + 1800])).find(f => f.time === T0 + 1800);
    rvTimes.pop();
    assert.notStrictEqual(before.key, after.key, 'a frame whose RainViewer part changed kept its content key');
    console.log('PASS the timeline adds at most two IEM-ahead marks, degrades to RainViewer per frame, and keys frames by content');
  }

  /* ---- 3. which source draws each tile ---- */
  function tileAt(lat, lon, z) {
    const n = Math.pow(2, z), r = lat * Math.PI / 180;
    return { z, x: Math.floor((lon + 180) / 360 * n), y: Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n) };
  }
  const cov = (lat, lon, z) => { const k = tileAt(lat, lon, z); return t.tileCoverage(t.iemCoverage, k.z, k.x, k.y); };
  {
    assert.strictEqual(cov(38, -97, 7), 'in', 'a Kansas tile is not IEM\'s');
    assert.strictEqual(cov(39.1, -84.5, 6), 'in', 'an Ohio tile is not IEM\'s');
    assert.strictEqual(cov(51.5, -0.1, 7), 'out', 'a London tile was not RainViewer\'s');
    assert.strictEqual(cov(49.5, -85, 7), 'out', 'northern Ontario (Canadian radar, beyond NEXRAD) was drawn from IEM');
    assert.strictEqual(cov(61.2, -149.9, 7), 'out', 'Anchorage was drawn from IEM (no listed AKCOMP scans)');
    assert.strictEqual(cov(21.3, -157.8, 7), 'out', 'Honolulu was drawn from IEM (no listed HICOMP scans)');
    assert.strictEqual(cov(18.4, -66.1, 7), 'out', 'San Juan was drawn from IEM (no listed PRCOMP scans)');
    assert.strictEqual(cov(45, -100, 3), 'edge', 'a broad tile over the border is not a seam tile');
    // The union: two boxes that only together cover a tile make it 'in'.
    const halves = [[-100, 30, -95, 40], [-95, 30, -90, 40]];
    const k = tileAt(35, -95, 7);
    const b = { w: k.x / 128 * 360 - 180, e: (k.x + 1) / 128 * 360 - 180 };
    assert.ok(b.w < -95 && b.e > -95, 'fixture tile does not straddle the shared edge');
    assert.strictEqual(t.tileCoverage(halves, k.z, k.x, k.y), 'in',
      'a tile covered by two boxes together bought a RainViewer tile to hide under IEM');
    assert.strictEqual(t.tileCoverage([halves[0]], k.z, k.x, k.y), 'edge');
    console.log('PASS tiles are IEM\'s inside the coverage union, RainViewer\'s outside it, and both at the seam');
  }

  /* ---- 3b. the coverage rule, point by point ----
     Every point of every box must be within 230 km of a contiguous-US WSR-88D
     or inside the contiguous US; otherwise IEM would be drawn over foreign
     land where only RainViewer's Canadian/Mexican radars see (scripts/iem-coverage.py). */
  {
    const nexrad = fs.readFileSync(path.join(ROOT, 'js', 'nexrad.js'), 'utf8');
    const sites = Array.from(nexrad.matchAll(/\["(K\w{3})",([-\d.]+),([-\d.]+)\]/g)).map(m => [Number(m[2]), Number(m[3])]);
    assert.ok(sites.length > 140, 'the NEXRAD table was not read');
    const poly = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'conus-outline.json'), 'utf8')).outline;
    const inside = (lon, lat) => {
      let c = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i], [xj, yj] = poly[j];
        if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) c = !c;
      }
      return c;
    };
    const km = (a, b, c, d) => {
      const p = Math.PI / 180;
      const h = Math.sin((c - a) * p / 2) ** 2 + Math.cos(a * p) * Math.cos(c * p) * Math.sin((d - b) * p / 2) ** 2;
      return 12742 * Math.asin(Math.sqrt(h));
    };
    let checked = 0;
    for (const box of t.iemCoverage) {
      assert.ok(box[0] < box[2] && box[1] < box[3], 'a malformed box: ' + box);
      const step = 0.05;
      for (let j = 0; j <= Math.round((box[3] - box[1]) / step); j++) {
        const lat = box[1] + j * step;
        const near = sites.filter(s => Math.abs(s[0] - lat) < 3);
        for (let i = 0; i <= Math.round((box[2] - box[0]) / step); i++) {
          const lon = box[0] + i * step;
          checked++;
          if (inside(lon, lat)) continue;
          assert.ok(near.some(s => km(lat, lon, s[0], s[1]) <= 230),
            'IEM coverage box ' + JSON.stringify(box) + ' reaches ' + lat.toFixed(2) + ',' + lon.toFixed(2) +
            ', outside the US and beyond NEXRAD low-level range');
        }
      }
    }
    assert.ok(checked > 100000);
    console.log('PASS every IEM coverage point is inside the US or within NEXRAD range (' + checked + ' points)');
  }

  /* ---- 4. tile plans ---- */
  {
    const frame = t.buildCompositeFrames(meta([T0 + 1200]))[2];
    const stamp = iso(T0 + 1200).replace(/[-:T]/g, '').slice(0, 12);
    const inK = tileAt(38, -97, 7);
    const plan = t.compositeTilePlan('https://tilecache.rainviewer.com', 512, frame, inK.z, inK.x, inK.y);
    assert.strictEqual(plan.size, 512);
    assert.strictEqual(plan.parts.length, 4, 'an inside tile is not IEM\'s four children alone');
    same(plan.parts.map(p => [p.x, p.y]), [[0, 0], [256, 0], [0, 256], [256, 256]]);
    for (const p of plan.parts) {
      assert.match(p.url, new RegExp('^https://mesonet\\.agron\\.iastate\\.edu/cache/tile\\.py/1\\.0\\.0/ridge::USCOMP-N0Q-' + stamp + '/8/\\d+/\\d+\\.png$'),
        'an IEM tile is not the timestamped layer one zoom deeper: ' + p.url);
      assert.ok(!/nexrad-n0q-900913/.test(p.url), 'the lagging time-offset layer was used');
      assert.strictEqual(p.clip, undefined);
      assert.strictEqual(typeof p.transform, 'function', 'an IEM part is not repainted (cutoff)');
    }
    assert.ok(plan.parts.some(p => p.url.endsWith('/8/' + (2 * inK.x) + '/' + (2 * inK.y) + '.png')));
    const outK = tileAt(51.5, -0.1, 7);
    // Outside: RainViewer's own URL, untouched, as one part repainted into
    // the composite's colours, at the size it was requested.
    const out = t.compositeTilePlan('https://tilecache.rainviewer.com', 512, frame, outK.z, outK.x, outK.y);
    assert.strictEqual(out.parts.length, 1);
    assert.strictEqual(out.parts[0].url,
      'https://tilecache.rainviewer.com' + frame.path + '/512/7/' + outK.x + '/' + outK.y + '/2/1_1.png',
      'an outside tile is not the plain RainViewer URL');
    assert.strictEqual(out.parts[0].transform, t.repaintRainViewer, 'a RainViewer tile is not repainted');
    assert.strictEqual(out.size, 512);
    const saver = t.compositeTilePlan('https://tilecache.rainviewer.com', 256, frame, outK.z, outK.x, outK.y);
    assert.match(saver.parts[0].url, /\/256\/7\//, 'the data saver no longer reaches RainViewer tiles');
    assert.strictEqual(saver.size, 256, 'a 256px tile is scaled before it is repainted');
    const edgeK = tileAt(45, -100, 3);
    const edge = t.compositeTilePlan('https://tilecache.rainviewer.com', 512, frame, edgeK.z, edgeK.x, edgeK.y);
    assert.match(edge.parts[0].url, /rainviewer.*\/512\/3\//, 'a seam tile does not start from RainViewer');
    assert.strictEqual(edge.parts[0].transform, t.repaintRainViewer);
    assert.strictEqual(edge.parts.length, 5);
    for (const p of edge.parts.slice(1)) {
      assert.ok(Array.isArray(p.clip) && p.clip.length, 'IEM is not clipped to its boxes on a seam tile');
      for (const r of p.clip) assert.ok(r[0] >= -1e-9 && r[1] >= -1e-9 && r[0] + r[2] <= 512 + 1e-9 && r[1] + r[3] <= 512 + 1e-9);
    }
    // No IEM scan at this frame time: RainViewer, even in Kansas.
    const gapFrame = t.buildCompositeFrames(meta([T0 + 1200]))[1];
    assert.match(t.compositeTilePlan('https://tilecache.rainviewer.com', 512, gapFrame, inK.z, inK.x, inK.y).parts[0].url, /rainviewer/);
    // The clip is in Mercator: a box covering the tile's west half, by
    // longitude, is exactly 256px wide.
    const k = tileAt(35, -97, 7);
    const w = k.x / 128 * 360 - 180, e = (k.x + 1) / 128 * 360 - 180;
    const r = t.boxRects([[w - 1, 20, (w + e) / 2, 50]], k.z, k.x, k.y, 512)[0];
    assert.ok(Math.abs(r[0]) < 1e-6 && Math.abs(r[2] - 256) < 1e-6 && Math.abs(r[3] - 512) < 1e-6, 'seam rectangle geometry: ' + r);
    console.log('PASS tile plans stitch IEM\'s timestamped children, leave RainViewer tiles alone, and clip at the seam');
  }

  /* ---- 4b. one colour scheme: the repaint ---- */
  {
    const min = t.compositeMinDbz;
    // Rebuild both published tables here, independently of radar.js's copy.
    const src = fs.readFileSync(path.join(ROOT, 'js', 'radar.js'), 'utf8');
    const grab = name => new RegExp('const ' + name + ' = \\(([\\s\\S]*?)\\);').exec(src)[1].replace(/[\s'+]/g, '');
    const rvTable = grab('RV_COLORS').split(',').map(e => { const [h, d] = e.split(':'); return { h, d: Number(d) }; });
    const pal = grab('IEM_N0Q_PALETTE');
    assert.strictEqual(pal.length, 256 * 6, 'the IEM palette is not 256 colours');
    assert.strictEqual(rvTable.length, 162, 'RainViewer\'s table is not its 162 drawn colours');
    const iemColor = dbz => pal.substr(Math.round((dbz + 32) * 2) * 6, 6);
    const px = list => new Uint8ClampedArray([].concat(...list));
    const hexOf = (d, i) => Array.from(d.slice(i * 4, i * 4 + 4)).map(v => v.toString(16).padStart(2, '0')).join('');
    const rgba = h => [0, 2, 4, 6].map(i => parseInt(h.substr(i, 2), 16));
    // Every RainViewer colour becomes IEM's colour for its dBZ, or nothing
    // below the cutoff; transparent stays transparent.
    const data = px(rvTable.map(e => rgba(e.h)).concat([[0, 0, 0, 0]]));
    t.repaintRainViewer(data);
    rvTable.forEach((e, i) => {
      const want = e.d >= min ? iemColor(e.d) + 'ff' : '00000000';
      assert.strictEqual(hexOf(data, i), want, 'RainViewer ' + e.h + ' (' + e.d + ' dBZ) was not repainted as IEM\'s ' + e.d + ' dBZ');
    });
    assert.strictEqual(hexOf(data, rvTable.length), '00000000');
    // Snow shares the scheme: RainViewer's snow at 30 dBZ is IEM's 30 dBZ.
    const snow30 = rvTable.filter(e => e.d === 30);
    assert.strictEqual(snow30.length, 2, 'rain and snow both carry a 30 dBZ colour');
    // A semi-transparent colour read back a step off (premultiplied canvas
    // round trip) still decodes, by its exact alpha.
    const tan12 = rvTable.find(e => e.d === 12);
    const off = rgba(tan12.h); off[0] -= 2; off[2] += 1;
    const d2 = px([off]);
    t.repaintRainViewer(d2);
    assert.strictEqual(hexOf(d2, 0), iemColor(12) + 'ff', 'a premultiplication-rounded pixel was not recognised');
    // IEM's own colours are kept above the cutoff and cleared below it.
    const d3 = px([rgba(iemColor(45) + 'ff'), rgba(iemColor(5) + 'ff'), rgba(iemColor(min) + 'ff')]);
    t.repaintIem(d3);
    assert.strictEqual(hexOf(d3, 0), iemColor(45) + 'ff');
    assert.strictEqual(hexOf(d3, 1), '00000000', 'IEM below the cutoff was drawn');
    assert.strictEqual(hexOf(d3, 2), iemColor(min) + 'ff');
    // A palette the tables do not know fails the tile rather than guessing.
    const alien = px(Array.from({ length: 100 }, () => [1, 2, 3, 255]));
    assert.throws(() => t.repaintRainViewer(alien), /unrecognised colour scheme/);
    // The key is that same ramp from the cutoff: its first stop is IEM's
    // colour at the cutoff.
    assert.strictEqual(t.legends.refl.stops[0], '#' + iemColor(min) + ' 0%');
    assert.strictEqual(t.legends.refl.ticks[0], String(min));
    console.log('PASS both sources are repainted into one colour scheme from ' + min + ' dBZ, exactly, or the tile fails');
  }

  /* ---- 5. the running module names what is on screen ---- */
  const gen = T0 + 1200 + 90;
  const deviceAhead = 30000;
  function hybrid(center, zoom, iemOk) {
    const h = harness({ center, zoom });
    h.setRainViewer(async () => rainviewer(rvTimes));
    h.setIem(async () => (iemOk === false ? response({}, { ok: false, status: 503 })
      : listing([T0, T0 + 300, T0 + 600, T0 + 900, T0 + 1200], gen)));
    return h;
  }
  {
    // A US view: IEM alone, a valid time, a readable (verified) clock.
    const h = hybrid({ lat: 38, lng: -97 }, 8);
    await h.open();
    assert.ok(h.urls.some(u => u.startsWith('https://mesonet.agron.iastate.edu/json/radar.py?operation=list&radar=USCOMP&product=N0Q&start=')),
      'the IEM listing was not requested');
    const lyr = h.tileLayers[0];
    assert.strictEqual(typeof lyr._url, 'function', 'the composite layer does not plan per tile');
    assert.match(h.text('captionText'), /^US composite valid · T\d+ · IEM$/, h.text('captionText'));
    assert.match(h.text('frameReadoutKey'), /^valid$/);
    assert.doesNotMatch(h.text('frameAge'), /unverified/, 'IEM\'s stated clock was not used');
    assert.match(h.text('radarMapStatus'), /IEM valid T/);
    assert.strictEqual(h.text('legendTitle'), 'composite reflectivity \u00b7 dBZ');
    assert.match(h.text('layerAbout'), /IEM's mosaic of the NWS NEXRAD network/);
    // Storm motion: a click inside the US is timed by IEM's valid time.
    h.elements.get('motionBtn').onclick();
    h.WX.emit('map:click', { latlng: { lat: 38, lng: -97 } });
    assert.match(h.text('motionOut'), new RegExp('First point marked at T' + (T0 + 1200) + '\\.'));

    // Pan to a view straddling the Canadian border: both sources, both times.
    h.moveTo({ lat: 49.5, lng: -90 }, 5);
    const on = h.WX.test.compositeOnScreen();
    assert.ok(on.rv && on.regional.length === 1, 'the border view is not both sources');
    assert.match(h.text('captionText'), /US valid T\d+ \(IEM\).*elsewhere generation T\d+ \(RainViewer\)/, h.text('captionText'));
    // One colour scheme: the seam view has the same single key.
    assert.strictEqual(h.text('legendTitle'), 'composite reflectivity \u00b7 dBZ');
    assert.match(h.text('frameAge'), /unverified/, 'RainViewer\'s part was dated by IEM\'s clock');
    assert.match(h.text('frameReadoutKey'), /^generation$/);

    // And out of the US entirely: RainViewer alone, as before #20.
    h.moveTo({ lat: 51.5, lng: -0.1 }, 7);
    assert.match(h.text('captionText'), /^composite generation · T\d+$/);
    assert.strictEqual(h.text('legendTitle'), 'composite reflectivity \u00b7 dBZ');
    assert.match(h.text('layerAbout'), /Source: RainViewer\./);
    console.log('PASS caption, readout, clock and key follow the source on screen across a US, seam and non-US view');
  }
  {
    // An IEM outage never blanks the US: RainViewer everywhere, and said.
    const h = hybrid({ lat: 38, lng: -97 }, 8, false);
    await h.open();
    const frame = h.WX.test.shownFrame();
    assert.ok(!frame.regional.iem, 'a failed listing still marked IEM present');
    assert.match(h.text('captionText'), /^composite generation/);
    assert.match(h.text('layerAbout'), /IEM NWS NEXRAD composite \(US\) is unavailable \(HTTP 503\), so RainViewer is drawn there instead/);
    console.log('PASS an IEM outage falls back to RainViewer over the US and says so');
  }
  {
    // A frame ahead of RainViewer, viewed outside the US: the time printed is
    // the RainViewer imagery actually shown, never IEM's newer mark.
    // Opened over the US (so the listing is fetched), then panned away.
    const h = harness({ center: { lat: 38, lng: -97 }, zoom: 8 });
    h.setRainViewer(async () => rainviewer(rvTimes));
    h.setIem(async () => listing([T0 + 1200, T0 + 1800], T0 + 1800 + 30));
    await h.open();
    assert.strictEqual(h.text('histTime'), 'T' + (T0 + 1800), 'over the US the frame is not IEM\'s newer time');
    h.moveTo({ lat: 51.5, lng: -0.1 }, 7);
    const f = h.WX.test.shownFrame();
    assert.strictEqual(f.time, T0 + 1800);
    assert.strictEqual(f.rvTime, T0 + 1200);
    assert.strictEqual(h.text('histTime'), 'T' + (T0 + 1200), 'the timeline named IEM\'s time over RainViewer imagery');
    assert.strictEqual(h.text('captionText'), 'composite generation · T' + (T0 + 1200));
    console.log('PASS a frame ahead of RainViewer is labelled with the RainViewer time it shows outside the US');
  }

  {
    // Outside IEM's coverage the listing is not bought at all; panning into
    // it says when US imagery will come, and the next update fetches it.
    const h = hybrid({ lat: 51.5, lng: -0.1 }, 7);
    await h.open();
    assert.ok(!h.urls.some(u => /json\/radar\.py/.test(u)), 'a view with no IEM tile paid for the IEM listing');
    h.moveTo({ lat: 38, lng: -97 }, 8);
    assert.match(h.text('captionText'), /^composite generation/, 'IEM imagery was claimed before its listing was fetched');
    assert.match(h.text('layerAbout'), /loads with the next radar update/);
    const refresh = h.WX.radar.refreshFrame();
    await until(() => h.tileLayers.length === 2, 'the refresh over the US did not build an IEM frame');
    assert.ok(h.urls.some(u => /json\/radar\.py/.test(u)), 'the update over the US did not fetch the IEM listing');
    h.settle(h.tileLayers[1]);
    await refresh;
    assert.match(h.text('captionText'), /^US composite valid/);
    console.log('PASS the IEM listing is bought only when its coverage is in view');
  }

  /* ---- 6. costs ---- */
  {
    const us = hybrid({ lat: 38, lng: -97 }, 8);
    await us.open();
    // `null` is the quote used before any metadata exists (every source
    // present); for the same view it must not be under the real frame's.
    const quoteBefore = us.WX.test.framePrice(null);
    const tiles = 4 * 3;                         // 1200x700 at z8 over z7 tiles: (3)(2)+1 each way
    const price = us.WX.test.framePrice(us.WX.test.shownFrame());
    assert.strictEqual(price.ceiling, tiles * us.WX.test.iemCompositeTileBytes,
      'a US view is not priced at IEM\'s per-tile ceiling');
    assert.strictEqual(price.mean, tiles * 4 * 8 * 1024, 'a US view\'s average is not four IEM requests per tile');
    assert.ok(quoteBefore.ceiling >= price.ceiling, 'the quote before metadata was not a ceiling');
    // The saver changes nothing over the US, so it is not offered there.
    assert.strictEqual(us.WX.test.framePrice(us.WX.test.shownFrame(), true).ceiling, price.ceiling);
    assert.match(us.text('radarSaverNote'), /IEM's US composite tiles have one size and are not affected/);
    // A measured IEM average is per request; it may raise the ceiling, never lower it.
    us.measured['iem@comp'] = 50 * 1024;
    assert.strictEqual(us.WX.test.framePrice(us.WX.test.shownFrame()).ceiling, tiles * 200 * 1024);
    us.measured['iem@comp'] = 1024;
    assert.strictEqual(us.WX.test.framePrice(us.WX.test.shownFrame()).ceiling, tiles * us.WX.test.iemCompositeTileBytes);

    const eu = hybrid({ lat: 51.5, lng: -0.1 }, 8);
    await eu.open();
    const euPrice = eu.WX.test.framePrice(eu.WX.test.shownFrame());
    assert.strictEqual(euPrice.ceiling, tiles * eu.WX.test.reflTileBytes, 'a non-US view is not priced as RainViewer');
    assert.ok(eu.WX.test.framePrice(eu.WX.test.shownFrame(), true).ceiling < euPrice.ceiling,
      'the saver does not cheapen a RainViewer view');
    assert.ok(eu.WX.test.reflTileBytes >= 93568, 'RainViewer\'s 512px ceiling is below a measured tile');
    // The gesture gate's cheaper-view offer: withheld where it saves nothing.
    assert.strictEqual(us.gate.cheaper(), null, 'the data saver was offered for a view drawn wholly from IEM');
    const offer = eu.gate.cheaper();
    assert.ok(offer && offer.ceiling < eu.gate.quote().ceiling, 'the saver was not offered for a RainViewer view');
    assert.strictEqual(eu.gate.quote().ceiling, euPrice.ceiling);
    console.log('PASS views are priced per source, the saver is scoped to RainViewer, and measurement only raises IEM\'s ceiling');
  }

  /* ---- 7. a poll where RainViewer catches up builds a new frame ---- */
  {
    const h = harness({ center: { lat: 38, lng: -97 }, zoom: 8 });
    h.setRainViewer(async () => rainviewer(rvTimes));
    h.setIem(async () => listing([T0 + 1200, T0 + 1800], T0 + 1800 + 30));
    await h.open();
    const first = h.WX.test.shownFrame();
    assert.strictEqual(first.time, T0 + 1800);
    assert.strictEqual(first.rvTime, T0 + 1200);
    const firstLayer = h.tileLayers[h.tileLayers.length - 1];
    h.setRainViewer(async () => rainviewer(rvTimes.concat([T0 + 1800])));
    const polling = h.poll();
    await until(() => h.tileLayers.length === 2, 'RainViewer catching up did not build a new layer for the same time');
    assert.strictEqual(firstLayer.removed, false, 'the verified frame was dropped before its replacement loaded');
    h.settle(h.tileLayers[1]);
    await polling;
    const next = h.WX.test.shownFrame();
    assert.strictEqual(next.time, T0 + 1800);
    assert.strictEqual(next.rvTime, T0 + 1800, 'the new frame still shows RainViewer\'s older generation');
    assert.strictEqual(firstLayer.removed, true, 'the superseded layer stayed on the map');
    console.log('PASS a frame whose content changes is rebuilt, and the old picture stays until the new one loads');
  }
  /* ---- 9. review regressions ---- */
  {
    // The view's tiles are the ones actually on screen: both edges of the
    // visible span, not a grid slid a column left of it.
    const h = harness({ center: { lat: 0, lng: 0 }, zoom: 8 });
    await h.open();
    for (const lng of [0.1, 0.9, 1.3, 2.6, -1.7]) {
      h.WX.mapview.map.center = { lat: 0, lng };
      const cx = (lng + 180) / 360 * 128, span = 1200 / 512;
      const xs = h.WX.test.viewTiles(7).filter(Boolean).map(t => t.x);
      assert.ok(xs.includes(Math.floor(cx - span / 2)) && xs.includes(Math.floor(cx + span / 2)),
        'the priced/labelled tiles miss a visible column at lng ' + lng + ': ' + Array.from(new Set(xs)));
      const vis = Array.from(new Set(h.WX.test.viewTiles(7).filter(t => t && t.visible).map(t => t.x))).sort((p, q) => p - q);
      same(vis, Array.from({ length: Math.floor(cx + span / 2) - Math.floor(cx - span / 2) + 1 }, (_, i) => Math.floor(cx - span / 2) + i),
        'the labelled (visible) tiles are not exactly the columns on screen at lng ' + lng);
    }
    console.log('PASS the view\'s tiles cover both edges of the visible span');
  }
  {
    // A failed (or skipped) listing keeps the scans an earlier one named, so
    // frame keys, cached layers and a history position survive the poll.
    const h = hybrid({ lat: 38, lng: -97 }, 8);
    await h.open();
    const key = h.WX.test.shownFrame().key;
    const layers = h.tileLayers.length;
    h.setIem(async () => response({}, { ok: false, status: 502 }));
    await h.poll();
    assert.strictEqual(h.WX.test.shownFrame().key, key, 'one failed IEM listing changed the committed frame\'s key');
    assert.strictEqual(h.tileLayers.length, layers, 'one failed IEM listing re-bought the visible frame');
    assert.match(h.text('layerAbout'), /latest IEM NWS NEXRAD composite \(US\) listing failed \(HTTP 502\)/);
    // The clipboard summary names the source's own time and readout word.
    assert.match(h.WX.radar.summary(), /IEM valid T\d+ \(/, 'the summary called IEM\'s valid time a generation time');
    // Storm motion: two clicks on one frame are refused even when the two
    // sides of the seam have different times.
    h.moveTo({ lat: 49.5, lng: -90 }, 5);
    h.elements.get('motionBtn').onclick();
    h.WX.emit('map:click', { latlng: { lat: 40, lng: -95 } });
    h.WX.emit('map:click', { latlng: { lat: 52, lng: -95 } });
    assert.match(h.text('motionOut'), /Both clicks are on the same frame/, h.text('motionOut'));
    console.log('PASS a failed listing keeps frame keys; summary and motion name the right time');
  }

  /* ---- 8. the meter: IEM composite tiles have their own learned bucket ---- */
  {
    const coreSource = fs.readFileSync(path.join(ROOT, 'js', 'core.js'), 'utf8');
    const windowObject = { addEventListener() {} };
    windowObject.window = windowObject;
    const els = new Map();
    const el = id => {
      if (!els.has(id)) els.set(id, { id, className: '', textContent: '', hidden: false, checked: false, value: '',
        disabled: false, style: {}, classList: { add() {}, remove() {}, toggle() {} } });
      return els.get(id);
    };
    vm.runInNewContext(coreSource, {
      window: windowObject, document: { hidden: false, getElementById: el, addEventListener() {} },
      localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
      Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL, Promise, AbortController,
      DOMException, console, fetch() { return new Promise(() => {}); },
      setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {},
      PerformanceObserver: undefined
    }, { filename: 'core.js' });
    const core = windowObject.WX;
    const comp = 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/ridge::USCOMP-N0Q-202609231620/8/60/100.png';
    const siteTile = 'https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/ridge::TLX-N0B-0/9/119/205.png';
    assert.strictEqual(core.test.tileMeasureKeyFor(comp), 'iem@comp', 'IEM composite tiles share the single-site bucket');
    assert.strictEqual(core.test.tileMeasureKeyFor(siteTile), 'iem', 'single-site tiles moved into the composite bucket');
    assert.strictEqual(core.test.tileBytesFor(comp), 8 * 1024, 'an IEM composite request is not metered at its sampled average');
    assert.strictEqual(core.test.tileBytesFor(siteTile), 6 * 1024, 'the single-site weight changed');
    assert.strictEqual(core.tileMeanBytes('iem@comp'), 8 * 1024);
    console.log('PASS IEM composite requests are metered in their own bucket at the sampled 8 KB average');
  }
})().catch(e => { console.error('FAIL', e); process.exit(1); });
