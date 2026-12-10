# Root CA install and DNS split (Linux native)

To terminate `https://*.takosumi.test` locally with Pebble-issued certificates,
apply two one-time host settings after `bash scripts/up.sh`:

1. Add the Pebble issuance root to the host trust store (so `curl`, Chrome, and
   Firefox verify certificates cleanly).
2. Configure `systemd-resolved` per-domain split DNS (`*.takosumi.test -> 127.0.0.1`)
   to route `.test` lookups to CoreDNS.

```bash
sudo bash scripts/ca-install.sh
sudo bash scripts/configure-dns.sh
```

## Manual steps

### Install Pebble issuance root

```bash
file caddy/runtime/pebble-issuance-root.pem

sudo cp caddy/runtime/pebble-issuance-root.pem \
  /usr/local/share/ca-certificates/takos-local-substrate-pebble.crt
sudo update-ca-certificates
```

Pebble regenerates its issuance root after a full reset (`docker compose down -v`);
re-run `ca-install.sh` afterward to overwrite the `.crt` file.

### Configure `systemd-resolved` per-domain split DNS

```bash
sudo tee /etc/systemd/resolved.conf.d/takos-local-substrate.conf <<'EOF'
[Resolve]
DNS=127.0.0.1
Domains=~takosumi.test
EOF

sudo systemctl restart systemd-resolved
```

The leading `~` sends only queries ending in `takosumi.test` to CoreDNS without
affecting general internet resolution. To revert:

```bash
sudo rm /etc/systemd/resolved.conf.d/takos-local-substrate.conf
sudo systemctl restart systemd-resolved
```

## Verify

```bash
dig hello.takosumi.test @127.0.0.1 +short
curl -v https://hello.takosumi.test/ 2>&1 | grep "subject"
curl -fsS https://hello.takosumi.test/
```
