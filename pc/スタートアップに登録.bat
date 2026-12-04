@echo off
setlocal
set "IVM_PC_DIR=%~dp0"
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $launcher=Get-ChildItem -LiteralPath $env:IVM_PC_DIR -Filter '*.bat' | Where-Object { $_.Name.StartsWith([string][char]0x97F3) } | Select-Object -First 1; if(!$launcher){throw 'Music Station launcher was not found.'}; $folder=[Environment]::GetFolderPath('Startup'); $file=Join-Path $folder ($launcher.BaseName+'.lnk'); $shell=New-Object -ComObject WScript.Shell; $link=$shell.CreateShortcut($file); $link.TargetPath=$launcher.FullName; $link.WorkingDirectory=$launcher.DirectoryName; $link.WindowStyle=7; $link.Save(); Write-Host 'Startup shortcut was created.'"
if errorlevel 1 pause
