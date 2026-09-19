@echo off
rem WX-SCOPE launcher. Double-click this, or run it from a terminal.
rem Serves this folder over http://localhost:<PORT> and opens a browser at it.
rem Ctrl+C in this window stops the server.

setlocal
set PORT=8777
cd /d "%~dp0"

rem serve.py needs 3.7 or newer, so both branches check the minor version too.
rem A bare "is it Python 3" test used to accept 3.6/3.7/3.8; the launch then
rem worked and the first reload half-loaded with no message. The checks are
rem written without an if-block so the parentheses stay inside quotes.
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
  echo   You do not actually need it: open index.html in this folder directly
  echo   for weather. App install and the offline copy need a server, and some
  echo   browsers also block the street basemap when the page is opened as a file.
  echo.
  echo   To use a server instead, install Python 3.7 or newer from
  echo   https://python.org
  echo   and run this file again.
  echo.
  pause
  del "%PY_CHECK_LOG%" >nul 2>nul
  exit /b 1
)
del "%PY_CHECK_LOG%" >nul 2>nul

echo.
echo   Starting WX-SCOPE on http://localhost:%PORT% ...
echo.

rem serve.py owns browser launch because its server object has already bound
rem successfully at that point. If the port is occupied, no browser opens.
%PY_CMD% serve.py %PORT% --open-browser
if errorlevel 1 (
  echo.
  echo   The interpreter started, but serve.py exited with an error above.
  pause
  exit /b 1
)
