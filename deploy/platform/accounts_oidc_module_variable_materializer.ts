import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import type { AccountsStore } from "../../accounts/service/src/store.ts";
import { oidcClientActivationDigest } from "../../accounts/service/src/oidc-activation.ts";
import { capsuleScopeRef, type Capsule } from "../../contract/capsules.ts";
import type { InstallConfig } from "../../contract/install-configs.ts";
import { installExperienceOidcClient } from "../../contract/install-experience.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import type {
  CapsuleModuleVariableMaterialization,
  CapsuleModuleVariableMaterializer,
} from "../../core/domains/deploy-control/module_variable_materializer.ts";
import {
  assertHostNotBlocked,
  BlockedHostError,
} from "../../contract/reference/host-blocklist.ts";
import {
  accountsOidcModuleVariableProfile,
  type RepositoryAccountsOidcEndpointBackedProfile,
  type RepositoryAccountsOidcModuleVariableProfile,
} from "../../contract/reviewed-install-oidc-projection.ts";
import {
  type CapsuleOwnerSubjectPort,
  deriveCapsulePublicOidcClientIdentity,
  deriveCapsulePublicOidcOwnerSubject,
  derivePublicOidcClientId,
  registerCapsulePublicOidcClient,
  validateCapsulePublicOidcClientRegistration,
} from "../shared/runtime-composition/accounts_oidc_client_registration.ts";

const SUBJECT = /^tsub_[A-Za-z0-9_-]{1,128}$/u;
const OIDC_SCOPE = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/u;

type ExactAccountsOidcModuleVariableProfile =
  RepositoryAccountsOidcModuleVariableProfile;

export interface AccountsOidcModuleVariableControlLedger {
  getCapsule(id: string): Promise<
    | Pick<
        Capsule,
        | "id"
        | "workspaceId"
        | "name"
        | "installConfigId"
        | "installingPrincipalId"
        | "status"
      >
    | undefined
  >;
  getInstallConfig(id: string): Promise<InstallConfig | undefined>;
}

export type AccountsOidcModuleVariableAccountsLedger = Pick<
  AccountsStore,
  | "findOidcClient"
  | "findOidcClientForCapsule"
  | "saveOidcClient"
  | "revokeOidcClient"
>;

export function createTakosumiAccountsOidcModuleVariableMaterializer(input: {
  readonly control: AccountsOidcModuleVariableControlLedger;
  readonly accounts: AccountsOidcModuleVariableAccountsLedger;
  readonly issuer: string;
  /**
   * Origin of the Takosumi API that an app asks for its Interfaces, when people
   * sign in at another origin. Defaults to the issuer.
   */
  readonly accountsUrl?: string;
  /** Only an already-registered Capsule may retain this issuer. */
  readonly retainedIssuer?: string;
  /** Separate issuer for new registrations. A missing binding must not fall back to the old key. */
  readonly ownerSubjectAuthority?: { readonly port: CapsuleOwnerSubjectPort | undefined };
  readonly pairwiseSubjectSecret: string;
  readonly clock?: () => Date;
}): CapsuleModuleVariableMaterializer {
  const newIssuer = exactHttpsOrigin(input.issuer);
  const newAccountsUrl = input.accountsUrl === undefined
    ? newIssuer
    : exactHttpsOrigin(input.accountsUrl);
  const retainedIssuer = input.retainedIssuer === undefined
    ? undefined
    : exactHttpsOrigin(input.retainedIssuer);
  const pairwiseSubjectSecret = boundedSecret(
    input.pairwiseSubjectSecret,
    "pairwiseSubjectSecret",
  );
  function subjectAuthorityFor(issuer: string, ownerVariable?: string) {
    if (!ownerVariable || issuer !== newIssuer || !input.ownerSubjectAuthority) return undefined;
    const port = input.ownerSubjectAuthority.port;
    if (!port || typeof port.ownerSubject !== "function") invalid("Accounts owner subject issuer is unavailable");
    return { issuer, port };
  }
  const clock = input.clock ?? (() => new Date());

  const materialize: CapsuleModuleVariableMaterializer["materialize"] = async (
    call,
  ) => {
    if (call.phase !== "plan" && call.expectedDigest === undefined) {
      invalid("Accounts OIDC module-variable phase guard is invalid");
    }
    const currentCapsule = await input.control.getCapsule(call.capsule.id);
    if (!sameCapsuleAuthority(currentCapsule, call.capsule)) {
      invalid("Accounts OIDC module-variable Capsule is not current");
    }
    const currentConfig = await input.control.getInstallConfig(
      currentCapsule.installConfigId,
    );
    if (
      !currentConfig ||
      currentConfig.id !== currentCapsule.installConfigId ||
      currentConfig.workspaceId !== currentCapsule.workspaceId ||
      (await stableJsonDigest(currentConfig)) !==
        (await stableJsonDigest(call.installConfig))
    ) {
      invalid("Accounts OIDC module-variable InstallConfig is not current");
    }
    const capsuleExecutionAuthorityEpoch = exactExecutionAuthorityEpoch(
      call.capsuleExecutionAuthorityEpoch,
    );
    const resolvedProfile = accountsOidcModuleVariableProfile(currentConfig);
    if (!resolvedProfile) {
      if (call.expectedDigest !== undefined) {
        invalid("Accounts OIDC module-variable materialization was removed");
      }
      return undefined;
    }
    const exact = exactRepositoryProfile(resolvedProfile, currentConfig);
    assertExactMaterializerInputVariables(call.variables, exact);
    const installingPrincipalId = currentCapsule.installingPrincipalId;
    if (
      typeof installingPrincipalId !== "string" ||
      !SUBJECT.test(installingPrincipalId)
    ) {
      invalid("Accounts OIDC module-variable installing Principal is missing");
    }
    const callbackPath = exactCallbackPath(exact.callbackPath);
    const scopes = exactScopes(exact.scopes);
    const grant = installExperienceOidcClient(currentConfig.installExperience);
    if (
      !grant ||
      grant.callbackPath !== callbackPath ||
      !sameStrings(grant.scopes ?? [], scopes) ||
      grant.issuerUrlVariable !== exact.issuerUrlVariable ||
      grant.accountsUrlVariable !== exact.accountsUrlVariable ||
      grant.clientIdVariable !== exact.clientIdVariable ||
      grant.redirectUriVariable !==
        (exact.originSource === "variable" ? exact.redirectUriVariable : undefined) ||
      grant.ownerSubjectVariable !== exact.ownerSubjectVariable ||
      grant.originOutput !==
        (exact.originSource === "output" ? exact.originOutput : undefined)
    ) {
      invalid("Accounts OIDC module-variable grant is not exact");
    }
    const registration = retainedIssuer === undefined
      ? undefined
      : await input.accounts.findOidcClientForCapsule(currentCapsule.id);
    const issuer = retainedIssuer !== undefined && registration?.issuerUrl === retainedIssuer
      ? retainedIssuer
      : newIssuer;
    /**
     * Pin the address of the Takosumi API with the other reviewed values. The
     * digest names it only when it differs from the issuer. A Plan without it
     * was reviewed with the issuer as the address, so it is applied with that
     * value, and the next Plan shows the change.
     */
    const pinAccountsUrl = async (reviewed: Readonly<Record<string, unknown>>) => {
      const issuerDigest = await stableJsonDigest(reviewed);
      // An app that keeps its issuer keeps the address that goes with it.
      if (
        exact.accountsUrlVariable === undefined || issuer !== newIssuer ||
        newAccountsUrl === issuer || call.expectedDigest === issuerDigest
      ) return { digest: issuerDigest, accountsUrl: issuer };
      return {
        digest: await stableJsonDigest({ ...reviewed, accountsUrl: newAccountsUrl }),
        accountsUrl: newAccountsUrl,
      };
    };
    const activationDigest = await oidcClientActivationDigest({
      scopeRef: capsuleScopeRef(currentCapsule),
      capsuleId: currentCapsule.id,
      executionAuthorityEpoch: capsuleExecutionAuthorityEpoch,
      installConfig: currentConfig,
    });
    const clientId = await derivePublicOidcClientId(
      pairwiseSubjectSecret,
      [
        "takosumi-accounts-repository-oidc-client-v1",
        // Frozen derivation scope: the client id never moves with Workspace.
        capsuleScopeRef(currentCapsule),
        currentCapsule.id,
      ],
    );
    const subjectAuthority = subjectAuthorityFor(issuer, exact.ownerSubjectVariable);
    if (exact.originSource === "output") {
      const ownerSubject = await deriveCapsulePublicOidcOwnerSubject({
        capsule: currentCapsule,
        installingPrincipalId: installingPrincipalId as TakosumiSubject,
        clientId,
        pairwiseSubjectSecret,
        subjectAuthority,
      });
      const { digest, accountsUrl } = await pinAccountsUrl({
        contract: exact.source,
        originSource: "output",
        originOutput: exact.originOutput,
        workspaceId: currentCapsule.workspaceId,
        capsuleId: currentCapsule.id,
        capsuleName: currentCapsule.name,
        capsuleExecutionAuthorityEpoch,
        installConfigId: currentConfig.id,
        installConfigUpdatedAt: currentConfig.updatedAt,
        installingPrincipalId,
        profile: exact,
        issuer,
        clientId,
        ownerSubject,
        callbackPath,
        scopes,
        sourceSnapshotId: currentConfig.internal!.sourceSnapshotId,
        repositoryInstallUxDigest: currentConfig.internal!.repositoryInstallUxDigest,
      });
      if (call.expectedDigest !== undefined && call.expectedDigest !== digest) {
        invalid(
          "Accounts OIDC module-variable materialization changed since Plan",
        );
      }
      const variables = {
        ...(exact.accountsUrlVariable !== undefined
          ? { [exact.accountsUrlVariable]: accountsUrl }
          : {}),
        [exact.issuerUrlVariable]: issuer,
        [exact.clientIdVariable]: clientId,
        [exact.ownerSubjectVariable]: ownerSubject,
      };
      if (call.phase !== "plan") {
        assertExactPlannedVariables(call.plannedVariables, variables);
      }
      // Validate read-only client/capsule collision invariants before Apply.
      // Registration itself happens in `syncAfterApply` once Apply commits the
      // public HTTPS origin named by `exact.originOutput`.
      const [existingForCapsule, existingForClient] = await Promise.all([
        input.accounts.findOidcClientForCapsule(currentCapsule.id),
        input.accounts.findOidcClient(clientId),
      ]);
      if (existingForCapsule && existingForCapsule.clientId !== clientId) {
        invalid("Capsule is already bound to another OIDC client");
      }
      if (existingForClient && existingForClient.capsuleId !== currentCapsule.id) {
        invalid("OIDC client is already bound to another Capsule");
      }
      if (Boolean(existingForCapsule) !== Boolean(existingForClient)) {
        invalid("current Accounts OIDC client indexes drifted");
      }
      if (
        existingForClient &&
        (existingForClient.namespacePath !== "identity.oidc" ||
          existingForClient.issuerUrl !== issuer ||
          existingForClient.subjectMode !== "pairwise" ||
          existingForClient.tokenEndpointAuthMethod !== "none" ||
          existingForClient.clientSecretHash !== undefined)
      ) {
        invalid("current Accounts OIDC client metadata drift is not allowed");
      }
      return {
        digest,
        variables,
      } satisfies CapsuleModuleVariableMaterialization;
    }

    const publicOrigin = exactPublicOrigin(call.variables, exact);
    const derived = await deriveCapsulePublicOidcClientIdentity({
      capsule: currentCapsule,
      installingPrincipalId: installingPrincipalId as TakosumiSubject,
      publicOrigin,
      callbackPath,
      clientId,
      pairwiseSubjectSecret,
      subjectAuthority,
    });
    // Preserve the legacy pre-Apply plan digest byte-for-byte by omitting the
    // internal `originSource` discriminator on variable-backed profiles.
    const { originSource: _originSource, ...legacyProfile } = exact;
    const { digest, accountsUrl } = await pinAccountsUrl({
      contract: exact.source,
      workspaceId: currentCapsule.workspaceId,
      capsuleId: currentCapsule.id,
      capsuleName: currentCapsule.name,
      capsuleExecutionAuthorityEpoch,
      installConfigId: currentConfig.id,
      installConfigUpdatedAt: currentConfig.updatedAt,
      installingPrincipalId,
      profile: legacyProfile,
      publicOrigin,
      issuer,
      clientId,
      redirectUri: derived.redirectUri,
      callbackPath,
      scopes,
      // Preserve the legacy four-slot digest byte-for-byte. The explicit new
      // projection additionally pins its subject and reviewed source identity.
      ...(exact.ownerSubjectVariable !== undefined ? {
        ownerSubject: derived.ownerSubject,
        sourceSnapshotId: currentConfig.internal!.sourceSnapshotId,
        repositoryInstallUxDigest: currentConfig.internal!.repositoryInstallUxDigest,
      } : {}),
    });
    if (call.expectedDigest !== undefined && call.expectedDigest !== digest) {
      invalid(
        "Accounts OIDC module-variable materialization changed since Plan",
      );
    }
    const variables = {
      [exact.accountsUrlVariable]: accountsUrl,
      [exact.issuerUrlVariable]: issuer,
      [exact.clientIdVariable]: derived.clientId,
      [exact.redirectUriVariable]: derived.redirectUri,
      ...(exact.ownerSubjectVariable !== undefined
        ? { [exact.ownerSubjectVariable]: derived.ownerSubject } : {}),
    };
    if (call.phase !== "plan") {
      assertExactPlannedVariables(call.plannedVariables, variables);
    }
    const registrationInput = {
      accounts: input.accounts,
      capsule: currentCapsule,
      installingPrincipalId: installingPrincipalId as TakosumiSubject,
      issuer,
      publicOrigin,
      callbackPath,
      scopes,
      clientId,
      activationDigest,
      pairwiseSubjectSecret,
      subjectAuthority,
      reviewedOwnerSubject: derived.ownerSubject,
    };
    const registered = call.phase === "apply"
      ? await registerCapsulePublicOidcClient({
          ...registrationInput,
          clock,
        })
      : (await validateCapsulePublicOidcClientRegistration(registrationInput))
        .identity;
    if (
      registered.clientId !== derived.clientId ||
      registered.ownerSubject !== derived.ownerSubject ||
      registered.redirectUri !== derived.redirectUri
    ) {
      invalid("Accounts OIDC registration differs from the reviewed Plan");
    }
    return {
      digest,
      variables,
    } satisfies CapsuleModuleVariableMaterialization;
  };

  return {
    materialize,
    async syncAfterApply(call) {
      if (call.capsule.status !== "active") {
        invalid("Accounts OIDC post-Apply sync requires an active Capsule");
      }
      const current = await materialize({ ...call, phase: "apply_check" });
      const currentCapsule = await input.control.getCapsule(call.capsule.id);
      if (!sameCapsuleAuthority(currentCapsule, call.capsule)) {
        invalid("Accounts OIDC module-variable Capsule is not current");
      }
      const currentConfig = await input.control.getInstallConfig(
        currentCapsule.installConfigId,
      );
      if (!currentConfig) {
        invalid("Accounts OIDC module-variable InstallConfig is not current");
      }
      const resolvedProfile = accountsOidcModuleVariableProfile(currentConfig);
      if (!current || !resolvedProfile) {
        invalid("Accounts OIDC post-Apply sync authority is missing");
      }
      if (resolvedProfile.originSource !== "output") {
        return;
      }
      const exact = exactRepositoryProfile(resolvedProfile, currentConfig);
      if (exact.originSource !== "output") return;
      const rawOrigin = call.outputs[exact.originOutput];
      if (typeof rawOrigin !== "string" || rawOrigin.trim().length === 0) {
        invalid(
          `Accounts OIDC origin output ${exact.originOutput} is missing or invalid`,
        );
      }
      const publicOrigin = exactPublicOutputHttpsOrigin(rawOrigin);
      const installingPrincipalId = currentCapsule.installingPrincipalId;
      if (
        typeof installingPrincipalId !== "string" ||
        !SUBJECT.test(installingPrincipalId)
      ) {
        invalid("Accounts OIDC module-variable installing Principal is missing");
      }
      const clientId = current.variables[exact.clientIdVariable];
      const issuer = current.variables[exact.issuerUrlVariable];
      const ownerSubject = current.variables[exact.ownerSubjectVariable];
      if (
        typeof clientId !== "string" ||
        clientId.length === 0 ||
        typeof issuer !== "string" ||
        issuer.length === 0 ||
        typeof ownerSubject !== "string" ||
        ownerSubject.length === 0
      ) {
        invalid("Accounts OIDC post-Apply sync identity is invalid");
      }
      const capsuleExecutionAuthorityEpoch = exactExecutionAuthorityEpoch(
        call.capsuleExecutionAuthorityEpoch,
      );
      const activationDigest = await oidcClientActivationDigest({
        scopeRef: capsuleScopeRef(currentCapsule),
        capsuleId: currentCapsule.id,
        executionAuthorityEpoch: capsuleExecutionAuthorityEpoch,
        installConfig: currentConfig,
      });
      const registered = await registerCapsulePublicOidcClient({
        accounts: input.accounts,
        capsule: currentCapsule,
        installingPrincipalId: installingPrincipalId as TakosumiSubject,
        issuer,
        publicOrigin,
        callbackPath: exact.callbackPath,
        scopes: exact.scopes,
        clientId,
        activationDigest,
        pairwiseSubjectSecret,
        subjectAuthority: subjectAuthorityFor(issuer, exact.ownerSubjectVariable),
        reviewedOwnerSubject: ownerSubject,
        allowRedirectUriUpdate: true,
        clock,
      });
      if (
        registered.clientId !== clientId ||
        registered.ownerSubject !== ownerSubject
      ) {
        invalid("Accounts OIDC registration differs from the reviewed Plan");
      }
    },
    async retire(call) {
      if (call.capsule.status !== "destroyed") {
        invalid(
          "Accounts OIDC client retirement requires a terminal Capsule",
        );
      }
      // Re-run the full read-only authority path against the terminal Capsule:
      // current Capsule + InstallConfig, pinned digest/variables, and exact
      // Accounts client shape.
      // This path can validate or delete; it can never call saveOidcClient.
      const current = await materialize({ ...call, phase: "apply_check" });
      const resolvedProfile = accountsOidcModuleVariableProfile(
        call.installConfig,
      );
      if (!current || !resolvedProfile) {
        invalid("Accounts OIDC client retirement authority is missing");
      }
      const clientId = current.variables[resolvedProfile.clientIdVariable];
      if (typeof clientId !== "string" || clientId.length === 0) {
        invalid("Accounts OIDC client retirement identity is invalid");
      }
      // AccountsStore owns physical retirement. Every implementation treats
      // an absent registration as success, making crash/retry cleanup
      // idempotent without creating a second lifecycle ledger.
      await input.accounts.revokeOidcClient(clientId);
    },
  };
}

function assertExactPlannedVariables(
  planned: Readonly<Record<string, unknown>> | undefined,
  current: Readonly<Record<string, unknown>>,
): void {
  if (!planned) {
    invalid("Accounts OIDC planned module variables are missing");
  }
  const plannedNames = Object.keys(planned).sort();
  const currentNames = Object.keys(current).sort();
  if (
    plannedNames.length !== currentNames.length ||
    plannedNames.some((name, index) => name !== currentNames[index]) ||
    currentNames.some((name) => planned[name] !== current[name])
  ) {
    invalid("Accounts OIDC planned module variable values changed");
  }
}

function sameCapsuleAuthority(
  current:
    | Awaited<
        ReturnType<AccountsOidcModuleVariableControlLedger["getCapsule"]>
      >
    | undefined,
  expected: Capsule,
): current is NonNullable<typeof current> {
  return Boolean(
    current &&
      current.id === expected.id &&
      current.workspaceId === expected.workspaceId &&
      current.name === expected.name &&
      current.installConfigId === expected.installConfigId &&
      current.installingPrincipalId === expected.installingPrincipalId &&
      current.status === expected.status,
  );
}

function exactRepositoryProfile(
  profile: RepositoryAccountsOidcModuleVariableProfile,
  installConfig: InstallConfig,
): RepositoryAccountsOidcModuleVariableProfile {
  const callbackPath = exactCallbackPath(profile.callbackPath);
  const scopes = exactScopes(profile.scopes);
  const allowedScopes =
    installConfig.policy.repositoryInstallUx?.allowedOidcScopes;
  if (
    !Array.isArray(allowedScopes) ||
    allowedScopes.length === 0 ||
    new Set(allowedScopes).size !== allowedScopes.length ||
    allowedScopes.some((scope) => !OIDC_SCOPE.test(scope)) ||
    scopes.some((scope) => !allowedScopes.includes(scope))
  ) {
    invalid("Accounts OIDC repository scopes exceed current operator policy");
  }
  return { ...profile, callbackPath, scopes };
}

function exactPublicOrigin(
  variables: Readonly<Record<string, unknown>>,
  profile: RepositoryAccountsOidcEndpointBackedProfile,
): string {
  const reviewed = variables[profile.publicUrlVariable];
  if (typeof reviewed !== "string" || reviewed.length === 0) {
    invalid("Accounts OIDC reviewed public URL is missing or invalid");
  }
  return exactHttpsOrigin(reviewed);
}

function assertExactMaterializerInputVariables(
  variables: Readonly<Record<string, unknown>>,
  profile: ExactAccountsOidcModuleVariableProfile,
): void {
  const names = Object.keys(variables);
  if (profile.originSource === "output") {
    if (names.length !== 0) {
      invalid(
        "Accounts OIDC output-backed materializer accepts no pre-Apply URL input",
      );
    }
    return;
  }
  if (names.length !== 1 || names[0] !== profile.publicUrlVariable) {
    invalid(
      "Accounts OIDC materializer requires only the reviewed public URL input",
    );
  }
}

function exactPublicOutputHttpsOrigin(value: string): string {
  const trimmed = value.trim().replace(/\/$/u, "");
  const origin = exactHttpsOrigin(trimmed);
  const host = new URL(origin).hostname.toLowerCase();
  if (
    !host.includes(".") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    invalid("Accounts OIDC origin output must be a public HTTPS host");
  }
  try {
    assertHostNotBlocked(host, "Accounts OIDC origin output");
  } catch (error) {
    if (error instanceof BlockedHostError) {
      invalid("Accounts OIDC origin output must be a public HTTPS host");
    }
    throw error;
  }
  return origin;
}

function exactHttpsOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    invalid("Accounts OIDC HTTPS origin is invalid");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.origin !== value
  ) {
    invalid("Accounts OIDC HTTPS origin is invalid");
  }
  return url.origin;
}

function exactCallbackPath(value: string): string {
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#") ||
    value.length > 512 ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    value.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    invalid("Accounts OIDC callback path is invalid");
  }
  return value;
}

function exactScopes(value: readonly string[]): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 32 ||
    value.some((scope) => !OIDC_SCOPE.test(scope)) ||
    new Set(value).size !== value.length ||
    !value.includes("openid")
  ) {
    invalid("Accounts OIDC scopes are invalid");
  }
  return value;
}

function exactExecutionAuthorityEpoch(value: number | undefined): number {
  const epoch = value ?? 1;
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    invalid("Accounts OIDC Capsule execution authority is invalid");
  }
  return epoch;
}

function boundedSecret(value: string, label: string): string {
  const bytes = new TextEncoder().encode(value).byteLength;
  if (bytes < 32 || bytes > 4_096 || /[\u0000-\u001f\u007f]/u.test(value)) {
    invalid(`${label} is invalid`);
  }
  return value;
}

function sameStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function invalid(message: string): never {
  throw new TypeError(message);
}
