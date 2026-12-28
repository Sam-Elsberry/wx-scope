'use strict';

/* Satellite (GOES via NASA GIBS) and the local solar clock.

   The three things worth pinning here are the three that would fail quietly.

   1. Frame times are built by stepping back from a *source-stated* timestamp
      on a ten-minute grid. Build them from the device clock instead and a
      machine an hour out asks GIBS for times that do not exist yet, gets 404
      for every one, and shows an empty map that looks like clear sky.

   2. `Layer-Time-Actual` is the whole reason this source was chosen over the
      closer-to-hand ones: it is the source stating, readably, which imagery it
      just served. If that header stops being read, or is quietly replaced by a
      device-clock guess, the app is back to the failure mode the IEM comments
      in radar.js exist to prevent.

   3. Solar noon depends on longitude with a sign that is easy to get backwards
      and does not fail loudly when you do — it returns a sunrise and a sunset
      drawn from opposite halves of the day, both of which look like plausible
      times until you notice sunset comes first.

   Plus the product table itself: satellite must not inherit the radar's
   staleness thresholds, because GIBS runs half an hour behind by design and
   every healthy frame would be painted STALE. */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

/* ---------- core.js, for WX.sun ---------- */

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, innerHTML: '', textContent: '', hidden: false, checked: false,
    disabled: false, value: '', className: '', style: {},
    onclick: null, onchange: null, oninput: null,
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {}, getAttribute() { return null; }
  });
  return elements.get(id);
}

const storage = new Map();
const coreWX = { $: element };
const coreContext = {
  window: { WX: coreWX, addEventListener() {} },
  document: { hidden: false, addEventListener() {}, getElementById: element },
  localStorage: {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); },
    removeItem(k) { storage.delete(k); },
    key(i) { return Array.from(storage.keys())[i] || null; },
    get length() { return storage.size; }
  },
  location: { href: 'http://localhost/', origin: 'http://localhost' },
  navigator: { onLine: true },
  performance: { now: () => 0, getEntriesByType: () => [] },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, DOMException, console, AbortController,
  setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
  fetch: () => Promise.reject(new Error('no network in this test'))
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8'),
  coreContext, { filename: 'core.js' });

const sun = coreContext.window.WX.sun;

/* ---------- S01: solar noon takes the longitude sign the right way ---------- */

// Published times, checked to the minute. Oklahoma City and Sydney sit on
// opposite sides of the prime meridian and opposite hemispheres, so a flipped
// longitude term or a flipped latitude term shows up in one of them.
const SOLAR_CASES = [
  // name, lat, lon, instant, expected sunrise UTC, expected sunset UTC
  ['Oklahoma City', 35.47, -97.52, '2026-06-21T18:00:00Z', '11:16', '01:49'],
  ['Seattle', 47.61, -122.33, '2026-06-21T18:00:00Z', '12:13', '04:11'],
  ['Miami', 25.76, -80.19, '2026-12-21T17:00:00Z', '12:04', '22:35'],
  ['Sydney', -33.87, 151.21, '2026-06-21T02:00:00Z', '21:01', '06:54']
];

for (const [name, lat, lon, iso, rise, set] of SOLAR_CASES) {
  const t = sun.times(lat, lon, Date.parse(iso));
  assert.ok(t, name + ': expected solar times');
  const hhmm = epoch => new Date(epoch * 1000).toISOString().slice(11, 16);
  // One minute of slack: this is the simplified equation of centre, and the
  // published figures round differently anyway.
  const near = (got, want) => {
    const m = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
    const d = Math.abs(m(got) - m(want));
    return Math.min(d, 1440 - d) <= 1;
  };
  assert.ok(near(hhmm(t.sunrise), rise),
    name + ': sunrise ' + hhmm(t.sunrise) + ' should be near ' + rise);
  assert.ok(near(hhmm(t.sunset), set),
    name + ': sunset ' + hhmm(t.sunset) + ' should be near ' + set);
  // Sunset after sunrise as absolute instants. A sign error passes the two
  // checks above only by accident and fails this one every time.
  assert.ok(t.sunset > t.sunrise, name + ': sunset must follow sunrise');
}

/* ---------- S02: day/night is right at every hour, not just the afternoon ----------
   The day-selection rounding and the solar-noon offset have to be the same
   term. When they were written out separately with opposite signs, every hour
   after local noon rolled onto the following solar day and reported broad
   daylight as night. Walking a whole day catches that; spot-checking one
   instant does not. */
{
  const lat = 35.47, lon = -97.52;
  const dayStart = Date.parse('2026-06-21T00:00:00Z');
  const reference = sun.times(lat, lon, Date.parse('2026-06-21T18:00:00Z'));
  let flips = 0;
  for (let m = 0; m < 24 * 60; m++) {
    const at = dayStart + m * 60000;
    const nowS = at / 1000;
    const state = sun.times(lat, lon, at).state;
    // Independently derived truth: the reference day's own sunrise and sunset.
    const expected = nowS >= reference.sunrise && nowS <= reference.sunset ? 'day' : 'night';
    // Compare only within twelve hours either side of the reference day's own
    // solar noon. Outside that the correct answer belongs to the neighbouring
    // solar day: 00:00Z on the 21st is still the evening of the 20th in
    // Oklahoma, and daylight there is right rather than wrong.
    if (Math.abs(nowS - reference.transit) <= 12 * 3600) {
      assert.strictEqual(state, expected,
        'state at ' + new Date(at).toISOString() + ' should be ' + expected);
    }
    if (m && state !== sun.times(lat, lon, at - 60000).state) flips++;
  }
  assert.strictEqual(flips, 2, 'a mid-latitude summer day has exactly two transitions');
  assert.strictEqual(sun.isDark(lat, lon, Date.parse('2026-06-21T18:00:00Z')), false,
    '1pm local in June is not dark');
  assert.strictEqual(sun.isDark(lat, lon, Date.parse('2026-06-21T07:00:00Z')), true,
    '2am local is dark');
}

/* ---------- S03: the next sunrise is always ahead of you ----------
   Nearest-noon rounding cannot reach tomorrow's sunrise from 10pm, so the
   plain `sunrise` field is fifteen hours in the past at exactly the hour
   someone asks how long until light. `nextSunrise` is the one a countdown may
   subtract from the clock. */
{
  const lat = 35.47, lon = -97.52;
  for (const iso of [
    '2026-08-23T02:45:00Z',   // late evening, past sunset
    '2026-08-23T05:00:00Z',   // local midnight
    '2026-08-23T09:00:00Z',   // pre-dawn
    '2026-08-23T18:00:00Z'    // early afternoon
  ]) {
    const at = Date.parse(iso);
    const t = sun.times(lat, lon, at);
    assert.ok(t.nextSunrise * 1000 > at || t.state === 'day',
      iso + ': nextSunrise must be in the future while it is dark, got ' +
      new Date(t.nextSunrise * 1000).toISOString());
    if (t.state === 'night') {
      // And it must be the *next* one, not one an arbitrary number of days out.
      assert.ok(t.nextSunrise * 1000 - at < 24 * 3600 * 1000,
        iso + ': nextSunrise should be within a day');
    }
  }
  // Before sunrise the coming sunrise is simply today's; no roll is wanted.
  const preDawn = sun.times(lat, lon, Date.parse('2026-08-23T09:00:00Z'));
  assert.strictEqual(preDawn.nextSunrise, preDawn.sunrise,
    'before dawn the next sunrise is the one this solar day already names');
  // After sunset it must have rolled.
  const evening = sun.times(lat, lon, Date.parse('2026-08-23T02:45:00Z'));
  assert.ok(evening.nextSunrise > evening.sunrise,
    'after sunset the next sunrise must roll to the following solar day');
}

/* ---------- S04: the polar cases are named, not invented ---------- */
{
  const summer = sun.times(78.22, 15.63, Date.parse('2026-06-21T12:00:00Z'));
  assert.strictEqual(summer.state, 'polar-day');
  assert.strictEqual(summer.sunrise, null, 'no sunrise should be reported when there is none');
  assert.strictEqual(summer.sunset, null);
  assert.strictEqual(sun.isDark(78.22, 15.63, Date.parse('2026-06-21T12:00:00Z')), false);

  const winter = sun.times(78.22, 15.63, Date.parse('2026-12-21T12:00:00Z'));
  assert.strictEqual(winter.state, 'polar-night');
  assert.strictEqual(winter.sunrise, null);
  assert.strictEqual(sun.isDark(78.22, 15.63, Date.parse('2026-12-21T12:00:00Z')), true);
}

/* ---------- S05: no location is not darkness ----------
   Callers add an explanation from isDark(). An explanation invented out of a
   missing location is worse than no explanation. */
assert.strictEqual(sun.times(NaN, -97), null);
assert.strictEqual(sun.times(35, undefined), null);
assert.strictEqual(sun.isDark(undefined, undefined), false);
assert.strictEqual(sun.isDark(null, null), false);

console.log('PASS solar clock: longitude sign, all-day state, polar cases, unknown location');

/* ---------- radar.js, for the satellite frame model ---------- */

const radarWX = {
  $: element,
  state: { lat: 35.47, lon: -97.52 },
  data: { capHit: false },
  mapview: { map: null, ensure() {}, destroy() {}, invalidate() {} },
  nexrad: { nearest: () => [], iemId: s => s },
  alerts: { activeFeatures: [] },
  location: { cancelPicking() {} },
  sun: coreContext.window.WX.sun,
  geo: coreContext.window.WX.geo,
  store: {
    get(k, f) { return f; }, set() {}, del() {},
    bool(k, f) { return f === true; },
    int(k, min, max, f) { return f; },
    pick(k, allowed, f) { return f; }
  },
  on() {}, emit() {},
  fmtBytes: n => n + 'B', fmtAge: n => n + 's', timeOf: n => 't' + n, clockOf: n => 't' + n,
  measuredTileBytes: () => 0,
  Poller: () => ({ running: false, fails: 0, intervalMs: 0, start() {}, stop() {}, runNow() {}, retune() {} }),
  trackedFetch: () => Promise.reject(new Error('no network in this test')),
  test: {}
};
const radarContext = {
  window: { WX: radarWX, addEventListener() {} },
  document: { getElementById: element, body: { classList: { toggle() {} } } },
  L: { tileLayer: () => ({ on() {}, addTo() { return this; }, setOpacity() {} }) },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, DOMException, console,
  setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'radar.js'), 'utf8'),
  radarContext, { filename: 'radar.js' });

const T = radarWX.test;

/* ---------- S06: the product table keeps satellite off the radar's clock ----------
   GIBS publishes roughly half an hour behind real time by design. Judged
   against the radar's 30-minute STALE line, every healthy satellite frame
   would be painted red, which is how a warning colour stops meaning anything. */
{
  const shape = T.radarProductShape();
  assert.deepStrictEqual(Object.keys(shape).sort(),
    ['refl', 'sat', 'satir', 'site', 'vel'], 'five products, two families');

  for (const key of ['refl', 'site', 'vel']) {
    assert.strictEqual(shape[key].family, 'radar', key + ' is a radar product');
  }
  for (const key of ['sat', 'satir']) {
    assert.strictEqual(shape[key].family, 'satellite', key + ' is a satellite product');
    assert.strictEqual(shape[key].source, 'gibs');
    assert.strictEqual(shape[key].kind, 'frames', 'satellite is scrubbable');
    assert.ok(shape[key].staleWarnS > shape.refl.staleWarnS,
      key + ' must not inherit the radar staleness warning threshold');
    assert.ok(shape[key].staleBadS > shape.refl.staleBadS,
      key + ' must not inherit the radar STALE threshold');
    // Above the ~60 minute worst-case lag observed from the live service, so a
    // healthy frame is never painted stale, and below anything that would hide
    // a genuinely stopped ingest.
    assert.ok(shape[key].staleWarnS >= 75 * 60, key + ' would warn on a healthy frame');
    assert.ok(shape[key].staleBadS <= 4 * 60 * 60, key + ' would hide a stopped ingest');
    assert.ok(shape[key].staleBadS > shape[key].staleWarnS, key + ' thresholds are ordered');
  }

  // The single-site products publish one scan and must stay unscrubbable.
  assert.strictEqual(shape.site.kind, 'site');
  assert.strictEqual(shape.vel.kind, 'site');

  // Three genuinely different claims about time, so three different words.
  assert.strictEqual(shape.refl.readout, 'image');
  assert.strictEqual(shape.site.readout, 'scan');
  assert.strictEqual(shape.sat.readout, 'image');

  /* No synthetic imagery. GeoColor is the obvious, prettiest GOES product on
     GIBS and is deliberately not used: after dark it composites a *static*
     city-lights base map under the infrared, so the picture shows lights that
     are not being observed and would not go out in a blackout. On a map that
     refuses to draw a radar scan it cannot date, painted-on content is the
     same error wearing better clothes. Pinned here because the pull to switch
     back for the nicer screenshot is real. */
  const PRODUCTS_FOR_TEST = T.satelliteLayerIds();
  const layerIds = JSON.stringify(PRODUCTS_FOR_TEST);
  assert.ok(!/GeoColor/i.test(layerIds),
    'GeoColor paints invented city lights on its night side; this app draws observations');
  for (const key of ['sat', 'satir']) {
    assert.ok(/Band\d/.test(PRODUCTS_FOR_TEST[key].east) && /Band\d/.test(PRODUCTS_FOR_TEST[key].west),
      key + ' should name a numbered ABI band, which is a measurement rather than a rendering');
  }

  // GIBS truncates these pyramids at different levels; asking above them
  // returns HTTP 400, and quoting the wrong one misprices every view.
  assert.strictEqual(shape.sat.nativeZoom, 7, 'red visible is GoogleMapsCompatible_Level7');
  assert.strictEqual(shape.satir.nativeZoom, 6, 'band 13 is GoogleMapsCompatible_Level6');
}

/* ---------- S07: frame times come off the source clock, not this one ---------- */
{
  const latest = Math.floor(Date.parse('2026-08-23T01:40:00Z') / 1000);
  const frames = T.satelliteFrames(latest);

  assert.strictEqual(frames.length, T.satelliteFrameCount);
  assert.strictEqual(frames[frames.length - 1].time, latest,
    'the newest frame is exactly the time the source stated');
  assert.strictEqual(frames[0].time, latest - (T.satelliteFrameCount - 1) * T.satelliteCadenceS);

  // Ascending, evenly spaced on the published grid — the loop, the scrubber
  // and pruneStaleFrames all assume both.
  for (let i = 1; i < frames.length; i++) {
    assert.strictEqual(frames[i].time - frames[i - 1].time, T.satelliteCadenceS,
      'frames sit on the ten-minute grid');
  }

  // The timestamp goes into the tile path, so its exact spelling is part of
  // the request. GIBS wants whole seconds with a Z and no fractional part; a
  // stray ".000" is a 400 rather than a graceful fallback.
  for (const f of frames) {
    assert.match(f.iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
      'ISO form must match the GIBS time dimension exactly, got ' + f.iso);
    assert.strictEqual(Math.floor(Date.parse(f.iso) / 1000), f.time,
      'the printed time and the epoch must be the same instant');
  }

  // A frame list built now must not depend on when "now" is. Same input,
  // same output, whatever this machine believes the time to be.
  assert.deepStrictEqual(T.satelliteFrames(latest), frames,
    'frame construction is a pure function of the source timestamp');
}

/* ---------- S08: the imagery time is read from the source, or refused ----------
   This is the header that makes GIBS safe to draw. Reading it wrongly, or
   falling back to a guess when it is absent, puts the app back in the
   plausible-but-wrong territory the IEM products are fenced off from. */
{
  const headers = map => ({ get: name => (name in map ? map[name] : null) });

  assert.strictEqual(
    T.satelliteTimeOf({ headers: headers({ 'layer-time-actual': '2026-08-23T01:40:00Z' }) }),
    Math.floor(Date.parse('2026-08-23T01:40:00Z') / 1000),
    'a stated observation time is used as given');

  // Absent, unparseable, or a response with no headers at all: all of these
  // mean "no imagery identity", and none of them may become a device-clock
  // guess. openSatellite turns null into a thrown error and draws nothing.
  assert.strictEqual(T.satelliteTimeOf({ headers: headers({}) }), null,
    'a missing header is not a reason to guess');
  assert.strictEqual(T.satelliteTimeOf({ headers: headers({ 'layer-time-actual': 'soon' }) }), null,
    'an unparseable header is not a reason to guess');
  assert.strictEqual(T.satelliteTimeOf({}), null);
  assert.strictEqual(T.satelliteTimeOf(null), null);
}

/* ---------- S09: the proposed satellite follows the longitude ----------
   Both are always offered; this only decides which is proposed. Getting it
   backwards is not an error, it is a permanently smeared limb view. */
{
  assert.strictEqual(T.satelliteDefaultGoes(-80), 'east', 'Miami looks east');
  assert.strictEqual(T.satelliteDefaultGoes(-97.5), 'east', 'Oklahoma still looks east');
  assert.strictEqual(T.satelliteDefaultGoes(-122.3), 'west', 'Seattle looks west');
  assert.strictEqual(T.satelliteDefaultGoes(-160), 'west', 'Hawaii looks west');
  assert.strictEqual(radarWX.goesSource.defaultSatellite(144.8), 'west', 'Guam looks west');
  assert.strictEqual(T.satelliteDefaultGoes(179), 'west', 'western Aleutians look west');
  assert.strictEqual(T.satelliteDefaultGoes(-179), 'west', 'both sides of the date line agree');
  assert.strictEqual(T.satelliteDefaultGoes(-104), 'east', 'the existing cutoff stays east');
  assert.strictEqual(T.satelliteDefaultGoes(1), 'east', 'Greenwich is not the date line');
  // An unknown longitude must resolve to something rather than throwing while
  // building a caption; east is the larger CONUS footprint.
  assert.strictEqual(T.satelliteDefaultGoes(NaN), 'east');
  assert.strictEqual(T.satelliteDefaultGoes(undefined), 'east');
}

(async () => {

/* ---------- S10: the tile probed is the tile the layer will ask for ---------- */
{
  // Standard slippy scheme. Oklahoma City at zoom 6 lands in the tile that
  // covers the southern plains; the point of checking a known value is that a
  // transposed x/y would still produce a plausible-looking pair.
  // Field by field: the object is built inside the VM context, so its
  // prototype is not the host's and deepStrictEqual would reject it for that
  // rather than for its contents.
  const tileIs = (got, x, y, why) => {
    assert.strictEqual(got.x, x, why + ' (column)');
    assert.strictEqual(got.y, y, why + ' (row)');
  };
  tileIs(T.satelliteTileAt(0, 0, 1), 1, 1, 'the origin sits at the corner of the four zoom-1 tiles');
  tileIs(T.satelliteTileAt(0, -180, 1), 0, 1, 'the antimeridian is the western column');
  tileIs(T.satelliteTileAt(85, -180, 2), 0, 0, 'the far north-west is tile 0,0');
  const okc = T.satelliteTileAt(35.47, -97.52, 6);
  assert.strictEqual(okc.x, 14, 'Oklahoma City column at zoom 6');
  assert.strictEqual(okc.y, 25, 'Oklahoma City row at zoom 6');
  // The poles are outside the Mercator domain; clamping keeps the probe on a
  // tile that exists rather than asking for row -1 or 2^z.
  for (const [lat, lon, z] of [[90, 0, 3], [-90, 0, 3], [0, 180, 3], [0, -180, 3]]) {
    const t = T.satelliteTileAt(lat, lon, z);
    assert.ok(t.x >= 0 && t.x < Math.pow(2, z), 'column in range for ' + lat + ',' + lon);
    assert.ok(t.y >= 0 && t.y < Math.pow(2, z), 'row in range for ' + lat + ',' + lon);
  }
}

/* ---------- S11: the newest stated time is a high-water mark, not a promise ----------
   Verified against the live service: GIBS advertised 02:20Z as its newest
   imagery while an explicit request for 02:20Z answered 404 at every zoom.
   Discovering that by loading tiles would be the expensive way to find out —
   Resource Timing cannot see an HTTP status, so each 404 would be charged to
   the meter as a whole tile and invent spend that never happened. So the walk
   back happens on HEADs, and the drawn time is one the source actually served. */
{
  const layer = 'GOES-East_ABI_Band2_Red_Visible_1km';
  const tms = 'GoogleMapsCompatible_Level7';
  const stated = Math.floor(Date.parse('2026-08-23T02:20:00Z') / 1000);

  // Serve nothing newer than 02:00Z, exactly as the live service was doing.
  const servedFrom = Math.floor(Date.parse('2026-08-23T02:00:00Z') / 1000);
  let calls = [];
  radarWX.trackedFetch = async (url, opts) => {
    calls.push({ method: (opts && opts.method) || 'GET', url: String(url) });
    const headers = pairs => ({ get: n => (n in pairs ? pairs[n] : null) });
    const body = { async arrayBuffer() { return new ArrayBuffer(0); } };
    if (/\/default\/default\//.test(url)) {
      return Object.assign({ ok: true, status: 200,
        headers: headers({ 'layer-time-actual': '2026-08-23T02:20:00Z' }) }, body);
    }
    const at = /\/default\/([0-9TZ:-]+)\//.exec(url);
    const asked = Math.floor(Date.parse(at[1]) / 1000);
    if (asked > servedFrom) return Object.assign({ ok: false, status: 404, headers: headers({}) }, body);
    return Object.assign({ ok: true, status: 200,
      headers: headers({ 'layer-time-actual': at[1] }) }, body);
  };

  const meta = await T.satelliteLoadMetadata(layer, tms);
  assert.strictEqual(meta.latest, servedFrom,
    'the drawn time must be one the source actually serves, not the one it advertises');
  assert.strictEqual(meta.stated, stated, 'the advertised time is kept so the caption can explain');
  assert.strictEqual(meta.slicesBehind, 2, 'two ten-minute slices behind the advertised time');

  // Every probe was a HEAD. A single GET here would mean tiles were being
  // fetched to discover availability, which is the thing this avoids.
  assert.ok(calls.length > 1, 'the walk back should have taken more than one probe');
  assert.ok(calls.every(c => c.method === 'HEAD'),
    'availability must be probed with HEAD, never by fetching tiles: ' +
    JSON.stringify(calls.filter(c => c.method !== 'HEAD')));

  // The probe must name the tile the layer will actually request, at the
  // layer's own TileMatrixSet — a probe of some other tile proves nothing.
  const probes = calls.filter(c => !/\/default\/default\//.test(c.url));
  assert.ok(probes.every(c => c.url.indexOf('/' + tms + '/') >= 0),
    'probes must use the layer TileMatrixSet');
  assert.ok(probes.every(c => /\/6\/25\/14\.png$/.test(c.url)),
    'probes must name the row/col over the location, in GIBS z/y/x order: ' +
    JSON.stringify(probes.map(c => c.url.slice(-24))));

  /* The remembered lag: a poll must not re-derive the same answer from
     scratch every two minutes. It starts one slice fresher than last time so
     a shortening lag is recovered rather than locked in for the session. */
  assert.strictEqual(T.satelliteLagHint(layer), 2, 'the observed lag was not remembered');
  calls = [];
  const again = await T.satelliteLoadMetadata(layer, tms);
  assert.strictEqual(again.latest, servedFrom, 'the second resolve found the same usable slice');
  const secondProbes = calls.filter(c => !/\/default\/default\//.test(c.url)).length;
  assert.ok(secondProbes <= 2,
    'the remembered lag should cut the walk back to a probe or two, took ' + secondProbes);

  // A service that is failing rather than still publishing must not be walked
  // through: three more probes cost the same and prove nothing.
  radarWX.trackedFetch = async (url, opts) => {
    const headers = () => ({ get: () => null });
    const body = { async arrayBuffer() { return new ArrayBuffer(0); } };
    if (/\/default\/default\//.test(url)) {
      return Object.assign({ ok: true, status: 200,
        headers: { get: n => (n === 'layer-time-actual' ? '2026-08-23T02:20:00Z' : null) } }, body);
    }
    return Object.assign({ ok: false, status: 503, headers: headers() }, body);
  };
  calls = [];
  await assert.rejects(() => T.satelliteLoadMetadata('GOES-West_ABI_Band2_Red_Visible_1km', tms),
    /503/, 'a failing service should surface as an error, not as an empty walk back');
}

console.log('PASS satellite product shape, source-clock frame construction, stated-time ' +
  'discipline, HEAD-only availability walk back, and hemisphere selection');

})().catch(err => {
  console.error('FAIL ' + (err && err.message));
  process.exitCode = 1;
});
