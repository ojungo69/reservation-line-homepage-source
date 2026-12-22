#!/usr/bin/env bash
set -euo pipefail

mode="${1:-run}"
case "$mode" in
  run|--verify) ;;
  *) echo "usage: $0 [run|--verify]" >&2; exit 2 ;;
esac

# Keep the caller's Xcode; fall back only when the selected tools cannot run xcodebuild.
if [[ -z "${DEVELOPER_DIR:-}" ]] && ! /usr/bin/xcodebuild -version >/dev/null 2>&1; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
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

xcodebuild -quiet -project "$root/$name.xcodeproj" -scheme "$name" \
  -configuration Debug -destination "platform=macOS,arch=$(uname -m)" \
  -derivedDataPath "$derived" build

while IFS= read -r pid; do
  kill -TERM "$pid" 2>/dev/null || true
done < <(local_pids)
for _ in {1..50}; do
  [[ -n "$(local_pids)" ]] || break
  sleep 0.2
done
if [[ -n "$(local_pids)" ]]; then
  echo "前のアプリが終了しません。アプリを終了してから、もう一度実行してください。" >&2
  exit 1
fi

/usr/bin/open -n "$bundle"
[[ "$mode" == --verify ]] || exit 0

# The old copy is gone, so any process found here was started above.
for _ in {1..50}; do
  sleep 0.2
  pid="$(local_pids)"
  if [[ -n "$pid" ]]; then
    sleep 1
    if [[ "$(local_pids)" == "$pid" ]]; then
      echo "起動を確認しました  $bundle"
      exit 0
    fi
    break
  fi
done
echo "起動を確認できませんでした  $bundle" >&2
exit 1
