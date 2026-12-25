# 自己架（樹莓派、舊電腦）｜Self-hosting

跟 Cloudflare 版是同一份程式，只是資料存在你自己機器上的一個檔案裡。手機只要連得到這台機器就能用。

## 樹莓派／Linux（建議）

需要：64 位元的 Raspberry Pi OS 或 Debian／Ubuntu（Pi 4 1GB 就夠，伺服器約用 50–60MB 記憶體）。

```bash
git clone https://github.com/yan4859/roommate-rent.git
cd roommate-rent
sudo ./selfhost/install-linux.sh
```

裝好後畫面會告訴你網址，例如 `http://192.168.0.20:8787`。連接埠被別的程式用掉了就換一個：`sudo PORT=8812 ./selfhost/install-linux.sh`。

它會做這些事：

- 沒有 Node.js 24 就從 nodejs.org 下載官方版（核對 SHA-256），放在 `/opt/roommate-rent/node`，不動系統原本的 Node。
- 用一個沒有登入權限的使用者 `roommate-rent` 跑，交給 systemd：當掉 3 秒後自動重開、開機自動啟動、記憶體超過 256MB 會被重開。
- 資料在 `/var/lib/roommate-rent/roommate-rent.sqlite`；每天自動備份一份到旁邊的 `backups/`，留 7 份。
- 設定在 `/etc/roommate-rent.env`，改完 `sudo systemctl restart roommate-rent`。

| 要做的事 | 指令 |
|---|---|
| 看有沒有在跑 | `systemctl status roommate-rent` |
| 看紀錄 | `journalctl -u roommate-rent -f` |
| 更新 | `git pull && sudo ./selfhost/install-linux.sh`（新版跑不起來會自動換回舊版） |
| 從備份還原 | `sudo systemctl stop roommate-rent`，把備份檔複製成 `roommate-rent.sqlite`（刪掉旁邊的 `-wal`、`-shm`），再 `start` |

### 穩定的重點

1. **全家固定用同一個網址打開。** 同一台機器用 IP、用機器名稱、用 Tailscale 打開，手機會當成三個不同的網站，各記各的登入。選一個，分享出去的連結就用那個。
2. **SD 卡**：資料庫在斷電時不會壞（最多少掉最後幾秒），但 SD 卡本身會老化。想更保險就把 `BACKUP_DIR` 指到隨身碟。
3. **網頁上的「匯出」**也是一種備份，誰都可以按。

### 在外面也要能用

家裡以外的地方連得到，有兩個不用開路由器的辦法：

- **Tailscale**（每支手機都要裝 Tailscale App）：`sudo tailscale serve --bg 8787`，之後用 `https://<機器名>.<你的 tailnet>.ts.net` 打開。順便有 https。
- **Cloudflare Tunnel**（手機不用裝東西，要有自己的網域）：照 Cloudflare 的說明把網址指到 `http://localhost:8787`，`/etc/roommate-rent.env` 裡設 `TRUST_PROXY=1`。

## 手動執行（Mac、Windows、沒有 systemd 的機器）

裝 [Node.js 24 以上](https://nodejs.org/)，然後：

```bash
npm start
```

資料在 `data/roommate-rent.sqlite`，每天備份到 `data/backups/`。可以用的環境變數寫在 `selfhost/server.ts` 最上面。

---

**English.** Same code as the Cloudflare version; data lives in one SQLite file on your machine. On a Raspberry Pi (64-bit OS) or any Debian/Ubuntu box, run `sudo ./selfhost/install-linux.sh`: it installs Node.js 24 from nodejs.org (SHA-256 checked) under `/opt/roommate-rent`, runs the app as an unprivileged systemd service that restarts on failure, and backs up the database daily (7 kept) to `/var/lib/roommate-rent/backups`. Settings live in `/etc/roommate-rent.env`. Have everyone open the **same address** every time: an IP, a hostname and a Tailscale name count as different sites, each with its own login. For access away from home, use `tailscale serve` or a Cloudflare Tunnel (set `TRUST_PROXY=1`). Elsewhere, install Node.js 24+ and run `npm start`.
