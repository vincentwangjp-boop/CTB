@echo off
cd /d "%~dp0"
if exist "node_modules\electron\dist\electron.exe" (
  start "" "node_modules\electron\dist\electron.exe" "." --ctb988-shared-client
  exit /b 0
)
for /d %%D in (*) do (
  if exist "%%D\node_modules\electron\dist\electron.exe" (
    cd /d "%%D"
    start "" "node_modules\electron\dist\electron.exe" "." --ctb988-shared-client
    exit /b 0
  )
)
echo electron.exe not found. Please put this file inside the 3-CTB folder.
pause
