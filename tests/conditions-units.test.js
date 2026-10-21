'use strict';

// App-wide units, the full station report, the pressure verdict against the
// standard atmosphere at the station's height, v4 metadata (station
// elevation), and the situation summary's station report with 24-hour
// "XXXX Hours" times. Runs the real core.js, conditions.js and ui.js (ui.js
// with boot deferred) against an offline fetch stub.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const storage = new Map();
const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, className: '', textContent: '', innerHTML: '', hidden: false, checked: false, value: '',
    disabled: false, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute(name, value) { this[name] = String(value); }, addEventListener() {}
  });
  return elements.get(id);
}

let timerId = 0;
const windowObject = { addEventListener() {} };
const context = {
  window: windowObject,
  location: { href: 'http://127.0.0.1:8777/index.html', origin: 'http://127.0.0.1:8777' },
  document: { hidden: false, readyState: 'loading', getElementById: element, addEventListener() {},
    querySelectorAll() { return []; }, body: { classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } } } },
  navigator: {},
  localStorage: {
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); },
    key(i) { return Array.from(storage.keys())[i]; },
    get length() { return storage.size; }
  },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, AbortController, DOMException, console,
  setTimeout() { return ++timerId; }, clearTimeout() {},
  setInterval() { return ++timerId; }, clearInterval() {}
};
windowObject.window = windowObject;
vm.createContext(context);
const run = file => vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', file), 'utf8'),
  context, { filename: file });

run('core.js');
const WX = windowObject.WX;

/* ---------------- units (core.js) ---------------- */
assert.strictEqual(WX.units(), 'imperial', 'default units are imperial');
const unitEvents = [];
WX.on('units', payload => unitEvents.push(payload));
WX.setUnits('metric');
assert.strictEqual(WX.units(), 'metric');
assert.deepStrictEqual(unitEvents.map(e => e.units), ['metric']);
WX.setUnits('metric');
assert.strictEqual(unitEvents.length, 1, 'an unchanged choice must not emit');
WX.setUnits('furlongs');
assert.strictEqual(WX.units(), 'metric', 'an invalid unit system was accepted');
// The choice lives in memory: a refused storage write (private mode, quota)
// must not make the toggle do nothing.
{
  const setItem = context.localStorage.setItem;
  context.localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  WX.setUnits('imperial');
  context.localStorage.setItem = setItem;
  assert.strictEqual(WX.units(), 'imperial', 'a failed storage write left the units toggle stuck');
  assert.deepStrictEqual(unitEvents.map(e => e.units), ['metric', 'imperial'],
    'a failed storage write suppressed the units event');
}
// A corrupt stored value falls back to imperial when first read.
{
  const ctx = Object.assign({}, context, {
    window: { addEventListener() {} },
    localStorage: Object.assign({}, context.localStorage, {
      getItem(key) { return key === 'wxscope.units' ? '"furlongs"' : null; }
    })
  });
  ctx.window.window = ctx.window;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'core.js'), 'utf8'), ctx, { filename: 'core.js' });
  assert.strictEqual(ctx.window.WX.units(), 'imperial', 'a corrupt stored value must fall back to imperial');
}

assert.strictEqual(WX.fmtSpeed(100, 'imperial'), '62 mph');
assert.strictEqual(WX.fmtSpeed(100, 'metric'), '100 km/h');
assert.strictEqual(WX.fmtSpeed(null, 'metric'), null);
assert.strictEqual(WX.fmtDistKm(160.9344, 'imperial'), '100 mi');
assert.strictEqual(WX.fmtDistKm(1.5, 'imperial'), '0.9 mi');
assert.strictEqual(WX.fmtDistKm(1.5, 'metric'), '1.5 km');
assert.strictEqual(WX.fmtDistKm(42.4, 'metric'), '42 km');
assert.strictEqual(WX.fmtHeightM(1609, 'imperial'), '5,279 ft');
assert.strictEqual(WX.fmtHeightM(1609, 'metric'), '1,609 m');
assert.strictEqual(WX.fmtSpeed(36), '22 mph', 'the formatters must follow WX.units() by default');

/* ---------------- 24-hour "Hours" clock (core.js) ---------------- */
WX.setTimeZone('America/Chicago');
assert.strictEqual(WX.hoursOf(new Date('2026-07-01T19:30:00Z')), '1430 Hours CDT');
assert.strictEqual(WX.hoursOf(new Date('2026-07-01T05:05:00Z')), '0005 Hours CDT');
assert.strictEqual(WX.hoursOf(new Date('2026-07-01T05:05:00Z'), false), '0005 Hours');
const stampHours = WX.withHoursClock(() => WX.stampOf(new Date()));
assert.match(stampHours, /^\d{4} Hours \S+$/, 'stampOf inside the summary clock: ' + stampHours);
assert.doesNotMatch(WX.stampOf(new Date()), /Hours/, 'the Hours format leaked outside the summary');
assert.match(WX.withHoursClock(() => WX.timeOf(Date.now() / 1000)), /^\d{4} Hours/);

/* ---------------- conditions.js ---------------- */
WX.state.lat = 39.7392;
WX.state.lon = -104.9903;
const KEY = 'wx.39.7392,-104.9903';
const OBS_URL = 'https://api.weather.gov/stations/KDEN/observations/latest';
function response(status, body) {
  return { status, ok: status >= 200 && status < 300, headers: { get() { return null; } },
    async json() { return body; } };
}
const observedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
const observation = {
  timestamp: observedAt,
  textDescription: 'Light Rain',
  elevation: { unitCode: 'wmoUnit:m', value: 1609 },
  temperature: { unitCode: 'wmoUnit:degC', value: 10 },
  dewpoint: { unitCode: 'wmoUnit:degC', value: 5 },
  windDirection: { unitCode: 'wmoUnit:degree_(angle)', value: 180 },
  windSpeed: { unitCode: 'wmoUnit:km_h-1', value: 20 },
  windGust: { unitCode: 'wmoUnit:km_h-1', value: null },
  barometricPressure: { unitCode: 'wmoUnit:Pa', value: 101590 },
  seaLevelPressure: { unitCode: 'wmoUnit:Pa', value: null },
  visibility: { unitCode: 'wmoUnit:m', value: 16090 },
  relativeHumidity: { unitCode: 'wmoUnit:percent', value: 71.2 },
  windChill: { unitCode: 'wmoUnit:degC', value: null },
  heatIndex: { unitCode: 'wmoUnit:degC', value: null },
  maxTemperatureLast24Hours: { unitCode: 'wmoUnit:degC', value: 18 },
  minTemperatureLast24Hours: { unitCode: 'wmoUnit:degC', value: null },
  precipitationLastHour: { unitCode: 'wmoUnit:mm', value: 2.54 },
  precipitationLast3Hours: { unitCode: 'wmoUnit:mm', value: null },
  precipitationLast6Hours: { unitCode: 'wmoUnit:mm', value: 0 },
  presentWeather: [{ intensity: 'light', modifier: null, weather: 'rain', rawString: '-RA' }],
  cloudLayers: [{ base: { unitCode: 'wmoUnit:m', value: 1220 }, amount: 'BKN' },
    { base: { unitCode: 'wmoUnit:m', value: 3050 }, amount: 'OVC' }]
};
WX.trackedFetch = async url => {
  assert.strictEqual(url, OBS_URL, 'unexpected request ' + url);
  return response(200, { properties: observation });
};
WX.discardResponse = () => {};

const meta = {
  v: 4, cachedAt: Date.now(), station: 'KDEN', stationName: 'Denver International Airport',
  city: 'Denver, CO', timeZone: 'America/Denver', elevation: 1609,
  forecastUrl: 'https://api.weather.gov/gridpoints/BOU/62,60/forecast',
  hourlyUrl: 'https://api.weather.gov/gridpoints/BOU/62,60/forecast/hourly'
};
storage.set('wxscope.' + KEY, JSON.stringify(meta));
run('conditions.js');
const T = WX.test;

// v4 metadata validation.
assert.ok(T.validateConditionsMeta(meta), 'a valid v4 record was rejected');
assert.strictEqual(T.validateConditionsMeta(meta).elevation, 1609);
assert.strictEqual(T.validateConditionsMeta(Object.assign({}, meta, { elevation: null })).elevation, null);
const noElevation = Object.assign({}, meta);
delete noElevation.elevation;
assert.strictEqual(T.validateConditionsMeta(noElevation).elevation, null);
assert.strictEqual(T.validateConditionsMeta(Object.assign({}, meta, { v: 3 })), null,
  'an old v3 record must be rejected so the station (and its elevation) is re-resolved');
for (const bad of ['1609', 20000, -1000, NaN, Infinity]) {
  assert.strictEqual(T.validateConditionsMeta(Object.assign({}, meta, { elevation: bad })), null,
    'implausible elevation accepted: ' + bad);
}

// Pressure: the verdict compares station pressure with ISA at that height.
assert.ok(Math.abs(T.isaPressureHpa(0) - 1013.25) < 1e-9);
assert.ok(Math.abs(T.isaPressureHpa(1609) - 834.6) < 1.5, 'ISA at 1609 m: ' + T.isaPressureHpa(1609));
assert.strictEqual(T.classifyPressure(1013.25, 0).label, 'normal');
assert.strictEqual(T.classifyPressure(1025, 0).label, 'high');
assert.strictEqual(T.classifyPressure(1000, 0).label, 'low');
// A mountain station on an ordinary day: an altimeter near standard is
// "normal" at 3,000 m, not permanently low (raw station pressure ~700 hPa)
// nor permanently high (sea-level value against ~701 hPa ISA).
const mountain = T.classifyPressure(1016, 3000);
assert.strictEqual(mountain.label, 'normal', JSON.stringify(mountain));
assert.ok(mountain.stationHpa < 720 && mountain.standardHpa < 720, 'station pressure was not recovered');
assert.strictEqual(T.classifyPressure(1000, 3000).label, 'low');
assert.strictEqual(T.classifyPressure(1030, 3000).label, 'high');
assert.strictEqual(T.classifyPressure(null, 3000), null);
assert.strictEqual(T.pressureText(1013.25, 0), '29.92 inHg · normal');

// Observation temperatures: only degC/degF are read; an unknown code is
// missing, not silently taken as Celsius.
assert.strictEqual(T.observationTempC({ unitCode: 'wmoUnit:degC', value: 10 }), 10);
assert.strictEqual(T.observationTempC({ unitCode: 'wmoUnit:degF', value: 50 }), 10);
assert.strictEqual(T.observationTempC({ value: 10 }), 10, 'an absent code is the default unit, as in quantity()');
assert.strictEqual(T.observationTempC({ unitCode: 'wmoUnit:K', value: 283.15 }), null,
  'an unknown temperature unit was read as Celsius');
assert.strictEqual(T.observationTempC({ unitCode: 'wmoUnit:degC', value: null }), null);

(async () => {
  WX.conditions.initUI();
  await WX.conditions.refresh();
  const body = element('condBody').innerHTML;
  const row = (label, value) => assert.ok(body.includes('<dt>' + label + '</dt><dd>' + value + '</dd>'),
    'missing row ' + label + ': ' + value + '\n' + body);
  row('Present weather', 'light rain');
  row('Wind', 'S 12 mph');
  row('Dew point', '41°F');
  row('Humidity', '71%');
  row('Pressure', '30.00 inHg · normal');
  row('Visibility', '10 mi');
  row('Sky cover', 'broken at 4,003 ft; overcast at 10,007 ft');
  row('24-hour high / low', 'high 64°F');
  row('Precipitation, last hour', '0.10 in');
  row('Precipitation, last 6 hours', '0.00 in');
  row('Station elevation', '5,279 ft ASL');
  assert.doesNotMatch(body, /last 3 hours|gusts|low /, 'a null reading was printed');
  assert.match(body, /Denver International Airport \(KDEN\) · Denver, CO/, 'note must name the station in full');

  // One toggle switches the whole app: temperature, speed, distance, height.
  element('unitsToggle').onclick();
  assert.strictEqual(WX.units(), 'metric');
  assert.strictEqual(element('unitsToggle').textContent, '°C');
  const metric = element('condBody').innerHTML;
  for (const text of ['20 km/h', '16 km', '5°C', '1,609 m ASL', '2.5 mm', 'broken at 1,220 m',
    '1,016 hPa · normal']) {
    assert.ok(metric.includes(text), 'metric render lacks ' + text + '\n' + metric);
  }
  // Fog: 400 m must not round to "0 km" (two toggles re-render the held reading).
  observation.visibility.value = 400;
  element("unitsToggle").onclick();
  element("unitsToggle").onclick();
  assert.ok(element("condBody").innerHTML.includes("<dt>Visibility</dt><dd>0.4 km</dd>"), "fog visibility lost its decimal");

  // Situation summary: ui.js (boot deferred) with the other modules stubbed.
  WX.location = { name: 'Denver' };
  WX.radar = { summary: () => 'Composite at ' + WX.timeOf(Date.now() / 1000) };
  WX.goes = { summary: () => null };
  WX.alerts = { summary: () => ['No active NWS alerts.'] };
  run('ui.js');
  const summary = T.situationSummary();
  const lines = summary.split('\n');
  const start = lines.indexOf('STATION REPORT');
  assert.ok(start > 0, 'summary has no station report\n' + summary);
  assert.ok(start < lines.findIndex(l => /^Radar:/.test(l)), 'station report must lead the readings');
  assert.strictEqual(lines[start + 1], 'Station: Denver International Airport (KDEN) · Denver, CO');
  assert.strictEqual(lines[start + 2], 'Elevation: 1,609 m ASL');
  assert.match(lines[start + 3], /^Observed: \d{4} Hours M[DS]T — observed 10m ago/);
  assert.ok(lines.includes('Temperature: 10°C'), summary);
  assert.ok(lines.includes('Pressure: 1,016 hPa · normal'), summary);
  assert.match(summary, /^as of \d{4} Hours /m);
  assert.match(summary, /^Radar: Composite at \d{4} Hours /m);
  assert.doesNotMatch(summary, /\b(AM|PM)\b/, 'a 12-hour time reached the summary');
  assert.doesNotMatch(WX.stampOf(new Date()), /Hours/, 'Hours format leaked after the summary');

  console.log('PASS units, station report rows, pressure vs ISA at elevation, v4 metadata, summary format');
})().catch(error => { console.error(error); process.exit(1); });
