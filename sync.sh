#!/usr/bin/env bash
# Синк pwsh-профиля, omp-темы и morning.bat с этой машины в этот репозиторий.
# Пара профиль+тема едет вместе: профиль грузит тему из $PSScriptRoot;
# morning.bat — утренний автостарт (pc-autostart/, раскатка setup.ps1).
# Запуск:
#   bash sync.sh          — обновить копии в репо
#   bash sync.sh --check  — проверка дрейфа: свежие копии в temp + diff с репо;
#                           репо не трогает; exit 0 = дрейфа нет, exit 1 = есть
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PS_DIR="$HOME/Documents/PowerShell"

# Живой файл -> его копия в репо, через '|'.
PAIRS=(
  "$PS_DIR/Microsoft.PowerShell_profile.ps1|Microsoft.PowerShell_profile.ps1"
  "$PS_DIR/dragneell9.omp.json|dragneell9.omp.json"
  "C:/Scripts/morning.bat|pc-autostart/morning.bat"
)

# make_snapshot <dst_root> — свежие копии живых файлов в <dst_root>.
# Тот же путь для записи в репо и для --check.
make_snapshot() {
  local root="$1" pair src dst
  for pair in "${PAIRS[@]}"; do
    src="${pair%%|*}"
    dst="${pair#*|}"
    if [ ! -f "$src" ]; then
      echo "ERROR: $src не найден — а это живой рабочий файл" >&2
      exit 1
    fi
    mkdir -p "$root/$(dirname "$dst")"
    cp "$src" "$root/$dst"
  done
}

# check_drift — копии в temp, сравнение с репо.
# Вывод: M <файл> (изменился), + <файл> (вживую есть, в репо нет).
check_drift() {
  local tmp out=""
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT

  make_snapshot "$tmp"

  for pair in "${PAIRS[@]}"; do
    dst="${pair#*|}"
    if [ ! -f "$SCRIPT_DIR/$dst" ]; then
      out+="+ $dst"$'\n'
    elif ! diff -q "$tmp/$dst" "$SCRIPT_DIR/$dst" >/dev/null; then
      out+="M $dst"$'\n'
    fi
  done
  out="${out%$'\n'}"

  if [ -z "$out" ]; then
    echo "Дрейфа нет: копии в репо соответствуют живым файлам."
    exit 0
  fi

  echo "ДРЕЙФ — живые файлы ушли от копий в репо:"
  printf '%s\n' "$out"
  echo
  echo "Если дрейф осознанный: bash sync.sh && git add -A && git commit -m 'sync: pwsh + omp + morning.bat' && git push"
  exit 1
}

case "${1:-}" in
  --check)
    check_drift
    ;;
  "")
    make_snapshot "$SCRIPT_DIR"
    echo "Готово. Дальше: git add -A && git commit -m 'sync: pwsh + omp + morning.bat' && git push"
    ;;
  *)
    echo "usage: bash sync.sh [--check]" >&2
    exit 2
    ;;
esac
