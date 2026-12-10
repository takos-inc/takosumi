# Install-to-Serving E2E Command

`bun run e2e:install-serving` installs a known app (Yurucommu's Git module) into
a target environment, verifies that the deployed runtime serves the expected
HTTP responses, and destroys the Capsule in one command. It drives Takosumi's
canonical Source -> Install plan -> Plan -> Apply -> Output -> Destroy path
without duplicating install logic.

## What it verifies

- **Real HTTP serving**: inspects response bodies for `/healthz`, `/readyz`,
  `/.well-known/social-server`, and `/nodeinfo/2.0` (not just HTTP 200).
- **Single-line phase and reason on failure**: reports `plan`, `apply`,
  `output`, `serving`, or `destroy` together with the failing Run's `status`,
  `errorCode`, and redacted error diagnostic.
- **Full teardown**: requires the public URL to return `404` after destroy. On
  failure, reports `cleanup: capsule ... still exists` without mutating an
  in-flight Run.

## Usage

```bash
cd ../takosumi
bun run e2e:install-serving -- --workspace <ws_...|@handle> --token-file <path>
```

| Option | Meaning |
| --- | --- |
| `--workspace` | Target Workspace ID or `@handle` (or `TAKOSUMI_INSTALL_E2E_WORKSPACE`) |
| `--token-file` | Absolute path (mode `0600`) to a Takosumi PAT or session token (or `TAKOSUMI_INSTALL_E2E_TOKEN_FILE`) |

Defaults: origin `https://app-staging.takosumi.com`, Yurucommu profile,
environment `integration`, Source path `.`, module path `deploy/takoform`,
preferring the renewable Takoform connection (`broker-renewable`; pass
`--connection-id` if ambiguous).

`modulePath` is relative to the SourceSnapshot root (`.`): setting Source path
to `deploy/takoform` breaks Yurucommu's root `sourceBuild` (`bun install` at
repo root), while repeating `deploy/takoform` in both paths fails compatibility
check with `repository_install_ux_module_missing`.

## Output and evidence

Exit codes: `0` on pass, `1` on install/serving failure, `2` on invalid args.
Pass `--json` for a single JSON summary line. Evidence is written with mode
`0700` to `--evidence-dir` (default `$TMPDIR/takosumi-install-serving-e2e/<stamp>`):
`smoke-invocation.json` (token redacted), `smoke-result.json`,
`smoke-stdout.log`, `smoke-stderr.log`, `summary.json`, and on Run failure
`run-logs-<run-id>.json` (mode `0600`).

## Reading failures

- `phase=connection`: preflight check on token scope, Workspace, and
  ProviderConnection (creates zero Runs).
- `phase=source`: Git reachability, `--source-ref`, and module path.
- `phase=plan` / `phase=apply`: read `errorCode` and redacted `error`
  diagnostics from `/api/v1/runs/<id>/logs` (full log in `run-logs-<id>.json`).
- `phase=serving`: Run succeeded, but public URL propagation or HTTP body
  checks failed.
- `phase=destroy`: teardown failed; inspect the printed Capsule and Run IDs and
  forward-repair rather than hiding the failure.

## Out of scope

Production environments (default target is staging), container apps, native
actor hostnames/certs, and provider-internal Plan/Apply implementations.
