#!/usr/bin/env bash
# Install Roommate Rent as an always-on service on this Linux machine (Raspberry Pi, old PC). Run it again to update.
# 把合租帳本裝成這台 Linux 機器（樹莓派、舊電腦）的常駐服務。重跑一次就是更新。
#
#   sudo PORT=8787 ./selfhost/install-linux.sh
#
# What it does:
#   1. If Node.js 24+ is missing, downloads the official build from nodejs.org, checks its SHA-256 and puts it in
#      /opt/roommate-rent/node. The system's own Node is left alone.
#   2. Copies the app to /opt/roommate-rent/app. Data lives in /var/lib/roommate-rent. If a new version doesn't run, both the
#      app and the data go back to how they were.
#   3. Creates a no-login user "roommate-rent" and a systemd service: restarts 3 seconds after a crash, starts at boot.
#   4. Writes settings to /etc/roommate-rent.env (kept if it exists). Backs up daily to /var/lib/roommate-rent/backups, 7 kept.
#   5. Adds a nightly check for new versions. It does nothing until you set AUTO_UPDATE=1 in the settings (see update.mts).
# 會做的事：
#   1. 沒有 Node.js 24 以上，就從 nodejs.org 下載官方版、核對 SHA-256，放在 /opt/roommate-rent/node（不動系統的 Node）
#   2. 程式複製到 /opt/roommate-rent/app；資料放 /var/lib/roommate-rent。新版跑不起來時，程式和資料都換回原本的樣子
#   3. 建一個沒有登入權限的使用者 roommate-rent 來跑，交給 systemd：當掉 3 秒後自動重開、開機自動啟動
#   4. 設定寫在 /etc/roommate-rent.env（已經有就不覆蓋），每天自動備份到 /var/lib/roommate-rent/backups，留 7 份
#   5. 每天凌晨檢查新版；設定裡 AUTO_UPDATE=1 才會真的更新（見 update.mts）
#
# Remove／移除：
#   sudo systemctl disable --now roommate-rent roommate-rent-update.timer
#   sudo rm -rf /opt/roommate-rent /usr/local/bin/roommate-rent /etc/systemd/system/roommate-rent.service /etc/systemd/system/roommate-rent-update.*
#   Your data stays in /var/lib/roommate-rent.／資料留在 /var/lib/roommate-rent，要不要刪自己決定。
#
# Messages follow the system language; force one with RR_LANG=en or RR_LANG=zh.／訊息跟著系統語言，也可以用 RR_LANG 指定。
set -euo pipefail

NODE_MAJOR=24
PREFIX=/opt/roommate-rent
DATA_DIR=/var/lib/roommate-rent
ENV_FILE=/etc/roommate-rent.env
UNIT=/etc/systemd/system/roommate-rent.service
SVC_USER=roommate-rent
PORT="${PORT:-8787}"
SRC="$(cd "$(dirname "$0")/.." && pwd)"

case "${RR_LANG:-${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}}" in zh*) ZH=1 ;; *) ZH= ;; esac
# m "English" "中文"
m() { if [ -n "$ZH" ]; then printf '%s' "$2"; else printf '%s' "$1"; fi; }
say() { printf '\n== %s\n' "$*"; }
die() { printf '\n✗ %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "$(m "Run this with sudo: sudo $0" "要用 sudo 執行：sudo $0")"
[ -f "$SRC/selfhost/server.ts" ] || die "$(m "Can't find the app ($SRC/selfhost/server.ts). Run this from the downloaded folder" "找不到程式（$SRC/selfhost/server.ts），請在下載下來的資料夾裡執行")"
command -v systemctl >/dev/null || [ "${NO_SYSTEMD:-}" = 1 ] || die "$(m "This machine has no systemd. Use \"Run it by hand\" in the README instead" "這台機器沒有 systemd；請改用 README 裡「手動執行」的方法")"
for c in curl tar sha256sum; do command -v "$c" >/dev/null || die "$(m "$c is missing (Debian / Raspberry Pi OS: sudo apt install $c)" "缺少 $c（Debian／Raspberry Pi OS：sudo apt install $c）")"; done

# ---------------------------------------------------------------- 1. Node.js
NODE="$PREFIX/node/bin/node"
have_major() { "$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
# 1.0.0 以前的裝法：node 是資料夾，不是連結
if [ -x "$NODE" ] && [ ! -L "$PREFIX/node" ]; then DIR="node-$("$NODE" -v)"; mv "$PREFIX/node" "$PREFIX/$DIR"; ln -s "$DIR" "$PREFIX/node"; fi
if [ -x "$NODE" ] && [ "$(have_major "$NODE")" -ge "$NODE_MAJOR" ]; then
  say "$(m "Node.js is already here: $("$NODE" -v)" "Node.js 已經有了：$("$NODE" -v)")"
else
  case "$(uname -m)" in
    aarch64|arm64) ARCH=arm64 ;;
    x86_64|amd64)  ARCH=x64 ;;
    *) die "$(m "This processor isn't supported ($(uname -m)). On a Raspberry Pi, use the 64-bit Raspberry Pi OS" "不支援這種處理器（$(uname -m)）。樹莓派請用 64 位元的 Raspberry Pi OS")" ;;
  esac
  BASE="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
  say "$(m "Downloading Node.js ${NODE_MAJOR} (${ARCH})" "下載 Node.js ${NODE_MAJOR}（${ARCH}）")"
  curl -fsSL "$BASE/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt"
  FILE="$(grep -oE "node-v[0-9.]+-linux-${ARCH}\.tar\.xz" "$TMP/SHASUMS256.txt" | head -1)"
  [ -n "$FILE" ] || die "$(m "nodejs.org has no Node.js ${NODE_MAJOR} for linux-${ARCH}" "nodejs.org 上找不到 linux-${ARCH} 的 Node.js ${NODE_MAJOR}")"
  if [ -t 2 ]; then curl -fSL --progress-bar "$BASE/$FILE" -o "$TMP/$FILE"; else curl -fsSL "$BASE/$FILE" -o "$TMP/$FILE"; fi
  (cd "$TMP" && grep " $FILE\$" SHASUMS256.txt | sha256sum -c --quiet -) || die "$(m "The download's SHA-256 doesn't match. Nothing was installed" "下載的檔案 SHA-256 對不上，沒有安裝")"
  mkdir -p "$PREFIX"
  # node 是連結，指著 node-v24.x.y；之後自動更新換版時改指到新的
  DIR="$(sed -E 's/-linux-.*//' <<<"$FILE")"
  rm -rf "${PREFIX:?}/node.new" "${PREFIX:?}/${DIR:?}" && mkdir "$PREFIX/node.new"
  tar -xJf "$TMP/$FILE" -C "$PREFIX/node.new" --strip-components=1
  chown -R root:root "$PREFIX/node.new"
  mv "$PREFIX/node.new" "$PREFIX/$DIR"
  [ -L "$PREFIX/node" ] || rm -rf "${PREFIX:?}/node"
  ln -sfn "$DIR" "$PREFIX/node"
  say "$(m "Node.js installed: $("$NODE" -v)" "Node.js 裝好了：$("$NODE" -v)")"
fi

# ---------------------------------------------------------------- 2. 使用者和設定
id "$SVC_USER" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SVC_USER"
mkdir -p "$DATA_DIR/backups"
chown -R "$SVC_USER:$SVC_USER" "$DATA_DIR"
chmod 750 "$DATA_DIR"

if [ ! -f "$ENV_FILE" ]; then
  say "$(m "Writing settings to $ENV_FILE" "寫設定檔 $ENV_FILE")"
  cat > "$ENV_FILE" <<EOF
# Roommate Rent settings／合租帳本的設定
# After editing／改完：sudo systemctl restart roommate-rent
PORT=$PORT
HOST=0.0.0.0
DATA=$DATA_DIR/roommate-rent.sqlite
BACKUP_DIR=$DATA_DIR/backups
BACKUP_KEEP=7
PHOTOS_PER_PERSON=50
# off = no photo uploads／off = 不收照片
PHOTOS=on
# Set to 1 behind Caddy, nginx, Tailscale serve or Cloudflare Tunnel／前面有這些時改成 1
TRUST_PROXY=0
# 1 = install new versions by itself at night／1 = 半夜自動換成新版
AUTO_UPDATE=${AUTO_UPDATE:-0}
EOF
else
  say "$(m "Keeping the existing settings: $ENV_FILE" "設定檔已經有了，不覆蓋：$ENV_FILE")"
fi
PORT="$(grep -E '^PORT=' "$ENV_FILE" | cut -d= -f2)"

# 換版的程式放在 app 外面：它用 root 跑，不能被自動更新換掉（見 update.mts）
install -m 644 "$SRC/selfhost/update.mts" "$PREFIX/update.mts"
mkdir -p /usr/local/bin && install -m 755 "$SRC/selfhost/roommate-rent.sh" /usr/local/bin/roommate-rent
put_app() { RR_LANG="${ZH:+zh}" "$NODE" "$PREFIX/update.mts" --install "$SRC" "$@"; }

[ "${NO_SYSTEMD:-}" = 1 ] && { put_app --no-start; say "$(m "NO_SYSTEMD=1: app copied, no service created" "NO_SYSTEMD=1：只裝程式，不建立服務")"; exit 0; }

# ---------------------------------------------------------------- 3. systemd
if [ "${NO_START:-}" != 1 ] && ! systemctl is-active --quiet roommate-rent && command -v ss >/dev/null && ss -ltnH "sport = :$PORT" | grep -q .; then
  die "$(m "Port $PORT is used by another program. Change PORT in $ENV_FILE, or delete that file and run: sudo PORT=<another number> $0" "連接埠 $PORT 已經有別的程式在用。換一個：改 $ENV_FILE 的 PORT，或刪掉它再用 sudo PORT=<別的號碼> $0")"
fi

say "$(m "Creating the roommate-rent service" "建立服務 roommate-rent")"
cat > "$UNIT" <<EOF
[Unit]
Description=Roommate Rent（合租帳本）
# 不等網路連上：Wi-Fi 慢或斷線時系統會卡在那裡等一兩分鐘；伺服器先跑起來，網路一通就連得到
After=network.target
StartLimitIntervalSec=0

[Service]
User=$SVC_USER
Group=$SVC_USER
EnvironmentFile=$ENV_FILE
ExecStart=$NODE $PREFIX/app/selfhost/server.ts
WorkingDirectory=$PREFIX/app
# 只給「可以用 80 這種小號連接埠」這一項權限（樹莓派映像檔用 80，網址就不用打連接埠）
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
Restart=always
RestartSec=3
# 記憶體上限：正常約 60MB，超過 256MB 一定是出事了，讓 systemd 重開（樹莓派預設沒開記憶體 cgroup，那裡這行不會生效）
MemoryMax=256M
# 只能寫自己的資料夾
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$DATA_DIR

[Install]
WantedBy=multi-user.target
EOF
cat > "${UNIT%.service}-update.service" <<EOF
[Unit]
Description=Roommate Rent: install a new version（換成新版）
After=network.target roommate-rent.service

[Service]
Type=oneshot
ExecStart=$NODE $PREFIX/update.mts
# 下載和解壓縮時不要拖慢正在用的人
Nice=10
IOSchedulingClass=idle
PrivateTmp=yes
ProtectHome=yes
EOF
cat > "${UNIT%.service}-update.timer" <<EOF
[Unit]
Description=Roommate Rent: look for a new version every night（每天凌晨檢查新版）

[Timer]
OnCalendar=*-*-* 04:17
# 開機後也看一次：接完上次換到一半的，也照顧到晚上會關機的機器
OnBootSec=3min

[Install]
WantedBy=timers.target
EOF
# 做映像檔時（NO_START=1）：只設定成開機自動啟動，不在做的那台機器上跑
[ "${NO_START:-}" = 1 ] && { put_app --no-start; systemctl enable roommate-rent roommate-rent-update.timer >/dev/null; say "$(m "NO_START=1: ready, starts at first boot" "NO_START=1：設定好了，第一次開機時啟動")"; exit 0; }
systemctl daemon-reload
systemctl enable roommate-rent >/dev/null

say "$(m "Starting it and checking that it runs" "啟動，確認有在跑")"
if ! put_app; then
  journalctl -u roommate-rent -n 30 --no-pager || true
  if systemctl is-active --quiet roommate-rent && curl -fsS "http://127.0.0.1:$PORT/api/usage" >/dev/null 2>&1; then
    die "$(m "The new version didn't run, so the previous one is back. The last 30 log lines are above" "新版跑不起來，已經換回原本的版本。上面是最後 30 行紀錄")"
  fi
  die "$(m "The service didn't start. The last 30 log lines are above" "服務沒有跑起來，上面是最後 30 行紀錄")"
fi
systemctl enable --now roommate-rent-update.timer >/dev/null
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
[ -n "$IP" ] || IP="$(m "THIS-MACHINE-IP" "這台機器的IP")"
say "$(m "Done! On a phone on the same Wi-Fi, open: http://$IP:$PORT" "好了！同一個 Wi-Fi 的手機打開：http://$IP:$PORT")"
echo "$(m "   Everyone should always use this same address. To a phone, another address is another site and needs a new login." "   全家請固定用同一個網址打開（換網址，手機會當成另一個網站，要重新登入）。")"
echo "$(m "   Logs: journalctl -u roommate-rent -f" "   看紀錄：journalctl -u roommate-rent -f")"
