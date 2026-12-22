#!/usr/bin/env bash
set -euo pipefail

mode="${1:-run}"
case "$mode" in
  run|--debug|--logs|--telemetry|--verify) ;;
  *) echo "usage: $0 [run|--debug|--logs|--telemetry|--verify]" >&2; exit 2 ;;
esac

export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
name=ReservationDesk
derived="$root/.build/macOS"
bundle="$derived/Build/Products/Debug/$name.app"
binary="$bundle/Contents/MacOS/$name"

# Never close another checkout's build or an installed copy of the app.
local_pids() {
  local pid path
  while IFS= read -r pid; do
    path="$(/bin/ps -p "$pid" -o comm= 2>/dev/null)" || continue
    if [[ "$path" == "$binary" ]]; then printf '%s\n' "$pid"; fi
  done < <(/usr/bin/pgrep -U "$UID" -x "$name" || true)
}

while IFS= read -r pid; do
  kill -TERM "$pid" 2>/dev/null || true
done < <(local_pids)

xcodebuild -quiet -project "$root/$name.xcodeproj" -scheme "$name" \
  -configuration Debug -destination "platform=macOS,arch=$(uname -m)" \
  -derivedDataPath "$derived" build

if [[ "$mode" == --debug ]]; then
  exec xcrun lldb -- "$binary"
fi

/usr/bin/open -n "$bundle"
case "$mode" in
  --logs)
    exec /usr/bin/log stream --info --style compact --predicate 'process == "ReservationDesk"'
    ;;
  --telemetry)
    exec /usr/bin/log stream --info --style compact --predicate 'subsystem == "local.prototype.ReservationDesk"'
    ;;
  --verify)
    for _ in {1..25}; do
      sleep 0.2
      if [[ -n "$(local_pids)" ]]; then
        echo "起動を確認しました  $bundle"
        exit 0
      fi
    done
    echo "起動を確認できませんでした  $bundle" >&2
    exit 1
    ;;
esac
