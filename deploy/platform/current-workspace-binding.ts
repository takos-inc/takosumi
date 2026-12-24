import { D1AccountsStore } from "@takosjp/takosumi-accounts-service";
import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import { createDerivedWorkspaceBillingEnrollment } from "../../accounts/service/src/workspace-billing-organization.ts";
import { CloudflareD1OpenTofuControlStore } from "../../core/adapters/storage/control-d1/store.ts";
import { projectWorkspaceBillingBinding } from "../../core/domains/workspace-billing-bindings/mod.ts";
import { AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY } from "../accounts-cloudflare/src/staging-target.ts";
import type { CloudflareWorkerEnv } from "./worker.ts";

type DirectoryEnv = Pick<CloudflareWorkerEnv,
  "TAKOSUMI_ACCOUNTS_DB" | "TAKOSUMI_CONTROL_DB" | "TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE" |
  "TAKOSUMI_CONTROL_D1_SCHEMA_MODE" | "TAKOSUMI_SHARED_AUTH_PROFILE" | "TAKOSUMI_ENVIRONMENT">;

/** Re-read an already enrolled membership. No bootstrap, enrolment, role or payment grant. */
export async function readCurrentWorkspaceBinding(env: DirectoryEnv, input: unknown) {
  if (env.TAKOSUMI_ENVIRONMENT !== "staging" || env.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" ||
    env.TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE !== "predeployed" || env.TAKOSUMI_CONTROL_D1_SCHEMA_MODE !== "predeployed" ||
    !input || typeof input !== "object" || Array.isArray(input)) return null;
  const keys = Object.keys(input).sort().join(",");
  const owner = keys === "account,requireOwner,workspaceId" && (input as Record<string, unknown>).requireOwner === true;
  if (!owner && keys !== "account,workspaceId") return null;
  const { account, workspaceId } = input as Record<string, unknown>;
  if (typeof account !== "string" || !/^tsub_[A-Za-z0-9_-]{1,123}$/u.test(account) ||
    typeof workspaceId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(workspaceId)) return null;

  const subject = account as TakosumiSubject;
  const accounts = new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, { schemaMode: "predeployed" });
  const workspaces = new CloudflareD1OpenTofuControlStore(env.TAKOSUMI_CONTROL_DB, { schemaMode: "predeployed" });
  const member = async () => {
    const snapshot = await workspaces.readWorkspaceMembership(workspaceId, account);
    if (!snapshot || snapshot.workspace.archivedAt !== undefined || snapshot.workspace.id !== workspaceId || snapshot.member.workspaceId !== workspaceId ||
      snapshot.member.accountId !== account || snapshot.member.status !== "active" ||
      !snapshot.member.roles.some(role => ["owner", "admin", "member", "viewer"].includes(role))) return null;
    // Select a stricter read without disclosing the owner or adding any payment authority.
    if (owner && (snapshot.workspace.ownerUserId !== account || !snapshot.member.roles.includes("owner"))) return null;
    return snapshot;
  };
  // The two independent databases can answer concurrently. Keep both
  // checks on each side of the retained binding read, without a result cache.
  const snapshot = () => Promise.all([accounts.isCurrentCanonicalAccount(subject), member()]);
  const [active, before] = await snapshot();
  if (!active || !before) return null;
  const records = await workspaces.readWorkspaceBillingBindingRecords(workspaceId);
  const { binding } = projectWorkspaceBillingBinding(before.workspace, records);
  if (!binding || binding.workspaceId !== workspaceId || binding.workspaceCreatedAt !== before.workspace.createdAt ||
    binding.billingAuthority !== AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY) return null;
  // The staging issuer derives both references locally, without a provider call.
  const expected = await createDerivedWorkspaceBillingEnrollment(binding.billingAuthority).ensureOrganization(binding);
  if (!expected || expected.organizationRef !== binding.organizationRef ||
    expected.ownerAcknowledgementRef !== binding.ownerAcknowledgementRef) return null;
  const [stillActive, after] = await snapshot();
  if (!stillActive || !after || after.member.id !== before.member.id || after.workspace.createdAt !== binding.workspaceCreatedAt ||
    after.workspace.ownerUserId !== before.workspace.ownerUserId || after.workspace.handle !== before.workspace.handle ||
    after.workspace.type !== before.workspace.type) return null;
  return { account, workspaceId, workspaceRef: binding.workspaceRef, organization: binding.organizationRef };
}
