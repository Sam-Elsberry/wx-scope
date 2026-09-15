'use strict';

// Token contrast guard (§5, K02).
//
// The colour tokens in css/wx.css carry comments claiming measured contrast
// ratios. Nothing checked them, and the expired-alert styling quietly broke the
// claim a different way: it dimmed whole elements with `opacity`, so text that
// measured 5.27:1 as a colour rendered at 2.23:1 on screen. This test measures
// the tokens against the real backgrounds and refuses the `opacity` shortcut on
// the expired rules.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const cssPath = path.join(__dirname, '..', 'css', 'wx.css');
const css = fs.readFileSync(cssPath, 'utf8');

function token(name) {
  const match = new RegExp('--' + name + ':\\s*(#[0-9a-fA-F]{6})\\s*;').exec(css);
  assert.ok(match, 'token --' + name + ' is missing or is no longer a plain hex value');
  return match[1];
}

function channel(value) {
  const unit = value / 255;
  return unit <= 0.03928 ? unit / 12.92 : Math.pow((unit + 0.055) / 1.055, 2.4);
}

function luminance(hex) {
  const r = channel(parseInt(hex.slice(1, 3), 16));
  const g = channel(parseInt(hex.slice(3, 5), 16));
  const b = channel(parseInt(hex.slice(5, 7), 16));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg, bg) {
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// [foreground token, background token, minimum ratio, what uses this pair]
const pairs = [
  ['text', 'surface', 4.5, 'body text in the sidebar'],
  ['text', 'surface-2', 4.5, 'body text on raised rows'],
  ['text-2', 'surface', 4.5, 'secondary text in the sidebar'],
  ['text-2', 'surface-2', 4.5, 'secondary text on raised rows'],
  ['text-3', 'surface', 4.5, 'the app\'s own explanatory notes'],
  ['text-3', 'surface-2', 4.5, 'notes on raised rows'],
  ['text-3', 'raised', 4.5, 'the ENDED badge on an expired alert'],
  // K02: expired alerts and forecast periods are de-emphasized by colour now,
  // not by opacity, so the colour itself has to clear AA on every background an
  // expired element actually sits on.
  ['text-expired', 'surface', 4.5, 'expired forecast and hourly periods'],
  ['text-expired', 'surface-2', 4.5, 'expired alert cards and hovered hourly cells'],
];

for (const [fg, bg, min, what] of pairs) {
  const ratio = contrast(token(fg), token(bg));
  assert.ok(ratio >= min,
    '--' + fg + ' on --' + bg + ' measures ' + ratio.toFixed(2) + ':1, under ' +
    min + ':1 (' + what + ')');
}

// Expired styling must stay a colour step. Any `opacity` on a rule whose
// selector carries `.expired` dims the text along with the chrome, which is
// exactly the regression K02 reported.
const rules = css.split('}');
for (const rule of rules) {
  const split = rule.indexOf('{');
  if (split < 0) continue;
  const selector = rule.slice(0, split);
  const body = rule.slice(split + 1);
  if (!/\.expired\b/.test(selector)) continue;
  assert.ok(!/(^|[;\s])opacity\s*:/.test(body),
    'expired rule "' + selector.trim().replace(/\s+/g, ' ') +
    '" sets opacity; de-emphasize with a measured colour instead (K02)');
}

// --text-expired has to be visibly dimmer than --text-3, or the "expired"
// treatment says nothing.
const expiredRatio = contrast(token('text-expired'), token('surface'));
const normalRatio = contrast(token('text-3'), token('surface'));
assert.ok(expiredRatio < normalRatio,
  '--text-expired is not dimmer than --text-3, so expired items read as current');

console.log('PASS css token contrast (K02: expired alerts and forecast periods clear AA)');
