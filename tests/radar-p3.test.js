'use strict';

// Focused source-level guards for the two ordering/ownership regressions. The
// full radar module is browser- and Leaflet-bound; these assertions keep the
// state transitions that matter from being accidentally inverted again.
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'radar.js'), 'utf8');

const pollStart = source.indexOf("const j = frames.findIndex(f => f.time === frameEpoch);");
const maxWrite = source.indexOf("$('histSlider').max = frames.length - 1;", pollStart);
const valueWrite = source.indexOf("$('histSlider').value = j;", pollStart);
if (pollStart < 0 || maxWrite < 0 || valueWrite < 0 || maxWrite > valueWrite) {
  throw new Error('poll must widen the history slider before restoring its value');
}
console.log('PASS poll widens the history slider before setting its value');

const showStart = source.indexOf('async function showFrame(i, opts)');
const showEnd = source.indexOf('\n  function pruneStaleFrames()', showStart);
const showFrame = source.slice(showStart, showEnd);
if (!showFrame.includes('pendingSeq = seq;') || !showFrame.includes('if (pendingSeq === seq)')) {
  throw new Error('showFrame pending target is not owned by its async request');
}
const afterPublish = showFrame.slice(showFrame.indexOf('pendingSeq = seq;'));
const lines = afterPublish.split(/\r?\n/);
const commitLine = lines.findIndex(line => line.includes('frameIdx = i;'));
const unsafeReturns = lines.filter((line, i) => line.includes('return;') &&
  i < commitLine && !line.includes('clearPending();') && !(lines[i - 1] || '').includes('clearPending();'));
if (unsafeReturns.length) {
  throw new Error('showFrame has a post-publication bailout that leaves pendingIdx stale');
}
console.log('PASS every showFrame bailout clears only its own pending target');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
if (!/id="histSlider"[\s\S]*?aria-valuetext="No imagery history frame"/.test(html) ||
    !/id="radarFrameAnnounce"[^>]*role="status"[^>]*aria-live="polite"/.test(html)) {
  throw new Error('timeline is missing its accessible timestamp/live announcement surface');
}
if (!showFrame.includes('exposeFrameTime(frame, i, !!(opts && opts.announce))') ||
    !source.includes("{ wait: false, announce: true, allowCap: true }") ||
    !source.includes("showFrame(from + delta, { announce: true, allowCap: true })")) {
  throw new Error('user-initiated timeline commits do not announce frame timestamps');
}
console.log('PASS timeline exposes and politely announces frame timestamps');

// #52: a site product opens at SITE_VIEW_ZOOM, so its quote must be priced there.
if (!source.includes('function tilesForLayer(maxNativeZoom, padding, zoomCap)') ||
    !source.includes('zoom = Math.min(zoom, zoomCap)') ||
    !/function quoteZoomCap\(\)\s*\{\s*return isSiteProduct\(\) && !\(open && activeLayer\(\)\) \? SITE_VIEW_ZOOM : null;/.test(source) ||
    !source.includes('const radarTiles = tilesForLayer(productNativeZoom(), 0, quoteZoomCap());')) {
  throw new Error('site-product cost quote is not priced at the SITE_VIEW_ZOOM destination view');
}
console.log('PASS site-product quote uses the destination zoom (#52)');
