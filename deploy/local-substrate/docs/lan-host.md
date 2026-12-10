# LAN host mode: expose local-substrate to another Linux machine

By default, `local-substrate` binds to `127.0.0.1` for single-machine use. Use
this runbook on the **dev host** when opening `https://*.takosumi.test` from a
browser on another Linux machine on the same LAN. Client-side steps live in
[`docs/operations/lan-dev-setup.md`](../../../docs/operations/lan-dev-setup.md).

## Prerequisites

- Dev host: Linux + Docker + `systemd-resolved` with a static LAN IP (for
  example `192.168.1.50` or a DHCP reservation)
- LAN client: Linux + `systemd-resolved`

## Differences from single-machine mode

| Item | Single-machine | LAN host mode |
| --- | --- | --- |
| Zone file A-record target | `127.0.0.1` | `<dev-LAN-IP>` |
| CoreDNS host bind | `127.0.0.1:53` | `0.0.0.0:53` (all LAN interfaces) |
| Dev host DNS resolver | `127.0.0.1:53` | `<dev-LAN-IP>:53` |
| Caddy host bind | `127.0.0.1:80/443` | `0.0.0.0:80/443` |
| Pebble root CA | Dev host trust store | Dev host + LAN client trust stores |

## Dev host setup

### 1. Free port `:53` from `systemd-resolved`

Disable the stub listener (`127.0.0.53:53`) so CoreDNS can bind `:53`:

```bash
sudo tee /etc/systemd/resolved.conf.d/disable-stub-listener.conf <<'EOF'
[Resolve]
DNSStubListener=no
EOF
sudo systemctl restart systemd-resolved
sudo ln -sf /run/systemd/resolve/resolv.conf /etc/resolv.conf
```

### 2. Start `up.sh` in LAN mode

```bash
export TAKOSUMI_LOCAL_SUBSTRATE_INGRESS_IP=192.168.1.50
export TAKOSUMI_LOCAL_SUBSTRATE_DNS_HOST_BIND=0.0.0.0
bash scripts/up.sh --profile postgres
```

When `INGRESS_IP` is non-loopback, `up.sh` publishes Caddy ports 80/443 on
`0.0.0.0` (override via `TAKOSUMI_LOCAL_SUBSTRATE_INGRESS_HOST_BIND`). Because
the account plane reaches a real OpenTofu runner, `up.sh` generates a fresh dev
session bearer on every bring-up (`caddy/runtime/dev-session-id`).

### 3. Point dev host DNS and install root CA

```bash
sudo bash scripts/configure-dns.sh --dns 192.168.1.50
sudo bash scripts/ca-install.sh
```

Distribute the same root CA to each LAN client following
[`docs/operations/lan-dev-setup.md`](../../../docs/operations/lan-dev-setup.md).

## Verify

On the dev host and on the LAN client (after client setup):

```bash
dig hello.takosumi.test @192.168.1.50 +short
curl -fsS https://hello.takosumi.test/
```

## Return to single-machine mode

```bash
unset TAKOSUMI_LOCAL_SUBSTRATE_INGRESS_IP TAKOSUMI_LOCAL_SUBSTRATE_DNS_HOST_BIND
sudo rm /etc/systemd/resolved.conf.d/disable-stub-listener.conf
sudo systemctl restart systemd-resolved
sudo ln -sf /run/systemd/resolve/stub-resolv.conf /etc/resolv.conf
sudo bash scripts/configure-dns.sh
bash scripts/down.sh && bash scripts/up.sh
```

## Ecosystem product dev hostnames

Caddy reverse-proxies only dev hostnames that mirror production 1:1 to host
Vite servers via `host.docker.internal`:

| Dev hostname | Upstream | Command |
| --- | --- | --- |
| `https://takos.test/` (`takos.jp`) | `host.docker.internal:4322` | `cd takos/website && npm run dev` |
| `https://road.takos.test/` (`road.takos.jp`) | `host.docker.internal:1420` | `cd road-to-me/app && bun run dev` |
| `https://yurucommu.test/` (`yurucommu.com`) | `host.docker.internal:5173` | `cd yurucommu && bun run dev` |

Installable apps (`takos-office`, `takos-computer`, `yurucommu`) serve under
`*.app.takos.jp` tenant subdomains inside Takos rather than dedicated root dev
hostnames. If multiple Vite dev servers run simultaneously, assign distinct
`server.port` values and update `Caddyfile` to match.

## Binary-native variant (without Docker Compose)

On a Linux dev host without Docker, install `dnsmasq` and `caddy` directly with
Caddy `tls internal` to preview static docs/website builds over HTTPS:

```bash
sudo apt install -y dnsmasq caddy

sudo tee /etc/dnsmasq.d/takos-local-substrate.conf <<EOF
bind-interfaces
listen-address=<DEV_LAN_IP>
no-resolv
no-hosts
address=/takosumi.test/<DEV_LAN_IP>
address=/takos.test/<DEV_LAN_IP>
address=/yurucommu.test/<DEV_LAN_IP>
server=1.1.1.1
server=8.8.8.8
EOF

sudo tee /etc/caddy/Caddyfile <<'EOF'
{ auto_https disable_redirects }

takosumi.test {
  tls internal
  encode gzip
  handle_path /docs/* {
    root * /path/to/takosumi/docs/.vitepress/dist
    try_files {path} {path}.html {path}/index.html /404.html
    file_server
  }
  handle {
    root * /path/to/takosumi/website/.output/public
    try_files {path} {path}/index.html /index.html
    file_server
  }
}
EOF

sudo tee /etc/systemd/resolved.conf.d/disable-stub-listener.conf <<'EOF'
[Resolve]
DNSStubListener=no
EOF
sudo systemctl restart systemd-resolved caddy dnsmasq

sudo cp /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt \
  /tmp/takos-caddy-root.crt

cd <repo-root>/takosumi && npm --prefix docs run build
cd <repo-root>/takosumi/website && npm run build
```

Caddy `file_server` reads built outputs directly on every refresh without
reloading.

## Known constraints

- Pebble regenerates its root CA after `docker compose down -v`; reinstall the
  root CA on the dev host and every LAN client after a full volume wipe.
- Only one `local-substrate` stack can own `*.takosumi.test` per LAN.
- Linux + `systemd-resolved` only (macOS and Windows are separate).
