# Browser test playbook (claude-in-chrome)

Manually reproducible end-to-end checklist for local-substrate user-facing
flows from host Chrome via MCP.

## Prerequisites

```bash
cd takosumi/deploy/local-substrate
bash scripts/up.sh --profile postgres
# Or Worker-first probe (app.takosumi.test stays the canonical platform host;
# service*.takosumi.test is a local-only worker probe):
# bash scripts/up.sh --profile workers
sudo bash scripts/ca-install.sh         # trust Pebble issuance root
sudo bash scripts/configure-dns.sh      # *.takosumi.test -> 127.0.0.1
```

After `ca-install.sh` Chrome trusts Pebble-issued certificates, and after
`configure-dns.sh` the host resolves `app.takosumi.test` and local worker probe
hosts via CoreDNS.

## Smoke flow A: Accounts OIDC discovery

1. Navigate to `https://app.takosumi.test/.well-known/openid-configuration`.
2. Expect HTTP 200 with valid OIDC config JSON and `issuer` equal to
   `https://app.takosumi.test`.
3. Verify the certificate chain terminates at `Pebble Root CA`.

## Smoke flow B: Local-only worker service probe

1. Navigate to `https://service.takosumi.test/healthz`.
2. Under `--profile workers`, expect HTTP 200 from the Takosumi service Worker.
3. Use `https://app.takosumi.test` for user-facing flows; this host is a local
   probe only.

## Smoke flow C: Takosumi service Worker probe

1. Under `--profile postgres`, open `https://service-worker.takosumi.test/healthz`.
2. Under `--profile workers`, open `https://service.takosumi.test/healthz`.
3. Expect HTTP 200 with `{"ok":true,"provider":"cloudflare-worker"}`.
4. Do not use the retired `/storage/healthz` path.

## Smoke flow D: Takosumi upstream OAuth

1. Navigate to `https://app.takosumi.test/sign-in`.
2. Select Local OIDC and expect redirect to
   `https://oauth-mock.test/local-oidc/authorize?...`.
3. Complete the mock flow and expect redirect to
   `https://app.takosumi.test/sign-in/callback?code=...`.
4. Confirm the dashboard session is established.

## Smoke flow E: deployment authority

Exact-provenance Capsule install, Plan/Apply, and run/state/output verification
uses the account-plane platform smoke rather than local internal APIs:

1. From the repo root, inspect options with:
   ```bash
   bun run smoke:platform-control-plane -- --help
   ```
2. Run against the target platform with explicit credentials to verify exact
   Git `SourceSnapshot`, compatibility declaration, install-plan review Run,
   and Apply.
3. `scripts/smoke.sh` covers `local-substrate` health/isolation only and does
   not duplicate this deployment-authority smoke.

Dynamic `<id>.app.takosumi.test` projection is deferred until an
operator-internal route projection source exists.

## Failure flow F: Public-deploy route closure

1. Run:
   ```bash
   bash scripts/prove-no-public-leak.sh
   ```
2. Expect closed public deployment routes to return 404, CoreDNS to deny public
   ACME DNS lookups, and emulator containers to publish zero host ports.

## Notes

- `--cacert` is needed only when running `curl` without host trust; Chrome uses
  the system trust store after `ca-install.sh`.
- After a full Pebble reset (`down -v` then `up.sh`), the issuance root rotates
  and `ca-install.sh` must be re-run to restore host trust.
