/* goes.js — optional GOES cloud overlay.

   Radar and satellite answer different questions and now have independent
   lifecycles. Radar owns the history timeline and storm tools. GOES is one
   latest, dated cloud snapshot in a pane beneath radar and above the basemap.
   It never auto-enables: the switch is the user's consent to fetch its tiles. */

(function (WX) {
  'use strict';

  const $ = WX.$;
  const source = WX.goesSource;
  const TILE_WAIT_MS = 5000;
  const HOLD_RECHECK_MS = 250;   // how often a wait held by the view-spend gate looks again
  let candidateHeld = false;     // the pending candidate is waiting behind the view-spend gate
  const MIN_TILE_SUCCESS_RATIO = 0.5;
  const AGE_TICK_MS = 15000;
  const FUTURE_TOLERANCE_S = 300;
  const TILE_OPTS = {
    maxZoom: 17, minZoom: 4, tileSize: 256,
    updateWhenIdle: true, updateWhenZooming: false,
    pane: 'satellitePane', className: 'wx-goes-overlay'
  };

  let requested = false;
  let open = false;
  let loading = false;
  let band = 'satir';
  let satelliteOverride = null;
  let layer = null;
  let epoch = null;
  let metadata = null;
  let displayedBand = null;
  let displayedSatellite = null;
  // Keep the policy that selected the committed satellite as well as the
  // concrete spacecraft. A transient refresh failure must not turn an
  // automatic longitude-based choice into a permanent manual override.
  let displayedSatelliteOverride = null;
  let generation = 0;
  let failure = '';
  // Raw diagnostic for the Details disclosure; lives only as long as `failure`.
  let failureDetail = '';
  let tileHealth = null;
  let pendingLayer = null;
  let ageTimer = null;
  let activeFlight = null;
  let slowTimer = null;
  let waiting = false;
  let announcementKey = '';

  function config(key) { return source.product(key || band); }
  function selectedSatellite() {
    return satelliteOverride || source.defaultSatellite(WX.state.lon);
  }
  function satelliteLabel(which) { return source.satelliteLabel(which); }
  function bandLabel(key) { return key === 'sat' ? 'visible' : 'infrared'; }
  function shortLabel() {
    const shownBand = displayedBand || band;
    const shownSatellite = displayedSatellite || selectedSatellite();
    return satelliteLabel(shownSatellite) + ' ' + bandLabel(shownBand);
  }
  function opacity() { return parseInt($('goesOpacityRange').value, 10) / 100; }

  function tilesForView(nativeZoom) {
    const map = WX.mapview.map;
    const zoom = map ? map.getZoom() : 11;
    const px = 256 * Math.pow(2, Math.max(0, zoom - nativeZoom));
    const el = $('map');
    const width = el.clientWidth || 1200;
    const height = el.clientHeight || 700;
    return (Math.ceil(width / px) + 1) * (Math.ceil(height / px) + 1);
  }

  function estimatedCost() {
    const selected = config();
    const measured = typeof WX.measuredTileBytes === 'function'
      ? WX.measuredTileBytes('gibs') : 0;
    const perTile = measured ? Math.max(selected.tileBytes, measured) : selected.tileBytes;
    const tiles = tilesForView(selected.nativeZoom);
    return { tiles: tiles, bytes: tiles * perTile };
  }

  function bandExplanation(key) {
    if (key === 'sat') {
      const dark = WX.sun && WX.sun.isDark(WX.state.lat, WX.state.lon);
      return 'Visible light: brighter areas reflect more sunlight. Cloud, snow, and sand can all look bright.' +
        (dark ? ' It is dark at this location, so this band will be black here; infrared works at night.' : '');
    }
    return 'Infrared works day or night. Brighter areas are colder, usually higher cloud tops.';
  }

  function displayedAge() {
    if (epoch == null) return null;
    const skew = metadata && Number.isFinite(metadata.clockSkewMs)
      ? metadata.clockSkewMs : null;
    return {
      seconds: (Date.now() - (skew == null ? 0 : skew)) / 1000 - epoch,
      verified: skew != null
    };
  }

  function displayedStatus() {
    if (!open || !layer || epoch == null) return null;
    const ageState = displayedAge();
    const age = ageState.seconds;
    let ageText;
    let severity = '';
    if (age < -FUTURE_TOLERANCE_S) {
      ageText = 'timestamp ahead of ' + (ageState.verified ? 'the source clock' : 'this device clock');
      severity = 'alarm';
    } else {
      ageText = WX.fmtAge(age) + ' old' + (ageState.verified ? '' : ' (age unverified)');
      const selected = config(displayedBand);
      if (age > selected.staleBadS) severity = 'alarm';
      else if (age > selected.staleWarnS) severity = 'warn';
    }

    let compact = shortLabel() + ' · observed ' + WX.timeOf(epoch) + ' · ' + ageText;
    let health = '';
    if (metadata && metadata.slicesBehind > 0) {
      health += ' NASA lists a newer time, but this area is being served ' +
        metadata.slicesBehind * (source.cadenceS / 60) + ' minutes behind it.';
    }
    if (tileHealth) {
      const total = tileHealth.successes + tileHealth.failures;
      if (tileHealth.state === 'partial') {
        health += ' GOES IMAGERY DEGRADED: ' + tileHealth.failures + ' of ' + total +
          ' visible tiles failed; gaps are unknown, not clear sky.';
        if (!severity) severity = 'warn';
      } else {
        health += ' GOES IMAGERY DEGRADED: no usable visible tile set loaded (' +
          tileHealth.successes + ' succeeded, ' + tileHealth.failures +
          ' failed); blank areas are unknown, not clear sky.';
        severity = 'alarm';
      }
    }
    compact += '.' + health;
    if (WX.data.capHit) compact += ' Automatic updates are paused by the data cap.';
    return { compact: compact, text: compact + ' ' + bandExplanation(displayedBand) +
      ' Clouds are not precipitation; radar remains independently visible above this layer.', severity: severity };
  }

  function applySeverity(cls, severity) {
    if (severity === 'alarm') return cls + ' alarm';
    if (severity === 'warn' && cls.indexOf('warn-note') < 0) return cls + ' warn-note';
    return cls;
  }

  function renderStatus() {
    const el = $('goesStatus');
    let text = '';
    let cls = 'note overlay-status';
    const shown = displayedStatus();
    if (loading) {
      text = (waiting ? 'Still waiting for ' : 'Loading ') + satelliteLabel(selectedSatellite()) + ' ' + bandLabel(band) + ' cloud overlay…';
      if (shown) {
        text += ' The previous overlay remains visible until the replacement is verified: ' + shown.text;
        cls = applySeverity(cls, shown.severity);
      }
    } else if (failure) {
      text = failure;
      cls += ' warn-note';
      if (shown) {
        text += ' The previous verified overlay remains visible: ' + shown.text;
        cls = applySeverity(cls, shown.severity);
      }
    } else if (shown) {
      text = shown.text;
      cls = applySeverity(cls, shown.severity);
    } else if (requested && WX.data.capHit) {
      text = 'GOES is waiting for room below the data cap.';
      cls += ' warn-note';
    } else if (!WX.hasLocation()) {
      text = 'Choose a location before turning on the GOES cloud overlay.';
    } else {
      const cost = estimatedCost();
      text = 'Off by default. Adds the latest cloud image beneath radar; this view is up to ~' +
        WX.fmtBytes(cost.bytes) + ' (' + cost.tiles + ' tiles).';
    }
    el.textContent = text;
    el.className = cls;
    if (!failure) failureDetail = '';
    const details = $('goesFailureDetails'), detailText = $('goesFailureDetailText');
    if (details && detailText) {
      detailText.textContent = failureDetail;
      details.hidden = !failureDetail;
    }
    const cost = estimatedCost();
    const actionCost = $('goesActionCost');
    if (actionCost) actionCost.textContent = '~' + WX.fmtBytes(cost.bytes) +
      ' tiles + ' + (Number.isInteger(source.maxMetadataProbes) ? '2–' + source.maxMetadataProbes + ' ' : '') +
      'small header probes' + (WX.data.capHit ? ' · manual refresh allowed over cap' : '');
    const mapStatus = $('goesMapStatus');
    if (mapStatus) {
      const held = !!(WX.viewspend && WX.viewspend.holding);
      mapStatus.textContent = loading ? (candidateHeld ? 'Satellite · paused for this view' :
        waiting ? 'Satellite · still waiting…' : 'Satellite · loading…') +
        (shown ? ' · showing ' + WX.timeOf(epoch) : '') : failure ?
        'Satellite · update failed' + (shown ? ' · showing ' + WX.timeOf(epoch) : ' · no image') :
        shown ? shortLabel() + ' · ' + WX.timeOf(epoch) + ' · ' + WX.fmtAge(displayedAge().seconds) +
          (displayedAge().verified ? ' old' : ' old · unverified') +
          (tileHealth ? (tileHealth.state === 'partial' ? ' · gaps unknown' : ' · imagery unavailable here') : '') +
          (shown.severity ? ' · ' + (shown.severity === 'alarm' ? 'check image age/health' : 'age warning') : '') +
          (held ? ' · paused for this view' : '') +
          (WX.data.capHit ? ' · automatic updates paused' : '') : 'Satellite · off';
      // `warn-note` needs a `note` element to mean anything; `.layer-status`
      // defines `warn` and `alarm`. Take the same severity the text already
      // carries, so the strip cannot say "check image age/health" in grey.
      const mapSev = failure || (tileHealth && tileHealth.state !== 'partial') ? 'alarm' :
        (shown && shown.severity) ? shown.severity : tileHealth ? 'warn' : '';
      mapStatus.className = 'layer-status' + (mapSev ? ' ' + mapSev : '');
    }
    const cancel = $('goesCancelBtn');
    if (cancel) cancel.hidden = !loading;
    const key = [loading ? 'loading' : 'settled', generation, open, epoch, displayedBand,
      displayedSatellite, tileHealth && tileHealth.state, shown && shown.severity, failure,
      !!WX.data.capHit].join('|');
    if (key !== announcementKey) {
      announcementKey = key;
      const announce = $('goesAnnouncements');
      if (announce && !loading && (shown || failure)) announce.textContent = failure ||
        (shown.compact + (!tileHealth ? ' Visible imagery loaded.' : ''));
    }
    const row = $('costGoesRow');
    const value = $('costGoes');
    if (row && value) {
      if (!WX.hasLocation()) value.textContent = 'set a location first';
      else {
        const cost = estimatedCost();
        value.textContent = open ? 'loaded · next view ~' + WX.fmtBytes(cost.bytes)
          : '~' + WX.fmtBytes(cost.bytes);
      }
      row.classList.toggle('spent', open);
    }
  }

  function startAgeTicker() {
    stopAgeTicker();
    renderStatus();
    if (!open) return;
    ageTimer = setTimeout(function tick() {
      ageTimer = null;
      if (!open) return;
      renderStatus();
      ageTimer = setTimeout(tick, AGE_TICK_MS);
    }, AGE_TICK_MS);
  }

  function stopAgeTicker() {
    clearTimeout(ageTimer);
    ageTimer = null;
  }

  function renderSelection() {
    for (const key of ['sat', 'satir']) {
      const button = $(key === 'sat' ? 'prodSatBtn' : 'prodSatIrBtn');
      const selected = key === band;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
    $('goesSelect').value = satelliteOverride || 'auto';
    const options = $('goesSelect').options;
    if (options) for (const option of options) if (option.value === 'auto') {
      option.textContent = 'Automatic · ' + satelliteLabel(source.defaultSatellite(WX.state.lon)).replace('GOES-', '') + ' for this location';
    }
    $('goesOverlayToggle').checked = requested;
    $('goesOverlayOptions').hidden = !requested;
    $('goesRefreshBtn').disabled = loading || !WX.hasLocation();
    $('goesRefreshBtn').textContent = loading ? 'Loading satellite…' : (failure ? 'Retry satellite' : 'Refresh satellite');
    $('goesOpacityValue').textContent = Math.round(opacity() * 100) + '%';
    if (WX.radar && typeof WX.radar.renderRefreshState === 'function') WX.radar.renderRefreshState();
    if (WX.radar && !WX.radar.open && !WX.radar.loading) {
      $('captionText').textContent = open ? 'radar off · ' + shortLabel() + ' overlay' : 'radar off';
    }
    renderStatus();
    if (WX.radar && typeof WX.radar.renderCosts === 'function') WX.radar.renderCosts();
  }

  function removeLayer(target) {
    const map = WX.mapview.map;
    if (target && map) {
      try { map.removeLayer(target); } catch (e) { /* already removed with the map */ }
    }
  }

  function clearPendingLayer(target) {
    if (target && pendingLayer !== target) return;
    pendingLayer = null;
  }

  function cancelPendingLayer() {
    const target = pendingLayer;
    pendingLayer = null;
    if (!target) return;
    if (typeof target._wxCancelReady === 'function') target._wxCancelReady();
    removeLayer(target);
  }

  function cancelActiveLoad() {
    generation++;
    loading = false;
    waiting = false;
    clearTimeout(slowTimer);
    slowTimer = null;
    if (activeFlight) activeFlight.cancel(false);
    activeFlight = null;
    cancelPendingLayer();
  }

  function tileOutcome(stats, timedOut) {
    const successes = stats ? stats.successes : 0;
    const failures = stats ? stats.failures : 0;
    const total = successes + failures;
    const settled = !!(stats && stats.settled) && !timedOut;
    const ok = settled && successes > 0 && total > 0 &&
      successes / total >= MIN_TILE_SUCCESS_RATIO;
    return {
      ok: ok,
      partial: ok && failures > 0,
      successes: successes,
      failures: failures,
      timedOut: !!timedOut
    };
  }

  // A committed Leaflet tile layer starts a fresh loading cycle after every
  // pan, zoom, and location move. The first verified view is not evidence for
  // those later tiles, so keep their health tied to the cycle on screen.
  function reconcileCommittedCycle(candidate) {
    const stats = candidate && candidate._wxGoesTileStats;
    if (!stats || candidate._wxAcceptedCycle == null ||
        stats.cycle === candidate._wxAcceptedCycle) return;
    if (!open || layer !== candidate) return;
    candidate._wxAcceptedCycle = stats.cycle;
    const outcome = tileOutcome(stats, false);
    tileHealth = !outcome.ok
      ? { state: 'failed', successes: outcome.successes, failures: outcome.failures }
      : (outcome.partial
        ? { state: 'partial', successes: outcome.successes, failures: outcome.failures }
        : null);
    renderStatus();
  }

  function tileCandidate(url, selected) {
    const candidate = L.tileLayer(url, Object.assign({}, TILE_OPTS, {
      opacity: 0, maxNativeZoom: selected.nativeZoom
    }));
    const stats = { cycle: 0, successes: 0, failures: 0, settled: false };
    candidate._wxGoesTileStats = stats;
    candidate.on('loading', () => {
      stats.cycle++;
      stats.successes = 0;
      stats.failures = 0;
      stats.settled = false;
    });
    candidate.on('tileload', () => { stats.successes++; });
    candidate.on('tileerror', () => { stats.failures++; });
    candidate.on('load', () => {
      stats.settled = true;
      reconcileCommittedCycle(candidate);
    });
    // §5.10 / #41: a band or satellite switch, a poll or a refresh made while
    // the view-spend gate is up joins its hold instead of buying the gated view.
    if (WX.viewspend && typeof WX.viewspend.adopt === 'function') WX.viewspend.adopt(candidate);
    const ready = new Promise(resolve => {
      let done = false;
      let timer = null;
      let paused = false;
      const setPaused = next => {
        if (next === paused) return;
        paused = next;
        candidateHeld = next;
        renderStatus();
      };
      const onMap = () => !!WX.mapview.map && WX.mapview.map.hasLayer(candidate);
      const finish = timedOut => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (typeof candidate.off === 'function') candidate.off('load', loaded);
        setPaused(false);
        resolve(tileOutcome(stats, timedOut));
      };
      const loaded = () => { stats.settled = true; finish(false); };
      // Time held by the gate is not time the source had to answer, so it
      // does not count toward the wait; the full wait restarts on release.
      // Same rule as radar.js whenReady().
      const wait = () => {
        if (candidate.held && onMap()) {
          setPaused(true);
          timer = setTimeout(wait, HOLD_RECHECK_MS);
          return;
        }
        if (paused && onMap()) {
          setPaused(false);
          timer = setTimeout(wait, TILE_WAIT_MS);
          return;
        }
        finish(true);
      };
      candidate._wxCancelReady = () => finish(true);
      candidate.on('load', loaded);
      // Adopted before addTo(): the first look waits for the layer to be on the map.
      timer = setTimeout(wait, candidate.held ? HOLD_RECHECK_MS : TILE_WAIT_MS);
    });
    return { layer: candidate, ready: ready };
  }

  function loadOverlay(options) {
    const identity = [band, selectedSatellite(), WX.state.lat, WX.state.lon].join('|');
    if (activeFlight && activeFlight.key === identity) return activeFlight.promise;
    if (activeFlight || loading) cancelActiveLoad();
    const flight = { key: identity };
    const abandoned = new Promise(resolve => { flight.cancel = resolve; });
    activeFlight = flight;
    flight.promise = Promise.race([performLoad(options), abandoned]).finally(() => {
      if (activeFlight === flight) activeFlight = null;
    });
    return flight.promise;
  }

  async function performLoad(options) {
    options = options || {};
    if (!requested) return false;
    // A band/satellite change owns a newer transaction. Let the old request
    // finish harmlessly behind a generation check instead of dropping the
    // user's latest choice while its predecessor is still loading.
    if (!WX.hasLocation()) {
      requested = false;
      failure = 'Choose a location before turning on GOES.';
      renderSelection();
      return false;
    }
    if (WX.data.capHit && !options.explicit) {
      renderSelection();
      return false;
    }
    if (typeof L === 'undefined' || !source) {
      requested = false;
      failure = 'The map or GOES source adapter is unavailable.';
      renderSelection();
      return false;
    }
    const map = WX.mapview.ensure();
    if (!map) {
      requested = false;
      failure = 'The map could not be opened for this location.';
      renderSelection();
      return false;
    }

    const token = ++generation;
    const wantedBand = band;
    const wantedSatellite = selectedSatellite();
    const selected = config(wantedBand);
    loading = true;
    waiting = false;
    slowTimer = setTimeout(() => { if (token === generation && loading) { waiting = true; renderStatus(); } }, 8000);
    failure = '';
    renderSelection();

    let candidate = null;
    try {
      const nextMetadata = await source.latest(wantedBand, wantedSatellite,
        () => token === generation && requested && band === wantedBand && selectedSatellite() === wantedSatellite);
      if (token !== generation || !requested || band !== wantedBand ||
          selectedSatellite() !== wantedSatellite) return false;
      if (!nextMetadata || !Number.isFinite(nextMetadata.latest)) {
        throw new Error('no dated image is available');
      }
      const built = tileCandidate(source.tileUrl(wantedBand, wantedSatellite, nextMetadata.latest), selected);
      candidate = built.layer;
      pendingLayer = candidate;
      candidate.addTo(map);
      const outcome = await built.ready;
      if (token !== generation || !requested || WX.mapview.map !== map ||
          band !== wantedBand || selectedSatellite() !== wantedSatellite) {
        clearPendingLayer(candidate);
        removeLayer(candidate);
        return false;
      }
      if (!outcome.ok) {
        clearPendingLayer(candidate);
        removeLayer(candidate);
        candidate = null;
        throw new Error(outcome.timedOut ? 'visible tiles timed out' :
          'too few visible tiles loaded (' + outcome.successes + ' succeeded, ' + outcome.failures + ' failed)');
      }

      candidate.setOpacity(opacity());
      removeLayer(layer);
      layer = candidate;
      clearPendingLayer(candidate);
      candidate._wxAcceptedCycle = candidate._wxGoesTileStats.cycle;
      candidate = null;
      metadata = nextMetadata;
      epoch = nextMetadata.latest;
      displayedBand = wantedBand;
      displayedSatellite = wantedSatellite;
      displayedSatelliteOverride = satelliteOverride;
      tileHealth = outcome.partial
        ? { state: 'partial', successes: outcome.successes, failures: outcome.failures }
        : null;
      open = true;
      failure = '';
      startAgeTicker();
      WX.emit('goes', { open: true, band: displayedBand, satellite: displayedSatellite, epoch: epoch });
      return true;
    } catch (error) {
      if (candidate) {
        clearPendingLayer(candidate);
        removeLayer(candidate);
      }
      if (token !== generation || !requested) return false;
      if (layer) {
        // Keep the last verified overlay and put the controls back in step
        // with what is actually visible.
        band = displayedBand;
        satelliteOverride = displayedSatelliteOverride;
        WX.store.set('goesBand', band);
        if (satelliteOverride == null && typeof WX.store.del === 'function') WX.store.del('goesSat');
        else WX.store.set('goesSat', satelliteOverride);
        open = true;
        failure = 'Could not update GOES. The previous dated overlay remains visible.';
      } else {
        stopAgeTicker();
        tileHealth = null;
        open = false;
        requested = false;
        failure = 'Could not load GOES. No satellite image was added.';
      }
      failureDetail = error && error.message ? error.message : '';
      return false;
    } finally {
      if (token === generation) {
        loading = false;
        waiting = false;
        clearTimeout(slowTimer);
        slowTimer = null;
        renderSelection();
      }
    }
  }

  function hideOverlay() {
    cancelActiveLoad();
    requested = false;
    loading = false;
    cancelPendingLayer();
    stopAgeTicker();
    removeLayer(layer);
    layer = null;
    metadata = null;
    epoch = null;
    displayedBand = null;
    displayedSatellite = null;
    displayedSatelliteOverride = null;
    tileHealth = null;
    open = false;
    failure = '';
    renderSelection();
    WX.emit('goes', { open: false });
  }

  function setBand(next, enable) {
    if (next !== 'sat' && next !== 'satir') return false;
    if (band === next && (!enable || requested)) return true;
    band = next;
    WX.store.set('goesBand', band);
    if (enable && !requested) requested = true;
    renderSelection();
    if (requested) return loadOverlay({ explicit: true });
    return true;
  }

  function setOpacity() {
    const value = parseInt($('goesOpacityRange').value, 10);
    WX.store.set('goesOpacity', value);
    $('goesOpacityValue').textContent = value + '%';
    if (layer) layer.setOpacity(value / 100);
  }

  WX.goes = {
    get open() { return open; },
    get requested() { return requested; },
    get loading() { return loading; },
    shortLabel: shortLabel,
    estimate: estimatedCost,
    show() { requested = true; failure = ''; renderSelection(); return loadOverlay({ explicit: true }); },
    hide: hideOverlay,
    toggle() { return requested ? hideOverlay() : this.show(); },
    refresh() { requested = true; return loadOverlay({ explicit: true }); },
    cancel() {
      if (!loading) return;
      cancelActiveLoad();
      requested = open;
      failureDetail = '';
      failure = open ? 'Satellite update cancelled. The previous dated overlay remains visible.' : 'Satellite load cancelled. No image was added.';
      renderSelection();
      const button = $('goesRefreshBtn');
      if (button && typeof button.focus === 'function') button.focus();
    },
    setBand(key, enable) { return setBand(key, enable === true); },
    summary() {
      if (!open || epoch == null) return null;
      const shown = displayedStatus();
      return shown ? shown.compact + (failure ? ' Failed refresh: ' + failure +
        (failureDetail ? ' (' + failureDetail + ')' : '') : '') +
        (loading ? ' Update pending; previous dated imagery retained.' : '') : null;
    },

    initUI() {
      band = WX.store.pick('goesBand', ['sat', 'satir'], 'satir');
      satelliteOverride = WX.store.pick('goesSat', ['east', 'west'], null);
      $('goesOpacityRange').value = String(WX.store.int('goesOpacity', 15, 80, 45));

      $('goesOverlayToggle').onchange = event => {
        if (event.target.checked) WX.goes.show(); else hideOverlay();
      };
      $('prodSatBtn').onclick = () => setBand('sat', false);
      $('prodSatIrBtn').onclick = () => setBand('satir', false);
      $('goesSelect').onchange = event => {
        satelliteOverride = ['east', 'west'].includes(event.target.value) ? event.target.value : null;
        if (satelliteOverride == null) WX.store.del('goesSat');
        else WX.store.set('goesSat', satelliteOverride);
        if (requested) loadOverlay({ explicit: true }); else renderSelection();
      };
      $('goesOpacityRange').oninput = setOpacity;
      $('goesRefreshBtn').onclick = () => WX.goes.refresh();
      if ($('goesCancelBtn')) $('goesCancelBtn').onclick = () => WX.goes.cancel();

      WX.on('location', () => {
        if (!requested) { renderSelection(); return; }
        if (loading) {
          cancelActiveLoad();
          if (!WX.data.capHit) loadOverlay({ explicit: false });
          else renderSelection();
          return;
        }
        if (!satelliteOverride && displayedSatellite && displayedSatellite !== selectedSatellite()) {
          if (WX.data.capHit) {
            removeLayer(layer);
            layer = null;
            stopAgeTicker();
            tileHealth = null;
            open = false;
            epoch = null;
            metadata = null;
            displayedBand = null;
            displayedSatellite = null;
            displayedSatelliteOverride = null;
            failureDetail = '';
            failure = 'The preferred satellite changed for this location. Reload is waiting for room below the data cap.';
            renderSelection();
          } else loadOverlay({ explicit: false });
        } else renderSelection();
      });
      WX.on('timezone', renderSelection);
      WX.on('map:viewsettled', renderStatus);

      // §5.10 / #30. GOES had no `map:viewchange` listener at all, so a zoom-out
      // refilled the committed overlay on the gesture itself — 625 KB at z7,
      // measured in #15. viewspend.js holds the tiles and quotes the combined
      // price; this only reports what GOES would add and which layer spends.
      if (WX.viewspend && WX.viewspend.register) {
        WX.viewspend.register({
          key: 'goes',
          label: 'satellite clouds',
          quote() {
            // #57: a first load or refresh still fetching its candidate is
            // spending on this view too, so it is priced while it loads.
            if (!(open && layer) && !(requested && loading && pendingLayer)) return null;
            const selected = config();
            const tiles = tilesForView(selected.nativeZoom);
            const mean = typeof WX.tileMeanBytes === 'function'
              ? WX.tileMeanBytes('gibs') : selected.tileBytes;
            return { expected: tiles * mean, ceiling: estimatedCost().bytes };
          },
          // #57: the pending candidate is on the map and requesting tiles before it
          // commits, so a gesture during a GOES open or refresh must hold it too.
          targets() { return [layer, pendingLayer].filter(Boolean); },
          onHoldChange() { renderStatus(); }
        });
      }
      WX.on('tiles:measured', renderSelection);
      WX.on('data:cap', renderSelection);
      WX.on('data:uncap', () => {
        if (requested && !open) loadOverlay({ explicit: false }); else renderSelection();
      });
      WX.on('map', state => { if (!state.open && requested) hideOverlay(); });
      window.addEventListener('resize', renderStatus);

      renderSelection();
    }
  };

})(window.WX);
