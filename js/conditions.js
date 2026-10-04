/* conditions.js — current observations from the nearest NWS station, a short
   forecast, and an optional hourly strip.

   The gap this fills: the app could tell you a storm was coming and draw it on
   a map, but not what it was doing outside right now.

   Data shape and cost. api.weather.gov needs three hops to reach an
   observation, and the middle one is a trap: the gridpoint's station list is
   ~43 KB of GeoJSON for 56 stations when all we want is the closest. `?limit=1`
   returns the same first entry in 2.5 KB. Both setup hops are cached per
   location and never repeated, so a refresh is one 2.5 KB call.

   That same /points response also carries the location's IANA time zone, which
   is the only free way this app can know it — so resolving it here is what
   lets every clock in the app read in the weather's zone rather than the
   browser's. */

(function (WX) {
  'use strict';

  const $ = WX.$;
  const API = 'https://api.weather.gov';
  const HEADERS = { 'Accept': 'application/geo+json' };
  const STALE_OBS_MIN = 90;              // an observation older than this is not "current"
  const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;
  const META_VERSION = 4;                // v3 adds cachedAt and bounded refresh; v4 adds station elevation
  const META_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  // A cache timestamp in the future has a negative age, so an unbounded check
  // kept a corrupt record valid indefinitely. Allow only ordinary clock jitter.
  const META_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
  const META_CACHE_MAX = 24;
  const HOURLY_HOURS = 12;
  // NWS /forecast returns up to 14 day/night periods in the one response we already
  // pay for; 16 is a sanity ceiling, not a display cap. Nothing is persisted.
  const FORECAST_MAX_PERIODS = 16;
  // An observation stamped further ahead than this is not "perfectly current",
  // it is wrong, and clamping its age to zero said the opposite.
  const OBS_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
  // How long a product-specific 404/410 keeps its mapping from being remapped
  // again. Long enough to stop an unbounded paid cycle, short enough that a
  // genuinely retired station is re-resolved the same session.
  const REMAP_BLOCK_MS = 30 * 60 * 1000;

  // Measured against the live API, gzipped, as Content-Length reports them —
  // which is what the meter counts. The old "~7 KB" on the forecast button was
  // a guess and overstated it fivefold.
  const COST_SETUP = 7.5, COST_OBS = 2.5, COST_FORECAST = 1.5, COST_HOURLY = 4.7;
  const COST_FIRST_OBS = COST_SETUP + COST_OBS;
  const COST_OBS_REMAP = COST_OBS + COST_SETUP + COST_OBS;
  const COST_FORECAST_REMAP = COST_FORECAST + COST_SETUP + COST_FORECAST;
  const COST_HOURLY_REMAP = COST_HOURLY + COST_SETUP + COST_HOURLY;

  let meta = null;                       // {station, city, timeZone, forecastUrl, hourlyUrl}
  let obs = null;
  // Client time minus a response clock explicitly exposed to browser script.
  // api.weather.gov currently does not expose Date through CORS, so the normal
  // production value is null and the age is labelled as device-clock based.
  let obsClockSkewMs = null;
  let forecastPeriods = [], hourlyPeriods = [];
  let forecastRecord = null, hourlyRecord = null;
  let forecastVisible = false, hourlyVisible = false;
  let forecastFailure = '', hourlyFailure = '';
  let forecastBusy = false, hourlyBusy = false;
  let productAgeTimer = null, selectedHour = null;
  let observationAgeTimer = null;
  // Units are one app-wide choice owned by core.js (WX.units / the `units`
  // event). The override exists only for WX.test.forecastTemperature.
  let unitsOverride = null;
  const units = () => unitsOverride || WX.units();
  // Object identity is not a liveness token: an ordinary refresh can read an
  // equivalent cached metadata object while forecast/hourly is in flight.
  // This generation changes only when the place or its mapping is invalidated.
  let metadataGeneration = 0;
  // Coordinates alone do not identify a location lifetime: A -> B -> A must
  // not join a promise created during the first visit to A.
  let locationGeneration = 0;
  let refreshOwner = 0;
  let refreshButtonOwner = 0;

  const locationFlightKey = () => locationGeneration + ':' +
    (WX.hasLocation() ? WX.state.lat + ',' + WX.state.lon : 'no-location');
  // Conditions have two callers but only one paid operation per location:
  // the button and the alert-linked automatic refresh. A manual press promotes
  // an automatic flight while it is still usable, so a later cap crossing does
  // not revoke work the user explicitly requested. If the automatic flight is
  // already stopped at the cap, however, the manual press starts a new owner;
  // that is the deliberate escape hatch that keeps manual reads available.
  const refreshFlights = new Map();
  function refreshDecision(active, automatic) {
    if (automatic || !active.auto) return 'join';
    return active.capStopped ? 'supersede' : 'promote';
  }
  function refresh(opts) {
    const operation = {
      auto: !!(opts && opts.auto === true),
      locationGeneration: locationGeneration,
      hasLocation: WX.hasLocation(),
      lat: WX.hasLocation() ? WX.state.lat : null,
      lon: WX.hasLocation() ? WX.state.lon : null,
      capStopped: false,
      promise: null
    };
    const key = locationFlightKey();
    const active = refreshFlights.get(key);
    if (active) {
      // Automatic work always joins current work. Manual work joins a manual
      // owner, and promotes any automatic owner that has not actually stopped.
      // A newly crossed cap is not itself a reason to duplicate an identical
      // request already on the wire: the manual press authorizes that owner to
      // finish. Only an owner that reached a cap guard is replaced.
      const decision = refreshDecision(active, operation.auto);
      if (decision === 'join') return active.promise;
      if (decision === 'promote') {
        active.auto = false;
        return active.promise;
      }
    }

    const promise = Promise.resolve().then(() => doRefresh(operation));
    operation.promise = promise;
    refreshFlights.set(key, operation);
    const release = () => {
      if (refreshFlights.get(key) === operation) refreshFlights.delete(key);
    };
    promise.then(release, release);
    return promise;
  }
  const loadForecast = WX.singleFlight(doLoadForecast, locationFlightKey);
  const loadHourly = WX.singleFlight(doLoadHourly, locationFlightKey);

  function announceConditions(message) {
    const el = $('condAnnounce');
    if (el) el.textContent = message || '';
  }

  function setText(id, text) {
    const node = $(id);
    if (node) node.textContent = text;
  }

  function focusControl(id) {
    const node = $(id);
    if (node && typeof node.focus === 'function') node.focus();
  }

  function slowFeedback(id, text, current) {
    if (typeof setTimeout !== 'function') return null;
    return setTimeout(() => { if (current()) setText(id, text + ' Still waiting…'); }, 8000);
  }

  function stopSlow(timer) {
    if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
  }

  /* ---------- discarded continuations ----------
     These flights are keyed by location generation, coordinates and ownership,
     but deliberately not by metadata generation. Adding it would let a press
     made *during* a flight's own remap miss the in-flight key and start a
     second paid request, which is worse than what it would fix.

     What it would fix is real, though. If another path (an ordinary refresh
     that 404s and remaps) changes the mapping while this flight is in the air,
     the continuation discards its result — and a press made in that window
     joins the same doomed flight and is absorbed with it. Both presses then
     resolve having done nothing at all: no result, no error, button re-enabled.

     So say so rather than vanishing. A press that produced nothing is not
     retried automatically, because that would spend money the user has not
     been asked about a second time. */
  function abandonedForMapping(label, samePlace) {
    if (!samePlace()) return;   // the panel belongs to another place now
    announceConditions(label + ' was not loaded: the station mapping changed. Press again to retry.');
  }

  /* ---------- units ---------- */
  function temp(c) {
    if (c == null) return null;
    c = Number(c);
    if (!Number.isFinite(c)) return null;
    return units() === 'imperial'
      ? Math.round(c * 9 / 5 + 32) + '°F'
      : Math.round(c) + '°C';
  }

  function speed(kph) {
    if (kph == null) return null;
    kph = Number(kph);
    if (!Number.isFinite(kph)) return null;
    return units() === 'imperial'
      ? Math.round(kph / 1.609344) + ' mph'
      : Math.round(kph) + ' km/h';
  }

  function distance(m) {
    if (m == null) return null;
    m = Number(m);
    if (!Number.isFinite(m)) return null;
    return units() === 'imperial'
      ? (m / 1609.344).toFixed(1).replace(/\.0$/, '') + ' mi'
      : Math.round(m / 1000) + ' km';
  }

  /* ---------- observation quantities ----------
     NWS reports each value as {value, unitCode} with WMO unit codes. The usual
     codes are converted; an unknown code is treated as missing rather than
     guessed, and a null value is omitted rather than printed as 0. */
  function quantity(q, table) {
    if (!q || typeof q !== 'object' || q.value == null || q.value === '') return null;
    const n = Number(q.value);
    if (!Number.isFinite(n)) return null;
    const code = typeof q.unitCode === 'string' ? q.unitCode.replace(/^(wmoUnit|unit):/, '') : null;
    if (code === null) return n * table[Object.keys(table)[0]];
    return Object.prototype.hasOwnProperty.call(table, code) ? n * table[code] : null;
  }
  const lengthMetres = q => quantity(q, { m: 1, km: 1000, ft: 0.3048, mm: 0.001 });
  const speedKmh = q => quantity(q, { 'km_h-1': 1, 'm_s-1': 3.6, kn: 1.852, 'mi_h-1': 1.609344 });
  const pressureHpa = q => quantity(q, { Pa: 0.01, hPa: 1, mbar: 1 });
  const precipMm = q => quantity(q, { mm: 1, m: 1000, cm: 10, in: 25.4 });
  // Same code rules as quantity(): degC and degF are converted, any other
  // code is missing rather than guessed, and an absent code is the default
  // unit (degC). Not quantity() itself only because °F needs an offset.
  const tempC = q => {
    if (!q || typeof q !== 'object' || q.value == null || q.value === '') return null;
    const n = Number(q.value);
    if (!Number.isFinite(n)) return null;
    const code = typeof q.unitCode === 'string' ? q.unitCode.replace(/^(wmoUnit|unit):/, '') : null;
    if (code === null || code === 'degC') return n;
    if (code === 'degF') return (n - 32) * 5 / 9;
    return null;
  };

  function precipAmount(mm) {
    if (mm == null || !Number.isFinite(mm)) return null;
    return units() === 'imperial' ? (mm / 25.4).toFixed(2) + ' in' : mm.toFixed(1) + ' mm';
  }

  function height(m) {
    if (m == null || !Number.isFinite(m)) return null;
    return units() === 'imperial'
      ? Math.round(m / 0.3048).toLocaleString('en-US') + ' ft'
      : Math.round(m).toLocaleString('en-US') + ' m';
  }

  /* ---------- pressure ----------
     Shown as reported (NWS barometricPressure, which is the METAR altimeter
     setting: station pressure reduced to sea level through the ICAO standard
     atmosphere) in both inHg and bar. The high/normal/low word is the subtle
     part. Comparing that sea-level value with the standard pressure *at the
     station's height* would call every mountain station "high"; comparing the
     raw station pressure with 1013.25 hPa would call it permanently "low".
     The physically consistent pairing is station pressure against ISA
     pressure at the same height. Because the altimeter reduction is itself
     the ISA profile, station pressure is recovered exactly by applying that
     profile in reverse: p_stn = QNH * (1 - 2.25577e-5 h)^5.25588. Then
     p_stn - p_isa(h) = ratio(h) * (QNH - 1013.25): an ordinary day reads
     "normal" at any elevation, and the ±8 hPa band is measured in the air
     actually over the station. seaLevelPressure (the METAR SLP remark) is a
     fallback reduced with the station's own temperature history, close enough
     for a three-way word. With no known elevation the station is taken as
     sea level, which is exactly the sea-level comparison. */
  const ISA_SEA_LEVEL_HPA = 1013.25;
  const PRESSURE_NORMAL_BAND_HPA = 8;
  function isaRatio(elevationM) {
    return Math.pow(1 - 2.25577e-5 * (Number.isFinite(elevationM) ? elevationM : 0), 5.25588);
  }
  function isaPressureHpa(elevationM) { return ISA_SEA_LEVEL_HPA * isaRatio(elevationM); }
  function classifyPressure(seaLevelHpa, elevationM) {
    if (!Number.isFinite(seaLevelHpa)) return null;
    const ratio = isaRatio(elevationM);
    const stationHpa = seaLevelHpa * ratio;
    const standardHpa = ISA_SEA_LEVEL_HPA * ratio;
    const delta = stationHpa - standardHpa;
    return {
      stationHpa: stationHpa, standardHpa: standardHpa, deltaHpa: delta,
      label: delta > PRESSURE_NORMAL_BAND_HPA ? 'high' : delta < -PRESSURE_NORMAL_BAND_HPA ? 'low' : 'normal'
    };
  }
  function pressureText(seaLevelHpa, elevationM) {
    const c = classifyPressure(seaLevelHpa, elevationM);
    if (!c) return null;
    return (seaLevelHpa / 33.8639).toFixed(2) + ' inHg / ' + (seaLevelHpa / 1000).toFixed(3) + ' bar · ' + c.label;
  }

  const SKY = { SKC: 'clear', CLR: 'clear', NCD: 'clear', NSC: 'no significant cloud', FEW: 'few',
    SCT: 'scattered', BKN: 'broken', OVC: 'overcast', VV: 'sky obscured, vertical visibility' };
  function skyText(layers) {
    if (!Array.isArray(layers)) return null;
    const parts = layers.map(layer => {
      if (!layer || typeof layer !== 'object') return null;
      const amount = typeof layer.amount === 'string' ? (SKY[layer.amount] || null) : null;
      if (!amount) return null;
      const base = height(lengthMetres(layer.base));
      return base && !/clear|no significant/.test(amount) ? amount + ' at ' + base : amount;
    }).filter(Boolean);
    return parts.length ? parts.join('; ') : null;
  }

  function presentWeatherText(list) {
    if (!Array.isArray(list)) return null;
    const parts = list.map(w => {
      if (!w || typeof w !== 'object') return null;
      const words = [w.intensity, w.modifier, w.weather]
        .filter(x => typeof x === 'string' && x.trim()).map(x => x.replace(/_/g, ' '));
      if (words.length) return words.join(' ');
      return typeof w.rawString === 'string' && w.rawString.trim() ? w.rawString.trim() : null;
    }).filter(Boolean);
    return parts.length ? parts.join(', ') : null;
  }

  function stationElevation() {
    if (meta && Number.isFinite(meta.elevation)) return meta.elevation;
    const fromObs = obs ? lengthMetres(obs.elevation) : null;
    return validElevation(fromObs) ? fromObs : null;
  }

  // Full station attribution: "Name (ID)", or just the ID when unnamed.
  function stationLabel() {
    if (!meta || !meta.station) return null;
    return meta.stationName ? meta.stationName + ' (' + meta.station + ')' : meta.station;
  }

  /* Every reading the station supplied, one labelled row each, in the order a
     forecaster reads a METAR. withHead adds the temperature/sky lines the panel
     prints large, for text surfaces (the situation summary). */
  function observationRows(withHead) {
    if (!obs) return [];
    const rows = [];
    const add = (label, value) => { if (value) rows.push({ label: label, value: value }); };
    if (withHead) {
      add('Conditions', typeof obs.textDescription === 'string' ? obs.textDescription.trim() : null);
      add('Temperature', temp(tempC(obs.temperature)));
      const feelsC = tempC(obs.heatIndex) != null ? tempC(obs.heatIndex) : tempC(obs.windChill);
      const feels = temp(feelsC);
      if (feels && feels !== temp(tempC(obs.temperature))) add('Feels like', feels);
    }
    add('Present weather', presentWeatherText(obs.presentWeather));
    const wind = speed(speedKmh(obs.windSpeed));
    const gust = speed(speedKmh(obs.windGust));
    const dir = bearing(quantity(obs.windDirection, { 'degree_(angle)': 1 }));
    const calm = speedKmh(obs.windSpeed) === 0;
    add('Wind', wind ? (calm && !gust ? 'calm' : (dir ? dir + ' ' : '') + wind) +
      (gust ? ', gusts ' + gust : '') : (gust ? 'gusts ' + gust : null));
    add('Dew point', temp(tempC(obs.dewpoint)));
    const hum = quantity(obs.relativeHumidity, { percent: 1 });
    add('Humidity', hum != null ? Math.round(Math.max(0, Math.min(100, hum))) + '%' : null);
    const slp = pressureHpa(obs.barometricPressure) != null
      ? pressureHpa(obs.barometricPressure) : pressureHpa(obs.seaLevelPressure);
    add('Pressure', pressureText(slp, stationElevation()));
    add('Visibility', distance(lengthMetres(obs.visibility)));
    add('Sky cover', skyText(obs.cloudLayers));
    const hi = temp(tempC(obs.maxTemperatureLast24Hours));
    const lo = temp(tempC(obs.minTemperatureLast24Hours));
    add('24-hour high / low', hi || lo ? (hi ? 'high ' + hi : '') + (hi && lo ? ' / ' : '') + (lo ? 'low ' + lo : '') : null);
    add('Precipitation, last hour', precipAmount(precipMm(obs.precipitationLastHour)));
    add('Precipitation, last 3 hours', precipAmount(precipMm(obs.precipitationLast3Hours)));
    add('Precipitation, last 6 hours', precipAmount(precipMm(obs.precipitationLast6Hours)));
    add('Station elevation', height(stationElevation()) ? height(stationElevation()) + ' ASL' : null);
    return rows;
  }

  function bearing(deg) {
    if (!Number.isFinite(deg)) return null;
    return WX.geo.COMPASS[Math.round(deg / 22.5) % 16];
  }

  function nwsUrl(value) {
    try {
      const u = new URL(String(value));
      return u.protocol === 'https:' && u.origin === API ? u.href : null;
    } catch (e) { return null; }
  }

  function forecastTemp(value, unit) {
    if (value == null) return null;
    const n = Number(value);
    if (!Number.isFinite(n) || (unit !== 'F' && unit !== 'C')) return null;
    return temp(unit === 'F' ? (n - 32) * 5 / 9 : n);
  }

  function validPeriodText(value, max) {
    return typeof value === 'string' && !!value.trim() && value.length <= max;
  }

  function validPeriodTemperature(period) {
    if (period.temperature == null) {
      return period.temperatureUnit == null ||
        period.temperatureUnit === 'F' || period.temperatureUnit === 'C';
    }
    return typeof period.temperature === 'number' && Number.isFinite(period.temperature) &&
      (period.temperatureUnit === 'F' || period.temperatureUnit === 'C');
  }

  function validatedPeriods(raw, limit, hourly) {
    if (!Array.isArray(raw) || !raw.length) return null;
    const shown = raw.slice(0, limit);
    const valid = shown.every(period => {
      if (!period || typeof period !== 'object' || Array.isArray(period) ||
          !validPeriodText(period.shortForecast, 500) || !validPeriodTemperature(period)) {
        return false;
      }
      const start = typeof period.startTime === 'string' ? Date.parse(period.startTime) : NaN;
      const end = typeof period.endTime === 'string' ? Date.parse(period.endTime) : NaN;
      return Number.isFinite(start) && Number.isFinite(end) && end > start &&
        (hourly || validPeriodText(period.name, 160)) &&
        (period.detailedForecast == null || (typeof period.detailedForecast === 'string' &&
          period.detailedForecast.length <= 10000));
    });
    return valid ? shown : null;
  }

  // Issuance is a forecast fact, not a clock. Only an exposed HTTP Date can
  // corroborate the device clock; generatedAt/updateTime never stand in for it.
  function productRecord(props, response) {
    const issued = props && (props.generatedAt || props.updateTime);
    const issuedAt = typeof issued === 'string' ? Date.parse(issued) : NaN;
    return { retrievedAt: Date.now(), issuedAt: Number.isFinite(issuedAt) ? issuedAt : null,
      skewMs: responseSkew(response) };
  }

  function fullDate(value) {
    const date = new Date(value);
    const options = { year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
    const zone = typeof WX.getTimeZone === 'function' ? WX.getTimeZone() : meta && meta.timeZone;
    if (zone) options.timeZone = zone;
    return date.toLocaleString([], options);
  }

  function productNow(record) {
    return Date.now() - (record && Number.isFinite(record.skewMs) ? record.skewMs : 0);
  }

  function productProvenance(periods, record) {
    if (!record) return '';
    const now = productNow(record);
    const expired = periods.length && periods.every(p => Date.parse(p.endTime) <= now);
    const partlyExpired = periods.some(p => Date.parse(p.endTime) <= now);
    const issue = record.issuedAt === null ? 'Issue time unavailable' : 'Issued ' + fullDate(record.issuedAt);
    const issueFuture = record.issuedAt !== null && record.issuedAt - now > OBS_FUTURE_TOLERANCE_MS;
    return (expired ? 'Expired forecast — all displayed periods have ended. ' :
      partlyExpired ? 'Includes expired periods. ' : '') + issue +
      (issueFuture ? ' — issue time is in the future; freshness cannot be confirmed' : '') +
      ' · retrieved ' + WX.fmtAge(Math.max(0, (Date.now() - record.retrievedAt) / 1000)) + ' ago' +
      (Number.isFinite(record.skewMs) ? ' · source-clock age' :
        ' · device-clock age and expiry unverified (no readable source clock)');
  }

  function renderProductStatus(kind) {
    const forecast = kind === 'forecast';
    const periods = forecast ? forecastPeriods : hourlyPeriods;
    const record = forecast ? forecastRecord : hourlyRecord;
    const failure = forecast ? forecastFailure : hourlyFailure;
    const busy = forecast ? forecastBusy : hourlyBusy;
    const label = forecast ? 'Forecast' : 'Hourly forecast';
    const available = !!(meta && meta[forecast ? 'forecastUrl' : 'hourlyUrl']);
    const message = (busy ? 'Refreshing ' + label.toLowerCase() + '… ' : '') +
      (failure ? label + ' could not update. ' + (periods.length ? 'Showing retained forecast. ' :
        'No forecast is available. ') + (available ? 'Use the priced Retry. ' :
        'This NWS mapping does not offer the product. Refresh conditions to check its mapping. ') : '') +
      productProvenance(periods, record);
    const node = $(kind + 'Status');
    if (node) {
      if (failure) {
        const details = typeof node.querySelector === 'function' && node.querySelector('details');
        const open = details && details.open;
        replaceContent(kind + 'Status', '<p>' + WX.escapeHtml(message) + '</p><details' + (open ? ' open' : '') +
          '><summary id="' + kind + 'FailureDetails">Details</summary><p>' + WX.escapeHtml(failure) + '</p></details>');
      } else node.textContent = message;
    }
  }

  function armProductAgeTimer() {
    if (productAgeTimer !== null && typeof clearTimeout === 'function') clearTimeout(productAgeTimer);
    productAgeTimer = null;
    if ((!forecastRecord && !hourlyRecord) || typeof setTimeout !== 'function') return;
    productAgeTimer = setTimeout(() => {
      productAgeTimer = null;
      if (forecastRecord) renderForecast(forecastPeriods);
      if (hourlyRecord) renderHourly(hourlyPeriods);
      // Visible clocks tick quietly: only explicit actions announce results.
      armProductAgeTimer();
    }, 60000);
  }

  function stopObservationAgeTimer() {
    if (observationAgeTimer !== null && typeof clearTimeout === 'function') {
      clearTimeout(observationAgeTimer);
    }
    observationAgeTimer = null;
  }

  // Freshness is a changing fact, not a property frozen at fetch time. Repaint
  // the inexpensive local model once a minute so an old station reading crosses
  // the stale threshold even when the user never toggles units or refreshes.
  function armObservationAgeTimer() {
    stopObservationAgeTimer();
    if (!obs || typeof setTimeout !== 'function') return;
    observationAgeTimer = setTimeout(() => {
      observationAgeTimer = null;
      if (!obs) return;
      render();
      armObservationAgeTimer();
    }, 60 * 1000);
  }

  /* ---------- cache ---------- */
  // Keyed by rounded coordinates. NWS says office/grid mappings can change, so
  // entries expire after seven days and relevant 404/410s invalidate them.
  // Cache exactly the coordinate identity sent to /points. Rounding more
  // coarsely reused a grid/station mapping across a nearby NWS grid boundary.
  function keyFor(lat, lon) { return 'wx.' + lat.toFixed(4) + ',' + lon.toFixed(4); }
  function cacheKey() { return keyFor(WX.state.lat, WX.state.lon); }

  function validStationId(value) {
    return typeof value === 'string' && /^[A-Z0-9_-]{2,12}$/i.test(value);
  }

  function optionalText(value) {
    return value === null || (typeof value === 'string' && !!value.trim() && value.length <= 160);
  }

  function validTimeZone(value) {
    if (value === null) return true;
    if (typeof value !== 'string' || !value) return false;
    try { new Intl.DateTimeFormat(undefined, { timeZone: value }); return true; }
    catch (e) { return false; }
  }

  // Lowest NWS station is below sea level (Death Valley, -59 m); the highest
  // is well under 4,500 m. Anything outside this band is corrupt, not a place.
  function validElevation(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= -500 && value <= 9000;
  }

  /* Persisted metadata used to bypass every rule a fresh response has to pass:
     the station-identifier allowlist, the nwsUrl() origin restriction, and any
     plausibility bound on the timestamp. Corrupt state could therefore keep a
     stale mapping forever, build an invalid station request, fetch an
     unintended cached URL, or install a bad time zone before anything new was
     fetched. Cached records are now held to exactly the same rules, and a
     record failing any of them is deleted whole rather than partly trusted. */
  function validateMeta(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw.v !== META_VERSION || !Number.isFinite(raw.cachedAt)) return null;
    const age = Date.now() - raw.cachedAt;
    if (age >= META_TTL_MS || age < -META_FUTURE_TOLERANCE_MS) return null;
    if (!validStationId(raw.station)) return null;

    const stationName = raw.stationName == null ? null : raw.stationName;
    const city = raw.city == null ? null : raw.city;
    const timeZone = raw.timeZone == null ? null : raw.timeZone;
    if (!optionalText(stationName) || !optionalText(city) || !validTimeZone(timeZone)) return null;

    const forecastUrl = raw.forecastUrl == null ? null : nwsUrl(raw.forecastUrl);
    const hourlyUrl = raw.hourlyUrl == null ? null : nwsUrl(raw.hourlyUrl);
    if (raw.forecastUrl != null && !forecastUrl) return null;
    if (raw.hourlyUrl != null && !hourlyUrl) return null;
    // v4: station elevation in metres, or null when NWS did not give one. It
    // decides the pressure verdict, so an implausible value rejects the record.
    const elevation = raw.elevation == null ? null : raw.elevation;
    if (elevation !== null && !validElevation(elevation)) return null;

    return {
      v: META_VERSION, cachedAt: raw.cachedAt, station: raw.station,
      stationName: stationName, city: city, timeZone: timeZone,
      forecastUrl: forecastUrl, hourlyUrl: hourlyUrl, elevation: elevation
    };
  }

  // Entries written before the time zone was captured are treated as absent:
  // this cache is by design rarely refreshed, so an old entry would otherwise
  // keep the app in the browser's zone at that location for its whole life.
  function readMetaFor(key) {
    const raw = WX.store.get(key, null);
    if (raw === null) return null;
    const m = validateMeta(raw);
    if (!m) { WX.store.del(key); return null; }
    return m;
  }
  function readMeta() { return WX.hasLocation() ? readMetaFor(cacheKey()) : null; }

  function pruneMetaCache(keepKey) {
    const valid = [];
    WX.store.keys('wx.').forEach(key => {
      const m = readMetaFor(key);
      if (m) valid.push({ key: key, cachedAt: m.cachedAt });
    });
    valid.sort((a, b) => b.cachedAt - a.cachedAt);
    valid.slice(META_CACHE_MAX).forEach(entry => {
      if (entry.key !== keepKey) WX.store.del(entry.key);
    });
  }

  // Takes the coordinates it is resolving for rather than reading WX.state, and
  // writes under the key derived from *those*. Reading state after the awaits
  // wrote the old location's station under the new location's key — and since
  // this cache is by design never re-fetched, that place reported another
  // city's weather permanently.
  /* ---------- terminal 404/410 handling ----------
     A 404 from a *freshly resolved* mapping does not mean the mapping is
     obsolete — it usually means this station has no recent observation, or
     this grid point publishes no hourly product. Treating it as obsolete made
     every later attempt invalidate the mapping, pay for another points +
     stations remap, and reach the same 404: an unbounded paid cycle driven by
     a permanent upstream condition.

     So each (location, product) pair remembers the mapping identity that just
     failed after being refreshed. While that block stands, the product request
     is still retried — it is cheap and the station may start reporting — but
     no remap is paid for. Any success, a changed identity, or the block
     ageing out clears it. */
  const remapBlocks = new Map();

  function blockKey(key, product) { return key + '|' + product; }

  function blockRemap(key, product, identity) {
    remapBlocks.set(blockKey(key, product), { identity: identity, at: Date.now() });
  }

  function remapAllowed(key, product, identity) {
    const id = blockKey(key, product);
    const rec = remapBlocks.get(id);
    if (!rec) return true;
    if (rec.identity !== identity || Date.now() - rec.at > REMAP_BLOCK_MS) {
      remapBlocks.delete(id);
      return true;
    }
    return false;
  }

  function clearRemapBlock(key, product) { remapBlocks.delete(blockKey(key, product)); }

  function gone(status) { return status === 404 || status === 410; }

  // Client time minus a server clock that browser JavaScript can actually
  // read. Date is *not* a CORS-safelisted response header; api.weather.gov
  // would have to expose it explicitly (or be reached through a same-origin
  // proxy) for this to return a value. null is therefore the expected live
  // path and means the age below is explicitly device-clock/unverified.
  function responseSkew(res) {
    let header = null;
    try { header = res && res.headers ? res.headers.get('date') : null; }
    catch (e) { return null; }
    const serverNow = header ? Date.parse(header) : NaN;
    const skew = Date.now() - serverNow;
    return Number.isFinite(serverNow) && Number.isFinite(skew) &&
      Math.abs(skew) <= MAX_CLOCK_SKEW_MS ? skew : null;
  }

  function autoCapError(opts) {
    if (opts && opts.auto && WX.data.capHit) {
      opts.capStopped = true;
      return new DOMException('data cap reached', 'AbortError');
    }
    return null;
  }

  // A grid/station remap is authoritative independently of whether the paid
  // product that triggered it succeeds. Adopt it in one place and invalidate
  // only models whose identity changed. This also gives an in-flight
  // observation that lost metadata-generation ownership a current UI to fall
  // back to instead of leaving its old loading message behind.
  function adoptMeta(fresh, previous) {
    const stationChanged = !!(previous && previous.station !== fresh.station);
    const forecastChanged = !!(previous && previous.forecastUrl !== fresh.forecastUrl);
    const hourlyChanged = !!(previous && previous.hourlyUrl !== fresh.hourlyUrl);

    meta = fresh;
    WX.setTimeZone(fresh.timeZone);

    if (stationChanged) {
      obs = null;
      obsClockSkewMs = null;
      stopObservationAgeTimer();
      $('condBody').innerHTML =
        '<p class="hint">Station mapping changed; conditions have not been checked yet.</p>';
      announceConditions('Station mapping changed. Conditions have not been checked yet.');
      announceChecked();
    } else if (obs) {
      render();
    }

    if (forecastChanged) {
      const active = typeof document !== 'undefined' && document.activeElement;
      const box = $('forecastBox');
      const restoreFocus = !!(active && ((typeof box.contains === 'function' && box.contains(active)) ||
        active.id === 'forecastCloseBtn' || active.id === 'forecastRefreshBtn'));
      forecastPeriods = [];
      forecastRecord = null;
      forecastFailure = '';
      forecastVisible = false;
      $('forecastBox').hidden = true;
      if (restoreFocus) focusControl(fresh.forecastUrl ? 'forecastBtn' : 'condBtn');
    }
    if (hourlyChanged) {
      const active = typeof document !== 'undefined' && document.activeElement;
      const row = $('hourlyRow'), detail = $('hourlyDetail');
      const restoreFocus = !!(active && ((typeof row.contains === 'function' && row.contains(active)) ||
        (detail && typeof detail.contains === 'function' && detail.contains(active))));
      hourlyPeriods = [];
      hourlyRecord = null;
      hourlyFailure = '';
      hourlyVisible = false;
      closeHourlyDetail(false);
      $('hourlyRow').hidden = true;
      if (restoreFocus) focusControl(fresh.hourlyUrl ? 'hourlyBtn' : 'condBtn');
    }
    renderCosts();
  }

  async function resolveMeta(lat, lon, force, opts, ownsLifetime) {
    const key = keyFor(lat, lon);
    const current = typeof ownsLifetime === 'function'
      ? ownsLifetime : () => WX.state.lat === lat && WX.state.lon === lon;
    const requireCurrent = () => {
      if (!current()) throw new DOMException('superseded', 'AbortError');
    };
    requireCurrent();
    const cached = force ? null : readMetaFor(key);
    if (cached) return cached;

    const beforePoints = autoCapError(opts);
    if (beforePoints) throw beforePoints;
    const p = await WX.trackedFetch(
      API + '/points/' + lat.toFixed(4) + ',' + lon.toFixed(4), { headers: HEADERS });
    if (!current()) {
      WX.discardResponse(p);
      throw new DOMException('superseded', 'AbortError');
    }
    if (!p.ok) throw new Error('HTTP ' + p.status);
    const pj = await p.json();
    requireCurrent();
    const props = pj.properties || {};
    const stationsUrl = nwsUrl(props.observationStations);
    if (!stationsUrl) throw new Error('no valid grid point here');

    // ?limit=1 instead of the full list: 2.5 KB rather than 43 KB, same answer.
    requireCurrent();
    const beforeStations = autoCapError(opts);
    if (beforeStations) throw beforeStations;
    const s = await WX.trackedFetch(stationsUrl + (stationsUrl.includes('?') ? '&' : '?') + 'limit=1',
      { headers: HEADERS });
    if (!current()) {
      WX.discardResponse(s);
      throw new DOMException('superseded', 'AbortError');
    }
    if (!s.ok) throw new Error('HTTP ' + s.status);
    const sj = await s.json();
    requireCurrent();
    const first = (sj.features || [])[0];
    if (!first) throw new Error('no observation station nearby');

    const station = first.properties && first.properties.stationIdentifier;
    if (typeof station !== 'string' || !/^[A-Z0-9_-]{2,12}$/i.test(station)) {
      throw new Error('invalid observation station');
    }
    const candidate = {
      v: META_VERSION,
      cachedAt: Date.now(),
      station: station,
      stationName: typeof first.properties.name === 'string' ? first.properties.name : null,
      city: props.relativeLocation && props.relativeLocation.properties &&
        typeof props.relativeLocation.properties.city === 'string' &&
        typeof props.relativeLocation.properties.state === 'string'
        ? props.relativeLocation.properties.city + ', ' + props.relativeLocation.properties.state : null,
      timeZone: typeof props.timeZone === 'string' ? props.timeZone : null,
      forecastUrl: nwsUrl(props.forecast),
      hourlyUrl: nwsUrl(props.forecastHourly),
      elevation: (e => validElevation(e) ? e : null)(lengthMetres(first.properties.elevation))
    };
    // Fresh upstream metadata must satisfy the same contract as persisted
    // metadata before it can affect requests, clocks, or the cache.
    const m = validateMeta(candidate);
    if (!m) throw new Error('invalid conditions metadata');
    // Coordinates can return to the same values during A -> B -> A. The exact
    // caller/lifetime guard, not coordinate equality, owns this cache commit.
    requireCurrent();
    WX.store.set(key, m);
    pruneMetaCache(key);
    return m;
  }

  /* ---------- fetch ---------- */
  async function doRefresh(operation) {
    const sameLifetime = () => locationGeneration === operation.locationGeneration &&
      operation.hasLocation === WX.hasLocation() && (!operation.hasLocation ||
        (WX.state.lat === operation.lat && WX.state.lon === operation.lon));
    if (!sameLifetime()) return;
    if (!operation.hasLocation) {
      $('condBody').innerHTML = '<p class="hint">Set a location first.</p>';
      announceConditions('Set a location before reading conditions.');
      return;
    }
    // Alert-linked conditions are automatic work. The alert response is
    // accounted before its event is emitted, so honor a cap crossed by that
    // response before changing UI or making even the first conditions request.
    if (autoCapError(operation)) return;
    const owner = ++refreshOwner;
    refreshButtonOwner = owner;
    const lat = operation.lat, lon = operation.lon;
    const here = sameLifetime;
    let expectedGeneration = metadataGeneration;
    let expectedStation = null;
    const current = () => owner === refreshOwner && here() &&
      (expectedStation ? (!meta || meta.station === expectedStation) :
        metadataGeneration === expectedGeneration);
    const ownsResolution = () => owner === refreshOwner && here() &&
      metadataGeneration === expectedGeneration;
    $('condBtn').disabled = true;
    $('condBtn').textContent = 'Refreshing conditions…';
    if (!obs) $('condBody').innerHTML = '<p class="hint"><span class="spin"></span>reading nearest station…</p>';
    setText('condStatus', 'Refreshing conditions…' + (obs ? ' Showing the previous observation.' : ''));
    const slowTimer = slowFeedback('condStatus', 'Refreshing conditions…', current);
    announceConditions('Reading conditions from the nearest NWS station.');
    try {
      const key = keyFor(lat, lon);
      const hadCached = !!readMetaFor(key);
      let m = await resolveMeta(lat, lon, false, operation, ownsResolution);
      if (!ownsResolution()) return;
      expectedStation = m.station;
      adoptMeta(m, meta);
      // A mapping resolved on this very call has already been paid for and is
      // by definition current; remapping it again would buy nothing.
      let freshlyResolved = !hadCached;
      const observationUrl = station => API + '/stations/' + station + '/observations/latest';
      const beforeObservation = autoCapError(operation);
      if (beforeObservation) throw beforeObservation;
      let r = await WX.trackedFetch(observationUrl(m.station), { headers: HEADERS });
      if (!current()) { WX.discardResponse(r); return; }
      if (gone(r.status) && !freshlyResolved && remapAllowed(key, 'obs', m.station)) {
        const previousMeta = m;
        expectedGeneration = ++metadataGeneration;
        expectedStation = null;
        WX.store.del(key);
        m = await resolveMeta(lat, lon, true, operation, ownsResolution);
        if (!ownsResolution()) return;
        expectedStation = m.station;
        adoptMeta(m, previousMeta);
        freshlyResolved = true;
        const beforeRetry = autoCapError(operation);
        if (beforeRetry) throw beforeRetry;
        r = await WX.trackedFetch(observationUrl(m.station), { headers: HEADERS });
        if (!current()) { WX.discardResponse(r); return; }
      }
      if (gone(r.status)) {
        // The mapping is current and the station still has nothing. Record it
        // so the next attempt is one cheap request, not another full remap.
        if (freshlyResolved) blockRemap(key, 'obs', m.station);
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      // Use a source clock only if the browser was genuinely allowed to read
      // one. Live NWS responses do not currently expose Date, so their normal
      // provenance is the explicit device-clock/unverified branch.
      const skew = responseSkew(r);
      const payload = await r.json();
      const body = payload && payload.properties;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error('malformed observation response');
      }
      if (!current()) return;      // don't paint an old station/generation
      clearRemapBlock(key, 'obs');
      // A sibling may have refreshed equivalent station metadata meanwhile.
      // Keep its newer forecast URLs instead of rolling the mapping back.
      if (!meta || metadataGeneration === expectedGeneration) meta = m;
      obs = body;
      obsClockSkewMs = skew;
      WX.setTimeZone(meta.timeZone);
      render();
      armObservationAgeTimer();
      setText('condStatus', '');
      announceConditions('Conditions updated. ' +
        observationAgeText(observationAge(obs.timestamp, obsClockSkewMs)) + '.');
      announceChecked();
    } catch (e) {
      if (!current()) return;
      // A failed refresh is not an observation. Clear the authoritative model
      // as well as changing the DOM so a unit toggle or clipboard summary
      // cannot resurrect the previously successful reading as current.
      obs = null;
      obsClockSkewMs = null;
      stopObservationAgeTimer();
      announceChecked();
      if (e && e.name === 'AbortError' && operation.auto && WX.data.capHit) {
        $('condBody').innerHTML = '<p class="hint">Automatic conditions stopped at the data cap.</p>';
        setText('condStatus', 'Automatic conditions stopped at the data cap. Manual refresh still works.');
        announceConditions('Automatic conditions stopped at the data cap.');
        return;
      }
      const why = e.message === 'HTTP 404'
        ? 'that station has no recent observation'
        : e.message === 'HTTP 400'
          ? 'NWS observations cover the United States only'
          : /malformed|invalid/i.test(e.message) ? 'NWS returned an unreadable response' :
            'the request did not finish successfully';
      $('condBody').innerHTML = '<p class="hint">Could not read conditions (' + WX.escapeHtml(why) + ').</p>';
      const status = $('condStatus');
      if (status) status.innerHTML = '<p>Conditions unavailable. No observation is shown. Retry using Refresh conditions; ' +
        WX.escapeHtml($('condCost').textContent) + '.</p><details><summary id="condFailureDetails">Details</summary><p>' +
        WX.escapeHtml(e.message) + '</p></details>';
      announceConditions('Could not read conditions: ' + why + '.');
    } finally {
      stopSlow(slowTimer);
      if (owner === refreshButtonOwner && here()) {
        refreshButtonOwner = 0;
        $('condBtn').disabled = false;
        $('condBtn').textContent = 'Refresh conditions';
        if (!current()) {
          setText('condStatus', 'Station mapping changed. Refresh conditions to check the current station.');
          if (!obs) $('condBody').innerHTML = '<p class="hint">Station mapping changed; conditions have not been checked yet.</p>';
        }
        renderCosts();
      }
    }
  }

  async function doLoadForecast() { return loadTextProduct('forecast'); }
  async function doLoadHourly() { return loadTextProduct('hourly'); }

  async function loadTextProduct(kind) {
    const isForecast = kind === 'forecast';
    const urlField = isForecast ? 'forecastUrl' : 'hourlyUrl';
    if (!meta || !meta[urlField]) return;
    const lat = WX.state.lat, lon = WX.state.lon, lifetime = locationGeneration;
    let expectedMeta = meta;
    let expectedGeneration = metadataGeneration;
    const samePlace = () => locationGeneration === lifetime && WX.state.lat === lat && WX.state.lon === lon;
    // A sibling remap only invalidates this result if its actual URL changes.
    const here = () => samePlace() && !!meta && meta[urlField] === expectedMeta[urlField];
    const ownsResolution = () => samePlace() && metadataGeneration === expectedGeneration;
    const key = keyFor(lat, lon);
    const label = isForecast ? 'Forecast' : 'Hourly forecast';
    let freshlyResolved = false;
    if (isForecast) { forecastBusy = true; forecastFailure = ''; forecastVisible = true; }
    else { hourlyBusy = true; hourlyFailure = ''; hourlyVisible = true; }
    renderCosts();
    renderProductStatus(kind);
    if (isForecast) $('forecastBox').hidden = false;
    else $('hourlyRow').hidden = false;
    announceConditions('Loading the ' + label.toLowerCase() + '.');
    const slowTimer = slowFeedback(kind + 'Status', 'Refreshing ' + label.toLowerCase() + '…', here);
    try {
      let r = await WX.trackedFetch(expectedMeta[urlField], { headers: HEADERS });
      if (!here()) { WX.discardResponse(r); abandonedForMapping('The ' + label.toLowerCase(), samePlace); return; }
      if (gone(r.status) && remapAllowed(key, kind, expectedMeta[urlField])) {
        WX.discardResponse(r);
        const previousMeta = expectedMeta;
        expectedGeneration = ++metadataGeneration;
        WX.store.del(key);
        const fresh = await resolveMeta(lat, lon, true, null, ownsResolution);
        if (!ownsResolution()) { abandonedForMapping('The ' + label.toLowerCase(), samePlace); return; }
        expectedMeta = fresh;
        const visible = isForecast ? forecastVisible : hourlyVisible;
        adoptMeta(fresh, previousMeta);
        if (isForecast) forecastVisible = visible;
        else hourlyVisible = visible;
        freshlyResolved = true;
        if (!fresh[urlField]) {
          blockRemap(key, kind, null);
          throw new Error('no ' + label.toLowerCase() + ' for refreshed grid point');
        }
        r = await WX.trackedFetch(fresh[urlField], { headers: HEADERS });
        if (!here()) { WX.discardResponse(r); abandonedForMapping('The ' + label.toLowerCase(), samePlace); return; }
      }
      if (gone(r.status) && freshlyResolved) blockRemap(key, kind, expectedMeta[urlField]);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const payload = await r.json();
      if (!here()) { abandonedForMapping('The ' + label.toLowerCase(), samePlace); return; }
      const props = payload && payload.properties;
      const periods = validatedPeriods(props && props.periods, isForecast ? FORECAST_MAX_PERIODS : HOURLY_HOURS, !isForecast);
      if (!periods) throw new Error('malformed or empty ' + label.toLowerCase() + ' response');
      const record = productRecord(props, r);
      clearRemapBlock(key, kind);
      if (isForecast) {
        forecastPeriods = periods;
        forecastRecord = record;
        renderForecast(periods);
      } else {
        hourlyPeriods = periods;
        hourlyRecord = record;
        if (selectedHour && !periods.some(p => p.startTime === selectedHour)) {
          const detail = $('hourlyDetail');
          const active = typeof document !== 'undefined' && document.activeElement;
          closeHourlyDetail(!!(detail && typeof detail.contains === 'function' && detail.contains(active)));
        }
        renderHourly(periods);
      }
      armProductAgeTimer();
      const expired = periods.every(p => Date.parse(p.endTime) <= productNow(record));
      announceConditions(label + (expired ? ' received, but all periods have expired. ' : ' updated: ' + periods.length +
        (isForecast ? ' period' : ' hour') + (periods.length === 1 ? '' : 's') + '. ') + productProvenance(periods, record));
    } catch (e) {
      if (here() || (samePlace() && ownsResolution())) {
        const message = e && e.message || 'Request failed';
        if (isForecast) forecastFailure = message;
        else hourlyFailure = message;
        const periods = isForecast ? forecastPeriods : hourlyPeriods;
        if (!periods.length) {
          const id = isForecast ? 'forecastBox' : 'hourlyCells';
          $(id).innerHTML = '<p class="hint">' + label + ' unavailable. No forecast is shown.</p>';
        }
        announceConditions(label + ' unavailable: the request did not finish successfully.' +
          (periods.length ? ' The previous forecast is retained with its original dates.' : ''));
      }
    } finally {
      stopSlow(slowTimer);
      if (samePlace()) {
        if (isForecast) forecastBusy = false;
        else hourlyBusy = false;
        if (!here() && !ownsResolution()) {
          if (isForecast) forecastFailure = 'The forecast mapping changed. Retry to check the current mapping.';
          else hourlyFailure = 'The hourly mapping changed. Retry to check the current mapping.';
        }
        renderProductStatus(kind);
        renderCosts();
      }
    }
  }
  /* ---------- observation freshness ----------
     Age used to be `Date.now() - obs.timestamp`, so a slow client clock
     presented an old reading with no warning, a fast one marked a current
     reading stale, and a future timestamp was clamped to zero minutes — the
     implausible case rendered as "perfectly current". This does not decide
     whether an image is drawn, but it does decide whether the app warns that
     "current conditions" are not current, which is the same promise in text.

     The NWS response's own clock is used when it exposed one. When it did not,
     the age is reported as unverified rather than asserted from a device clock
     nothing has corroborated. */
  function observationAge(timestamp, skewMs) {
    const observedAt = timestamp ? Date.parse(timestamp) : NaN;
    if (!Number.isFinite(observedAt)) return { minutes: null, state: 'unknown' };
    const now = Date.now() - (Number.isFinite(skewMs) ? skewMs : 0);
    const ms = now - observedAt;
    if (ms < -OBS_FUTURE_TOLERANCE_MS) return { minutes: null, state: 'future' };
    const minutes = Math.max(0, Math.round(ms / 60000));
    if (!Number.isFinite(skewMs)) return { minutes: minutes, state: 'unverified' };
    return { minutes: minutes, state: minutes > STALE_OBS_MIN ? 'stale' : 'current' };
  }

  function observationAgeText(age) {
    if (age.state === 'unknown') {
      return 'observation time unavailable — freshness cannot be confirmed';
    }
    if (age.state === 'future') {
      return 'observation is timestamped in the future — freshness cannot be confirmed';
    }
    const observed = 'observed ' + WX.fmtAge(age.minutes * 60) + ' ago';
    if (age.state === 'unverified') {
      return observed + ' by this device’s clock — the station did not supply one, so this age is unverified';
    }
    if (age.state === 'stale') return observed + ' — that station has not reported recently';
    return observed;
  }

  /* ---------- render ---------- */
  /* ---------- daylight ----------
     The one thing in this panel that spends nothing and waits for nothing: it
     needs only the coordinates and the clock, so it appears as soon as a
     location is set, survives a dead connection, and keeps its own line
     outside the observation body that render() rewrites wholesale.

     It earns its place twice. Sunset is a genuine planning fact during severe
     weather — a storm arriving after dark is a different problem from the same
     storm at 3pm — and the satellite products need the same answer to explain
     why the visible satellite band has gone black. */
  let sunTimer = null;

  function renderSun() {
    const row = $('sunRow');
    const times = WX.hasLocation() ? WX.sun.times(WX.state.lat, WX.state.lon) : null;
    if (!times) { row.hidden = true; return; }
    row.hidden = false;

    if (times.state === 'polar-day' || times.state === 'polar-night') {
      // No sunrise to print rather than a sunrise we failed to find.
      $('sunRise').textContent = '—';
      $('sunSet').textContent = '—';
      $('sunState').textContent = times.state === 'polar-day'
        ? 'sun does not set today' : 'sun does not rise today';
      $('sunState').className = 'sun-state' + (times.state === 'polar-night' ? ' dark' : '');
      return;
    }

    const now = Date.now() / 1000;
    if (times.state === 'day') {
      $('sunRise').textContent = WX.clockOf(times.sunrise);
      $('sunSet').textContent = WX.clockOf(times.sunset);
      const left = times.sunset - now;
      $('sunState').textContent = left > 0 ? WX.fmtAge(left) + ' of light left' : 'daylight';
      $('sunState').className = 'sun-state';
    } else {
      // In the dark the useful sunrise is the coming one, not the one fifteen
      // hours behind you, so show that and count toward it.
      $('sunRise').textContent = WX.clockOf(times.nextSunrise);
      $('sunSet').textContent = WX.clockOf(times.sunset);
      const until = times.nextSunrise - now;
      $('sunState').textContent = until > 0 ? 'dark · light in ' + WX.fmtAge(until) : 'dark';
      $('sunState').className = 'sun-state dark';
    }
  }

  // ui.js's start card ("Weather not checked for X") has subscribed to
  // `conditions` since the card existed, but nothing ever emitted it, so a
  // conditions-only check left the card offering Check alerts / Show radar
  // under a panel that plainly showed current conditions. Emitted wherever an
  // observation commits or clears — except the `location` handler, which
  // already repaints the card through the `location` event itself.
  function announceChecked() { WX.emit('conditions', { checked: !!obs }); }

  function render() {
    if (!obs) return;
    // A forecast 404 invalidates the grid metadata but not the last station
    // observation. Keep that reading repaintable (especially after a unit
    // toggle) while making the missing attribution explicit.
    const station = stationLabel() || 'Station metadata unavailable';
    const city = meta && meta.city ? meta.city : null;
    const t = temp(tempC(obs.temperature));
    const feelsC = tempC(obs.heatIndex) != null ? tempC(obs.heatIndex) : tempC(obs.windChill);
    const feels = temp(feelsC);

    const age = observationAge(obs.timestamp, obsClockSkewMs);
    const stale = age.state !== 'current';
    const rows = observationRows(false);

    $('condBody').innerHTML =
      '<div class="cond-head">' +
        (t ? '<span class="cond-temp">' + t + '</span>' : '') +
        '<span class="cond-text">' + WX.escapeHtml(obs.textDescription || '—') + '</span>' +
      '</div>' +
      (feels && feels !== t ? '<div class="cond-feels">feels like ' + feels + '</div>' : '') +
      (rows.length ? '<dl class="cond-rows">' + rows.map(r =>
        '<div><dt>' + WX.escapeHtml(r.label) + '</dt><dd>' + WX.escapeHtml(r.value) + '</dd></div>').join('') +
        '</dl>' : '') +
      '<p class="note' + (stale ? ' warn-note' : '') + '">' +
        WX.escapeHtml(station) + (city ? ' · ' + WX.escapeHtml(city) : '') +
        ' · ' + WX.escapeHtml(observationAgeText(age)) +
      '</p>';

    $('forecastBtn').hidden = !(meta && meta.forecastUrl);
    $('hourlyBtn').hidden = !(meta && meta.hourlyUrl);
  }

  function replaceContent(id, html) {
    const node = $(id);
    if (node.innerHTML === html) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const focused = active && typeof node.contains === 'function' && node.contains(active) ? active.id : null;
    const scroll = node.scrollLeft;
    node.innerHTML = html;
    if (focused) focusControl(focused);
    if (Number.isFinite(scroll)) node.scrollLeft = scroll;
  }

  function periodDate(period) {
    // Always include the date: relative names such as Tonight survive midnight.
    return fullDate(period.startTime);
  }

  function renderForecast(periods) {
    replaceContent('forecastBox', periods.map(p => {
      const shown = forecastTemp(p.temperature, p.temperatureUnit);
      const expired = Date.parse(p.endTime) <= productNow(forecastRecord);
      const pop = precipitation(p);
      return '<div class="fc-row' + (expired ? ' expired' : '') + '">' +
        '<span class="fc-when">' + WX.escapeHtml(p.name + ' · ' + periodDate(p)) +
          (expired ? ' · Expired' : '') + '</span>' +
        '<span class="fc-temp">' + WX.escapeHtml(shown || 'n/a') + '</span>' +
        '<span class="fc-what">' + WX.escapeHtml(p.detailedForecast || p.shortForecast) +
          (pop === null ? '' : ' Chance of precipitation: ' + pop + '%.') + '</span>' +
      '</div>';
    }).join(''));
    $('forecastBox').hidden = !forecastVisible;
    renderProductStatus('forecast');
    renderCosts();
  }

  function precipitation(period) {
    const value = period.probabilityOfPrecipitation && period.probabilityOfPrecipitation.value;
    const raw = value != null ? Number(value) : NaN;
    return Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : null;
  }

  function renderHourly(periods) {
    replaceContent('hourlyCells', periods.map((p, index) => {
      const pop = precipitation(p);
      const expired = Date.parse(p.endTime) <= productNow(hourlyRecord);
      const shown = forecastTemp(p.temperature, p.temperatureUnit);
      const description = periodDate(p) + ', ' + (shown || 'temperature unavailable') + ', ' +
        p.shortForecast + ', Chance of precipitation ' + (pop === null ? 'unavailable' : pop + '%') +
        (expired ? ', expired' : '');
      return '<button type="button" id="hourlyPeriod' + index + '" data-hour="' + index +
          '" class="hourly-cell' + (pop !== null && pop >= 30 ? ' wet' : '') +
          (expired ? ' expired' : '') + '" aria-controls="hourlyDetail" aria-expanded="' +
          (selectedHour === p.startTime ? 'true' : 'false') + '" aria-label="' + WX.escapeHtml(description) + '">' +
        '<span class="hourly-date">' + WX.escapeHtml(periodDate(p)) + '</span>' +
        '<span class="hourly-deg">' + WX.escapeHtml(shown || 'n/a') + '</span>' +
        '<span class="hourly-pop">' + (pop !== null ? pop + '%' : '·') + '</span>' +
        (expired ? '<span class="hourly-expired">Expired</span>' : '') + '</button>';
    }).join(''));
    $('hourlyRow').hidden = !hourlyVisible;
    if (selectedHour) renderHourlyDetail();
    renderProductStatus('hourly');
    renderCosts();
  }

  function renderHourlyDetail() {
    const p = hourlyPeriods.find(period => period.startTime === selectedHour);
    if (!p) return;
    const detail = $('hourlyDetail'), body = $('hourlyDetailBody');
    if (!detail || !body) return;
    const pop = precipitation(p);
    body.textContent = periodDate(p) + ' — ' + (forecastTemp(p.temperature, p.temperatureUnit) || 'Temperature unavailable') +
      '. ' + (p.detailedForecast || p.shortForecast) + '. Chance of precipitation: ' +
      (pop === null ? 'unavailable' : pop + '%') + '.' +
      (Date.parse(p.endTime) <= productNow(hourlyRecord) ? ' This period has expired.' : '');
    detail.hidden = !hourlyVisible;
  }

  function closeHourlyDetail(returnFocus) {
    const index = hourlyPeriods.findIndex(p => p.startTime === selectedHour);
    selectedHour = null;
    const detail = $('hourlyDetail');
    if (detail) detail.hidden = true;
    if (returnFocus) focusControl(index >= 0 && hourlyVisible ? 'hourlyPeriod' + index : 'hourlyBtn');
    if (hourlyPeriods.length) renderHourly(hourlyPeriods);
  }

  function toggleForecast() {
    if (!forecastPeriods.length) return loadForecast();
    forecastVisible = !forecastVisible;
    renderForecast(forecastPeriods);
    return Promise.resolve();
  }

  function toggleHourly() {
    if (!hourlyPeriods.length) return loadHourly();
    hourlyVisible = !hourlyVisible;
    if (!hourlyVisible) closeHourlyDetail(false);
    renderHourly(hourlyPeriods);
    return Promise.resolve();
  }
  // Setup is one-off per location; say which of the several prices applies.
  function renderCosts() {
    const known = !!readMeta();
    $('condCost').textContent = known
      ? '~' + COST_OBS + ' KB (up to ~' + COST_OBS_REMAP + ' KB if the NWS mapping expired)'
      : '~' + COST_FIRST_OBS + ' KB first time here, ~' + COST_OBS + ' KB after';
    for (const kind of ['forecast', 'hourly']) {
      const forecast = kind === 'forecast';
      const periods = forecast ? forecastPeriods : hourlyPeriods;
      const visible = forecast ? forecastVisible : hourlyVisible;
      const busy = forecast ? forecastBusy : hourlyBusy;
      const failure = forecast ? forecastFailure : hourlyFailure;
      const cost = forecast ? COST_FORECAST : COST_HOURLY;
      const remap = forecast ? COST_FORECAST_REMAP : COST_HOURLY_REMAP;
      const available = !!(meta && meta[forecast ? 'forecastUrl' : 'hourlyUrl']);
      const quote = '~' + cost + ' KB; up to ~' + remap + ' KB remap' +
        (WX.data.capHit ? '; manual download exceeds the cap' : '');
      const button = $(kind + 'Btn');
      button.hidden = !available && !periods.length;
      button.disabled = busy && !periods.length;
      button.textContent = periods.length ? (visible ? 'Hide ' : 'Show ') + kind + ' · free' :
        busy ? 'Refreshing ' + kind + '…' : (failure ? 'Retry ' : 'Show ') + kind + ' (' + quote + ')';
      button.setAttribute('aria-expanded', visible ? 'true' : 'false');
      const refreshButton = $(kind + 'RefreshBtn');
      if (refreshButton) {
        refreshButton.hidden = !visible;
        refreshButton.disabled = busy || !available;
        refreshButton.textContent = busy ? 'Refreshing ' + kind + '…' :
          (failure ? 'Retry ' : 'Refresh ') + kind + ' (' + quote + ')';
      }
      const status = $(kind + 'Status');
      if (status) status.hidden = !visible;
    }
    const closeForecast = $('forecastCloseBtn');
    if (closeForecast) closeForecast.hidden = !forecastVisible;
    const row = $('costCond');
    if (row) row.textContent = known
      ? '~' + COST_OBS + ' KB; up to ~' + COST_OBS_REMAP + ' KB remap'
      : '~' + COST_FIRST_OBS + ' KB first read';
  }

  WX.conditions = {
    refresh: refresh,
    // Escape from anywhere closes an open hour detail (ui.js owns the global
    // Escape order). Focus returns to the hour only if it was inside the
    // detail; otherwise the user's current focus is left where it is.
    closeDetail() {
      const detail = $('hourlyDetail');
      if (!selectedHour || !detail || detail.hidden) return false;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      closeHourlyDetail(!!(active && typeof detail.contains === 'function' && detail.contains(active)));
      return true;
    },
    // Used by the clipboard summary in ui.js.
    summary() {
      if (!obs || !meta) return null;
      const t = temp(tempC(obs.temperature));
      const wind = speed(speedKmh(obs.windSpeed));
      const dir = bearing(quantity(obs.windDirection, { 'degree_(angle)': 1 }));
      const age = observationAge(obs.timestamp, obsClockSkewMs);
      return [obs.textDescription, t, wind ? 'wind ' + (dir ? dir + ' ' : '') + wind : null]
        .filter(Boolean).join(', ') + ' (' + meta.station +
        (obs.timestamp ? ', ' + WX.stampOf(obs.timestamp) : '') + '; ' +
        observationAgeText(age) + ')';
    },
    // The station report that leads the situation summary. Formatting follows
    // the current units; times go through WX.stampOf so the caller's clock
    // mode (24-hour "Hours" in the summary) applies.
    report() {
      if (!obs || !meta) return null;
      const elevation = stationElevation();
      return {
        station: meta.station,
        stationName: meta.stationName || null,
        city: meta.city || null,
        elevation: elevation === null ? null : height(elevation) + ' ASL',
        observed: obs.timestamp ? WX.stampOf(obs.timestamp) : null,
        age: observationAgeText(observationAge(obs.timestamp, obsClockSkewMs)),
        readings: observationRows(true).filter(r => r.label !== 'Station elevation')
      };
    },

    initUI() {
      pruneMetaCache();
      $('condBtn').onclick = refresh;
      $('forecastBtn').onclick = toggleForecast;
      $('hourlyBtn').onclick = toggleHourly;
      if ($('forecastRefreshBtn')) $('forecastRefreshBtn').onclick = loadForecast;
      if ($('hourlyRefreshBtn')) $('hourlyRefreshBtn').onclick = loadHourly;
      if ($('forecastCloseBtn')) $('forecastCloseBtn').onclick = () => {
        forecastVisible = false;
        $('forecastBox').hidden = true;
        renderCosts();
        focusControl('forecastBtn');
      };
      $('hourlyCloseBtn').onclick = () => {
        hourlyVisible = false;
        closeHourlyDetail(false);
        $('hourlyRow').hidden = true;
        renderCosts();
        focusControl('hourlyBtn');
      };
      if ($('hourlyDetailCloseBtn')) $('hourlyDetailCloseBtn').onclick = () => closeHourlyDetail(true);
      $('hourlyCells').onclick = event => {
        const target = event && event.target;
        const button = target && typeof target.closest === 'function' ? target.closest('[data-hour]') : null;
        if (!button) return;
        const p = hourlyPeriods[Number(button.getAttribute('data-hour'))];
        if (!p) return;
        selectedHour = p.startTime;
        renderHourly(hourlyPeriods);
        focusControl('hourlyDetail');
      };
      if ($('hourlyDetail')) $('hourlyDetail').onkeydown = event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        closeHourlyDetail(true);
      };

      const paintUnitsToggle = () => {
        const imperial = units() === 'imperial';
        $('unitsToggle').textContent = imperial ? '°F' : '°C';
        $('unitsToggle').setAttribute('aria-label', 'Switch units to ' +
          (imperial ? 'metric (Celsius, km/h, km)' : 'imperial (Fahrenheit, mph, miles)'));
      };
      paintUnitsToggle();
      // The button is the app-wide units switch. core.js stores the choice and
      // emits `units`; this module repaints from that event like every other.
      $('unitsToggle').onclick = () => {
        WX.setUnits(units() === 'imperial' ? 'metric' : 'imperial');
      };
      WX.on('units', () => {
        paintUnitsToggle();
        if (obs) render();
        if (forecastPeriods.length) renderForecast(forecastPeriods);
        if (hourlyPeriods.length) renderHourly(hourlyPeriods);
      });

      // A new location invalidates the station, the reading and the forecast.
      // The zone goes with it — but if we have been to this place before, the
      // cached grid point already knows it, so the clocks are right from the
      // first paint without spending anything.
      WX.on('location', () => {
        ++locationGeneration;
        ++metadataGeneration;
        refreshButtonOwner = 0;
        meta = null;
        obs = null;
        obsClockSkewMs = null;
        stopObservationAgeTimer();
        announceConditions('');
        forecastPeriods = [];
        hourlyPeriods = [];
        forecastRecord = null;
        hourlyRecord = null;
        forecastFailure = hourlyFailure = '';
        forecastBusy = hourlyBusy = false;
        forecastVisible = hourlyVisible = false;
        closeHourlyDetail(false);
        armProductAgeTimer();
        setText('forecastStatus', '');
        setText('hourlyStatus', '');
        setText('condStatus', '');
        $('condBtn').disabled = false;
        $('condBtn').textContent = 'Refresh conditions';
        $('forecastBtn').disabled = false;
        $('hourlyBtn').disabled = false;
        $('condBody').innerHTML = '<p class="hint">Not checked yet.</p>';
        $('forecastBox').hidden = true;
        $('forecastBtn').hidden = true;
        $('hourlyBtn').hidden = true;
        $('hourlyRow').hidden = true;
        const cached = readMeta();
        if (cached) meta = cached;
        WX.setTimeZone(cached ? cached.timeZone : null);
        renderSun();
        renderCosts();
      });

      // The sun line is printed in the weather's zone like every other clock
      // here, so it has to be repainted when that zone is learned.
      WX.on('timezone', renderSun);
      WX.on('timezone', () => {
        if (forecastRecord) renderForecast(forecastPeriods);
        if (hourlyRecord) renderHourly(hourlyPeriods);
      });
      WX.on('data:cap', renderCosts);
      WX.on('data:uncap', renderCosts);

      // 'alerts:checked' fires only on a *successful network check*. The
      // generic 'alerts' event also fires when the cached list is painted at
      // boot and when the location changes with an empty list — listening to
      // that spent 4.2 KB on a plain page load and 7.5 KB on every location
      // change, with nobody having checked anything.
      WX.on('alerts:checked', () => {
        if ($('condWithAlerts').checked && WX.hasLocation()) refresh({ auto: true });
      });
      // Gates automatic, alert-linked paid refreshes, so it is parsed strictly:
      // by truthiness the JSON string "false" enabled it.
      $('condWithAlerts').checked = WX.store.bool('condWithAlerts', false);
      $('condWithAlerts').onchange = e => WX.store.set('condWithAlerts', e.target.checked);

      // A location restored at boot fires 'location' before this handler is
      // attached, so pick the zone up directly as well.
      const cached = readMeta();
      if (cached) { meta = cached; WX.setTimeZone(cached.timeZone); }
      renderSun();
      // A minute is finer than anything this line shows and coarse enough to
      // be free: it costs no network at all, and it is what keeps "3h 20m of
      // light left" from being a figure frozen at page load.
      clearInterval(sunTimer);
      sunTimer = setInterval(renderSun, 60000);
      renderCosts();
    }
  };

  WX.test = WX.test || {};
  WX.test.forecastTemperature = function (value, sourceUnit, targetUnits) {
    const previous = unitsOverride;
    unitsOverride = targetUnits;
    const shown = forecastTemp(value, sourceUnit);
    unitsOverride = previous;
    return shown;
  };
  WX.test.renderSunLine = renderSun;
  WX.test.validatedPeriods = validatedPeriods;
  WX.test.forecastMaxPeriods = FORECAST_MAX_PERIODS;
  WX.test.observationAge = observationAge;
  WX.test.observationAgeText = observationAgeText;
  WX.test.conditionsResponseSkew = responseSkew;
  WX.test.validateConditionsMeta = validateMeta;
  WX.test.classifyPressure = classifyPressure;
  WX.test.isaPressureHpa = isaPressureHpa;
  WX.test.pressureText = pressureText;
  WX.test.observationTempC = tempC;
  WX.test.conditionsCacheKey = keyFor;
  WX.test.conditionsRefreshDecision = refreshDecision;
  WX.test.conditionsProductProvenance = productProvenance;
  WX.test.validateConditionsPeriods = validatedPeriods;
  WX.test.hourlyPrecipitation = function (value) {
    const raw = value != null ? Number(value) : NaN;
    return Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : null;
  };

})(window.WX);
