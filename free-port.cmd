@echo off
rem WX-SCOPE port cleanup. Double-click this when run.cmd/serve.py refuses to
rem start because a previous server didn't shut down cleanly and is still
rem holding http://localhost:%PORT%.
rem
rem This force-terminates whatever process currently owns that port. That is
rem destructive to that process specifically -- anything else it happened to
rem be doing stops too -- so only run this when you're sure it's a leftover
rem WX-SCOPE server and not something else that happens to be using the port.
rem
rem Optionally pass a port number to check instead of the default:
rem   free-port.cmd 9000

setlocal
set PORT=8777
if not "%~1"=="" set PORT=%~1

echo.
echo   Checking port %PORT% ...
echo.

powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort %PORT% -State Listen -ErrorAction SilentlyContinue; if (-not $c) { Write-Host 'Nothing is listening on port %PORT%.' } else { $c.OwningProcess | Sort-Object -Unique | ForEach-Object { $p = Get-Process -Id $_ -ErrorAction SilentlyContinue; $name = if ($p) { $p.ProcessName } else { 'unknown' }; Write-Host ('Stopping PID ' + $_ + ' (' + $name + ')...'); Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }; Write-Host 'Done -- port %PORT% should be free now.' }"

echo.
pause
