/* ui.js — desktop shell: side panel, keyboard shortcuts, the situation
   summary, the data-cap response, offline shell registration, and boot order.
   Loaded last: every module's initUI() is called from here. */

(function (WX) {
  'use strict';

  const $ = WX.$;

  /* ---------- side panel ---------- */
  function toggleSidebar() {
    const collapsed = document.body.classList.toggle('no-sidebar');
    $('sidebarBtn').setAttribute('aria-expanded', String(!collapsed));
    WX.store.set('sidebarCollapsed', collapsed);
    // The map owns the width the panel gives up, so Leaflet needs telling.
    WX.mapview.invalidate(30);
    WX.radar.renderCosts();
  }

  /* ---------- map layers popover ---------- */
  function setLayersMenu(open, returnFocus) {
    const menu = $('layersMenu');
    const button = $('layersMenuBtn');
    const control = $('layersControl');
    if (!menu || !button) return false;
    const wasOpen = !menu.hidden;
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(!!open));
    if (control && control.classList) control.classList.toggle('open', !!open);
    if (open) {
      const close = $('layersMenuCloseBtn');
      if (close && typeof close.focus === 'function') close.focus();
    } else if (wasOpen && returnFocus && typeof button.focus === 'function') {
      button.focus();
    }
    return wasOpen;
  }

  function closeLayersMenu(returnFocus) {
    const menu = $('layersMenu');
    if (!menu || menu.hidden) return false;
    setLayersMenu(false, returnFocus);
    return true;
  }

  function initLayersMenu() {
    const menu = $('layersMenu');
    const button = $('layersMenuBtn');
    const close = $('layersMenuCloseBtn');
    const control = $('layersControl');
    if (!menu || !button) return;
    setLayersMenu(false, false);
    button.onclick = () => setLayersMenu(menu.hidden, false);
    if (close) close.onclick = () => closeLayersMenu(true);
    document.addEventListener('pointerdown', e => {
      if (menu.hidden || !control || typeof control.contains !== 'function') return;
      if (!control.contains(e.target)) closeLayersMenu(false);
    });
    WX.on('map', state => { if (!state || !state.open) closeLayersMenu(false); });
    // A control that hides itself (Retry radar) drops focus to <body>; keep it
    // inside the popover so the keyboard user is not stranded.
    if (menu.addEventListener) {
      menu.tabIndex = -1;
      menu.addEventListener('focusout', e => {
        if (e.relatedTarget) return;
        setTimeout(() => {
          const a = document.activeElement;
          if (!menu.hidden && (!a || a === document.body) && menu.focus) menu.focus();
        }, 0);
      });
    }
  }

  // #60: with #map focused the arrows pan instead of stepping radar frames.
  function mapFocused(e) { return !!(e && e.target && e.target.id === 'map'); }
  function panMap(k) {
    const map = WX.mapview && WX.mapview.map;
    if (!map || !map.panBy) return;
    const r = map.getContainer().getBoundingClientRect();
    const dx = r.width / 4, dy = r.height / 4;
    map.panBy({ ArrowLeft: [-dx, 0], ArrowRight: [dx, 0], ArrowUp: [0, -dy], ArrowDown: [0, dy] }[k]);
  }

  // Escape for the Layers popover wherever focus is, unless something else
  // owns this Escape (dialog, pin picking, measure/motion, a text field).
  function layersMenuOwnsEscape(e) {
    if (typeof document.querySelector === 'function' && document.querySelector('dialog[open]')) return false;
    if (WX.location.picking || WX.mapview.measuring || WX.radar.measuring) return false;
    const t = e && e.target, menu = $('layersMenu');
    const text = t && (t.tagName === 'TEXTAREA' || t.isContentEditable ||
      (t.tagName === 'INPUT' && /^(text|search|number|email|url|tel|password)?$/.test(t.type || '')));
    return !(text && !(menu && menu.contains && menu.contains(t)));
  }

  /* ---------- transient status ---------- */
  let toastTimer = null, toastShowTimer = null;
  WX.toast = function (text) {
    // The node stays rendered (only faded out) so its live region is in the
    // accessibility tree when the text changes; the text is set after a tick.
    const el = $('toast');
    clearTimeout(toastTimer);
    clearTimeout(toastShowTimer);
    el.textContent = '';
    toastShowTimer = setTimeout(() => {
      el.textContent = text;
      el.classList.remove('toast-off');
    }, 30);
    toastTimer = setTimeout(() => {
      el.classList.add('toast-off');
      el.textContent = '';
    }, 3200);
  };

  /* ---------- the situation summary ----------
     The thing you send to someone else who is on the bad connection: what is
     happening here, in text, costing nothing. */
  function situationSummary() {
    // Every time in this text reads as 24-hour "1430 Hours"; the on-screen
    // clocks keep the reader's locale format.
    return WX.withHoursClock(buildSummary);
  }

  // The station report leads: who measured it, how high they stand, and what
  // they read. Supplied by WX.conditions.report(), already in current units.
  function stationReport() {
    const r = WX.conditions.report ? WX.conditions.report() : null;
    if (!r) return [];
    const lines = ['STATION REPORT',
      'Station: ' + (r.stationName ? r.stationName + ' (' + r.station + ')' : r.station) +
        (r.city ? ' · ' + r.city : '')];
    if (r.elevation) lines.push('Elevation: ' + r.elevation);
    lines.push('Observed: ' + (r.observed ? r.observed + ' — ' : '') + r.age);
    r.readings.forEach(row => lines.push(row.label + ': ' + row.value));
    lines.push('');
    return lines;
  }

  function buildSummary() {
    const lines = [];
    const where = WX.location.name ||
      (WX.hasLocation() ? WX.state.lat.toFixed(3) + ', ' + WX.state.lon.toFixed(3) : 'no location set');
    lines.push('WX-SCOPE — ' + where);
    if (WX.hasLocation() && WX.location.name) {
      lines.push(WX.state.lat.toFixed(4) + ', ' + WX.state.lon.toFixed(4));
    }
    lines.push('as of ' + WX.stampOf(new Date()));
    const zone = WX.zoneNote();
    if (zone) lines.push('(' + zone + ')');
    lines.push('');

    lines.push.apply(lines, stationReport());
    const cond = WX.conditions.report ? null : WX.conditions.summary();
    if (cond) lines.push('Now: ' + cond);
    const radar = WX.radar.summary();
    const goes = WX.goes && WX.goes.summary ? WX.goes.summary() : null;
    if (radar) lines.push('Radar: ' + radar);
    if (goes) lines.push('GOES: ' + goes);
    if (cond || radar || goes) lines.push('');

    lines.push.apply(lines, WX.alerts.summary());
    return lines.join('\n');
  }

  WX.test = WX.test || {};
  WX.test.situationSummary = situationSummary;

  let summaryReturnFocus = null;
  let summaryGeneration = 0;
  function closeSummary() {
    const dialog = $('summaryDialog');
    if (!dialog || !dialog.open) return false;
    summaryGeneration++;
    dialog.close();
    if (summaryReturnFocus && summaryReturnFocus.isConnected && summaryReturnFocus.focus) summaryReturnFocus.focus();
    else if ($('summaryBtn').focus) $('summaryBtn').focus();
    return true;
  }
  function copySummary() {
    const dialog = $('summaryDialog');
    if (!dialog) return;
    summaryReturnFocus = document.activeElement;
    summaryGeneration++;
    $('summaryCopyBtn').disabled = false;
    $('summaryText').value = situationSummary();
    $('summaryStatus').textContent = 'No download needed.';
    if (!dialog.open) dialog.showModal();
    if ($('summaryText').focus) $('summaryText').focus();
  }
  async function writeSummaryClipboard() {
    const control = $('summaryCopyBtn');
    const generation = summaryGeneration;
    control.disabled = true;
    try {
      const value = $('summaryText').value;
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
      } else {
        $('summaryText').focus();
        $('summaryText').select();
        if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
      }
      if (generation === summaryGeneration) $('summaryStatus').textContent = 'Summary copied.';
    } catch (_) {
      if (generation !== summaryGeneration) return;
      $('summaryStatus').textContent = 'Clipboard refused. Press Ctrl+C or use Save text.';
      $('summaryText').focus();
      $('summaryText').select();
    } finally { if (generation === summaryGeneration) control.disabled = false; }
  }

  let locationReturnFocus = null;
  function openLocation() {
    locationReturnFocus = document.activeElement;
    document.body.classList.remove('no-sidebar');
    $('sidebarBtn').setAttribute('aria-expanded', 'true');
    $('panelLocation').open = true;
    if ($('locationCancelBtn')) $('locationCancelBtn').hidden = false;
    if ($('panelLocation').scrollIntoView) $('panelLocation').scrollIntoView({block:'nearest'});
    const target = !$('searchIn').disabled ? $('searchIn') : $('latIn');
    if (target.focus) target.focus();
    WX.mapview.invalidate(30);
  }
  function closeLocation() {
    if (WX.location.cancelChange) WX.location.cancelChange();
    else {
      if (WX.location.cancelSearch) WX.location.cancelSearch();
      if (WX.location.cancelPicking) WX.location.cancelPicking();
    }
    if ($('locationCancelBtn')) $('locationCancelBtn').hidden = true;
    if (WX.hasLocation()) {
      $('latIn').value = WX.state.lat.toFixed(4);
      $('lonIn').value = WX.state.lon.toFixed(4);
    }
    if (locationReturnFocus && locationReturnFocus.isConnected && locationReturnFocus.focus) locationReturnFocus.focus();
    else if ($('changeLocationBtn').focus) $('changeLocationBtn').focus();
  }
  function renderStart() {
    const has = WX.hasLocation();
    const start = $('weatherStart');
    if (!start) return;
    const checked = WX.alerts.everChecked || WX.radar.open || (WX.goes && WX.goes.open) || !!WX.conditions.summary();
    const focused = typeof start.contains === 'function' && start.contains(document.activeElement);
    start.hidden = !has || (checked && !focused);
    $('weatherStartLabel').textContent = (checked ? 'Weather for ' : 'Weather not checked for ') +
      (WX.location.name || 'this place');
    if ($('layerStatusStrip')) $('layerStatusStrip').hidden = !has;
    if ($('startAlertsBtn')) {
      $('startAlertsBtn').disabled = !has || $('alertsCheckBtn').disabled;
      $('startAlertsBtn').textContent = $('alertsCheckBtn').textContent || 'Check alerts · ' + (WX.alerts.cost || 'see Alerts');
    }
    if ($('startRadarBtn')) $('startRadarBtn').disabled = !has;
  }
  // The collapsed "Alert settings" summary belongs to alerts.js, which knows
  // whether a requested poll is really paused and which interval is in force.
  function renderSettings() {
    const enabled = $('autoToggle').checked;
    $('adaptToggle').disabled = !enabled;
    $('autoInterval').disabled = !enabled;
    $('adaptToggle').title = enabled ? '' : 'Enable automatic alert checking to use this setting.';
  }

  /* The budget panel names only work that the cap is actually holding back.
     A generic list claimed alert and radar polling were paused even when
     neither had been switched on. */
  let lastBudget = null;
  function listText(items) {
    return items.length < 2 ? items.join('') :
      items.slice(0, -1).join(', ') + ' and ' + items[items.length - 1];
  }
  function pausedWork() {
    const items = [];
    if ($('autoToggle').checked) items.push('automatic alert checks');
    if ($('condWithAlerts') && $('condWithAlerts').checked) items.push('alert-linked conditions refreshes');
    if (WX.radar.open && $('radarAutoToggle').checked) items.push('automatic radar refresh');
    if (WX.radar.hasLoop) items.push('loop playback of uncached frames');
    if (WX.goes && WX.goes.requested) items.push('automatic satellite reloads');
    if (WX.mapview.map && WX.mapview.basemapEnabled !== false) items.push('automatic street-map loads');
    if ($('labelsToggle') && $('labelsToggle').checked) items.push('town names');
    return items;
  }
  function renderBudget(info) {
    if (info) lastBudget = info;
    info = lastBudget;
    if (!info) return;
    if ($('budgetRemaining')) $('budgetRemaining').textContent = info.capBytes
      ? WX.fmtBytes(Math.max(0, info.capBytes - info.usedBytes)) + ' left ' + (info.scope === 'today' ? 'today' : 'this session')
      : 'No data cap';
    if (!$('budgetPaused')) return;
    if (info.capHit) {
      const items = pausedWork();
      const paused = items.length ? 'Paused: ' + listText(items) + '. ' : 'No automatic work was running. ';
      $('budgetPaused').textContent = paused + 'Priced manual refreshes remain available.';
    } else {
      $('budgetPaused').textContent = info.reservedBytes
        ? WX.fmtBytes(info.reservedBytes) + ' temporarily reserved for the offline copy.' : '';
    }
  }
  WX.ui = { openLocation: openLocation, closeLocation: closeLocation,
    openLayers() { setLayersMenu(true, false); } };


  /* ---------- keyboard ----------
     This is a desktop app; the shortcuts are the interface as much as the
     buttons are. One table drives both the dispatch below and the help dialog,
     because the two were maintained separately in two files and drifting apart
     was only a matter of time.

     `phase` says where in the handler an entry is allowed to fire:
       escape — before the modal check, because it closes the modal
       raw    — before the modifier and focus guards (F5 must work anywhere)
       (none) — the normal case: no modifiers, focus not in a text field */
  const SHORTCUTS = [
    { keys: ['R'], label: 'show / hide radar', test: k => k === 'r' || k === 'R',
      run: () => WX.radar.toggle() },
    { keys: ['1', '2', '3'], label: 'radar: composite / single-site / velocity',
      test: k => k === '1' || k === '2' || k === '3',
      run: k => WX.radar.setProduct({ '1': 'refl', '2': 'site', '3': 'vel' }[k]) },
    { keys: ['4', '5'], label: 'show satellite clouds (GOES): visible / infrared',
      test: k => k === '4' || k === '5',
      run: k => {
        const selected = { '4': 'sat', '5': 'satir' }[k];
        if (WX.goes) WX.goes.setBand(selected, true);
        else WX.radar.setProduct(selected);
      } },
    { keys: ['↑', '↓', '←', '→'], label: 'with the map focused: pan the map',
      test: (k, e) => k.startsWith('Arrow') && mapFocused(e),
      run: panMap, prevent: true, repeatable: true },
    { keys: ['←', '→'], label: 'step history frame', test: k => k === 'ArrowLeft' || k === 'ArrowRight',
      run: k => WX.radar.stepFrame(k === 'ArrowLeft' ? -1 : 1), prevent: true, repeatable: true },
    { keys: ['Space'], label: 'play / pause the loop', test: k => k === ' ',
      run: () => WX.radar.togglePlay(), prevent: true },
    { keys: ['+', '−'], label: 'zoom', test: k => k === '+' || k === '=' || k === '-' || k === '_',
      run: k => WX.mapview.zoomBy(k === '+' || k === '=' ? 1 : -1), repeatable: true },
    { keys: ['C'], label: 'recentre on your location', test: k => k === 'c' || k === 'C',
      run: () => WX.mapview.recenter() },
    { keys: ['M'], label: 'measure storm motion', test: k => k === 'm' || k === 'M',
      run: () => WX.radar.toggleMotion() },
    { keys: ['D'], label: 'measure distance / area on the map', test: k => k === 'd' || k === 'D',
      run: () => WX.mapview.toggleMeasure() },
    { keys: ['Enter'], label: 'while measuring: close the polygon and show area',
      test: k => k === 'Enter' && WX.mapview.measuring,
      run: () => WX.mapview.measureClose(), prevent: true },
    { keys: ['Backspace'], label: 'while measuring: undo the last point',
      test: k => k === 'Backspace' && WX.mapview.measuring,
      run: () => WX.mapview.measureUndo(), prevent: true },
    { keys: ['P'], label: 'pick a location on the map', test: k => k === 'p' || k === 'P',
      run: () => WX.location.togglePicking() },
    { keys: ['A'], label: 'check alerts now', test: k => k === 'a' || k === 'A',
      run: () => WX.alerts.load() },
    { keys: ['W'], label: 'refresh conditions', test: k => k === 'w' || k === 'W',
      run: () => WX.conditions.refresh() },
    { keys: ['L'], label: 'toggle town names', test: k => k === 'l' || k === 'L',
      run: () => WX.mapview.setLabelsEnabled(!$('labelsToggle').checked) },
    { keys: ['S'], label: 'preview a situation summary', test: k => k === 's' || k === 'S',
      run: copySummary },
    { keys: ['['], label: 'toggle side panel', test: k => k === '[', run: toggleSidebar },
    { keys: ['?'], label: 'this list', test: k => k === '?', run: () => $('helpDialog').showModal() },
    { keys: ['F5'], label: 'refresh visible weather layers', phase: 'raw', test: (k, e) => k === 'F5' && !e.ctrlKey,
      // Refresh only the weather layers that are actually visible; the street
      // map and shell do not need a full-page reload.
      run: () => {
        if (WX.radar.open) WX.radar.refreshFrame();
        if (WX.goes && WX.goes.open) WX.goes.refresh();
      },
      prevent: () => WX.radar.open || !!(WX.goes && WX.goes.open) },
    { keys: ['Esc'], label: 'close this, or cancel picking / measuring', phase: 'escape',
      test: k => k === 'Escape', prevent: true,
      run: (k, e) => {
        if (layersMenuOwnsEscape(e) && closeLayersMenu(true)) return;
        // Native dialogs own their innermost interaction; preventDefault is
        // essential so this same Escape cannot also dismiss the dialog beneath.
        if (closeSummary()) return;
        if (WX.location.closeSavedDialog && WX.location.closeSavedDialog()) return;
        if (WX.alerts.closeWatchDetails && WX.alerts.closeWatchDetails()) return;
        if ($('helpDialog').open) { $('helpDialog').close(); if ($('helpBtn').focus) $('helpBtn').focus(); return; }
        if (WX.conditions.closeDetail && WX.conditions.closeDetail()) return;
        if (closeLayersMenu(true)) return;
        if (WX.location.closeResults()) return;
        if (WX.location.picking) { WX.location.cancelPicking(); return; }
        if (WX.mapview.measuring) { WX.mapview.cancelMeasure(); return; }
        WX.radar.cancelMotion();
      } }
  ];

  function fire(entry, e) {
    // Auto-repeat is useful for continuous navigation, but every other
    // shortcut is an edge-triggered action. Still suppress the browser's
    // default for an ignored repeat (notably F5 and Space).
    if (e.repeat && !entry.repeatable) {
      const repeatedPrevent = typeof entry.prevent === 'function' ? entry.prevent() : entry.prevent;
      if (repeatedPrevent) e.preventDefault();
      return;
    }
    entry.run(e.key, e);
    const prevent = typeof entry.prevent === 'function' ? entry.prevent() : entry.prevent;
    if (prevent) e.preventDefault();
  }

  function onKeydown(e) {
    if (e.key === 'Escape') {
      const esc = SHORTCUTS.find(s => s.phase === 'escape');
      if (esc) fire(esc, e);
      return;
    }
    // F5 owns its lightweight refresh contract even while a dialog is open.
    const raw = SHORTCUTS.find(s => s.phase === 'raw' && s.test(e.key, e));
    if (raw) { fire(raw, e); return; }
    if (['helpDialog','summaryDialog','savedDialog','watchDetailDialog'].some(id => $(id) && $(id).open)) return;

    if (e.ctrlKey || e.metaKey || e.altKey) return;

    const tag = e.target && e.target.tagName;
    // Text fields and selects own every key. Buttons and <summary> only own the
    // two that activate them — otherwise clicking "check" would silently steal
    // Space from the radar loop for the rest of the session.
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if ((tag === 'BUTTON' || tag === 'SUMMARY' || tag === 'A') &&
        (e.key === ' ' || e.key === 'Enter')) return;

    const hit = SHORTCUTS.find(s => !s.phase && s.test(e.key, e));
    if (hit) fire(hit, e);
  }

  function renderHelp() {
    $('keysBody').innerHTML = SHORTCUTS.map(s =>
      '<tr><td>' + s.keys.map(k => '<kbd>' + WX.escapeHtml(k) + '</kbd>').join(' ') +
      '</td><td>' + WX.escapeHtml(s.label) + '</td></tr>').join('');
  }

  /* ---------- data cap ---------- */
  const CAP_NOTE_IDLE = 'Auto-polling stops at the cap; manual still works.';
  let pausedByCap = null;

  function onCapReached(info) {
    // Remember what was actually running, so coming back under the cap can put
    // exactly that back — the note promises resumption, so it has to happen.
    pausedByCap = {
      alerts: $('autoToggle').checked,
      radar: $('radarAutoToggle').checked
    };
    WX.alerts.stopPolling({ preserveIntent: true });
    WX.radar.stopPolling({ preserveIntent: true });
    $('capNote').className = 'note alarm';
    $('capNote').textContent = 'Cap of ' + info.capMB + ' MB ' +
      (info.scope === 'today' ? 'for today' : 'for this session') +
      ' reached — auto-polling stopped. Manual actions still work. ' +
      (info.scope === 'today'
        ? 'It clears at midnight, or raise the cap and any polling you had on starts again.'
        : 'Reset the counter or raise the cap and any polling you had on starts again.');
    announceCap($('capNote').textContent);
    reconcileOfflineControl();
  }

  // The capNote lives inside a closed <details>, which is not rendered and so
  // not announced; this always-rendered sr-only node carries the news.
  function announceCap(text) {
    const el = $('capAnnounce');
    if (!el) return;
    el.textContent = '';
    setTimeout(() => { el.textContent = text; }, 30);
  }

  function onCapCleared() {
    announceCap('Data cap cleared. Automatic checks can run again.');
    $('capNote').className = 'note';
    $('capNote').textContent = CAP_NOTE_IDLE;
    initServiceWorker();
    reconcileOfflineControl();
    if (!pausedByCap) return;
    // Claim only what actually restarted: radar polling declines to resume when
    // the radar has since been unloaded, and saying otherwise is a small lie in
    // the one panel that exists to be trusted about spending.
    const resumed = [];
    if (pausedByCap.alerts && $('autoToggle').checked && WX.alerts.resumePolling()) resumed.push('alerts');
    if (pausedByCap.radar && $('radarAutoToggle').checked && WX.radar.resumePolling()) resumed.push('radar');
    pausedByCap = null;
    if (resumed.length) {
      $('capNote').textContent = 'Back under the cap — ' + resumed.join(' and ') +
        ' polling resumed. ' + CAP_NOTE_IDLE;
    }
  }

  /* ---------- offline shell ----------
     Worker fetches are invisible to Resource Timing, so this cautious amount
     is reserved before the explicit download is authorized. The previous
     figure left 2.4 percent of unchecked headroom over the real shell, so an
     ordinary vendor or icon update could have made the preflight understate
     the project's own declared conservative size without failing any test.

     The basis is the sum of the *distinct* sources named by `SHELL` in sw.js —
     distinct because './' and 'index.html' are now fetched once and published
     under both keys — with an explicit safety margin on top.
     `tests/shell-budget.test.js` measures the files on disk against this
     constant and fails if the margin is gone; it reports the measured total
     and the remaining headroom either way. Keep the two in step.

     Raised from 2 MB when the interface was restyled. That is worth recording,
     because the old figure had been sized so tightly to the shell that the
     margin was down to about three kilobytes — a state in which any ordinary
     edit to the CSS or the markup fails the build rather than the design.
     A reservation that cannot absorb a stylesheet is not a safety margin, it
     is a tripwire. This one quotes roughly a third above the real shell, and
     the overstatement is deliberate in the same direction as before: a
     worker's own fetches never reach the meter, so the number charged against
     your cap has to be the cautious one. */
  const OFFLINE_SHELL_MARGIN = 0.1;
  const OFFLINE_SHELL_BYTES = 2560 * 1024;
  const OFFLINE_SHELL_LABEL = '~2.5 MB';
  let serviceWorkerStarted = false;
  let serviceWorkerRegistration = null;
  let watchedRegistration = null;
  let offlineStatus = { complete: false, installing: false, version: null, operationId: null };
  let offlineInstallPromise = null;
  let workerGeneration = 0;
  let updateCandidate = null;
  let updateControlled = false;
  let serviceWorkerEventsStarted = false;
  let lastController = null;
  let legacyReservationBlocked = false;
  let legacyUpdateRequested = false;
  let serviceWorkerRegistrationFailed = false;
  const OFFLINE_RESERVATION_KEY = 'offlineShellReservationV1';

  function askWorker(worker, type, payload, timeoutMs) {
    return new Promise(resolve => {
      if (!worker || typeof MessageChannel === 'undefined') { resolve({ complete: false }); return; }
      const channel = new MessageChannel();
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value || { complete: false });
      };
      const timer = timeoutMs === 0 ? null : setTimeout(() => finish({ complete: false, timeout: true }),
        Number.isFinite(timeoutMs) ? timeoutMs : 30000);
      channel.port1.onmessage = e => finish(e.data);
      try {
        worker.postMessage(Object.assign({ type: type }, payload || {}), [channel.port2]);
      } catch (e) { finish({ complete: false, error: e.message }); }
    });
  }

  function verifyOfflineShell(worker) {
    const saved = readOfflineReservation();
    return askWorker(worker, 'VERIFY_SHELL', saved ? {
      operationId: saved.operationId, operationVersion: saved.version,
      accounting: saved.accounting
    } : null).then(data => {
      if (data && data.receipt) data.accountingSaved = WX.data.reconcileShell(data.receipt);
      return Object.assign({
      complete: false, installing: false, protocol: 0, version: null, operationId: null
    }, data || {});
    });
  }

  function readOfflineReservation() {
    const value = WX.store.get(OFFLINE_RESERVATION_KEY, null);
    const valid = value && typeof value === 'object' && !Array.isArray(value) &&
      typeof value.version === 'string' && value.version.length > 0 && value.version.length <= 2048 &&
      typeof value.operationId === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(value.operationId) &&
      Number.isFinite(value.reservedAt) && value.reservedAt > 0 &&
      value.reservedAt <= Date.now() + 5 * 60 * 1000 &&
      (value.accounting === 1 || Date.now() - value.reservedAt <= 24 * 60 * 60 * 1000);
    if (valid) return value;
    if (value !== null) WX.store.del(OFFLINE_RESERVATION_KEY);
    return null;
  }

  function operationId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' +
      Math.random().toString(36).slice(2);
  }

  function offlineShellFitsBudget() {
    if (!WX.data.cap) return true;
    const used = WX.data.capScope === 'today' ? WX.data.todayBytes : WX.data.totalBytes;
    return !WX.data.capHit && used + OFFLINE_SHELL_BYTES <= WX.data.cap * 1048576;
  }

  function offlineReceiptUnresolved(status) {
    const saved = readOfflineReservation();
    return saved && saved.accounting === 1 && !(status && status.receipt &&
      status.receipt.settled === true && status.accountingSaved !== false);
  }

  function reconcileOfflineControl(status) {
    const btn = $('offlineBtn');
    if (!btn) return;
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') {
      btn.hidden = true;
      btn.disabled = false;
      $('offlineTag').hidden = true;
      return;
    }
    if (status) offlineStatus = Object.assign({}, offlineStatus, status);
    if (!offlineInstallPromise && !offlineStatus.installing && offlineReceiptUnresolved(offlineStatus)) {
      btn.hidden = false;
      btn.disabled = false;
      btn.textContent = 'Retry offline accounting';
      btn.onclick = () => refreshOfflineStatus(serviceWorkerRegistration);
      return;
    }
    if (offlineStatus.complete) {
      $('offlineTag').hidden = false;
      btn.hidden = true;
      btn.disabled = false;
      WX.store.del(OFFLINE_RESERVATION_KEY);
      return;
    }
    $('offlineTag').hidden = true;
    btn.hidden = false;
    if (offlineInstallPromise || offlineStatus.installing) {
      btn.disabled = true;
      btn.textContent = 'Saving offline copy…';
      return;
    }
    if (WX.data.capHit) {
      btn.disabled = true;
      btn.textContent = 'Offline copy paused by data cap';
      return;
    }
    if (legacyReservationBlocked) {
      btn.disabled = true;
      btn.textContent = 'Waiting for offline worker update…';
      return;
    }
    if (serviceWorkerRegistrationFailed &&
        (!serviceWorkerRegistration || !serviceWorkerRegistration.active)) {
      btn.disabled = false;
      btn.textContent = 'Retry offline setup';
      btn.onclick = () => initServiceWorker(true);
      return;
    }
    if (!serviceWorkerRegistration || !serviceWorkerRegistration.active) {
      btn.disabled = true;
      btn.textContent = 'Preparing offline copy…';
      return;
    }
    btn.disabled = false;
    btn.textContent = 'Save offline copy (' + OFFLINE_SHELL_LABEL + ')';
    btn.onclick = () => saveOfflineShell(serviceWorkerRegistration);
  }

  /* The worker owns the download, so the page must not invent a failure while
     that operation is still running: abandoning a live install is exactly what
     makes a retry ambiguous about who already paid for the bytes. But a worker
     terminated mid-flight — or a port message that never arrives — answers
     nothing at all, and the control then stays disabled at "saving offline
     copy…" until the user reloads. So the page re-asks the worker instead of
     timing out. Still installing this operation means keep waiting; anything
     else means no install is running and the control can be released. */
  const INSTALL_WATCH_MS = 30000;

  function requestShellInstall(worker, requestedOperation) {
    return new Promise(resolve => {
      if (!worker || typeof MessageChannel === 'undefined') { resolve({ complete: false }); return; }
      const channel = new MessageChannel();
      const operation = requestedOperation || operationId();
      let settled = false;
      let watchdog = null;
      const finish = value => {
        if (settled) return;
        settled = true;
        if (watchdog !== null) { clearTimeout(watchdog); watchdog = null; }
        resolve(value || { complete: false });
      };
      const watch = () => {
        watchdog = setTimeout(() => {
          watchdog = null;
          if (settled) return;
          verifyOfflineShell(worker).then(status => {
            if (settled) return;
            if (status.complete) { finish(status); return; }
            // An older worker reports no operation id; joining its unnamed
            // install is still better than declaring it dead.
            if (status.installing && (!status.operationId || status.operationId === operation)) {
              watch();
              return;
            }
            finish({ complete: false, stranded: true, version: status.version,
              operationId: operation });
          }, () => { if (!settled) watch(); });
        }, INSTALL_WATCH_MS);
      };
      channel.port1.onmessage = e => {
        const data = e.data || {};
        if (data.receipt) data.accountingSaved = WX.data.reconcileShell(data.receipt);
        if (data.state === 'progress') return;
        if (data.state === 'reserve') {
          const saved = readOfflineReservation();
          const alreadyReserved = saved && saved.version === data.version &&
            saved.operationId === data.operationId;
          if (!alreadyReserved && !offlineShellFitsBudget()) {
            channel.port1.postMessage({ type: 'RESERVATION_DECLINED', operationId: data.operationId });
            finish({ complete: false, budget: true, version: data.version,
              operationId: data.operationId });
            return;
          }
          if (!alreadyReserved) {
            // The worker waits for this reservation confirmation before its
            // first fetch. Retries and peer tabs join the same operation id.
            const savedReservation = WX.store.set(OFFLINE_RESERVATION_KEY, {
              version: data.version, operationId: data.operationId, reservedAt: Date.now(),
              accounting: data.accounting
            });
            const accounted = savedReservation && (data.accounting === 1
              ? WX.data.reserveShell(data.operationId, data.version, OFFLINE_SHELL_BYTES)
              : (WX.addData(OFFLINE_SHELL_BYTES, 'shell', location.href, true), true));
            if (!accounted) {
              WX.store.del(OFFLINE_RESERVATION_KEY);
              channel.port1.postMessage({ type: 'RESERVATION_DECLINED', operationId: data.operationId });
              finish({ complete: false, storage: true, version: data.version, operationId: data.operationId });
              return;
            }
          }
          channel.port1.postMessage({ type: 'RESERVATION_CONFIRMED', operationId: data.operationId });
          return;
        }
        if (data.state === 'joined') {
          offlineStatus = Object.assign({}, offlineStatus, {
            installing: true, version: data.version, operationId: data.operationId
          });
          reconcileOfflineControl();
          return;
        }
        finish(data);
      };
      try {
        worker.postMessage({ type: 'CACHE_SHELL', operationId: operation }, [channel.port2]);
        watch();
      } catch (e) { finish({ complete: false, error: e.message }); }
    });
  }

  async function saveOfflineShell(reg, knownStatus) {
    if (offlineInstallPromise) return offlineInstallPromise;
    const worker = reg && reg.active;
    if (!worker || (WX.data.capHit && !(knownStatus && knownStatus.installing))) {
      reconcileOfflineControl(); return;
    }
    const generation = workerGeneration;
    offlineInstallPromise = (async () => {
      let status = knownStatus || await verifyOfflineShell(worker);
      if (!status.installing && offlineReceiptUnresolved(status)) {
        return Object.assign({}, status, { accountingPending: true });
      }
      if (status.complete) return status;
      let saved = readOfflineReservation();
      const savedIsActive = saved && status.protocol === 2 && status.installing &&
        saved.version === status.version && saved.operationId === status.operationId;
      if (saved && !savedIsActive) {
        WX.store.del(OFFLINE_RESERVATION_KEY);
        saved = null;
        if (status.protocol !== 2) {
          legacyReservationBlocked = true;
          return { complete: false, legacyUpdate: true, version: status.version };
        }
      }
      const requested = status.operationId ||
        (saved && (!status.version || saved.version === status.version) ? saved.operationId : null) ||
        operationId();
      offlineStatus = Object.assign({}, status, { installing: true, operationId: requested });
      reconcileOfflineControl();
      if (status.protocol !== 2) {
        // A page may initially be controlled by the pre-handshake worker that
        // served it. Reserve once before asking that legacy worker to fetch;
        // its completion-driven message has no 30-second false-failure timer.
        const legacyVersion = status.version || 'legacy';
        const alreadyReserved = saved && saved.version === legacyVersion &&
          saved.operationId === requested;
        if (!alreadyReserved) {
          if (!offlineShellFitsBudget()) {
            return { complete: false, budget: true, version: status.version,
              operationId: requested };
          }
          WX.addData(OFFLINE_SHELL_BYTES, 'shell', location.href, true);
          WX.store.set(OFFLINE_RESERVATION_KEY, {
            version: legacyVersion, operationId: requested, reservedAt: Date.now()
          });
        }
        return askWorker(worker, 'CACHE_SHELL', null, 0);
      }
      return requestShellInstall(worker, requested);
    })();
    try {
      const result = await offlineInstallPromise;
      if (result.receipt) result.accountingSaved = WX.data.reconcileShell(result.receipt);
      if (generation !== workerGeneration) return result;
      offlineStatus = Object.assign({}, result, { installing: false });
      if (result.complete) {
        if (!offlineReceiptUnresolved(result)) WX.store.del(OFFLINE_RESERVATION_KEY);
        WX.toast('Offline copy saved.');
      } else {
        const outstanding = readOfflineReservation();
        // If the worker cannot report a receipt, keep its durable pointer for
        // the next verification. A missing message is not a zero-byte failure.
        if (!outstanding || outstanding.accounting !== 1 ||
            (result.receipt && result.receipt.settled && result.accountingSaved !== false)) {
          WX.store.del(OFFLINE_RESERVATION_KEY);
        }
        if (result.budget) WX.toast('Not enough room below the data cap for the offline copy.');
        else if (result.storage) WX.toast('The offline copy needs working browser storage. No download started.');
        else WX.toast('The offline copy could not be completed.');
      }
      return result;
    } finally {
      offlineInstallPromise = null;
      if (generation === workerGeneration) reconcileOfflineControl();
      else refreshOfflineStatus(serviceWorkerRegistration);
    }
  }

  async function refreshOfflineStatus(reg) {
    if (!reg || !reg.active) { reconcileOfflineControl(); return; }
    serviceWorkerRegistration = reg;
    const generation = workerGeneration;
    const status = await verifyOfflineShell(reg.active);
    if (generation !== workerGeneration) return;
    if (!status.installing && offlineReceiptUnresolved(status)) {
      offlineStatus = status;
      reconcileOfflineControl();
      return;
    }
    const saved = readOfflineReservation();
    if (status.complete) {
      WX.store.del(OFFLINE_RESERVATION_KEY);
      legacyReservationBlocked = false;
    } else if (saved) {
      const activeMatch = status.protocol === 2 && status.installing &&
        saved.version === status.version && saved.operationId === status.operationId;
      if (!activeMatch) {
        WX.store.del(OFFLINE_RESERVATION_KEY);
        // A legacy controller cannot prove whether its old flight is active.
        // Do not risk starting a fresh unreserved transfer; request the current
        // worker and wait for controllerchange instead.
        if (status.protocol !== 2) {
          legacyReservationBlocked = true;
          if (!legacyUpdateRequested && typeof reg.update === 'function') {
            legacyUpdateRequested = true;
            Promise.resolve(reg.update()).catch(() => {});
          }
        }
      }
    } else if (status.protocol === 2) {
      legacyReservationBlocked = false;
    }
    offlineStatus = status;
    reconcileOfflineControl();
    const liveReservation = readOfflineReservation();
    // A page reload can detach the original message port while the worker's
    // waitUntil flight continues. Rejoin it automatically; its reservation is
    // durable and must never be charged a second time.
    if (status.installing && !offlineInstallPromise &&
        (!liveReservation || !status.version || liveReservation.version === status.version)) {
      saveOfflineShell(reg, status);
    }
  }

  function watchServiceWorkerEvents() {
    if (serviceWorkerEventsStarted) return;
    serviceWorkerEventsStarted = true;
    lastController = navigator.serviceWorker.controller || null;
    navigator.serviceWorker.addEventListener('controllerchange', async () => {
      const generation = ++workerGeneration;
      const controller = navigator.serviceWorker.controller;
      const previousController = lastController;
      lastController = controller || null;
      const isUpdate = !!controller && !!previousController && controller !== previousController;
      if (isUpdate) {
        // The incoming worker is authoritative only now. Verify its own scoped
        // shell before exposing reload; asking reg.active earlier can still
        // reach the outgoing controller during activation.
        const status = await verifyOfflineShell(controller);
        // controllerchange can fire again while VERIFY is in flight. Never let
        // a late response from the superseded controller hide or authorize the
        // reload control for the current generation.
        if (generation !== workerGeneration || navigator.serviceWorker.controller !== controller) return;
        offlineStatus = status;
        if (status.timeout || !status.version) {
          updateControlled = false;
          $('updateBtn').hidden = true;
          $('updateBtn').disabled = true;
          updateCandidate = null;
          return;
        }
        if (offlineStatus.protocol === 2) {
          legacyReservationBlocked = false;
          legacyUpdateRequested = false;
        }
        reconcileOfflineControl();
        updateControlled = true;
        const btn = $('updateBtn');
        btn.hidden = false;
        btn.disabled = false;
      } else if (serviceWorkerRegistration) {
        await refreshOfflineStatus(serviceWorkerRegistration);
      }
      if (generation === workerGeneration && navigator.serviceWorker.controller === controller) {
        updateCandidate = null;
      }
    });
  }

  function watchRegistration(reg) {
    if (!reg || watchedRegistration === reg) return;
    watchedRegistration = reg;
    const existing = reg.installing || reg.waiting;
    if (existing && navigator.serviceWorker.controller) updateCandidate = existing;
    reg.addEventListener('updatefound', () => {
      const incoming = reg.installing;
      // A first install has no old controller and is not an application update.
      if (!incoming || !navigator.serviceWorker.controller) return;
      updateCandidate = incoming;
      updateControlled = false;
      $('updateBtn').hidden = true;
      $('updateBtn').disabled = true;
    });
  }

  function initServiceWorker(retry) {
    // Needs a secure context; from file:// we skip it and the app still runs,
    // which is the whole reason this isn't an ES module.
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
    reconcileOfflineControl();
    if (serviceWorkerStarted && retry !== true) return;
    // Do not spend even the registration request while an already-restored cap
    // is active. data:uncap comes back through this function and starts it.
    if (WX.data.capHit) {
      // Verify a persisted reservation using the already-running controller;
      // a full hold at the cap must not prevent its own reconciliation.
      const saved = readOfflineReservation();
      const controller = navigator.serviceWorker.controller;
      if (saved && saved.accounting === 1 && controller) {
        watchServiceWorkerEvents();
        refreshOfflineStatus(serviceWorkerRegistration || { active: controller });
      }
      return;
    }
    serviceWorkerStarted = true;
    serviceWorkerRegistrationFailed = false;
    reconcileOfflineControl();
    watchServiceWorkerEvents();
    navigator.serviceWorker.register('sw.js')
      .then(reg => {
        serviceWorkerRegistrationFailed = false;
        serviceWorkerRegistration = reg;
        watchRegistration(reg);
        refreshOfflineStatus(reg);
      })
      .catch(() => {
        serviceWorkerStarted = false;
        serviceWorkerRegistrationFailed = true;
        reconcileOfflineControl();
      });
    navigator.serviceWorker.ready
      .then(reg => {
        serviceWorkerRegistration = reg;
        watchRegistration(reg);
        return refreshOfflineStatus(reg);
      })
      .catch(() => { $('offlineTag').hidden = true; });
    $('updateBtn').onclick = () => {
      if (updateControlled) location.reload();
    };
  }

  /* ---------- metered / unmetered ----------
     On an unmetered line, a place is "show me the weather", not a menu of
     priced buttons: alerts, conditions and radar load as soon as there is a
     location, the switch is flipped to unmetered, or the app opens on a saved place.
     Each goes through its own button's normal path, so the meter charges it
     exactly as a click would. A set cap still stops it (§5.8). */
  function renderMetered() {
    const btn = $('meteredBtn');
    if (!btn || !WX.metered) return;
    const on = WX.metered.on;
    btn.setAttribute('aria-pressed', String(on));
    btn.textContent = on ? 'Metered' : 'Unmetered';
    btn.title = on
      ? 'Asks before big downloads and shows costs. Click to stop asking.'
      : 'Loads weather without asking. Usage is still counted. Click to ask first again.';
  }
  function autoLoad() {
    if (!WX.metered || WX.metered.on || !WX.hasLocation() || (WX.data && WX.data.capHit)) return;
    const alertsBtn = $('alertsCheckBtn');
    if (!WX.alerts.everChecked && alertsBtn && !alertsBtn.disabled) alertsBtn.click();
    const condBtn = $('condBtn');
    if (!WX.conditions.summary() && condBtn && !condBtn.disabled) condBtn.click();
    if (!WX.radar.open && !WX.radar.loading) WX.radar.openRadar();
  }
  // After every other 'location' listener has reset its module for the new place.
  const autoLoadSoon = () => setTimeout(autoLoad, 0);

  /* ---------- info markers ----------
     Short help lives behind a visible "i" marker rather than in the page or
     in a native title (which waits a second, ignores the keyboard and gives no
     hint that it exists). One floating box serves every marker; it is placed
     in the viewport, not in the sidebar, so the sidebar's scroll box cannot
     clip it. */
  function initInfoTips() {
    if (typeof document.createElement !== 'function' || !document.body) return;
    const tip = document.createElement('div');
    tip.className = 'info-tip';
    tip.setAttribute('role', 'tooltip');
    tip.hidden = true;
    document.body.appendChild(tip);
    let owner = null;
    const hide = () => { tip.hidden = true; owner = null; };
    const show = el => {
      owner = el;
      tip.textContent = el.dataset.tip;
      tip.hidden = false;
      const r = el.getBoundingClientRect();
      const w = tip.offsetWidth, h = tip.offsetHeight, pad = 8;
      let left = Math.min(Math.max(pad, r.left + r.width / 2 - w / 2), window.innerWidth - w - pad);
      let top = r.bottom + 6;
      if (top + h > window.innerHeight - pad) top = Math.max(pad, r.top - h - 6);
      tip.style.left = left + 'px';
      tip.style.top = top + 'px';
    };
    const markerOf = target => target && target.closest ? target.closest('.info[data-tip]') : null;
    document.addEventListener('mouseover', e => { const el = markerOf(e.target); if (el) show(el); });
    document.addEventListener('mouseout', e => { if (markerOf(e.target) === owner && document.activeElement !== owner) hide(); });
    document.addEventListener('focusin', e => { const el = markerOf(e.target); if (el) show(el); else if (owner) hide(); });
    document.addEventListener('focusout', e => { if (markerOf(e.target) === owner) hide(); });
    // A click toggles, so it also works without hover; Escape closes.
    document.addEventListener('click', e => {
      const el = markerOf(e.target);
      if (el) { e.preventDefault(); if (owner === el && !tip.hidden) hide(); else show(el); }
      else if (owner) hide();
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && owner) hide(); }, true);
    window.addEventListener('scroll', () => { if (owner) hide(); }, true);
  }

  /* ---------- boot ---------- */
  function boot() {
    // Cap listeners must exist before core evaluates persisted usage. Modules
    // restore their controls first, but polling waits for core's `data:ready`,
    // so an already-over-cap reload cannot lose the stop event or briefly run.
    WX.on('data:cap', onCapReached);
    WX.on('data:uncap', onCapCleared);
    WX.on('data:updated', renderBudget);
    WX.location.initUI();     // first: alerts reads the restored location for its cache
    WX.conditions.initUI();
    WX.alerts.initUI();
    WX.mapview.initUI();
    if (WX.spc && WX.spc.initUI) WX.spc.initUI();
    WX.radar.initUI();
    if (WX.goes && WX.goes.initUI) WX.goes.initUI();
    // Last of the map modules on purpose: radar and GOES register their paid
    // layers during their own initUI(), and the gate's `map:viewchange`
    // listener has to run after radar's own teardown so it sees the layers
    // that actually survive the gesture.
    if (WX.viewspend && WX.viewspend.initUI) WX.viewspend.initUI();
    initLayersMenu();
    // Registered before initCore(): it emits data:ready synchronously, and a
    // listener added afterwards never heard it, so opening the app on a saved
    // place left the weather unloaded even when unmetered.
    WX.on('data:ready', autoLoadSoon);
    WX.initCore();

    $('sidebarBtn').onclick = toggleSidebar;
    $('helpBtn').onclick = () => $('helpDialog').showModal();
    $('helpCloseBtn').onclick = () => $('helpDialog').close();
    $('summaryBtn').onclick = copySummary;
    if ($('summaryCopyBtn')) $('summaryCopyBtn').onclick = writeSummaryClipboard;
    if ($('summaryCloseBtn')) $('summaryCloseBtn').onclick = closeSummary;
    if ($('summarySaveBtn')) $('summarySaveBtn').onclick = () => {
      const url = URL.createObjectURL(new Blob([$('summaryText').value], {type:'text/plain;charset=utf-8'}));
      const link = document.createElement('a');
      link.href = url; link.download = 'wx-scope-summary.txt'; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    if ($('meteredBtn') && WX.metered) $('meteredBtn').onclick = () => {
      WX.metered.set(!WX.metered.on);
      WX.toast(WX.metered.on ? 'Metered: asks before big downloads' : 'Unmetered: loads without asking');
    };
    WX.on('metered', () => { renderMetered(); autoLoadSoon(); });
    WX.on('location', autoLoadSoon);
    renderMetered();
    initInfoTips();
    if ($('changeLocationBtn')) $('changeLocationBtn').onclick = openLocation;
    if ($('locationCancelBtn')) $('locationCancelBtn').onclick = closeLocation;
    if ($('watchAddBtn')) $('watchAddBtn').onclick = openLocation;
    if ($('emptyGpsBtn')) $('emptyGpsBtn').onclick = () => { openLocation(); $('locBtn').click(); };
    if ($('loadRadarBtn')) $('loadRadarBtn').onclick = openLocation;
    if ($('startAlertsBtn')) $('startAlertsBtn').onclick = async () => { const work = WX.alerts.load(); renderStart(); await work; renderStart(); };
    if ($('startRadarBtn')) $('startRadarBtn').onclick = () => WX.radar.toggle();
    ['radarMapStatus','goesMapStatus'].forEach(id => { if ($(id)) $(id).onclick = () => setLayersMenu(true, false); });
    ['location','alerts','alerts:checked','radar','goes','conditions'].forEach(event => WX.on(event, renderStart));
    ['data:cap','data:uncap','data:ready'].forEach(event => WX.on(event, renderSettings));
    // A newer preference made while capped supersedes the pre-cap snapshot.
    ['autoToggle','autoInterval','adaptToggle','radarAutoToggle','radarAutoInterval','radarAdaptToggle'].forEach(id => {
      if ($(id)) $(id).addEventListener('change', () => {
        if (pausedByCap) pausedByCap[id.indexOf('radar') === 0 ? 'radar' : 'alerts'] =
          $(id.indexOf('radar') === 0 ? 'radarAutoToggle' : 'autoToggle').checked;
        renderSettings();
        renderBudget();
      });
    });
    ['condWithAlerts','labelsToggle','basemapToggle'].forEach(id => {
      if ($(id)) $(id).addEventListener('change', () => renderBudget());
    });
    ['radar','goes','map'].forEach(event => WX.on(event, () => renderBudget()));
    if ($('weatherStart')) $('weatherStart').addEventListener('focusout', () => setTimeout(renderStart, 0));
    renderStart(); renderSettings();
    renderHelp();
    document.addEventListener('keydown', onKeydown);
    if (WX.store.bool('sidebarCollapsed', false)) document.body.classList.add('no-sidebar');
    $('sidebarBtn').setAttribute('aria-expanded', String(!document.body.classList.contains('no-sidebar')));

    // Panels remember whether they were folded away.
    document.querySelectorAll('.panel').forEach(p => {
      const key = 'panel.' + p.id;
      p.open = WX.store.bool(key, p.id === 'panelLocation' ? !WX.hasLocation() : true);
      p.addEventListener('toggle', () => WX.store.set(key, p.open));
    });

    document.querySelectorAll('details.settings[id]').forEach(p => {
      const key = 'disclosure.' + p.id;
      p.open = WX.store.bool(key, false);
      p.addEventListener('toggle', () => WX.store.set(key, p.open));
    });
    initServiceWorker();
    WX.radar.renderCosts();

    if (typeof L === 'undefined') {
      $('emptyNote').textContent = 'Map library (Leaflet) did not load — imagery unavailable. Alerts still work.';
      $('loadRadarBtn').disabled = true;
      $('radarToggleBtn').disabled = true;
      WX.setConn('warn', 'partial');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

})(window.WX);
