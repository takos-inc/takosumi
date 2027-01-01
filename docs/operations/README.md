# Takosumi Operator Runbooks

This directory holds operational runbooks for operators running Takosumi for
their users. These files cover deployment, migrations, backups, and incident
response. They are not published product docs and are excluded from the public
VitePress sites.

Official Takosumi hosted service procedures for Stripe, hosted capacity, and
production environments live in the separate hosted operator repository.

## Before any production change

Prepare the following before mutating a production environment:

1. Target commit SHA and built artifact digest.
2. Database migration plan and verified backup.
3. Post-deploy verification endpoints and expected outcomes.
4. Rollback path, or a forward-repair plan for non-reversible changes.
5. Independent review for changes to secrets, authentication, billing, or data
   deletion.

Run `bun run check` for the repository gate and `bun run deploy -- --contract`
to inspect registered deployment surfaces before invoking a deploy.

## Runbooks by topic

### Deploy and rollback

- [Platform Worker deployment](./platform-worker-deploy.md)
- [Production Web release](./web-production.md)
- [Rehearse the production releases](./production-release-rehearsal.md)
- [Runner image release](./runner-image-release.md)
- [Deploy topology notes](./deploy-topology-notes.md)
- [Release artifacts](./release-artifacts.md)
- [v1/v2 release procedure](./takosumi-v1-release.md)
- [Rollback SOP](./rollback-sop.md)

### Database and persisted data

- [Control D1 schema predeploy](./control-d1-schema-predeploy.md)
- [Control D1 restore, v79 to v85](./control-d1-restore-v79-v85.md)
- [Online DB migrations](./online-db-migrations.md)
- [Backup and restore drills](./backup-restore-drills.md)
- [Disaster recovery](./disaster-recovery.md)
- [Source polling and archive retirement](./source-maintenance.md)
- [Source ownership backfill and split](./source-ownership-migration.md)
- [Resource state adoption](./resource-state-adoption.md)
- [Local state recovery](./local-state-recovery.md)
- [Frozen State export for standard OpenTofu](./local-state-export.md)
- [Output and Interface migration](./output-interface-migration.md)
- [Retired Dependency maintenance](./retired-dependency-maintenance.md)
- [Capsule scopeRef backfill](./capsule-scope-ref-backfill.md)
- [App storage roots (`apps/`)](./app-storage-roots.md)
- [Workspace policy bake](./workspace-policy-bake.md)
- [App uninstall authority](./app-uninstall-authority.md)
- [FormRef migration](./exact-formref-migration.md)

### Security

- [Security threat model](./security-threat-model.md)
- [Optional shared-account browser authentication](./shared-account-authentication.md)
- [Runner sandbox security](./runner-sandbox-security.md)
- [Secret rotation](./secret-rotation.md)
- [Secret rotation policy](./secret-rotation-policy.md)
- [Cloudflare OAuth provider connections](./cloudflare-oauth.md)
- [Shared-account OIDC rollout](./shared-account-oidc.md)
- [Patch management](./patch-management.md)
- [Vulnerability response](./vulnerability-response.md)

### Daily operations and incident response

- [Troubleshooting](./troubleshooting.md)
- [GET probe for hanging public API reads](./troubleshooting.md#when-public-api-reads-hang)
- [Runner timing diagnostics](./runner-timing-diagnostics.md)
- [Legacy Workspace route telemetry](./legacy-workspace-telemetry.md)
- [Incident response](./incident-response.md)
- [On-call](./oncall.md)
- [Cost monitoring](./cost-monitoring.md)
- [LAN development setup](./lan-dev-setup.md)

### Quality and verification

- [Install-to-serving E2E](./install-serving-e2e.md)
- [CI quality gates](./ci-quality.md)
- [Dashboard browser E2E](./dashboard-browser-e2e.md)

### Resource and Form packages

- [Form package installation](./form-package-installation.md)
- [Form Host support and activation](./form-host-support.md)

## Relationship to public documentation

User-facing guarantees belong in [software docs](../index.md) and the
[API reference](../reference/api.md). Do not treat runbook-only internals as
public API contracts. For scheduled uninstall and re-authorization recovery,
see [scheduled deletion](../concepts/scheduled-uninstall.md). Whenever a change
affects user-visible behavior, update the public docs alongside the runbook.
