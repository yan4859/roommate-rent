#!/usr/bin/env bash
# 在真的 Linux（有 systemd）上：安裝、自動更新、換到壞的版本再退回。會真的裝進系統，只在測試用的機器上跑。
#   sudo ./test/install.sh                    從這一份裝起，再更新到下一個版本
#   sudo ./test/install.sh <舊版的資料夾>     從舊版裝起，更新到這一份（發行前用：確認已經裝好的機器換得過來）
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"; OLD="${1:-$HERE}"
[ ! -e /opt/roommate-rent ] || { echo "✗ Roommate Rent is already installed here. This test is for a throwaway machine"; exit 1; }
T="$(mktemp -d)"; URL=http://127.0.0.1:8799
version() { sed -n 's/^  "version": "\([0-9.]*\)",$/\1/p' "$1/package.json"; }
running() { curl -fsS http://127.0.0.1:8787/app.js | sed -n 's/^const VERSION = "\([0-9.]*\)".*/\1/p'; }
ok() { echo "  ✓ $1"; }
bad() { echo "  ✗ $1"; systemctl status roommate-rent roommate-rent-update --no-pager || true; journalctl -u roommate-rent -u roommate-rent-update -n 60 --no-pager || true; exit 1; }
# release <版本> <來源資料夾>：在這台機器上假裝發行一版
release() {
  mkdir -p "$T/site/$1"; bash "$2/selfhost/pack.sh" "$T/site/$1" >/dev/null
  (cd "$T/site/$1" && sha256sum ./*.tar.gz | sed 's# \./# #' > SHA256SUMS)
  local f="roommate-rent-$1.tar.gz"
  cat > "$T/site/releases" <<JSON
[{"tag_name":"v$1","draft":false,"prerelease":false,"published_at":"2026-01-01T00:00:00Z","assets":[
  {"name":"$f","browser_download_url":"$URL/$1/$f"},{"name":"SHA256SUMS","browser_download_url":"$URL/$1/SHA256SUMS"}]}]
JSON
}
# bump <要加多少>：複製這一份，把版本號往上加
bump() {
  local v; v="$(version "$HERE")"; v="${v%.*}.$(( ${v##*.} + $1 ))"
  mkdir "$T/$v"; (cd "$HERE" && cp -R src selfhost public migrations package.json LICENSE "$T/$v/")
  sed -i "s/^  \"version\": .*/  \"version\": \"$v\",/" "$T/$v/package.json"; sed -i "s/^const VERSION = \"[^\"]*\"/const VERSION = \"$v\"/" "$T/$v/public/app.js"
  echo "$v"
}
home() { curl -fsS "http://127.0.0.1:8787/api/h/$code/overview" | grep -q '"view":"none"'; }

RR_LANG=en AUTO_UPDATE=1 bash "$OLD/selfhost/install-linux.sh"
[ "$(running)" = "$(version "$OLD")" ] || bad "installed"
code="$(curl -fsS -X POST -H 'content-type: application/json' -d '{"lang":"en"}' http://127.0.0.1:8787/api/demo | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"
[ -n "$code" ] && home || bad "demo home"
ok "Installed $(running), with a demo home"

mkdir -p "$T/site" /etc/systemd/system/roommate-rent-update.service.d
printf '[Service]\nEnvironment=RELEASES_URL=%s/releases\n' "$URL" > /etc/systemd/system/roommate-rent-update.service.d/test.conf
systemctl daemon-reload
(cd "$T/site" && exec python3 -m http.server 8799 --bind 127.0.0.1 >/dev/null 2>&1) & WEB=$!
trap 'kill $WEB; rm -rf "$T" /etc/systemd/system/roommate-rent-update.service.d' EXIT
sleep 1

if [ "$OLD" != "$HERE" ] && [ "$(version "$OLD")" != "$(version "$HERE")" ]; then NEW="$(version "$HERE")"; release "$NEW" "$HERE"
else NEW="$(bump 1)"; release "$NEW" "$T/$NEW"; fi
systemctl start roommate-rent-update || bad "update to $NEW"
[ "$(running)" = "$NEW" ] && home || bad "update to $NEW"
ok "Updated itself to $NEW, the demo home is still there"
[ "$(stat -c %U /var/lib/roommate-rent/roommate-rent.sqlite)" = roommate-rent ] && ! ls /var/lib/roommate-rent/*before-update* 2>/dev/null || bad "data folder"
[ -z "$(find /opt/roommate-rent -not -user root)" ] && [ "$(find /opt/roommate-rent -maxdepth 1 -type d -name 'app-*' | wc -l)" = 1 ] || bad "app folder"
ok "Files belong to the right users, nothing left over"

BROKEN="$(bump 2)"
echo 'CREATE TABLE broken (a INTEGER);' > "$T/$BROKEN/migrations/9999_broken.sql"
sed -i 's/^const server = createServer(/throw new Error("broken");\n&/' "$T/$BROKEN/selfhost/server.ts"
release "$BROKEN" "$T/$BROKEN"
systemctl start roommate-rent-update || bad "going back"
[ "$(running)" = "$NEW" ] && home && grep -q "v$BROKEN" /opt/roommate-rent/update.json || bad "going back"
ok "A broken $BROKEN was undone, the demo home is still there"

if RR_LANG=en bash "$T/$BROKEN/selfhost/install-linux.sh" > "$T/out" 2>&1; then bad "installing a broken version by hand should fail"; fi
grep -q "the previous one is back" "$T/out" && [ "$(running)" = "$NEW" ] && home || { cat "$T/out"; bad "installing a broken version by hand"; }
RR_LANG=zh bash "$HERE/selfhost/install-linux.sh" > "$T/out" 2>&1 && home || { cat "$T/out"; bad "installing by hand again"; }
ok "Installing by hand: a broken version goes back, a working one replaces it"

ls /var/lib/roommate-rent/backups | grep -q sqlite || bad "backup"
systemctl is-enabled --quiet roommate-rent && systemctl is-active --quiet roommate-rent-update.timer || bad "timer"
ok "Daily backup and nightly check are on"
echo "All passed"
