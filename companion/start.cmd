@echo off
rem Starts the Transcriber companion. The first start installs it; see README.md.
setlocal
rem Without this, Windows would prefer programs from the folder this was started in.
set "NoDefaultCurrentDirectoryInExePath=1"
for %%P in ("py -3" "python" "python3") do (
  %%~P -c "import sys; sys.exit(sys.version_info < (3, 11))" >nul 2>nul && set "PYTHON=%%~P" && goto start
)
echo The companion needs Python 3.11 or newer: https://www.python.org/downloads/
pause
exit /b 1

:start
%PYTHON% "%~dp0start.py" %*
set "RESULT=%ERRORLEVEL%"
rem Keeps the message readable when this was started with a double click.
if not "%RESULT%"=="0" pause
exit /b %RESULT%
