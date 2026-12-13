@echo off
setlocal DisableDelayedExpansion
set "EXIT_CODE=1"
pushd "%~dp0" || goto :open_folder_failed

if not exist "package.json" goto :incomplete_project
if not exist "package-lock.json" goto :incomplete_project
if not exist "scripts\reproduce.mjs" goto :incomplete_project
if not exist "bench\full-map.mjs" goto :incomplete_project
if not exist "profiles\shanghai\city.json" goto :incomplete_project
if not exist "data\snapshot.json" goto :incomplete_project

where node.exe >nul 2>nul
if errorlevel 1 if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe" set "PATH=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;%PATH%"
where node.exe >nul 2>nul
if errorlevel 1 (
    echo Node.js was not found. Install Node.js 24 with npm, then try again.
    goto :failed
)
where npm.cmd >nul 2>nul
if errorlevel 1 if exist "%TEMP%\shanghai-node-cli\npm.cmd" set "PATH=%TEMP%\shanghai-node-cli;%PATH%"
where npm.cmd >nul 2>nul
if errorlevel 1 (
    echo npm.cmd was not found. Install Node.js 24 with npm, then try again.
    goto :failed
)
if not defined SHANGHAI_PYTHON if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe" set "SHANGHAI_PYTHON=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe"

node -e "if (!require('./package.json').scripts?.reproduce) process.exit(1)" >nul 2>nul
if errorlevel 1 goto :incomplete_project

set "RUN_ID="
for /f "delims=" %%I in ('node -p "require('node:crypto').randomUUID()"') do set "RUN_ID=double-click-%%I"
if not defined RUN_ID (
    echo Could not create a unique run ID.
    goto :failed
)
set "RESULT_DIR=%CD%\results\workbench\shanghai\%RUN_ID%"
set "REPORT=%RESULT_DIR%\report.html"

echo Running the Shanghai quick check: one round, four configurations.
call npm.cmd --prefix "%CD%" run reproduce -- --city shanghai --mode smoke --route central --run-id "%RUN_ID%"
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" goto :failed

if not exist "%REPORT%" (
    set "EXIT_CODE=1"
    echo The run finished without producing its report.
    goto :failed
)
echo Opening this run's report:
echo "%REPORT%"
start "" "%REPORT%"
if errorlevel 1 (
    set "EXIT_CODE=1"
    echo Could not open the report automatically. Open the file shown above.
    goto :failed
)
popd
exit /b 0

:incomplete_project
echo Project files are missing beside this launcher.
echo Right-click the ZIP and choose "Extract All..." or "Extract to...".
echo Open the extracted folder and double-click reproduce-shanghai.cmd there.
popd
pause
exit /b 1

:failed
if defined RESULT_DIR echo Run records: "%RESULT_DIR%"
echo See the output above and workflow.log if available.
popd
pause
exit /b %EXIT_CODE%

:open_folder_failed
echo Could not open the project folder. Extract the entire ZIP before running.
pause
exit /b 1
