#!/bin/bash
set -euo pipefail
# Ship gh's offline attestation verifier for both architectures. No user gh install or token.
version=2.108.0
mkdir -p dist
extract() {
  local file="gh_${version}_macOS_$1.zip"
  if [[ ! -f "dist/$file" ]]; then
    curl -fsSL --retry 3 --max-time 300 --proto '=https' \
      "https://github.com/cli/cli/releases/download/v$version/$file" -o "dist/$file.part"
    mv "dist/$file.part" "dist/$file"
  fi
  echo "$2  dist/$file" | shasum -a 256 -c -
  unzip -qo "dist/$file" -d "$3/$1"
}
extract arm64 1d64e18a3b08c9c22109179b4c7e71efee59851afdcf36a67f0dbedbb77dc509 "$1"
extract amd64 6cbee34b495083414c5d24539741b1cd0628ac96f8ee1007ca205f1a4a3f50c4 "$1"
lipo -create "$1"/arm64/*/bin/gh "$1"/amd64/*/bin/gh -output "$2/gh"
codesign --force --sign - "$2/gh"
cp "$1"/arm64/*/LICENSE "$3/gh-LICENSE"
cp macos/trusted-root.jsonl macos/update.sh "$3/"
