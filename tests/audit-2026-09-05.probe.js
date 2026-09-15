'use strict';

// Keep the original audit command as a desired-behavior regression entry point.
// Its former assertions intentionally reproduced I01–I06; the two production
// fixtures now cover those fixes and their ownership/health/clock siblings.
// verify.ps1 invokes this entry point once, without also running these fixtures.
// All provider responses are mocked; no weather downloads are made.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const markup = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const visibleStatus = markup.match(/<[^>]+id="goesStatus"[^>]*>/);
assert.ok(visibleStatus, 'GOES visible status is missing');
assert.doesNotMatch(visibleStatus[0], /role="(?:status|alert)"|aria-live="(?:polite|assertive)"/,
  'I06: routine image-age updates must not replace a live announcement');
assert.match(markup, /id="goesAnnouncements"[^>]*role="status"[^>]*aria-live="polite"/,
  'I06: meaningful GOES transitions need a dedicated announcement region');

for (const fixture of ['conditions-state-ownership.test.js', 'goes-overlay.test.js']) {
  const result = spawnSync(process.execPath, [path.join(__dirname, fixture)], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status || 1;
    break;
  }
}
if (!process.exitCode) console.log('PASS I01–I06 desired behavior: joined refreshes, exported health, forecast expiry, cached visibility, cap parity, and quiet age ticks');
