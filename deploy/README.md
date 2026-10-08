# toolz-ytapi on Oracle Always Free ($0 forever)

Why a VM at all: YouTube walls player requests from Vercel's egress IPs no
matter the cookies/tokens. A dedicated VM has its own stable IP with a clean
reputation. Oracle Always Free gives 4 ARM cores + 24 GB RAM + 10 TB egress
at $0 — no code changes needed (full Node, native canvas/jsdom work as-is,
no bundling required).

## 1. Create the VM

- Oracle Cloud → Compute → Create instance, **Always Free-eligible**:
  image **Ubuntu 24.04 minimal (aarch64)**, shape **VM.Standard.A1.Flex**
  (4 OCPUs, 24 GB RAM), VCN with a **public subnet**, assign public IP.
- Subnet security list: allow **ingress TCP 22** (restrict source to your
  IP), **80**, **443** from `0.0.0.0/0`.
- Add your SSH public key, launch, note the public IP as `VM_IP`.

> Caveat: Oracle **reclaims idle Ampere instances**. Keep an eye on the
> console; if reclaimed, recreate from this runbook (everything is scripted
> below, ~15 min). A UptimeRobot ping every 5 min against `/api/extract`
> counts as activity and doubles as monitoring.

## 2. Provision (as ubuntu, then root where noted)

```bash
ssh ubuntu@VM_IP
# Node 22 (NodeSource) + basics
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs git ufw
node --version  # want v22.x

# Harden SSH + firewall (as root)
sudo ufw allow from YOUR_HOME_IP to any port 22
sudo ufw allow 80/tcp && sudo ufw allow 443/tcp
sudo ufw --force enable

# Service user + code
sudo useradd -r -m -d /opt/toolz-ytapi ytapi
sudo mkdir -p /opt/toolz-ytapi && sudo chown ytapi:ytapi /opt/toolz-ytapi
sudo -u ytapi git clone https://github.com/<you>/toolz-ytapi /opt/toolz-ytapi
cd /opt/toolz-ytapi && sudo -u ytapi npm ci --omit=dev
```

## 3. Secrets (same values as Vercel, never in git)

```bash
sudo install -m 600 /dev/null /etc/toolz-ytapi.env
sudo tee /etc/toolz-ytapi.env >/dev/null <<'EOF'
PORT=8080
YOUTUBE_COOKIES=<paste full Netscape cookies.txt, single line breaks kept>
YTAPI_SECRET=<same 32-byte hex as toolz-downloadz-api>
EOF
sudo chown root:ytapi /etc/toolz-ytapi.env && sudo chmod 640 /etc/toolz-ytapi.env
```

## 4. systemd

```bash
sudo cp /opt/toolz-ytapi/deploy/toolz-ytapi.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now toolz-ytapi
curl http://127.0.0.1:8080/api/extract   # {"ok":true,...} locally first
```

## 5. HTTPS via Caddy (recommended — else the shared secret crosses the internet in cleartext)

```bash
sudo apt install -y caddy
sudo tee /etc/caddy/Caddyfile >/dev/null <<'EOF'
ytapi.example.com {
    reverse_proxy 127.0.0.1:8080
}
EOF
sudo systemctl reload caddy   # automatic Let's Encrypt
```

Point `YT_EXTRACT_URL=https://ytapi.example.com` (or `http://VM_IP:8080`
for a quick unencrypted test) in `toolz-downloadz-api` and redeploy it.

## 6. Operate

- Update: `cd /opt/toolz-ytapi && sudo -u ytapi git pull && sudo -u ytapi npm ci --omit=dev && sudo systemctl restart toolz-ytapi`
- Logs: `journalctl -u toolz-ytapi -f` (extraction lines are `[ytapi] ...`; no tokens/secrets logged)
- Cookies: same rotation story as Vercel — re-export (incognito method in
  the main API README), replace in `/etc/toolz-ytapi.env`, restart.
- UptimeRobot/community cron hitting `/api/extract` keeps the instance
  active and proves liveness.
