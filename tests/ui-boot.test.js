'use strict';

// Drive ui.js through its real DOMContentLoaded entry point. This catches the
// boot-order regression where initCore emits data:cap before ui.js subscribes.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const now = new Date();
const day = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' +
  String(now.getDate()).padStart(2, '0');
const storage = new Map([
  ['wxscope.usage', JSON.stringify({ day, month: day.slice(0, 7), dayBytes: 3 * 1048576,
    monthBytes: 3 * 1048576 })],
  ['wxscope.dataCap', '2'],
  ['wxscope.dataCapScope', '"today"']
]);

function classList() {
  const names = new Set();
  return {
    add(name) { names.add(name); },
    remove(name) { names.delete(name); },
    contains(name) { return names.has(name); },
    toggle(name) { names.has(name) ? names.delete(name) : names.add(name); return names.has(name); }
  };
}

const elements = new Map();
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    id, className: '', textContent: '', innerHTML: '', hidden: false, checked: false,
    value: '', disabled: false, open: false, style: {}, classList: classList(),
    setAttribute(name, value) { this[name] = String(value); },
    addEventListener() {}, showModal() { this.open = true; }, close() { this.open = false; }
  });
  return elements.get(id);
}

const documentListeners = Object.create(null);
const documentObject = {
  readyState: 'loading', hidden: false, body: { classList: classList() },
  getElementById: element,
  querySelectorAll() { return []; },
  addEventListener(name, fn) { (documentListeners[name] || (documentListeners[name] = [])).push(fn); }
};
const windowListeners = Object.create(null);
const windowObject = {
  isSecureContext: false,
  addEventListener(name, fn) { (windowListeners[name] || (windowListeners[name] = [])).push(fn); }
};
windowObject.window = windowObject;

let timerId = 0;
const context = {
  window: windowObject, document: documentObject,
  localStorage: {
    get length() { return storage.size; },
    key(i) { return Array.from(storage.keys())[i] || null; },
    getItem(key) { return storage.has(key) ? storage.get(key) : null; },
    setItem(key, value) { storage.set(key, String(value)); },
    removeItem(key) { storage.delete(key); }
  },
  navigator: {}, location: { protocol: 'file:', href: 'file:///index.html', origin: 'null' },
  Date, Intl, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, URL,
  Promise, AbortController, DOMException, console, L: {},
  setTimeout() { return ++timerId; }, clearTimeout() {},
  PerformanceObserver: undefined, MessageChannel: undefined
};

const root = path.join(__dirname, '..');
vm.runInNewContext(fs.readFileSync(path.join(root, 'js', 'core.js'), 'utf8'), context,
  { filename: 'core.js' });

const WX = windowObject.WX;
const calls = [];
let capped = 0;
const realOn = WX.on;
WX.on = function (name, fn) {
  if (name === 'data:cap') {
    calls.push('listen:cap');
    return realOn(name, info => { capped++; fn(info); });
  }
  return realOn(name, fn);
};

WX.location = {
  name: '', picking: false,
  initUI() { calls.push('location'); }, togglePicking() {}, closeResults() { return false; }, cancelPicking() {}
};
WX.conditions = { initUI() { calls.push('conditions'); }, refresh() {}, summary() { return ''; } };
WX.alerts = {
  initUI() { calls.push('alerts'); element('autoToggle').checked = true; },
  stopPolling(options) { calls.push('alerts:stop'); if (!options || !options.preserveIntent) element('autoToggle').checked = false; },
  resumePolling() { return false; }, load() {}, summary() { return []; }
};
WX.mapview = {
  initUI() { calls.push('mapview'); }, invalidate() {},
  zoomBy() { calls.push('zoom'); }, recenter() {}, setLabelsEnabled() { calls.push('labels'); }
};
WX.radar = {
  open: false,
  initUI() { calls.push('radar'); element('radarAutoToggle').checked = true; },
  stopPolling(options) { calls.push('radar:stop'); if (!options || !options.preserveIntent) element('radarAutoToggle').checked = false; },
  resumePolling() { return false; }, renderCosts() {}, summary() { return ''; },
  toggle() { calls.push('radar:toggle'); }, setProduct() {}, stepFrame() { calls.push('radar:step'); },
  togglePlay() { calls.push('radar:play'); }, toggleMotion() {}, cancelMotion() {}
};

const realInitCore = WX.initCore;
WX.initCore = function () { calls.push('core'); return realInitCore(); };

vm.runInNewContext(fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8'), context,
  { filename: 'ui.js' });

if (!documentListeners.DOMContentLoaded || documentListeners.DOMContentLoaded.length !== 1) {
  throw new Error('ui.js did not register its boot handler');
}
documentListeners.DOMContentLoaded[0]();

if (capped !== 1 || !WX.data.capHit) {
  throw new Error('real ui.js boot did not observe reload-over-cap exactly once');
}
const expectedPrefix = ['listen:cap', 'location', 'conditions', 'alerts', 'mapview', 'radar',
  'core', 'alerts:stop', 'radar:stop'];
if (calls.slice(0, expectedPrefix.length).join('|') !== expectedPrefix.join('|')) {
  throw new Error('boot/cap order changed: ' + calls.join(', '));
}
if (!element('autoToggle').checked || !element('radarAutoToggle').checked) {
  throw new Error('reload-over-cap lost the requested polling preference while pausing work');
}
if (!element('offlineBtn').hidden) {
  throw new Error('file:// cap handling exposed an unusable offline-copy control');
}
WX.data.setCap(4, 'today');
if (WX.data.capHit || !element('offlineBtn').hidden) {
  throw new Error('file:// uncap left a visible disabled service-worker control');
}

const keydown = documentListeners.keydown && documentListeners.keydown[0];
if (!keydown) throw new Error('keyboard handler was not registered');
function press(key, repeat) {
  let prevented = false;
  keydown({ key, repeat, ctrlKey: false, metaKey: false, altKey: false,
    target: { tagName: 'DIV' }, preventDefault() { prevented = true; } });
  return prevented;
}
const layersButton = element('layersMenuBtn');
const layersMenu = element('layersMenu');
if (typeof layersButton.onclick !== 'function' || !layersMenu.hidden ||
    layersButton['aria-expanded'] !== 'false') {
  throw new Error('Layers menu did not boot closed with a working trigger');
}
layersButton.onclick();
if (layersMenu.hidden || layersButton['aria-expanded'] !== 'true') {
  throw new Error('Layers trigger did not open its popover');
}
press('Escape', false);
if (!layersMenu.hidden || layersButton['aria-expanded'] !== 'false') {
  throw new Error('Escape did not close the Layers popover');
}
const shortcutStart = calls.length;
press('R', false); press('R', true);
press('L', false); press('L', true);
press(' ', false); const repeatedSpacePrevented = press(' ', true);
press('ArrowRight', false); press('ArrowRight', true);
const shortcutCalls = calls.slice(shortcutStart);
if (shortcutCalls.filter(c => c === 'radar:toggle').length !== 1 ||
    shortcutCalls.filter(c => c === 'labels').length !== 1 ||
    shortcutCalls.filter(c => c === 'radar:play').length !== 1 ||
    shortcutCalls.filter(c => c === 'radar:step').length !== 2 || !repeatedSpacePrevented) {
  throw new Error('keyboard repeat policy regressed: ' + shortcutCalls.join(', '));
}

// #60: arrows pan when #map has focus (and do not also step radar frames).
{
  const pans = [];
  WX.mapview.map = { getContainer() { return { getBoundingClientRect() { return { width: 800, height: 400 }; } }; },
    panBy(o) { pans.push(o.join(',')); } };
  const before = calls.filter(c => c === 'radar:step').length;
  let prevented = false;
  keydown({ key: 'ArrowRight', repeat: false, ctrlKey: false, metaKey: false, altKey: false,
    target: { tagName: 'DIV', id: 'map' }, preventDefault() { prevented = true; } });
  keydown({ key: 'ArrowUp', repeat: false, ctrlKey: false, metaKey: false, altKey: false,
    target: { tagName: 'DIV', id: 'map' }, preventDefault() {} });
  if (pans.join('|') !== '200,0|0,-100' || !prevented || calls.filter(c => c === 'radar:step').length !== before) {
    throw new Error('map-focused arrows did not pan exactly once without stepping radar: ' + pans.join('|'));
  }
  delete WX.mapview.map;
}

// H04: raw F5 refresh remains lightweight while keyboard help owns focus.
let radarRefreshes = 0, goesRefreshes = 0;
WX.radar.open = true;
WX.radar.refreshFrame = () => { radarRefreshes++; };
WX.goes = { open: true, refresh() { goesRefreshes++; } };
element('helpDialog').open = true;
if (!press('F5', false) || radarRefreshes !== 1 || goesRefreshes !== 1) {
  throw new Error('help dialog allowed native reload or lost a visible layer refresh');
}
press('F5', true);
if (radarRefreshes !== 1 || goesRefreshes !== 1) throw new Error('F5 auto-repeat duplicated a paid refresh');
const oldToggles = calls.filter(c => c === 'radar:toggle').length;
press('R', false);
if (calls.filter(c => c === 'radar:toggle').length !== oldToggles) throw new Error('normal shortcut escaped modal guard');

// K07: at the cap the budget panel names only work the cap is actually holding
// back (J02's rule). Single-site and velocity radar have the timeline disabled,
// so "loop playback" was paused work that could not exist for them.
element('autoToggle').checked = false;
element('radarAutoToggle').checked = false;
element('labelsToggle').checked = false;
WX.goes = { open: true, requested: false, refresh() {} };
WX.mapview.map = null;
WX.radar.open = true;
WX.radar.hasLoop = false;              // SITE/velocity: one scan, no timeline
WX.emit('data:updated', { capBytes: 4096, usedBytes: 8192, capHit: true, scope: 'session' });
if (/loop playback/.test(element('budgetPaused').textContent)) {
  throw new Error('the cap panel named loop playback for a radar product that has no loop: ' +
    element('budgetPaused').textContent);
}
WX.radar.hasLoop = true;               // a composite loop with frames to replay
WX.emit('data:updated', { capBytes: 4096, usedBytes: 8192, capHit: true, scope: 'session' });
if (!/loop playback/.test(element('budgetPaused').textContent)) {
  throw new Error('the cap panel stopped naming loop playback for a real loop: ' +
    element('budgetPaused').textContent);
}

// #63: with MapLibre absent mapgl.js must not define L, so ui.js's guard fires.
{
  const bare = { WX: windowObject.WX };
  bare.window = bare;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'js', 'mapgl.js'), 'utf8'),
    { window: bare, console, Math, Object, Array, Set, Map, Promise, Number, String, JSON, Date },
    { filename: 'mapgl.js' });
  if (typeof bare.L !== 'undefined') throw new Error('mapgl.js defined L without maplibregl');
  delete context.L;
  element('emptyNote').textContent = '';
  element('loadRadarBtn').disabled = false;
  element('radarToggleBtn').disabled = false;
  documentListeners.DOMContentLoaded[0]();
  if (!/did not load/.test(element('emptyNote').textContent) ||
      !element('loadRadarBtn').disabled || !element('radarToggleBtn').disabled) {
    throw new Error('missing map library did not trigger the ui.js fallback');
  }
}

console.log('PASS real ui.js boot, cap intent, dialog F5 ownership, keyboard repeat policy, and truthful paused-work naming');
