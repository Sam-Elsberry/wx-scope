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
console.log('share-link tests passed');
