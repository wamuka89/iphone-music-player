@echo off
setlocal
set "IVM_PC_DIR=%~dp0"
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $launcher=Get-ChildItem -LiteralPath $env:IVM_PC_DIR -Filter '*.bat' | Where-Object { $_.Name.StartsWith([string][char]0x97F3) } | Select-Object -First 1; if(!$launcher){throw 'Music Station launcher was not found.'}; $folder=[Environment]::GetFolderPath('Startup'); $file=Join-Path $folder ($launcher.BaseName+'.lnk'); if(Test-Path -LiteralPath $file){Remove-Item -LiteralPath $file}; Write-Host 'Startup shortcut was removed.'"
if errorlevel 1 pause
