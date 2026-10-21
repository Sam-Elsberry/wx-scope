'use strict';
// Share-link build/parse (js/location.js). Offline, no network.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'location.js'), 'utf8');
const el = () => ({ classList: { toggle() {} }, setAttribute() {}, addEventListener() {}, querySelectorAll() { return []; } });
const WX = { $: () => el(), state: { lat: null, lon: null }, store: { get: (k, f) => f, set() {}, del() {} },
  on() {}, emit() {}, hasLocation: () => false };
const ctx = { window: { WX }, WX, document: { addEventListener() {} }, navigator: {},
  location: { href: 'http://localhost/', protocol: 'http:', origin: 'http://localhost' }, console, URL, AbortController };
ctx.window.window = ctx.window;
vm.runInNewContext(source, ctx, { filename: 'location.js' });
const { build, parse } = WX.location.shareLink;

const url = build(35.123456, -97.98765, 'vel', 'http://h/p/index.html#old');
assert.strictEqual(url, 'http://h/p/index.html#lat=35.1235&lon=-97.9877&product=vel');
assert.deepStrictEqual(JSON.parse(JSON.stringify(parse(url.slice(url.indexOf('#'))))), { lat: 35.1235, lon: -97.9877, product: 'vel' });
assert.strictEqual(build(0, 0, 'bogus', 'x'), 'x#lat=0.0000&lon=0.0000&product=refl');
assert.strictEqual(build(91, 0, 'refl', 'x'), null);
assert.strictEqual(build(NaN, 0, 'refl', 'x'), null);
assert.strictEqual(parse('#lat=35&lon=-97').product, null);
for (const bad of ['', '#', '#lat=91&lon=0', '#lat=0&lon=181', '#lat=abc&lon=1', '#lat=1e1&lon=1', '#lat=&lon=1',
  '#lat=35', '#lon=1', '#lat=Infinity&lon=1', '#lat=35&lon=-97&&x', '#garbage', '#lat=1&lon=2' + 'x'.repeat(300)]) {
  assert.strictEqual(parse(bad), null, 'should reject ' + bad);
}
assert.strictEqual(parse('#lat=35&lon=-97&product=sat').product, null);

// Typed coordinate boxes share parse's decimal rule: no hex/exponent/binary.
// (Via the form: locSetBtn reads coordinateInput.)
function boot(hash, saved) {
  const els = {};
  const $ = id => els[id] || (els[id] = { value: '', textContent: '', hidden: false, disabled: false, classList: { toggle() {} },
    setAttribute() {}, addEventListener() {}, contains() { return false; }, querySelectorAll() { return []; }, querySelector() { return null; } });
  const store = new Map(saved ? [['location', saved]] : []);
  const W = { $, state: { lat: null, lon: null }, store: { get: (k, f) => store.has(k) ? store.get(k) : f, set: (k, v) => store.set(k, v), del: k => store.delete(k) },
    on() {}, emit() {}, hasLocation: () => Number.isFinite(W.state.lat), escapeHtml: String, fmtBytes: String, registerApiPath() {},
    gazetteer: { available: () => true, ready: () => false, loadFromCache: async () => false, PLACES_BYTES: 1, ZIPS_BYTES: 1 } };
  const c = { window: { WX: W }, WX: W, document: { addEventListener() {}, body: { classList: { toggle() {} } } }, navigator: {},
    history: { replaceState() {} }, location: { href: 'http://localhost/', protocol: 'http:', origin: 'http://localhost', pathname: '/', search: '', hash },
    console, URL, AbortController, setTimeout, clearTimeout };
  vm.runInNewContext(source, c, { filename: 'location.js' });
  W.location.initUI();
  return { W, $, store };
}
const home = { lat: 35.2, lon: -97.5, source: 'manual', name: null };
const shared = boot('#lat=40.5&lon=-75.25', home);
assert.strictEqual(shared.W.state.lat, 40.5, 'share link did not show the shared place');
assert.deepStrictEqual(JSON.parse(JSON.stringify(shared.store.get('location'))), home, 'share link overwrote the saved home');
for (const [lat, lon, ok] of [['0x1F', '10', false], ['1e1', '10', false], ['0b11', '10', false], ['', '10', false], ['35', '-97.5164', true], [' .5 ', '+1', true], ['-9.5164', '1', true]]) {
  const t = boot('', null);
  t.$('latIn').value = lat; t.$('lonIn').value = lon; t.$('locSetBtn').onclick();
  assert.strictEqual(Number.isFinite(t.W.state.lat), ok, 'coordinate box ' + lat + ',' + lon);
  if (ok) assert.strictEqual(t.W.state.lat, Number(lat.trim()));
}
console.log('share-link tests passed');
