#!/bin/sh
# 每次開機、合租帳本啟動前：讀記憶卡上 roommate-rent/settings.txt，把認得的設定寫進 /etc/roommate-rent.env；
# 接了螢幕的話，登入畫面上顯示網址。設定檔是一般人用記事本改的，所以只認得固定幾項，寫錯就忽略。
FILE="${1:-/boot/firmware/roommate-rent/settings.txt}"
ENV="${2:-/etc/roommate-rent.env}"
ISSUE="${3:-/etc/issue.d/roommate-rent.issue}"

value() { [ -f "$FILE" ] && tr -d '\r' < "$FILE" | sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\([0-9][0-9]*\)[[:space:]]*\$/\1/p" | tail -n 1; }
put() { if grep -q "^$1=" "$ENV"; then sed -i "s/^$1=.*/$1=$2/" "$ENV"; else echo "$1=$2" >> "$ENV"; fi; }

port="$(value PORT)"
if [ -n "$port" ] && [ "${#port}" -le 5 ] && [ "$port" -ge 1 ] && [ "$port" -le 65535 ]; then put PORT "$port"; fi
photos="$(value PHOTOS_PER_PERSON)"
if [ -n "$photos" ] && [ "${#photos}" -le 3 ] && [ "$photos" -le 500 ]; then put PHOTOS_PER_PERSON "$photos"; fi

auto="$(value AUTO_UPDATE)"
case "$auto" in 0|1) put AUTO_UPDATE "$auto" ;; esac

port="$(sed -n 's/^PORT=//p' "$ENV")"
suffix=""; [ "$port" = 80 ] || suffix=":$port"
mkdir -p "$(dirname "$ISSUE")"
# \4 由登入畫面換成目前的 IP 位址，\n 換成主機名稱
printf '\nRoommate Rent\n  http://\\n.local%s\n  http://\\4%s\n\n' "$suffix" "$suffix" > "$ISSUE"
exit 0
