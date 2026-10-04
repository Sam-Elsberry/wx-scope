'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, innerHTML: '', textContent: '', hidden: false, checked: false,
    disabled: false, onclick: null, onchange: null,
    setAttribute() {}
  });
  return elements.get(id);
}

const storage = new Map();
const listeners = Object.create(null);
let fetchCount = 0;
let forecastResolve;
let forecastPromise = new Promise(resolve => { forecastResolve = resolve; });

function response(status, body) {
  return { status, ok: status >= 200 && status < 300, async json() { return body; } };
}

const WX = {
  state: { lat: 40, lon: -75 },
  data: { capHit: false },
  $: element,
  hasLocation() { return true; },
  escapeHtml(value) { return String(value == null ? '' : value); },
  fmtAge() { return 'now'; },
  clockOf() { return '1 PM'; },
  // core.js supplies this; conditions.js prints the daylight line from it and
  // radar.js uses it to explain a night-time satellite scene.
  sun: {
    times() { return { state: 'day', sunrise: 1000, sunset: 2000, transit: 1500 }; },
    isDark() { return false; }
  },
  stampOf(value) { return String(value); },
  setTimeZone() {},
  // core.js owns the app-wide units choice; mirror its contract here.
  units() { return WX.store.pick('units', ['imperial', 'metric'], 'imperial'); },
  setUnits(next) { WX.store.set('units', next); WX.emit('units', { units: next }); },
  discardResponse() {},
  on(name, fn) { (listeners[name] || (listeners[name] = [])).push(fn); },
  emit(name, payload) { (listeners[name] || []).forEach(fn => fn(payload)); },
  singleFlight(fn, keyOf) {
    const active = new Map();
    return function (...args) {
      const key = keyOf ? keyOf(...args) : '';
      if (active.has(key)) return active.get(key);
      const p = Promise.resolve().then(() => fn(...args));
      active.set(key, p);
      p.finally(() => { if (active.get(key) === p) active.delete(key); });
      return p;
    };
  },
  store: {
    get(key, fallback) {
      return storage.has(key) ? JSON.parse(storage.get(key)) : fallback;
    },
    set(key, value) { storage.set(key, JSON.stringify(value)); },
    del(key) { storage.delete(key); },
    keys(prefix) { return Array.from(storage.keys()).filter(k => k.startsWith(prefix)); },
    // Mirrors core.js strict preference parsing.
    typed(key, accept, fallback) {
      if (!storage.has(key)) return fallback;
      let value;
      try { value = JSON.parse(storage.get(key)); } catch (e) { storage.delete(key); return fallback; }
      if (accept(value)) return value;
      storage.delete(key);
      return fallback;
    },
    bool(key, fallback) {
      return this.typed(key, v => v === true || v === false, fallback === true);
    },
    pick(key, allowed, fallback) {
      return this.typed(key, v => allowed.indexOf(v) >= 0, fallback);
    },
    int(key, min, max, fallback) {
      return this.typed(key, v => Number.isInteger(v) && v >= min && v <= max, fallback);
    }
  },
  async trackedFetch(url) {
    ++fetchCount;
    if (url.includes('/forecast/hourly')) return response(200, { properties: { periods: [] } });
    if (url.includes('/forecast')) return forecastPromise;
    if (url.includes('/observations/latest')) return response(200, { properties: {
      timestamp: new Date().toISOString(), textDescription: 'Clear', temperature: { value: 20 }
    } });
    throw new Error('unexpected fetch ' + url);
  }
};

const meta = {
  v: 4, cachedAt: Date.now(), station: 'KTEST', stationName: 'Test', city: 'Test, PA',
  timeZone: 'America/New_York',
  forecastUrl: 'https://api.weather.gov/gridpoints/PHI/1,1/forecast',
  hourlyUrl: 'https://api.weather.gov/gridpoints/PHI/1,1/forecast/hourly'
};
storage.set('wx.40.0000,-75.0000', JSON.stringify(meta));
storage.set('condWithAlerts', 'true');

const context = {
  window: { WX }, document: { getElementById: element },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, DOMException, console,
  // The daylight line re-renders on a plain interval; it spends nothing.
  setInterval: () => 1, clearInterval() {}
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'conditions.js'), 'utf8'),
  context, { filename: 'conditions.js' });

(async () => {
  WX.conditions.initUI();

  // C06: an alert response that crossed the cap must not trigger conditions.
  element('condWithAlerts').checked = true;
  WX.data.capHit = true;
  WX.emit('alerts:checked', []);
  await Promise.resolve();
  await Promise.resolve();
  if (fetchCount !== 0) throw new Error('cap-crossing alert triggered a conditions request');

  // C22: unknown and a real numeric zero remain distinct.
  if (WX.test.hourlyPrecipitation(null) !== null || WX.test.hourlyPrecipitation(0) !== 0) {
    throw new Error('hourly precipitation null/zero handling regressed');
  }

  // C10: every request in first-read and remap paths is included in the quote.
  if (!element('condCost').textContent.includes('~2.5 KB') ||
      !element('condCost').textContent.includes('~12.5 KB') ||
      !element('forecastBtn').textContent.includes('~10.5 KB remap') ||
      !element('hourlyBtn').textContent.includes('~16.9 KB remap')) {
    throw new Error('path-specific request ceilings are incomplete');
  }

  // C23: an equivalent metadata object installed by a same-place observation
  // refresh must not invalidate a forecast already in flight.
  WX.data.capHit = false;
  const pendingForecast = element('forecastBtn').onclick();
  await Promise.resolve();
  await Promise.resolve();
  await element('condBtn').onclick();
  forecastResolve(response(200, { properties: { periods: [{
    startTime: new Date().toISOString(), endTime: new Date(Date.now() + 3600000).toISOString(),
    name: 'Tonight', temperature: 68, temperatureUnit: 'F', shortForecast: 'Clear'
  }] } }));
  await pendingForecast;
  if (!element('forecastBox').innerHTML.includes('Tonight')) {
    throw new Error('same-place metadata refresh discarded the paid forecast');
  }

  console.log('PASS conditions cap, pricing, precipitation, and metadata-generation regressions');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
