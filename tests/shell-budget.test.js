'use strict';

// C14: the offline-shell reservation in js/ui.js is the number the page checks
// against the user's cap before authorizing a download the meter cannot see.
// Nothing used to compare it with the files actually listed by sw.js, so an
// ordinary vendor, icon or stylesheet update could quietly erode it. This
// measures the shell on disk against the reservation, requires the declared
// safety margin to survive, and reports the total and headroom either way.

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const swSource = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
const uiSource = fs.readFileSync(path.join(root, 'js', 'ui.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.webmanifest'), 'utf8'));
const css = fs.readFileSync(path.join(root, 'css', 'wx.css'), 'utf8');

const shellMatch = swSource.match(/const SHELL = \[([\s\S]*?)\n\];/);
if (!shellMatch) throw new Error('could not read SHELL from sw.js');
const SHELL = Array.from(shellMatch[1].matchAll(/^\s*['"]([^'"]+)['"]/gm), m => m[1]);
if (!SHELL.length) throw new Error('sw.js declares an empty shell');

// './' is published from the same response as index.html, so it is one
// download, not two. The reservation is measured on the same basis.
const aliasMatch = swSource.match(/const SHELL_ALIASES = \{([\s\S]*?)\};/);
const ALIASES = {};
if (aliasMatch) {
  for (const m of aliasMatch[1].matchAll(/['"]([^'"]+)['"]\s*:\s*['"]([^'"]+)['"]/g)) {
    ALIASES[m[1]] = m[2];
  }
}

const reserveMatch = uiSource.match(/const OFFLINE_SHELL_BYTES = (\d+) \* 1024;/);
const marginMatch = uiSource.match(/const OFFLINE_SHELL_MARGIN = ([0-9.]+);/);
if (!reserveMatch || !marginMatch) {
  throw new Error('could not read OFFLINE_SHELL_BYTES / OFFLINE_SHELL_MARGIN from js/ui.js');
}
const RESERVED = Number(reserveMatch[1]) * 1024;
const MARGIN = Number(marginMatch[1]);
if (!Number.isFinite(RESERVED) || RESERVED <= 0 || !Number.isFinite(MARGIN) || MARGIN <= 0) {
  throw new Error('the offline-shell reservation or its margin is not a usable number');
}

function fileFor(entry) {
  const source = ALIASES[entry] || entry;
  return path.join(root, source === './' ? 'index.html' : source);
}

// Every declared entry must exist: a shell listing a file that is not there
// fails the whole atomic install at the worst possible moment.
const missing = SHELL.filter(entry => !fs.existsSync(fileFor(entry)));
if (missing.length) throw new Error('shell entries missing on disk: ' + missing.join(', '));

const downloads = new Map();
for (const entry of SHELL) {
  const file = fileFor(entry);
  downloads.set(file, fs.statSync(file).size);
}
const total = Array.from(downloads.values()).reduce((sum, bytes) => sum + bytes, 0);
// H01: a worker interrupted before response headers keeps the per-asset
// conservative estimate. Never let a growing asset silently outgrow it.
const fallbackMatch = swSource.match(/const SHELL_ASSET_FALLBACK = (\d+) \* 1024;/);
const largeMatch = swSource.match(/const SHELL_LARGE_FALLBACK = (\d+) \* 1024;/);
if (!fallbackMatch || !largeMatch) throw new Error('missing interrupted-transfer bounds');
for (const [file, bytes] of downloads) {
  const bound = Number(file.endsWith('maplibre-gl.js') && !file.endsWith('leaflet-maplibre-gl.js')
    ? largeMatch[1] : fallbackMatch[1]) * 1024;
  if (bytes * (1 + MARGIN) > bound) throw new Error('interrupted-transfer estimate too small: ' + file);
}
const allowed = Math.floor(RESERVED / (1 + MARGIN));
const headroom = allowed - total;

// The worker's list and the page's own references must not drift apart: a
// script or stylesheet the page loads but the shell omits is a shell that
// cannot run offline.
const referenced = new Set();
for (const m of html.matchAll(/(?:src|href)="([^"#]+)"/g)) {
  const value = m[1];
  if (/^(?:https?:|mailto:|data:|\/\/)/.test(value)) continue;
  referenced.add(value);
}
for (const icon of manifest.icons || []) referenced.add(icon.src);
const uncached = Array.from(referenced).filter(value => !SHELL.includes(value));

// ...and the reverse, which nothing checked: a SHELL entry nothing references
// is a file every "Save offline copy" downloads and the meter charges for.
// `./` is the app itself; the vendor licence files are a distribution
// obligation rather than something the page loads.
// A stylesheet's own url() assets count as referenced too, so a future
// CSS-only image in SHELL is not mistaken for a dead entry.
for (const m of css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)) {
  const value = m[1];
  if (/^(?:https?:|data:|\/\/)/.test(value)) continue;
  referenced.add(path.posix.normalize(path.posix.join('css', value)));
}
// `./` and `index.html` are the app itself; the vendor licence files are a
// distribution obligation rather than something the page loads.
const UNREFERENCED_BY_DESIGN = new Set(['./', 'index.html',
  ...SHELL.filter(value => /-LICENSE\.txt$/.test(value))]);
const unreferenced = SHELL.filter(value =>
  !referenced.has(value) && !UNREFERENCED_BY_DESIGN.has(value));

console.log('shell: ' + SHELL.length + ' entries, ' + downloads.size + ' distinct downloads, ' +
  total.toLocaleString('en-US') + ' bytes');
console.log('reservation: ' + RESERVED.toLocaleString('en-US') + ' bytes, ' +
  Math.round(MARGIN * 100) + '% margin allows ' + allowed.toLocaleString('en-US') +
  ' bytes, headroom ' + headroom.toLocaleString('en-US') + ' bytes');

if (uncached.length) {
  throw new Error('the page loads files the worker does not cache: ' + uncached.join(', '));
}
if (unreferenced.length) {
  throw new Error('the worker caches files nothing references, so every offline copy pays for ' +
    'them: ' + unreferenced.join(', ') + ' — drop the entry, or link the file deliberately');
}
if (headroom < 0) {
  throw new Error('the offline-shell reservation no longer covers the shell with its declared margin ' +
    '(short by ' + (-headroom).toLocaleString('en-US') + ' bytes) — raise OFFLINE_SHELL_BYTES in js/ui.js ' +
    'and the figure the button quotes, or reduce the shell');
}
if (total > RESERVED) {
  throw new Error('the shell is larger than the reservation the page charges for');
}

console.log('PASS offline-shell entries exist, match the page, and fit the reservation with its margin');
