'use strict';

// Emergency tags: Tornado Emergency, Flash Flood Emergency, PDS, DESTRUCTIVE,
// CONSIDERABLE. Read from properties.parameters with a text fallback; one tag
// per alert, most severe wins; malformed parameters are ignored, never fatal.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'js', 'alerts.js'), 'utf8');
const els = new Map();
function el(id) {
  if (!els.has(id)) els.set(id, { id, innerHTML: '', textContent: '', className: '', dataset: {}, classList: { add() {}, remove() {}, toggle() { return false; } }, querySelectorAll() { return []; }, querySelector() { return null; } });
  return els.get(id);
}
const WX = {
  $: el, state: {}, data: {}, store: { get: (k, f) => f, set() {}, del() {}, typed: (k, a, f) => f, bool: (k, f) => f, pick: (k, a, f) => f, int: (k, a, b, f) => f },
  hasLocation() { return false; }, singleFlight: fn => fn, Poller() { return {}; },
  on() {}, emit() {}, escapeHtml: s => String(s), fmtAge: s => s + 's', fmtBytes: b => b + ' B',
  stampOf: v => String(v), zoneNote: () => '', toast() {}, mapview: {}, location: { savedPlaces: () => [] }
};
const win = { WX };
vm.runInNewContext(SRC, { window: win, document: { title: '', getElementById: el }, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}, console, Date, Math, Number, Object, Array, Set, Map, String, JSON, RegExp, Promise });
const tagOf = WX.test.alertEmergencyTag;

const f = (properties) => ({ id: 'x', properties: Object.assign({ event: 'Tornado Warning' }, properties) });
const P = (name, ...values) => f({ parameters: { [name]: values } });

assert.strictEqual(tagOf(P('tornadoDamageThreat', 'CATASTROPHIC')), 'TORNADO EMERGENCY');
assert.strictEqual(tagOf(P('tornadoDamageThreat', 'CONSIDERABLE')), 'CONSIDERABLE');
assert.strictEqual(tagOf(P('flashFloodDamageThreat', 'CATASTROPHIC')), 'FLASH FLOOD EMERGENCY');
assert.strictEqual(tagOf(P('flashFloodDamageThreat', 'CONSIDERABLE')), 'CONSIDERABLE');
assert.strictEqual(tagOf(P('thunderstormDamageThreat', 'DESTRUCTIVE')), 'DESTRUCTIVE');
assert.strictEqual(tagOf(P('thunderstormDamageThreat', 'CONSIDERABLE')), 'CONSIDERABLE');
assert.strictEqual(tagOf(P('tornadoDamageThreat', ' catastrophic ')), 'TORNADO EMERGENCY', 'case and padding');

// Text fallback.
assert.strictEqual(tagOf(f({ description: '...TORNADO EMERGENCY for Town...' })), 'TORNADO EMERGENCY');
assert.strictEqual(tagOf(f({ headline: 'Flash Flood Emergency issued' })), 'FLASH FLOOD EMERGENCY');
assert.strictEqual(tagOf(f({ description: 'THIS IS A PARTICULARLY DANGEROUS SITUATION.' })), 'PDS');

// Most severe wins, one tag only.
assert.strictEqual(tagOf(f({ parameters: { tornadoDamageThreat: ['CONSIDERABLE'], flashFloodDamageThreat: ['CATASTROPHIC'] } })), 'FLASH FLOOD EMERGENCY');
assert.strictEqual(tagOf(f({ parameters: { tornadoDamageThreat: ['CONSIDERABLE'] }, description: 'PARTICULARLY DANGEROUS SITUATION' })), 'PDS');
assert.strictEqual(tagOf(f({ parameters: { tornadoDamageThreat: ['CONSIDERABLE'] }, description: 'Tornado Emergency' })), 'TORNADO EMERGENCY');

// No tag.
assert.strictEqual(tagOf(f({})), null);
assert.strictEqual(tagOf(P('tornadoDamageThreat', 'RADAR INDICATED')), null);
assert.strictEqual(tagOf(P('thunderstormDamageThreat', 'CATASTROPHIC')), null, 'not a valid value for this parameter');

// Malformed parameters never throw and never tag; text fallback still works.
[null, 'x', 7, [], [1], { tornadoDamageThreat: 'CATASTROPHIC' }, { tornadoDamageThreat: [null, 5, {}, ['CATASTROPHIC']] },
  { tornadoDamageThreat: { 0: 'CATASTROPHIC' } }, Object.create({ tornadoDamageThreat: ['CATASTROPHIC'] })].forEach(parameters => {
  assert.strictEqual(tagOf(f({ parameters })), null, JSON.stringify(parameters));
});
assert.strictEqual(tagOf(f({ parameters: 'junk', description: 'FLASH FLOOD EMERGENCY' })), 'FLASH FLOOD EMERGENCY');
assert.strictEqual(tagOf(f({ description: 42, headline: {} })), null);
assert.strictEqual(tagOf(null), null);
assert.strictEqual(tagOf({ id: 'x' }), null);
assert.strictEqual(tagOf({ id: 'x', properties: [] }), null);

console.log('PASS emergency tags (parameters, text fallback, precedence, no-tag, malformed)');
