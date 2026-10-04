'use strict';
// Extended forecast: all periods (up to 16) validate and render with PoP.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const els = new Map();
const el = id => { if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', hidden: false, checked: false, disabled: false, onclick: null, onchange: null, setAttribute() {} }); return els.get(id); };
const store = new Map();
const t0 = Date.now();
function periods(n) {
  return Array.from({ length: n }, (_, i) => ({
    name: i % 2 ? 'Night' + i : 'Day' + i, startTime: new Date(t0 + i * 43200000).toISOString(),
    endTime: new Date(t0 + (i + 1) * 43200000).toISOString(), temperature: 60 + i, temperatureUnit: 'F',
    shortForecast: 'Cloudy', detailedForecast: 'Detailed text ' + i + '.',
    probabilityOfPrecipitation: i === 3 ? { value: 40 } : { value: null }
  }));
}
let served = periods(14);
const WX = {
  state: { lat: 40, lon: -75 }, data: {}, $: el, hasLocation() { return true; },
  escapeHtml: v => String(v == null ? '' : v), fmtAge: () => 'now', clockOf: () => '1 PM',
  sun: { times() { return {}; }, isDark() { return false; } }, stampOf: String, setTimeZone() {},
  discardResponse() {}, on() {}, emit() {},
  singleFlight: fn => fn,
  // core.js owns the app-wide units choice; mirror its contract here.
  units() { return WX.store.pick('units', ['imperial', 'metric'], 'imperial'); },
  setUnits(next) { WX.store.set('units', next); WX.emit('units', { units: next }); },
  store: { get: (k, f) => store.has(k) ? JSON.parse(store.get(k)) : f, set(k, v) { store.set(k, JSON.stringify(v)); },
    del() {}, keys: () => [], typed: (k, a, f) => f, bool: (k, f) => f === true, pick: (k, a, f) => f, int: (k, a, b, f) => f },
  async trackedFetch() { return { status: 200, ok: true, async json() { return { properties: { periods: served } }; } }; }
};
store.set('wx.40.0000,-75.0000', JSON.stringify({
  v: 4, cachedAt: Date.now(), station: 'KTEST', stationName: 'Test', city: 'Test, PA', timeZone: 'America/New_York', elevation: 100,
  forecastUrl: 'https://api.weather.gov/gridpoints/PHI/1,1/forecast',
  hourlyUrl: 'https://api.weather.gov/gridpoints/PHI/1,1/forecast/hourly' }));
const ctx = { window: { WX }, document: { getElementById: el }, Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL, Promise, DOMException, console, setInterval: () => 1, clearInterval() {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'conditions.js'), 'utf8'), ctx, { filename: 'conditions.js' });

const eq = (a, b, m) => { if (a !== b) throw new Error(m + ': ' + a + ' !== ' + b); };
const v = WX.test.validatedPeriods, max = WX.test.forecastMaxPeriods;
eq(v(periods(14), max, false).length, 14, '14 periods validate');
eq(v(periods(30), max, false).length, 16, 'cap at 16');
eq(v(periods(4), max, false).length, 4, 'old 4-period shape still valid');
eq(v([], max, false), null, 'empty rejected');
const bad = periods(14); bad[9].name = '';
eq(v(bad, max, false), null, 'bad late period rejected');

(async () => {
  WX.conditions.initUI();
  await el('forecastBtn').onclick();
  const html = el('forecastBox').innerHTML;
  eq(html.split('class="fc-row').length - 1, 14, 'rendered rows');
  if (!html.includes('Day12') || !html.includes('Detailed text 13.')) throw new Error('late periods missing');
  if (!html.includes('Chance of precipitation: 40%.')) throw new Error('PoP missing');
  eq(html.split('Chance of precipitation').length - 1, 1, 'PoP only where present');
  served = periods(4);
  await el('forecastRefreshBtn').onclick();
  eq(el('forecastBox').innerHTML.split('class="fc-row').length - 1, 4, 'four-period response still renders');
  console.log('PASS extended forecast periods validate and render');
})().catch(e => { console.error(e); process.exitCode = 1; });
