/* spc.js — two opt-in Storm Prediction Center layers on the map:

   - the categorical convective outlook for Day 1, 2 or 3
     (`dayNotlk_cat.nolyr.geojson`, ~10 KB), drawn in SPC's own colours in
     its own pane beneath radar and the NWS warning polygons;
   - today's preliminary storm reports (`climo/reports/today.csv`, 3.8–139 KB
     measured), drawn as dots, only those in view, nearest 300 to the map
     centre, redrawn from memory when the map settles.

   Both are national files, so the price does not depend on the location.
   Each press of a Show button is exactly one download through the core fetch
   wrapper (metered, charged to "SPC" in the DATA panel); hiding is free and
   nothing here ever refreshes by itself. Panning never refetches: the reports
   are kept in memory while shown and re-filtered against the new view. */

(function (WX) {
  'use strict';

  const $ = WX.$;

  const SPC_ORIGIN = 'https://www.spc.noaa.gov';
  const outlookUrl = day => SPC_ORIGIN + '/products/outlook/day' + day + 'otlk_cat.nolyr.geojson';
  const REPORTS_URL = SPC_ORIGIN + '/climo/reports/today.csv';
  // Measured, not guessed (§11): the categorical file is ~10 KB; today.csv
  // ran 3.8–139 KB across ten days, so the reports button quotes a range.
  const OUTLOOK_QUOTE = '~10 KB';
  const REPORTS_QUOTE = '~5–140 KB';
  const MAX_DRAWN_REPORTS = 300;
  // Defensive ceilings on what a malformed or hostile file can make us hold.
  const MAX_REPORTS = 20000;
  const MAX_OUTLOOK_VERTICES = 400000;

  // Price suffix for a button label; empty on an unmetered connection.
  const priceTag = s => (WX.metered ? WX.metered.tag(s) : s);

  /* ---------- categorical outlook ----------
     SPC's own colours, used only when a feature's fill/stroke properties are
     missing or not a plain hex colour. Rank orders drawing (higher risk on
     top) and the legend. */
  const CATEGORIES = {
    TSTM: { rank: 1, name: 'General thunder', fill: '#c1e9c1', stroke: '#55bb55' },
    MRGL: { rank: 2, name: 'Marginal (1/5)',  fill: '#66a366', stroke: '#005500' },
    SLGT: { rank: 3, name: 'Slight (2/5)',    fill: '#ffe066', stroke: '#ddaa00' },
    ENH:  { rank: 4, name: 'Enhanced (3/5)',  fill: '#ffa366', stroke: '#ff6600' },
    MDT:  { rank: 5, name: 'Moderate (4/5)',  fill: '#e06666', stroke: '#cd0000' },
    HIGH: { rank: 6, name: 'High (5/5)',      fill: '#ee99ee', stroke: '#cc00cc' }
  };
  const UNKNOWN_CATEGORY = { rank: 0, name: 'Other', fill: '#8b93a5', stroke: '#8b93a5' };
  const OUTLOOK_FILL_OPACITY = 0.28;

  function validColor(value) {
    return typeof value === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value.trim())
      ? value.trim().toLowerCase() : null;
  }

  // SPC writes times as "YYYYMMDDHHmm" UTC, with *_ISO twins in newer files.
  function spcTime(compact, iso) {
    if (typeof iso === 'string' && iso) {
      const t = Date.parse(iso);
      if (Number.isFinite(t)) return t;
    }
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(compact == null ? '' : compact).trim());
    if (!m) return null;
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    return Number.isFinite(t) ? t : null;
  }

  // GeoJSON [lon, lat] rings to [lat, lon] rings; drops anything malformed.
  function polygonsOf(geom, budget) {
    if (!geom || !Array.isArray(geom.coordinates)) return [];
    const ring = values => {
      if (!Array.isArray(values)) return [];
      const out = [];
      for (const point of values) {
        if (budget.left <= 0) return [];
        if (!Array.isArray(point) || typeof point[0] !== 'number' || typeof point[1] !== 'number' ||
            !Number.isFinite(point[0]) || !Number.isFinite(point[1]) ||
            point[0] < -180 || point[0] > 180 || point[1] < -90 || point[1] > 90) continue;
        budget.left--;
        out.push([point[1], point[0]]);
      }
      return out;
    };
    const poly = rings => Array.isArray(rings) ? rings.map(ring).filter(r => r.length >= 3) : [];
    if (geom.type === 'Polygon') {
      const p = poly(geom.coordinates);
      return p.length ? [p] : [];
    }
    if (geom.type === 'MultiPolygon') return geom.coordinates.map(poly).filter(p => p.length);
    return [];
  }

  /* Returns { ok: true, areas, issued, valid, expires } or { ok: false, error }.
     An outlook with no risk areas at all is a valid answer ("no thunder
     forecast"), not a failure. */
  function parseOutlook(json) {
    if (!json || typeof json !== 'object' || json.type !== 'FeatureCollection' ||
        !Array.isArray(json.features)) {
      return { ok: false, error: 'not an SPC outlook file' };
    }
    const budget = { left: MAX_OUTLOOK_VERTICES };
    const areas = [];
    let issued = null, valid = null, expires = null;
    for (const f of json.features) {
      const p = (f && typeof f.properties === 'object' && f.properties) || {};
      if (issued === null) issued = spcTime(p.ISSUE, p.ISSUE_ISO);
      if (valid === null) valid = spcTime(p.VALID, p.VALID_ISO);
      if (expires === null) expires = spcTime(p.EXPIRE, p.EXPIRE_ISO);
      const polygons = polygonsOf(f && f.geometry, budget);
      if (!polygons.length) continue;
      const label = typeof p.LABEL === 'string' ? p.LABEL.trim().toUpperCase() : '';
      const known = Object.prototype.hasOwnProperty.call(CATEGORIES, label) ? CATEGORIES[label] : null;
      const base = known || UNKNOWN_CATEGORY;
      areas.push({
        label: known ? label : (label.slice(0, 12) || '?'),
        name: known ? base.name : (typeof p.LABEL2 === 'string' && p.LABEL2.trim()
          ? p.LABEL2.trim().slice(0, 60) : base.name),
        rank: base.rank,
        fill: validColor(p.fill) || base.fill,
        stroke: validColor(p.stroke) || base.stroke,
        polygons: polygons
      });
    }
    areas.sort((a, b) => a.rank - b.rank);
    return { ok: true, areas: areas, issued: issued, valid: valid, expires: expires };
  }

  /* ---------- storm reports ----------
     today.csv is three CSV tables stacked in one file, each with its own
     header line: Time,F_Scale,… (tornado), Time,Speed,… (wind) and
     Time,Size,… (hail; size in hundredths of an inch). Comments are free text
     and may contain commas, so everything after the seventh column is the
     comment. */
  const REPORT_TYPES = {
    tornado: { name: 'Tornado', color: '#ff4d4d' },
    wind:    { name: 'Wind',    color: '#4c8dff' },
    hail:    { name: 'Hail',    color: '#3ec46d' }
  };

  function csvFields(line) {
    const out = [];
    let cur = '', quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"' && cur.trim() === '') { quoted = true; cur = ''; }
      else if (ch === ',') { out.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    out.push(cur.trim());
    return out;
  }

  function sectionOf(fields) {
    if (!fields.length || fields[0].toLowerCase() !== 'time') return undefined;
    const k = (fields[1] || '').toLowerCase().replace(/[^a-z]/g, '');
    if (k === 'fscale' || k === 'efscale') return 'tornado';
    if (k === 'speed') return 'wind';
    if (k === 'size') return 'hail';
    return null;                       // a header we don't know: skip its rows
  }

  function parseReports(text) {
    if (typeof text !== 'string') return { ok: false, error: 'not a reports file' };
    const reports = [];
    const counts = { tornado: 0, wind: 0, hail: 0 };
    let section = null, sawHeader = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const fields = csvFields(line);
      const header = sectionOf(fields);
      if (header !== undefined) { section = header; sawHeader = true; continue; }
      if (!section || fields.length < 7 || reports.length >= MAX_REPORTS) continue;
      const time = fields[0];
      if (!/^\d{3,4}$/.test(time)) continue;
      const lat = Number(fields[5]), lon = Number(fields[6]);
      if (fields[5] === '' || fields[6] === '' || !Number.isFinite(lat) || !Number.isFinite(lon) ||
          lat < -90 || lat > 90 || lon < -180 || lon > 180 || (lat === 0 && lon === 0)) continue;
      const hhmm = time.padStart(4, '0');
      if (+hhmm.slice(0, 2) > 23 || +hhmm.slice(2) > 59) continue;
      reports.push({
        type: section,
        time: hhmm,
        magnitude: (fields[1] || '').slice(0, 12),
        location: (fields[2] || '').slice(0, 80),
        county: (fields[3] || '').slice(0, 60),
        state: (fields[4] || '').slice(0, 4),
        lat: lat, lon: lon,
        comments: fields.slice(7).join(', ').slice(0, 400)
      });
      counts[section]++;
    }
    if (!sawHeader) return { ok: false, error: 'not an SPC reports file' };
    return { ok: true, reports: reports, counts: counts };
  }

  function magnitudeText(r) {
    const m = r.magnitude;
    if (!m || /^unk$/i.test(m)) return '';
    if (r.type === 'hail' && /^\d+$/.test(m)) return (Number(m) / 100).toFixed(2) + ' in';
    if (r.type === 'wind' && /^\d+$/.test(m)) return m + ' mph';
    return m;
  }

  // In-view reports, nearest first to the centre, at most `max`.
  function selectReports(reports, bounds, center, max) {
    const none = { shown: [], inView: 0 };
    if (!bounds || !center) return none;
    const s = bounds.getSouth(), w = bounds.getWest(), n = bounds.getNorth(), e = bounds.getEast();
    if (![s, w, n, e, center.lat, center.lng].every(Number.isFinite)) return none;
    const k = Math.cos(center.lat * Math.PI / 180);
    const inView = [];
    for (const r of reports || []) {
      if (r.lat < s || r.lat > n || r.lon < w || r.lon > e) continue;
      const dx = (r.lon - center.lng) * k, dy = r.lat - center.lat;
      inView.push({ r: r, d: dx * dx + dy * dy });
    }
    inView.sort((a, b) => a.d - b.d);
    return { shown: inView.slice(0, max).map(x => x.r), inView: inView.length };
  }

  /* ---------- state ---------- */
  const outlook = {
    data: null,        // parsed outlook while shown
    day: null,         // day of `data`
    shown: false,
    busy: false,
    seq: 0,
    controller: null,
    fetchedAt: null,
    layer: null,
    failure: ''
  };
  const storm = {
    data: null,
    shown: false,
    busy: false,
    seq: 0,
    controller: null,
    fetchedAt: null,
    layer: null,
    failure: ''
  };

  function liveMap() { return WX.mapview ? WX.mapview.map : null; }

  function selectedDay() {
    const sel = $('outlookDay');
    const day = sel ? Number(sel.value) : 1;
    return day === 2 || day === 3 ? day : 1;
  }

  function capNote() {
    return WX.data && WX.data.capHit ? '; manual download exceeds the cap' : '';
  }

  function setText(id, text) {
    const el = $(id);
    if (el) el.textContent = text;
  }

  function stamp(ms) { return ms === null ? 'n/a' : WX.stampOf(new Date(ms)); }

  /* ---------- drawing ---------- */
  function clearOutlookLayer() {
    if (outlook.layer) outlook.layer.clearLayers();
  }

  function drawOutlook() {
    const map = liveMap();
    if (!map || !outlook.shown || !outlook.data) { clearOutlookLayer(); return; }
    if (!outlook.layer || outlook.layer._wxMap !== map) {
      outlook.layer = L.layerGroup().addTo(map);
      outlook.layer._wxMap = map;
    }
    outlook.layer.clearLayers();
    for (const area of outlook.data.areas) {
      for (const polygon of area.polygons) {
        L.polygon(polygon, {
          pane: 'outlookPane', color: area.stroke, weight: 1.5, opacity: 0.95,
          fillColor: area.fill, fillOpacity: OUTLOOK_FILL_OPACITY
        }).addTo(outlook.layer);
      }
    }
  }

  function clearReportsLayer() {
    if (storm.layer) storm.layer.clearLayers();
  }

  function reportTooltip(r) {
    const mag = magnitudeText(r);
    const place = [r.location, r.county, r.state].filter(Boolean).join(', ');
    return WX.escapeHtml(REPORT_TYPES[r.type].name + (mag ? ' ' + mag : '') + ' · ' +
      r.time.slice(0, 2) + ':' + r.time.slice(2) + ' UTC' + (place ? ' · ' + place : '') +
      (r.comments ? ' — ' + r.comments : ''));
  }

  function drawReports() {
    const map = liveMap();
    if (!map || !storm.shown || !storm.data) { clearReportsLayer(); return; }
    if (!storm.layer || storm.layer._wxMap !== map) {
      storm.layer = L.layerGroup().addTo(map);
      storm.layer._wxMap = map;
    }
    storm.layer.clearLayers();
    let pick = { shown: [], inView: 0 };
    try { pick = selectReports(storm.data.reports, map.getBounds(), map.getCenter(), MAX_DRAWN_REPORTS); }
    catch (e) { /* view not measurable yet */ }
    for (const r of pick.shown) {
      const t = REPORT_TYPES[r.type];
      L.circleMarker([r.lat, r.lon], {
        radius: 4, color: '#0b0d0f', weight: 1, fillColor: t.color, fillOpacity: 0.95
      }).bindTooltip(reportTooltip(r), { direction: 'top', offset: [0, -4] }).addTo(storm.layer);
    }
    storm.drawn = pick.shown.length;
    storm.inView = pick.inView;
    renderReports();
  }

  /* ---------- legends ---------- */
  function legendItem(fill, stroke, text, round) {
    const item = document.createElement('span');
    item.className = 'spc-key';
    const sw = document.createElement('i');
    sw.className = 'spc-swatch' + (round ? ' round' : '');
    sw.style.background = fill;
    sw.style.borderColor = stroke;
    item.appendChild(sw);
    item.appendChild(document.createTextNode(text));
    return item;
  }

  function renderOutlookLegend() {
    const box = $('outlookLegend');
    if (!box) return;
    box.textContent = '';
    if (!outlook.shown || !outlook.data || !outlook.data.areas.length) { box.hidden = true; return; }
    box.className = 'spc-legend';
    const seen = new Set();
    for (const area of outlook.data.areas.slice().sort((a, b) => b.rank - a.rank)) {
      const key = area.label + area.fill;
      if (seen.has(key)) continue;
      seen.add(key);
      box.appendChild(legendItem(area.fill, area.stroke, area.label + ' ' + area.name));
    }
    box.hidden = false;
  }

  function renderReportsLegend() {
    const box = $('reportsLegend');
    if (!box) return;
    box.textContent = '';
    if (!storm.shown || !storm.data) { box.hidden = true; return; }
    box.className = 'spc-legend';
    for (const type of ['tornado', 'wind', 'hail']) {
      const t = REPORT_TYPES[type];
      box.appendChild(legendItem(t.color, '#0b0d0f', t.name + ' ' + storm.data.counts[type], true));
    }
    box.hidden = false;
  }

  /* ---------- controls ---------- */
  function renderOutlook() {
    const btn = $('outlookBtn');
    const map = liveMap();
    if (btn) {
      btn.disabled = !map || outlook.busy;
      btn.setAttribute('aria-pressed', outlook.shown ? 'true' : 'false');
      btn.textContent = outlook.busy ? 'Loading outlook…'
        : outlook.shown ? 'Hide outlook'
        : (outlook.failure ? 'Retry outlook' : 'Show outlook') +
          priceTag(' (' + OUTLOOK_QUOTE + capNote() + ')');
    }
    let status = '';
    if (!map) status = outlook.shown ? 'Opens with the map.' : '';
    else if (outlook.busy) status = 'Downloading the Day ' + selectedDay() + ' outlook from SPC…';
    else if (outlook.failure) status = outlook.failure;
    else if (outlook.shown && outlook.data) {
      const d = outlook.data;
      const expired = d.expires !== null && Date.now() > d.expires;
      status = 'Day ' + outlook.day + ' outlook' +
        (d.issued !== null ? ', issued ' + stamp(d.issued) : '') +
        (d.valid !== null && d.expires !== null ? '; valid ' + stamp(d.valid) + ' to ' + stamp(d.expires) : '') +
        (expired ? ' (expired; press Hide, then Show, for the current one)' : '') +
        '. Downloaded ' + stamp(outlook.fetchedAt) + '.' +
        (d.areas.length ? '' : ' No thunderstorm risk areas in this outlook.');
    }
    setText('outlookStatus', status);
    renderOutlookLegend();
  }

  function renderReports() {
    const btn = $('reportsBtn');
    const map = liveMap();
    if (btn) {
      btn.disabled = !map || storm.busy;
      btn.setAttribute('aria-pressed', storm.shown ? 'true' : 'false');
      btn.textContent = storm.busy ? 'Loading storm reports…'
        : storm.shown ? 'Hide storm reports'
        : (storm.failure ? 'Retry today’s storm reports' : 'Show today’s storm reports') +
          priceTag(' (' + REPORTS_QUOTE + capNote() + ')');
    }
    let status = '';
    if (!map) status = storm.shown ? 'Opens with the map.' : '';
    else if (storm.busy) status = 'Downloading today’s storm reports from SPC…';
    else if (storm.failure) status = storm.failure;
    else if (storm.shown && storm.data) {
      const total = storm.data.reports.length;
      const inView = storm.inView || 0;
      status = total
        ? total + ' preliminary report' + (total === 1 ? '' : 's') + ' since 12Z; ' +
          (inView > (storm.drawn || 0)
            ? 'nearest ' + storm.drawn + ' of ' + inView + ' in view shown'
            : (inView ? inView + ' in view' : 'none in this view')) +
          '. Downloaded ' + stamp(storm.fetchedAt) + '.'
        : 'No reports yet today (since 12Z). Downloaded ' + stamp(storm.fetchedAt) + '.';
    }
    setText('reportsStatus', status);
    renderReportsLegend();
  }

  function render() { renderOutlook(); renderReports(); }

  function failureText(e) {
    if (e && e.name === 'AbortError') return 'SPC did not answer in time. Nothing is drawn.';
    // A cross-origin refusal and a dropped connection look the same to a page.
    return 'Download failed (offline, or SPC refused the request). Nothing is drawn.';
  }

  /* ---------- downloads (one per press, §2) ---------- */
  const loadOutlook = WX.singleFlight(async function () {
    if (!liveMap()) return false;
    const day = selectedDay();
    const seq = ++outlook.seq;
    const here = () => seq === outlook.seq && !!liveMap();
    const controller = new AbortController();
    outlook.controller = controller;
    outlook.busy = true;
    outlook.failure = '';
    render();
    try {
      const res = await WX.trackedFetch(outlookUrl(day), { signal: controller.signal });
      if (!here()) { WX.discardResponse(res); return false; }
      if (!res.ok) {
        WX.discardResponse(res);
        outlook.failure = 'SPC answered HTTP ' + res.status + ' for the Day ' + day + ' outlook. Nothing is drawn.';
        return false;
      }
      let parsed;
      try { parsed = parseOutlook(JSON.parse(await res.text())); }
      catch (e) {
        if (e && e.name === 'SyntaxError') parsed = { ok: false, error: 'not an SPC outlook file' };
        else throw e;
      }
      if (!here()) return false;
      if (!parsed.ok) {
        outlook.failure = 'SPC sent something that is not an outlook (' + parsed.error + '). Nothing is drawn.';
        return false;
      }
      outlook.data = parsed;
      outlook.day = day;
      outlook.fetchedAt = Date.now();
      outlook.shown = true;
      drawOutlook();
      return true;
    } catch (e) {
      if (!here()) return false;
      outlook.failure = failureText(e);
      return false;
    } finally {
      if (outlook.controller === controller) outlook.controller = null;
      if (seq === outlook.seq) { outlook.busy = false; render(); }
    }
  });

  const loadReports = WX.singleFlight(async function () {
    if (!liveMap()) return false;
    const seq = ++storm.seq;
    const here = () => seq === storm.seq && !!liveMap();
    const controller = new AbortController();
    storm.controller = controller;
    storm.busy = true;
    storm.failure = '';
    render();
    try {
      const res = await WX.trackedFetch(REPORTS_URL, { signal: controller.signal });
      if (!here()) { WX.discardResponse(res); return false; }
      if (!res.ok) {
        WX.discardResponse(res);
        storm.failure = 'SPC answered HTTP ' + res.status + ' for today’s reports. Nothing is drawn.';
        return false;
      }
      const parsed = parseReports(await res.text());
      if (!here()) return false;
      if (!parsed.ok) {
        storm.failure = 'SPC sent something that is not a reports file (' + parsed.error + '). Nothing is drawn.';
        return false;
      }
      storm.data = parsed;
      storm.fetchedAt = Date.now();
      storm.shown = true;
      storm.busy = false;
      drawReports();
      return true;
    } catch (e) {
      if (!here()) return false;
      storm.failure = failureText(e);
      return false;
    } finally {
      if (storm.controller === controller) storm.controller = null;
      if (seq === storm.seq) { storm.busy = false; render(); }
    }
  });

  // Withdraw a flight: its continuation sees a new seq and commits nothing,
  // and the request itself stops spending.
  function abandon(owner) {
    owner.seq++;
    owner.busy = false;
    if (owner.controller) { try { owner.controller.abort(); } catch (e) { /* already settled */ } }
    owner.controller = null;
  }

  function hideOutlook(note) {
    abandon(outlook);
    outlook.busy = false;
    outlook.shown = false;
    outlook.data = null;
    outlook.failure = '';
    clearOutlookLayer();
    render();
    if (note) setText('outlookStatus', note);
  }

  function hideReports() {
    abandon(storm);
    storm.busy = false;
    storm.shown = false;
    storm.data = null;
    storm.failure = '';
    clearReportsLayer();
    render();
  }

  WX.spc = {
    toggleOutlook() {
      if (outlook.busy) return Promise.resolve(false);
      if (outlook.shown) { hideOutlook(); return Promise.resolve(true); }
      return loadOutlook();
    },
    toggleReports() {
      if (storm.busy) return Promise.resolve(false);
      if (storm.shown) { hideReports(); return Promise.resolve(true); }
      return loadReports();
    },
    get outlookShown() { return outlook.shown; },
    get reportsShown() { return storm.shown; },

    initUI() {
      const outlookBtn = $('outlookBtn');
      if (outlookBtn) outlookBtn.onclick = () => WX.spc.toggleOutlook();
      const reportsBtn = $('reportsBtn');
      if (reportsBtn) reportsBtn.onclick = () => WX.spc.toggleReports();
      const daySel = $('outlookDay');
      // Choosing a day never downloads by itself: a shown outlook for another
      // day is withdrawn and the button offers the new one.
      if (daySel) daySel.onchange = () => {
        if (outlook.busy || (outlook.shown && outlook.day !== selectedDay())) {
          hideOutlook('Day ' + selectedDay() + ' selected. Press Show outlook to download it.');
        }
      };

      WX.on('map', ({ open }) => {
        if (!open) {
          // The map took its layers with it. Keep what was downloaded so a
          // reopened map can redraw it for free; abandon any download.
          if (outlook.busy) abandon(outlook);
          if (storm.busy) abandon(storm);
          outlook.layer = null;
          storm.layer = null;
        } else {
          drawOutlook();
          drawReports();
        }
        render();
      });
      // Redraw from memory; the view moving never refetches.
      WX.on('map:viewsettled', () => { if (storm.shown) drawReports(); });
      WX.on('metered', render);
      WX.on('data:cap', render);
      WX.on('data:uncap', render);
      WX.on('timezone', render);
      render();
    }
  };

  WX.test = WX.test || {};
  WX.test.spc = {
    parseOutlook: parseOutlook,
    parseReports: parseReports,
    selectReports: selectReports,
    csvFields: csvFields,
    validColor: validColor,
    outlookUrl: outlookUrl,
    REPORTS_URL: REPORTS_URL,
    MAX_DRAWN_REPORTS: MAX_DRAWN_REPORTS
  };

})(window.WX);
