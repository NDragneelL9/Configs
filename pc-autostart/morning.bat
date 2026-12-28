@echo off
REM ============================================================
REM  "Morning apps" - run by the scheduled task "Morning apps"
REM  ~30 s after logon (trigger: at logon, delay PT30S).
REM  The PC itself is powered on at RTC_TIME by the UEFI RTC
REM  alarm (wake from S5: BIOS "Wake on RTC", ErP disabled).
REM
REM  Machine-specific values - change them HERE and in the BIOS.
REM  RTC_TIME must equal the BIOS alarm time (10:15 until
REM  2026-12-20, 10:00 since): both guards below are built on it.
set "RTC_TIME=10:00"
set "RTC_BOOT_TOLERANCE=00:03"
set "WINDOW_END=11:00"
REM
REM  Guard A: everything below runs ONLY inside the window
REM  RTC_TIME..WINDOW_END (the RTC wake or a manual boot after
REM  it): the apps AND the final lock. Before RTC_TIME or from
REM  WINDOW_END on (manual logon, user is present) the script
REM  exits immediately: no apps, no lock.
REM  Guard B (2026-12-13): on Saturday/Sunday inside the window
REM  NO apps are launched at all - the flow goes to "weekend".
REM  Holidays: add dates to the same one-liner.
REM  Weekend power-off (2026-12-20): the BIOS RTC alarm is daily
REM  (the UEFI has no weekday setting), so on Sat/Sun the PC is
REM  still powered on at RTC_TIME - and this script powers it
REM  right back off. Only the RTC boot qualifies: the script
REM  time must still be inside RTC_TIME..RTC_TIME+RTC_BOOT_TOLERANCE
REM  (RTC alarm + POST + autologon + 30 s task delay = RTC+55..60 s
REM  in practice; a slow POST is tolerated, a later manual boot
REM  is not). A weekend logon that is NOT the RTC boot only
REM  locks, as before.
REM  Full paths: powershell/ping/shutdown/rundll32 must resolve
REM  the same way regardless of the task's PATH.
REM  Pauses use ping, not timeout.exe: timeout requires an
REM  interactive console stdin and fails when stdin is
REM  redirected (e.g. by a task host); ping works everywhere.
REM  Comments in English only: cmd codepage mangles Cyrillic.
REM ============================================================

REM Guard A: outside the RTC window -> exit, no apps, no lock.
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "if ((Get-Date).TimeOfDay -lt [timespan]'%RTC_TIME%' -or (Get-Date).TimeOfDay -ge [timespan]'%WINDOW_END%') { exit 1 }"
if errorlevel 1 goto end

REM Guard B: weekend -> no apps; lock, or power off if this is the RTC boot.
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "if ((Get-Date).DayOfWeek -in 'Saturday','Sunday') { exit 1 }"
if errorlevel 1 goto weekend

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
:lock
%SystemRoot%\System32\rundll32.exe user32.dll,LockWorkStation
goto end

REM Weekend, see the header. Guard A already guarantees "not before
REM RTC_TIME", so only the upper bound of the RTC-boot signature is
REM checked here: RTC_TIME + RTC_BOOT_TOLERANCE or later = the PC
REM was booted by hand.
:weekend
%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "if ((Get-Date).TimeOfDay -ge ([timespan]'%RTC_TIME%').Add([timespan]'%RTC_BOOT_TOLERANCE%')) { exit 1 }"
if errorlevel 1 goto lock
REM Unattended RTC boot, nothing was started: lock first (a shutdown
REM that ever gets blocked must not leave an open desktop), then power
REM off. Graceful shutdown - /t 0, no /f: at /t greater than 0 Windows
REM implies /f and kills unsaved work. If this console is still alive
REM 45 s later, the graceful attempt is being blocked by an app (the
REM "app is preventing shutdown" screen) - nobody is here, so force it.
REM A successful shutdown kills this console long before the 45 s.
%SystemRoot%\System32\rundll32.exe user32.dll,LockWorkStation
%SystemRoot%\System32\ping.exe -n 3 127.0.0.1 >nul
%SystemRoot%\System32\shutdown.exe /s /t 0
%SystemRoot%\System32\ping.exe -n 46 127.0.0.1 >nul
%SystemRoot%\System32\shutdown.exe /s /f /t 0
goto end

:end
