/* alerts.js — NWS active alerts: fetching, the sidebar list, the on-map urgent
   banner, offline cache, new-alert detection and desktop notifications.

   Emits 'alerts' with the current *unexpired* feature list so the map can draw
   warning polygons without this module knowing the map exists.

   An alert is a thing with an end time, and this app is built to be left open
   on a bad connection — so the list ages itself on screen. A warning that ran
   out at 16:15 stops counting, stops painting the banner, stops being drawn on
   the map and greys out in the list, all without asking the network. The radar
   has always refused to show a picture without its age; this is the same rule
   applied to the text. */

(function (WX) {
  'use strict';

  const $ = WX.$;
  // Price suffix for a button label; empty on an unmetered connection.

  const priceTag = s => (WX.metered ? WX.metered.tag(s) : s);
  const SEV_RANK = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3, Unknown: 4 };
  const ALERT_CACHE_VERSION = 2;
  const ALERT_CLOCK_VERSION = 1;
  const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;
  const CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000;   // beyond this the cache is history, not information
  const CACHE_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
  const ALERT_INTERVAL_MINS = [5, 10, 30];
  const DEFAULT_ALERT_INTERVAL_MINS = 10;
  const MAX_SEEN_IDS = 200;
  const TICK_MS = 30 * 1000;                     // how often the on-screen clocks catch up
  // While something Severe-or-worse is running, the picture changes faster than
  // the user's idle-weather interval assumes. Tighten to this, never loosen —
  // loosening a poll the user asked for would be spending their attention.
  const URGENT_POLL_MS = 3 * 60 * 1000;
  const WATCH_COST_BYTES = 2600;                 // measured: one alerts/active?point response

  let features = [];
  let seenIds = new Set(readStoredSeenIds());
  let seenLocation = readSeenLocation();
  let everChecked = false;
  // True only once a network check has succeeded for the current place in this
  // page session. `everChecked` above only means a seen-id baseline exists.
  let checkedHere = false;
  let newIds = new Set();
  // Track feature objects, not ids: GeoJSON ids are optional and malformed or
  // duplicated ids must not stop a later alert's expiry from updating the map.
  let expiredFeatures = new Set();
  // {kind, ts, dataTs, reason}. `ts` is when this state was established — the
  // moment of the check or of the failed attempt. `dataTs` is when the alert
  // data underneath it was actually obtained, and is null when there is none.
  // Conflating the two let a failed attempt's timestamp describe an old
  // warning as "cached 30s ago".
  // `unchecked` is a real provenance state, not the same thing as a checked
  // empty collection. Without it, clearing alerts for a newly selected
  // location made announcements and copied summaries claim a confirmed
  // all-clear before that point had ever been queried.
  let meta = { kind: 'unchecked', ts: null, dataTs: null };
  // The last response we can still stand behind, kept in memory so a failed
  // check with no usable disk cache is not left rendering an older successful
  // response as if it were current.
  let lastSuccess = null;          // {features, ts, clock}
  let tickTimer = null;
  let lastListAnnouncement = null;
  let lastUrgentAnnouncement = null;
  let notifySeq = 0;
  let alertClock = clientClock();
  let locationSeq = 0;
  const load = WX.singleFlight(doLoad, () => WX.hasLocation()
    ? locationSeq + ':' + WX.state.lat + ',' + WX.state.lon : 'no-location');
  const poller = WX.Poller(pollLoad, { onState: renderPollNote });

  /* ---------- expiry ----------
     `ends` is when the hazard is expected to be over, `expires` is when the
     product itself becomes stale. Either valid terminal field can end the
     alert, and a product is never retained past `expires`. */
  function expiryOf(f) {
    const p = f.properties || {};
    const t = [p.ends, p.expires]
      .map(v => (v ? new Date(v).getTime() : NaN))
      .filter(v => Number.isFinite(v));
    return t.length ? Math.min.apply(null, t) : null;
  }

  function isExpired(f, now) {
    const t = expiryOf(f);
    return t !== null && t <= (now == null ? alertNow() : now);
  }

  function clientClock() {
    return { v: ALERT_CLOCK_VERSION, source: 'client', skewMs: 0 };
  }

  function validClock(clock) {
    if (!clock || typeof clock !== 'object' || Array.isArray(clock) ||
        clock.v !== ALERT_CLOCK_VERSION || !Number.isFinite(clock.skewMs) ||
        Math.abs(clock.skewMs) > MAX_CLOCK_SKEW_MS) return false;
    return clock.source === 'response-date' ||
      (clock.source === 'client' && clock.skewMs === 0);
  }

  // AlertCollection.updated is the last time the collection changed, not the
  // response time. Use only an actually exposed HTTP Date header; otherwise
  // record that expiry is based on the device clock. Persisted skew is both
  // versioned and bounded so an old/corrupt clock cannot survive a restart.
  function responseClock(res, clientNow) {
    let raw = null;
    try { raw = res && res.headers && res.headers.get('date'); } catch (_) { /* filtered header */ }
    const sourceNow = Date.parse(raw);
    const skewMs = clientNow - sourceNow;
    if (Number.isFinite(sourceNow) && Number.isFinite(skewMs) &&
        Math.abs(skewMs) <= MAX_CLOCK_SKEW_MS) {
      return { v: ALERT_CLOCK_VERSION, source: 'response-date', skewMs: skewMs };
    }
    return clientClock();
  }

  function clockNow(clock, clientNow) {
    return (clientNow == null ? Date.now() : clientNow) - clock.skewMs;
  }

  function alertNow() { return clockNow(alertClock); }

  function alertPoint(lat, lon) {
    return Number(lat).toFixed(4) + ',' + Number(lon).toFixed(4);
  }

  function renderUnchecked() {
    $('alertsList').innerHTML = '<p class="hint">' +
      (WX.hasLocation() ? 'Location set; check alerts.' : 'Set a location, then check.') + '</p>';
  }

  function activeFeatures() { return features.filter(f => !isExpired(f)); }
  function text(value) { return typeof value === 'string' ? value : ''; }
  function sevOf(f) {
    const value = f.properties && f.properties.severity;
    return Object.prototype.hasOwnProperty.call(SEV_RANK, value) ? value : 'Unknown';
  }

  /* ---------- emergency tags ----------
     NWS flags the worst warnings in `properties.parameters` (each value is an
     array of strings) and repeats it in the description text. One tag per
     alert, most severe wins. Parameters of any other shape are ignored, not
     fatal: this is an optional enrichment, so a malformed one must not blank
     the whole alert list the way a missing event name does. The tag is derived
     on demand from the feature already cached, so the cache shape is unchanged. */
  const TAG_RANK = { 'TORNADO EMERGENCY': 5, 'FLASH FLOOD EMERGENCY': 4, 'DESTRUCTIVE': 3, 'PDS': 2, 'CONSIDERABLE': 1 };
  const THREAT_PARAMS = [
    ['tornadoDamageThreat', { CATASTROPHIC: 'TORNADO EMERGENCY', CONSIDERABLE: 'CONSIDERABLE' }],
    ['flashFloodDamageThreat', { CATASTROPHIC: 'FLASH FLOOD EMERGENCY', CONSIDERABLE: 'CONSIDERABLE' }],
    ['thunderstormDamageThreat', { DESTRUCTIVE: 'DESTRUCTIVE', CONSIDERABLE: 'CONSIDERABLE' }]
  ];
  const TAG_TEXT = [
    [/TORNADO EMERGENCY/i, 'TORNADO EMERGENCY'],
    [/FLASH FLOOD EMERGENCY/i, 'FLASH FLOOD EMERGENCY'],
    [/PARTICULARLY DANGEROUS SITUATION/i, 'PDS']
  ];
  function emergencyTag(f) {
    const p = f && f.properties;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    let best = null;
    const consider = tag => { if (!best || TAG_RANK[tag] > TAG_RANK[best]) best = tag; };
    const params = p.parameters;
    if (params && typeof params === 'object' && !Array.isArray(params)) {
      THREAT_PARAMS.forEach(([name, map]) => {
        const values = Object.prototype.hasOwnProperty.call(params, name) ? params[name] : null;
        if (!Array.isArray(values)) return;
        values.forEach(v => {
          const key = typeof v === 'string' ? v.trim().toUpperCase() : '';
          if (Object.prototype.hasOwnProperty.call(map, key)) consider(map[key]);
        });
      });
    }
    const haystack = text(p.headline) + '\n' + text(p.description);
    TAG_TEXT.forEach(([re, tag]) => { if (re.test(haystack)) consider(tag); });
    return best;
  }
  // Severity, then emergency tag, then Immediate urgency. NWS rates a Tornado
  // Watch and a Flash Flood Emergency both 'Severe', so severity alone let
  // feed order pick the banner.
  function byPriority(a, b) {
    return (SEV_RANK[sevOf(a)] ?? 4) - (SEV_RANK[sevOf(b)] ?? 4) ||
      (TAG_RANK[emergencyTag(b)] || 0) - (TAG_RANK[emergencyTag(a)] || 0) ||
      (((b.properties || {}).urgency === 'Immediate') - ((a.properties || {}).urgency === 'Immediate'));
  }
  function emergencyBadge(tag) {
    return tag ? '<span class="emerg-badge">' + WX.escapeHtml(tag) + '</span>' : '';
  }

  /* ---------- fetch ---------- */
  // Returns false on a genuine network failure so the poller backs off; "no
  // alerts here" is a success, because it proves the connection works.
  async function doLoad(opts) {
    // `load` is single-flight and therefore enters on a microtask. Re-check in
    // that continuation so a cap that tripped after the poller callback was
    // queued still prevents the request; manual checks remain available.
    if (opts && opts.auto && WX.data.capHit) { renderPollNote(); return true; }
    if (!WX.hasLocation()) {
      $('alertsList').innerHTML = '<p class="hint">Set a location first.</p>';
      return true;
    }
    const { lat, lon } = WX.state;
    const point = alertPoint(lat, lon);
    const requestLocationSeq = locationSeq;
    $('alertsCheckBtn').disabled = true;
    $('alertsCheckBtn').textContent = 'Checking alerts…';
    if (!features.length) $('alertsList').innerHTML = '<p class="hint"><span class="spin"></span>Checking NWS alerts…</p>';
    if ($('alertRequestStatus')) $('alertRequestStatus').textContent = features.length
      ? 'Checking alerts… Previous warnings remain visible with their original dates.' : 'Checking alerts…';
    const slowTimer = setTimeout(() => {
      if (requestIsCurrent(requestLocationSeq, lat, lon) && $('alertsCheckBtn').disabled && $('alertRequestStatus'))
        $('alertRequestStatus').textContent = 'Still waiting for NWS alerts…';
    }, 6000);
    try {
      const res = await WX.trackedFetch(
        'https://api.weather.gov/alerts/active?point=' + point,
        { headers: { 'Accept': 'application/geo+json' } }
      );
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const receivedAt = Date.now();
      const nextClock = responseClock(res, receivedAt);
      const data = await res.json();
      const list = alertCollection(data);
      // The location can change while this is in flight. Rendering anyway put
      // one place's TORNADO WARNING banner over another place's map, and
      // notified for it. It is also not allowed to replace the winning
      // location's single offline fallback.
      if (!requestIsCurrent(requestLocationSeq, lat, lon)) return true;
      const checkedAt = Date.now();
      alertClock = nextClock;
      meta = { kind: 'checked', ts: checkedAt, dataTs: checkedAt };
      lastSuccess = { features: list, ts: checkedAt, clock: alertClock };
      render(list, { fresh: true });
      cache(list, point, alertClock, checkedAt);
      renderMeta();
      everChecked = true;
      checkedHere = true;
      if ($('alertRequestStatus')) $('alertRequestStatus').textContent = '';
      WX.emit('alerts:checked', list);
      return true;
    } catch (e) {
      if (requestIsCurrent(requestLocationSeq, lat, lon)) {
        showFailure(e);
        // The failure itself is stated once: by the list headline when there
        // is nothing to show, or by the stale meta line over a retained
        // result. The Check alerts button (with its price) is the retry, so
        // this line only carries the technical detail.
        if ($('alertRequestStatus')) $('alertRequestStatus').innerHTML =
          '<details><summary>Details</summary>' + WX.escapeHtml(e.message) + '</details>';
      }
      return false;
    } finally {
      clearTimeout(slowTimer);
      if (requestIsCurrent(requestLocationSeq, lat, lon)) {
        $('alertsCheckBtn').disabled = false; $('alertsCheckBtn').textContent = 'Check alerts' + priceTag(' · ' + alertCost());
      }
    }
  }

  function atSameLocation(lat, lon) {
    return WX.state.lat === lat && WX.state.lon === lon;
  }

  function requestIsCurrent(seq, lat, lon) {
    return seq === locationSeq && atSameLocation(lat, lon);
  }

  // api.weather.gov answers 400 for coordinates outside its domain, which reads
  // as a bug unless you say what actually happened.
  function explain(err) {
    if (err.message === 'HTTP 400') {
      return 'NWS alerts cover the United States and its territories only — nothing available here';
    }
    if (err.name === 'AbortError') return 'the request timed out';
    return 'could not check NWS alerts';
  }

  // The one line that says a check failed when nothing defensible is left to
  // show. It must never read like "no alerts": the list is unknown, not empty.
  function failureHeadline(err, reason) {
    if (err && err.message === 'HTTP 400') return reason.charAt(0).toUpperCase() + reason.slice(1) + '.';
    return (err && err.name === 'AbortError' ? 'NWS alerts check timed out' : 'Could not check NWS alerts') +
      ' · no confirmed alert list';
  }

  // A failed check should not wipe what we last knew — on a bad connection the
  // most recent good answer is the whole point of having cached it. But it must
  // not leave that answer looking authoritative either: replacing only the list
  // used to leave the badge, the document title, the urgent banner, the map
  // polygons, the adaptive-poll decision and the copied summary all still
  // reading from an older successful response while the list said the check had
  // failed. Every surface now moves together, or all of them are cleared.
  function showFailure(err) {
    const reason = explain(err);
    const failedAt = Date.now();
    const cached = readCache();
    // A successful response can outlive a failed storage write (quota,
    // private mode, blocked persistence). In that case disk still contains an
    // older but valid record. Prefer whichever defensible answer is newer;
    // blindly preferring disk made the next network failure roll the UI back
    // from the response just shown to that older record.
    if (lastSuccess && (!cached || lastSuccess.ts > cached.ts)) {
      // Storage was blocked or the disk cache expired while the page stayed
      // open. The in-memory answer is still defensible, but only as an aged,
      // explicitly unconfirmed one — carrying its own timestamp, never the
      // failed attempt's.
      alertClock = lastSuccess.clock;
      meta = { kind: 'stale', ts: failedAt, dataTs: lastSuccess.ts, reason: reason };
      render(lastSuccess.features, { fresh: false });
    } else if (cached) {
      alertClock = cached.clock;
      meta = { kind: 'cached', ts: cached.ts, dataTs: cached.ts, reason: reason };
      render(cached.features, { fresh: false });
    } else {
      // Nothing defensible left. Clear the authoritative surfaces together
      // rather than letting any of them keep speaking for a vanished response.
      meta = { kind: 'failed', ts: failedAt, dataTs: null, reason: reason };
      features = [];
      newIds = new Set();
      expiredFeatures = new Set();
      $('alertsList').innerHTML = '<p class="hint stale-note">' + WX.escapeHtml(failureHeadline(err, reason)) + '</p>';
      renderCount();
      renderUrgent();
      renderAnnouncements();
      retune();
      WX.emit('alerts', activeFeatures());
    }
    renderMeta();
  }

  /* ---------- offline cache ---------- */
  function cache(list, point, clock, checkedAt) {
    WX.store.set('alertCache', {
      v: ALERT_CACHE_VERSION,
      ts: checkedAt == null ? Date.now() : checkedAt,
      point: point,
      clock: clock,
      features: list
    });
  }

  /* GeoJSON feature ids are optional, but alert newness, notification tags and
     the persisted seen baseline all require a stable identity. Prefer the NWS
     feature id, then properties.id when a proxy moved it, and finally derive a
     deterministic 128-bit identity from the canonical feature payload. A
     fixed-width hash keeps even a large polygon/description out of storage
     while making accidental collisions impractical. */
  function canonicalAlertValue(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return '[' + value.map(canonicalAlertValue).join(',') + ']';
    if (typeof value === 'object') {
      return '{' + Object.keys(value).sort().filter(key => value[key] !== undefined)
        .map(key => JSON.stringify(key) + ':' + canonicalAlertValue(value[key])).join(',') + '}';
    }
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'null' : encoded;
  }

  function alertHash(value) {
    let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
    for (let i = 0; i < value.length; i++) {
      const k = value.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
    h1 ^= h2 ^ h3 ^ h4;
    h2 ^= h1; h3 ^= h1; h4 ^= h1;
    return [h1, h2, h3, h4]
      .map(part => (part >>> 0).toString(16).padStart(8, '0')).join('');
  }

  function normalizeAlertFeature(f) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return f;
    if (validSeenId(f.id)) return f;
    // A present malformed id is a schema failure, not permission to silently
    // replace arbitrary upstream data. Null/blank ids are the id-less case.
    if (f.id != null && (typeof f.id !== 'string' || f.id.trim() !== '')) return f;
    const p = f.properties;
    let fallback = p && validSeenId(p.id) ? p.id : null;
    if (!fallback) {
      // Omitted, null and blank id spellings are the same identity gap. Do not
      // include either id slot in the derived seed or harmless normalization
      // differences between polls would look like a brand-new warning.
      const identityFeature = Object.assign({}, f);
      delete identityFeature.id;
      if (p && typeof p === 'object' && !Array.isArray(p)) {
        identityFeature.properties = Object.assign({}, p);
        delete identityFeature.properties.id;
      }
      fallback = 'urn:wx-scope:alert:' + alertHash(canonicalAlertValue(identityFeature));
    }
    return Object.assign({}, f, { id: fallback });
  }

  /* `event` is the minimum defensible schema, not a nicety. Every surface here
     — the list, the banner, the announcement, the watchlist, the clipboard
     summary — identifies an alert by its event name and falls back to a generic
     "Weather alert" when it is missing. A feature with empty properties
     therefore rendered as a phantom alert of unknown severity, and because
     expiry comes from `ends`/`expires` it had none, so it stayed "active"
     forever and was written into the six-hour fallback cache.

     Validation here is deliberately all-or-nothing, so this does widen what
     counts as a malformed response: an upstream feature with no event name now
     fails the whole check instead of half-rendering. That is the right way
     round — a visible failure the user can act on beats a fabricated alert. */
  function validAlertFeature(f) {
    return !!f && typeof f === 'object' && !Array.isArray(f) &&
      validSeenId(f.id) &&
      !!f.properties && typeof f.properties === 'object' && !Array.isArray(f.properties) &&
      typeof f.properties.event === 'string' && f.properties.event.trim() !== '';
  }

  function alertCollection(data) {
    const list = data && Array.isArray(data.features)
      ? data.features.map(normalizeAlertFeature) : null;
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        !list || !list.every(validAlertFeature)) {
      throw new Error('malformed alert response');
    }
    return list;
  }

  function readCache() {
    const c = WX.store.get('alertCache', null);
    const normalized = c && Array.isArray(c.features)
      ? c.features.map(normalizeAlertFeature) : null;
    const invalid = !c || typeof c !== 'object' || Array.isArray(c) ||
      c.v !== ALERT_CACHE_VERSION || !Number.isFinite(c.ts) ||
      typeof c.point !== 'string' || !validClock(c.clock) ||
      !normalized || !normalized.every(validAlertFeature);
    const age = invalid ? null : Date.now() - c.ts;
    if (invalid || age > CACHE_MAX_AGE_MS || age < -CACHE_FUTURE_TOLERANCE_MS) {
      WX.store.del('alertCache');
      return null;
    }
    if (!WX.hasLocation()) return null;
    if (c.point !== alertPoint(WX.state.lat, WX.state.lon)) return null;
    return Object.assign({}, c, { features: normalized });
  }

  /* ---------- new-alert detection ---------- */
  function readStoredSeenIds() {
    const value = WX.store.get('seenAlertIds', []);
    const valid = Array.isArray(value) && value.length <= MAX_SEEN_IDS &&
      value.every(validSeenId);
    if (!valid) {
      WX.store.del('seenAlertIds');
      return [];
    }
    return value;
  }

  function validSeenId(id) {
    return typeof id === 'string' && id.trim().length > 0 && id.length <= 2048;
  }

  function readSeenLocation() {
    const value = WX.store.get('seenAlertLocation', null);
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        !Number.isFinite(value.lat) || !Number.isFinite(value.lon) ||
        value.lat < -90 || value.lat > 90 || value.lon < -180 || value.lon > 180) {
      if (value !== null) WX.store.del('seenAlertLocation');
      return null;
    }
    return { lat: value.lat, lon: value.lon };
  }

  function seenLocationMatches() {
    return WX.hasLocation() && seenLocation &&
      seenLocation.lat === WX.state.lat && seenLocation.lon === WX.state.lon;
  }

  function restoreSeenBaseline() {
    seenIds = new Set(readStoredSeenIds());
    seenLocation = readSeenLocation();
    everChecked = !!seenLocationMatches();
    if (!everChecked) seenIds.clear();
  }

  function unseenWithBaseline(list, hasBaseline, baseline) {
    if (!hasBaseline) return [];
    return list.filter(f => f.id && !baseline.has(f.id));
  }

  // Only flag newness once we have a baseline, otherwise the first check of the
  // session paints everything "NEW" and the badge stops meaning anything.
  function markNew(list) {
    if (!everChecked) {
      list.forEach(f => { if (validSeenId(f.id)) seenIds.add(f.id); });
      persistSeen(list);
      return [];
    }
    const fresh = unseenWithBaseline(list, everChecked, seenIds);
    fresh.forEach(f => seenIds.add(f.id));
    persistSeen(list);
    return fresh;
  }

  function persistSeen(list) {
    // Keep the set from growing forever: only ids still active matter, plus a
    // small tail so an alert that flickers out and back isn't re-announced.
    const active = list.map(f => f.id).filter(validSeenId);
    const trimmed = Array.from(seenIds).slice(-MAX_SEEN_IDS);
    seenIds = new Set(trimmed.concat(active));
    seenIds = new Set(Array.from(seenIds).slice(-MAX_SEEN_IDS));
    WX.store.set('seenAlertIds', Array.from(seenIds));
    if (WX.hasLocation()) {
      seenLocation = { lat: WX.state.lat, lon: WX.state.lon };
      WX.store.set('seenAlertLocation', seenLocation);
    }
  }

  function announce(fresh) {
    if (!fresh.length) return;
    // An alert that arrived already expired is history, not news.
    const urgent = fresh.filter(f => ['Extreme', 'Severe'].includes(sevOf(f)) && !isExpired(f));
    if (urgent.length && $('notifyToggle').checked && window.Notification &&
        Notification.permission === 'granted') {
      urgent.forEach(f => {
        const p = f.properties || {};
        try {
          const tag = emergencyTag(f);
          const n = new Notification((tag ? tag + ' \u2014 ' : '') + (p.event || 'Weather alert'), {
            body: (p.headline || '').slice(0, 180),
            tag: f.id,          // the same alert re-polled must not stack up
            icon: 'icons/icon-192.png'
          });
          // Clicking a warning should put the map in front of you, not just
          // dismiss the toast.
          n.onclick = () => { try { window.focus(); n.close(); } catch (e) { /* ignore */ } };
        } catch (e) { /* blocked */ }
      });
    }
    WX.emit('alerts:new', fresh);
  }

  /* ---------- render ---------- */
  // Everything below the event name comes out of the payload we already paid
  // for. areaDesc especially: it names the counties, which is the answer to
  // "does this cover me" without loading a single map tile.
  function detailLine(p) {
    const bits = [];
    const urgency = text(p.urgency), certainty = text(p.certainty), sender = text(p.senderName);
    if (urgency && urgency !== 'Unknown') bits.push(urgency.toLowerCase());
    if (certainty && certainty !== 'Unknown') bits.push(certainty.toLowerCase());
    if (sender) bits.push(sender.replace(/^NWS\s+/, ''));
    return bits.join(' · ');
  }

  function render(list, opts) {
    opts = opts || {};
    list = (Array.isArray(list) ? list : []).filter(f => f && typeof f === 'object');
    const listBox = $('alertsList');
    const priorCards = Array.from(listBox.querySelectorAll('.alert'));
    const expandedIds = new Set(priorCards.filter(card => card.classList.contains('open')).map(card => card.dataset.alertId));
    const active = document.activeElement;
    const activeCard = active && typeof active.closest === 'function' ? active.closest('.alert') : null;
    const hadFocus = activeCard && typeof listBox.contains === 'function' && listBox.contains(activeCard);
    const focusedId = hadFocus ? activeCard.dataset.alertId : null;
    const focusedAction = hadFocus && active.classList.contains('alert-zoom') ? '.alert-zoom' : '.alert-head';
    const sidebar = $('sidebar'), scroll = sidebar ? sidebar.scrollTop : 0;
    const now = alertNow();
    list = list.slice().sort((a, b) => {
      // Expired items sink regardless of how severe they were.
      const ea = isExpired(a, now) ? 1 : 0, eb = isExpired(b, now) ? 1 : 0;
      if (ea !== eb) return ea - eb;
      return byPriority(a, b);
    });

    const fresh = opts.fresh ? markNew(list) : [];
    if (opts.fresh) newIds = new Set(fresh.map(f => f.id));
    features = list;
    expiredFeatures = new Set(list.filter(f => isExpired(f, now)));

    if (!list.length) {
      $('alertsList').innerHTML = '<p class="hint">No active NWS alerts here.</p>';
      document.title = 'WX-SCOPE';
    } else {
      $('alertsList').innerHTML = list.map((f, i) => {
        const p = f.properties || {};
        const sev = sevOf(f);
        const desc = text(p.description).trim();
        const inst = text(p.instruction).trim();
        const exp = expiryOf(f);
        const gone = isExpired(f, now);
        const detail = detailLine(p);
        const onset = p.onset ? new Date(p.onset).getTime() : null;
        return '<article class="alert ' + sev + (gone ? ' expired' : '') + (expandedIds.has(String(f.id)) ? ' open' : '') + '" data-alert-id="' + WX.escapeHtml(String(f.id)) + '"' +
            (exp ? ' data-exp="' + exp + '"' : '') + '>' +
          '<button class="alert-head" aria-expanded="' + String(expandedIds.has(String(f.id))) + '">' +
            '<span class="alert-chev">&#9656;</span>' +
            '<span class="alert-name">' + WX.escapeHtml(text(p.event) || 'Weather alert') + '</span>' +
            emergencyBadge(emergencyTag(f)) +
            (newIds.has(f.id) ? '<span class="badge">NEW</span>' : '') +
            '<span class="badge gone">ENDED</span>' +
          '</button>' +
          '<div class="alert-meta">' +
            '<span>' + sev +
              (onset && onset > now ? ' &middot; from ' + WX.escapeHtml(WX.stampOf(p.onset)) : '') +
              ' &middot; until ' + (exp ? WX.escapeHtml(WX.stampOf(new Date(exp))) : 'n/a') +
              '<span class="alert-left"></span></span>' +
            (f.geometry && !gone ? '<button class="alert-zoom" data-z="' + i +
              '" title="Frame this warning area on the map">Show area</button>' : '') +
          '</div>' +
          (detail ? '<div class="alert-detail">' + WX.escapeHtml(detail) + '</div>' : '') +
          (text(p.areaDesc) ? '<div class="alert-where" title="Counties and zones this covers">' +
            WX.escapeHtml(text(p.areaDesc)) + '</div>' : '') +
          '<div class="alert-desc">' + WX.escapeHtml(desc) +
            (inst ? '\n\n— INSTRUCTIONS —\n' + WX.escapeHtml(inst) : '') + '</div>' +
        '</article>';
      }).join('');

      $('alertsList').querySelectorAll('.alert-head').forEach(btn => {
        btn.onclick = () => {
          const open = btn.closest('.alert').classList.toggle('open');
          btn.setAttribute('aria-expanded', String(open));
        };
      });

      // The polygon is already drawn on the map; this just takes you to it.
      $('alertsList').querySelectorAll('.alert-zoom').forEach(btn => {
        btn.onclick = () => {
          if (!WX.mapview.map) {
            // Not into alertsMeta: the expiry sweep rewrites that line every 30
            // seconds and would swallow the explanation.
            WX.toast('Choose a location to open the map first.');
            return;
          }
          const f = features[parseInt(btn.dataset.z, 10)];
          if (f) WX.mapview.fitGeometry(f.geometry);
        };
      });
    }

    if (hadFocus) {
      const card = Array.from(listBox.querySelectorAll('.alert')).find(node => node.dataset.alertId === focusedId);
      const target = card && card.querySelector(focusedAction) || $('alertsCheckBtn');
      if (target && target.focus) target.focus({preventScroll:true});
    }
    if (sidebar && Number.isFinite(scroll)) sidebar.scrollTop = scroll;
    renderCount();
    renderUrgent();
    renderCountdowns();
    renderAnnouncements();
    announce(fresh);
    retune();
    WX.emit('alerts', activeFeatures());
  }

  function renderCount() {
    const el = $('alertCount');
    const n = activeFeatures().length;
    el.textContent = n;
    el.hidden = !n;
    document.title = n ? '(' + n + ') WX-SCOPE' : 'WX-SCOPE';
  }

  // The age of the *data*, never the age of the attempt that failed to renew
  // it. Null means there is no defensible timestamp for it at all.
  function dataAge(currentMeta, now) {
    if (!currentMeta || !Number.isFinite(currentMeta.dataTs)) return null;
    return Math.max(0, ((now == null ? Date.now() : now) - currentMeta.dataTs) / 1000);
  }

  function provenanceWord(kind) {
    return kind === 'cached' ? 'cached' : 'last confirmed';
  }

  // Severe and above gets a strip across the map, because the side panel can be
  // collapsed and a tornado warning must not be collapsible. Expired ones are
  // not alerts any more, so they must not hold the strip.
  function urgentText(top, count, currentMeta, now) {
    let value = ((top.properties && top.properties.event) || 'Alert').toUpperCase() +
      (count > 1 ? '   +' + (count - 1) + ' more' : '');
    if (currentMeta && currentMeta.kind !== 'checked') {
      const seconds = dataAge(currentMeta, now);
      value += ' · ' + provenanceWord(currentMeta.kind) + ' ' +
        (seconds === null ? 'at an unknown time' : WX.fmtAge(seconds) + ' ago') +
        ', not confirmed';
    }
    return value;
  }

  // Failed/cached states are unconfirmed. Unchecked is deliberately neutral:
  // it says no query has happened, not that a query failed or found nothing.
  function summaryProvenance(currentMeta, now) {
    if (!currentMeta || currentMeta.kind === 'unchecked') {
      return WX.hasLocation()
        ? 'NWS alerts have not been checked for this location.'
        : 'NWS alerts not checked: no location set.';
    }
    if (currentMeta.kind === 'checked') return null;
    const why = currentMeta.reason ? ' (' + currentMeta.reason + ')' : '';
    const seconds = dataAge(currentMeta, now);
    if (seconds === null) return 'UNCONFIRMED \u2014 no confirmed alert data' + why + '.';
    return 'UNCONFIRMED \u2014 ' + provenanceWord(currentMeta.kind) + ' ' +
      WX.fmtAge(seconds) + ' ago' + why + '.';
  }

  function renderUrgent() {
    const el = $('urgentBanner');
    const live = activeFeatures();
    const top = live[0];
    const sev = top ? sevOf(top) : null;
    const urgent = !!top && (sev === 'Extreme' || sev === 'Severe');
    // The banner covers the map, which the panel can be collapsed away from.
    // Mark the panel header too, so the one control that reveals the detail
    // carries the same weight as the thing it would reveal. Purely visual:
    // every announcement and count is unchanged.
    const panel = $('panelAlerts');
    if (panel) {
      // Deliberately not called `urgent`: that class already belongs to the
      // full-width absolutely positioned map banner, and borrowing it here
      // gave the sidebar panel the banner's geometry.
      panel.classList.toggle('has-extreme', urgent && sev === 'Extreme');
      panel.classList.toggle('has-severe', urgent && sev === 'Severe');
    }
    if (!urgent) { el.hidden = true; return; }
    el.hidden = false;
    el.className = 'urgent ' + sev + (meta && meta.kind !== 'checked' ? ' unverified' : '');
    const tag = emergencyTag(top);
    const line = urgentText(top, live.length, meta);
    if (tag) el.innerHTML = emergencyBadge(tag) + ' ' + WX.escapeHtml(line);
    else el.textContent = line;
  }

  /* ---------- announcements ----------
     The visible list and banner are rewritten every 30 seconds because their
     countdowns and ages advance. While they were themselves live regions, a
     screen reader re-interrupted with the same tornado warning twice a minute
     for as long as it ran. Announcement is therefore a separate, dedicated
     surface, written only when the *meaning* changes: which alerts are active,
     their severity and emergency tags, and whether they are confirmed.
     A clock advancing is not news. */
  function announcedEvent(f, fallback) {
    const event = text((f.properties || {}).event) || fallback;
    const tag = emergencyTag(f);
    return tag ? event + ' (' + tag + ')' : event;
  }

  function announcementFor(currentMeta) {
    if (!currentMeta || currentMeta.kind === 'unchecked') {
      return {
        list: WX.hasLocation()
          ? 'NWS alerts have not been checked for this location.'
          : 'NWS alerts not checked: no location set.',
        urgent: ''
      };
    }
    const live = activeFeatures();
    // Nothing defensible is shown: say the check failed, never "no alerts".
    if (currentMeta.kind === 'failed' && !live.length) {
      const why = currentMeta.reason || 'could not check NWS alerts';
      return {
        list: why.charAt(0).toUpperCase() + why.slice(1) + '. No confirmed alert list; Check alerts retries.',
        urgent: ''
      };
    }
    const unconfirmed = currentMeta && currentMeta.kind !== 'checked'
      ? (currentMeta.kind === 'cached'
        ? ' Unconfirmed; these are cached alerts.'
        : ' Unconfirmed; the last check failed.')
      : '';
    const list = (live.length
      ? live.length + ' active alert' + (live.length === 1 ? '' : 's') + ': ' +
        live.map(f => announcedEvent(f, 'Weather alert') + ', ' + sevOf(f)).join('; ')
      : 'No active NWS alerts.') + unconfirmed;
    const top = live[0];
    const sev = top ? sevOf(top) : null;
    const urgent = top && (sev === 'Extreme' || sev === 'Severe')
      ? announcedEvent(top, 'Alert') + ' in effect' +
        (live.length > 1 ? ', and ' + (live.length - 1) + ' more' : '') + '.' + unconfirmed
      : '';
    return { list: list, urgent: urgent };
  }

  function renderAnnouncements() {
    const next = announcementFor(meta);
    const listEl = $('alertsAnnounce');
    if (listEl && next.list !== lastListAnnouncement) {
      lastListAnnouncement = next.list;
      listEl.textContent = next.list;
    }
    const urgentEl = $('urgentAnnounce');
    if (urgentEl && next.urgent !== lastUrgentAnnouncement) {
      lastUrgentAnnouncement = next.urgent;
      urgentEl.textContent = next.urgent;
    }
  }

  function renderMeta() {
    if (!meta || meta.kind === 'unchecked') { $('alertsMeta').textContent = ''; return; }
    const el = $('alertsMeta');
    const attemptAge = WX.fmtAge((Date.now() - meta.ts) / 1000);
    const seconds = dataAge(meta);
    const dataAgeText = seconds === null ? null : WX.fmtAge(seconds);
    const zone = WX.zoneNote();
    const clockNote = alertClock.source === 'client'
      ? ' <span class="zone-note">Alert expiry uses this device\'s clock.</span>' : '';
    if (meta.kind === 'checked') {
      el.innerHTML = 'Last checked ' + attemptAge + ' ago.' +
        (zone ? ' <span class="zone-note">' + WX.escapeHtml(zone) + '.</span>' : '') + clockNote;
    } else if (meta.kind === 'cached') {
      // The list and the announcement already say whether there are alerts;
      // this line only says where the result came from and how old it is.
      el.innerHTML = '<span class="stale-note">' + (meta.reason === 'not checked yet this session'
        ? 'Cached ' + (dataAgeText ? dataAgeText + ' ago' : 'at an unknown time') + ', not re-checked this session.'
        : WX.escapeHtml(meta.reason) + ' — showing cached alerts from ' + dataAgeText + ' ago') +
        '</span>' + clockNote;
    } else if (meta.kind === 'stale') {
      el.innerHTML = '<span class="stale-note">' + WX.escapeHtml(meta.reason) +
        ' — showing unconfirmed alerts last confirmed ' + dataAgeText + ' ago' +
        ' (attempt ' + attemptAge + ' ago)</span>' + clockNote;
    } else {
      // The list headline already says what failed; this line only ages it.
      el.innerHTML = '<span class="stale-note">Last attempt ' + attemptAge + ' ago.</span>';
    }
  }

  /* ---------- the on-screen clock ----------
     Costs nothing and runs whether or not the network is reachable, which is
     exactly when it matters most. */
  function renderCountdowns() {
    const now = alertNow();
    $('alertsList').querySelectorAll('.alert[data-exp]').forEach(el => {
      const exp = parseInt(el.dataset.exp, 10);
      const left = el.querySelector('.alert-left');
      if (!left) return;
      left.textContent = exp <= now
        ? ' · ended ' + WX.fmtAge((now - exp) / 1000) + ' ago'
        : ' · ' + WX.fmtAge((exp - now) / 1000) + ' left';
      left.className = 'alert-left' + (exp > now && exp - now < 15 * 60000 ? ' soon' : '');
    });
  }

  function sweep() {
    // Purely visual: countdowns, ages and the banner's own age advance every
    // tick and none of that is an announcement. renderAnnouncements below is a
    // no-op unless the alert set, its severity or its provenance changed.
    renderCountdowns();
    renderMeta();
    renderUrgent();
    if (watchRows.length && watchSignature() !== watchSig) renderWatchRows();
    const now = alertNow();
    const nowExpired = new Set(features.filter(f => isExpired(f, now)));
    if (nowExpired.size === expiredFeatures.size &&
        Array.from(nowExpired).every(feature => expiredFeatures.has(feature))) {
      renderAnnouncements();
      return;
    }

    expiredFeatures = nowExpired;
    $('alertsList').querySelectorAll('.alert[data-exp]').forEach(el => {
      const ended = parseInt(el.dataset.exp, 10) <= now;
      el.classList.toggle('expired', ended);
      const zoom = el.querySelector('.alert-zoom');
      if (zoom) zoom.hidden = ended;
    });
    renderCount();
    renderUrgent();
    renderAnnouncements();
    retune();
    // The map is drawing a polygon for something that is over. Tell it.
    WX.emit('alerts', activeFeatures());
  }

  /* ---------- auto-poll ---------- */
  function intervalMins(value) {
    const mins = Number(value);
    return ALERT_INTERVAL_MINS.includes(mins) ? mins : DEFAULT_ALERT_INTERVAL_MINS;
  }

  // Strict, field by field, before any control or poller reads it. `on` and
  // `adapt` are the two that decide whether the app spends money on its own,
  // so they are accepted only as literal booleans — the JSON string "false"
  // used to pass a truthiness test and restart polling. An out-of-range
  // interval is merely normalized, because it cannot start anything by itself.
  // A record that needed repairing is rewritten rather than left to be
  // re-repaired on every boot.
  function readAlertPoll() {
    const raw = WX.store.get('alertPoll', null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      if (raw !== null) WX.store.del('alertPoll');
      return null;
    }
    const on = raw.on === true;
    const adapt = raw.adapt === true || raw.adapt === false ? raw.adapt : true;
    const mins = intervalMins(raw.mins);
    const clean = { on: on, mins: mins, adapt: adapt };
    if (raw.on !== on || raw.adapt !== adapt || raw.mins !== mins) WX.store.set('alertPoll', clean);
    return clean;
  }

  function baseIntervalMs() { return intervalMins($('autoInterval').value) * 60 * 1000; }

  function urgentActive() {
    return activeFeatures().some(f => ['Extreme', 'Severe'].includes(sevOf(f)));
  }

  function effectiveMs() {
    const base = baseIntervalMs();
    return ($('adaptToggle').checked && urgentActive()) ? Math.min(base, URGENT_POLL_MS) : base;
  }

  // Retune rather than restart: the time already elapsed still counts, so a
  // warning appearing doesn't reset the clock and delay the next check.
  function retune() {
    if (poller.running) poller.retune(effectiveMs());
    renderPollNote();
  }

  function renderPollNote() {
    const el = $('alertPollNote');
    if (!el) return;
    $('adaptToggle').disabled = !$('autoToggle').checked;
    $('autoInterval').disabled = !$('autoToggle').checked;
    const paused = WX.data.capHit && $('autoToggle').checked;
    if ($('alertSettingsSummary')) $('alertSettingsSummary').textContent = paused ? 'Paused at cap' : poller.running ? 'Every ' + Math.round(poller.intervalMs / 60000) + ' min' : 'Auto-check off';
    if (paused) {
      el.textContent = 'data cap reached — automatic alert checks are paused until the cap clears.';
      el.className = 'note warn-note';
      return;
    }
    if (!poller.running) {
      el.textContent = 'Turn on auto-check to choose a frequency.';
      el.className = 'note';
      return;
    }
    const mins = Math.round(poller.intervalMs / 60000);
    const why = poller.fails
      ? ' — backed off after ' + poller.fails + ' failed check' + (poller.fails === 1 ? '' : 's')
      : ($('adaptToggle').checked && urgentActive() ? ' — sped up, severe weather active' : '');
    el.textContent = 'checking every ' + (mins < 1 ? '<1' : mins) + 'm' + why + '.';
    el.className = 'note' + (poller.fails ? ' warn-note' : '');
  }

  function syncPoller() {
    const on = $('autoToggle').checked;
    const mins = intervalMins($('autoInterval').value);
    $('autoInterval').value = String(mins);
    poller.stop();
    // The checkbox records the user's request; the cap only gates execution.
    // Keeping those distinct lets later changes while paused win on resume.
    if (on && !WX.data.capHit) poller.start(effectiveMs());
    WX.store.set('alertPoll', {
      on: on,
      mins: mins,
      adapt: $('adaptToggle').checked
    });
    renderPollNote();
  }

  // Keep the cap check at the paid callback boundary as well as in the UI.
  // That makes a stale or programmatically-started poller harmless.
  function pollLoad() {
    if (WX.data.capHit) { renderPollNote(); return true; }
    return load({ auto: true });
  }

  /* ---------- watchlist ----------
     The point of a weather console is often somewhere you are not: the place
     you grew up, the place your parents are. Switching location to check on
     them throws away everything about where you actually are, so this asks
     about them without moving. Read-only by construction — it never touches
     WX.state, the alert list, the cache or the map. */
  let watchBusy = false;
  let watchRows = [];
  let watchCheckedAt = 0;
  let watchFocus = null;
  function closeWatchDetails() {
    if (!$('watchDetailDialog') || !$('watchDetailDialog').open) return false;
    $('watchDetailDialog').close();
    const target = watchFocus && watchFocus.isConnected ? watchFocus : $('watchBtn');
    if (target.focus) target.focus();
    return true;
  }
  /* The filter is a threshold, never an arbitrary set of severities, so no
     setting of it can hide something worse than what it shows. "Extreme only"
     is the one narrowing choice, and it says so in those words. Whatever it
     hides is counted on the row, because a filtered place must never read
     like a clear one. It is deliberately not persisted: a filter surviving a
     reload is how you end up believing nothing is happening. */
  const WATCH_FILTERS = ['all', 'Moderate', 'Severe', 'Extreme'];
  let watchFilter = 'all';
  function watchPasses(f) {
    if (watchFilter === 'all') return true;
    return (SEV_RANK[sevOf(f)] ?? 4) <= SEV_RANK[watchFilter];
  }
  function filterLabel() {
    return watchFilter === 'Extreme' ? 'Extreme only' : watchFilter + ' and above';
  }
  // A place's own zone is known only when its /points response has been read
  // (location.js records it on the saved place). Absent one, times follow the
  // active location, and every stamp names its zone either way.
  function zoneOf(row) { return (row && row.place && row.place.zone) || null; }

  function openWatchDetails(index) {
    const row = watchRows[index];
    if (!row || row.error || !$('watchDetailDialog')) return;
    watchFocus = document.activeElement;
    const zone = zoneOf(row);
    const live = row.list.filter(f => !isExpired(f, clockNow(row.clock)));
    const list = live.filter(watchPasses);
    const hidden = live.length - list.length;
    $('watchDetailTitle').textContent = row.place.name + ' · NWS alerts';
    $('watchDetailBody').innerHTML = '<p class="note">Checked ' + WX.escapeHtml(WX.stampOf(new Date(row.checkedAt), zone)) +
      '. Not monitored automatically. ' + (row.clock.source === 'client' ? 'Expiry uses an unverified device clock.' : 'Expiry uses the response clock.') +
      (zone ? ' Times in ' + WX.escapeHtml(zone) + '.'
            : ' Times follow the active location: this place\'s own zone is not known yet.') +
      (hidden ? ' ' + hidden + ' alert' + (hidden === 1 ? '' : 's') + ' below ' + WX.escapeHtml(watchFilter) + ' hidden by the severity filter.' : '') + '</p>' +
      (list.length ? list.map(f => '<article class="watch-alert ' + sevOf(f) + '"><h3>' + WX.escapeHtml(text(f.properties.event)) +
        '<span class="watch-sev"> &middot; ' + WX.escapeHtml(sevOf(f)) + '</span>' +
        // Same rule as the main list: no stated end is "n/a", never the epoch.
        '</h3><p>' + WX.escapeHtml(text(f.properties.areaDesc)) + '</p><p>Until ' +
        (expiryOf(f) ? WX.escapeHtml(WX.stampOf(new Date(expiryOf(f)), zone)) : 'n/a') + '</p><p class="preserve-lines">' +
        WX.escapeHtml(text(f.properties.description)) + '</p><p class="preserve-lines">' +
        WX.escapeHtml(text(f.properties.instruction)) + '</p></article>').join('')
        : '<p>' + (hidden ? 'Nothing at or above ' + WX.escapeHtml(watchFilter) + ' in this checked result.'
                          : 'No active NWS alerts in this checked result.') + '</p>');
    $('watchViewBtn').onclick = () => {
      WX.location.set(row.place.lat,row.place.lon,'saved',{name:row.place.name});
      closeWatchDetails();
      if ($('changeLocationBtn') && $('changeLocationBtn').focus) $('changeLocationBtn').focus();
    };
    $('watchDetailDialog').showModal();
  }

  function alertCost() { return '~' + WX.fmtBytes(WATCH_COST_BYTES); }
  function watchCost() {
    const n = WX.location.savedPlaces().length;
    return n ? WX.fmtBytes(n * WATCH_COST_BYTES) : '—';
  }

  function renderWatchCost() {
    const n = WX.location.savedPlaces().length;
    const btn = $('watchBtn');
    btn.disabled = !n || watchBusy;
    btn.hidden = !n;
    if ($('watchAddBtn')) $('watchAddBtn').hidden = !!n;
    btn.textContent = n
      ? 'Check ' + n + ' saved place' + (n === 1 ? '' : 's') + '  ·  ~' + watchCost()
      : 'no saved places yet';
    const row = $('costWatch');
    if (row) row.textContent = n ? '~' + watchCost() : 'nothing saved';
  }

  /* The watchlist gets its own announcement surface rather than sharing
     alertsAnnounce. That region is written only when the *meaning* of the
     current location's alerts changes, and its deduplication would both
     swallow a repeated watchlist result and later suppress a genuine alert
     change that happened to match what the watchlist had left behind. */
  function announceWatch(message) {
    const el = $('watchAnnounce');
    if (el) el.textContent = message || '';
  }

  /* Rendering the rows is separate from checking them: changing the severity
     filter repaints what is already in hand and must never re-run a paid
     request. `watchRows` holds every alert the check returned, and filtering
     happens only on the way to the screen. */
  // Expiry is re-read on every paint (§5.3): a row checked at 16:00 must stop
  // naming a warning that ended at 16:15 without another paid check.
  function liveList(row) {
    return (row && !row.error && row.list ? row.list : []).filter(f => !isExpired(f, clockNow(row.clock)));
  }
  function shownList(row) {
    return liveList(row).filter(watchPasses);
  }
  let watchSig = '';
  function watchSignature() { return watchRows.map(r => shownList(r).length + '/' + liveList(r).length).join(','); }

  function renderWatchRows() {
    const box = $('watchList');
    if (!box) return;
    if ($('watchFilterRow')) $('watchFilterRow').hidden = !watchRows.length;
    if (!watchRows.length) return;
    box.hidden = false;
    watchSig = watchSignature();
    box.innerHTML = watchRows.map((r, index) => {
      const shown = shownList(r);
      const top = shown[0];
      const sev = top ? sevOf(top) : null;
      const buried = liveList(r).length - shown.length;
      const what = r.error
        ? '<span class="watch-err">Could not check</span><details><summary>Details</summary>' + WX.escapeHtml(r.error) + '</details>'
        : top
          // Colour alone is not a severity: name it, as the main list does.
          ? '<span class="watch-hit ' + sev + '">' + WX.escapeHtml(text(top.properties && top.properties.event) || 'Weather alert') +
            '<span class="watch-sev"> &middot; ' + WX.escapeHtml(sev) + '</span>' +
            (shown.length > 1 ? ' +' + (shown.length - 1) : '') + '</span>'
          // A place held back by the filter is not a clear place. Saying "no
          // active alerts" over a hidden Minor one would be a lie, so the row
          // counts what it is not showing.
          : buried
            ? '<span class="watch-below">' + buried + ' below ' + WX.escapeHtml(watchFilter) + '</span>'
            : '<span class="watch-clear">No active NWS alerts</span>';
      return '<div class="watch-row"><span class="watch-name">' +
        WX.escapeHtml(r.place.name) + '</span>' + what +
        (!r.error ? '<button class="btn xs watch-details" data-watch="' + index + '" aria-label="Read cached alerts for ' + WX.escapeHtml(r.place.name) + '">Read details · free</button>' : '') +
        '<button class="btn xs watch-view" data-watch="' + index + '" aria-label="View ' + WX.escapeHtml(r.place.name) + ' on the map">View this location</button></div>';
    }).join('') + '<p class="note">Checked ' + WX.stampOf(new Date(watchCheckedAt)) +
      '. Not monitored automatically — this is a one-off check.' +
      (watchFilter === 'all' ? '' : ' Showing ' + filterLabel() + '; nothing above it can be hidden.') + '</p>';
    box.querySelectorAll('.watch-details').forEach(button => { button.onclick = () => openWatchDetails(Number(button.dataset.watch)); });
    box.querySelectorAll('.watch-view').forEach(button => { button.onclick = () => { const row = watchRows[Number(button.dataset.watch)]; if (row) WX.location.set(row.place.lat,row.place.lon,'saved',{name:row.place.name}); }; });
  }

  // Free by construction: no request, no cache read, only a repaint.
  function setWatchFilter(value) {
    watchFilter = WATCH_FILTERS.indexOf(value) >= 0 ? value : 'all';
    if ($('watchFilter')) $('watchFilter').value = watchFilter;
    renderWatchRows();
    if (!watchRows.length) return;
    const hit = watchRows.filter(r => shownList(r).length).length;
    announceWatch((watchFilter === 'all' ? 'Every severity shown' : 'Showing ' + filterLabel()) +
      ': ' + hit + ' of ' + watchRows.length + ' saved place' + (watchRows.length === 1 ? '' : 's') +
      ' with a matching alert.');
  }

  async function checkSaved() {
    const places = WX.location.savedPlaces();
    if (!places.length || watchBusy) return;
    watchBusy = true;
    renderWatchCost();
    const box = $('watchList');
    box.hidden = false;
    box.innerHTML = '<p class="hint"><span class="spin"></span>checking ' + places.length + ' places…</p>';
    // Announcing the start also separates two identical results, which a live
    // region would otherwise treat as no change and never speak a second time.
    announceWatch('Checking ' + places.length + ' saved place' + (places.length === 1 ? '' : 's') + '.');

    const rows = [];
    for (const place of places) {
      try {
        const res = await WX.trackedFetch(
          'https://api.weather.gov/alerts/active?point=' +
          place.lat.toFixed(4) + ',' + place.lon.toFixed(4),
          { headers: { 'Accept': 'application/geo+json' } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const receivedAt = Date.now();
        const watchClock = responseClock(res, receivedAt);
        const data = await res.json();
        const raw = alertCollection(data);
        const localNow = clockNow(watchClock);
        const list = raw.filter(f => !isExpired(f, localNow));
        list.sort(byPriority);
        rows.push({ place: place, list: list, clock: watchClock, checkedAt: receivedAt });
      } catch (e) {
        rows.push({ place: place, error: e.message === 'HTTP 400' ? 'outside NWS coverage' : e.message });
      }
    }

    watchRows = rows;
    watchCheckedAt = Date.now();
    renderWatchRows();

    const hit = rows.filter(r => shownList(r).length).length;
    const failed = rows.filter(r => r.error).length;
    announceWatch('Checked ' + rows.length + ' saved place' + (rows.length === 1 ? '' : 's') + ': ' +
      hit + ' with alerts, ' + (rows.length - hit - failed) + ' with no active NWS alerts' +
      (failed ? ', ' + failed + ' could not be checked' : '') + '.' +
      (watchFilter === 'all' ? '' : ' Showing ' + filterLabel() + '.'));

    watchBusy = false;
    renderWatchCost();
  }

  WX.alerts = {
    load: load,
    get cost() { return alertCost(); },
    closeWatchDetails: closeWatchDetails,
    get features() { return features; },
    get activeFeatures() { return activeFeatures(); },
    expiryOf: expiryOf,
    get everChecked() { return checkedHere; },
    stopPolling(options) {
      poller.stop();
      if (!(options && options.preserveIntent)) $('autoToggle').checked = false;
      renderPollNote();
    },
    resumePolling() {
      if (WX.data.capHit) { renderPollNote(); return false; }
      $('autoToggle').checked = true;
      syncPoller();
      return poller.running;
    },
    // Used by the clipboard summary in ui.js.
    summary() {
      const live = activeFeatures();
      if (!meta || meta.kind === 'unchecked') {
        return [summaryProvenance(meta)];
      }
      const lines = [];
      const provenance = summaryProvenance(meta);
      if (provenance) lines.push(provenance);
      if (!live.length) return lines.concat('No active NWS alerts.');
      return lines.concat(live.map(f => {
        const p = f.properties || {};
        const exp = expiryOf(f);
        const tag = emergencyTag(f);
        return '! ' + (tag ? '[' + tag + '] ' : '') + (p.event || 'Alert') + ' (' + sevOf(f) + ')' +
          (exp ? ' until ' + WX.stampOf(new Date(exp)) : '') +
          (p.areaDesc ? '\n  ' + p.areaDesc : '');
      }));
    },

    initUI() {
      // Location restoration happens before alert UI setup, so establish the
      // persisted baseline against the already-restored coordinates here.
      restoreSeenBaseline();
      $('alertsCheckBtn').onclick = load;
      $('alertsCheckBtn').textContent = 'Check alerts' + priceTag(' · ' + alertCost());
      if ($('costAlerts')) $('costAlerts').textContent = alertCost();
      if ($('watchDetailCloseBtn')) $('watchDetailCloseBtn').onclick = closeWatchDetails;
      $('autoToggle').onchange = syncPoller;
      $('autoInterval').onchange = syncPoller;
      $('adaptToggle').onchange = syncPoller;
      $('watchBtn').onclick = checkSaved;
      if ($('watchFilter')) $('watchFilter').onchange = e => setWatchFilter(e.target.value);
      WX.on('metered', () => {
        const btn = $('alertsCheckBtn');
        if (!btn.disabled && /^Check alerts/.test(btn.textContent)) {
          btn.textContent = 'Check alerts' + priceTag(' · ' + alertCost());
        }
      });
      WX.on('saved:changed', renderWatchCost);
      renderWatchCost();

      // Permission is only requested when the box is ticked, never on load.
      $('notifyToggle').onchange = async e => {
        const seq = ++notifySeq;
        if (!e.target.checked) { WX.store.set('notify', false); return; }
        if (!window.Notification) {
          e.target.checked = false;
          WX.toast('this browser has no notification support');
          return;
        }
        const perm = Notification.permission === 'granted'
          ? 'granted' : await Notification.requestPermission();
        if (seq !== notifySeq || !e.target.checked) return;
        e.target.checked = perm === 'granted';
        WX.store.set('notify', e.target.checked);
      };

      // A structured preference that starts automatic paid work has to be
      // validated field by field before any control or poller reads it: `on`
      // was previously taken by truthiness, so the JSON string "false"
      // restarted polling on its own.
      const saved = readAlertPoll();
      if (saved) {
        $('autoInterval').value = String(saved.mins);
        $('autoToggle').checked = saved.on;
        $('adaptToggle').checked = saved.adapt;
      }
      WX.on('data:ready', () => {
        if (saved && saved.on && !WX.data.capHit) syncPoller();
      });
      // This module owns the alert-settings summary: only it knows whether a
      // requested poll is actually paused and what interval is in effect.
      ['data:ready', 'data:cap', 'data:uncap'].forEach(event => WX.on(event, renderPollNote));
      $('notifyToggle').checked = WX.store.bool('notify', false) &&
        !!window.Notification && Notification.permission === 'granted';

      // A new location invalidates everything we knew about the old one — and
      // that has to include the rendered list. Clearing the badge and the
      // banner while leaving the previous place's warnings on screen made it
      // *more* misleading, and left "show area" buttons holding indices into
      // an array that no longer exists.
      WX.on('location', () => {
        locationSeq++;
        features = [];
        newIds = new Set();
        expiredFeatures = new Set();
        alertClock = clientClock();
        // The previous place's last good answer says nothing about this one.
        lastSuccess = null;
        lastListAnnouncement = null;
        lastUrgentAnnouncement = null;
        // Seen ids only apply when their persisted coordinates match this
        // place. Otherwise its first result is a silent baseline.
        everChecked = false;
        checkedHere = false;
        restoreSeenBaseline();
        meta = { kind: 'unchecked', ts: null, dataTs: null };
        // A superseded check can no longer clear its own "Checking…" or
        // failure line, and neither describes this place. Clear it here.
        if ($('alertRequestStatus')) $('alertRequestStatus').textContent = '';
        $('alertsCheckBtn').disabled = false;
        $('alertsCheckBtn').textContent = 'Check alerts' + priceTag(' · ' + alertCost());
        renderUnchecked();
        renderMeta();
        renderCount();
        renderUrgent();
        renderAnnouncements();
        retune();
        WX.emit('alerts', features);
      });

      // The zone the times are printed in can arrive after the list does.
      WX.on('timezone', () => { if (features.length) render(features, { fresh: false }); renderMeta(); });

      // Location restoration happens before this module subscribes, so derive
      // the unchecked copy from current state instead of relying on an event
      // that may already have fired.
      renderUnchecked();

      // Show the cached picture immediately on load so the app is useful
      // before (and without) a successful network call.
      const cached = readCache();
      if (cached) {
        alertClock = cached.clock;
        meta = { kind: 'cached', ts: cached.ts, dataTs: cached.ts,
          reason: 'not checked yet this session' };
        // A valid disk cache is a defensible last-known picture, so a later
        // failed check can keep showing it with its own age rather than
        // falling back to nothing.
        lastSuccess = { features: cached.features, ts: cached.ts, clock: cached.clock };
        render(cached.features, { fresh: false });
        everChecked = true;
        cached.features.forEach(f => { if (f.id) seenIds.add(f.id); });
        persistSeen(cached.features);
        renderMeta();
      }

      // Announce exactly the provenance that survived initialization. Writing
      // unchecked first and cached immediately afterward can cause two startup
      // announcements for one state.
      renderAnnouncements();

      clearInterval(tickTimer);
      tickTimer = setInterval(sweep, TICK_MS);
    }
  };

  WX.test = WX.test || {};
  WX.test.newAlertIds = (cachedIds, freshIds) => unseenWithBaseline(
    freshIds.map(id => ({ id: id })), true, new Set(cachedIds)).map(f => f.id);
  WX.test.alertResponseClock = responseClock;
  WX.test.alertClockValid = validClock;
  WX.test.alertPoint = alertPoint;
  WX.test.alertIntervalMins = intervalMins;
  WX.test.alertSummaryProvenance = summaryProvenance;
  WX.test.alertEmergencyTag = emergencyTag;
  WX.test.alertByPriority = byPriority;
  WX.test.urgentAlertText = urgentText;
  WX.test.alertPollPreference = readAlertPoll;
  WX.test.alertAnnouncementFor = announcementFor;
  WX.test.alertIsExpiredAt = (feature, clientNow, clock) =>
    isExpired(feature, clockNow(validClock(clock) ? clock : clientClock(), clientNow));

})(window.WX);
