#!/bin/bash
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
repo=zhengyazhao/devdesk-ai
base="https://github.com/$repo/releases"
resources="$(cd "$(dirname "$0")" && pwd)"
verifier="$resources/../MacOS/gh"

verify() {
  # Never read local gh credentials, aliases, environment overrides or network trust data.
  local home result=0
  home="$(mktemp -d)"
  env -i PATH="$PATH" HOME="$home" GH_NO_UPDATE_NOTIFIER=1 GH_NO_EXTENSION_UPDATE_NOTIFIER=1 \
    "$verifier" attestation verify "$1" --bundle "$2" --repo "$repo" \
      --custom-trusted-root "$resources/trusted-root.jsonl" \
      --cert-identity "https://github.com/$repo/.github/workflows/release-on-main.yml@refs/heads/main" \
      --source-ref refs/heads/main --deny-self-hosted-runners \
      --predicate-type https://slsa.dev/provenance/v1 || result=$?
  rm -rf "$home"
  return "$result"
}

fetch() {
  local limit=45
  if [[ "$2" == *.dmg ]]; then limit=1200; fi
  curl -q -fsSL --proto '=https' --max-redirs 6 --connect-timeout 12 --speed-limit 256 --speed-time 30 --max-time "$limit" \
    --retry 1 --max-filesize "$1" "$base/$2" -o "$3"
}

case "$1" in
  verify) verify "$2" "$3" ;;
  check) fetch 4096 latest/download/update.json "$2/update.json" ;;
  download|stage)
    version="$2"
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 1
    dir="$3"
    dmg="$dir/DevDesk-AI-$version.dmg"
    proof="$dir/provenance.json"
    if [[ "$1" == download ]]; then
      fetch 2097152 "download/v$version/provenance.json" "$proof"
      fetch 209715200 "download/v$version/DevDesk-AI-$version.dmg" "$dmg"
      touch "$dir/verifying"
      verify "$dmg" "$proof" || exit 90
      exit
    fi
    # Revalidate after deferral. Never mount an unverified disk image.
    verify "$dmg" "$proof"
    mount="$(mktemp -d)"
    trap 'hdiutil detach "$mount" >/dev/null 2>&1 || true; rmdir "$mount" 2>/dev/null || true' EXIT
    hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$mount" "$dmg" >/dev/null
    app="$mount/DevDesk AI.app"
    [[ -d "$app" && ! -L "$app" && ! -e "$4" ]]
    ditto "$app" "$4"
    codesign --verify --deep --strict "$4"
    plist="$4/Contents/Info.plist"
    [[ "$(plutil -extract CFBundleIdentifier raw "$plist")" == dev.devdesk.ai ]]
    [[ "$(plutil -extract CFBundleVersion raw "$plist")" == "$version" ]]
    [[ "$(plutil -extract CFBundleShortVersionString raw "$plist")" == "$version" ]]
    ;;
  *) exit 1 ;;
esac
