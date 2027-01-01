# Rehearse the production releases

`scripts/rehearse-production-release.ts` runs the code behind
[`takosumi-auth`](./auth-production.md), [`takosumi-platform`](./web-production.md)
and the [v79 to v85 schema lane](./control-d1-schema-predeploy.md) against
disposable Cloudflare resources. It calls the same functions as
`bun run deploy`. Only the network boundary differs: five Worker names and two
hostnames are replaced on the way out and restored on the way in, so the output
shows the production names. `bun run deploy` has no option that leads here.

It refuses, before any write:

- a request that is not on its list of exact paths, which includes every real
  Worker name;
- a hostname that is not in the names file, and any name whose first label does
  not start with `rehearsal-`;
- a database that is not in the names file, is listed there as production, or
  whose name at Cloudflare does not start with the prefix;
- a Web config with another Worker, hostname, database, bucket, rate-limit
  namespace or kind of binding.

Rows of real Workers in account-wide lists are dropped. A real Worker on a listed
hostname, or an unlisted hostname on a disposable Worker, stops the run.

## Resources

| Resource | Name |
| --- | --- |
| A zone in the account | One whose hostnames may be created and deleted, not a production zone if possible. Hostnames: `rehearsal-…` for the issuer and the Web, and one more that maintenance keeps |
| Workers | `<prefix>-maintenance`, `-compute`, `-control`, `-auth`, `-web` |
| D1 | `<prefix>-accounts`, `<prefix>-control` |
| R2 | `<prefix>-<binding>` for each bucket binding of the Web config; `prepare` prints them |
| API token | This account only: Workers Scripts edit, D1 edit, R2 edit; the rehearsal zone only: Workers Routes edit, Zone read, DNS edit |

The prefix is `rehearsal-` and up to 16 lower-case letters or digits. Use a
separate account if you have one. Otherwise the token can also write the real
Workers, and only the checks above stand between them.

## Set up

Use a clean checkout of the commit you want to rehearse, with
[locked dependencies](./platform-worker-deploy.md#prepare-locked-release-dependencies).
Keep the files outside the repository. They contain secrets generated for this
rehearsal.

```bash
export CLOUDFLARE_ACCOUNT_ID=<account> CLOUDFLARE_API_TOKEN=<token>
export P=rehearsal-<id>
export DIR=<absolute private directory>
mkdir -m 700 "$DIR"
bun run wrangler -- d1 create "$P-accounts"
bun run wrangler -- d1 create "$P-control"
```

Write `$DIR/names.json` with the two new IDs. `refusedDatabaseIds` takes the real
Accounts and Control database IDs; they are not in this repository.

```json
{
  "prefix": "rehearsal-<id>",
  "authHostname": "rehearsal-<id>-auth.<zone>",
  "webHostname": "rehearsal-<id>-app.<zone>",
  "otherHostnames": ["rehearsal-<id>-other.<zone>"],
  "accountsDatabaseId": "<id of $P-accounts>",
  "controlDatabaseId": "<id of $P-control>",
  "refusedDatabaseIds": ["<production Accounts id>", "<production Control id>"]
}
```

`prepare` reads the two production configs and writes copies with the databases,
buckets, rate-limit namespaces and runner image replaced. It also writes the
Workers to start from and two database files. It does not contact Cloudflare.

```bash
R() { bun scripts/rehearse-production-release.ts --names "$DIR/names.json" --allow-unmerged-source "$@"; }
R prepare <absolute Auth config> <absolute Web config> "$DIR/files"
F="$DIR/files"
bun run wrangler -- r2 bucket create <each bucket that prepare printed>
bun run wrangler -- d1 execute "$P-accounts" --remote --file "$F/accounts-v5.sql"
bun run wrangler -- d1 execute "$P-control" --remote --file "$F/control-v79.sql"
bun run wrangler -- deploy --config "$F/maintenance/wrangler.json"
bun run wrangler -- deploy --config "$F/compute/wrangler.json"
bun run wrangler -- deploy --config "$F/control/wrangler.json"
bun run wrangler -- deploy --config "$F/auth-seed/wrangler.json" --secrets-file "$F/auth-seed/secrets.json"
bun run wrangler -- deploy --config "$F/web-seed/wrangler.json" --secrets-file "$F/web-seed/secrets.json"
```

Before the next step, all three hostnames must answer 503 over HTTPS. Leave out
`--allow-unmerged-source` once the commit is on `origin/main`. The checkout must
be clean either way.

`<serving>` is the Version in the last entry of:

```bash
bun run wrangler -- deployments list --name "$P-auth"
bun run wrangler -- deployments list --name "$P-web"
```

## Run

Run each command without `--confirm` first and read the plan. Then repeat it with
`--confirm <confirmation from the plan>`.

```bash
# Auth: two Versions, because rollback needs one that this command recorded.
R auth apply --config "$F/auth.toml" --predecessor <serving auth>          # prints version A1
R auth apply --config "$F/auth.toml" --predecessor <A1>                    # prints version A2
R auth rollback --version <A1> --predecessor <A2>
R auth open --version <A1>
R auth close

# Control database, v79 to v85. Follow control-d1-restore-v79-v85.md for the backup.
export TAKOSUMI_CONTROL_D1_SOURCE_COMMIT="$(git rev-parse HEAD)"
R schema preflight
R schema plan
R schema apply --confirm-manifest <manifestDigest from plan>
R schema release --confirm-manifest <manifestDigest from plan>
R schema verify

# Web, with the issuer open as in production.
R auth open --version <A1>
R web apply --config "$F/web.toml" --predecessor <serving web>             # prints version W1
R web open --version <W1>
R web close
R auth close
```

`apply` uploads and activates. Each `open` and `close` moves a hostname between
the disposable Workers. The third hostname must stay on maintenance throughout.

Then try what failed in the review:

- **Changed secret (10220).** With the route closed, run `R auth apply` again, so
  that the newest upload A3 serves; Wrangler refuses to change a secret otherwise.
  Run `bun run wrangler -- secret put TAKOSUMI_DEPLOY_CONTROL_TOKEN --name "$P-auth"`
  and take the new serving Version S. Then run
  `R auth rollback --version <A3> --predecessor <S>` with its confirmation.
  Expect `secrets_changed`, the secret's name, and no deployment. Repeat with the
  printed `--confirm-secrets` value.
- **Lost secret.** Run
  `bun run wrangler -- versions secret delete <a Web secret> --name "$P-web"`.
  The next `R web apply` must refuse. `discard-upload` must refuse this Version too,
  because this command did not upload it.
- **Lost connection.** Cut the network during a confirmed `close`, then run
  `close` again.
- **Time Travel.** Restore `$P-control` to a bookmark as described in
  [the restore procedure](./control-d1-restore-v79-v85.md), and compare an export
  of a row that contains a NUL character.

## What differs from production

- The two uploaded files have a few added lines that turn the disposable
  hostnames into the production ones inside the Worker. The Workers answer only
  for `auth.takos.jp` and `app.takosumi.com`, and their variables still say so.
  Redirects therefore point to production: **do not sign in through the
  rehearsal**, because the browser would continue on the real issuer.
- `takoserver-control` is an empty Worker with the right entrypoint names.
  The image and Container of `takoserver-compute` are answered locally, since a
  Container image cannot be disposable. Nothing runs OpenTofu.
- The databases are empty. Size, duration and locking of the real migration are
  not rehearsed.
- The first Web predecessor is a stub, so Web `rollback` is refused until two
  Versions have been applied.

## Clean up

The script never deletes anything. Remove the Workers, then the databases,
buckets and DNS records, by their full names:

```bash
bun run wrangler -- delete --name "$P-web"
bun run wrangler -- delete --name "$P-auth"
bun run wrangler -- delete --name "$P-control"
bun run wrangler -- delete --name "$P-compute"
bun run wrangler -- delete --name "$P-maintenance"
bun run wrangler -- d1 delete "$P-accounts"
bun run wrangler -- d1 delete "$P-control"
bun run wrangler -- r2 bucket delete <each bucket>
```

Then delete `$DIR` and revoke the token.
