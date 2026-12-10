# LAN Dev Setup Runbook (Linux Client)

> Scope: configure a Linux + `systemd-resolved` client machine to reach
> `https://*.takosumi.test` served by a separate LAN dev host.

See `deploy/local-substrate/docs/lan-host.md` for dev-host setup. macOS and
Windows are out of scope for this runbook.

## Prerequisites

- Linux client with `systemd-resolved` and `sudo`
- LAN dev host running `local-substrate` in LAN mode
  (`TAKOSUMI_LOCAL_SUBSTRATE_INGRESS_IP` and `DNS_HOST_BIND` set) with a static
  LAN IP (for example `192.168.1.50`)

## Step 1: Install the dev host's root CA

```bash
scp <dev-user>@<dev-LAN-IP>:/path/to/takosumi/deploy/local-substrate/caddy/runtime/pebble-issuance-root.pem \
  /tmp/pebble-issuance-root.pem

sudo cp /tmp/pebble-issuance-root.pem \
  /usr/local/share/ca-certificates/takos-local-substrate-pebble.crt
sudo update-ca-certificates
```

Pebble regenerates its root CA after `docker compose down -v`; re-run this step
after a full volume reset. For the binary-native Caddy (`tls internal`) variant,
copy `/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt` instead.

## Step 2: Configure per-domain DNS split in `systemd-resolved`

Replace `192.168.1.50` with the dev host's LAN IP:

```bash
sudo tee /etc/systemd/resolved.conf.d/takos-local-substrate-lan.conf <<'EOF'
[Resolve]
DNS=192.168.1.50
Domains=~takosumi.test ~takos.test ~yurucommu.test
EOF

sudo systemctl restart systemd-resolved
```

The leading `~` routes only those `.test` zones to the dev host without
affecting general internet DNS.

## Step 3: Verify

```bash
dig hello.takosumi.test +short
curl -fsS https://hello.takosumi.test/
curl -fsS https://app.takosumi.test/.well-known/openid-configuration
curl -fsS https://app.takosumi.test/healthz
```

## Teardown

```bash
sudo rm /etc/systemd/resolved.conf.d/takos-local-substrate-lan.conf
sudo systemctl restart systemd-resolved
sudo rm /usr/local/share/ca-certificates/takos-local-substrate-pebble.crt
sudo update-ca-certificates --fresh
```

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `dig` times out | Dev host CoreDNS not bound to LAN | Check `DNS_HOST_BIND=0.0.0.0` in `lan-host.md` |
| `dig` returns `127.0.0.1` | Zone not rendered with LAN IP | Re-run `bash scripts/dns-zone-render.sh` with `TAKOSUMI_LOCAL_SUBSTRATE_INGRESS_IP` |
| `curl: SSL certificate problem` | Missing or rotated root CA | Re-run Step 1 |
| Firefox untrusted cert | Firefox ignores OS trust store by default | Set `security.enterprise_roots.enabled=true` in `about:config` |
| `curl` times out after DNS resolves | Firewall blocking `:443` | Allow TCP `443`, `80`, and UDP/TCP `53` on the dev host |

## Ecosystem dev hostnames

Dev hostnames mirror production 1:1 (`.com`/`.jp` -> `.test`):

| Dev hostname | Target |
| --- | --- |
| `https://takosumi.test/` | `takosumi.com` landing + `/docs/` |
| `https://app.takosumi.test/` | `app.takosumi.com` (dashboard + accounts + control + runner) |
| `https://takos.test/` | `takos.jp` |
| `https://road.takos.test/` | `road.takos.jp` |
| `https://yurucommu.test/` | `yurucommu.com` |
| `https://<tenant>.app.takos.test/` | Dynamic tenant subdomains for deployed apps |

## Related

- `deploy/local-substrate/docs/lan-host.md`: dev host setup (including binary-native variant)
- `deploy/local-substrate/docs/root-ca-install.md`: single-machine root CA and DNS split
