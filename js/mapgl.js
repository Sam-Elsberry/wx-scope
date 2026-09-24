/* mapgl.js — the small slice of the Leaflet API this app uses, drawn by
   MapLibre GL alone (#22).

   The app used to stack three map libraries: Leaflet for the map, weather
   rasters, polygons and markers; MapLibre for the vector basemap; and an early
   binding that put the second inside the first. The owner dropped double-click
   `file://` support, which was the only reason to keep Leaflet as a renderer
   that survives without MapLibre's blob worker, so the map is now one
   MapLibre instance.

   radar.js, goes.js and mapview.js were written against Leaflet, and their
   hardest-won logic — tile-cycle health, admission of a replacement layer,
   frame retention, the §5.10 gesture hold — is expressed in Leaflet's terms.
   Rewriting all of it against MapLibre's model would re-derive a year of fixed
   bugs. This file keeps those terms instead: it defines `window.L` with only
   what the app calls, and translates each call to MapLibre.

   Three translations carry the weight and are worth knowing before editing:

   1. Zoom. The app's zoom numbers are Leaflet's 256px-world zooms. MapLibre's
      camera runs one level lower (512px world), so this file adds or subtracts
      ZOOM_OFFSET at every boundary. Every raster source declares tileSize 256,
      which makes MapLibre request exactly the tile z/x/y Leaflet would have.
      Zoom also stays on whole numbers, as it did with Leaflet's zoomSnap: the
      wheel steps one level per gesture and a pinch settles on the nearest
      level. A fractional zoom would request a second tile pyramid for nothing.

   2. Weather raster tiles are fetched here, not by MapLibre. Each tile layer's
      source points at `wxtile://<layer>/{z}/{x}/{y}`; the protocol handler
      fetches the real URL. That is what gives the app Leaflet's per-tile
      `tileload` / `tileerror` and aggregate `loading` / `load` events (the
      tile-health logic in radar.js and goes.js needs individual outcomes, not
      MapLibre's source-level `data` events), charges each tile to the meter at
      the moment it is fetched, and lets a layer be *held*: while held, new
      tile requests wait in a queue and the tiles already on screen stay, which
      is the §5.10 contract viewspend.js used to implement by suppressing
      Leaflet's GridLayer internals.

   3. Markers, labels and tooltips are DOM elements (MapLibre markers), not GL
      symbols. GL text needs glyph files, which would have to be vendored and
      would count against the offline shell budget; DOM labels need neither,
      and they sit above every raster, which is where town names belong.

   Polygons and polylines are GL fill/line layers on GeoJSON sources, ordered
   by pane exactly as Leaflet stacked them. */
(function () {
  'use strict';

  const ZOOM_OFFSET = 1;
  const PROTOCOL = 'wxtile';
  // Bottom to top. A layer in a pane is inserted just below the next pane's
  // anchor, so later layers in the same pane draw on top, as in Leaflet.
  const PANES = ['basemapPane', 'satellitePane', 'tilePane', 'overlayPane'];
  const WHEEL_STEP_MS = 280;

  let seq = 0;
  const tileLayers = new Map();       // source id -> TileLayer, for the protocol
  let protocolAdded = false;

  function gl() { return window.maplibregl; }
  function nextId(prefix) { return 'wx-' + prefix + '-' + (++seq); }
  function anchorId(pane) { return 'wx-pane-' + pane; }
  function abortError() {
    try { return new DOMException('Aborted', 'AbortError'); }
    catch (e) { const err = new Error('Aborted'); err.name = 'AbortError'; return err; }
  }

  /* ---------- events ---------- */
  function Evented() {}
  Evented.prototype.on = function (types, fn) {
    this._events = this._events || {};
    for (const type of String(types).split(/\s+/).filter(Boolean)) {
      (this._events[type] = this._events[type] || []).push(fn);
      if (this._listenFor) this._listenFor(type);
    }
    return this;
  };
  Evented.prototype.off = function (types, fn) {
    if (!this._events) return this;
    for (const type of String(types).split(/\s+/).filter(Boolean)) {
      const list = this._events[type];
      if (!list) continue;
      this._events[type] = fn ? list.filter(f => f !== fn) : [];
    }
    return this;
  };
  Evented.prototype.fire = function (type, data) {
    const list = this._events && this._events[type];
    if (!list || !list.length) return this;
    const event = Object.assign({ type: type, target: this }, data);
    for (const fn of list.slice()) {
      try { fn.call(this, event); } catch (e) { setTimeout(() => { throw e; }); }
    }
    return this;
  };
  function evented(Ctor) { Ctor.prototype = Object.create(Evented.prototype); Ctor.prototype.constructor = Ctor; }

  /* ---------- coordinates ---------- */
  function toLatLng(value) {
    if (Array.isArray(value)) return { lat: Number(value[0]), lng: Number(value[1]) };
    if (value && typeof value === 'object') {
      return { lat: Number(value.lat), lng: Number(value.lng != null ? value.lng : value.lon) };
    }
    return { lat: NaN, lng: NaN };
  }

  function LatLngBounds(south, west, north, east) {
    this._s = south; this._w = west; this._n = north; this._e = east;
  }
  LatLngBounds.prototype = {
    getSouth() { return this._s; }, getWest() { return this._w; },
    getNorth() { return this._n; }, getEast() { return this._e; },
    getSouthWest() { return { lat: this._s, lng: this._w }; },
    getNorthEast() { return { lat: this._n, lng: this._e }; },
    isValid() {
      return [this._s, this._w, this._n, this._e].every(Number.isFinite) &&
        this._s <= this._n && this._w <= this._e;
    }
  };

  /* ---------- the map ---------- */
  function WXMap(container, options) {
    const opts = Object.assign({ minZoom: 0, maxZoom: 18 }, options);
    this.options = opts;
    this._layers = new Set();
    this._panes = {};
    this._glHandlers = {};
    this._styleReady = false;
    this._pending = [];
    this._interacting = false;
    const lib = gl();
    if (!lib || typeof lib.Map !== 'function') throw new Error('MapLibre unavailable');
    ensureProtocol();
    const el = typeof container === 'string' ? document.getElementById(container) : container;
    this._container = el;
    this._gl = new lib.Map({
      container: el,
      style: {
        version: 8,
        sources: {},
        layers: PANES.map(pane => ({ id: anchorId(pane), type: 'background',
          paint: { 'background-opacity': 0 } }))
      },
      center: [0, 0], zoom: Math.max(0, opts.minZoom - ZOOM_OFFSET),
      minZoom: opts.minZoom - ZOOM_OFFSET, maxZoom: opts.maxZoom - ZOOM_OFFSET,
      attributionControl: false, keyboard: false, boxZoom: false,
      dragRotate: false, pitchWithRotate: false, touchPitch: false,
      scrollZoom: false, fadeDuration: 0,
      // MapLibre's own ResizeObserver calls resize() untagged, and resize()
      // fires movestart/moveend. See _installResize.
      trackResize: false,
      transformRequest: opts.transformRequest
    });
    const map = this._gl;
    if (map.touchZoomRotate && map.touchZoomRotate.disableRotation) map.touchZoomRotate.disableRotation();
    this._restoring = false;
    map.on('style.load', () => {
      this._styleReady = true;
      const queued = this._pending;
      this._pending = [];
      for (const fn of queued) { try { fn(); } catch (e) { setTimeout(() => { throw e; }); } }
      if (this._restoring) {
        this._restoring = false;
        this.fire('moveend');
        this.fire('zoomend');
      }
    });
    this._installContextLoss();
    this._installWheel();
    this._installSnap();
    this._installResize();
  }
  evented(WXMap);

  Object.assign(WXMap.prototype, {
    // Anything that touches sources or layers waits for the (inline, but still
    // asynchronously parsed) style. Order is preserved.
    _whenStyle(fn) {
      if (this._styleReady) fn(); else this._pending.push(fn);
    },

    _beforeFor(pane) {
      const i = PANES.indexOf(pane || 'tilePane');
      const next = PANES[(i < 0 ? PANES.indexOf('tilePane') : i) + 1];
      return next ? anchorId(next) : undefined;
    },

    /* Leaflet's wheel zoom snaps one level per gesture around the cursor. The
       built-in MapLibre scroll zoom is continuous, and a fractional zoom asks
       for tiles at two pyramid levels, so it is replaced rather than tuned. */
    _installWheel() {
      let last = 0;
      let acc = 0;
      this._container.addEventListener('wheel', e => {
        e.preventDefault();
        const px = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaMode === 2 ? e.deltaY * 800 : e.deltaY;
        acc += px;
        const now = Date.now();
        if (Math.abs(acc) < 40 || now - last < WHEEL_STEP_MS) return;
        const dir = acc < 0 ? 1 : -1;
        acc = 0;
        last = now;
        const map = this._gl;
        const rect = this._container.getBoundingClientRect();
        const around = map.unproject([e.clientX - rect.left, e.clientY - rect.top]);
        const target = this._clampZoom(Math.round(this.getZoom()) + dir);
        if (target === Math.round(this.getZoom())) return;
        map.easeTo({ zoom: target - ZOOM_OFFSET, around: around, duration: 220 });
      }, { passive: false });
    },

    // A pinch ends wherever the fingers stopped. Settle on the nearest whole
    // level once the gesture is over.
    _installSnap() {
      const map = this._gl;
      const snap = () => {
        if (map.isMoving()) return;          // a later zoomend will settle it
        const z = map.getZoom() + ZOOM_OFFSET;
        const snapped = this._clampZoom(Math.round(z));
        if (Math.abs(z - snapped) > 1e-6) map.jumpTo({ zoom: snapped - ZOOM_OFFSET });
      };
      // Deferred: at zoomend itself a handler can still report isMoving().
      map.on('zoomend', () => setTimeout(snap, 0));
    },

    /* A container resize is a layout change, not a view change. MapLibre's
       built-in observer is off (trackResize: false) because its resize() fires
       movestart/moveend untagged, which mapview.js and viewspend.js would read
       as a gesture: drop and re-buy the basemap, hold the rasters, maybe gate.
       This one calls the tagged invalidateSize(). */
    _installResize() {
      if (typeof ResizeObserver !== 'function' || !this._container) return;
      let timer = null;
      this._resizeObserver = new ResizeObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(() => this.invalidateSize(), 50);
      });
      this._resizeObserver.observe(this._container);
    },

    /* A lost WebGL context (GPU reset, sleep) is restored by MapLibre
       re-applying the whole style, which rebuilds every source: each radar
       frame, GOES and the basemap would download again with nobody asked. The
       restore is therefore relayed as a view change — movestart now, so
       viewspend holds the rasters and mapview drops the basemap before any
       tile is requested, and moveend once the style is back, so the view is
       priced and a cheap one bought back as after any gesture. While the
       context is gone, source and layer changes queue as they do at startup. */
    _installContextLoss() {
      const map = this._gl;
      map.on('webglcontextlost', () => { this._styleReady = false; });
      map.on('webglcontextrestored', () => {
        this._restoring = true;
        this.fire('movestart');
        this.fire('zoomstart');
      });
    },

    _clampZoom(z) {
      return Math.max(this.options.minZoom, Math.min(this.options.maxZoom, z));
    },

    // Leaflet event names map one-to-one for the events the app uses. A GL
    // listener is bound the first time anyone subscribes to a type.
    _listenFor(type) {
      if (this._glHandlers[type] || !['movestart', 'moveend', 'zoomstart', 'zoomend', 'click'].includes(type)) return;
      const handler = e => {
        // MapLibre's resize() fires movestart/moveend; Leaflet's invalidateSize
        // did not, and mapview.js reads movestart as "the view is changing" and
        // drops the basemap to buy it back — a second full basemap download
        // every time the layout reflowed. Resizes are tagged and not relayed.
        if (e && e.wxResize) return;
        const data = {};
        if (e && e.lngLat) data.latlng = { lat: e.lngLat.lat, lng: e.lngLat.lng };
        if (e && e.originalEvent) data.originalEvent = e.originalEvent;
        this.fire(type, data);
      };
      this._glHandlers[type] = handler;
      this._gl.on(type, handler);
    },

    // For mapview.js's basemap, which adds its own vector source and style
    // layers to this map: run once the style can take them, and place them in
    // the basemap pane.
    getMaplibreMap() { return this._gl; },
    getContainer() { return this._container; },
    whenReady(fn) { this._whenStyle(fn); return this; },
    beforeIdFor(pane) { return this._beforeFor(pane); },

    setView(center, zoom) {
      const c = toLatLng(center);
      const z = zoom == null ? this.getZoom() : this._clampZoom(Math.round(Number(zoom)));
      this._gl.jumpTo({ center: [c.lng, c.lat], zoom: z - ZOOM_OFFSET });
      return this;
    },
    setZoom(zoom) {
      this._gl.jumpTo({ zoom: this._clampZoom(Math.round(Number(zoom))) - ZOOM_OFFSET });
      return this;
    },
    getZoom() {
      const z = this._gl.getZoom() + ZOOM_OFFSET;
      const r = Math.round(z);
      return Math.abs(z - r) < 1e-6 ? r : z;
    },
    getCenter() {
      const c = this._gl.getCenter();
      return { lat: c.lat, lng: c.lng };
    },
    getBounds() {
      const b = this._gl.getBounds();
      return new LatLngBounds(b.getSouth(), b.getWest(), b.getNorth(), b.getEast());
    },
    fitBounds(bounds, options) {
      if (!bounds || !bounds.isValid || !bounds.isValid()) return this;
      const opts = options || {};
      const pad = Array.isArray(opts.padding) ? opts.padding : [0, 0];
      const cam = this._gl.cameraForBounds(
        [[bounds.getWest(), bounds.getSouth()], [bounds.getEast(), bounds.getNorth()]],
        { padding: { top: pad[1], bottom: pad[1], left: pad[0], right: pad[0] } });
      if (!cam) return this;
      let zoom = Math.floor(cam.zoom + ZOOM_OFFSET);
      if (Number.isFinite(opts.maxZoom)) zoom = Math.min(zoom, opts.maxZoom);
      zoom = this._clampZoom(zoom);
      const center = cam.center && typeof cam.center.lng === 'number'
        ? [cam.center.lng, cam.center.lat] : cam.center;
      this._gl.jumpTo({ center: center, zoom: zoom - ZOOM_OFFSET });
      return this;
    },
    invalidateSize() { try { this._gl.resize({ wxResize: true }); } catch (e) { /* detached */ } return this; },

    // Panes only order layers here; their style object exists so callers that
    // set a z-index keep working. The order itself is fixed by PANES.
    createPane(name) { return (this._panes[name] = this._panes[name] || { style: {} }); },
    getPane(name) { return this._panes[name] || this.createPane(name); },

    addLayer(layer) {
      if (!layer || this._layers.has(layer)) return this;
      this._layers.add(layer);
      layer.onAdd(this);
      return this;
    },
    removeLayer(layer) {
      if (!layer || !this._layers.has(layer)) return this;
      this._layers.delete(layer);
      layer.onRemove(this);
      return this;
    },
    hasLayer(layer) { return this._layers.has(layer); },

    remove() {
      if (this._resizeObserver) { try { this._resizeObserver.disconnect(); } catch (e) { /* gone */ } }
      for (const layer of Array.from(this._layers)) this.removeLayer(layer);
      try { this._gl.remove(); } catch (e) { /* already gone */ }
      return this;
    }
  });

  /* ---------- weather raster tiles ---------- */
  function ensureProtocol() {
    if (protocolAdded) return;
    const lib = gl();
    if (!lib || typeof lib.addProtocol !== 'function') throw new Error('MapLibre protocol API unavailable');
    // MapLibre queues image requests behind a global limit of 16. A held
    // layer's requests wait inside the handler and would occupy those slots,
    // starving a layer created during the hold. The handler does its own
    // fetching, and Leaflet's <img> tiles had no such queue, so lift it.
    if (typeof lib.setMaxParallelImageRequests === 'function') lib.setMaxParallelImageRequests(1024);
    lib.addProtocol(PROTOCOL, (params, abortController) => {
      const m = /^wxtile:\/\/([^/]+)\/(\d+)\/(\d+)\/(\d+)$/.exec(params && params.url || '');
      const layer = m && tileLayers.get(m[1]);
      if (!layer) return Promise.reject(new Error('tile layer removed'));
      return layer._loadTile(Number(m[2]), Number(m[3]), Number(m[4]),
        abortController && abortController.signal);
    });
    protocolAdded = true;
  }

  /* `url` is a {z}/{x}/{y} template, or a function (z, x, y) returning a
     tile plan (#20). A plan is either a URL string or
       { size, parts: [{ url, x, y, w, h, clip }] }
     which fetches every part, draws each into a size x size canvas at its
     rectangle (in order, so later parts cover earlier ones) and hands MapLibre
     the result as one tile. `clip`, when present, is a list of [x, y, w, h]
     rectangles the part is confined to, and `transform`, when present, is
     handed the part's decoded RGBA pixels (a Uint8ClampedArray) to rewrite in
     place before it is drawn; throwing fails the tile. radar.js uses these to
     stitch IEM's composite from its four child tiles, to draw the seam where
     a tile straddles IEM's coverage, and to repaint both sources in one colour
     scheme. Every part is charged to the meter as its own
     request, and the tile is one outcome: if any part fails, the whole tile is
     a `tileerror`, never a half-drawn picture. */
  function TileLayer(url, options) {
    this._planFn = typeof url === 'function' ? url : null;
    this._url = this._planFn ? '' : String(url);
    this.options = Object.assign({ minZoom: 0, maxZoom: 18, opacity: 1, pane: 'tilePane' }, options);
    this._id = nextId('tiles');
    this._opacity = Number(this.options.opacity);
    this._held = false;
    this._waiters = [];
    this._inflight = 0;
    this._cycleOpen = false;
    this._cycleOutcomes = 0;
    this._settleTimer = null;
    this._map = null;
  }
  evented(TileLayer);

  Object.assign(TileLayer.prototype, {
    addTo(map) { map.addLayer(this); return this; },

    onAdd(map) {
      this._map = map;
      tileLayers.set(this._id, this);
      const opts = this.options;
      map._whenStyle(() => {
        if (this._map !== map) return;
        const glMap = map._gl;
        glMap.addSource(this._id, {
          type: 'raster',
          tiles: [PROTOCOL + '://' + this._id + '/{z}/{x}/{y}'],
          tileSize: 256,
          minzoom: Math.max(0, Number(opts.minZoom) || 0),
          maxzoom: Number.isFinite(opts.maxNativeZoom) ? opts.maxNativeZoom : Number(opts.maxZoom) || 18
        });
        glMap.addLayer({
          id: this._id, type: 'raster', source: this._id,
          minzoom: Math.max(0, (Number(opts.minZoom) || 0) - ZOOM_OFFSET),
          paint: { 'raster-opacity': this._opacity, 'raster-fade-duration': 0 }
        }, map._beforeFor(opts.pane));
      });
    },

    onRemove(map) {
      this._map = null;
      tileLayers.delete(this._id);
      const waiters = this._waiters;
      this._waiters = [];
      for (const w of waiters) w.reject(abortError());
      map._whenStyle(() => {
        const glMap = map._gl;
        try { if (glMap.getLayer(this._id)) glMap.removeLayer(this._id); } catch (e) { /* map gone */ }
        try { if (glMap.getSource(this._id)) glMap.removeSource(this._id); } catch (e) { /* map gone */ }
      });
    },

    setOpacity(opacity) {
      this._opacity = Number(opacity);
      const map = this._map;
      if (map && map._styleReady) {
        try { map._gl.setPaintProperty(this._id, 'raster-opacity', this._opacity); } catch (e) { /* not added yet */ }
      }
      return this;
    },

    /* §5.10: while held, tiles already on screen stay and new requests wait.
       MapLibre keeps drawing loaded parent and child tiles in place of ideal
       tiles that are still loading, which is the retention the gate relies
       on. A request MapLibre no longer wants is aborted by MapLibre itself. */
    holdTiles() { this._held = true; },
    releaseTiles() {
      this._held = false;
      const waiters = this._waiters;
      this._waiters = [];
      for (const w of waiters) w.resolve();
    },
    get held() { return this._held; },

    _gate(signal) {
      if (!this._held) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const waiter = { resolve: resolve, reject: reject };
        this._waiters.push(waiter);
        if (signal) {
          signal.addEventListener('abort', () => {
            this._waiters = this._waiters.filter(w => w !== waiter);
            reject(abortError());
          }, { once: true });
        }
      });
    },

    _tileUrl(z, x, y) {
      return this._url.replace('{z}', z).replace('{x}', x).replace('{y}', y);
    },

    /* Leaflet's contract, which radar.js and goes.js read: `loading` opens a
       cycle, each tile ends in `tileload` or `tileerror`, and `load` closes
       the cycle once nothing is in flight. A tile MapLibre aborts (it left
       the view, or the move superseded it) is neither outcome, as in Leaflet,
       and a cycle with no outcome at all does not close: an early `load` with
       zero successes would read as an all-failed layer. */
    _begin() {
      this._inflight++;
      if (!this._cycleOpen) {
        this._cycleOpen = true;
        this._cycleOutcomes = 0;
        this.fire('loading');
      }
    },
    _end() {
      this._inflight--;
      if (this._inflight !== 0) return;
      clearTimeout(this._settleTimer);
      // MapLibre can abort one batch and request the next in the same frame;
      // settle on a later task so that is one cycle, not two.
      this._settleTimer = setTimeout(() => {
        if (this._inflight !== 0 || !this._cycleOpen || this._cycleOutcomes === 0) return;
        this._cycleOpen = false;
        this.fire('load');
      }, 0);
    },

    _plan(z, x, y) {
      if (!this._planFn) return { url: this._tileUrl(z, x, y) };
      const plan = this._planFn(z, x, y);
      if (typeof plan === 'string') return { url: plan };
      if (plan && Array.isArray(plan.parts) && plan.parts.length) return plan;
      throw new Error('no tile plan');
    },

    // One request, charged once. Throws on an HTTP error after charging it.
    async _fetchBytes(url, signal) {
      const WX = window.WX;
      const occurrence = WX && WX.beginTileOccurrence ? WX.beginTileOccurrence(url) : null;
      let charged = false;
      const charge = (len, cacheHit) => {
        if (charged || !(WX && WX.recordTileTraffic)) return;
        charged = true;
        // Content-Length is CORS-safelisted and is the encoded size where the
        // host sends one; otherwise the source's own average is charged,
        // exactly as for an <img> tile. Only the browser's affirmative
        // "served from cache" report makes a tile free.
        WX.recordTileTraffic(url, cacheHit ? 0 : (Number.isFinite(len) && len > 0 ? len : 0), NaN,
          occurrence, true, cacheHit === true ? true : undefined);
      };
      const res = await fetch(url, { signal: signal, credentials: 'omit' });
      let len = NaN;
      try { len = parseInt(res.headers.get('content-length'), 10); } catch (e) { len = NaN; }
      // An error page still crossed the wire.
      if (!res.ok) { charge(len, false); throw new Error('HTTP ' + res.status); }
      const bytes = await res.arrayBuffer();
      charge(len, servedFromCache(url));
      return bytes;
    },

    // Every part is requested at once, and every part that answers is charged
    // even when a sibling fails: its bytes crossed the wire regardless.
    async _compose(plan, signal) {
      const size = plan.size || 512;
      const settled = await Promise.allSettled(plan.parts.map(async part => {
        const bytes = await this._fetchBytes(part.url, signal);
        // Pixels that will be read back must arrive as published: no colour
        // management, no premultiplication in the decode.
        const bitmap = await (part.transform
          ? createImageBitmap(new Blob([bytes]), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
          : createImageBitmap(new Blob([bytes])));
        return part.transform ? transformed(bitmap, part.transform) : bitmap;
      }));
      // Decoded parts are GPU-backed; release them once drawn or abandoned.
      const release = () => settled.forEach(r => {
        if (r.status === 'fulfilled' && r.value && typeof r.value.close === 'function') r.value.close();
      });
      const failed = settled.find(s => s.status === 'rejected');
      if (failed) { release(); throw failed.reason; }
      const canvas = makeCanvas(size);
      const ctx = canvas.getContext('2d');
      plan.parts.forEach((part, i) => {
        ctx.save();
        if (Array.isArray(part.clip)) {
          ctx.beginPath();
          for (const r of part.clip) ctx.rect(r[0], r[1], r[2], r[3]);
          ctx.clip();
        }
        ctx.drawImage(settled[i].value, part.x || 0, part.y || 0, part.w || size, part.h || size);
        ctx.restore();
      });
      release();
      return createImageBitmap(canvas);
    },

    async _loadTile(z, x, y, signal) {
      await this._gate(signal);
      if (signal && signal.aborted) throw abortError();
      if (!this._map) throw abortError();
      let plan;
      try { plan = this._plan(z, x, y); } catch (e) { plan = { url: '', error: e }; }
      const url = plan.url || (plan.parts ? plan.parts[0].url : '');
      this._begin();
      try {
        if (plan.error) throw plan.error;
        let data;
        if (plan.parts) {
          // A composed tile needs a canvas; without one it cannot be drawn.
          if (typeof createImageBitmap !== 'function') throw new Error('composed tiles need createImageBitmap');
          data = await this._compose(plan, signal);
        } else {
          const bytes = await this._fetchBytes(url, signal);
          // Decoded here, not by MapLibre, so an undecodable body is this
          // layer's tileerror rather than a tile `tileload` already counted.
          data = typeof createImageBitmap === 'function'
            ? await createImageBitmap(new Blob([bytes]))
            : bytes;
        }
        this._cycleOutcomes++;
        this.fire('tileload', { url: url });
        return { data: data };
      } catch (e) {
        if (signal && signal.aborted) throw e;
        this._cycleOutcomes++;
        this.fire('tileerror', { url: url, error: e });
        // Never hand MapLibre an error. An errored ideal tile makes MapLibre
        // request its parent as a stand-in, then the grandparent, down to the
        // source's minzoom: paid tiles Leaflet never asked for, each opening a
        // new tile cycle that would overwrite this failure. A transparent tile
        // is what Leaflet showed for an error too.
        return { data: await transparentTile() };
      } finally {
        this._end();
      }
    }
  });

  // Decoded pixels, rewritten by `fn`, as a drawable canvas the same size.
  function transformed(bitmap, fn) {
    try {
      const w = bitmap.width, h = bitmap.height;
      const c = makeCanvas(w, h);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0);
      const img = ctx.getImageData(0, 0, w, h);
      fn(img.data);
      ctx.putImageData(img, 0, 0);
      return c;
    } finally {
      if (typeof bitmap.close === 'function') bitmap.close();
    }
  }

  function makeCanvas(size, height) {
    const h = height == null ? size : height;
    if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(size, h);
    const c = document.createElement('canvas');
    c.width = size;
    c.height = h;
    return c;
  }

  function servedFromCache(url) {
    try {
      const entries = performance.getEntriesByName(url);
      const last = entries[entries.length - 1];
      return !!last && last.deliveryType === 'cache';
    } catch (e) { return false; }
  }

  // A fresh bitmap each time: MapLibre may close() what it is handed.
  async function transparentTile() {
    if (typeof createImageBitmap === 'function' && typeof ImageData === 'function') {
      try { return await createImageBitmap(new ImageData(1, 1)); } catch (e) { /* fall through */ }
    }
    // A 1x1 transparent PNG, for environments without ImageBitmap.
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }

  /* ---------- DOM markers and tooltips ---------- */
  function rgba(color, alpha) {
    const a = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 1;
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(color || ''));
    if (!m) return color || 'transparent';
    let hex = m[1];
    if (hex.length === 3) hex = hex.split('').map(ch => ch + ch).join('');
    const n = parseInt(hex, 16);
    return 'rgba(' + (n >> 16 & 255) + ',' + (n >> 8 & 255) + ',' + (n & 255) + ',' + a + ')';
  }

  function makeTooltip(content, opts) {
    const tip = document.createElement('div');
    tip.className = 'wx-tooltip' + (opts.className ? ' ' + opts.className : '') +
      ' wx-tooltip-' + (opts.direction || 'top');
    tip.innerHTML = content;
    return tip;
  }

  function placeTooltip(tip, radius, opts) {
    const off = Array.isArray(opts.offset) ? opts.offset : [0, 0];
    const dir = opts.direction || 'top';
    tip.style.position = 'absolute';
    if (dir === 'right') {
      tip.style.left = (radius + off[0]) + 'px';
      tip.style.top = '50%';
      tip.style.transform = 'translateY(-50%) translateY(' + off[1] + 'px)';
    } else if (dir === 'left') {
      tip.style.right = (radius - off[0]) + 'px';
      tip.style.top = '50%';
      tip.style.transform = 'translateY(-50%) translateY(' + off[1] + 'px)';
    } else if (dir === 'bottom') {
      tip.style.top = (radius + off[1]) + 'px';
      tip.style.left = '50%';
      tip.style.transform = 'translateX(-50%) translateX(' + off[0] + 'px)';
    } else {
      tip.style.bottom = (radius - off[1]) + 'px';
      tip.style.left = '50%';
      tip.style.transform = 'translateX(-50%) translateX(' + off[0] + 'px)';
    }
  }

  function CircleMarker(latlng, options) {
    this._latlng = toLatLng(latlng);
    this.options = Object.assign({ radius: 10, color: '#3388ff', weight: 3, opacity: 1,
      fillOpacity: 0.2, interactive: true }, options);
    this._tooltip = null;
    this._marker = null;
  }
  evented(CircleMarker);

  Object.assign(CircleMarker.prototype, {
    addTo(target) { target.addLayer(this); return this; },
    bindTooltip(content, options) {
      this._tooltip = { content: String(content), options: options || {} };
      return this;
    },
    setLatLng(latlng) {
      this._latlng = toLatLng(latlng);
      if (this._marker) this._marker.setLngLat([this._latlng.lng, this._latlng.lat]);
      return this;
    },
    getLatLng() { return Object.assign({}, this._latlng); },

    onAdd(map) {
      const o = this.options;
      const r = Math.max(0, Number(o.radius) || 0);
      const w = r > 0 ? Math.max(0, Number(o.weight) || 0) : 0;
      const el = document.createElement('div');
      el.className = 'wx-marker';
      el.style.width = (2 * r) + 'px';
      el.style.height = (2 * r) + 'px';
      el.style.boxSizing = 'border-box';
      el.style.borderRadius = '50%';
      el.style.position = 'relative';
      if (r > 0) {
        el.style.border = w + 'px solid ' + rgba(o.color, o.opacity);
        el.style.background = rgba(o.fillColor || o.color, o.fillOpacity);
      }
      const tip = this._tooltip;
      const hover = tip && !tip.options.permanent;
      el.style.pointerEvents = hover ? 'auto' : 'none';
      if (tip) {
        const t = makeTooltip(tip.content, tip.options);
        placeTooltip(t, r, tip.options);
        t.style.pointerEvents = 'none';
        if (hover) {
          t.hidden = true;
          el.addEventListener('mouseenter', () => { t.hidden = false; });
          el.addEventListener('mouseleave', () => { t.hidden = true; });
        }
        el.appendChild(t);
      }
      this._marker = new (gl().Marker)({ element: el, anchor: 'center' })
        .setLngLat([this._latlng.lng, this._latlng.lat])
        .addTo(map._gl);
    },
    onRemove() {
      if (this._marker) { try { this._marker.remove(); } catch (e) { /* map gone */ } }
      this._marker = null;
    }
  });

  /* ---------- GL vector paths ---------- */
  function depth(value) {
    let d = 0;
    while (Array.isArray(value)) { d++; value = value[0]; }
    return d;
  }
  function lngLatRing(ring) { return ring.map(p => { const c = toLatLng(p); return [c.lng, c.lat]; }); }
  function closeRing(ring) {
    if (ring.length && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) {
      ring.push(ring[0].slice());
    }
    return ring;
  }

  // Leaflet accepts a ring, a list of rings, or a list of polygons.
  function polygonGeometry(latlngs) {
    const d = depth(latlngs);
    if (d === 2) return { type: 'Polygon', coordinates: [closeRing(lngLatRing(latlngs))] };
    if (d === 3) return { type: 'Polygon', coordinates: latlngs.map(r => closeRing(lngLatRing(r))) };
    return { type: 'MultiPolygon', coordinates: latlngs.map(poly => poly.map(r => closeRing(lngLatRing(r)))) };
  }

  function dashArray(dash, weight) {
    if (!dash) return null;
    const w = Math.max(0.5, Number(weight) || 1);
    const parts = String(dash).split(/[\s,]+/).map(Number).filter(n => Number.isFinite(n) && n >= 0);
    return parts.length >= 2 ? parts.map(n => n / w) : null;
  }

  function Path(kind, latlngs, options) {
    this._kind = kind;
    this._latlngs = latlngs;
    this.options = Object.assign({ color: '#3388ff', weight: 3, opacity: 1,
      fillOpacity: 0.2 }, options);
    this._id = nextId(kind);
    this._tooltip = null;
    this._map = null;
    this._handlers = [];
  }
  evented(Path);

  Object.assign(Path.prototype, {
    addTo(target) { target.addLayer(this); return this; },
    bindTooltip(content, options) {
      this._tooltip = { content: String(content), options: options || {} };
      return this;
    },
    _geometry() {
      if (this._kind === 'polygon') return polygonGeometry(this._latlngs);
      return { type: 'LineString', coordinates: lngLatRing(this._latlngs) };
    },
    onAdd(map) {
      this._map = map;
      map._whenStyle(() => {
        if (this._map !== map) return;
        const glMap = map._gl;
        const o = this.options;
        glMap.addSource(this._id, { type: 'geojson',
          data: { type: 'Feature', properties: {}, geometry: this._geometry() } });
        const before = map._beforeFor('overlayPane');
        if (this._kind === 'polygon') {
          glMap.addLayer({ id: this._id + '-fill', type: 'fill', source: this._id,
            paint: { 'fill-color': o.fillColor || o.color, 'fill-opacity': Number(o.fillOpacity) } }, before);
        }
        const line = { 'line-color': o.color, 'line-width': Number(o.weight),
          'line-opacity': Number(o.opacity) };
        const dash = dashArray(o.dashArray, o.weight);
        if (dash) line['line-dasharray'] = dash;
        glMap.addLayer({ id: this._id + '-line', type: 'line', source: this._id,
          layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: line }, before);
        if (this._tooltip && this._kind === 'polygon') this._bindHover(map);
      });
    },
    // A sticky (hover) tooltip follows the pointer over the fill.
    _bindHover(map) {
      const glMap = map._gl;
      const layerId = this._id + '-fill';
      const tip = makeTooltip(this._tooltip.content, this._tooltip.options);
      tip.style.position = 'absolute';
      tip.style.pointerEvents = 'none';
      tip.style.zIndex = '650';
      tip.hidden = true;
      map._container.appendChild(tip);
      this._tip = tip;
      const move = e => {
        tip.hidden = false;
        tip.style.left = (e.point.x + 12) + 'px';
        tip.style.top = (e.point.y - 12) + 'px';
      };
      const leave = () => { tip.hidden = true; };
      glMap.on('mousemove', layerId, move);
      glMap.on('mouseleave', layerId, leave);
      this._handlers = [['mousemove', layerId, move], ['mouseleave', layerId, leave]];
    },
    onRemove(map) {
      this._map = null;
      if (this._tip && this._tip.parentNode) this._tip.parentNode.removeChild(this._tip);
      this._tip = null;
      map._whenStyle(() => {
        const glMap = map._gl;
        for (const [type, layerId, fn] of this._handlers) {
          try { glMap.off(type, layerId, fn); } catch (e) { /* map gone */ }
        }
        this._handlers = [];
        for (const suffix of ['-line', '-fill']) {
          try { if (glMap.getLayer(this._id + suffix)) glMap.removeLayer(this._id + suffix); } catch (e) { /* gone */ }
        }
        try { if (glMap.getSource(this._id)) glMap.removeSource(this._id); } catch (e) { /* gone */ }
      });
    }
  });

  /* ---------- groups ---------- */
  function LayerGroup() {
    this._children = new Set();
    this._map = null;
  }
  Object.assign(LayerGroup.prototype, {
    addTo(map) { map.addLayer(this); return this; },
    addLayer(layer) {
      this._children.add(layer);
      if (this._map) this._map.addLayer(layer);
      return this;
    },
    removeLayer(layer) {
      this._children.delete(layer);
      if (this._map) this._map.removeLayer(layer);
      return this;
    },
    clearLayers() {
      for (const layer of Array.from(this._children)) this.removeLayer(layer);
      return this;
    },
    getLayers() { return Array.from(this._children); },
    onAdd(map) {
      this._map = map;
      for (const layer of this._children) map.addLayer(layer);
    },
    onRemove(map) {
      for (const layer of this._children) map.removeLayer(layer);
      this._map = null;
    }
  });

  /* ---------- GeoJSON bounds (the only GeoJSON use: framing an alert) ---------- */
  function geoJSONBounds(geom) {
    let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity;
    const walk = value => {
      if (!Array.isArray(value)) return;
      if (typeof value[0] === 'number' && typeof value[1] === 'number') {
        const lng = value[0], lat = value[1];
        if (!Number.isFinite(lng) || !Number.isFinite(lat)) return;
        s = Math.min(s, lat); n = Math.max(n, lat);
        w = Math.min(w, lng); e = Math.max(e, lng);
        return;
      }
      for (const item of value) walk(item);
    };
    const visit = g => {
      if (!g) return;
      if (g.type === 'FeatureCollection') (g.features || []).forEach(f => visit(f && f.geometry));
      else if (g.type === 'Feature') visit(g.geometry);
      else if (g.type === 'GeometryCollection') (g.geometries || []).forEach(visit);
      else walk(g.coordinates);
    };
    visit(geom);
    return new LatLngBounds(s, w, n, e);
  }

  window.L = {
    map(container, options) { return new WXMap(container, options); },
    tileLayer(url, options) { return new TileLayer(url, options); },
    circleMarker(latlng, options) { return new CircleMarker(latlng, options); },
    polygon(latlngs, options) { return new Path('polygon', latlngs, options); },
    polyline(latlngs, options) { return new Path('polyline', latlngs, options); },
    layerGroup() { return new LayerGroup(); },
    geoJSON(geom) { return { getBounds() { return geoJSONBounds(geom); } }; },
    ZOOM_OFFSET: ZOOM_OFFSET
  };
})();
