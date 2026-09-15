/* mapview.js — the Leaflet map itself, NWS warning polygons, storm-motion
   annotation, and optional OpenStreetMap town labels.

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
  let hereMarker = null;            // the "you are here" dot; must track the location
  let savedView = null;             // {center, zoom} across unload/reload
  let baseErrorShown = false;
  let dataReady = false;             // do not buy a basemap before the restored cap is known
  // Every weather raster in radar.js starts at z4. Letting Leaflet or a broad
  // geometry fit select z3 removes those layers without emitting tile errors,
  // leaving a labelled but blank weather surface.
  const MIN_WEATHER_ZOOM = 4;
  const MAX_MAP_ZOOM = 17;
  // leaflet-maplibre-gl aligns MapLibre's 512px world with Leaflet's 256px
  // world by always driving GL at Leaflet zoom - 1. MapLibre's own bounds and
  // every basemap cost calculation must use that same camera contract.
  const MAPLIBRE_ZOOM_OFFSET = 1;

  // Local, label-free MapLibre style avoids a style-document fetch and preserves
  // town names as the existing explicit action. Chrome still blocks MapLibre's
  // blob worker from file://; that only removes the basemap, and the error path
  // below leaves radar, warnings and conditions usable.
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
  let labelsPausedByCap = false;
  let labelsDebounce = null;
  let labelsLastFetch = 0;
  let labelsController = null;
  let labelsSeq = 0;
  const MIN_LABEL_ZOOM = 11;            // a genuine city-level view; keeps the bbox small & fast
  const LABELS_MIN_INTERVAL_MS = 3000;  // courtesy floor between Overpass queries
  // Overpass is a shared community server and routinely takes 4-10s under load,
  // and hands out 504s in bursts. A tight timeout turns "slow" into "broken",
  // and a retry turns most of those bursts into a successful query.
  const LABELS_TIMEOUT_MS = 15000;
  const LABELS_RETRY_DELAY_MS = 4000;
  // Mirrors, tried in order. The main instance is the one that 504s in bursts,
  // and when it does it tends to keep doing it for a while — so a failure moves
  // on to the next mirror rather than asking the same busy server twice.
  const OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.osm.jp/api/interpreter'
  ];
  let endpointIdx = 0;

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

     The cost is a cliff rather than a slope. leaflet-maplibre-gl drives its
     512px camera one zoom below Leaflet, so Leaflet z4 fetches source z3 and
     close views overzoom source z8. Broad source tiles are individually larger
     as well as covering more geography. Live browser-compressed samples from
     the 2026-08-23 planet build ranged from 115-536 KB at source z3, versus
     about 49-155 KB over populated z8 samples. The model below uses the same
     camera offset and 512px footprint as the renderer, then asks before a view
     crosses the quiet auto-load allowance. */
  const BASEMAP_SOURCE_MAXZOOM = 8;            // must match OPENFREEMAP_STYLE above
  // The binding's one-zoom offset means Leaflet z4 fetches source z3, z5
  // fetches z4, and overzoom begins only after Leaflet z9. Re-sampled from the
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
    if (!WX.data || !WX.data.cap) return BASEMAP_AUTO_LIMIT_BYTES;
    const used = WX.data.capScope === 'today' ? WX.data.todayBytes : WX.data.totalBytes;
    const left = Math.max(0, WX.data.cap * 1048576 - used);
    return Math.min(BASEMAP_AUTO_LIMIT_BYTES, left * BASEMAP_CAP_SHARE);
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
  function createBaseLayer() {
    if (!map) return false;
    if (baseLayer) return true;
    try {
      if (!L.maplibreGL || typeof maplibregl === 'undefined') throw new Error('MapLibre unavailable');
      baseLayer = L.maplibreGL({
        // MapLibre normalizes the style object it is handed, in place. That was
        // harmless while this layer was built exactly once per map; it is now
        // rebuilt on every view change, so each instance gets its own copy
        // rather than a module-level object a previous instance has already
        // taken apart. The style is plain JSON, so a structural clone is exact.
        style: JSON.parse(JSON.stringify(OPENFREEMAP_STYLE)),
        pane: 'basemapPane', interactive: false,
        attributionControl: false, padding: 0.1,
        minZoom: MIN_WEATHER_ZOOM - MAPLIBRE_ZOOM_OFFSET,
        maxZoom: MAX_MAP_ZOOM - MAPLIBRE_ZOOM_OFFSET,
        collectResourceTiming: true,
        transformRequest: url => {
          if (/^https:\/\/tiles\.openfreemap\.org\//.test(url)) {
            // Give real worker timing five seconds to win, then use the
            // cautious estimate. The id belongs to this exact request, so a
            // slow timing report can settle it later without charging twice,
            // while a rapid second request receives its own charge.
            const occurrenceId = WX.beginTileOccurrence(url);
            setTimeout(() => WX.recordTileTraffic(url, 0, 0, occurrenceId), 5000);
          }
          return { url: url };
        }
      }).addTo(map);
      const ownedLayer = baseLayer;
      const glMap = baseLayer.getMaplibreMap();
      let rendererReady = false;
      glMap.on('load', () => { rendererReady = true; });
      glMap.on('data', event => {
        for (const timing of event.resourceTiming || []) {
          WX.recordTileTiming(timing, true);
        }
      });
      glMap.on('error', () => {
        // Construction succeeds before MapLibre starts its worker/WebGL path.
        // A startup error (not a later missing tile) must retain the same
        // explicit unavailable surface as a synchronous adapter failure.
        if (!rendererReady && baseLayer === ownedLayer) {
          destroyBaseLayer();
          showBasemapUnavailable();
        }
        if (baseErrorShown) return;
        baseErrorShown = true;
        if (WX.toast) WX.toast('OpenFreeMap basemap unavailable — weather imagery and warnings still work');
      });
      return true;
    } catch (e) {
      baseLayer = null;
      if (WX.toast) WX.toast('OpenFreeMap basemap unavailable — weather imagery and warnings still work');
      return false;
    }
  }

  // onRemove disposes the MapLibre map and its WebGL context, so this is a real
  // teardown rather than a hidden layer that keeps fetching.
  function destroyBaseLayer() {
    if (!baseLayer) return;
    try { map.removeLayer(baseLayer); } catch (e) { /* already gone */ }
    baseLayer = null;
  }

  /* The basemap is a snapshot bought for one view. Moving the view drops it —
     both because its tiles no longer describe what is on screen, and because a
     stale basemap under moved radar is the same class of lie as a stale radar
     frame. A cheap view is bought back immediately and silently; an expensive
     one waits behind a priced button. Anything the browser already holds comes
     back from its cache, and the meter only charges transfers it can prove. */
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

    // No Leaflet zoom control: it lands top-left, under the product toggle, and
    // the shell has its own buttons in the right-hand column instead.
    // WX-SCOPE owns the document-level shortcuts. Leaflet's separate keyboard
    // listener would otherwise pan on Left/Right while the app steps history,
    // and zoom a second time on +/- even after preventDefault().
    map = L.map('map', {
      zoomControl: false, attributionControl: false, keyboard: false,
      minZoom: MIN_WEATHER_ZOOM, maxZoom: MAX_MAP_ZOOM
    })
      .setView(center, zoom);

    // updateWhenIdle/updateWhenZooming keep Leaflet from requesting tiles for
    // every intermediate position during a drag or zoom — on a metered line
    // that difference is most of the cost of moving around.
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

    map.on('moveend zoomend', () => {
      scheduleLabels(500);
      reconcileBasemap();
      // Prices read the settled zoom. map:viewchange deliberately fires at
      // start for teardown ownership and therefore still sees the old zoom.
      WX.emit('map:viewsettled');
    });
    // Fired before the view actually moves, so listeners can drop cached layers
    // *before* Leaflet asks them for tiles they'd never show. The basemap has to
    // go here too and nowhere later: MapLibre follows the map as it moves and
    // requests the new view's tiles on the way, so by moveend the bytes are
    // already committed. Dropping first and buying back a cheap view on moveend
    // is the only ordering where an expensive gesture can still be refused.
    map.on('movestart zoomstart', () => {
      cancelLabelRequest();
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
    savedView = { center: map.getCenter(), zoom: map.getZoom() };
    map.remove();
    map = null;
    baseLayer = null;
    baseErrorShown = false;
    warningsLayer = null;
    labelsLayer = null;
    motionLayer = null;
    hereMarker = null;
    clearTimeout(labelsDebounce);
    cancelLabelRequest();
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

  /* ---------- Overpass town labels ---------- */
  function clearLabels() { if (labelsLayer) labelsLayer.clearLayers(); }

  function cancelLabelRequest() {
    clearTimeout(labelsDebounce);
    labelsSeq++;
    if (labelsController) labelsController.abort();
    labelsController = null;
  }

  function status(text) {
    const el = $('labelsStatus');
    if (el) el.textContent = text;
  }

  function labelsMaySpend() {
    return labelsEnabled && !labelsPausedByCap && !(WX.data && WX.data.capHit);
  }

  function scheduleLabels(delay) {
    clearTimeout(labelsDebounce);
    cancelLabelRequest();
    if (!labelsMaySpend()) {
      if (labelsEnabled) status('town names paused by data cap');
      return;
    }
    const seq = labelsSeq;
    labelsDebounce = setTimeout(() => fetchLabels(1, seq), delay);
  }

  async function fetchLabels(attempt, seq) {
    attempt = attempt || 1;
    if (seq == null) { cancelLabelRequest(); seq = labelsSeq; }
    const map0 = map;
    const live = () => labelsMaySpend() && map === map0 && seq === labelsSeq;
    if (!labelsMaySpend()) {
      if (labelsEnabled) status('town names paused by data cap');
      return;
    }
    // Every other map-dependent control explains itself when the map is off;
    // this one used to tick its box and then sit there silently.
    if (!map) { status('load weather imagery first — town names need the map on screen'); return; }
    if (map.getZoom() < MIN_LABEL_ZOOM) {
      clearLabels();
      status('zoom in to ' + MIN_LABEL_ZOOM + '+ to load town names (currently ' + map.getZoom() + ')');
      return;
    }
    // Rate limit by *deferring*, not dropping: the original returned early here,
    // so panning quickly meant the view you settled on never got its labels.
    const since = Date.now() - labelsLastFetch;
    if (since < LABELS_MIN_INTERVAL_MS) { scheduleLabels(LABELS_MIN_INTERVAL_MS - since); return; }
    labelsLastFetch = Date.now();

    const b = map.getBounds();
    const query = '[out:json][timeout:12];node["place"~"^(city|town|village)$"]["population"](' +
      b.getSouth().toFixed(3) + ',' + b.getWest().toFixed(3) + ',' +
      b.getNorth().toFixed(3) + ',' + b.getEast().toFixed(3) + ');out body;';

    if (labelsController) labelsController.abort();   // now actually wired to the request
    const controller = new AbortController();
    labelsController = controller;

    const endpoint = OVERPASS_ENDPOINTS[endpointIdx];
    const host = endpoint.replace(/^https?:\/\//, '').split('/')[0];
    status(attempt > 1 ? 'retrying town names via ' + host + '…' : 'loading town names…');

    // A failure moves to the next mirror rather than asking the same busy
    // server again. One pass through the list, then give up and say so.
    const again = reason => {
      if (attempt >= OVERPASS_ENDPOINTS.length || controller !== labelsController) {
        status(reason);
        return;
      }
      if (!labelsMaySpend()) {
        cancelLabelRequest();
        status('town names paused by data cap');
        return;
      }
      endpointIdx = (endpointIdx + 1) % OVERPASS_ENDPOINTS.length;
      labelsController = null;
      labelsLastFetch = 0;
      clearTimeout(labelsDebounce);
      labelsDebounce = setTimeout(() => fetchLabels(attempt + 1, seq), LABELS_RETRY_DELAY_MS);
    };

    try {
      const res = await WX.quietFetch(endpoint + '?data=' + encodeURIComponent(query),
        { timeoutMs: LABELS_TIMEOUT_MS, signal: controller.signal });
      if (controller !== labelsController || !live()) return;    // superseded by a newer view
      if (!res.ok) {
        again('every Overpass mirror is busy right now (last: HTTP ' + res.status + ') — try again shortly');
        return;
      }
      const data = await res.json();
      if (controller !== labelsController || !live()) return;
      if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.elements)) {
        again('every Overpass mirror returned malformed town data — try again shortly');
        return;
      }
      const shown = renderLabels(data.elements);
      status(shown ? shown + ' town' + (shown === 1 ? '' : 's') + ' labeled'
                   : 'no towns over 5k found in this view');
    } catch (e) {
      if (controller !== labelsController || !live()) return;    // we cancelled it ourselves
      if (e.name === 'AbortError') {
        again('every Overpass mirror timed out — they are shared public servers; pan slightly to retry');
      } else {
        again('failed to load town names (' + e.message + ')');
      }
    } finally {
      if (controller === labelsController) labelsController = null;
    }
  }

  /* Overpass elements are third-party JSON, and "finite after coercion" is not
     a validation: Number(null), Number('') and Number([]) are all 0, so a
     malformed element passed the test, put its label on Null Island at (0, 0)
     and was counted as a labelled town. Coordinates must be real numbers in
     range. One bad element must also be skipped rather than throwing out of
     the loop, which cleared the layer and reported the whole batch as failed. */
  function labelPoint(el) {
    if (!el || typeof el !== 'object') return null;
    const lat = el.lat, lon = el.lon;
    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) return null;
    if (typeof lon !== 'number' || !Number.isFinite(lon) || lon < -180 || lon > 180) return null;
    return [lat, lon];
  }

  function renderLabels(elements) {
    if (!labelsLayer) return 0;
    clearLabels();
    let count = 0;
    for (const el of elements) {
      const point = labelPoint(el);
      if (!point) continue;
      const rawPop = (el.tags && el.tags.population) ? String(el.tags.population).replace(/[^\d]/g, '') : '';
      const pop = parseInt(rawPop, 10);
      const name = el.tags && (el.tags.name || el.tags['name:en']);
      if (!pop || pop <= 5000 || typeof name !== 'string' || !name) continue;
      L.circleMarker(point, { radius: 0, opacity: 0, fillOpacity: 0, interactive: false })
        .bindTooltip(WX.escapeHtml(name), {
          permanent: true, direction: 'right', offset: [2, 0],
          className: 'town-label', interactive: false
        })
        .addTo(labelsLayer);
      count++;
    }
    return count;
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

    // Frame an alert's polygon. Leaflet parses the GeoJSON purely to measure it;
    // the visible outline is already on the map from drawWarnings.
    fitGeometry(geom) {
      if (!map || !geom) return;
      try {
        const bounds = L.geoJSON(geom).getBounds();
        if (bounds.isValid()) {
          map.fitBounds(bounds, { padding: [28, 28], maxZoom: 11 });
          // Leaflet's map-level minimum enforces this in production. Keep the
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
      if (!on) labelsPausedByCap = false;
      $('labelsToggle').checked = on;
      WX.store.set('townLabels', on);
      if (on) {
        labelsPausedByCap = !!(WX.data && WX.data.capHit);
        labelsLastFetch = 0;
        if (labelsPausedByCap) status('town names paused by data cap'); else fetchLabels();
      }
      else { clearTimeout(labelsDebounce); cancelLabelRequest(); clearLabels(); status(''); }
    },

    initUI() {
      $('labelsToggle').onchange = e => WX.mapview.setLabelsEnabled(e.target.checked);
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
      WX.on('data:cap', () => {
        // The basemap is the most expensive source here, so it pauses first and
        // unconditionally — it used to be the only one that ignored the cap.
        reconcileBasemap();
        if (!labelsEnabled) return;
        labelsPausedByCap = true;
        clearTimeout(labelsDebounce);
        cancelLabelRequest();
        status('town names paused by data cap');
      });
      WX.on('data:uncap', () => {
        reconcileBasemap();
        if (!labelsEnabled || !labelsPausedByCap) return;
        labelsPausedByCap = false;
        labelsLastFetch = 0;
        status('resuming town names…');
        scheduleLabels(0);
      });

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
    },

    // Restored by radar.js once the map is actually open, not before —
    // there's nothing to label while the map is unloaded.
    restoreLabelsPref() {
      // Strict: town labels are a paid Overpass request, and by truthiness the
      // stored JSON string "false" restored them and spent the data.
      if (WX.store.bool('townLabels', false)) WX.mapview.setLabelsEnabled(true);
    }
  };

  WX.test = WX.test || {};
  WX.test.ringsFromGeometry = ringsFromGeometry;
  WX.test.scheduleLabels = scheduleLabels;
  WX.test.labelsMaySpend = labelsMaySpend;

})(window.WX);
