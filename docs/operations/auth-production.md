# Production auth release

`takosumi-auth` serves `https://auth.takos.jp`. The release and its public
hostname are separate commands. Every command that reads Cloudflare prints a
plan; it changes production only when that plan's confirmation is passed with
`--confirm`. `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` select the account.

```bash
bun run deploy -- takosumi-auth plan --config <absolute config path>
bun run deploy -- takosumi-auth apply --config <absolute config path> --predecessor <serving version>
bun run deploy -- takosumi-auth open --version <serving version>
bun run deploy -- takosumi-auth close
bun run deploy -- takosumi-auth rollback --version <recorded version> --predecessor <serving version>
```

| Command | Changes | Refuses |
| --- | --- | --- |
| `apply` | Uploads one Version and serves it. The hostname and cron stay as they were, open or in maintenance. | A commit that is not on `origin/main`, another predecessor, a partly opened route, changed databases, Google client or secret names, Accounts below v5, an incomplete Control ledger, an active fence |
| `open` | Adds the retry cron, then moves only `auth.takos.jp` from `takos-maintenance`. Reads health, readiness, discovery and keys from the exact Version. | A Version this command did not produce |
| `close` | Returns the hostname to `takos-maintenance`, then removes the cron. Works from any checkout. | A hostname held by any other Worker |
| `rollback` | Serves a recorded Version again. | An open route, other databases or secrets, a Version that cannot read the current Control schema |

The config keeps its placeholders. `apply` takes the two database IDs and the
Google client ID from the predecessor, and inherits each secret from that exact
Version, so no secret value is read or passed. A Version without a recorded
schema limit counts as readable up to v79.

`close` reads only the hostname before moving it, so an unexpected cron, route
or subdomain cannot keep the issuer open. It removes every cron and then checks
that `auth.takos.jp` no longer answers from this Worker.

After a mutation nothing is retried. Reads are repeated for about one minute. An
`incomplete` report names the uploaded Version, the serving Version and the
hostname's Worker. For `open`, run `close`; for `apply`, read the served
Version before planning again. Cron changes take up to
[15 minutes](./web-production.md#cron-propagation), and a deployment refused with
`secrets_changed` needs a
[separate confirmation](./web-production.md#secrets_changed).

`open` and `close` use the same two domain requests as Wrangler, after checking
that the changeset moves this one hostname and nothing else. They are tested against a stand-in
for Cloudflare and have not run in production.
