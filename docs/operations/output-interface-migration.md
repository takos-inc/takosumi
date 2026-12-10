# One-Time Migration from Output Conventions to Interfaces

Operator-only procedure for migrating pre-v1 Capsules that relied on
`service_exports`, `service_bindings`, or `app_deployment` output conventions
to explicit `Interface` records. Legacy Outputs remain ordinary OpenTofu
Outputs and never regain fallback discovery authority.

## Invariants

- Reports return only Output names, IDs, and digests (never secret values).
- Secret-shaped Output names (`token`, `password`, `bearer`, signing keys) are
  excluded from candidates and never copied into Interfaces or audit records.
- Known first-party Capsules use stored service-side `interfaceBlueprints`
  exclusively; callers cannot substitute blueprints.
- Unknown third-party Capsules require explicit owner/operator selection of
  Output name, Interface type/version, and input name.
- Confirmation fences exact `Capsule.updatedAt`, `InstallConfig.updatedAt`,
  current Output ID/digest, output-name digest, and blueprint digest.
- Migration completes only after the Interface reaches `Resolved` and durable
  Activity evidence (`interface.output_convention_migrated`) is written;
  re-running the same confirmation request is idempotent.

## 1. Report

```http
GET /internal/v1/workspaces/{workspaceId}/migrations/output-interfaces
Authorization: Bearer {deploy-control-token}
```

Inspect `candidates` (exact fences + value-free `availableOutputNames`),
`completed` (evidence + Interface IDs), and `issues` (fail-closed blockers).

## 2. Confirm known first-party Capsules (`mode=service_blueprints`)

```http
POST /internal/v1/workspaces/{workspaceId}/migrations/output-interfaces
Authorization: Bearer {deploy-control-token}
Content-Type: application/json

{
  "candidate": { "...": "verbatim candidate from GET response" }
}
```

## 3. Confirm unknown third-party Capsules (`mode=owner_selection_required`)

```json
{
  "candidate": { "...": "verbatim candidate from GET response" },
  "selection": {
    "name": "main-mcp",
    "type": "mcp.server",
    "version": "2025-11-25",
    "document": { "transport": "streamable-http" },
    "inputName": "endpoint",
    "outputName": "launch_url",
    "access": {
      "visibility": "private",
      "resourceUriInput": "endpoint"
    }
  }
}
```

Specify an optional RFC 6901 JSON `pointer` if needed. Move runtime credentials
to an `oauth2` InterfaceBinding or explicit Secret materializer and rotate them.

## 4. Verify

Re-run `GET` and confirm the Capsule appears under `completed` with
`interface.output_convention_migrated` in Workspace Activity. No rollback
re-enables legacy output discovery; deprecate unwanted Interfaces normally.

## 5. One-time provenance backfill (`metadata.createdUnder`)

Third-party Interfaces migrated before app-ownership tracking lack
`metadata.createdUnder` and appear under `needsReview`. Run the compare-and-set
backfill once to stamp `createdUnder: "operator"` on matching untouched
Interfaces:

```bash
bun scripts/backfill-legacy-output-interface-provenance.ts \
  --adapter=/absolute/operator/legacy-output-provenance.ts --dry-run
bun scripts/backfill-legacy-output-interface-provenance.ts \
  --adapter=/absolute/operator/legacy-output-provenance.ts \
  --apply --plan-digest=sha256:<reviewed-digest>
```

Open D1 stores with `{ schemaMode: "predeployed" }` (the script rejects
`"bootstrap"` DDL mode) and PostgreSQL stores without running migrations. The
script updates only `metadata.createdUnder` via CAS on exact spec-digest
matches and never modifies InterfaceBindings.
