# Production Web release

`takosumi-platform` publishes the Worker behind `https://app.takosumi.com`.
Publishing and opening the public hostname are separate commands. Every command
prints a plan; it changes production only when that plan's confirmation is
passed with `--confirm`. `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
select the account.

```bash
bun run deploy -- takosumi-platform apply --config <absolute config path> --predecessor <serving version>
bun run deploy -- takosumi-platform open --version <serving version>
bun run deploy -- takosumi-platform close
bun run deploy -- takosumi-platform rollback --version <recorded version> --predecessor <serving version>
```

| Command | Changes | Refuses |
| --- | --- | --- |
| `apply` | Uploads one Version and serves it. The hostname, cron, workers.dev, preview URLs and settings stay as they were. | A commit that is not on `origin/main`, another predecessor, a missing or replaced secret, a changed or lost database, bucket or Durable Object, a new Durable Object migration, a partly opened route, a Control schema newer than this source |
| `open` | Adds the `*/5 * * * *` cron, then moves only `app.takosumi.com` from `takos-maintenance`. Reads the home page, discovery and sign-in redirect from the exact Version. | A Version that is not serving everything or was not made by `apply`, another Control schema, a missing entrypoint on `takoserver-control` or `takosumi-auth`, a runner image that differs between Web, Control and Compute |
| `close` | Returns the hostname to `takos-maintenance`, then removes the cron. Works from any checkout. | A hostname held by any other Worker |
| `rollback` | Serves a recorded Version again. | An open route, other databases, buckets, Durable Objects or secret names, a Version that cannot read the current Control schema |

## Publishing

Prepare the locked dependencies as described in
[Prepare locked release dependencies](./platform-worker-deploy.md#prepare-locked-release-dependencies),
and migrate the Control database first with
[its own command](./control-d1-schema-predeploy.md). The config is pathless and
stays outside Git. Its only route is the custom domain, it has no Container
section, and `TAKOSUMI_EXECUTION_HOST` names the external execution Host. The
checkout's commit is the source identity; a sibling source pin is not read.

The plan builds the package and lists `addedBindings`, `changedBindings`,
`removedBindings` and `keptSecrets` by name. Read `removedBindings`: those names
stop existing in the new Version. Secrets are never removed. `openCheck` says
whether the other Workers are already in the state `open` needs; while the
route is closed it is information only, and an update of an open Web requires it.

Wrangler copies secrets from the newest upload, which may not be the serving
Version. `apply` therefore refuses with `unserved_upload` when anything other
than this command uploaded a Version or changed a secret since the predecessor.
Make that Version the serving one, or decide what it was, before planning again.

After the upload `apply` reads the Version back and compares every binding,
secret name and Durable Object namespace before serving it. It also compares the
listing of every other Worker. A deployment to another Worker in the same
account during that time stops the release before the new Version is served.

## After a failure

Nothing is retried after a write. An `incomplete` report names the stage, the
uploaded Version or `unknown`, the serving Version, the hostname's Worker and
the reason. Read that state before planning again. For `open`, run `close`.

The Version that served before the first launch cannot read the current Control
schema, so `rollback` refuses it. Close the route and publish a repaired commit.

`open` and `close` send the same domain requests as Wrangler, after checking
that the changeset moves this one hostname. The commands are tested against a
stand-in for Cloudflare and have not run in production.

The earlier `plan`, `execute`, `recover`, `restore` and `status` commands of this
surface needed a runner Container in the Web config. Production has none, so
they are gone here; `takosumi-platform-staging` keeps them.
