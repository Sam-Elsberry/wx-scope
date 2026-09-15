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
if (!/#map\.basemap-paused\s*\{[^}]*background-image:/s.test(css) ||
    !/\.map-surface-notice\s*\{[^}]*position:absolute/s.test(css)) {
  throw new Error('refused basemap view can regress to an unexplained black surface');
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
    !/\.map-surface-notice\{[^}]*left:14px;transform:none;[^}]*width:min\(560px,calc\(100% - 96px\)\);[^}]*grid-template-columns:minmax\(0,1fr\)/s.test(narrow) ||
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

console.log('PASS named dialogs, complete Layers control, explicit basemap fallback, ' +
  'satellite-neutral controls, and 320×256 scroll/reflow contract');
