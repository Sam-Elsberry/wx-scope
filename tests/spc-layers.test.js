'use strict';

// SPC outlook + storm reports (js/spc.js). Offline: every SPC response comes
// from tests/fixtures or is synthesised here. Covers defensive parsing, SPC
// colour validation, the in-view/nearest-300 report selection, one download
// per press through WX.trackedFetch, no refetch on pan, buttons disabled
// until the map exists, stale continuations after the map closes, and the
// shell/CSP/source-table wiring.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const root = path.join(__dirname, '..');
const OUTLOOK_FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'spc-day1otlk_cat.nolyr.geojson'), 'utf8');
const REPORTS_FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'spc-today.csv'), 'utf8');

/* ---------- DOM stand-ins ---------- */
const elements = new Map();
function makeNode(tag) {
  const node = {
    tagName: tag, children: [], hidden: false, disabled: false, value: '', className: '',
    style: {}, attrs: {}, onclick: null, onchange: null, _text: '',
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k]; },
    appendChild(child) { this.children.push(child); return child; },
    get textContent() { return this._text + this.children.map(c => c.textContent).join(''); },
    set textContent(v) { this._text = String(v); this.children = []; }
  };
  return node;
}
function el(id) {
  if (!elements.has(id)) elements.set(id, makeNode('div'));
  return elements.get(id);
}
el('outlookDay').value = '1';
el('outlookBtn').disabled = true;
el('reportsBtn').disabled = true;
const document = {
  createElement: tag => makeNode(tag),
  createTextNode: text => ({ textContent: String(text) })
};

/* ---------- Leaflet-shaped stand-in ---------- */
const drawn = { polygons: [], markers: [] };
function group() {
  const children = new Set();
  return {
    addTo() { return this; },
    addLayer(l) { children.add(l); return this; },
    clearLayers() {
      for (const l of children) {
        const list = l.kind === 'polygon' ? drawn.polygons : drawn.markers;
        const i = list.indexOf(l);
        if (i >= 0) list.splice(i, 1);
      }
      children.clear();
      return this;
    }
  };
}
const L = {
  layerGroup: () => group(),
  polygon(latlngs, options) {
    const l = { kind: 'polygon', latlngs, options, addTo(g) { g.addLayer(this); drawn.polygons.push(this); return this; } };
    return l;
  },
  circleMarker(latlng, options) {
    const l = { kind: 'marker', latlng, options, tip: null,
      bindTooltip(content) { this.tip = content; return this; },
      addTo(g) { g.addLayer(this); drawn.markers.push(this); return this; } };
    return l;
  }
};
let view = { s: 34, w: -99, n: 37, e: -95, lat: 35.5, lng: -97 };
const fakeMap = {
  getBounds: () => ({ getSouth: () => view.s, getWest: () => view.w, getNorth: () => view.n, getEast: () => view.e }),
  getCenter: () => ({ lat: view.lat, lng: view.lng })
};

/* ---------- WX stand-in ---------- */
const listeners = Object.create(null);
const fetches = [];
let respond = null;
let discarded = 0;
let mapOpen = false;
const WX = {
  $: id => el(id),
  on(name, fn) { (listeners[name] = listeners[name] || []).push(fn); },
  emit(name, payload) { for (const fn of listeners[name] || []) fn(payload); },
  escapeHtml: s => String(s == null ? '' : s)
    .replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
  stampOf: d => new Date(d).toISOString().slice(11, 16) + ' UTC',
  data: { capHit: false },
  metered: { on: true, tag: s => s },
  discardResponse() { discarded++; return true; },
  async trackedFetch(url, opts) {
    fetches.push({ url, opts });
    return respond(url, opts);
  },
  // Same contract as core.js.
  singleFlight(fn) {
    let active = null;
    return function () {
      if (active) return active;
      const request = Promise.resolve().then(() => fn.apply(this, arguments));
      active = request;
      const clear = () => { if (active === request) active = null; };
      request.then(clear, clear);
      return request;
    };
  },
  mapview: { get map() { return mapOpen ? fakeMap : null; } }
};
function okText(body, status) {
  return { ok: (status || 200) < 400, status: status || 200, text: async () => body };
}

const context = { window: { WX }, WX, L, document, console, Date, Math, JSON, Number, String,
  Object, Array, Set, Map, Promise, AbortController, setTimeout, clearTimeout };
context.window.L = L;
vm.runInNewContext(fs.readFileSync(path.join(root, 'js', 'spc.js'), 'utf8'), context, { filename: 'spc.js' });
const T = WX.test.spc;

// vm-realm arrays/objects have other prototypes; compare by value.
function sameJSON(a, b, msg) { assert.strictEqual(JSON.stringify(a), JSON.stringify(b), msg); }

async function settle() { for (let i = 0; i < 20; i++) await Promise.resolve(); }

(async function main() {
  /* 1. outlook parsing and colour validation */
  {
    const parsed = T.parseOutlook(JSON.parse(OUTLOOK_FIXTURE));
    assert.strictEqual(parsed.ok, true, 'fixture outlook did not parse');
    sameJSON(parsed.areas.map(a => a.label), ['TSTM', 'MRGL', 'SLGT'],
      'areas not ordered by risk, or a degenerate (2-point) ENH ring was not dropped');
    assert.strictEqual(parsed.areas[0].fill, '#c1e9c1', 'SPC fill property was not used');
    assert.strictEqual(parsed.areas[1].stroke, '#005500', 'SPC stroke property was not used');
    assert.strictEqual(parsed.areas[2].fill, '#ffe066', 'an invalid fill was not replaced by SPC\'s SLGT colour');
    assert.strictEqual(parsed.areas[2].stroke, '#ddaa00', 'an invalid stroke was not replaced by SPC\'s SLGT colour');
    assert.strictEqual(parsed.areas[2].polygons[0][0].length, 5, 'a malformed vertex was not dropped');
    sameJSON(parsed.areas[0].polygons[0][0][0], [33, -100], 'rings were not flipped to [lat, lon]');
    assert.strictEqual(parsed.expires, Date.UTC(2026, 9, 5, 12, 0), 'EXPIRE_ISO not parsed');
    assert.strictEqual(parsed.issued, Date.UTC(2026, 9, 4, 16, 30), 'ISSUE_ISO not parsed');
    const compact = T.parseOutlook({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: null,
      properties: { VALID: '202610041200', EXPIRE: '202610051200' } }] });
    assert.strictEqual(compact.ok, true, 'an outlook with no risk areas must be a valid answer');
    assert.strictEqual(compact.areas.length, 0);
    assert.strictEqual(compact.valid, Date.UTC(2026, 9, 4, 12, 0), 'compact VALID not parsed');
    for (const bad of [null, 'x', {}, { type: 'Feature' }, { type: 'FeatureCollection', features: 'no' }]) {
      assert.strictEqual(T.parseOutlook(bad).ok, false, 'a non-outlook was accepted: ' + JSON.stringify(bad));
    }
    assert.strictEqual(T.validColor('#ABC'), '#abc');
    assert.strictEqual(T.validColor('red'), null);
    assert.strictEqual(T.validColor('#12345g'), null);
    assert.strictEqual(T.outlookUrl(2), 'https://www.spc.noaa.gov/products/outlook/day2otlk_cat.nolyr.geojson');
  }

  /* 2. storm-report parsing */
  {
    const parsed = T.parseReports(REPORTS_FIXTURE);
    assert.strictEqual(parsed.ok, true, 'fixture reports did not parse');
    sameJSON(parsed.counts, { tornado: 2, wind: 2, hail: 2 },
      'section counts wrong (bad coordinates / bad time rows must be skipped)');
    const carport = parsed.reports.find(r => r.time === '2030');
    assert.strictEqual(carport.comments, 'Damage to outbuildings, trees and a carport. (OUN)',
      'unquoted commas in comments were not kept together');
    const golf = parsed.reports.find(r => r.time === '1855');
    assert.strictEqual(golf.type, 'hail');
    assert.strictEqual(golf.comments, 'Golf ball hail, reported via social media. (TSA)', 'quoted comment not parsed');
    assert.strictEqual(T.parseReports('<html>Not found</html>').ok, false, 'an HTML page was accepted as reports');
    assert.strictEqual(T.parseReports(null).ok, false);
    const empty = T.parseReports('Time,F_Scale,Location,County,State,Lat,Lon,Comments\r\n' +
      'Time,Speed,Location,County,State,Lat,Lon,Comments\r\nTime,Size,Location,County,State,Lat,Lon,Comments\r\n');
    assert.strictEqual(empty.ok, true, 'a quiet day (headers only) must parse');
    assert.strictEqual(empty.reports.length, 0);
  }

  /* 3. in view only, nearest 300 to the centre */
  {
    const many = [];
    for (let i = 0; i < 600; i++) many.push({ lat: 35 + (i % 30) * 0.05, lon: -97 + Math.floor(i / 30) * 0.05, type: 'wind' });
    many.push({ lat: 45, lon: -80, type: 'hail' });
    const pick = T.selectReports(many, fakeMap.getBounds(), { lat: 35, lng: -97 }, 300);
    assert.strictEqual(pick.inView, 600, 'the out-of-view report was counted');
    assert.strictEqual(pick.shown.length, 300, 'more than 300 were selected');
    const far = Math.max(...pick.shown.map(r => Math.hypot(r.lat - 35, (r.lon + 97) * Math.cos(35 * Math.PI / 180))));
    const left = many.slice(0, 600).filter(r => !pick.shown.includes(r));
    const nearestLeft = Math.min(...left.map(r => Math.hypot(r.lat - 35, (r.lon + 97) * Math.cos(35 * Math.PI / 180))));
    assert.ok(far <= nearestLeft + 1e-9, 'selection was not the nearest 300');
  }

  /* 4. controls: disabled until the map exists; one download per press */
  WX.spc.initUI();
  assert.strictEqual(el('outlookBtn').disabled, true, 'outlook button enabled with no map');
  assert.strictEqual(el('reportsBtn').disabled, true, 'reports button enabled with no map');
  assert.strictEqual(fetches.length, 0, 'initUI spent data');
  mapOpen = true;
  WX.emit('map', { open: true });
  assert.strictEqual(el('outlookBtn').disabled, false, 'outlook button not enabled once the map opened');
  assert.ok(/~10 KB/.test(el('outlookBtn').textContent), 'outlook button does not quote its price');
  assert.ok(/5–140 KB/.test(el('reportsBtn').textContent), 'reports button does not quote its range');
  assert.strictEqual(fetches.length, 0, 'opening the map spent data');

  el('outlookDay').value = '2';
  el('outlookDay').onchange();
  assert.strictEqual(fetches.length, 0, 'choosing a day downloaded by itself');

  respond = () => okText(OUTLOOK_FIXTURE);
  await WX.spc.toggleOutlook();
  assert.strictEqual(fetches.length, 1, 'one press was not exactly one download');
  assert.strictEqual(fetches[0].url, T.outlookUrl(2), 'the selected day was not requested');
  assert.strictEqual(el('outlookBtn').getAttribute('aria-pressed'), 'true');
  assert.strictEqual(el('outlookBtn').textContent, 'Hide outlook');
  assert.ok(drawn.polygons.length === 3, 'outlook polygons not drawn');
  assert.ok(drawn.polygons.every(p => p.options.pane === 'outlookPane'),
    'outlook polygons are not in the pane beneath radar and warnings');
  assert.strictEqual(drawn.polygons[0].options.fillColor, '#c1e9c1');
  assert.strictEqual(el('outlookLegend').hidden, false, 'outlook legend not shown');
  assert.ok(/SLGT/.test(el('outlookLegend').textContent), 'legend missing a category');
  assert.ok(/Day 2 outlook/.test(el('outlookStatus').textContent), 'status does not name the day');

  // Pan: outlook never refetches.
  WX.emit('map:viewsettled');
  assert.strictEqual(fetches.length, 1, 'a pan refetched the outlook');

  // Changing day while shown withdraws it, without a download.
  el('outlookDay').value = '3';
  el('outlookDay').onchange();
  assert.strictEqual(fetches.length, 1, 'changing day while shown downloaded');
  assert.strictEqual(drawn.polygons.length, 0, 'the other day\'s outlook stayed drawn');
  assert.strictEqual(el('outlookBtn').getAttribute('aria-pressed'), 'false');

  // Hide is free.
  await WX.spc.toggleOutlook();
  assert.strictEqual(fetches.length, 2);
  assert.strictEqual(fetches[1].url, T.outlookUrl(3));
  await WX.spc.toggleOutlook();
  assert.strictEqual(fetches.length, 2, 'hiding downloaded');
  assert.strictEqual(drawn.polygons.length, 0, 'hiding left polygons');
  assert.strictEqual(el('outlookLegend').hidden, true, 'hiding left the legend');

  // HTTP failure: nothing drawn, says so, offers retry.
  respond = () => okText('', 503);
  await WX.spc.toggleOutlook();
  assert.strictEqual(fetches.length, 3);
  assert.strictEqual(drawn.polygons.length, 0, 'a failed download drew something');
  assert.ok(/HTTP 503/.test(el('outlookStatus').textContent), 'failure not reported');
  assert.ok(/^Retry outlook/.test(el('outlookBtn').textContent), 'failure does not offer a retry');
  // Network failure (offline, or a CORS refusal).
  respond = () => { throw new TypeError('Failed to fetch'); };
  await WX.spc.toggleOutlook();
  assert.ok(/Download failed/.test(el('outlookStatus').textContent), 'network failure not reported');
  assert.strictEqual(el('outlookBtn').getAttribute('aria-pressed'), 'false');

  /* 5. storm reports: in view, redrawn from memory on pan */
  respond = () => okText(REPORTS_FIXTURE);
  const before = fetches.length;
  await WX.spc.toggleReports();
  assert.strictEqual(fetches.length, before + 1, 'one press was not exactly one download');
  assert.strictEqual(fetches[before].url, 'https://www.spc.noaa.gov/climo/reports/today.csv');
  assert.strictEqual(el('reportsBtn').getAttribute('aria-pressed'), 'true');
  // View 34–37N, 99–95W holds the four Oklahoma reports and Tulsa; Wichita is north of it.
  assert.strictEqual(drawn.markers.length, 5, 'only reports in view should be drawn');
  const tornado = drawn.markers.find(m => m.options.fillColor === '#ff4d4d');
  assert.ok(tornado && /Tornado/.test(tornado.tip), 'tornado marker/tooltip missing');
  const hail = drawn.markers.find(m => /Hail 1\.75 in/.test(m.tip));
  assert.ok(hail, 'hail size was not converted from hundredths of an inch');
  assert.ok(/Tornado 2/.test(el('reportsLegend').textContent) && /Hail 2/.test(el('reportsLegend').textContent),
    'reports legend does not count by type');
  view = { s: 37, w: -98, n: 38, e: -97, lat: 37.5, lng: -97.5 };
  WX.emit('map:viewsettled');
  assert.strictEqual(fetches.length, before + 1, 'a pan refetched the reports');
  assert.strictEqual(drawn.markers.length, 1, 'reports were not redrawn for the new view');
  assert.ok(/Wichita/.test(drawn.markers[0].tip));
  // Tooltip content is escaped feed text.
  respond = () => okText('Time,Speed,Location,County,State,Lat,Lon,Comments\n1900,UNK,<b>x</b>,C,KS,37.5,-97.5,<img src=x onerror=alert(1)>\n');
  await WX.spc.toggleReports();          // hide
  await WX.spc.toggleReports();          // show again: a fresh download
  assert.strictEqual(fetches.length, before + 2);
  assert.ok(!/<img|<b>/.test(drawn.markers[0].tip), 'feed text reached a tooltip unescaped');
  await WX.spc.toggleReports();
  assert.strictEqual(drawn.markers.length, 0, 'hiding left markers');

  /* 6. the map closing mid-download: the late answer commits nothing */
  let release;
  respond = () => new Promise(resolve => { release = () => resolve(okText(REPORTS_FIXTURE)); });
  const pending = WX.spc.toggleReports();
  await settle();
  assert.strictEqual(el('reportsBtn').disabled, true, 'button not busy during a download');
  const signal = fetches[fetches.length - 1].opts.signal;
  mapOpen = false;
  WX.emit('map', { open: false });
  assert.strictEqual(signal.aborted, true, 'closing the map did not abort the download');
  assert.strictEqual(el('reportsBtn').disabled, true, 'button enabled with no map');
  release();
  await pending;
  assert.strictEqual(drawn.markers.length, 0, 'a superseded download drew reports');
  assert.strictEqual(WX.spc.reportsShown, false);
  assert.ok(discarded >= 1, 'the superseded response was not discarded');

  /* 7. wiring: shell list, load order, CSP, meter source, cost rows */
  {
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
    const core = fs.readFileSync(path.join(root, 'js', 'core.js'), 'utf8');
    const serve = fs.readFileSync(path.join(root, 'serve.py'), 'utf8');
    const order = ['js/mapview.js', 'js/spc.js', 'js/ui.js'].map(f => html.indexOf('src="' + f + '"'));
    assert.ok(order.every(i => i > 0) && order[0] < order[1] && order[1] < order[2],
      'js/spc.js must load after mapview.js and before ui.js');
    assert.ok(sw.includes("'js/spc.js'"), 'js/spc.js is not in the offline shell');
    assert.ok(/connect-src[^;]*https:\/\/www\.spc\.noaa\.gov/.test(serve), 'SPC missing from CSP connect-src');
    assert.ok(/key: 'spc', label: 'SPC'/.test(core), 'SPC is not a named source in the DATA panel');
    for (const id of ['spcDetails', 'outlookDay', 'outlookBtn', 'outlookStatus', 'outlookLegend',
      'reportsBtn', 'reportsStatus', 'reportsLegend', 'costOutlook', 'costReports']) {
      assert.ok(html.includes('id="' + id + '"'), 'index.html missing #' + id);
    }
    assert.ok(/<button[^>]*id="outlookBtn"[^>]*disabled/.test(html), 'outlook button not disabled in markup');
    assert.ok(/<button[^>]*id="reportsBtn"[^>]*disabled/.test(html), 'reports button not disabled in markup');
  }

  console.log('PASS SPC outlook/storm reports: defensive parsing, SPC colours, nearest-300 in view, ' +
    'one download per press, no refetch on pan, map-gated buttons, stale-download ownership, and wiring');
})().catch(e => { console.error(e); process.exit(1); });
