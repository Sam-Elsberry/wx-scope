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

# verify-python-runtime.test.ps1 throws (with $ErrorActionPreference = 'Stop')
# on failure rather than setting an exit code, and nothing native has run yet
# to give $LASTEXITCODE a meaningful value here, so let the throw propagate
# instead of checking $LASTEXITCODE.
& (Join-Path $PSScriptRoot 'verify-python-runtime.test.ps1')

$runAllArgs = @((Join-Path $PSScriptRoot 'run-all.js'), '--python', $pythonRuntime.Executable)
foreach ($arg in $resolvedPythonArgs) { $runAllArgs += @('--python-arg', $arg) }

& $NodePath @runAllArgs
if ($LASTEXITCODE -ne 0) { throw 'tests/run-all.js failed' }
