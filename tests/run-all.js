'use strict';

// Cross-platform test runner. Single source of truth for the Node suite
// order and Python-runtime detection: tests/verify.ps1 is a thin Windows
// wrapper around this file (see docs/handoff/08-testing.md, §8).
//
// Usage: node tests/run-all.js [--python <exe>] [--python-arg <arg> ...]
// The WX_PYTHON env var is an alternative to --python.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { python: '', pythonArgs: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--python') {
      out.python = argv[++i] || '';
    } else if (arg === '--python-arg') {
      out.pythonArgs.push(argv[++i]);
    } else {
      throw new Error('Unrecognized argument: ' + arg);
    }
  }
  return out;
}

function fail(message) {
  console.error('FAIL ' + message);
  process.exit(1);
}

function runNode(scriptPath, label) {
  const result = spawnSync(process.execPath, [scriptPath], { stdio: 'inherit', cwd: root });
  if (result.error) fail(label + ': ' + result.error.message);
  if (result.status !== 0) fail(label);
}

function checkSyntax(scriptPath) {
  const result = spawnSync(process.execPath, ['--check', scriptPath], { stdio: 'inherit', cwd: root });
  if (result.error) fail('Syntax check failed: ' + path.basename(scriptPath) + ': ' + result.error.message);
  if (result.status !== 0) fail('Syntax check failed: ' + path.basename(scriptPath));
}

// --- Python 3 auto-detection ---------------------------------------------

function isRealPython3(exe, args) {
  const result = spawnSync(exe, [...args, '-c', 'import sys; sys.exit(0 if sys.version_info[0] == 3 else 1)'],
    { stdio: 'ignore' });
  return !result.error && result.status === 0;
}

function resolvePython(requested, requestedArgs) {
  if (requested) {
    if (!isRealPython3(requested, requestedArgs)) {
      fail('--python ' + requested + ' ' + requestedArgs.join(' ') + ' is not a working Python 3 interpreter');
    }
    return { exe: requested, args: requestedArgs };
  }
  const envPython = process.env.WX_PYTHON;
  if (envPython) {
    if (!isRealPython3(envPython, [])) {
      fail('WX_PYTHON=' + envPython + ' is not a working Python 3 interpreter');
    }
    return { exe: envPython, args: [] };
  }
  const candidates = [
    { exe: 'python3', args: [] },
    { exe: 'python', args: [] },
  ];
  if (process.platform === 'win32') candidates.push({ exe: 'py', args: ['-3'] });
  for (const candidate of candidates) {
    if (isRealPython3(candidate.exe, candidate.args)) return candidate;
  }
  fail('No Python 3 interpreter found. Pass --python <exe>, set WX_PYTHON, or install python3/python' +
    (process.platform === 'win32' ? '/py -3.' : '.'));
  return null; // unreachable
}

// --- Main ------------------------------------------------------------------

function main() {
  const { python, pythonArgs } = parseArgs(process.argv.slice(2));
  // Resolve Python before the long Node run so a missing interpreter fails fast.
  const pythonRuntime = resolvePython(python, pythonArgs);

  const jsDir = path.join(root, 'js');
  const scripts = fs.readdirSync(jsDir).filter(f => f.endsWith('.js')).sort()
    .map(f => path.join(jsDir, f));
  scripts.push(path.join(root, 'sw.js'));
  for (const script of scripts) checkSyntax(script);

  // Same order as tests/verify.ps1.
  const nodeTests = [
    ['forecast-periods.test.js', 'Extended forecast period regression failed'],
    ['shell-accounting.test.js', 'Offline-shell reservation accounting regression failed'],
    ['measure.test.js', 'Measure tool regression test failed'],
    ['sw-install.test.js', 'Service-worker regression test failed'],
    ['selftest-bootstrap.test.js', 'Self-test worker bootstrap regression test failed'],
    ['shell-budget.test.js', 'Offline-shell budget invariant failed'],
    ['location-races.test.js', 'Location race regression test failed'],
    ['share-link.test.js', 'Share-link build/parse test failed'],
    ['gazetteer-search.test.js', 'Offline gazetteer city/ZIP search regression test failed'],
    ['core-lifecycle.test.js', 'Core lifecycle regression test failed'],
    ['cross-tab-accounting.test.js', 'Cross-tab accounting regression test failed'],
    ['no-lock-ledger.test.js', 'No-lock ledger identity regression test failed'],
    ['fetch-body-lifetime.test.js', 'Fetch body-lifetime regression test failed'],
    ['slow-download-timeout.test.js', 'Slow-download idle timeout / single-charge test failed'],
    ['ui-boot.test.js', 'UI boot-order regression test failed'],
    ['ui-service-worker.test.js', 'UI/service-worker lifecycle regression test failed'],
    ['ui-accessibility-layout.test.js', 'UI accessibility/layout regression test failed'],
    ['css-contrast.test.js', 'CSS token contrast regression test failed'],
    ['tile-accounting.test.js', 'Tile-accounting regression test failed'],
    ['p2-core.test.js', 'P2 core regression test failed'],
    ['p3-data-alerts.test.js', 'P3 data/alerts regression test failed'],
    ['alerts-regression.test.js', 'Alerts safety regression test failed'],
    ['emergency-tags.test.js', 'Emergency tag test failed'],
    ['conditions-regressions.test.js', 'Conditions regression test failed'],
    ['conditions-metadata.test.js', 'Conditions metadata/clock/remap regression test failed'],
    ['conditions-units.test.js', 'Conditions units/pressure/station-report regression test failed'],
    ['accounting-occurrence.test.js', 'Request-occurrence accounting regression test failed'],
    ['mapview-safety.test.js', 'Map-view cap/schema regression test failed'],
    ['mapgl.test.js', 'MapLibre L-shim regression test failed'],
    ['spc-layers.test.js', 'SPC outlook/storm-report regression test failed'],
    ['view-spend.test.js', 'View-spend gate regression test failed'],
    ['radar-freshness.test.js', 'Radar freshness/transport regression test failed'],
    ['radar-p3.test.js', 'P3 radar regression test failed'],
    ['radar-core-regressions.test.js', 'Radar/core ownership regression test failed'],
    ['radar-lifecycle.test.js', 'Radar lifecycle/tile-health regression test failed'],
    ['radar-data-saver.test.js', 'Radar data-saver tile-size regression test failed'],
    ['radar-site-history.test.js', 'Radar kept single-site scans regression test failed'],
    ['satellite.test.js', 'Satellite/solar regression test failed'],
    ['audit-2026-09-05.probe.js', 'I-series/conditions state-ownership/GOES overlay regression test failed'],
  ];
  for (const [name, message] of nodeTests) {
    runNode(path.join(__dirname, name), message);
  }

  // verify-python-runtime.test.ps1 tests PowerShell code; it stays in
  // verify.ps1 only (Windows-only, no PowerShell on the cloud VM).
  console.log('SKIP verify-python-runtime.test.ps1 in run-all.js (PowerShell-only; tests/verify.ps1 runs it on Windows)');

  const hardeningTest = path.join(__dirname, 'server-hardening.test.py');
  const pyResult = spawnSync(pythonRuntime.exe, [...pythonRuntime.args, hardeningTest],
    { stdio: 'inherit', cwd: root });
  if (pyResult.error) fail('Server hardening regression test failed: ' + pyResult.error.message);
  if (pyResult.status !== 0) fail('Server hardening regression test failed');

  console.log('PASS JavaScript syntax, service-worker, UI, multi-tab accounting, network lifetime, map, conditions, radar, satellite, and server checks');
  console.log('Next: serve with serve.py and open /selftest.html for browser regressions.');
}

main();
