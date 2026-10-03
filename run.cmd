@echo off
rem WX-SCOPE launcher. Double-click this, or run it from a terminal.
rem Serves this folder over http://localhost:<PORT>. Open that address in a
rem browser yourself; this file does not launch one.
rem Ctrl+C in this window stops the server.

setlocal
set PORT=8777
cd /d "%~dp0"

rem serve.py needs 3.7 or newer, so both branches check the minor version too.
rem A bare "is it Python 3" test used to accept 3.6/3.7/3.8; the launch then
rem worked and the first reload half-loaded with no message. The checks are
rem written without an if-block so the parentheses stay inside quotes.
rem Inside the if-block below, an unescaped ")" in an echo ends the block early
rem and everything after it runs even when Python was found (the owner's 3.11
rem got "install Python 3.7" that way). Keep parentheses out of those lines;
rem server-hardening.test.py checks it.
set "PY_CMD="
set "PY_CHECK_LOG=%TEMP%\wx-scope-python-check-%RANDOM%.txt"
python -c "import sys; raise SystemExit(0 if sys.version_info.major == 3 and sys.version_info.minor >= 7 else 1)" >nul 2>"%PY_CHECK_LOG%"
if not errorlevel 1 set "PY_CMD=python"
if defined PY_CMD goto :have_python
py -3 -c "import sys; raise SystemExit(0 if sys.version_info.major == 3 and sys.version_info.minor >= 7 else 1)" >nul 2>>"%PY_CHECK_LOG%"
if not errorlevel 1 set "PY_CMD=py -3"
:have_python

if not defined PY_CMD (
  echo.
  echo   No usable Python 3.7 or newer interpreter was found.
  echo   Tried both "python" and the Windows launcher "py -3".
  echo   An older Python 3 does not count: serve.py needs 3.7 or newer, and an
  echo   interpreter below that is rejected here rather than failing on reload.
  echo.
  echo   Interpreter errors:
  type "%PY_CHECK_LOG%"
  echo.
  echo   There is no fallback without it: opening index.html directly as file://
  echo   is not supported, so a working Python 3.7+ interpreter is required.
  echo.
  echo   Install Python 3.7 or newer from
  echo   https://python.org
  echo   and run this file again.
  echo.
  pause
  del "%PY_CHECK_LOG%" >nul 2>nul
  exit /b 1
)
del "%PY_CHECK_LOG%" >nul 2>nul

echo.
echo   Starting WX-SCOPE. Open http://localhost:%PORT% in your browser.
echo.

rem No browser is opened automatically: open the address above in whichever
rem browser you want. serve.py still accepts --open-browser if you add it here.
%PY_CMD% serve.py %PORT%
if errorlevel 1 (
  echo.
  echo   The interpreter started, but serve.py exited with an error above.
  pause
  exit /b 1
)
