#!/usr/bin/env bash
# Back up and restore the data of an installed Roommate Rent. The installer puts this at /usr/local/bin/roommate-rent.
# 裝好之後用來備份、還原資料。安裝腳本會把它放在 /usr/local/bin/roommate-rent。
#   sudo roommate-rent backups          list the backups／列出備份
#   sudo roommate-rent backup           make one now／現在就備份一份
#   sudo roommate-rent restore <file>   go back to one／換回某一份
set -euo pipefail
ENV_FILE=/etc/roommate-rent.env; NODE=/opt/roommate-rent/node/bin/node; SVC_USER=roommate-rent
case "${RR_LANG:-${LC_ALL:-${LC_MESSAGES:-${LANG:-}}}}" in zh*) ZH=1 ;; *) ZH= ;; esac
m() { if [ -n "$ZH" ]; then printf '%s\n' "$2"; else printf '%s\n' "$1"; fi; }
die() { m "✗ $1" "✗ $2" >&2; exit 1; }
CMD="${1:-}"
case "$CMD" in backups|backup|restore) ;; *) m "Use: sudo roommate-rent backups | backup | restore <file>" "用法：sudo roommate-rent backups（列出備份）｜backup（現在備份）｜restore <檔名>（還原）"; exit 1 ;; esac
[ "$(id -u)" -eq 0 ] || die "Run this with sudo: sudo roommate-rent $*" "要用 sudo 執行：sudo roommate-rent $*"
get() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
DATA="$(get DATA)"; DATA="${DATA:-/var/lib/roommate-rent/roommate-rent.sqlite}"
DIR="$(get BACKUP_DIR)"; case "$DIR" in ""|off) DIR="$(dirname "$DATA")/backups" ;; esac
# 裡面有幾個家；打不開或不是合租帳本的檔案就印 ?
homes() { "$NODE" -e 'try{const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1],{readOnly:true});if(d.prepare("PRAGMA quick_check").get().quick_check!=="ok")throw 0;console.log(d.prepare("SELECT COUNT(*) n FROM house").get().n)}catch{console.log("?")}' "$1" 2>/dev/null; }
copy_now() { "$NODE" -e 'const{DatabaseSync}=require("node:sqlite");new DatabaseSync(process.argv[1]).prepare("VACUUM INTO ?").run(process.argv[2])' "$DATA" "$1" 2>/dev/null && chown "$SVC_USER:$SVC_USER" "$1"; }
mkdir -p "$DIR"

case "$CMD" in
backups)
  found=
  for f in "$DIR"/*.sqlite; do [ -e "$f" ] || continue; found=1; n="$(homes "$f")"
    m "$(basename "$f")   $(date -r "$f" '+%Y-%m-%d %H:%M')   homes: $n" "$(basename "$f")   $(date -r "$f" '+%Y-%m-%d %H:%M')   $n 個家"; done
  [ -n "$found" ] || m "No backups yet. The first one is made within 15 minutes of creating a home" "還沒有備份。建立第一個家之後 15 分鐘內會有第一份" ;;
backup)
  f="$DIR/manual-$(date +%Y%m%d-%H%M%S).sqlite"; copy_now "$f" || die "Couldn't make the backup" "備份失敗"
  m "✓ Backed up: $f" "✓ 備份好了：$f" ;;
restore)
  f="${2:-}"; [ -n "$f" ] || die "Which one? See: sudo roommate-rent backups" "要還原哪一份？先看：sudo roommate-rent backups"
  [ -f "$f" ] || f="$DIR/$f"; [ -f "$f" ] || die "Can't find $f" "找不到 $f"
  n="$(homes "$f")"
  [ "$n" != "?" ] || die "That file is damaged or isn't a Roommate Rent backup. Nothing was changed" "這個檔案壞了，或不是合租帳本的備份。什麼都沒有改"
  [ "$n" != 0 ] || die "That backup has no homes in it. Nothing was changed" "這份備份裡沒有任何家。什麼都沒有改"
  keep="$DIR/before-restore-$(date +%Y%m%d-%H%M%S).sqlite"
  systemctl stop roommate-rent; trap 'systemctl start roommate-rent' EXIT
  if [ -f "$DATA" ]; then   # 先留一份現在的；資料檔壞到不能正常備份，就原樣複製
    copy_now "$keep" || { rm -f "$keep"; for x in "" -wal -shm; do [ ! -f "$DATA$x" ] || cp -p "$DATA$x" "$keep$x"; done; }
    [ -f "$keep" ] || die "Couldn't set the current data aside. Nothing was changed" "沒辦法先留一份現在的資料。什麼都沒有改"
  fi
  cp "$f" "$DATA.restoring"; chown "$SVC_USER:$SVC_USER" "$DATA.restoring"
  rm -f "$DATA-wal" "$DATA-shm"; mv "$DATA.restoring" "$DATA"
  m "✓ Restored $(basename "$f") (homes: $n). Anything recorded after that backup is gone from the app." "✓ 換回 $(basename "$f") 了（$n 個家）。那份備份之後才記的東西，現在看不到了。"
  m "  To undo: sudo roommate-rent restore $(basename "$keep")" "  反悔的話：sudo roommate-rent restore $(basename "$keep")" ;;
esac
