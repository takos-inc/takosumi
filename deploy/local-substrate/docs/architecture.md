# local-substrate architecture

## Scope

Integration test bed for Takosumi (service, Accounts, cloud worker, and
dashboard SPA) only. Direct Takos (`takos-app`, `takos-git`) and Yurucommu
services stay out of this Compose stack and run in their own repositories (see
[README.md "Scope: Takosumi-only"](../README.md#scope-takosumi-only)).

## Three ingress layers

| Layer | Container | Role |
| --- | --- | --- |
| **Ingress** | `caddy` | `*.takosumi.test` TLS termination and reverse proxy; dynamic routes via Caddy admin API (`:2019`) |
| **TLS authority** | `pebble` | Local ACME staging server issuing certs to Caddy (ACME directory `https://pebble:14000/dir`, management API `:15000`) |
| **DNS** | `coredns` | Wildcard zone `*.takosumi.test -> 127.0.0.1` with dynamic zone updates in Phase 3 |

## TLS chain of trust

```text
host trust store
  └── pebble issuance root          (captured by up.sh, installed by ca-install.sh)
        └── certs Pebble issues to Caddy   (verified by browser/curl)

caddy/runtime/pebble.minica.pem      (copied from pebble container by up.sh)
  └── Pebble HTTPS endpoint cert     (root Caddy trusts for the ACME directory)
```

Pebble regenerates its issuance root on every full volume reset (`down -v`), so
re-run `ca-install.sh` after `up.sh`.

## DNS path

```text
host curl                     container (e.g. Pebble)
   |                                |
   v                                v
 systemd-resolved              Docker embedded DNS (127.0.0.11)
   | ~takosumi.test                    | hello.takosumi.test -> caddy IP (alias)
   v                                v
 CoreDNS @127.0.0.1:53        (Phase 1+ also uses CoreDNS upstream)
   | takosumi.test zone
   v
 127.0.0.1 -> published port -> caddy:443
```

Host queries route to CoreDNS through `systemd-resolved` per-domain split DNS.
Container queries resolve Docker network aliases first, with CoreDNS as
upstream DNS for dynamic subdomains in Phase 3.

## Docker network design

Phases 0 to 2 use a single bridge network `takos-local-internal`. In Phase 3:

- `takos-local-internal`: emulators, Caddy, CoreDNS, Pebble, service, Accounts,
  and Miniflare Worker mirrors (`internal: true`, no outbound internet).
- `takos-local-egress`: joined only by the OpenTofu Runner for source fetch and
  provider APIs via the default gateway.

This physically enforces that only the Runner can reach external cloud APIs.
