# Раскатка утреннего автостарта ПК на новой машине (Windows).
# Копирует morning.bat в C:\Scripts, регистрирует задачу "Morning apps"
# (триггер: вход в систему, задержка 30 с) и выключает сон по простою (AC/DC = 0).
# Идемпотентный: установленное пропускается; дрейф morning.bat — WARN:
# живая версия на машине главнее (забрать дрейф: bash sync.sh) или -Force.
# НЕ автоматизирует (машинно-зависимое/ручное): BIOS Platform Power,
# автологон netplwiz — см. pc-autostart/README.md.
# Запуск из корня клона: pwsh -ExecutionPolicy Bypass -File pc-autostart/setup.ps1 [-Force]

param([switch]$Force)

$ErrorActionPreference = 'Stop'

$taskName = 'Morning apps'
$batDir   = 'C:\Scripts'
$liveBat  = Join-Path $batDir 'morning.bat'
$repoBat  = Join-Path $PSScriptRoot 'morning.bat'

# --- 1. morning.bat -> C:\Scripts ---
if (-not (Test-Path $repoBat)) { throw "$repoBat не найден — запускай из корня клона репо" }
New-Item -ItemType Directory -Force -Path $batDir | Out-Null
if (Test-Path $liveBat) {
  if (-not (Compare-Object (Get-Content $repoBat) (Get-Content $liveBat))) {
    "skip: morning.bat уже на месте"
  } elseif ($Force) {
    Copy-Item $repoBat $liveBat -Force
    "updated: $liveBat (перезаписан из репо, -Force)"
  } else {
    "WARN: $liveBat отличается от репо — живая версия на машине главнее:"
    "      осознанный дрейф забери в репо (bash sync.sh) или перезапиши с -Force"
  }
} else {
  Copy-Item $repoBat $liveBat
  "copied: morning.bat -> $liveBat"
}

# --- 2. Задача "Morning apps" (админ не нужен; при Access denied — от админа) ---
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
  $cmd = ($existing.Actions | Select-Object -First 1).Execute
  if ($cmd -and ($cmd -ne $liveBat)) {
    "WARN: задача `"$taskName`" уже есть, но запускает `"$cmd`", а не `"$liveBat`""
  } else {
    "skip: задача `"$taskName`" уже зарегистрирована ($($existing.State))"
  }
} else {
  $action  = New-ScheduledTaskAction -Execute $liveBat
  # Триггер "При входе", а не "Ежедневно в 10:00": GUI-приложениям нужна сессия
  # пользователя; временной триггер без вошедшего не срабатывает и не догоняет.
  # Галку "Будить компьютер" не ставить: из S5 будит только UEFI RTC.
  # Если -User не примет имя (учётка Microsoft) — убери -User (сработает на любой вход).
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $trigger.Delay = 'PT30S'   # дать рабочему столу подняться
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
    -Description 'Автозапуск приложений после входа (ПК будит RTC в UEFI в 10:00). Guard 10:00-11:00, только будни; сб/вс — без приложений, RTC-бут гасится (блокировка + shutdown /s /t 0).' | Out-Null
  "registered: задача `"$taskName`" (триггер: вход, задержка 30 с)"
}

# --- 3. Сон по простою: выключен совсем (AC и DC = 0). Решение 2026-12-08:
# без присутствия ПК висит на заблокированном экране. Промежуточный вариант
# «AC 30 мин» (2026-12-07) не взлетел: Chrome с чат-вкладкой держал power
# requests и блокировал S3. 0 = никогда. ---
$q = (powercfg /q SCHEME_CURRENT SUB_SLEEP STANDBYIDLE | Out-String)
if ($q -match 'Current AC Power Setting Index:\s*0x([0-9a-fA-F]+)') {
  $acSleep = [Convert]::ToInt64($Matches[1], 16)
  if ($acSleep -eq 0) {
    "skip: сон по простою уже выключен (0)"
  } else {
    powercfg /change standby-timeout-ac 0
    powercfg /change standby-timeout-dc 0
    "sleep: $acSleep с -> никогда (AC+DC)"
  }
} else {
  "WARN: не смог прочитать STANDBYIDLE — выключи сон по простою руками: powercfg /change standby-timeout-ac 0; powercfg /change standby-timeout-dc 0"
}

""
"Готово. Осталось вручную (машинно-зависимое) — детали в pc-autostart/README.md:"
"1. BIOS (Settings -> Platform Power): Wake on RTC = Enabled (Date 0, 10:00 — то же время,"
"   что RTC_TIME в шапке morning.bat),"
"   ErP = Disabled, Restore AC Power Loss = Power Off, Wake on LAN / Power On By PCI-E = Disabled."
"2. Автологон (вариант B): DevicePasswordLessBuildVersion = 0 (см. README), затем"
"   netplwiz -> снять галку -> ввести ПАРОЛЬ (не PIN). Пароль в репо не хранится."
"3. Тест: будильник BIOS на +5 минут -> Завершение работы -> ПК включился сам."
"   Утром: приложения открылись; Get-ScheduledTaskInfo 'Morning apps' -> LastTaskResult = 0."
"   В сб/вс RTC-бут гасится сам (~10:01, User32 1074 в System) — см. README, раздел Грабли."
