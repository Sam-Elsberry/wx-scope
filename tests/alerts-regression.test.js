'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ALERTS_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'alerts.js'), 'utf8');

function feature(id, event, expires, severity = 'Severe') {
  return {
    id,
    properties: { event, expires: new Date(expires).toISOString(), severity, areaDesc: 'Test County' }
  };
}

function response(data, responseDate) {
  return {
    ok: true,
    status: 200,
    headers: { get(name) { return name.toLowerCase() === 'date' ? (responseDate || null) : null; } },
    async json() { return data; }
  };
}

function cacheRecord(ts, point, features, clock = { v: 1, source: 'client', skewMs: 0 }) {
  return { v: 2, ts, point, clock, features };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function harness(options = {}) {
  let now = options.now == null ? Date.now() : options.now;
  class FakeDate extends Date {
    static now() { return now; }
  }

  const storage = new Map(Object.entries(options.storage || {}));
  const elements = new Map();
  const listeners = new Map();
  const emissions = [];
  const pollers = [];
  const intervals = [];
  const notifications = [];

  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        id, innerHTML: '', textContent: '', className: '', hidden: false,
        checked: false, value: '', disabled: false, dataset: {}, open: false,
        classList: { add() {}, remove() {}, toggle() { return false; } },
        focus() {}, showModal() { this.open = true; }, close() { this.open = false; },
        // Enough of querySelectorAll to reach the delegated buttons the
        // watchlist writes: the nodes for one rendering are stable, so a test
        // can invoke the handler the code just attached.
        querySelectorAll(selector) {
          const cls = String(selector).replace(/^\./, '');
          const key = cls + '|' + (this.innerHTML || '');
          if (!this.nodeCache) this.nodeCache = new Map();
          if (!this.nodeCache.has(key)) {
            const nodes = [];
            const pattern = new RegExp('class="[^"]*' + cls + '[^"]*" data-watch="(\\d+)"', 'g');
            let match;
            while ((match = pattern.exec(this.innerHTML || ''))) {
              nodes.push({ dataset: { watch: match[1] }, onclick: null });
            }
            this.nodeCache.set(key, nodes);
          }
          return this.nodeCache.get(key);
        },
        querySelector() { return null; }
      });
    }
    return elements.get(id);
  }

  const state = Object.assign({ lat: 40, lon: -75 }, options.state || {});
  const windowObject = { focus() {} };
  let FakeNotification;
  if (options.notifications) {
    FakeNotification = class Notification {
      constructor(title, settings) {
        this.title = title;
        this.settings = settings;
        notifications.push(this);
      }
      close() {}
      static requestPermission() { return Promise.resolve(FakeNotification.permission); }
    };
    FakeNotification.permission = 'granted';
    windowObject.Notification = FakeNotification;
  }
  const WX = {
    $: element,
    state,
    data: { capHit: false },
    store: {
      get(key, fallback) { return storage.has(key) ? storage.get(key) : fallback; },
      set(key, value) {
        if (options.failStoreSet && options.failStoreSet(key, value)) return false;
        storage.set(key, value);
        return true;
      },
      del(key) { storage.delete(key); },
      // Mirrors core.js: a preference that gates spending is accepted only in
      // its documented shape, and anything else is deleted.
      typed(key, accept, fallback) {
        if (!storage.has(key)) return fallback;
        const value = storage.get(key);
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
    hasLocation() { return Number.isFinite(state.lat) && Number.isFinite(state.lon); },
    singleFlight(fn) { return function wrapped(arg) { return fn(arg); }; },
    Poller(check) {
      const p = {
        check,
        running: false, fails: 0, intervalMs: 0, starts: [],
        start(ms) { this.running = true; this.intervalMs = ms; this.starts.push(ms); },
        stop() { this.running = false; },
        retune(ms) { this.intervalMs = ms; }
      };
      pollers.push(p);
      return p;
    },
    trackedFetch: options.trackedFetch || (async () => response({ updated: new FakeDate(now).toISOString(), features: [] })),
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    emit(name, payload) {
      emissions.push({ name, payload });
      (listeners.get(name) || []).slice().forEach(fn => fn(payload));
    },
    escapeHtml(value) { return String(value); },
    fmtAge(seconds) {
      seconds = Math.max(0, seconds);
      if (seconds >= 60) return Math.floor(seconds / 60) + 'm';
      return Math.floor(seconds) + 's';
    },
    fmtBytes(bytes) { return bytes + ' B'; },
    stampOf(value, zone) { return new FakeDate(value).toISOString() + (zone ? ' [' + zone + ']' : ''); },
    zoneNote() { return ''; },
    toast() {},
    mapview: { map: null, fitGeometry() {} },
    location: { savedPlaces: options.savedPlaces || (() => []) }
  };
  windowObject.WX = WX;

  const context = {
    setTimeout() { return 1; }, clearTimeout() {},
    window: windowObject,
    document: { title: '', getElementById: element },
    Notification: FakeNotification,
    Date: FakeDate, Math, Number, Object, Array, Set, Map, String, JSON, RegExp,
    Promise, console,
    setInterval(fn) { intervals.push(fn); return intervals.length; }, clearInterval() {}
  };
  vm.runInNewContext(ALERTS_SOURCE, context, { filename: 'alerts.js' });

  return {
    WX, storage, elements, emissions, pollers, notifications,
    init() { WX.alerts.initUI(); },
    setNow(value) { now = value; },
    tick() { intervals.slice().forEach(fn => fn()); },
    emit(name, payload) { WX.emit(name, payload); }
  };
}

(async () => {
  const serverNow = Date.parse('2026-08-12T12:00:00Z');
  const fastClientNow = serverNow + 60 * 60 * 1000;
  const warning = feature('warning-1', 'Tornado Warning', serverNow + 30 * 60 * 1000);

  // C13: valid JSON of the wrong shape must not abort module evaluation.
  const corruptSeen = harness({ storage: { seenAlertIds: {} } });
  assert.ok(corruptSeen.WX.alerts, 'malformed seen IDs aborted alert module setup');
  assert.strictEqual(corruptSeen.storage.has('seenAlertIds'), false, 'malformed seen IDs were not cleared');

  // C01: an enabled corrupt interval restores to the advertised 10-minute default.
  const corruptPoll = harness({ storage: { alertPoll: { on: true, mins: 'bogus', adapt: true } } });
  corruptPoll.init();
  corruptPoll.emit('data:ready');
  assert.strictEqual(corruptPoll.elements.get('autoInterval').value, '10');
  assert.deepStrictEqual(corruptPoll.pollers[0].starts, [10 * 60 * 1000]);

  // Q08: a cap pauses execution without erasing the user's requested state.
  // A later checkbox or frequency change must survive until the cap clears.
  {
    let requests = 0;
    const h = harness({ trackedFetch: async () => { requests++; return response({ features: [] }); } });
    h.init();
    const toggle = h.elements.get('autoToggle');
    toggle.checked = true;
    toggle.onchange();
    assert.strictEqual(h.pollers[0].running, true);
    h.WX.data.capHit = true;
    h.WX.alerts.stopPolling({ preserveIntent: true });
    assert.strictEqual(toggle.checked, true, 'cap pause erased the enabled alert preference');
    assert.strictEqual(h.pollers[0].running, false);
    assert.strictEqual(h.elements.get('alertSettingsSummary').textContent, 'Paused at cap');
    assert.strictEqual(h.WX.alerts.resumePolling(), false);
    assert.strictEqual(toggle.checked, true, 'a resume attempt while capped erased intent');
    h.elements.get('autoInterval').value = '5';
    h.elements.get('autoInterval').onchange();
    assert.strictEqual(h.storage.get('alertPoll').on, true);
    assert.strictEqual(h.storage.get('alertPoll').mins, 5);
    assert.strictEqual(h.pollers[0].running, false, 'a preference edit started capped polling');
    await h.pollers[0].check();
    assert.strictEqual(requests, 0, 'a queued poll spent through the cap');
    toggle.checked = false;
    toggle.onchange();
    assert.strictEqual(h.storage.get('alertPoll').on, false);
    assert.strictEqual(h.elements.get('alertSettingsSummary').textContent, 'Auto-check off');
    assert.doesNotMatch(h.elements.get('alertPollNote').textContent, /paused/);
    toggle.checked = true;
    toggle.onchange();
    assert.strictEqual(h.pollers[0].running, false);
    assert.strictEqual(h.storage.get('alertPoll').on, true);
    h.WX.data.capHit = false;
    assert.strictEqual(h.WX.alerts.resumePolling(), true);
    assert.strictEqual(h.pollers[0].intervalMs, 5 * 60 * 1000);
    h.WX.alerts.stopPolling();
    assert.strictEqual(toggle.checked, false, 'an explicit stop retained enabled intent');
    assert.strictEqual(h.pollers[0].running, false);
  }

  // J01: a check superseded by a location change cannot leave its "Checking…"
  // or failure line describing the new place, and retry quotes the real price.
  {
    const pending = deferred();
    const h = harness({ trackedFetch: () => pending.promise });
    h.init();
    const loading = h.WX.alerts.load();
    const status = h.elements.get('alertRequestStatus');
    assert.match(status.textContent, /Checking alerts/);
    h.WX.state.lat = 41;
    h.WX.state.lon = -76;
    h.emit('location');
    pending.resolve(response({ features: [] }));
    await loading;
    assert.strictEqual(status.textContent, '', 'superseded check left its status under the new location');

    const failing = harness({ trackedFetch: async () => ({ ok: false, status: 503, headers: { get() { return null; } } }) });
    failing.init();
    await failing.WX.alerts.load();
    const failed = failing.elements.get('alertRequestStatus');
    assert.match(failed.innerHTML, /<details><summary>Details<\/summary>HTTP 503<\/details>/);
    // The failure is said once: the list headline. It must never read as
    // "no alerts", and the retry control itself quotes the real price.
    const failedPanel = ['alertsList', 'alertsMeta', 'alertRequestStatus']
      .map(id => failing.elements.get(id).innerHTML).join(' ');
    assert.strictEqual((failedPanel.match(/could not check/gi) || []).length, 1, 'failure stated more than once');
    assert.match(failing.elements.get('alertsList').innerHTML, /Could not check NWS alerts · no confirmed alert list/);
    assert.doesNotMatch(failedPanel, /No active NWS alerts/);
    assert.match(failing.elements.get('alertsMeta').innerHTML, /Last attempt 0s ago/);
    assert.match(failing.elements.get('alertsCheckBtn').textContent, /Check alerts · ~2600 B/, 'retry did not quote the alert check price');
    failing.WX.state.lat = 41;
    failing.emit('location');
    assert.strictEqual(failed.textContent, '', 'old-place failure text survived a location change');
  }

  // C02/C09: a versioned cache can restore a bounded, exposed response clock
  // before expiry and still marks summaries unconfirmed.
  const cached = harness({
    now: fastClientNow,
    storage: {
      alertCache: cacheRecord(fastClientNow, '40.0000,-75.0000', [warning],
        { v: 1, source: 'response-date', skewMs: 60 * 60 * 1000 })
    }
  });
  cached.init();
  assert.strictEqual(cached.WX.alerts.activeFeatures.length, 1, 'cached warning expired on the fast client clock');
  let summary = cached.WX.alerts.summary();
  assert.match(summary[0], /^UNCONFIRMED \u2014 cached 0s ago/);
  assert.match(summary[0], /not checked yet this session/);
  cached.setNow(fastClientNow + 2 * 60 * 1000);
  summary = cached.WX.alerts.summary();
  assert.match(summary[0], /cached 2m ago/, 'cached summary age did not advance');

  // C14/D01: legacy/unversioned clocks, unbounded clocks, malformed timestamps,
  // query identities and feature records are deleted rather than restored.
  const badCaches = [
    { ts: fastClientNow, lat: 40, lon: -75, clockSkewMs: 60 * 60 * 1000, features: [warning] },
    { v: 2, point: '40.0000,-75.0000', clock: { v: 1, source: 'client', skewMs: 0 }, features: [warning] },
    cacheRecord(fastClientNow, 4, [warning]),
    cacheRecord(fastClientNow, '40.0000,-75.0000', [warning],
      { v: 1, source: 'response-date', skewMs: 25 * 60 * 60 * 1000 }),
    cacheRecord(fastClientNow, '40.0000,-75.0000', [{}]),
    cacheRecord(fastClientNow + 6 * 60 * 1000, '40.0000,-75.0000', [warning])
  ];
  badCaches.forEach((alertCache, index) => {
    const bad = harness({ now: fastClientNow, storage: { alertCache } });
    bad.init();
    assert.strictEqual(bad.WX.alerts.features.length, 0, 'bad cache rendered at case ' + index);
    assert.strictEqual(bad.storage.has('alertCache'), false, 'bad cache survived at case ' + index);
  });

  // A feature with no event name is not an alert. It used to pass structural
  // validation, render as a generic "Weather alert" of unknown severity and —
  // having neither ends nor expires — never expire, all while being written
  // into the six-hour fallback cache as though it were real.
  for (const bogus of [{ properties: {} }, { properties: { event: '   ' } },
      { properties: { event: 42 } }]) {
    const phantom = harness({ now: fastClientNow, trackedFetch: async () => response({
      features: [feature('real', 'Tornado Warning', fastClientNow + 60 * 60 * 1000), bogus]
    }) });
    phantom.init();
    await phantom.WX.alerts.load();
    assert.strictEqual(phantom.WX.alerts.features.length, 0,
      'a feature with no usable event name was accepted: ' + JSON.stringify(bogus));
    assert.strictEqual(phantom.storage.has('alertCache'), false,
      'a semantically empty alert reached the fallback cache: ' + JSON.stringify(bogus));
  }

  // D01: collection.updated is a last-change time. An unchanged collection at
  // real noon must not move the alert clock back to 10:00 and revive an alert
  // that expired at 11:00. With no exposed Date header, provenance is client.
  const unchanged = harness({
    now: serverNow,
    trackedFetch: async () => response({
      updated: new Date(serverNow - 2 * 60 * 60 * 1000).toISOString(),
      features: [feature('ended', 'Tornado Warning', serverNow - 60 * 60 * 1000)]
    })
  });
  unchanged.init();
  await unchanged.WX.alerts.load();
  assert.strictEqual(unchanged.WX.alerts.activeFeatures.length, 0,
    'AlertCollection.updated moved the effective clock backward');
  assert.match(unchanged.elements.get('alertsMeta').innerHTML, /device's clock/,
    'client-clock provenance was not disclosed');
  assert.strictEqual(unchanged.storage.get('alertCache').clock.source, 'client');

  // A genuinely readable, plausible Date header can correct the device clock;
  // an implausible one is bounded away and falls back explicitly to client time.
  const exposedClock = unchanged.WX.test.alertResponseClock(
    response({ features: [] }, new Date(serverNow).toUTCString()), fastClientNow);
  assert.strictEqual(exposedClock.source, 'response-date');
  assert.strictEqual(exposedClock.skewMs, 60 * 60 * 1000);
  const unboundedClock = unchanged.WX.test.alertResponseClock(
    response({ features: [] }, new Date(serverNow - 25 * 60 * 60 * 1000).toUTCString()), fastClientNow);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(unboundedClock)),
    { v: 1, source: 'client', skewMs: 0 });

  // D02: either terminal field can end an alert, and expires is always a hard
  // upper bound even when ends claims the hazard lasts much longer.
  const terminal = feature('terminal', 'Flood Warning', serverNow + 60 * 60 * 1000);
  terminal.properties.ends = new Date(serverNow + 8 * 60 * 60 * 1000).toISOString();
  assert.strictEqual(unchanged.WX.alerts.expiryOf(terminal), serverNow + 60 * 60 * 1000);
  terminal.properties.ends = new Date(serverNow + 30 * 60 * 1000).toISOString();
  assert.strictEqual(unchanged.WX.alerts.expiryOf(terminal), serverNow + 30 * 60 * 1000);

  // D03: a malformed HTTP 200 is a failed/unconfirmed check, not an all-clear,
  // and must neither replace the cache nor emit alerts:checked.
  let schemaFetch = 0;
  const schemaWarning = feature('schema-warning', 'Tornado Warning', serverNow + 60 * 60 * 1000);
  const schema = harness({
    now: serverNow,
    trackedFetch: async () => {
      schemaFetch++;
      if (schemaFetch === 1) return response({ features: [schemaWarning] });
      return response(schemaFetch === 2 ? { features: {} } : { features: [{}] });
    }
  });
  schema.init();
  await schema.WX.alerts.load();
  const confirmedCache = schema.storage.get('alertCache');
  await schema.WX.alerts.load();
  assert.strictEqual(schema.WX.alerts.activeFeatures.length, 1,
    'malformed response cleared the last defensible warning');
  assert.strictEqual(schema.storage.get('alertCache'), confirmedCache,
    'malformed response replaced the valid alert cache');
  assert.match(schema.WX.alerts.summary()[0], /^UNCONFIRMED/);
  await schema.WX.alerts.load();
  assert.strictEqual(schema.WX.alerts.activeFeatures.length, 1,
    'malformed feature record cleared the last defensible warning');
  assert.strictEqual(schema.emissions.filter(item => item.name === 'alerts:checked').length, 1);

  // D04: cache membership follows the exact point in the NWS query. Reusing a
  // nearby warning would falsely include it; reusing a nearby empty collection
  // would falsely omit a boundary alert before the first check.
  const nearbyWarningCache = cacheRecord(serverNow, '40.0000,-75.0000', [warning]);
  const falseInclusion = harness({
    now: serverNow,
    state: { lat: 40.049, lon: -75 },
    storage: { alertCache: nearbyWarningCache }
  });
  falseInclusion.init();
  assert.strictEqual(falseInclusion.WX.alerts.features.length, 0);
  assert.match(falseInclusion.elements.get('alertsList').innerHTML, /Location set; check alerts/);
  assert.strictEqual(falseInclusion.storage.has('alertCache'), true,
    'a valid cache for another exact point was destroyed');

  const falseOmission = harness({
    now: serverNow,
    state: { lat: 40.049, lon: -75 },
    storage: { alertCache: cacheRecord(serverNow, '40.0000,-75.0000', []) }
  });
  falseOmission.init();
  assert.strictEqual(falseOmission.WX.alerts.features.length, 0);
  assert.doesNotMatch(falseOmission.elements.get('alertsList').innerHTML, /No active NWS alerts/);

  // Coordinates that produce the same four-decimal query retain the same cache
  // identity; this is exact request identity, not an arbitrary distance band.
  const sameQuery = harness({
    now: serverNow,
    state: { lat: 40.00004, lon: -75 },
    storage: { alertCache: nearbyWarningCache }
  });
  sameQuery.init();
  assert.strictEqual(sameQuery.WX.alerts.features.length, 1);

  // Additional audit: expiry transitions cannot be keyed only by alert id.
  // Duplicate/absent ids otherwise collapse in a Set and leave the count and
  // map polygons stale when the second feature ends.
  const duplicateExpiry = harness({
    now: serverNow,
    trackedFetch: async () => response({ features: [
      feature('duplicate', 'First Warning', serverNow + 60 * 1000),
      feature('duplicate', 'Second Warning', serverNow + 2 * 60 * 1000)
    ] })
  });
  duplicateExpiry.init();
  await duplicateExpiry.WX.alerts.load();
  assert.strictEqual(duplicateExpiry.elements.get('alertCount').textContent, 2);
  duplicateExpiry.setNow(serverNow + 90 * 1000);
  duplicateExpiry.tick();
  assert.strictEqual(duplicateExpiry.elements.get('alertCount').textContent, 1);
  duplicateExpiry.setNow(serverNow + 3 * 60 * 1000);
  duplicateExpiry.tick();
  assert.strictEqual(duplicateExpiry.elements.get('alertCount').textContent, 0,
    'duplicate alert ids suppressed the second expiry transition');
  const expiryEmission = duplicateExpiry.emissions.filter(item => item.name === 'alerts').pop();
  assert.strictEqual(expiryEmission.payload.length, 0,
    'map polygons were not cleared after the second duplicate-id alert expired');

  // C03: saved-place expiry uses an actually exposed response clock, not the
  // main location's clock or AlertCollection.updated.
  const watch = harness({
    now: fastClientNow,
    savedPlaces: () => [{ name: 'Home', lat: 41, lon: -76 }],
    trackedFetch: async () => response(
      { updated: new Date(serverNow - 5 * 60 * 60 * 1000).toISOString(), features: [warning] },
      new Date(serverNow).toUTCString())
  });
  watch.init();
  await watch.elements.get('watchBtn').onclick();
  assert.match(watch.elements.get('watchList').innerHTML, /Tornado Warning/);
  assert.doesNotMatch(watch.elements.get('watchList').innerHTML, /watch-clear/);
  // A paid action that only rewrites visible markup reports nothing at all to a
  // screen reader: the result needs a count, not just pixels.
  assert.strictEqual(watch.elements.get('watchAnnounce').textContent,
    'Checked 1 saved place: 1 with alerts, 0 with no active NWS alerts.',
    'a completed saved-place check was never announced');

  // #50: the row must age itself. Past the warning's end the sweep repaints it
  // as clear, with no new fetch.
  watch.setNow(fastClientNow + 31 * 60 * 1000);
  watch.tick();
  assert.doesNotMatch(watch.elements.get('watchList').innerHTML, /Tornado Warning/,
    'an expired warning stayed on the saved-place row');
  assert.match(watch.elements.get('watchList').innerHTML, /watch-clear/);

  const malformedWatch = harness({
    savedPlaces: () => [{ name: 'Home', lat: 41, lon: -76 }],
    trackedFetch: async () => response({ features: {} })
  });
  malformedWatch.init();
  await malformedWatch.elements.get('watchBtn').onclick();
  assert.match(malformedWatch.elements.get('watchList').innerHTML, /malformed alert response/,
    'a malformed saved-place response was reported as clear');
  assert.match(malformedWatch.elements.get('watchAnnounce').textContent,
    /1 could not be checked/,
    'a failed saved-place check was announced as though it had succeeded');

  /* #24: severity filtering and per-place zones.

     The filter is a threshold over rows already in hand. It must repaint
     without re-checking (the check is a paid request per place), it must
     never let a place it has filtered read as clear, and it can never hide
     something more severe than what it shows. */
  let watchFetches = 0;
  const filtered = harness({
    now: fastClientNow,
    savedPlaces: () => [
      { name: 'Home', lat: 41, lon: -76, zone: 'America/Chicago' },
      { name: 'Folks', lat: 30, lon: -90 }
    ],
    trackedFetch: async () => {
      watchFetches++;
      return response({
        updated: new Date(serverNow).toISOString(),
        features: [watchFetches === 1
          ? feature('watch-severe', 'Tornado Warning', serverNow + 3600 * 1000, 'Severe')
          : feature('watch-minor', 'Frost Advisory', serverNow + 3600 * 1000, 'Minor')]
      }, new Date(serverNow).toUTCString());
    }
  });
  filtered.init();
  await filtered.elements.get('watchBtn').onclick();
  const watchBox = filtered.elements.get('watchList');
  assert.strictEqual(watchFetches, 2, 'the check did not ask once per saved place');
  assert.match(watchBox.innerHTML, /Tornado Warning/);
  assert.match(watchBox.innerHTML, /Frost Advisory/, 'an unfiltered watchlist hid a Minor alert');
  assert.strictEqual(filtered.elements.get('watchFilterRow').hidden, false,
    'the severity filter stayed hidden over a rendered watchlist');

  filtered.elements.get('watchFilter').onchange({ target: { value: 'Severe' } });
  assert.strictEqual(watchFetches, 2, 'changing the severity filter spent another check');
  assert.match(watchBox.innerHTML, /Tornado Warning/);
  assert.doesNotMatch(watchBox.innerHTML, /Frost Advisory/,
    'a Minor alert survived a Severe-and-above filter');
  assert.match(watchBox.innerHTML, /1 below Severe/,
    'a place held back by the filter did not say what it was holding back');
  assert.doesNotMatch(watchBox.innerHTML, /watch-clear/,
    'a filtered place was rendered as having no active alerts');
  assert.strictEqual(filtered.elements.get('watchAnnounce').textContent,
    'Showing Severe and above: 1 of 2 saved places with a matching alert.',
    'a filter change was never announced');

  // A threshold, not a set: raising it can only ever hide less severe things.
  filtered.elements.get('watchFilter').onchange({ target: { value: 'Extreme' } });
  assert.doesNotMatch(watchBox.innerHTML, /Tornado Warning/);
  assert.strictEqual((watchBox.innerHTML.match(/below Extreme/g) || []).length, 2,
    'Extreme-only did not account for both filtered places');

  // Anything unrecognised falls back to showing everything, never to hiding.
  filtered.elements.get('watchFilter').onchange({ target: { value: 'nonsense' } });
  assert.match(watchBox.innerHTML, /Tornado Warning/);
  assert.match(watchBox.innerHTML, /Frost Advisory/,
    'an unparseable filter value hid alerts instead of showing every severity');

  /* Each saved place prints in its own zone when one is known. The zone is
     recorded by location.js from that place's own /points response; the
     watchlist never fetches one, so a place without it says so rather than
     implying the active location's clock is local to it. */
  const detailButtons = watchBox.querySelectorAll('.watch-details');
  assert.strictEqual(detailButtons.length, 2, 'the watchlist rows carry no details buttons');
  detailButtons[0].onclick();
  const zoned = filtered.elements.get('watchDetailBody').innerHTML;
  assert.match(zoned, /\[America\/Chicago\]/,
    'a saved place with a known zone was stamped in the active location\'s zone');
  assert.match(zoned, /Times in America\/Chicago\./,
    'the details dialog never named the zone it was printing in');

  detailButtons[1].onclick();
  const unzoned = filtered.elements.get('watchDetailBody').innerHTML;
  assert.doesNotMatch(unzoned, /\[America\//,
    'a place with no known zone was stamped in some other place\'s zone');
  assert.match(unzoned, /own zone is not known yet/,
    'a place with no known zone did not say whose clock it was using');

  // C04: a late superseded response cannot replace the winning location cache.
  const a = deferred();
  const b = deferred();
  let fetchCount = 0;
  const raced = harness({ trackedFetch: () => (++fetchCount === 1 ? a.promise : b.promise) });
  raced.init();
  const loadA = raced.WX.alerts.load();
  raced.WX.state.lat = 42;
  raced.WX.state.lon = -77;
  raced.emit('location');
  const loadB = raced.WX.alerts.load();
  const bWarning = feature('b-warning', 'Flood Warning', serverNow + 90 * 60 * 1000);
  b.resolve(response({ updated: new Date(serverNow).toISOString(), features: [bWarning] }));
  await loadB;
  a.resolve(response({ updated: new Date(serverNow).toISOString(), features: [warning] }));
  await loadA;
  assert.strictEqual(raced.storage.get('alertCache').point, '42.0000,-77.0000');
  assert.strictEqual(raced.storage.get('alertCache').features[0].id, 'b-warning');

  // C11: IDs from A do not make the first restored-B response NEW.
  const scoped = harness({
    now: serverNow,
    state: { lat: 42, lon: -77 },
    storage: {
      seenAlertIds: ['a-warning'],
      seenAlertLocation: { lat: 40, lon: -75 }
    },
    trackedFetch: async () => response({ updated: new Date(serverNow).toISOString(), features: [bWarning] })
  });
  scoped.init();
  await scoped.WX.alerts.load();
  assert.strictEqual(scoped.emissions.some(item => item.name === 'alerts:new'), false,
    'restored B treated its first response as new using A baseline');
  assert.deepStrictEqual(scoped.storage.get('seenAlertIds'), ['b-warning']);
  assert.strictEqual(scoped.storage.get('seenAlertLocation').lat, 42);
  assert.strictEqual(scoped.storage.get('seenAlertLocation').lon, -77);

  const matching = harness({
    now: serverNow,
    state: { lat: 42, lon: -77 },
    storage: {
      seenAlertIds: ['b-warning'],
      seenAlertLocation: { lat: 42, lon: -77 }
    },
    trackedFetch: async () => response({
      updated: new Date(serverNow).toISOString(),
      features: [bWarning, feature('b-new', 'Storm Warning', serverNow + 90 * 60 * 1000)]
    })
  });
  matching.init();
  await matching.WX.alerts.load();
  const newEmission = matching.emissions.find(item => item.name === 'alerts:new');
  assert.ok(newEmission, 'matching restored baseline did not detect a genuinely new alert');
  assert.strictEqual(newEmission.payload.length, 1);
  assert.strictEqual(newEmission.payload[0].id, 'b-new');
  assert.doesNotMatch(matching.WX.alerts.summary()[0], /^UNCONFIRMED/,
    'checked summary was labeled as cached');

  // F08: an absent GeoJSON feature.id cannot make a severe alert invisible to
  // newness and notifications. Establish a real empty baseline, introduce an
  // id-less severe feature, then repeat the same feature with object keys in a
  // different order. Its derived identity must be stable across both payloads.
  const idlessExpires = new Date(serverNow + 2 * 60 * 60 * 1000).toISOString();
  const idlessSevere = {
    type: 'Feature', geometry: null,
    properties: {
      event: 'Id-less Tornado Warning', severity: 'Severe', areaDesc: 'Fallback County',
      effective: new Date(serverNow).toISOString(), expires: idlessExpires,
      headline: 'Stable fallback identity test'
    }
  };
  const reorderedIdlessSevere = {
    properties: {
      headline: 'Stable fallback identity test', expires: idlessExpires,
      areaDesc: 'Fallback County', severity: 'Severe',
      effective: new Date(serverNow).toISOString(), event: 'Id-less Tornado Warning', id: ''
    },
    geometry: null, type: 'Feature', id: null
  };
  let idlessFetch = 0;
  const idlessTransition = harness({
    now: serverNow,
    storage: { notify: true },
    notifications: true,
    trackedFetch: async () => response({
      features: ++idlessFetch === 1 ? []
        : [idlessFetch === 2 ? idlessSevere : reorderedIdlessSevere]
    })
  });
  idlessTransition.init();
  await idlessTransition.WX.alerts.load();
  assert.strictEqual(idlessTransition.emissions.some(item => item.name === 'alerts:new'), false,
    'the empty baseline emitted a new-alert transition');
  await idlessTransition.WX.alerts.load();
  const synthesizedId = idlessTransition.WX.alerts.features[0].id;
  assert.match(synthesizedId, /^urn:wx-scope:alert:[0-9a-f]{32}$/,
    'the id-less alert did not receive a collision-resistant stable identity');
  const idlessNew = idlessTransition.emissions.filter(item => item.name === 'alerts:new');
  assert.strictEqual(idlessNew.length, 1, 'the id-less severe transition was not emitted as new');
  assert.strictEqual(idlessNew[0].payload[0].id, synthesizedId);
  assert.strictEqual(idlessTransition.notifications.length, 1,
    'the id-less severe transition did not produce one desktop notification');
  assert.strictEqual(idlessTransition.notifications[0].settings.tag, synthesizedId,
    'the notification did not use the stable fallback identity');
  assert.match(idlessTransition.elements.get('alertsList').innerHTML, /class="badge">NEW/);
  await idlessTransition.WX.alerts.load();
  assert.strictEqual(idlessTransition.WX.alerts.features[0].id, synthesizedId,
    'equivalent id-less payload ordering changed the fallback identity');
  assert.strictEqual(idlessTransition.emissions.filter(item => item.name === 'alerts:new').length, 1,
    're-polling the same id-less alert emitted it as new again');
  assert.strictEqual(idlessTransition.notifications.length, 1,
    're-polling the same id-less alert duplicated its notification');

  /* ---------- C01: a non-boolean preference cannot start paid polling ---------- */

  for (const value of ['false', 'true', 1, 0, null, []]) {
    const corrupt = harness({ storage: { alertPoll: { on: value, mins: 10, adapt: true } } });
    corrupt.init();
    corrupt.emit('data:ready');
    assert.strictEqual(corrupt.elements.get('autoToggle').checked, false,
      'a non-boolean "on" of ' + JSON.stringify(value) + ' enabled the polling control');
    assert.deepStrictEqual(corrupt.pollers[0].starts, [],
      'a non-boolean "on" of ' + JSON.stringify(value) + ' started an automatic paid poller');
    assert.strictEqual(corrupt.storage.get('alertPoll').on, false,
      'the invalid preference was left in storage to be misread again');
  }

  const corruptShapes = harness({ storage: { alertPoll: ['on'] } });
  corruptShapes.init();
  corruptShapes.emit('data:ready');
  assert.strictEqual(corruptShapes.storage.has('alertPoll'), false,
    'a preference of the wrong shape entirely was not removed');
  assert.deepStrictEqual(corruptShapes.pollers[0].starts, []);

  const corruptAdapt = harness({ storage: { alertPoll: { on: true, mins: 5, adapt: 'false' } } });
  corruptAdapt.init();
  assert.strictEqual(corruptAdapt.elements.get('adaptToggle').checked, true,
    'a non-boolean "adapt" was not resolved to its documented default');

  const corruptNotify = harness({ storage: { notify: 'false' } });
  corruptNotify.init();
  assert.strictEqual(corruptNotify.elements.get('notifyToggle').checked, false);
  assert.strictEqual(corruptNotify.storage.has('notify'), false,
    'the invalid notification preference was not removed');

  /* ---------- C02: a failed check cannot leave stale warnings authoritative ---------- */

  // One successful check, then the cache ages out while the page stays open,
  // then the network fails. Everything must agree on one aged, unconfirmed
  // picture — not a failed list over a live-looking badge, banner and summary.
  let alertsFetch = 0;
  const longWarning = feature('warning-1', 'Tornado Warning', serverNow + 8 * 60 * 60 * 1000);
  const aged = harness({
    now: serverNow,
    trackedFetch: async () => {
      if (++alertsFetch === 1) {
        return response({ updated: new Date(serverNow).toISOString(), features: [longWarning] });
      }
      throw new Error('network down');
    }
  });
  aged.init();
  await aged.WX.alerts.load();
  assert.strictEqual(aged.WX.alerts.activeFeatures.length, 1);
  // Seven hours on, past the six-hour cache lifetime: readCache() returns
  // nothing, but the warning itself is still running.
  const later = serverNow + 7 * 60 * 60 * 1000;
  aged.setNow(later);
  await aged.WX.alerts.load();
  assert.strictEqual(aged.storage.has('alertCache'), false, 'the expired cache was not discarded');
  const agedSummary = aged.WX.alerts.summary();
  assert.match(agedSummary[0], /^UNCONFIRMED/,
    'a failed check produced a summary with no unconfirmed warning on it');
  assert.match(agedSummary[0], /last confirmed 420m/,
    'the failed attempt\'s own timestamp was used as the age of the alert data');
  assert.match(aged.elements.get('urgentBanner').textContent, /last confirmed 420m/,
    'the urgent banner described a seven-hour-old warning by the age of the failed attempt');
  assert.match(aged.elements.get('urgentBanner').className, /unverified/);
  assert.match(aged.elements.get('alertsMeta').innerHTML, /last confirmed 420m/);

  // Tornado Watch and Flash Flood Emergency are both 'Severe': the emergency
  // must win the banner and the list even when the watch arrives first.
  const rankNow = Date.now() + 60 * 1000;
  const tornWatch = feature('watch', 'Tornado Watch', rankNow + 3600e3);
  const emergency = feature('ffe', 'Flash Flood Warning', rankNow + 3600e3);
  emergency.properties.parameters = { flashFloodDamageThreat: ['CATASTROPHIC'] };
  const ranked = harness({ now: rankNow - 60 * 1000, trackedFetch: async () =>
    response({ updated: new Date(rankNow - 60 * 1000).toISOString(), features: [tornWatch, emergency] }) });
  ranked.init();
  await ranked.WX.alerts.load();
  assert.strictEqual(ranked.WX.alerts.activeFeatures[0].id, 'ffe', 'a watch outranked a flash flood emergency');
  assert.match(ranked.elements.get('urgentBanner').innerHTML, /FLASH FLOOD EMERGENCY/);
  assert.strictEqual(ranked.elements.get('alertsAnnounce').textContent,
    '2 active alerts: Flash Flood Warning (FLASH FLOOD EMERGENCY), Severe; Tornado Watch, Severe');
  assert.strictEqual(ranked.elements.get('urgentAnnounce').textContent,
    'Flash Flood Warning (FLASH FLOOD EMERGENCY) in effect, and 1 more.');
  assert.match(ranked.elements.get('urgentBanner').innerHTML, /FLASH FLOOD WARNING/);

  // A quota failure can leave an older, still-valid record on disk after a
  // newer response has been rendered and retained in memory. A later network
  // failure must keep the newer answer instead of rolling every surface back
  // to the stale disk record merely because readCache() can still validate it.
  let quotaFetch = 0;
  const oldWarning = feature('old-disk', 'Old Disk Warning', serverNow + 2 * 60 * 60 * 1000);
  const freshWarning = feature('fresh-memory', 'Fresh Memory Warning', serverNow + 2 * 60 * 60 * 1000);
  const oldDiskCache = cacheRecord(
    serverNow - 5 * 60 * 60 * 1000, '40.0000,-75.0000', [oldWarning]);
  const quotaFailed = harness({
    now: serverNow,
    storage: { alertCache: oldDiskCache },
    failStoreSet: key => key === 'alertCache',
    trackedFetch: async () => {
      if (++quotaFetch === 1) return response({ features: [freshWarning] });
      throw new Error('network down');
    }
  });
  quotaFailed.init();
  await quotaFailed.WX.alerts.load();
  assert.strictEqual(quotaFailed.WX.alerts.features[0].id, 'fresh-memory');
  assert.strictEqual(quotaFailed.storage.get('alertCache'), oldDiskCache,
    'quota-failed cache write unexpectedly replaced the reproduction fixture');
  quotaFailed.setNow(serverNow + 60 * 1000);
  await quotaFailed.WX.alerts.load();
  assert.strictEqual(quotaFailed.WX.alerts.features[0].id, 'fresh-memory',
    'failure fallback rolled back to the older valid disk cache');
  assert.match(quotaFailed.WX.alerts.summary()[0], /^UNCONFIRMED/);
  assert.match(quotaFailed.WX.alerts.summary().join('\n'), /Fresh Memory Warning/);
  assert.doesNotMatch(quotaFailed.WX.alerts.summary().join('\n'), /Old Disk Warning/);

  // With nothing defensible left, every authoritative surface clears together.
  const cleared = harness({
    now: serverNow,
    trackedFetch: async () => { throw new Error('network down'); }
  });
  cleared.init();
  await cleared.WX.alerts.load();
  assert.strictEqual(cleared.WX.alerts.features.length, 0);
  assert.strictEqual(cleared.WX.alerts.activeFeatures.length, 0);
  assert.strictEqual(cleared.elements.get('alertCount').hidden, true, 'the badge kept counting');
  assert.strictEqual(cleared.elements.get('urgentBanner').hidden, true, 'the banner was not released');
  assert.match(cleared.WX.alerts.summary()[0], /^UNCONFIRMED — no confirmed alert data/);
  const lastAlerts = cleared.emissions.filter(item => item.name === 'alerts').pop();
  assert.strictEqual(lastAlerts.payload.length, 0, 'the map was not told to drop its polygons');

  /* ---------- C13: announcements track meaning, not the clock ---------- */

  let currentWarning = warning;
  const announcing = harness({
    now: serverNow,
    trackedFetch: async () => response({ updated: new Date(serverNow).toISOString(), features: [currentWarning] })
  });
  announcing.init();
  await announcing.WX.alerts.load();
  const announced = announcing.elements.get('urgentAnnounce').textContent;
  assert.match(announced, /Tornado Warning/, 'the severe warning was never announced');
  assert.doesNotMatch(announced, /\d+[ms] (ago|left)/,
    'the announcement carries a countdown, so every sweep rewrites it');
  assert.doesNotMatch(announcing.elements.get('alertsAnnounce').textContent, /\d+[ms] (ago|left)/);

  // The same alert set at a later moment must produce byte-identical text, or
  // a screen reader re-interrupts on a clock tick.
  const first = announcing.WX.test.alertAnnouncementFor({ kind: 'checked', ts: serverNow, dataTs: serverNow });
  const second = announcing.WX.test.alertAnnouncementFor({
    kind: 'checked', ts: serverNow + 10 * 60 * 1000, dataTs: serverNow + 10 * 60 * 1000
  });
  assert.strictEqual(first.list, second.list);
  assert.strictEqual(first.urgent, second.urgent);

  // #94: the same warning can become an emergency without changing event or severity.
  currentWarning = {
    ...warning,
    properties: { ...warning.properties, parameters: { tornadoDamageThreat: ['CATASTROPHIC'] } }
  };
  await announcing.WX.alerts.load();
  const listRegion = announcing.elements.get('alertsAnnounce');
  const urgentRegion = announcing.elements.get('urgentAnnounce');
  assert.strictEqual(listRegion.textContent, '1 active alert: Tornado Warning (TORNADO EMERGENCY), Severe');
  assert.strictEqual(urgentRegion.textContent, 'Tornado Warning (TORNADO EMERGENCY) in effect.');

  currentWarning = warning;
  await announcing.WX.alerts.load();
  assert.strictEqual(listRegion.textContent, first.list, 'the removed tag stayed in the list');
  assert.strictEqual(urgentRegion.textContent, first.urgent, 'the removed tag stayed in the urgent announcement');

  // D22: both a restored location (event already fired) and a newly selected
  // one show unchecked-location copy, never an instruction to set a location.
  const restoredLocation = harness({ state: { lat: 39.95, lon: -75.16 } });
  restoredLocation.init();
  assert.match(restoredLocation.elements.get('alertsList').innerHTML, /Location set; check alerts/);
  assert.deepStrictEqual(Array.from(restoredLocation.WX.alerts.summary()),
    ['NWS alerts have not been checked for this location.'],
    'an unchecked restored location was summarized as a confirmed all-clear');
  assert.strictEqual(restoredLocation.elements.get('alertsAnnounce').textContent,
    'NWS alerts have not been checked for this location.',
    'an unchecked restored location announced a confirmed all-clear');
  assert.strictEqual(restoredLocation.WX.test.alertAnnouncementFor(null).list,
    'NWS alerts have not been checked for this location.',
    'null provenance is not treated defensively as unchecked');
  assert.strictEqual(restoredLocation.WX.test.alertSummaryProvenance({ kind: 'unchecked', dataTs: null }),
    'NWS alerts have not been checked for this location.');

  // A checked empty collection is a real all-clear, but selecting another
  // point returns to neutral provenance until that point is checked.
  await restoredLocation.WX.alerts.load();
  assert.deepStrictEqual(Array.from(restoredLocation.WX.alerts.summary()), ['No active NWS alerts.']);
  restoredLocation.WX.state.lat = 40.71;
  restoredLocation.WX.state.lon = -74.01;
  restoredLocation.emit('location');
  assert.deepStrictEqual(Array.from(restoredLocation.WX.alerts.summary()),
    ['NWS alerts have not been checked for this location.']);
  assert.strictEqual(restoredLocation.elements.get('alertsAnnounce').textContent,
    'NWS alerts have not been checked for this location.');
  const newLocation = harness({ state: { lat: null, lon: null } });
  newLocation.init();
  assert.match(newLocation.elements.get('alertsList').innerHTML, /Set a location, then check/);
  newLocation.WX.state.lat = 39.95;
  newLocation.WX.state.lon = -75.16;
  newLocation.emit('location');
  assert.match(newLocation.elements.get('alertsList').innerHTML, /Location set; check alerts/);
  assert.doesNotMatch(newLocation.elements.get('alertsList').innerHTML, /Set a location/);

  // The public everChecked means "NWS was really asked about this place in this
  // session". A persisted baseline or a disk cache is not a check: the boot
  // auto-load and the "not checked" card both read this flag.
  const baseline = { seenAlertIds: ['warning-1'], seenAlertLocation: { lat: 40, lon: -75 } };
  const seededOnly = harness({ now: serverNow, storage: Object.assign({}, baseline) });
  seededOnly.init();
  assert.strictEqual(seededOnly.WX.alerts.everChecked, false,
    'a persisted seen baseline was reported as a check');

  const seededCache = harness({ now: serverNow, storage: Object.assign(
    { alertCache: cacheRecord(serverNow, '40.0000,-75.0000', [warning]) }, baseline) });
  seededCache.init();
  assert.strictEqual(seededCache.WX.alerts.features.length, 1);
  assert.strictEqual(seededCache.WX.alerts.everChecked, false,
    'a restored cache was reported as a check');

  let checkFails = false;
  const checking = harness({ now: serverNow, trackedFetch: async () => {
    if (checkFails) throw new Error('network down');
    return response({ features: [warning] });
  } });
  checking.init();
  await checking.WX.alerts.load();
  assert.strictEqual(checking.WX.alerts.everChecked, true, 'a successful check was not recorded');
  checkFails = true;
  await checking.WX.alerts.load();
  assert.strictEqual(checking.WX.alerts.everChecked, true,
    'a later failed check erased the earlier successful one');

  // Leaving and returning: the baseline persists, the check does not.
  checking.WX.state.lat = 41;
  checking.emit('location');
  assert.strictEqual(checking.WX.alerts.everChecked, false, 'a new place inherited the old check');
  checking.WX.state.lat = 40;
  checking.emit('location');
  assert.strictEqual(checking.storage.get('seenAlertLocation').lat, 40);
  assert.strictEqual(checking.WX.alerts.everChecked, false,
    'returning to a place with a persisted baseline was reported as checked');

  const neverChecked = harness({ trackedFetch: async () => { throw new Error('network down'); } });
  neverChecked.init();
  await neverChecked.WX.alerts.load();
  assert.strictEqual(neverChecked.WX.alerts.everChecked, false,
    'a failed first check was recorded as a check');

  const markup = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(markup, /id="alertsList"><p class="hint">Alerts have not been checked yet\.<\/p>/,
    'initial alert markup claims no location before restoration runs');
  assert.doesNotMatch(markup, /id="alertsList"[^>]*aria-live/,
    'the whole alert list is still a live region');
  assert.doesNotMatch(markup, /id="urgentBanner"[^>]*role="alert"/,
    'the visible urgent banner still interrupts on every age update');
  assert.match(markup, /id="alertsAnnounce"[^>]*aria-live="polite"/);
  assert.match(markup, /id="urgentAnnounce"[^>]*role="alert"/);
  assert.match(markup, /id="watchBtn"[^>]*aria-controls="watchList"/,
    'the watchlist button does not identify the region it fills');
  assert.match(markup, /id="watchAnnounce"[^>]*aria-live="polite"/,
    'saved-place results have no announcement surface of their own');

  console.log('PASS alert polling, clocks, cache races/schema, summaries, watchlist, scoped baselines, ' +
    'strict preferences, failure provenance, and live-region discipline');
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
