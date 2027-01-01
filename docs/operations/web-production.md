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
bun run deploy -- takosumi-platform discard-upload --version <refused version>
```

| Command | Changes | Refuses |
| --- | --- | --- |
| `apply` | Uploads one Version and serves it. The hostname, cron, workers.dev, preview URLs and settings stay as they were. | A commit that is not on `origin/main`, another predecessor, a missing or replaced secret, a changed or lost database, bucket or Durable Object, a new Durable Object migration, a partly opened route, a Control schema newer than this source |
| `open` | Adds the `*/5 * * * *` cron, then moves only `app.takosumi.com` from `takos-maintenance`. Reads the home page, discovery and sign-in redirect from the exact Version. | A Version that is not serving everything or was not made by `apply`, another Control schema, a missing entrypoint on `takoserver-control` or `takosumi-auth`, a runner image that differs between Web, Control and Compute |
| `close` | Returns the hostname to `takos-maintenance`, then removes the cron. Works from any checkout. | A hostname held by any other Worker |
| `rollback` | Serves a recorded Version again. | An open route, other databases, buckets, Durable Objects or secret names, a Version that cannot read the current Control schema |
| `discard-upload` | Permanently deletes the newest upload, so that the next one inherits from the upload before it. | A Version this command did not upload, one that is not the newest, was ever in the listed deployments, or kept every secret |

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
An upload of this command that was never served does not block the next one
while it has the same secret names as the serving Version.

After the upload `apply` reads the Version back and compares every binding,
secret name and Durable Object namespace before serving it. It then checks again
what the Web depends on:

- the Workers `takoserver-control`, `takoserver-compute`, `takosumi-auth` and
  `takos-maintenance`. A change stops the release with
  `dependency_workers_changed:<names>`.
- this Worker's hostnames, cron, subdomain and settings, and zone routes whose
  pattern covers `app.takosumi.com`. A change stops it with `route_changed`.

Any other Worker that changed is listed in `unrelatedWorkerChanges` and stops
nothing.

## After a failure

Nothing is retried after a write. An `incomplete` report names the stage, the
uploaded Version or `unknown`, the serving Version, the hostname's Worker and
the reason. Read that state before planning again. For `open`, run `close`.

| `stage` of a failed `apply` | State |
| --- | --- |
| `upload` | The upload may or may not exist. The predecessor still serves. |
| `uploaded` | The Version exists and was not served. |
| `activate` | The deployment outcome is unknown or was refused. `servingVersion` tells which. |
| `activated` | The new Version serves everything; only a later check failed. Do not upload again. Fix what the reason names, then run `open`, or `rollback` while the route is closed. |

Reads after a write are repeated for about one minute, because Cloudflare may
answer with the earlier state. Writes are never repeated.

### Cron propagation

`crons.configured` is what the schedule API returned. Cloudflare may take up to
15 minutes to start or stop scheduled runs, so the command reports
`observed: "not_checked"`. After `close`, wait 15 minutes before work that needs
the Web to be quiet, such as a [Control migration](./control-d1-schema-predeploy.md),
and check there that no Run is active.

### `secrets_changed`

Cloudflare refuses a deployment with error 10220 when a secret changed after the
selected Version was uploaded. Nothing was deployed. The report lists
`changedSecrets` and a `secretConfirmation`. The selected Version serves the
secret values it was uploaded with. Only if that is intended, run the same
command again with its `--confirm` value and
`--confirm-secrets '<secretConfirmation>'`. The command first tries the ordinary
deployment again and forces it only when Cloudflare lists exactly the same
names. An `apply` uploads a new Version again for this. If Cloudflare lists no
readable names the command never forces.

### `newest_upload_secrets_differ`

The newest upload was refused because it does not have the serving Version's
secret names, and the next upload would inherit that. Run `discard-upload` for
the Version named in the error, then plan `apply` again. The serving Version is
not touched and no secret value is read.

If the deletion is refused, or a change outside this command lost the secret,
stop. Setting a secret again needs its value: take it from the operator's secret
store, never generate a new `TAKOSUMI_SECRET_STORE_PASSPHRASE` (it decrypts stored
credentials). A secret change is an upload of its own, so a Version that
contains it must be reviewed and served before this command accepts it as the
predecessor.

The Version that served before the first launch cannot read the current Control
schema, so `rollback` refuses it. Close the route and publish a repaired commit.

`open` and `close` send the same domain requests as Wrangler, after checking
that the changeset moves this one hostname and leaves the target's other
hostnames as they are. The commands are tested against a
stand-in for Cloudflare and have not run in production.

The earlier `plan`, `execute`, `recover`, `restore` and `status` commands of this
surface needed a runner Container in the Web config. Production has none, so
they are gone here; `takosumi-platform-staging` keeps them.
