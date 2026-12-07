@echo off
REM ============================================================
REM  "Morning apps" - run by the scheduled task "Morning apps"
REM  ~30 s after logon (trigger: at logon, delay PT30S).
REM  The PC itself is powered on at 10:15 local by the UEFI RTC
REM  alarm (wake from S5: BIOS "Wake on RTC", ErP disabled).
REM
REM  Guard: everything below runs ONLY inside the 10:15-11:00
REM  window (RTC wake at 10:30 or a manual early boot): the
REM  apps AND the final lock. Outside the window (manual logon,
REM  user is present) the script exits immediately: no apps,
REM  no lock.
REM  Full paths: powershell/ping/rundll32 must resolve the same
REM  way regardless of the task's PATH.
REM  Pauses use ping, not timeout.exe: timeout requires an
REM  interactive console stdin and fails when stdin is
REM  redirected (e.g. by a task host); ping works everywhere.
REM  Comments in English only: cmd codepage mangles Cyrillic.
REM ============================================================

%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "if ((Get-Date).TimeOfDay -lt [timespan]'10:15' -or (Get-Date).TimeOfDay -ge [timespan]'11:00') { exit 1 }"
if errorlevel 1 goto end

REM 1) Microsoft Teams (Store/UWP) - heaviest first
start "" explorer.exe "shell:AppsFolder\MSTeams_8wekyb3d8bbwe!MSTeams"
%SystemRoot%\System32\ping.exe -n 6 127.0.0.1 >nul

REM 2) Discord (per-user Squirrel install; Update.exe survives version bumps)
start "" "%LOCALAPPDATA%\Discord\Update.exe" --processStart Discord.exe
%SystemRoot%\System32\ping.exe -n 6 127.0.0.1 >nul

REM 3) Obsidian - MUST be launched via Start-Process (ShellExecute):
REM  a GUI app launched with plain "start" inherits this console's std
REM  handles, prints its update-check log into the console and keeps the
REM  window alive until the app exits; closing the console kills Obsidian
REM  (2026-12-07: window hung ~2 h, Obsidian never showed a window, died
REM  with the console). Start-Process detaches - no console inheritance.
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "Start-Process -FilePath 'C:\Program Files\Obsidian\Obsidian.exe'"
%SystemRoot%\System32\ping.exe -n 6 127.0.0.1 >nul

REM 4) Google Chrome with the morning URL
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" "https://chat.okko.team/okko/"

REM RTC morning autologon is unattended: lock the desktop,
REM launched apps keep running in the locked session.
%SystemRoot%\System32\rundll32.exe user32.dll,LockWorkStation

:end
