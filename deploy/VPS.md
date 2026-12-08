# Elyscope on a VPS (Ubuntu 24.04 LTS)

Replace `<VPS_IP>` and `<DOMAIN>` with the real values. Run every command
yourself; never paste a private key into a chat, a ticket or a screenshot.

## What runs

| Unit | Does | Wallet keys it holds |
| --- | --- | --- |
| `elyscope-scan` | watches Montra launches, on-chain and builder checks | none |
| `elyscope-hl` | Hyperliquid signals only: new HyperEVM and HyperCore spot tokens, checks and the builder check (the agent never trades them) | none |
| `elyscope-poster` | The public Telegram bot (anyone sends `/start` to get every signal and call, `/stop` to leave), subscriber broadcasts, X posts, owner commands `/pause` `/resume` `/kill` `/approve` | none |
| `elyscope-web` | the public terminal on `127.0.0.1:3044` (nginx in front) | none |
| `elyscope-agent` | the trading agent | `AGENT` |
| `elyscope-jobs` | fee collection, buyback and burn, weekly settlement, recap, alerts | `AGENT`, `BUYBACK` |
| `elyscope-perps` | Hyperliquid perps: hourly calls (posted to the bot), outcomes, and the perps account's positions (see "Hyperliquid perps" below) | `PERPS` only (a Hyperliquid API wallet: trades, cannot withdraw) |

The keys a process may hold come only from `ELYSCOPE_KEY_ROLES` in its unit file
(`deploy/systemd/`), never from `.env`. `DEPLOYER` and the `TEST_*` keys are only
ever loaded by the launch commands you run by hand.

## 1. First login and a non-root admin user

```bash
ssh root@<VPS_IP>
apt update && apt -y full-upgrade
adduser admin                       # your own login, with sudo
usermod -aG sudo admin
mkdir -p /home/admin/.ssh && cp ~/.ssh/authorized_keys /home/admin/.ssh/
chown -R admin:admin /home/admin/.ssh && chmod 700 /home/admin/.ssh && chmod 600 /home/admin/.ssh/authorized_keys
```

Log in again as `admin` in a second terminal and check `sudo -v` works. Then turn
off root and password logins in `/etc/ssh/sshd_config`:

```
PermitRootLogin no
PasswordAuthentication no
```

```bash
sudo systemctl restart ssh
sudo apt -y install unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades
sudo timedatectl set-timezone UTC   # logs in UTC; the jobs use risk.timezone themselves
```

## 2. Firewall: only SSH, HTTP and HTTPS

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status verbose
```

Port 3044 is not opened: the web service listens on `127.0.0.1` only.

## 3. The service user

The services run as `elyscope`: no password, no sudo, no login shell.

```bash
sudo adduser --system --group --home /opt/elyscope-core --shell /usr/sbin/nologin elyscope
sudo mkdir -p /opt/elyscope-core && sudo chown elyscope:elyscope /opt/elyscope-core && sudo chmod 750 /opt/elyscope-core
```

## 4. Node 20 and pnpm

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt -y install nodejs git build-essential python3 sqlite3
node -v                       # v20.19 or newer
sudo npm install -g pnpm@10
```

`/usr/bin/node` is what the units start. `build-essential` and `python3` are for
the `better-sqlite3` native module.

## 5. Clone, install, build

The repository is public, so the server clones it over HTTPS without a key:

```bash
sudo -u elyscope -H bash
cd /opt/elyscope-core
git clone https://github.com/elyscope/elyscope.git .
pnpm install --frozen-lockfile
pnpm build                    # compiles to dist/
pnpm test
exit
```

## 6. Configuration and wallets

```bash
sudo -u elyscope -H bash
cd /opt/elyscope-core
cp .env.example .env && chmod 600 .env
nano .env                     # RPC, Telegram (bot token + owner id; TELEGRAM_CHAT_ID is optional), X, GitHub token, COSTS_ADDRESS. DRY_RUN stays true.
pnpm gen-wallets              # AGENT, BUYBACK, DEPLOYER: keys go into .env only, it prints public addresses only
pnpm gen-wallets:test         # phase 5a only: TEST_BUYBACK, TEST_AGENT, TEST_TRADER into .env.test
chmod 600 .env .env.test
stat -c '%a %U %n' .env .env.test     # must print 600 elyscope
pnpm check-chain              # chain id 99901 and every Montra address
exit
```

- `.env` and `.env.test` are git-ignored. Never copy them off the server.
- Before the real launch, decide how a lost disk is survived: the keys live only
  in `.env` on this server (hard rule), and a lost `BUYBACK` or `AGENT` key means
  its half of the fees can never be collected or handed on again.
- `AGENT` and `BUYBACK` each need a little HYPE above `gasReserveHype` (0.1) for
  gas, or the send function refuses their transactions, fee collection included.
- The settlement counts as capital only what is in `capital_events`: the starting
  capital (`start`), fee deposits (`fee_in`, written by the jobs) and manual
  top-ups (`top_up`). Record the start before the first weekly settlement, and
  every manual top-up, or the settlement counts it as profit (it refuses to run
  with no capital recorded at all).

## 7. systemd

```bash
cd /opt/elyscope-core
sudo cp deploy/systemd/elyscope-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now elyscope-web elyscope-scan elyscope-poster
sudo systemctl enable --now elyscope-jobs elyscope-agent
sudo systemctl enable --now elyscope-hl   # optional: Hyperliquid signals (no keys, never traded)
sudo systemctl enable --now elyscope-perps   # optional: Hyperliquid perps (see "Hyperliquid perps" below)
systemctl status 'elyscope-*' --no-pager
```

The units run the compiled code (`dist/`), restart 5 seconds after any exit, and
set absolute paths for `.env`, the database, `config/risk.json` and `KILL`. They
can write only `data/` (and the repo root, for the `KILL` file, in the units that
may create it); the code, `node_modules`, `.env` and `config/` stay read-only to
every service.

Check that everything comes back after a reboot:

```bash
sudo reboot
# log in again
systemctl status 'elyscope-*' --no-pager
```

## 8. nginx and HTTPS

Point an `A` record for `<DOMAIN>` (and `www`) at `<VPS_IP>` first.

```bash
sudo apt -y install nginx certbot python3-certbot-nginx
sudo cp /opt/elyscope-core/deploy/nginx/elyscope.conf /etc/nginx/sites-available/elyscope.conf
sudo sed -i 's/elyscope.fun www.elyscope.fun/<DOMAIN> www.<DOMAIN>/' /etc/nginx/sites-available/elyscope.conf
sudo ln -s /etc/nginx/sites-available/elyscope.conf /etc/nginx/sites-enabled/elyscope.conf
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d <DOMAIN> -d www.<DOMAIN> --redirect
sudo certbot renew --dry-run          # the certbot timer renews on its own
```

Checks from your laptop:

```bash
curl -sI https://<DOMAIN>/state.json            # 200, gzip when asked, Cache-Control set
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<DOMAIN>/state.json   # 405
curl -s -o /dev/null -w '%{http_code}\n' https://<DOMAIN>/.env                 # 404
```

## 9. Deploying a new version (git)

On your laptop: commit, push. On the server:

```bash
sudo -u elyscope -H bash -c '
  cd /opt/elyscope-core &&
  git fetch &&
  git log --oneline HEAD..origin/main &&      # read what changes before pulling
  git pull --ff-only &&
  pnpm install --frozen-lockfile &&
  pnpm build &&
  pnpm test'
sudo systemctl restart elyscope-web elyscope-scan elyscope-poster
sudo systemctl restart elyscope-agent
sudo systemctl restart elyscope-jobs
```

- Restart `elyscope-jobs` outside its slots (fees every 6 h, buyback daily 21:00,
  settlement Sunday 20:00, Tunis time): it waits up to 80 seconds for a running
  job before it stops, but a buyback with many clips can take longer.
  `sudo -u elyscope pnpm exec tsx src/jobs/run.ts next` prints the next slots.
- Rolling back: `git reset --hard <previous commit>`, then install, build and
  restart as above.
- `config/risk.json` is re-read on change, no restart needed. `.env` is read at
  start, except `DRY_RUN=true`, which takes effect at once (the send function
  re-reads it before every transaction). Going live needs `DRY_RUN=false` and a
  restart.

## 10. Logs

```bash
journalctl -u elyscope-jobs -f                    # follow one service
journalctl -u 'elyscope-*' --since '1 hour ago'   # all of them
journalctl -u elyscope-jobs -o cat | grep '"level":"error"'
```

Logs are JSON lines; known secrets and held keys are redacted before a line is
written. They still describe the server, so keep them private. Cap the journal
in `/etc/systemd/journald.conf` with `SystemMaxUse=1G`.

Running one job by hand (dry-run unless `DRY_RUN=false`; live needs the keys):

```bash
cd /opt/elyscope-core
sudo -u elyscope pnpm exec tsx src/jobs/run.ts settle                       # prints the full settlement math
sudo -u elyscope pnpm exec tsx src/jobs/run.ts buyback --simulate-balance 2  # what-if, stores and posts nothing
sudo -u elyscope env ELYSCOPE_KEY_ROLES=AGENT,BUYBACK pnpm exec tsx src/jobs/run.ts fees
```

## 11. KILL: the hard stop

While a file named `KILL` exists in `/opt/elyscope-core`, the send function
refuses every transaction, sells included, at once and without a restart. The
jobs service alerts you once when it appears and once when it is removed.

Create it (or send `/kill` in Telegram):

```bash
echo "$(date -u +%FT%TZ) owner: manual stop" | sudo -u elyscope tee /opt/elyscope-core/KILL
```

Remove it (only a human ever does; the code never removes it):

1. Send `/pause` in Telegram first, so the agent only exits positions and nothing
   new is bought, posted, bought back or settled.
2. `sudo rm /opt/elyscope-core/KILL`
3. When you are satisfied, `/resume`.

Check: `ls -l /opt/elyscope-core/KILL` (no such file means not tripped).

## Hyperliquid perps

`elyscope-perps` scores the 30 largest Hyperliquid perps every hour, posts the
calls (subscribers mute them with `/perps off`), tracks every call's outcome and
runs the perps account: a separate Hyperliquid account, its own USDC, its own
results (never mixed with the agent wallet or the weekly settlement). Limits:
`config/perps.json` (validated; `config/risk.json` is not used by it).

1. Generate the API wallet on the server (the key goes to `.env` only, the
   address is printed):

   ```bash
   cd /opt/elyscope-core
   sudo -u elyscope -H env CI=true npx -y pnpm@10 run gen-perps-wallet
   ```
2. The owner, on https://app.hyperliquid.xyz/API with the perps account
   connected, authorizes that address as an API wallet (it can trade, it cannot
   withdraw) and funds the account with USDC (perps balance).
3. In `.env`: `PERPS_ACCOUNT_ADDRESS=<the perps account>`; keep
   `PERPS_DRY_RUN=true` for the first start.
4. Start it (orders are simulated while `PERPS_DRY_RUN` is not `false`):

   ```bash
   sudo cp deploy/systemd/elyscope-perps.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now elyscope-perps
   journalctl -u elyscope-perps -f
   ```
   `/status` in the bot shows "Hyperliquid perps" with the heartbeat and the order mode.
5. Live: set `PERPS_DRY_RUN=false` in `.env` and `sudo systemctl restart elyscope-perps`.
   `/status` then shows `orders: LIVE`.

KILL blocks every new perps order; the stop loss and take profit already on
Hyperliquid stay there and still fire. PAUSED blocks new positions only.

## 12. Backups

The database holds the journal, the ledger and every settlement. Back it up
while the services run:

```bash
sudo -u elyscope sqlite3 /opt/elyscope-core/data/elyscope.sqlite ".backup '/opt/elyscope-core/data/backup-$(date +%F).sqlite'"
```

Copy the backup off the server if you want it safe from a lost disk: it holds no
key. `.env` is never part of a backup copied off the server.
