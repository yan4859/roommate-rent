# 自己架（樹莓派、舊電腦）

[English](README.md)

跟 Cloudflare 版是同一份程式，只是資料存在你自己機器上的一個檔案裡。手機只要連得到這台機器就能用。

## 樹莓派：寫好一張卡，插上就能用

不用打指令。需要：64 位元的樹莓派（3、4、5 或 Zero 2 W）、8 GB 以上的 microSD 記憶卡、一台用來寫卡的電腦。**卡裡原本的東西會全部清掉。**

1. 安裝 [Raspberry Pi Imager](https://www.raspberrypi.com/software/)。
2. 下載 [roommate-rent.rpi-imager-manifest](https://github.com/yan4859/roommate-rent/releases/latest/download/roommate-rent.rpi-imager-manifest)，按兩下。Imager 會打開，系統只列出合租帳本。
3. 選你的樹莓派和記憶卡，照畫面填 Wi-Fi 和時區，寫入。
4. 卡插進樹莓派，接上電源，等大約三分鐘。
5. 手機連同一個 Wi-Fi，打開 `http://roommate-rent.local`。打不開的話，把樹莓派接上螢幕，畫面上有另一個數字的網址。

系統和合租帳本都會自己更新。要改設定，把卡插回電腦，打開 `roommate-rent/settings.txt`。從網路登入這台樹莓派的功能是關的，要用的話在 Imager 打開 SSH。

## 已經在用的樹莓派或 Linux

需要：64 位元的 Raspberry Pi OS 或 Debian／Ubuntu（Pi 4 1GB 就夠，伺服器約用 50–60MB 記憶體）。

```bash
sudo apt install -y git
git clone https://github.com/yan4859/roommate-rent.git
cd roommate-rent
sudo ./selfhost/install-linux.sh
```

裝好後畫面會告訴你網址，例如 `http://192.168.0.20:8787`。連接埠被別的程式用掉了就換一個：`sudo PORT=8812 ./selfhost/install-linux.sh`。

它會做這些事：

- 沒有 Node.js 24 就從 nodejs.org 下載官方版（核對 SHA-256），放在 `/opt/roommate-rent/node`，不動系統原本的 Node。
- 用一個沒有登入權限的使用者 `roommate-rent` 跑，交給 systemd：當掉 3 秒後自動重開、開機自動啟動、記憶體超過 256MB 會被重開。
- 資料在 `/var/lib/roommate-rent/roommate-rent.sqlite`；每天自動備份一份到旁邊的 `backups/`，留 7 份；第一份在建立家之後 15 分鐘內。
- 設定在 `/etc/roommate-rent.env`，改完 `sudo systemctl restart roommate-rent`。

| 要做的事 | 指令 |
|---|---|
| 看有沒有在跑 | `systemctl status roommate-rent` |
| 看紀錄 | `journalctl -u roommate-rent -f` |
| 手動更新 | `git pull && sudo ./selfhost/install-linux.sh` |
| 打開自動更新 | `sudo sed -i 's/^AUTO_UPDATE=.*/AUTO_UPDATE=1/' /etc/roommate-rent.env` |
| 看上次更新做了什麼 | `journalctl -u roommate-rent-update` |
| 現在就備份一份 | `sudo roommate-rent backup` |
| 看有哪些備份 | `sudo roommate-rent backups` |
| 從備份還原 | `sudo roommate-rent restore <檔名>` |

還原會回到備份的那一刻，之後才記的東西會不見。它會先把現在的資料留一份，並告訴你怎麼反悔。

### 更新

打開自動更新之後（寫好的卡預設就是開的），每天凌晨和每次開機幾分鐘後，會檢查有沒有新版。

- 新版發行滿兩天才換；大版本（例如 1 變 2）不會自己換。
- 換之前先核對下載檔的 SHA-256，再存一份資料。
- 新版跑不起來，程式和資料會一起換回原本的樣子，那一版以後不再試。換到一半停電，下次開機會接著處理。手動更新也一樣。
- Node.js 的安全更新也是這樣換。
- 程式會整個換掉，你在 `/opt/roommate-rent/app` 裡改過的檔案會不見。想跑自己改的版本，就不要打開自動更新。

### 穩定的重點

1. **全家固定用同一個網址打開。** 同一台機器用 IP、用機器名稱、用 Tailscale 打開，手機會當成三個不同的網站，各記各的登入。選一個，分享出去的連結就用那個。
2. **SD 卡**：資料庫在斷電時不會壞（最多少掉最後幾秒），但 SD 卡本身會老化。想更保險就把 `BACKUP_DIR` 指到隨身碟。
3. **網頁上的「匯出」**也是一種備份，誰都可以按。

### 在外面也要能用

家裡以外的地方連得到，有兩個不用開路由器的辦法：

- **Tailscale**（每支手機都要裝 Tailscale App）：`sudo tailscale serve --bg 8787`，之後用 `https://<機器名>.<你的 tailnet>.ts.net` 打開。順便有 https。手機通知要 https 才能用。
- **Cloudflare Tunnel**（手機不用裝東西，要有自己的網域）：照 Cloudflare 的說明把網址指到 `http://localhost:8787`，`/etc/roommate-rent.env` 裡設 `TRUST_PROXY=1`。

## 手動執行

給 Mac、Windows，或沒有 systemd 的 Linux 機器用。

1. 安裝 [Node.js 24 以上](https://nodejs.org/)。
2. 下載[程式的壓縮檔](https://github.com/yan4859/roommate-rent/archive/refs/heads/main.zip)，解壓縮。
3. 打開終端機（Windows 是 PowerShell 或「終端機」），進到解開的資料夾：輸入 `cd `，把資料夾拖進視窗，按 Enter。
4. 執行：

```bash
node selfhost/server.ts
```

畫面會印出兩個網址：`http://localhost:8787` 給這台電腦自己用，另一個給同一個 Wi-Fi 的手機用。第一次執行時，Mac 或 Windows 會問要不要允許連線，選允許，手機才連得到。電腦要開著、視窗不能關，室友才打得開。

資料在 `data/roommate-rent.sqlite`，每天備份到 `data/backups/`。要還原，就先關掉程式，把備份檔複製成 `data/roommate-rent.sqlite`，刪掉旁邊的 `-wal`、`-shm`，再打開。要換新版，就解壓縮新的，把原本的 `data` 資料夾複製進去。可以用的環境變數寫在 `selfhost/server.ts` 最上面。
