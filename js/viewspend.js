/* WX-SCOPE — view spend gate (§5.10, issues #16 / #30)
   ===================================================================
   Every button in this app quotes a price before it spends. Pan and zoom are
   gestures rather than buttons, and G01/E09 gave the basemap the missing
   discipline: drop at `movestart`, buy a cheap view back at `moveend`, offer an
   expensive one at a quoted price. That work stopped at `mapview.js`. Radar and
   the GOES overlay kept spending on the gesture itself — measured in #15 at
   449 KB (radar) and 625 KB (satellite) for one zoom-out level at z7, with
   nothing shown first.

   This module is the same rule for the raster weather layers. It is deliberately
   separate from `mapview.js`: the price the user has to answer is the *combined*
   one across every visible paid layer, and neither radar.js nor goes.js can see
   the other's quote without reaching into it.

   Why it holds tiles instead of removing layers
   ---------------------------------------------
   The basemap is a MapLibre layer that requests tiles *during* the move, so
   nothing short of destroying it can refuse the spend. Leaflet raster layers are
   different: with `updateWhenIdle` they request at the end of the move, and the
   tiles already on screen stay usable while the view changes. So the behaviour
   here is not to tear the layer down — it is "keep what you already paid for,
   and ask before buying the new one". D11 in `tests/radar-lifecycle.test.js`
   pins that retention: a view change must not hide the verified current frame.

   What retention does *not* promise is a full picture. One zoom-out level leaves
   the old tiles covering a quarter of the window; four levels leave a speck. The
   gate copy therefore says only that nothing has been loaded for the new view,
   never that the old imagery is still readable — a claim the app cannot keep.

   That means reaching into two Leaflet `GridLayer` internals, which is worth
   spelling out because nothing else in the app does it:

   - `_update()` is the only entry point that turns a view into tile requests.
     Suppressing it is what makes the gesture free.
   - `_pruneTiles()` retains a tile only if it is the parent or child of a tile
     loaded at the *current* tile zoom. With `_update` suppressed there are no
     such tiles, so an unsuppressed prune would drop everything and blank the
     layer — the exact outcome the retention contract forbids.

   Both are restored the moment a view is authorized, and a held layer replays
   the update it skipped. Keeping this knowledge in one file is the point: radar
   and GOES hand over their layers and never learn about it.
*/
(function () {
  'use strict';
  const WX = window.WX;
  const $ = WX.$;

  // Above this, a view change asks first. Ordinary panning at ordinary zoom must
  // stay silent or the gate is just noise: measured in #15, a z11 radar frame is
  // ~45 KB and a GOES frame ~55 KB, so the default sits far above a normal move
  // and below the ~449 KB one zoom-out level costs at z7.
  const DEFAULT_LIMIT_KB = 384;
  const LIMIT_CHOICES_KB = [128, 256, 384, 512, 1024, 2048];
  // 0 is a real choice, not a missing value: "never ask" for someone without a
  // metered line. It is stored, so it is parsed as strictly as the rest.
  const NEVER_ASK_KB = 0;

  // ...but never spend more than this share of what is left under a cap. The
  // basemap uses the same rule for the same reason: a fixed threshold protects a
  // 5 MB cap and waves through the same view on a 50 MB one.
  const CAP_SHARE = 0.1;

  let limitKB = DEFAULT_LIMIT_KB;
  const layers = [];              // {key, label, quote(), targets()}
  let held = false;               // paid layers are currently suppressed
  let lastQuote = null;

  /* ---------- Leaflet tile suppression (see the header note) ---------- */

  function holdTiles(lyr) {
    if (!lyr || lyr._wxSpendHeld) return;
    lyr._wxSpendHeld = true;
    if (!lyr._wxRealUpdate && typeof lyr._update === 'function') {
      lyr._wxRealUpdate = lyr._update;
      lyr._update = function (center) {
        if (this._wxSpendHeld) { this._wxSpendPending = true; return undefined; }
        return this._wxRealUpdate.call(this, center);
      };
    }
    if (!lyr._wxRealPrune && typeof lyr._pruneTiles === 'function') {
      lyr._wxRealPrune = lyr._pruneTiles;
      lyr._pruneTiles = function () {
        if (this._wxSpendHeld) return undefined;
        return this._wxRealPrune.call(this);
      };
    }
  }

  function releaseTiles(lyr) {
    if (!lyr || !lyr._wxSpendHeld) return;
    lyr._wxSpendHeld = false;
    const pending = lyr._wxSpendPending;
    lyr._wxSpendPending = false;
    // The suppressed update is replayed rather than waited for: the next Leaflet
    // event might be minutes away, and the user has just asked for this view.
    if (pending && typeof lyr._update === 'function') {
      try { lyr._update(); } catch (e) { /* layer detached mid-gesture */ }
    }
    if (typeof lyr._pruneTiles === 'function') {
      try { lyr._pruneTiles(); } catch (e) { /* as above */ }
    }
  }

  function eachTarget(fn) {
    for (const entry of layers) {
      let targets;
      try { targets = entry.targets() || []; } catch (e) { targets = []; }
      for (const lyr of targets) if (lyr) fn(lyr, entry);
    }
  }

  /* ---------- pricing ---------- */

  function allowanceBytes() {
    if (limitKB === NEVER_ASK_KB) return Infinity;
    const limit = limitKB * 1024;
    if (!WX.data || !WX.data.cap) return limit;
    const used = WX.data.capScope === 'today' ? WX.data.todayBytes : WX.data.totalBytes;
    const left = Math.max(0, WX.data.cap * 1048576 - used);
    return Math.min(limit, left * CAP_SHARE);
  }

  // §5.7 keeps two figures apart and this respects that split: `expected` is the
  // average, and is the only thing compared against the threshold, because a
  // ceiling would make the gate fire on views that will not actually cost that
  // much. `ceiling` is what the detail line shows — what it *could* cost.
  function quoteView() {
    const parts = [];
    let expected = 0, ceiling = 0, pending = 0;
    for (const entry of layers) {
      let q = null;
      try { q = entry.quote(); } catch (e) { q = null; }
      if (!q || !Number.isFinite(q.expected) || q.expected <= 0) continue;
      expected += q.expected;
      ceiling += Number.isFinite(q.ceiling) ? q.ceiling : q.expected;
      if (Number.isFinite(q.pending) && q.pending > 0) pending += q.pending;
      parts.push(entry.label || entry.key);
    }
    return { expected: expected, ceiling: ceiling, pending: pending, parts: parts };
  }

  /* ---------- the on-map surface ---------- */

  // Each layer owns its own state tag: radar and GOES recompute theirs on half a
  // dozen events, so writing to them from here would be overwritten within the
  // second. They are told the hold changed and consult `WX.viewspend.holding`
  // in their own render, which is the only way the tag can stay truthful. A
  // held layer that just goes quiet while its switch still reads "on" is the
  // failure §5.10 names.
  function notifyHold() {
    for (const entry of layers) {
      if (typeof entry.onHoldChange === 'function') {
        try { entry.onHoldChange(held); } catch (e) { /* a render failure is not a spend */ }
      }
    }
  }

  function hideGate() {
    const gate = $('viewSpendGate');
    if (gate) gate.hidden = true;
    const load = $('viewSpendLoadBtn');
    if (load) load.hidden = true;
    const zoom = $('viewSpendZoomInBtn');
    if (zoom) zoom.hidden = true;
    const announce = $('viewSpendAnnounce');
    if (announce) announce.textContent = '';
  }

  function showGate(title, detail, offer) {
    const gate = $('viewSpendGate');
    const heading = $('viewSpendGateTitle');
    const copy = $('viewSpendGateDetail');
    const load = $('viewSpendLoadBtn');
    const zoom = $('viewSpendZoomInBtn');
    if (heading) heading.textContent = title;
    if (copy) copy.textContent = detail;
    if (gate) gate.hidden = false;
    if (load) load.hidden = !offer;
    if (zoom) zoom.hidden = !offer;
    const announce = $('viewSpendAnnounce');
    if (announce) announce.textContent = title + '. ' + detail;
  }

  function layerWord(parts) {
    if (parts.length === 0) return 'this view';
    if (parts.length === 1) return parts[0];
    return parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1];
  }

  /* ---------- the gesture cycle ---------- */

  function onViewChange() {
    if (!layers.length) return;
    // The pre-move event still sees the old zoom, so it decides nothing. It only
    // takes the layers out of the spending path before Leaflet can ask them for
    // tiles; `settle()` below prices the destination and gives most of them
    // straight back.
    held = true;
    eachTarget(holdTiles);
    hideGate();
    notifyHold();
  }

  function releaseAll() {
    held = false;
    eachTarget(releaseTiles);
    hideGate();
    notifyHold();
  }

  function settle() {
    if (!held) { hideGate(); return; }
    const quote = quoteView();
    lastQuote = quote;
    if (!quote.parts.length) { releaseAll(); return; }

    if (WX.data && WX.data.capHit) {
      // Manual actions stay allowed over the cap everywhere else in the app, but
      // a gesture is not a manual action: nobody asked for these bytes.
      showGate('Weather imagery paused by data cap',
        'No new ' + layerWord(quote.parts) + ' tiles will load until the cap clears. ' +
        'Nothing has been spent on this view.', false);
      notifyHold();
      return;
    }

    if (quote.expected <= allowanceBytes()) { releaseAll(); return; }

    const loop = quote.pending > 0
      ? ' The loop would cost about ' + WX.fmtBytes(quote.pending) + ' more the next time it plays.'
      : '';
    showGate('Wider view paused before spending',
      'Loading ' + layerWord(quote.parts) + ' here would use about ' +
      WX.fmtBytes(quote.expected) + ' (up to ' + WX.fmtBytes(quote.ceiling) +
      ').' + loop + ' Nothing has been loaded for it yet.', true);
    notifyHold();

    const load = $('viewSpendLoadBtn');
    if (load) {
      load.textContent = 'Load this view (~' + WX.fmtBytes(quote.expected) + ')';
      load.title = 'Up to ' + WX.fmtBytes(quote.ceiling) + ' for ' + layerWord(quote.parts);
    }
  }

  /* ---------- preference ---------- */

  // §5.7a: a preference that gates spending is parsed strictly. `WX.store.int`
  // accepts only an integer in range and deletes anything else, so a corrupt or
  // hand-edited value cannot silently turn the gate off.
  function readLimit() {
    const stored = WX.store.int('viewSpendLimitKB', 0, 4096, DEFAULT_LIMIT_KB);
    return LIMIT_CHOICES_KB.indexOf(stored) >= 0 || stored === NEVER_ASK_KB
      ? stored : DEFAULT_LIMIT_KB;
  }

  function setLimit(kb) {
    const next = LIMIT_CHOICES_KB.indexOf(kb) >= 0 || kb === NEVER_ASK_KB
      ? kb : DEFAULT_LIMIT_KB;
    limitKB = next;
    WX.store.set('viewSpendLimitKB', next);
    const select = $('viewSpendLimit');
    if (select) select.value = String(next);
    // Raising the threshold past a view that is already held should not require
    // a second gesture to take effect.
    if (held) settle();
    return next;
  }

  WX.viewspend = {
    /* radar.js and goes.js each hand over a label, a quote and the Leaflet
       layers that would spend. They never learn how the hold works. */
    register(entry) {
      if (!entry || typeof entry.quote !== 'function' || typeof entry.targets !== 'function') return;
      // The entry is kept by reference, not copied: `label` is a live getter on
      // the radar side because the word has to follow the selected product
      // ("radar" vs "satellite imagery"), and a copy would freeze whichever
      // product happened to be selected at boot.
      layers.push(entry);
    },

    get holding() { return held; },
    get limitKB() { return limitKB; },
    get allowanceBytes() { return allowanceBytes(); },
    quote: quoteView,
    setLimit: setLimit,

    // The offer button: the user has now seen the price and asked for it, which
    // is the only thing that authorizes a view above the threshold.
    loadHere() { releaseAll(); },

    // A layer that commits *after* a held gesture (radar opening while the gate
    // is up) must not sneak its tiles past the hold.
    adopt(lyr) { if (held) holdTiles(lyr); },

    initUI() {
      limitKB = readLimit();
      const select = $('viewSpendLimit');
      if (select) {
        select.value = String(limitKB);
        select.onchange = event => setLimit(parseInt(event.target.value, 10));
      }
      const load = $('viewSpendLoadBtn');
      if (load) load.onclick = () => WX.viewspend.loadHere();
      const zoomIn = $('viewSpendZoomInBtn');
      if (zoomIn) zoomIn.onclick = () => WX.mapview.zoomBy(1);

      WX.on('map:viewchange', onViewChange);
      WX.on('map:viewsettled', settle);
      // A cap crossing mid-gesture must not release what it just held.
      WX.on('data:cap', () => { if (held) settle(); });
      WX.on('data:uncap', () => { if (held) settle(); });
      WX.on('map', state => { if (!state.open) { held = false; hideGate(); notifyHold(); } });
    }
  };

  WX.test = WX.test || {};
  WX.test.viewSpendQuote = quoteView;
  WX.test.viewSpendAllowance = allowanceBytes;
  WX.test.viewSpendReadLimit = readLimit;
  WX.test.viewSpendHeld = () => held;
  WX.test.viewSpendLastQuote = () => lastQuote;
})();
