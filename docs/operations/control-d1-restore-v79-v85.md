# Restoring the Control database in the v79 to v85 window

This is the exact restore procedure for
[the fixed v79 to v85 transition](./control-d1-schema-predeploy.md#fixed-production-v79-to-v85-transition).
It is tested locally against the same commands with a SQLite stand-in for the D1
API (`tests/scripts/control_restore_v79_v85_test.ts`). It has not run against
Cloudflare. Time Travel itself, the remote export and the remote import can only
be proved by a rehearsal on a disposable database.

The Time Travel bookmark is the restore point. The export is a second copy and
the independent reference that shows whether a restore is right. It is not
byte-exact; see [Export limits](#export-limits).

Use two database names and one private directory. Nothing printed below belongs
in Git or in a ticket.

```bash
umask 077
export LIVE=<control database name> REFERENCE=<new, unused database name>
export EVIDENCE=<absolute private directory>
```

## Before `apply`

1. Close the Web and the issuer and wait 15 minutes, so that no cron run starts
   while you read. See [cron propagation](./web-production.md#cron-propagation).
2. Run the preflight. Continue only with `"status": "ready"` and
   `"applyMode": "new"`.

   ```bash
   bun run deploy -- takosumi-control-d1-schema-production-v79-v85 preflight
   ```

3. Look for content the export cannot carry, as described in
   [Export limits](#export-limits).
4. Record the bookmark, then export. An export blocks the database while it runs.

   ```bash
   bun run wrangler -- d1 time-travel info "$LIVE" --json > "$EVIDENCE/bookmark.json"
   bun run wrangler -- d1 export "$LIVE" --remote --output "$EVIDENCE/control-v79.sql"
   sha256sum "$EVIDENCE/control-v79.sql" > "$EVIDENCE/control-v79.sql.sha256"
   ```

5. Import the export into a new database. Bind no Worker to it.

   ```bash
   bun run wrangler -- d1 create "$REFERENCE"
   bun run wrangler -- d1 execute "$REFERENCE" --remote --file "$EVIDENCE/control-v79.sql"
   ```

6. Set the variables below, capture the reference and keep its `digest` outside
   both databases. Then compare it with the live database. `matched` shows that
   the export can be imported and that nothing it covers changed since.

   ```bash
   export TAKOSUMI_CONTROL_RESTORE_CF_ACCOUNT_ID=<account id>
   export TAKOSUMI_CONTROL_RESTORE_CF_API_TOKEN=<token with D1 read on both databases>
   export TAKOSUMI_CONTROL_RESTORE_REFERENCE_DB_UUID=<new database id>
   export TAKOSUMI_CONTROL_RESTORE_REFERENCE_DB_NAME="$REFERENCE"
   export TAKOSUMI_CONTROL_RESTORE_CANDIDATE_DB_UUID=<live database id>
   export TAKOSUMI_CONTROL_RESTORE_CANDIDATE_DB_NAME="$LIVE"
   bun scripts/check-control-restore.ts capture | tee "$EVIDENCE/reference.json"
   export TAKOSUMI_CONTROL_RESTORE_REFERENCE_DIGEST=<digest from reference.json>
   bun scripts/check-control-restore.ts verify
   ```

   `capture` and `verify` read a v79 database without the tables that v80 to v85
   add. They report those categories with a count of zero.
7. Run the preflight again. If it is still ready and `new`, run `apply`.

## Which case is it

Run `preflight` first. It writes nothing.

| State | What to do |
| --- | --- |
| `apply` refused before the fence; preflight says `new` | Nothing to restore. Fix the named issue and start again. |
| `"status": "unknown"` from `apply` | The last write may have run or may still run. Wait until `preflight` answers and shows the same head and fence twice, five minutes apart. Then treat it as the next row. Do not restore while an import may still run. |
| Interrupted; preflight says `resume` | Run the same `apply` from the same commit, manifest and database. It continues at the next version. No restore. |
| `resume`, but `apply` stops at the same version every time | The commit cannot finish. A repaired commit has another fence, and this lane refuses it (`fence_mismatch`). Restore the bookmark, then start again with the repaired commit. |
| `apply` finished, the fence is retained, and the data is wrong or the release is abandoned | Restore the bookmark. |
| The fence was released, or any path was opened | Do not restore. Later writes, such as credentials, Runs and ownership, would be lost while their effects outside the database stay. Repair forward. |
| Time Travel refuses the bookmark | Import the export into a new database. See the last section. |

## Restoring the bookmark

Only while the fence is retained and every path and cron is still off.

1. Record the state you are about to replace, so that the restore can be undone.

   ```bash
   bun run wrangler -- d1 time-travel info "$LIVE" --json > "$EVIDENCE/bookmark-failed.json"
   ```

2. Restore in place. This cancels running queries and replaces the whole
   database, its fence included. Keep the previous bookmark that it prints.

   ```bash
   bun run wrangler -- d1 time-travel restore "$LIVE" --bookmark <bookmark from bookmark.json>
   ```

   If the answer is lost, do not repeat the command. Continue with step 3, which
   shows whether the restore ran.
3. Compare the database with the reference, then run the preflight.

   ```bash
   bun scripts/check-control-restore.ts verify
   bun run deploy -- takosumi-control-d1-schema-production-v79-v85 preflight
   ```

   The restore is good only when `verify` prints `matched` **and** the preflight
   says `ready`, `new`, head 79 and no fence. `verify` covers the schema ledger,
   Workspaces, members, Capsules, connections, encrypted credentials, State
   pointers, billing bindings and ownership. It does not cover Runs, usage rows or
   activity.
4. The database ID did not change, so every Worker binding still works. Workers
   that read v79 can open again. Start the transition over from the beginning,
   with a new bookmark.

`authority_mismatch` with only `schema_migrations` in `differences` means the
restore did not run. Any other difference means another moment was restored or
something wrote after the bookmark. Keep everything closed and find out which.

## Export limits

`wrangler d1 export` was tested with the pinned Wrangler and its local database.
Cloudflare's remote exporter is not public, so treat these as possible there.

- **NUL characters.** The local export does not drop them. It writes the raw byte
  inside a quoted string, and SQL with such a byte cannot be imported: the
  import stops with `unrecognized token`. A tool that strips the byte would
  change the value silently. An export of a database with a NUL is therefore not
  usable as a restore point.
- **Mixed newlines.** A text value that holds both a real newline and the two
  characters `\n` comes back with two real newlines. The import succeeds and the
  value is different.
- **Large rows.** One D1 statement may have at most 100,000 bytes. A larger row
  can be exported but not imported.

This query writes one check per table. It reads only names.

```sql
select 'select ''' || m.name || ''' as name, coalesce(sum(' ||
  group_concat('instr(cast("' || c.name || '" as blob), x''00'') > 0', ' or ') || '), 0) as nul, coalesce(sum(' ||
  group_concat('(instr("' || c.name || '", char(10)) > 0 and instr("' || c.name || '", ''\n'') > 0)', ' or ') || '), 0) as mixed, coalesce(sum(' ||
  group_concat('coalesce(length(cast("' || c.name || '" as blob)), 0)', ' + ') || ' > 90000), 0) as large from "' || m.name || '"' as query
from sqlite_master m join pragma_table_info(m.name) c
where m.type = 'table' and m.name not like 'sqlite_%' and m.name not like '_cf_%'
  and lower(c.type) in ('text', '')
group by m.name order by m.name;
```

Run each query it returns. Every `nul`, `mixed` and `large` must be 0. They read
whole tables, so run them inside the closed window. If one is not 0, the
bookmark is the only complete restore point for that table; note the table, and
do not use the export in the last section without repairing those rows from the
live database. A Time Travel restore is not affected, because it does not go
through SQL text.

## When only the export is left

An import creates another database with another ID.

1. Keep every path and cron off. Check the file with `sha256sum -c`.
2. Import it into a new empty database as in step 5 above. A failed import is not
   repaired in place: use another new database.
3. Run `verify` with the new database as the candidate. A database made from the
   same file as the reference can only show that the import is complete.
4. Every Worker on the Control database must be published with the new ID. The
   production `apply` commands refuse a changed database ID
   (`database_identity_changed`, `stateful_binding_changed`), so this needs its own
   reviewed change. Do not weaken that check during an incident.

Writes after the export are lost. Keep the old database until the new one has
served and been checked.
