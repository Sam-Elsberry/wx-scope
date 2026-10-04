'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(root, 'css', 'wx.css'), 'utf8');

const dialog = html.match(/<dialog\b[^>]*id="helpDialog"[^>]*>/i);
const title = html.match(/<h2\b[^>]*id="helpDialogTitle"[^>]*>/i);
if (!dialog || !title || !/aria-labelledby="helpDialogTitle"/i.test(dialog[0])) {
  throw new Error('keyboard-help dialog is not explicitly named by its visible heading');
}

const layersButton = html.match(/<button\b[^>]*id="layersMenuBtn"[^>]*>/i);
const layersMenu = html.match(/<div\b[^>]*id="layersMenu"[^>]*>/i);
if (!layersButton || !layersMenu ||
    !/aria-controls="layersMenu"/i.test(layersButton[0]) ||
    !/aria-expanded="false"/i.test(layersButton[0]) ||
    !/role="dialog"/i.test(layersMenu[0]) ||
    !/aria-labelledby="layersMenuTitle"/i.test(layersMenu[0])) {
  throw new Error('bottom-corner Layers control is not explicitly connected to its named popover');
}
if (!/\.layers-control\s*\{[^}]*left:14px;bottom:14px/s.test(css) ||
    !/\.layers-menu\s*\{[^}]*position:fixed;[^}]*bottom:calc\(var\(--timeline-h\) \+ 76px\)/s.test(css) ||
    !/\.layers-menu-body\{[^}]*overflow-y:auto/s.test(css)) {
  throw new Error('Layers control lost its lower-left anchor or viewport-bounded scrollable popover');
}

const basemapGate = html.match(/<div\b[^>]*id="basemapGate"[^>]*>/i);
const basemapGateLoad = html.match(/<button\b[^>]*id="basemapGateLoadBtn"[^>]*>/i);
if (!basemapGate || !basemapGateLoad ||
    !/role="group"/i.test(basemapGate[0]) ||
    !/aria-labelledby="basemapGateTitle"/i.test(basemapGate[0]) ||
    !/aria-describedby="basemapGateDetail"/i.test(basemapGate[0]) ||
    !/aria-controls="map"/i.test(basemapGateLoad[0]) ||
    !/id="basemapStateTag"/i.test(html) ||
    !/<p\b[^>]*id="basemapAnnounce"[^>]*role="status"[^>]*aria-live="polite"/i.test(html)) {
  throw new Error('wide-view basemap refusal lacks its named on-map action/state');
}
// The notices moved into a shared stack when the weather layers gained a gate
// of their own (#16): two can be up at once for different reasons. The guard is
// the same one — a refusal has to be placed over the map, not left in flow —
// so it now checks the stack owns the position and both notices sit inside it.
if (!/#map\.basemap-paused\s*\{[^}]*background-image:/s.test(css) ||
    !/\.map-surface-stack\s*\{[^}]*position:absolute/s.test(css)) {
  throw new Error('refused basemap view can regress to an unexplained black surface');
}
const surfaceStack = html.match(/<div class="map-surface-stack">[\s\S]*?\n    <\/div>/);
if (!surfaceStack ||
    !/id="basemapGate"/.test(surfaceStack[0]) ||
    !/id="viewSpendGate"/.test(surfaceStack[0])) {
  throw new Error('a map refusal notice escaped the positioned surface stack');
}

// §5.10 / #30: the weather layers' own gate needs everything the basemap's has.
// A held layer that only goes quiet, with the switch still reading "on", is the
// failure this whole mechanism exists to avoid.
const spendGate = html.match(/<div\b[^>]*id="viewSpendGate"[^>]*>/i);
const spendGateLoad = html.match(/<button\b[^>]*id="viewSpendLoadBtn"[^>]*>/i);
if (!spendGate || !spendGateLoad ||
    !/role="group"/i.test(spendGate[0]) ||
    !/aria-labelledby="viewSpendGateTitle"/i.test(spendGate[0]) ||
    !/aria-describedby="viewSpendGateDetail"/i.test(spendGate[0]) ||
    !/aria-controls="map"/i.test(spendGateLoad[0]) ||
    !/<p\b[^>]*id="viewSpendAnnounce"[^>]*role="status"[^>]*aria-live="polite"/i.test(html)) {
  throw new Error('held weather imagery lacks its named on-map action/state');
}
// The threshold is a spending preference, so it needs a labelled control and
// "never ask" has to be a deliberate choice rather than an empty value.
const spendLimit = html.match(/<select\b[^>]*id="viewSpendLimit"[^>]*>[\s\S]*?<\/select>/i);
if (!spendLimit ||
    !/<label\b[^>]*for="viewSpendLimit"/i.test(html) ||
    !/value="0"[^>]*>never ask</i.test(spendLimit[0])) {
  throw new Error('the view-spend threshold has no labelled control or no explicit never-ask');
}

for (const id of [
  'map', 'refreshBtn', 'histPrevBtn', 'histPlayBtn', 'histNextBtn',
  'histSlider', 'opacityRange', 'radarAutoInterval'
]) {
  const tag = html.match(new RegExp('<[^>]+\\bid="' + id + '"[^>]*>', 'i'));
  if (!tag) throw new Error('missing shared imagery control #' + id);
  if (/aria-label="[^"]*radar/i.test(tag[0])) {
    throw new Error('#' + id + ' still exposes satellite mode as radar');
  }
}
if (!/<tr id="costLoadRow"><td>show radar<\/td>/i.test(html) ||
    !/<tr id="costGoesRow"><td>show GOES overlay<\/td>/i.test(html) ||
    !/<tr id="costPollRow"><td>new radar frame<\/td>/i.test(html)) {
  throw new Error('independent radar/GOES cost labels are missing');
}

const narrow = css.slice(css.indexOf('@media (orientation:portrait), (max-width:760px), (max-height:480px)'));
if (!/body\s*\{[^}]*grid-template-columns:minmax\(0,1fr\)/s.test(css) ||
    !narrow || !/html\{overflow:hidden;\}/.test(narrow) ||
    !/body\s*\{[^}]*height:100%;min-height:0;[^}]*overflow-x:hidden;overflow-y:auto;/s.test(narrow) ||
    !/grid-template-rows:var\(--title-h\) auto auto minmax\(var\(--timeline-h\),auto\)/.test(narrow) ||
    !/\.workspace\{[^}]*min-height:490px/.test(narrow) ||
    !/\.sidebar\{[^}]*height:150px;min-height:150px/s.test(narrow) ||
    !/\.stage\{min-height:340px/.test(narrow) ||
    !/\.map-surface-stack\{[^}]*left:14px;transform:none;[^}]*width:min\(560px,calc\(100% - 96px\)\)/s.test(narrow) ||
    !/\.map-surface-notice\{[^}]*grid-template-columns:minmax\(0,1fr\)/s.test(narrow) ||
    !/\.layers-menu,body\.no-sidebar \.layers-menu\{[^}]*top:12px;bottom:12px;[^}]*max-height:calc\(100vh - 24px\)/s.test(narrow)) {
  throw new Error('320×256 layout does not establish a vertically scrollable, non-overlapping stack');
}

// At the audited 320×256 CSS viewport the fixed minima deliberately exceed the
// viewport (46 + 490 + 78 = 614). The 490px workspace is the 150px sidebar
// plus a 340px stage, so the imagery-off card stays inside the stage instead
// of painting over the timeline. Body overflow-y:auto keeps both reachable.
if (150 + 340 !== 490 || 46 + 490 + 78 <= 256) {
  throw new Error('narrow-layout reachability model did not overflow cleanly');
}

// #61: live regions must be rendered (not hidden/display:none) to be announced.
const toastTag = html.match(/<div\b[^>]*id="toast"[^>]*>/i);
if (!toastTag || /\bhidden\b/.test(toastTag[0]) || !/role="status"/.test(toastTag[0]) ||
    !/\.toast\.toast-off\s*\{[^}]*opacity:0/.test(css) || /\.toast[^{]*\{[^}]*display:none/.test(css)) {
  throw new Error('toast live region is not always rendered');
}
const capTag = html.match(/<p\b[^>]*id="capAnnounce"[^>]*>/i);
if (!capTag || /\bhidden\b/.test(capTag[0]) || !/role="status"/.test(capTag[0]) || !/sr-only/.test(capTag[0])) {
  throw new Error('cap announcement node is not an always-rendered sr-only status');
}
const sumTag = html.match(/<p\b[^>]*id="summaryStatus"[^>]*>/i);
if (!sumTag || !/role="status"/.test(sumTag[0])) throw new Error('#summaryStatus has no role="status"');
const uiJs = fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8');
if (!/announceCap\(\$\('capNote'\)\.textContent\)/.test(uiJs) || /el\.hidden = (true|false)/.test(uiJs.slice(uiJs.indexOf('WX.toast'), uiJs.indexOf('WX.toast') + 900))) {
  throw new Error('cap is not announced or toast still toggles hidden');
}

console.log('PASS named dialogs, complete Layers control, explicit basemap fallback, ' +
  'satellite-neutral controls, and 320×256 scroll/reflow contract');
