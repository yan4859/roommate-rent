#!/usr/bin/env bash
# Build a ready-to-boot Raspberry Pi image: the official Raspberry Pi OS Lite (64-bit) plus Roommate Rent.
# 做「插卡就能用」的樹莓派映像檔：官方 Raspberry Pi OS Lite（64 位元）＋合租帳本。
#
#   sudo ./selfhost/pi-image/build.sh <版本> <輸出資料夾>
#
# Runs on arm64 Linux only (it executes commands inside the image). Needs curl jq xz-utils parted e2fsprogs.
# 要在 arm64 的 Linux 上跑（GitHub Actions 的 ubuntu-24.04-arm 就可以），因為要在映像檔裡面執行指令。
# 需要：curl jq xz-utils parted e2fsprogs
#
# 產出：
#   roommate-rent-<版本>-pi-arm64.img.xz       映像檔
#   roommate-rent.rpi-imager-manifest          雙擊就用 Raspberry Pi Imager 打開
#   roommate-rent-<版本>.tar.gz                程式本身：已經裝好的機器自動更新時抓這個
#   SHA256SUMS
set -euo pipefail

VERSION="${1:?version, e.g. v1.0.0}"
OUT="$(mkdir -p "${2:?output folder}" && cd "$2" && pwd)"
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$(cd "$HERE/../.." && pwd)"
REPO_URL="${REPO_URL:-https://github.com/yan4859/roommate-rent}"
OS_LIST="https://downloads.raspberrypi.com/os_list_imagingutility_v4.json"
OS_NAME="Raspberry Pi OS Lite (64-bit)"
EXTRA_MB=700        # Node.js、程式和安全更新要多的空間；第一次開機時系統會自己撐滿整張卡

die() { printf '\n✗ %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "Run with sudo"
[ "$(uname -m)" = aarch64 ] || die "Needs arm64 Linux"
[[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "The version must look like v1.0.0"
for c in curl jq xz parted e2fsck resize2fs losetup sha256sum; do command -v "$c" >/dev/null || die "$c is missing"; done

WORK="$(mktemp -d)"; LOOP=""; ROOT="$WORK/root"
cleanup() {
  set +e
  for m in dev/pts dev proc sys boot/firmware ""; do mountpoint -q "$ROOT/$m" && umount "$ROOT/$m"; done
  [ -n "$LOOP" ] && losetup -d "$LOOP"
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "== Download the official OS"
curl -fsSL "$OS_LIST" -o "$WORK/os.json"
ENTRY="$(jq -c --arg n "$OS_NAME" '[.. | objects | select(.name? == $n and .url?)][0]' "$WORK/os.json")"
[ "$ENTRY" != null ] || die "$OS_NAME is not in the official list"
[ "$(jq -r .init_format <<<"$ENTRY")" = cloudinit-rpi ] || die "The official OS changed its setup format. Check that the Wi-Fi entered in Imager still reaches the card"
# OS_IMAGE_XZ：已經下載過的官方系統（一樣會核對 SHA-256）
if [ -z "${OS_IMAGE_XZ:-}" ]; then OS_IMAGE_XZ="$WORK/os.img.xz"; curl -fsSL --retry 3 "$(jq -r .url <<<"$ENTRY")" -o "$OS_IMAGE_XZ"; fi
xz -T0 -dc "$OS_IMAGE_XZ" > "$WORK/os.img"
echo "$(jq -r .extract_sha256 <<<"$ENTRY")  $WORK/os.img" | sha256sum -c --quiet - || die "The official OS image's SHA-256 doesn't match"
rm -f "$WORK/os.img.xz"

echo "== Open the image"
truncate -s "+${EXTRA_MB}M" "$WORK/os.img"
parted -s "$WORK/os.img" resizepart 2 100%
LOOP="$(losetup -fP --show "$WORK/os.img")"
e2fsck -fp "${LOOP}p2" >/dev/null || [ $? -le 1 ]
resize2fs "${LOOP}p2" >/dev/null
mkdir -p "$ROOT"
mount "${LOOP}p2" "$ROOT"
mount "${LOOP}p1" "$ROOT/boot/firmware"
for m in dev dev/pts proc sys; do mount --bind "/$m" "$ROOT/$m"; done
cp --remove-destination /etc/resolv.conf "$WORK/resolv.host"
[ -e "$ROOT/etc/resolv.conf" ] || [ -L "$ROOT/etc/resolv.conf" ] && mv "$ROOT/etc/resolv.conf" "$WORK/resolv.orig"
cp "$WORK/resolv.host" "$ROOT/etc/resolv.conf"

echo "== Install Roommate Rent"
mkdir -p "$ROOT/tmp/rr"
"$SRC/selfhost/pack.sh" "$OUT"
APP="roommate-rent-${VERSION#v}.tar.gz"
[ -f "$OUT/$APP" ] || die "package.json has another version than $VERSION"
tar -xzf "$OUT/$APP" -C "$ROOT/tmp/rr"
chroot "$ROOT" env PORT=80 AUTO_UPDATE=1 NO_START=1 /tmp/rr/selfhost/install-linux.sh

# 開機時先讀記憶卡上的設定檔，再啟動
install -m 755 "$HERE/boot-config.sh" "$ROOT/opt/roommate-rent/boot-config.sh"
install -m 644 "$HERE/roommate-rent-config.service" "$ROOT/etc/systemd/system/"
chroot "$ROOT" systemctl enable roommate-rent-config >/dev/null

# 主機名稱 → 網址是 http://roommate-rent.local（使用者在 Imager 裡改了名字，就照他改的）
echo roommate-rent > "$ROOT/etc/hostname"
sed -i 's/^127\.0\.1\.1.*/127.0.1.1\troommate-rent/' "$ROOT/etc/hosts"

# 官方系統第一次開機、又沒在 Imager 設帳號時，螢幕上會跳「建立使用者」的對話框，把網址蓋住。
# 合租帳本不需要登入這台機器，所以關掉，螢幕直接停在有網址的登入畫面；在 Imager 設了帳號的照樣會建立。
chroot "$ROOT" systemctl disable userconfig >/dev/null 2>&1 || true
chroot "$ROOT" systemctl mask userconfig >/dev/null
chroot "$ROOT" systemctl enable getty@tty1 >/dev/null

echo "== Turn on automatic security updates"
chroot "$ROOT" sh -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -q && apt-get install -yq --no-install-recommends unattended-upgrades avahi-daemon && apt-get clean'
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > "$ROOT/etc/apt/apt.conf.d/20auto-upgrades"

# 記憶卡插回電腦時看得到的資料夾
mkdir -p "$ROOT/boot/firmware/roommate-rent"
cp "$HERE/settings.txt" "$HERE/README.txt" "$ROOT/boot/firmware/roommate-rent/"

# 第一次開機時 systemd 會把服務套成 Debian 的預設值（多開 systemd-networkd、SSH、rsync…），
# 開機會卡在等網路，也多開了用不到的入口。這裡把映像檔現在的狀態寫成清單，讓它維持原樣。
# 在 Imager 勾了 SSH 的不受影響：那是 cloud-init 另外打開的。
echo "== Pin the services that start at boot"
mkdir -p "$ROOT/etc/systemd/system-preset"
{
  echo "# Written by selfhost/pi-image/build.sh: keeps services as they were when the image was built"
  chroot "$ROOT" systemctl list-unit-files --state=enabled --no-legend --no-pager 2>/dev/null | awk '{print "enable " $1}'
  echo "disable *"
} > "$ROOT/etc/systemd/system-preset/00-roommate-rent.preset"
grep -q '^enable roommate-rent.service$' "$ROOT/etc/systemd/system-preset/00-roommate-rent.preset"
grep -q '^enable roommate-rent-update.timer$' "$ROOT/etc/systemd/system-preset/00-roommate-rent.preset"
grep -q '^enable NetworkManager.service$' "$ROOT/etc/systemd/system-preset/00-roommate-rent.preset"

echo "== Finish"
rm -rf "$ROOT/tmp/rr" "$ROOT/var/lib/apt/lists/"*
rm "$ROOT/etc/resolv.conf"; { [ -e "$WORK/resolv.orig" ] || [ -L "$WORK/resolv.orig" ]; } && mv "$WORK/resolv.orig" "$ROOT/etc/resolv.conf"
[ -z "$(ls -A "$ROOT/var/lib/roommate-rent/backups")" ] && [ ! -e "$ROOT/var/lib/roommate-rent/roommate-rent.sqlite" ] || die "The image must not contain any data"
fstrim "$ROOT" 2>/dev/null || true
for m in dev/pts dev proc sys boot/firmware ""; do umount "$ROOT/$m"; done
losetup -d "$LOOP"; LOOP=""

IMG="roommate-rent-$VERSION-pi-arm64.img"
SIZE="$(stat -c %s "$WORK/os.img")"; SHA="$(sha256sum "$WORK/os.img" | cut -d' ' -f1)"
xz -T0 "-${XZ_LEVEL:-6}" -c "$WORK/os.img" > "$OUT/$IMG.xz"
XZ="$(stat -c %s "$OUT/$IMG.xz")"
[ "$XZ" -lt 2147483648 ] || die "Over 2 GB compressed, too big for a GitHub release"

# 清單檔：Imager 的裝置清單沿用官方的，系統只列合租帳本這一個
jq --arg url "${IMAGE_URL:-$REPO_URL/releases/download/$VERSION/$IMG.xz}" --arg v "$VERSION" --arg date "$(date -u +%F)" --arg sha "$SHA" \
   --argjson size "$SIZE" --argjson xz "$XZ" --argjson e "$ENTRY" --arg icon "$REPO_URL/raw/main/public/icon-192.png" --arg site "$REPO_URL" '
  { imager: { devices: .imager.devices },
    os_list: [ { name: ("合租帳本 Roommate Rent " + $v), description: "插上電就能用的合租帳本 · Shared-rent ledger, ready to run",
      icon: $icon, website: $site, url: $url, extract_size: $size, extract_sha256: $sha, image_download_size: $xz,
      release_date: $date, init_format: $e.init_format, devices: $e.devices } ] }' "$WORK/os.json" > "$OUT/roommate-rent.rpi-imager-manifest"
(cd "$OUT" && sha256sum "$IMG.xz" roommate-rent.rpi-imager-manifest "$APP" > SHA256SUMS)
echo "✓ Done: $OUT ($((XZ / 1000000)) MB compressed)"
