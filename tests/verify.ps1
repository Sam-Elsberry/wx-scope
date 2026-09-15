param(
  [string]$NodePath = 'node',
  [string]$PythonPath = '',
  [string[]]$PythonArgs = @()
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'python-runtime.ps1')
$pythonRuntime = Resolve-PythonInvocation -PythonPath $PythonPath -PythonArguments $PythonArgs
$resolvedPythonArgs = @($pythonRuntime.Arguments)
$scripts = Get-ChildItem -LiteralPath (Join-Path $root 'js') -Filter '*.js' | Sort-Object Name
$scripts += Get-Item -LiteralPath (Join-Path $root 'sw.js')

foreach ($script in $scripts) {
  & $NodePath --check $script.FullName
  if ($LASTEXITCODE -ne 0) { throw "Syntax check failed: $($script.Name)" }
}

& $NodePath (Join-Path $PSScriptRoot 'shell-accounting.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Offline-shell reservation accounting regression failed' }

& $NodePath (Join-Path $PSScriptRoot 'sw-install.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Service-worker regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'selftest-bootstrap.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Self-test worker bootstrap regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'shell-budget.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Offline-shell budget invariant failed' }

& $NodePath (Join-Path $PSScriptRoot 'location-races.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Location race regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'core-lifecycle.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Core lifecycle regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'cross-tab-accounting.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Cross-tab accounting regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'no-lock-ledger.test.js')
if ($LASTEXITCODE -ne 0) { throw 'No-lock ledger identity regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'fetch-body-lifetime.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Fetch body-lifetime regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'ui-boot.test.js')
if ($LASTEXITCODE -ne 0) { throw 'UI boot-order regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'ui-service-worker.test.js')
if ($LASTEXITCODE -ne 0) { throw 'UI/service-worker lifecycle regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'ui-accessibility-layout.test.js')
if ($LASTEXITCODE -ne 0) { throw 'UI accessibility/layout regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'tile-accounting.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Tile-accounting regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'p2-core.test.js')
if ($LASTEXITCODE -ne 0) { throw 'P2 core regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'p3-data-alerts.test.js')
if ($LASTEXITCODE -ne 0) { throw 'P3 data/alerts regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'alerts-regression.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Alerts safety regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'conditions-regressions.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Conditions regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'conditions-metadata.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Conditions metadata/clock/remap regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'accounting-occurrence.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Request-occurrence accounting regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'mapview-safety.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Map-view cap/schema regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'radar-freshness.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Radar freshness/transport regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'radar-p3.test.js')
if ($LASTEXITCODE -ne 0) { throw 'P3 radar regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'radar-core-regressions.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Radar/core ownership regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'radar-lifecycle.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Radar lifecycle/tile-health regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'satellite.test.js')
if ($LASTEXITCODE -ne 0) { throw 'Satellite/solar regression test failed' }

& $NodePath (Join-Path $PSScriptRoot 'audit-2026-09-05.probe.js')
if ($LASTEXITCODE -ne 0) { throw 'I-series/conditions state-ownership/GOES overlay regression test failed' }

& (Join-Path $PSScriptRoot 'verify-python-runtime.test.ps1')
if ($LASTEXITCODE -ne 0) { throw 'Python runtime resolution regression test failed' }

& $pythonRuntime.Executable @resolvedPythonArgs (Join-Path $PSScriptRoot 'server-hardening.test.py')
if ($LASTEXITCODE -ne 0) { throw 'Server hardening regression test failed' }

Write-Host 'PASS JavaScript syntax, service-worker, UI, multi-tab accounting, network lifetime, map, conditions, radar, satellite, and server checks'
Write-Host 'Next: serve with serve.py and open /selftest.html for browser regressions.'
