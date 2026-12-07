## Repo includes custom configs
+ Inkdrop custom settings
+ Oh my posh theme
+ bashrc_profile (для Linux-машин, на Windows не используется)
+ pwsh profile + omp theme — синк с машины: `bash sync.sh`, проверка дрейфа: `bash sync.sh --check`
+ init.ps1 — сетап нового ПК под все конфиги (Windows, идемпотентный)
+ pi coding agent config (`pi/`) — backup/restore: `bash pi/backup.sh [--check]` / `bash pi/restore.sh`
+ Утренний автостарт ПК (RTC-будильник в UEFI + автологон + задача "Morning apps") — раскатка: `pwsh -File pc-autostart/setup.ps1`, ручные шаги (BIOS, netplwiz) и детали: `pc-autostart/README.md`
