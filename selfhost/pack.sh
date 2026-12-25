#!/usr/bin/env bash
# Packs the app into roommate-rent-<version>.tar.gz. Installed machines download this file to update themselves.
# 把程式包成 roommate-rent-<版本>.tar.gz：已經裝好的機器自動更新時抓的就是這個檔。
#   ./selfhost/pack.sh <輸出資料夾>
set -euo pipefail
OUT="$(mkdir -p "${1:?output folder}" && cd "$1" && pwd)"
cd "$(dirname "$0")/.."
V="$(sed -n 's/^  "version": "\([0-9.]*\)",$/\1/p' package.json)"
[ -n "$V" ] || { echo "✗ package.json: no version" >&2; exit 1; }
# 同一份檔案清單也寫在 update.mts 的 PARTS
COPYFILE_DISABLE=1 tar -czf "$OUT/roommate-rent-$V.tar.gz" src selfhost public migrations package.json LICENSE
echo "✓ $OUT/roommate-rent-$V.tar.gz"
