/* mapview.js — the map itself (one MapLibre instance behind the Leaflet-shaped
   API in mapgl.js), the OpenFreeMap basemap, NWS warning polygons, storm-motion
   annotation, and optional town labels.

   The map belongs to the chosen location, not to any one weather layer. Once a
   location exists it stays available while radar and GOES are independently
   shown or hidden. */

(function (WX) {
  'use strict';

  const $ = WX.$;

  let map = null;
  let baseLayer = null;
  let warningsLayer = null;
  let labelsLayer = null;
  let motionLayer = null;
  let measureLayer = null;
  let hereMarker = null;            // the "you are here" dot; must track the location
  let savedView = null;             // {center, zoom} across unload/reload
  let baseErrorShown = false;
  let dataReady = false;             // do not buy a basemap before the restored cap is known
  // Every weather raster in radar.js starts at z4. Letting the map or a broad
  // geometry fit select z3 removes those layers without emitting tile errors,
  // leaving a labelled but blank weather surface.
  const MIN_WEATHER_ZOOM = 4;
  const MAX_MAP_ZOOM = 17;
  // mapgl.js keeps the app's zooms in Leaflet's 256px world and drives
  // MapLibre's 512px camera at app zoom - 1 (L.ZOOM_OFFSET). Every basemap cost
  // calculation must use that same camera contract.
  const MAPLIBRE_ZOOM_OFFSET = 1;

  // Local, label-free MapLibre style avoids a style-document fetch; town names
  // come from the offline places index instead (#19). The app is served by
  // serve.py (#22 dropped file://), where MapLibre's blob worker is allowed.
  const OPENFREEMAP_STYLE = {
    version: 8,
    sources: {
      openmaptiles: {
        type: 'vector',
        url: 'https://tiles.openfreemap.org/planet',
        maxzoom: 8,
        attribution: 'OpenFreeMap © OpenMapTiles · Data from OpenStreetMap'
      }
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': '#1a1e21' } },
      { id: 'landcover', type: 'fill', source: 'openmaptiles', 'source-layer': 'landcover',
        paint: { 'fill-color': ['match', ['get', 'class'], 'wood', '#20291f', 'grass', '#242a20',
          'sand', '#302a1d', '#20231f'], 'fill-opacity': 0.78 } },
      { id: 'landuse', type: 'fill', source: 'openmaptiles', 'source-layer': 'landuse', minzoom: 4,
        paint: { 'fill-color': ['match', ['get', 'class'], 'park', '#182018', 'hospital', '#211819',
          'industrial', '#1b1918', '#161716'], 'fill-opacity': 0.62 } },
      { id: 'park', type: 'fill', source: 'openmaptiles', 'source-layer': 'park', minzoom: 4,
        paint: { 'fill-color': '#213021', 'fill-opacity': 0.76 } },
      { id: 'water', type: 'fill', source: 'openmaptiles', 'source-layer': 'water',
        paint: { 'fill-color': '#102b3a' } },
      { id: 'waterway', type: 'line', source: 'openmaptiles', 'source-layer': 'waterway', minzoom: 7,
        paint: { 'line-color': '#162833', 'line-width': ['interpolate', ['linear'], ['zoom'], 7, 0.4, 15, 2.2] } },
      { id: 'buildings', type: 'fill', source: 'openmaptiles', 'source-layer': 'building', minzoom: 13,
        paint: { 'fill-color': '#202220', 'fill-outline-color': '#292c29', 'fill-opacity': 0.82 } },
      { id: 'minor-roads', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', minzoom: 10,
        filter: ['match', ['get', 'class'], ['minor', 'service', 'track', 'path'], true, false],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#292b29', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.35, 16, 2.8] } },
      { id: 'major-road-casing', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', minzoom: 4,
        filter: ['match', ['get', 'class'], ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'], true, false],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#0a0d0e', 'line-width': ['interpolate', ['linear'], ['zoom'], 4, 1.2, 16, 7] } },
      { id: 'major-roads', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', minzoom: 4,
        filter: ['match', ['get', 'class'], ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'], true, false],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['match', ['get', 'class'], 'motorway', '#41443e', 'trunk', '#3b3e39', '#343733'],
          'line-width': ['interpolate', ['linear'], ['zoom'], 4, 0.55, 16, 4.8] } },
      { id: 'railways', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', minzoom: 12,
        filter: ['==', ['get', 'class'], 'rail'], paint: { 'line-color': '#3b3d3b',
          'line-dasharray': [2, 2], 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 0.6, 16, 1.8] } },
      { id: 'boundaries', type: 'line', source: 'openmaptiles', 'source-layer': 'boundary',
        paint: { 'line-color': '#727b72', 'line-dasharray': [3, 3], 'line-opacity': 0.82,
          'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.5, 12, 1.3] } }
    ]
  };

  /* Strict, like every other preference that decides whether the app spends
     (§5.7a): read by truthiness, a stored JSON string "false" would switch the
     heaviest source in the app back on. */
  let basemapEnabled = WX.store.bool('basemap', true);

  /* ---------- town labels ---------- */
  let labelsEnabled = false;
  let labelsDebounce = null;
  let labelsSeq = 0;
  const MIN_LABEL_ZOOM = 11;            // a genuine city-level view; keeps the label count sane
  const LABEL_MIN_POP = 5000;

  /* ---------- warning polygons ----------
     Real NWS-issued warning/watch geometry, when the alert has any. This is
     the officially confirmed severe-threat indicator — a forecaster or the
     NWS's own vetted algorithm already looked at the raw radar data and issued
     it — which is far more trustworthy than guessing rotation from the colour
     pattern of a rendered velocity tile client-side. */
  const WARNING_STYLES = {
    'Tornado Warning':             { color: '#ff5f56', weight: 2.5, fillOpacity: 0.08, dashArray: null },
    'Severe Thunderstorm Warning': { color: '#ff9f43', weight: 2,   fillOpacity: 0.06, dashArray: null },
    'Flash Flood Warning':         { color: '#48d597', weight: 2,   fillOpacity: 0.05, dashArray: null },
    'Tornado Watch':               { color: '#ff5f56', weight: 1.5, fillOpacity: 0.03, dashArray: '6 4' },
    'Severe Thunderstorm Watch':   { color: '#ff9f43', weight: 1.5, fillOpacity: 0.03, dashArray: '6 4' }
  };

  // Anything with geometry but no named style used to be skipped outright, so a
  // Flood Warning or a Winter Storm Warning appeared in the list with nothing
  // on the map — the same "looks like clear skies" failure the velocity feed
  // taught us to be afraid of. Severity is always present, so it can always be
  // drawn as *something*.
  const SEVERITY_STYLES = {
    Extreme:  { color: '#ff5f56', weight: 2,   fillOpacity: 0.06, dashArray: null },
    Severe:   { color: '#ff9f43', weight: 1.8, fillOpacity: 0.05, dashArray: null },
    Moderate: { color: '#ffd93d', weight: 1.5, fillOpacity: 0.035, dashArray: '6 4' },
    Minor:    { color: '#5aa9ff', weight: 1.2, fillOpacity: 0.03, dashArray: '4 4' },
    Unknown:  { color: '#8b93a5', weight: 1.2, fillOpacity: 0.02, dashArray: '4 4' }
  };

  function styleFor(props) {
    return WARNING_STYLES[props.event] ||
      SEVERITY_STYLES[props.severity] ||
      SEVERITY_STYLES.Unknown;
  }

  function ringsFromGeometry(geom) {
    if (!geom || !Array.isArray(geom.coordinates)) return [];
    const ring = values => Array.isArray(values) ? values.map(point => {
      if (!Array.isArray(point) || typeof point[0] !== 'number' || typeof point[1] !== 'number' ||
          !Number.isFinite(point[0]) || !Number.isFinite(point[1]) ||
          point[0] < -180 || point[0] > 180 || point[1] < -90 || point[1] > 90) return null;
      return [point[1], point[0]];
    }).filter(Boolean) : [];
    if (geom.type === 'Polygon') return geom.coordinates.map(ring).filter(r => r.length >= 3);
    if (geom.type === 'MultiPolygon') return geom.coordinates.map(poly =>
      Array.isArray(poly) ? poly.map(ring).filter(r => r.length >= 3) : [])
      .filter(poly => poly.length);
    return [];
  }

  function drawWarnings(features) {
    if (!map) return;   // no map yet; ensure() redraws from the last known list
    if (!warningsLayer) warningsLayer = L.layerGroup().addTo(map);
    warningsLayer.clearLayers();
    for (const f of features || []) {
      const p = (f && f.properties) || {};
      const rings = ringsFromGeometry(f.geometry);
      if (!rings.length) continue;                // watches often lack a tight polygon
      const style = styleFor(p);
      const expiry = WX.alerts && typeof WX.alerts.expiryOf === 'function'
        ? WX.alerts.expiryOf(f) : null;
      L.polygon(rings, {
        color: style.color, weight: style.weight, fillColor: style.color,
        fillOpacity: style.fillOpacity, dashArray: style.dashArray
      })
        .bindTooltip(WX.escapeHtml(p.event || 'Alert') + ' — expires ' +
          (expiry !== null ? WX.stampOf(new Date(expiry)) : 'n/a'), { sticky: true })
        .addTo(warningsLayer);
    }
  }

  /* ---------- what the basemap costs ----------
     The basemap was the only source in this app that spent without being asked
     and without obeying the cap. Every other module checks `WX.data.capHit`;
     this layer just followed the map, and pan and zoom are gestures rather than
     buttons, so they slipped through the rule that nothing spends without a
     visible trigger and a quoted price.

     The cost is a cliff rather than a slope. MapLibre's 512px camera runs one
     zoom below the app's 256px zoom (mapgl.js), so app z4 fetches source z3 and
     close views overzoom source z8. Broad source tiles are individually larger
     as well as covering more geography. Live browser-compressed samples from
     the 2026-08-23 planet build ranged from 115-536 KB at source z3, versus
     about 49-155 KB over populated z8 samples. The model below uses the same
     camera offset and 512px footprint as the renderer, then asks before a view
     crosses the quiet auto-load allowance. */
  const BASEMAP_SOURCE_MAXZOOM = 8;            // must match OPENFREEMAP_STYLE above
  // The camera's one-zoom offset means app z4 fetches source z3, z5
  // fetches z4, and overzoom begins only after app z9. Re-sampled from the
  // current 2026-08-23 OpenFreeMap planet build on 2026-08-26 across NYC,
  // Seattle, Oklahoma City, open Pacific, and open Atlantic tiles. These are
  // cautious means for the pre-flight estimate, not accounting absolutes.
  const BASEMAP_MEAN_BYTES = {
    3: 260 * 1024, 4: 130 * 1024, 5: 110 * 1024,
    6: 90 * 1024, 7: 85 * 1024, 8: 88 * 1024
  };
  // Per-fetch-zoom ceilings keep a very broad z3 tile (535,514 bytes observed)
  // from being quoted at the old z8-only 280 KB ceiling. Measurements may raise
  // these through core, but never lower them.
  const BASEMAP_TILE_CEILING = {
    3: 640 * 1024, 4: 320 * 1024, 5: 280 * 1024,
    6: 280 * 1024, 7: 280 * 1024, 8: 280 * 1024
  };
  // Below this a view loads without interrupting; ordinary panning at zoom 10
  // and closer stays silent, and the zoom-out cliff does not.
  const BASEMAP_AUTO_LIMIT_BYTES = 384 * 1024;
  // ...but never spend more than this share of what is left under a cap, so a
  // small cap makes the app cautious without the user configuring anything.
  const BASEMAP_CAP_SHARE = 0.1;

  function basemapFetchZoom(zoom) {
    const z = Math.floor(Number(zoom)) - MAPLIBRE_ZOOM_OFFSET;
    if (!Number.isFinite(z)) return BASEMAP_SOURCE_MAXZOOM;
    return Math.max(MIN_WEATHER_ZOOM - MAPLIBRE_ZOOM_OFFSET,
      Math.min(BASEMAP_SOURCE_MAXZOOM, z));
  }

  // A truncated source serves one tile stretched over 2^(zoom - maxzoom) screen
  // tiles, so counting screen tiles would overstate a close-in view enormously.
  function basemapTilesForView(zoom) {
    const glZoom = Number(zoom) - MAPLIBRE_ZOOM_OFFSET;
    // MapLibre vector tiles are 512 CSS pixels. Past source z8 each one is
    // stretched; below it the requested source zoom changes but the footprint
    // remains 512px. This is the same -1 camera transform as the binding.
    const px = 512 * Math.pow(2, Math.max(0, glZoom - BASEMAP_SOURCE_MAXZOOM));
    const el = $('map');
    const scale = 1.2;                         // the layer's 0.1 padding, both sides
    const w = (el && el.clientWidth ? el.clientWidth : 1200) * scale;
    const h = (el && el.clientHeight ? el.clientHeight : 700) * scale;
    return (Math.ceil(w / px) + 1) * (Math.ceil(h / px) + 1);
  }

  function basemapViewCost(zoom) {
    const tiles = basemapTilesForView(zoom);
    const fetchZoom = basemapFetchZoom(zoom);
    const mean = BASEMAP_MEAN_BYTES[fetchZoom] ||
      BASEMAP_MEAN_BYTES[BASEMAP_SOURCE_MAXZOOM];
    const measured = typeof WX.measuredTileBytes === 'function'
      ? WX.measuredTileBytes('openfreemap') : 0;
    const assumedCeiling = BASEMAP_TILE_CEILING[fetchZoom] ||
      BASEMAP_TILE_CEILING[BASEMAP_SOURCE_MAXZOOM];
    const ceiling = measured ? Math.max(assumedCeiling, measured) : assumedCeiling;
    return { tiles: tiles, fetchZoom: fetchZoom, expected: tiles * mean, ceiling: tiles * ceiling };
  }

  function basemapAllowance() {
    // Unmetered lifts the automatic limit; a set cap still applies.
    const auto = WX.metered && !WX.metered.on ? Infinity : BASEMAP_AUTO_LIMIT_BYTES;
    if (!WX.data || !WX.data.cap) return auto;
    const used = WX.data.capScope === 'today' ? WX.data.todayBytes : WX.data.totalBytes;
    const left = Math.max(0, WX.data.cap * 1048576 - used);
    return Math.min(auto, left * BASEMAP_CAP_SHARE);
  }

  function basemapStatus(text) {
    const el = $('basemapStatus');
    if (el) el.textContent = text || '';
  }

  function setBasemapState(text) {
    const el = $('basemapStateTag');
    if (el) el.textContent = text;
  }

  function setPausedSurface(on) {
    const el = $('map');
    if (el && el.classList) el.classList.toggle('basemap-paused', !!on);
  }

  function hideBasemapGate() {
    const gate = $('basemapGate');
    const load = $('basemapGateLoadBtn');
    const zoom = $('basemapGateZoomInBtn');
    if (gate) gate.hidden = true;
    if (load) load.hidden = true;
    if (zoom) zoom.hidden = true;
    const announce = $('basemapAnnounce');
    if (announce) announce.textContent = '';
    setPausedSurface(false);
  }

  function showBasemapGate(title, detail, offer) {
    const gate = $('basemapGate');
    const heading = $('basemapGateTitle');
    const copy = $('basemapGateDetail');
    const load = $('basemapGateLoadBtn');
    const zoom = $('basemapGateZoomInBtn');
    if (heading) heading.textContent = title;
    if (copy) copy.textContent = detail;
    if (gate) gate.hidden = false;
    if (load) load.hidden = !offer;
    if (zoom) zoom.hidden = !offer;
    const announce = $('basemapAnnounce');
    if (announce) announce.textContent = title + '. ' + detail;
    setPausedSurface(true);
  }

  function showBasemapUnavailable() {
    basemapStatus('basemap unavailable — weather imagery and warnings still work');
    setBasemapState('unavailable');
    showBasemapGate('Street map unavailable',
      'The basemap renderer could not start. Weather imagery, warnings and the location marker still work.', false);
  }

  /* ---------- map lifecycle ---------- */
  const BASEMAP_SOURCE = 'openmaptiles';
  let basemapSourceReady = false;     // the TileJSON arrived and the source loaded once

  /* The basemap is the OpenFreeMap vector source plus the local style layers,
     added to the one MapLibre map in the basemap pane (below satellite, radar
     and warnings). "Destroying" it removes the layers and the source, which
     aborts its in-flight requests and stops it following the view: a hidden
     layer would keep fetching, and this is the most expensive source in the
     app. */
  function createBaseLayer() {
    if (!map) return false;
    if (baseLayer) return true;
    try {
      const glMap = map.getMaplibreMap();
      // MapLibre normalizes a style object in place, and this basemap is
      // rebuilt on every view change, so each build gets its own copy.
      const style = JSON.parse(JSON.stringify(OPENFREEMAP_STYLE));
      const owned = { layers: style.layers.map(layer => 'basemap-' + layer.id) };
      baseLayer = owned;
      let failed = false;
      // Runs now once the style is up, or later while the map is starting. A
      // later failure explains itself; an immediate one is reported to the
      // caller, which must not go on to mark the basemap as on.
      map.whenReady(() => {
        if (baseLayer !== owned) return;
        try {
          glMap.addSource(BASEMAP_SOURCE, Object.assign({}, style.sources[BASEMAP_SOURCE],
            { collectResourceTiming: true }));
          const before = map.beforeIdFor('basemapPane');
          for (const layer of style.layers) {
            glMap.addLayer(Object.assign({}, layer, { id: 'basemap-' + layer.id }), before);
          }
        } catch (e) {
          failed = true;
          destroyBaseLayer();
          showBasemapUnavailable();
        }
      });
      return !failed;
    } catch (e) {
      baseLayer = null;
      if (WX.toast) WX.toast('OpenFreeMap basemap unavailable — weather imagery and warnings still work');
      return false;
    }
  }

  function destroyBaseLayer() {
    if (!baseLayer || !map) { baseLayer = null; return; }
    const owned = baseLayer;
    baseLayer = null;
    const glMap = map.getMaplibreMap();
    map.whenReady(() => {
      for (const id of owned.layers) {
        try { if (glMap.getLayer(id)) glMap.removeLayer(id); } catch (e) { /* already gone */ }
      }
      try {
        if (glMap.getSource(BASEMAP_SOURCE)) {
          glMap.removeSource(BASEMAP_SOURCE);
          basemapGeneration++;
          basemapRemovedAt = Date.now();
        }
      } catch (e) { /* gone */ }
    });
  }

  // Bound once per map, not per basemap build. Charges OpenFreeMap requests
  // (MapLibre fetches vector tiles in its worker, so there is no <img> or
  // window fetch to observe) and turns a basemap that never starts into the
  // explicit unavailable surface rather than a silent dark map.
  function watchBasemap(glMap) {
    glMap.on('data', event => {
      if (event && event.sourceId === BASEMAP_SOURCE && event.isSourceLoaded) basemapSourceReady = true;
      for (const timing of (event && event.resourceTiming) || []) {
        WX.recordTileTiming(timing, true);
      }
    });
    glMap.on('error', event => {
      if (!event || event.sourceId !== BASEMAP_SOURCE) return;
      if (!basemapSourceReady && baseLayer) {
        destroyBaseLayer();
        showBasemapUnavailable();
      }
      if (baseErrorShown) return;
      baseErrorShown = true;
      if (WX.toast) WX.toast('OpenFreeMap basemap unavailable — weather imagery and warnings still work');
    });
  }

  const BASEMAP_ABORT_WINDOW_MS = 1000;
  let basemapGeneration = 0;   // bumped each time the basemap source is removed
  let basemapRemovedAt = 0;    // Date.now() of the latest removal

  function basemapRequest(url) {
    if (/^https:\/\/tiles\.openfreemap\.org\//.test(url)) {
      // Give real worker timing five seconds to win, then use the cautious
      // estimate. The id belongs to this exact request, so a slow timing report
      // can settle it later without charging twice, while a rapid second
      // request receives its own charge.
      //
      // Every view change removes the source, and MapLibre aborts whatever was
      // still loading. A request whose source was removed within
      // BASEMAP_ABORT_WINDOW_MS of starting, and that has produced no timing,
      // is taken as cancelled before transfer and not charged. Later removals,
      // and any request that reported timing, are charged as before.
      const occurrenceId = WX.beginTileOccurrence(url);
      const startedAt = Date.now();
      const generation = basemapGeneration;
      setTimeout(() => {
        if (basemapRemovedAt > 0 && basemapGeneration !== generation &&
            basemapRemovedAt - startedAt <= BASEMAP_ABORT_WINDOW_MS) {
          WX.cancelTileOccurrence(occurrenceId);
          return;
        }
        WX.recordTileTraffic(url, 0, 0, occurrenceId);
      }, 5000);
    }
    return { url: url };
  }

  /* The basemap is a snapshot bought for one view. Moving the view drops it —
     both because its tiles no longer describe what is on screen, and because a
     stale basemap under moved radar is the same class of lie as a stale radar
     frame. A cheap view is bought back immediately and silently; an expensive
     one waits behind a priced button. Rebuilding re-requests every tile, and a
     browser-cache hit on an opaque cross-origin tile still looks like a
     re-download, so the meter charges it (never undercount). Only requests
     this removal aborted within a second of starting skip the charge (#56). */
  function reconcileBasemap(opts) {
    if (!map) return;
    const forced = !!(opts && opts.forced);
    const btn = $('basemapLoadBtn');
    const hideOffer = () => { if (btn) btn.hidden = true; };
    if (!basemapEnabled) {
      destroyBaseLayer();
      hideOffer();
      basemapStatus('basemap off — weather imagery, warnings and town names still work');
      setBasemapState('off');
      showBasemapGate('Street map is off',
        'Turn it back on from Layers. Weather imagery, warnings and the location marker still work.', false);
      return;
    }
    if (WX.data && WX.data.capHit) {
      destroyBaseLayer();
      hideOffer();
      basemapStatus('basemap paused by data cap');
      setBasemapState('paused');
      showBasemapGate('Street map paused by data cap',
        'No basemap requests will run until the cap clears. Weather layers remain available.', false);
      return;
    }
    const cost = basemapViewCost(map.getZoom());
    if (!forced && cost.expected > basemapAllowance()) {
      destroyBaseLayer();
      if (btn) {
        btn.hidden = false;
        btn.textContent = 'Load street map here (~' + WX.fmtBytes(cost.expected) + ')';
        btn.title = cost.tiles + ' tiles for this view; up to ' +
          WX.fmtBytes(cost.ceiling) + ' over a dense city';
      }
      basemapStatus('basemap not loaded for this view — ' + cost.tiles + ' tiles, ~' +
        WX.fmtBytes(cost.expected));
      const gateBtn = $('basemapGateLoadBtn');
      if (gateBtn) {
        gateBtn.textContent = 'Load this view (~' + WX.fmtBytes(cost.expected) + ')';
        gateBtn.title = cost.tiles + ' source-z' + cost.fetchZoom + ' tiles; up to ' +
          WX.fmtBytes(cost.ceiling);
      }
      setBasemapState('paused');
      showBasemapGate('Street map paused for this wide view',
        'Loading it could use about ' + WX.fmtBytes(cost.expected) + '. Zoom in to use less data, or load only this view.', true);
      return;
    }
    hideOffer();
    if (!createBaseLayer()) {
      showBasemapUnavailable();
      return;
    }
    basemapStatus('');
    setBasemapState('on');
    hideBasemapGate();
  }

  function ensure() {
    if (map) return map;
    if (!WX.hasLocation || !WX.hasLocation() || typeof L === 'undefined') return null;
    const center = savedView ? savedView.center : [WX.state.lat, WX.state.lon];
    const zoom = Math.max(MIN_WEATHER_ZOOM,
      Math.min(MAX_MAP_ZOOM, Number(savedView ? savedView.zoom : 11) || 11));

    // No map zoom control: the shell has its own buttons in the right-hand
    // column. mapgl.js also turns off MapLibre's keyboard handler: WX-SCOPE owns
    // the document-level shortcuts, and a second listener would pan on
    // Left/Right while the app steps history.
    try {
      map = L.map('map', {
        minZoom: MIN_WEATHER_ZOOM, maxZoom: MAX_MAP_ZOOM, transformRequest: basemapRequest
      }).setView(center, zoom);
    } catch (e) {
      // The whole map is WebGL now (#22). Without it there is no map surface
      // at all; alerts, conditions and forecasts in the sidebar still work.
      map = null;
      if (WX.toast) WX.toast('The map needs WebGL, which this browser has turned off — alerts and forecasts still work');
      return null;
    }
    basemapSourceReady = false;
    watchBasemap(map.getMaplibreMap());

    // Panes fix the stacking order: basemap, then GOES, then radar, then
    // warning polygons. The z-indexes are kept for readers; mapgl.js orders by
    // pane name.
    map.createPane('basemapPane');
    map.getPane('basemapPane').style.zIndex = '180';
    // GOES is an underlay relative to radar: map labels/roads remain beneath
    // it, while precipitation stays readable above it when both are enabled.
    map.createPane('satellitePane');
    map.getPane('satellitePane').style.zIndex = '190';
    reconcileBasemap();

    hereMarker = L.circleMarker([WX.state.lat, WX.state.lon], {
      radius: 5, color: '#4cc2ff', fillColor: '#4cc2ff', fillOpacity: 1
    }).addTo(map);

    labelsLayer = L.layerGroup().addTo(map);
    warningsLayer = L.layerGroup().addTo(map);
    motionLayer = L.layerGroup().addTo(map);
    measureLayer = L.layerGroup().addTo(map);

    map.on('moveend zoomend', () => {
      scheduleLabels(500);
      reconcileBasemap();
      // Prices read the settled zoom. map:viewchange deliberately fires at
      // start for teardown ownership and therefore still sees the old zoom.
      WX.emit('map:viewsettled');
    });
    // Fired before the view actually moves, so listeners can drop cached layers
    // *before* the map asks them for tiles they'd never show. The basemap has to
    // go here too and nowhere later: MapLibre follows the map as it moves and
    // requests the new view's tiles on the way, so by moveend the bytes are
    // already committed. Dropping first and buying back a cheap view on moveend
    // is the only ordering where an expensive gesture can still be refused.
    map.on('movestart zoomstart', () => {
      cancelLabelWait();
      destroyBaseLayer();
      WX.emit('map:viewchange');
    });
    map.on('click', e => WX.emit('map:click', e));
    drawWarnings(WX.alerts.activeFeatures);
    const empty = $('mapEmpty');
    const controls = $('mapCtl');
    const layersControl = $('layersControl');
    const attribution = $('providerAttribution');
    if (empty) empty.hidden = true;
    if (controls) controls.hidden = false;
    if (layersControl) layersControl.hidden = false;
    if (attribution) attribution.hidden = false;
    WX.emit('map', { open: true });
    return map;
  }

  function destroy() {
    if (!map) return;
    setMeasure(false);
    savedView = { center: map.getCenter(), zoom: map.getZoom() };
    map.remove();
    map = null;
    baseLayer = null;
    baseErrorShown = false;
    warningsLayer = null;
    labelsLayer = null;
    motionLayer = null;
    measureLayer = null;
    hereMarker = null;
    cancelLabelWait();
    const empty = $('mapEmpty');
    const controls = $('mapCtl');
    const layersControl = $('layersControl');
    const attribution = $('providerAttribution');
    if (empty) empty.hidden = false;
    if (controls) controls.hidden = true;
    if (layersControl) layersControl.hidden = true;
    if (attribution) attribution.hidden = true;
    hideBasemapGate();
    WX.emit('map', { open: false });
  }

  /* ---------- offline town labels (US Census places index, #19) ----------
     Replaces the old Overpass fetch-per-view: WX.gazetteer.placesIn() is a
     synchronous, in-memory bounding-box lookup over data already downloaded
     once (js/gazetteer.js), so panning/zooming spends nothing. The only
     network request this feature can ever make is the one-time, priced,
     user-confirmed places-index download, and only when the Download button
     is pressed (never automatically). */
  function clearLabels() { if (labelsLayer) labelsLayer.clearLayers(); }

  function cancelLabelWait() {
    clearTimeout(labelsDebounce);
    labelsSeq++;    // invalidates any in-flight loadFromCache() from a superseded view
  }

  function status(text) {
    const el = $('labelsStatus');
    if (el) el.textContent = text;
  }

  function showIndexBtn() {
    const btn = $('labelsIndexBtn');
    if (!btn) return;
    btn.hidden = false;
    if (WX.gazetteer.downloading && WX.gazetteer.downloading('places')) {
      btn.disabled = true;
      btn.textContent = 'Downloading…';
      return;
    }
    btn.disabled = false;
    btn.textContent = 'Download (≈ ' + WX.fmtBytes(WX.gazetteer.PLACES_BYTES) + ')';
  }

  function hideIndexBtn() {
    const btn = $('labelsIndexBtn');
    if (btn) btn.hidden = true;
  }

  function scheduleLabels(delay) {
    cancelLabelWait();
    if (!labelsEnabled) return;
    labelsDebounce = setTimeout(updateLabels, delay);
  }

  function renderFromIndex() {
    if (!map || !labelsLayer) return;
    const b = map.getBounds();
    const places = WX.gazetteer.placesIn(b.getSouth(), b.getWest(), b.getNorth(), b.getEast(), LABEL_MIN_POP);
    if (places == null) return;   // index dropped out from under us; caller already handles that path
    clearLabels();
    for (const p of places) {
      L.circleMarker([p.lat, p.lon], { radius: 0, opacity: 0, fillOpacity: 0, interactive: false })
        .bindTooltip(WX.escapeHtml(p.name), {
          permanent: true, direction: 'right', offset: [2, 0],
          className: 'town-label', interactive: false
        })
        .addTo(labelsLayer);
    }
    status(places.length ? places.length + ' town' + (places.length === 1 ? '' : 's') + ' labeled'
                          : 'no towns over 5k in this view');
  }

  async function updateLabels() {
    hideIndexBtn();
    if (!labelsEnabled) return;
    // Every other map-dependent control explains itself when the map is off;
    // this one used to tick its box and then sit there silently.
    if (!map) { clearLabels(); status('load weather imagery first — town names need the map on screen'); return; }
    if (map.getZoom() < MIN_LABEL_ZOOM) {
      clearLabels();
      status('zoom in to ' + MIN_LABEL_ZOOM + '+ to load town names (currently ' + map.getZoom() + ')');
      return;
    }
    if (!WX.gazetteer.available()) {
      clearLabels();
      status('town names need the app served (run.cmd or serve.py), not opened as a file');
      return;
    }
    if (WX.gazetteer.ready('places')) { renderFromIndex(); return; }

    const map0 = map;
    const seq = ++labelsSeq;
    const live = () => labelsEnabled && map === map0 && seq === labelsSeq;
    // Free: reads only this origin's own Cache Storage. A prior search-box
    // download (or an earlier session's) means labels just appear here with
    // no prompt at all.
    const cached = await WX.gazetteer.loadFromCache('places');
    if (!live()) return;
    if (cached) { renderFromIndex(); return; }
    clearLabels();
    status('Town names use the offline US places index — one-time download (≈ ' +
      WX.fmtBytes(WX.gazetteer.PLACES_BYTES) + ')');
    showIndexBtn();
  }

  async function downloadPlacesIndex() {
    const btn = $('labelsIndexBtn');
    const map0 = map;
    const seq = labelsSeq;
    const live = () => labelsEnabled && map === map0 && seq === labelsSeq;
    if (btn) { btn.disabled = true; btn.textContent = 'Downloading…'; }
    const result = await WX.gazetteer.download('places');
    if (!live()) return;
    if (!result.ok) {
      hideIndexBtn();
      status(result.capBlocked
        ? 'data cap reached — the places index download is unavailable until it resets'
        : !WX.gazetteer.available()
          ? 'town names need the app served (run.cmd or serve.py), not opened as a file'
          : 'download failed (' + (result.error || 'unknown error') + ')');
      if (WX.gazetteer.available() && !result.capBlocked) showIndexBtn();
      return;
    }
    hideIndexBtn();
    renderFromIndex();
  }

  /* ---------- measure distance / area ----------
     Pure map furniture: points the user clicks, a line, a number. It costs
     nothing (no network). Maths are great-circle (WX.geo.distKm) and spherical
     polygon area. Mutually exclusive with location picking and storm motion:
     starting any one cancels the others, and each map:click listener checks
     the other modes first. */
  const KM_PER_MI = 1.609344;
  const FT_PER_KM = 3280.839895;
  let measuring = false;
  let measurePts = [];              // [{lat, lon}]
  let measureClosed = false;

  function measureUnits() {
    return WX.units ? WX.units() : WX.store.pick('units', ['imperial', 'metric'], 'imperial');
  }

  function pathKm(pts, closed) {
    let km = 0;
    for (let i = 1; i < pts.length; i++) {
      km += WX.geo.distKm(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon);
    }
    if (closed && pts.length > 2) {
      const a = pts[pts.length - 1], b = pts[0];
      km += WX.geo.distKm(a.lat, a.lon, b.lat, b.lon);
    }
    return km;
  }

  // Spherical polygon area in km^2 (Chamberlain & Duquette), on a 6371 km sphere.
  function polygonAreaKm2(pts) {
    if (!pts || pts.length < 3) return 0;
    const R = 6371, rad = d => d * Math.PI / 180;
    let sum = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      let dLon = rad(b.lon - a.lon);
      if (dLon > Math.PI) dLon -= 2 * Math.PI;       // take the short way across the antimeridian
      if (dLon < -Math.PI) dLon += 2 * Math.PI;
      sum += dLon * (2 + Math.sin(rad(a.lat)) + Math.sin(rad(b.lat)));
    }
    return Math.abs(sum) * R * R / 2;
  }

  function fmtDistance(km, units) {
    if (units === 'metric') {
      return km < 1 ? Math.round(km * 1000) + ' m' : km.toFixed(km < 100 ? 2 : 1) + ' km';
    }
    const mi = km / KM_PER_MI;
    return mi < 0.1 ? Math.round(km * FT_PER_KM) + ' ft' : mi.toFixed(mi < 100 ? 2 : 1) + ' mi';
  }

  function fmtArea(km2, units) {
    if (units === 'metric') return km2.toFixed(km2 < 1 ? 3 : km2 < 100 ? 2 : 1) + ' km²';
    const sq = km2 / (KM_PER_MI * KM_PER_MI);
    return sq.toFixed(sq < 1 ? 3 : sq < 100 ? 2 : 1) + ' sq mi';
  }

  function measureText(pts, closed, units) {
    if (!pts.length) return 'Click the map to add points. Enter closes a polygon, Backspace undoes, Esc cancels.';
    const n = pts.length + (pts.length === 1 ? ' point' : ' points');
    if (closed) {
      return 'Perimeter ' + fmtDistance(pathKm(pts, true), units) +
        ', area ' + fmtArea(polygonAreaKm2(pts), units) + ' (' + n + ').';
    }
    return 'Distance ' + fmtDistance(pathKm(pts, false), units) + ' (' + n + '). ' +
      (pts.length > 2 ? 'Enter closes the polygon and shows area.' : 'Keep clicking to extend it.');
  }

  function renderMeasure() {
    const btn = $('measureBtn');
    if (btn) {
      btn.disabled = !map;
      btn.classList.toggle('active', measuring);
      btn.setAttribute('aria-pressed', String(measuring));
    }
    const out = $('measureOut');
    if (out) out.textContent = measuring ? measureText(measurePts, measureClosed, measureUnits()) : '';
    if (!measureLayer) return;
    measureLayer.clearLayers();
    if (!measuring || !measurePts.length) return;
    const line = measurePts.map(p => [p.lat, p.lon]);
    if (measureClosed) line.push(line[0]);
    if (line.length > 1) {
      L.polyline(line, { color: '#ffd23f', weight: 2.5, opacity: 0.95 }).addTo(measureLayer);
    }
    measurePts.forEach((p, i) => {
      L.circleMarker([p.lat, p.lon], {
        radius: i === 0 ? 6 : 4, color: '#000000', weight: 1.5,
        fillColor: '#ffd23f', fillOpacity: 1
      }).addTo(measureLayer);
    });
  }

  function setMeasure(on) {
    on = !!on;
    if (on && !map) return;
    if (on && !measuring) {
      // One map-click owner at a time.
      if (WX.location && WX.location.picking) WX.location.cancelPicking();
      if (WX.radar && WX.radar.measuring) WX.radar.cancelMotion();
    }
    measuring = on;
    measurePts = [];
    measureClosed = false;
    document.body.classList.toggle('measuring', on);
    renderMeasure();
  }

  function onMeasureClick(e) {
    if (!measuring || measureClosed || !e || !e.latlng) return;
    if (WX.location && WX.location.picking) return;
    if (WX.radar && WX.radar.measuring) return;
    measurePts.push({ lat: e.latlng.lat, lon: e.latlng.lng });
    renderMeasure();
  }

  function measureUndo() {
    if (!measuring) return;
    if (measureClosed) measureClosed = false; else measurePts.pop();
    renderMeasure();
  }

  function measureClose() {
    if (!measuring || measureClosed) return;
    if (measurePts.length < 3) {
      const out = $('measureOut');
      if (out) out.textContent = 'A polygon needs at least 3 points.';
      return;
    }
    measureClosed = true;
    renderMeasure();
  }

  /* ---------- public ---------- */
  WX.mapview = {
    ensure: ensure,
    destroy: destroy,
    get map() { return map; },

    invalidate(delay) {
      setTimeout(() => { if (map) map.invalidateSize(); }, delay || 200);
    },

    zoomBy(delta) {
      if (!map) return;
      const next = Math.max(MIN_WEATHER_ZOOM,
        Math.min(MAX_MAP_ZOOM, map.getZoom() + Number(delta || 0)));
      map.setZoom(next);
    },

    recenter() {
      if (map && WX.hasLocation()) {
        map.setView([WX.state.lat, WX.state.lon], Math.max(MIN_WEATHER_ZOOM, map.getZoom()));
      }
    },

    // Frame an alert's polygon. The GeoJSON is parsed purely to measure it;
    // the visible outline is already on the map from drawWarnings.
    fitGeometry(geom) {
      if (!map || !geom) return;
      try {
        const bounds = L.geoJSON(geom).getBounds();
        if (bounds.isValid()) {
          map.fitBounds(bounds, { padding: [28, 28], maxZoom: 11 });
          // The map-level minimum enforces this in production. Keep the
          // explicit clamp too: it protects alternate/fidelity harnesses and
          // any future map adapter whose fitBounds does not consult minZoom.
          if (map.getZoom() < MIN_WEATHER_ZOOM) map.setZoom(MIN_WEATHER_ZOOM);
        }
      } catch (e) { /* malformed geometry from the feed */ }
    },

    /* ---------- storm motion annotation ----------
       Owned here because it is map furniture, but the maths and the meaning
       live in radar.js — this only knows how to draw a dot, a track and an
       arrowhead. */
    markMotionStart(latlng) {
      if (!map || !motionLayer) return;
      motionLayer.clearLayers();
      L.circleMarker(latlng, {
        radius: 5, color: '#ffffff', weight: 2, fillColor: '#000000', fillOpacity: 0.35
      }).addTo(motionLayer);
    },

    drawMotion(a, b, label) {
      if (!map || !motionLayer) return;
      motionLayer.clearLayers();
      const line = [[a.lat, a.lon], [b.lat, b.lon]];
      L.polyline(line, { color: '#ffffff', weight: 2, opacity: 0.9, dashArray: '5 4' }).addTo(motionLayer);
      L.circleMarker([a.lat, a.lon], {
        radius: 4, color: '#ffffff', weight: 1.5, fillColor: '#000000', fillOpacity: 0.35
      }).addTo(motionLayer);
      // The head of the arrow is where it is going, so that is what gets the
      // label and the solid fill.
      L.circleMarker([b.lat, b.lon], {
        radius: 6, color: '#ffffff', weight: 2, fillColor: '#4cc2ff', fillOpacity: 0.9
      }).bindTooltip(label, { permanent: true, direction: 'right', offset: [6, 0], className: 'motion-label' })
        .addTo(motionLayer);
    },

    // The projected track ahead of the cell, so "arrives in 20 minutes" has
    // something on screen to point at.
    drawProjection(from, to) {
      if (!map || !motionLayer) return;
      L.polyline([[from.lat, from.lon], [to.lat, to.lon]],
        { color: '#4cc2ff', weight: 1.5, opacity: 0.7, dashArray: '2 6' }).addTo(motionLayer);
    },

    clearMotion() { if (motionLayer) motionLayer.clearLayers(); },

    toggleMeasure() { setMeasure(!measuring); },
    cancelMeasure() { if (measuring) setMeasure(false); },
    measureUndo: measureUndo,
    measureClose: measureClose,
    get measuring() { return measuring; },

    setBasemapEnabled(on) {
      basemapEnabled = on === true;
      const toggle = $('basemapToggle');
      if (toggle) toggle.checked = basemapEnabled;
      WX.store.set('basemap', basemapEnabled);
      reconcileBasemap();
    },

    get basemapEnabled() { return basemapEnabled; },

    basemapCost() {
      return basemapViewCost(map ? map.getZoom() : 11);
    },

    // The offer button: the user has now been shown the price and asked for it,
    // which is the only thing that authorizes a view above the auto limit.
    loadBasemapHere() { reconcileBasemap({ forced: true }); },

    setLabelsEnabled(on) {
      labelsEnabled = on;
      $('labelsToggle').checked = on;
      WX.store.set('townLabels', on);
      if (on) scheduleLabels(0);
      else { cancelLabelWait(); clearLabels(); hideIndexBtn(); status(''); }
    },

    initUI() {
      const measureBtn = $('measureBtn');
      if (measureBtn) { measureBtn.disabled = true; measureBtn.onclick = () => WX.mapview.toggleMeasure(); }
      WX.on('map:click', onMeasureClick);
      WX.on('map', state => { if (!state.open) setMeasure(false); renderMeasure(); });
      WX.on('units', renderMeasure);
      $('labelsToggle').onchange = e => WX.mapview.setLabelsEnabled(e.target.checked);
      const labelsIndexBtn = $('labelsIndexBtn');
      if (labelsIndexBtn) labelsIndexBtn.onclick = () => downloadPlacesIndex();
      const basemapToggle = $('basemapToggle');
      if (basemapToggle) {
        basemapToggle.checked = basemapEnabled;
        basemapToggle.onchange = e => WX.mapview.setBasemapEnabled(e.target.checked);
      }
      const basemapBtn = $('basemapLoadBtn');
      if (basemapBtn) basemapBtn.onclick = () => WX.mapview.loadBasemapHere();
      const gateBtn = $('basemapGateLoadBtn');
      if (gateBtn) gateBtn.onclick = () => WX.mapview.loadBasemapHere();
      const gateZoomBtn = $('basemapGateZoomInBtn');
      if (gateZoomBtn) gateZoomBtn.onclick = () => WX.mapview.zoomBy(1);

      WX.on('alerts', drawWarnings);
      // Town labels no longer spend on their own here — they read an index
      // already on disk — so the data cap only ever gates the one-time
      // download itself (WX.gazetteer.download() checks WX.data.capHit).
      // The basemap is still the most expensive source and pauses here.
      WX.on('data:cap', () => { reconcileBasemap(); });
      WX.on('data:uncap', () => { reconcileBasemap(); });
      WX.on('metered', () => { reconcileBasemap(); });

      // Core restores the persisted usage/cap before this event. Creating the
      // map any earlier could auto-load a basemap for a session that is already
      // capped. A saved location opens directly onto the actual map once that
      // state is known; weather layers remain explicit opt-ins.
      WX.on('data:ready', () => {
        dataReady = true;
        if (!WX.hasLocation()) return;
        const opened = ensure();
        if (opened && WX.store.bool('townLabels', false) && !labelsEnabled) {
          WX.mapview.setLabelsEnabled(true);
        }
      });

      // Recentre on a new fix, keeping the user's zoom level. The marker has to
      // move with it — a "you are here" dot left at the previous location is
      // worse than no dot, because it is still perfectly readable.
      WX.on('location', ({ lat, lon }) => {
        savedView = null;
        if (!map) {
          if (dataReady) {
            const opened = ensure();
            if (opened && WX.store.bool('townLabels', false) && !labelsEnabled) {
              WX.mapview.setLabelsEnabled(true);
            }
          }
          return;
        }
        map.setView([lat, lon], map.getZoom());
        if (hereMarker) hereMarker.setLatLng([lat, lon]);
      });
    }
  };

  WX.test = WX.test || {};
  WX.test.ringsFromGeometry = ringsFromGeometry;
  WX.test.scheduleLabels = scheduleLabels;
  WX.test.measure = { pathKm, polygonAreaKm2, fmtDistance, fmtArea, measureText };

})(window.WX);
