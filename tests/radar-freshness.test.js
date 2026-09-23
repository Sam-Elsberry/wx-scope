'use strict';

// C03/C04/C05. The layer plumbing is Leaflet-bound, but the three decisions
// that actually went wrong are not: how a metadata response is classified,
// what clock freshness is measured against, and whether a product switch tears
// the old imagery down before adopting the new identity.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'js', 'radar.js'), 'utf8');

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, textContent: '', innerHTML: '', className: '', hidden: false, checked: false,
    value: '', disabled: false, style: {},
    classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}
  });
  return elements.get(id);
}

let fetchCount = 0;
let respond = () => { throw new Error('no responder installed'); };

function headers(map) {
  return { get(name) { return Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null; } };
}

// #38: IEM's Date is not CORS-safelisted and IEM does not expose it, so the
// single-site metadata comes through serve.py, which forwards IEM's own clock
// as X-Upstream-Date. Its plain `date` is serve.py's, i.e. the device clock.
function dated(extra) {
  return Object.assign({ headers: headers({ 'x-upstream-date': new Date().toUTCString() }) }, extra);
}

function corsFiltered(extra) {
  return Object.assign({ headers: headers({}) }, extra);
}

// What serve.py answers when upstream sent no Date: its own Date only, never
// substituted into X-Upstream-Date. (serve.py omits even that, but a page
// must not depend on the server's restraint.)
function ownClockOnly(extra) {
  return Object.assign({ headers: headers({ date: new Date().toUTCString() }) }, extra);
}

const WX = {
  $: element,
  data: { capHit: false },
  state: { lat: 35.3, lon: -97.6 },
  store: {
    get(key, fallback) { return fallback; }, set() {}, del() {},
    typed(key, accept, fallback) { return fallback; },
    bool(key, fallback) { return fallback === true; },
    pick(key, allowed, fallback) { return fallback; },
    int(key, min, max, fallback) { return fallback; }
  },
  nexrad: { iemId: site => String(site).replace(/^K/, ''), nearest: () => [] },
  Poller() { return { running: false, fails: 0, intervalMs: 0, stop() {}, start() {}, runNow() {}, retune() {} }; },
  mapview: { map: null },
  measuredTileBytes: () => null,
  fmtAge: seconds => Math.round(seconds) + 's',
  fmtBytes: bytes => bytes + ' B',
  timeOf: () => '12:00 PM',
  on() {}, emit() {},
  async trackedFetch(url) { fetchCount++; return respond(url); },
  test: {}
};

const windowObject = { WX, addEventListener() {} };
vm.runInNewContext(source, {
  window: windowObject, document: { body: { classList: { toggle() {} } } },
  URL, Date, Math, Number, Object, Array, Set, Map, String, Promise, console,
  setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {}
}, { filename: 'radar.js' });

const T = WX.test;

(async () => {
  /* ---------- F19: composite timestamps are strict source identities ---------- */

  const compositeNow = Math.floor(Date.now() / 1000);
  const compositePayload = past => ({
    host: 'https://tilecache.rainviewer.com', radar: { past }
  });
  const frame = (time, suffix) => ({ time, path: '/v2/radar/' + (suffix || time.toString(16)) });
  const cleanComposite = T.compositeData(compositePayload([
    frame(compositeNow - 600, 'abc1'), frame(compositeNow - 300, 'abc2')
  ]));
  assert.ok(cleanComposite && cleanComposite.radar.past.length === 2,
    'strict composite validation rejected an ordered numeric history');

  for (const malformed of [null, '', [], true, String(compositeNow), NaN, Infinity,
    compositeNow - 0.5, 946684799, compositeNow + 24 * 60 * 60 + 1]) {
    assert.strictEqual(T.compositeData(compositePayload([
      { time: malformed, path: '/v2/radar/abc1' }, frame(compositeNow - 300, 'abc2')
    ])), null, 'coercible/implausible composite time was accepted: ' + String(malformed));
  }
  assert.strictEqual(T.compositeData(compositePayload([
    frame(compositeNow - 300, 'abc1'), frame(compositeNow - 300, 'abc2')
  ])), null, 'duplicate composite epochs were accepted');
  assert.strictEqual(T.compositeData(compositePayload([
    frame(compositeNow - 300, 'abc1'), frame(compositeNow - 600, 'abc2')
  ])), null, 'descending composite epochs were accepted');
  assert.strictEqual(T.compositeData(compositePayload(Array.from({ length: 33 }, (_, i) =>
    frame(compositeNow - (33 - i) * 60, (1000 + i).toString(16))
  ))), null, 'an unbounded composite frame array was accepted');

  /* ---------- C03: an outage is not a "no data" answer ---------- */

  // The classifier's objects are created inside the sandbox, so compare their
  // fields rather than their identity-bearing prototypes.
  async function classify(siteId) {
    const result = await T.radarFetchValidTime(siteId, 'N0B');
    return {
      ok: result.ok,
      epoch: result.epoch === undefined ? undefined : result.epoch,
      clockVerified: result.clockVerified
    };
  }

  respond = () => { throw new Error('network down'); };
  assert.strictEqual((await classify('AAA')).ok, false,
    'a rejected fetch was reported as an answer about the site');

  respond = () => dated({ ok: false, status: 500 });
  assert.strictEqual((await classify('BBB')).ok, false,
    'a 500 was reported as an answer about the site');

  respond = () => dated({ ok: false, status: 404 });
  const notPublishing = await classify('CCC');
  assert.strictEqual(notPublishing.ok, true,
    'a 404 is the source saying this site publishes no current product, not a failure');
  assert.strictEqual(notPublishing.epoch, null);

  // A 404 with no forwarded clock is not IEM speaking: a server without the
  // pass-through answers every /iem/ path that way.
  respond = () => corsFiltered({ ok: false, status: 404 });
  assert.strictEqual((await classify('CCD')).ok, false,
    'a 404 from a server without the IEM pass-through was read as "site not publishing"');

  // The request is same-origin, and never goes to IEM directly.
  let asked = null;
  respond = url => { asked = url; return dated({ ok: false, status: 404 }); };
  await classify('TLX');
  assert.strictEqual(asked, 'iem/ridge/TLX/N0B_0.json',
    'single-site metadata did not go through the same-origin pass-through');

  respond = () => dated({ ok: true, status: 200, json() { return Promise.reject(new Error('bad json')); } });
  assert.strictEqual((await classify('DDD')).ok, false,
    'an unparseable body was reported as an answer about the site');

  const scanEpoch = Math.floor(Date.now() / 1000) - 240;
  respond = () => dated({
    ok: true, status: 200,
    async json() { return { meta: { valid: new Date(scanEpoch * 1000).toISOString() } }; }
  });
  const good = await classify('EEE');
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.epoch, scanEpoch, 'a valid scan time did not survive classification');
  assert.strictEqual(good.clockVerified, true, 'an explicitly exposed source clock was discarded');

  respond = () => dated({ ok: true, status: 200, async json() { return { meta: {} }; } });
  const empty = await classify('FFF');
  assert.strictEqual(empty.ok, true,
    'a published file with no valid time is still an answer about the site');
  assert.strictEqual(empty.epoch, null);

  // Browser-realistic CORS filtering: the server sent Date, but it was not in
  // Access-Control-Expose-Headers, so Headers.get() cannot reveal it.
  respond = () => corsFiltered({
    ok: true, status: 200,
    async json() { return { meta: { valid: new Date(scanEpoch * 1000).toISOString() } }; }
  });
  const filtered = await classify('GGG');
  assert.strictEqual(filtered.clockVerified, false,
    'a CORS-filtered Date header was treated as a verified source clock');

  // The proxied response's own Date is serve.py's, which is this device's
  // clock. It must never stand in for IEM's.
  respond = () => ownClockOnly({
    ok: true, status: 200,
    async json() { return { meta: { valid: new Date(scanEpoch * 1000).toISOString() } }; }
  });
  const ownClock = await classify('GGH');
  assert.strictEqual(ownClock.clockVerified, false,
    'the local server\'s own Date was accepted as the IEM source clock');

  fetchCount = 0;
  const unverifiable = await T.radarResolveSite([{ site: 'KTLX', distKm: 20 }], 'N0B', 0, false);
  assert.strictEqual(unverifiable.clockUnverified, true,
    'single-site imagery was accepted without a browser-readable source clock');
  assert.strictEqual(fetchCount, 1, 'clock verification failure triggered pointless fallback probes');

  /* ---------- C03: an outage probes one site, not three ---------- */

  const pool = [{ site: 'KTLX', distKm: 20 }, { site: 'KFDR', distKm: 140 }, { site: 'KVNX', distKm: 160 }];

  fetchCount = 0;
  respond = () => { throw new Error('network down'); };
  const failed = await T.radarResolveSite(pool, 'N0B', 0, false);
  assert.strictEqual(failed.failed, true, 'a transport failure was not reported as a failure');
  assert.strictEqual(failed.site, null);
  assert.strictEqual(fetchCount, 1,
    'an outage still walked the site list: ' + fetchCount + ' metadata requests for one poll');

  fetchCount = 0;
  let answered = 0;
  respond = () => {
    // First site publishes nothing; the second has a current scan.
    if (++answered === 1) return dated({ ok: false, status: 404 });
    return dated({
      ok: true, status: 200,
      async json() { return { meta: { valid: new Date().toISOString() } }; }
    });
  };
  const walked = await T.radarResolveSite(pool, 'N0S', 0, false);
  assert.ok(!walked.failed, 'a genuine no-product answer was mistaken for a failure');
  assert.strictEqual(walked.site && walked.site.site, 'KFDR', 'the resolver did not walk to the next site');
  assert.strictEqual(fetchCount, 2, 'walking out cost more probes than sites tried');

  /* ---------- C04: freshness follows the source clock ---------- */

  const HOUR = 3600 * 1000;

  // A device an hour fast used to reject a five-minute-old scan as too old.
  const currentScan = Math.floor((Date.now() - HOUR) / 1000) - 300;
  assert.strictEqual(T.radarIsFresh(currentScan, HOUR), true,
    'a current scan was refused because the device clock runs fast');
  assert.strictEqual(T.radarIsFresh(currentScan, null), false,
    'a single-site scan was accepted using an unverified device clock');

  // A device an hour slow used to accept a scan almost two hours old and draw it.
  const oldScan = Math.floor((Date.now() + HOUR) / 1000) - 100 * 60;
  assert.strictEqual(T.radarIsFresh(oldScan, -HOUR), false,
    'a 100-minute-old scan was accepted because the device clock runs slow');
  assert.strictEqual(T.radarIsFresh(oldScan, null), false,
    'the CORS-filtered slow-clock case still accepts unverifiable imagery');

  // An arbitrarily future timestamp has a negative age and used to pass.
  assert.strictEqual(T.radarIsFresh(Math.floor(Date.now() / 1000) + 2 * 3600, 0), false,
    'a scan stamped two hours in the future was accepted as current');
  assert.strictEqual(T.radarIsFresh(Math.floor(Date.now() / 1000) - 120, 0), true,
    'an ordinary two-minute-old scan was refused');
  assert.strictEqual(T.radarIsFresh(null, 0), false);

  /* ---------- C03/C05: the ordering guarantees the layer code depends on ---------- */

  const check = source.slice(source.indexOf('async function check()'),
    source.indexOf('/* ================= product switching'));
  assert.ok(/if \(!result\.ok\) \{[\s\S]*?return false;/.test(check),
    'a failed single-site metadata request no longer makes the poller back off');
  assert.ok(/ageSiteFrame\(/.test(check),
    'a transport failure still discards the last verified layer instead of ageing it');

  const switching = source.slice(source.indexOf('async function switchProduct(next)'),
    source.indexOf('/* ================= polling'));
  // The `if (opening)` branch relabels and returns without loading anything, so
  // the ordering that matters is inside the open path: teardown, then relabel,
  // then the awaited load.
  const openPath = switching.slice(switching.indexOf('// just remember the preference'));
  const teardown = openPath.indexOf('discardProduct(previous);');
  const relabel = openPath.indexOf("$('radarStateTag').textContent = P().tag;");
  const load = openPath.indexOf('await openSiteProduct');
  assert.ok(teardown >= 0, 'a product switch no longer tears the outgoing product down');
  assert.ok(relabel > teardown,
    'the product tag is adopted before the outgoing imagery is removed, so a failed switch can ' +
    'leave one product\'s picture under another product\'s label');
  assert.ok(load > teardown,
    'the incoming product is loaded before the outgoing one is committed off the map');
  assert.ok(/catch \(e\)[\s\S]*discardProduct\(next\)/.test(switching),
    'a failed product switch does not leave an explicit empty state');

  console.log('PASS radar metadata classification, outage probe count, forwarded source-clock safety, ' +
    'and transactional product switching');
})().catch(err => {
  console.error('FAIL ' + (err && err.message));
  process.exitCode = 1;
});
