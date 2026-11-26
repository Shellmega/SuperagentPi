@echo off
setlocal
cd /d "%~dp0" || exit /b 1
if exist "runtime\node.exe" (
  "runtime\node.exe" "tools\launch.mjs" %*
) else (
  node "tools\launch.mjs" %*
)
if errorlevel 1 (
  echo The workbench could not start. See the message above.
  if "%~1"=="" pause
  exit /b 1
)
