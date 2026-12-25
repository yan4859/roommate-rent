# Self-hosting on a Raspberry Pi or an old computer

[繁體中文](README.zh-TW.md)

This is the same app as the Cloudflare version, but the data lives in one file on your own machine. Any phone that can reach the machine can use it.

## Raspberry Pi or Linux

You need 64-bit Raspberry Pi OS, Debian or Ubuntu. A Raspberry Pi 4 with 1 GB of memory is plenty; the server uses about 60 MB.

```bash
git clone https://github.com/yan4859/roommate-rent.git
cd roommate-rent
sudo ./selfhost/install-linux.sh
```

When it finishes, it shows you the address, such as `http://192.168.0.20:8787`. If another program already uses that port, pick a different one: `sudo PORT=8812 ./selfhost/install-linux.sh`.

What the installer does:

- If Node.js 24 is missing, it downloads the official build from nodejs.org, checks its SHA-256, and puts it in `/opt/roommate-rent/node`. Your system's own Node.js isn't touched.
- The app runs as a user called `roommate-rent` that can't log in. It's managed by systemd, so it starts at boot and restarts 3 seconds after a crash.
- Data is in `/var/lib/roommate-rent/roommate-rent.sqlite`. A copy goes into `backups/` next to it every day, and the last 7 are kept.
- Settings are in `/etc/roommate-rent.env`. After changing them, run `sudo systemctl restart roommate-rent`.

| To | Run |
|---|---|
| See if it's running | `systemctl status roommate-rent` |
| Read the log | `journalctl -u roommate-rent -f` |
| Update | `git pull && sudo ./selfhost/install-linux.sh` (goes back to the old version if the new one doesn't start) |
| Restore a backup | `sudo systemctl stop roommate-rent`, copy the backup over `roommate-rent.sqlite`, delete the `-wal` and `-shm` files next to it, then `sudo systemctl start roommate-rent` |

### Keeping it reliable

1. **Everyone should always open the same address.** To a phone, an IP address, a machine name and a Tailscale name are three different sites, each with its own login. Pick one and share links that use it.
2. **SD cards wear out.** A power cut won't corrupt the database, though the last few seconds may be lost. For more safety, point `BACKUP_DIR` at a USB drive.
3. **Export data** in Settings is a backup too, and any roommate can do it.

### Using it away from home

Two ways that don't need changes to your router:

- **Tailscale**, with the Tailscale app on every phone. Run `sudo tailscale serve --bg 8787`, then open `https://<machine>.<your tailnet>.ts.net`. This gives you https as well, which phone notifications need.
- **Cloudflare Tunnel**, with nothing to install on phones, but you need your own domain. Follow Cloudflare's guide to point it at `http://localhost:8787`, and set `TRUST_PROXY=1` in `/etc/roommate-rent.env`.

## Run it by hand

For Mac, Windows, or a Linux machine without systemd. Install [Node.js 24 or later](https://nodejs.org/), download this repository, and run this inside it:

```bash
npm start
```

Data goes into `data/roommate-rent.sqlite`, with daily backups in `data/backups/`. It runs until you close the window. The settings you can change are listed at the top of [server.ts](server.ts).
