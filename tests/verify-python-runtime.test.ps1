$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'python-runtime.ps1')

$pythonLayout = Resolve-PythonInvocation -FindCommand {
  param($Name)
  if ($Name -eq 'python') { [pscustomobject]@{ Source = 'C:\Python312\python.exe' } }
}
if ($pythonLayout.Executable -ne 'C:\Python312\python.exe' -or
    @($pythonLayout.Arguments).Count -ne 0) {
  throw 'python-on-PATH layout did not resolve to the python executable'
}

$launcherLayout = Resolve-PythonInvocation -FindCommand {
  param($Name)
  if ($Name -eq 'py') { [pscustomobject]@{ Source = 'C:\Windows\py.exe' } }
}
if ($launcherLayout.Executable -ne 'C:\Windows\py.exe' -or
    @($launcherLayout.Arguments).Count -ne 1 -or $launcherLayout.Arguments[0] -ne '-3') {
  throw 'py-launcher-only layout did not resolve to py -3'
}

$legacyOverride = Resolve-PythonInvocation -PythonPath 'py -3'
if ($legacyOverride.Executable -ne 'py' -or $legacyOverride.Arguments[0] -ne '-3') {
  throw 'the documented -PythonPath "py -3" override was not split safely'
}

$literalOverride = Resolve-PythonInvocation -PythonPath 'C:\Program Files\Python\python.exe' `
  -PythonArguments @('-I')
if ($literalOverride.Executable -ne 'C:\Program Files\Python\python.exe' -or
    $literalOverride.Arguments[0] -ne '-I') {
  throw 'an explicit executable path with spaces was not kept literal'
}

Write-Host 'PASS verification wrapper resolves python and Windows py -3 layouts'
