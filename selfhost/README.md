# Self-hosting on a Raspberry Pi or an old computer

[繁體中文](README.zh-TW.md)

This is the same app as the Cloudflare version, but the data lives in one file on your own machine. Any phone that can reach the machine can use it.

## Raspberry Pi, with a ready-made card

No commands to type. You need a 64-bit Raspberry Pi (3, 4, 5 or Zero 2 W), a microSD card of 8 GB or more, and a computer to write it. **Everything on the card is erased.**

1. Install [Raspberry Pi Imager](https://www.raspberrypi.com/software/).
2. Download [roommate-rent.rpi-imager-manifest](https://github.com/yan4859/roommate-rent/releases/latest/download/roommate-rent.rpi-imager-manifest) and double-click it. Imager opens with Roommate Rent as the only system to pick.
3. Pick your Pi and the card. When Imager asks, fill in your Wi-Fi and time zone, then write the card.
4. Put the card in the Pi, plug in the power, and wait about three minutes.
5. On a phone on the same Wi-Fi, open `http://roommate-rent.local`. If that doesn't open, connect a screen to the Pi. It shows a second address made of numbers.

The card updates itself, both the system and Roommate Rent. To change settings, put the card in a computer and open `roommate-rent/settings.txt`. Logging in to the Pi from the network is off unless you turn on SSH in Imager.

## Raspberry Pi or Linux you already use

You need 64-bit Raspberry Pi OS, Debian or Ubuntu. A Raspberry Pi 4 with 1 GB of memory is plenty; the server uses about 60 MB.

```bash
sudo apt install -y git
git clone https://github.com/yan4859/roommate-rent.git
cd roommate-rent
sudo ./selfhost/install-linux.sh
```

When it finishes, it shows you the address, such as `http://192.168.0.20:8787`. If another program already uses that port, pick a different one: `sudo PORT=8812 ./selfhost/install-linux.sh`.

What the installer does:

- If Node.js 24 is missing, it downloads the official build from nodejs.org, checks its SHA-256, and puts it in `/opt/roommate-rent/node`. Your system's own Node.js isn't touched.
- The app runs as a user called `roommate-rent` that can't log in. It's managed by systemd, so it starts at boot and restarts 3 seconds after a crash.
- Data is in `/var/lib/roommate-rent/roommate-rent.sqlite`. A copy goes into `backups/` next to it every day, the first one within 15 minutes of creating a home. The last 7 are kept.
- Settings are in `/etc/roommate-rent.env`. After changing them, run `sudo systemctl restart roommate-rent`.

| To | Run |
|---|---|
| See if it's running | `systemctl status roommate-rent` |
| Read the log | `journalctl -u roommate-rent -f` |
| Update by hand | `git pull && sudo ./selfhost/install-linux.sh` |
| Turn on automatic updates | `sudo sed -i 's/^AUTO_UPDATE=.*/AUTO_UPDATE=1/' /etc/roommate-rent.env` |
| See what the last update did | `journalctl -u roommate-rent-update` |
| Back up right now | `sudo roommate-rent backup` |
| See the backups | `sudo roommate-rent backups` |
| Restore a backup | `sudo roommate-rent restore <file name>` |

Restoring takes the home back to the moment of that backup, so whatever was recorded later disappears. The current data is set aside first, and you're told how to undo it.

### Updates

With automatic updates on (they are on the ready-made card), the machine looks for a new version every night and a few minutes after it starts.

- It waits until a version has been out for two days, and never moves to a new major version, such as from 1 to 2, by itself.
- Before changing anything it checks the download's SHA-256 and sets a copy of your data aside.
- If the new version doesn't run, both the app and your data go back to how they were, and that version isn't tried again. A power cut in the middle is sorted out at the next start. Updating by hand works the same way.
- Node.js gets its security updates the same way.
- The app is replaced, so changes you made to files in `/opt/roommate-rent/app` are lost. Leave automatic updates off if you run your own version.

### Keeping it reliable

1. **Everyone should always open the same address.** To a phone, an IP address, a machine name and a Tailscale name are three different sites, each with its own login. Pick one and share links that use it.
2. **SD cards wear out.** A power cut won't corrupt the database, though the last few seconds may be lost. For more safety, point `BACKUP_DIR` at a USB drive.
3. **Export data** in Settings is a backup too, and any roommate can do it.

### Using it away from home

Two ways that don't need changes to your router:

- **Tailscale**, with the Tailscale app on every phone. Run `sudo tailscale serve --bg 8787`, then open `https://<machine>.<your tailnet>.ts.net`. This gives you https as well, which phone notifications need.
- **Cloudflare Tunnel**, with nothing to install on phones, but you need your own domain. Follow Cloudflare's guide to point it at `http://localhost:8787`, and set `TRUST_PROXY=1` in `/etc/roommate-rent.env`.

## Run it by hand

For Mac, Windows, or a Linux machine without systemd.

1. Install [Node.js 24 or later](https://nodejs.org/).
2. Download [the code as a zip](https://github.com/yan4859/roommate-rent/archive/refs/heads/main.zip) and unpack it.
3. Open a terminal (PowerShell or Terminal on Windows) and go into the unpacked folder: type `cd `, drag the folder into the window, press Enter.
4. Run:

```bash
node selfhost/server.ts
```

It prints two addresses: `http://localhost:8787` for this computer, and another one for phones on the same Wi-Fi. The first time, macOS or Windows may ask whether to allow connections. Allow them, or phones can't get in. Keep the computer on and the window open, or your roommates can't open the page.

Data goes into `data/roommate-rent.sqlite`, with daily backups in `data/backups/`. To restore one, stop the server, copy the backup over `data/roommate-rent.sqlite`, delete the `-wal` and `-shm` files next to it, and start again. To update, unpack the new version and copy your `data` folder into it. The settings you can change are listed at the top of [server.ts](server.ts).
