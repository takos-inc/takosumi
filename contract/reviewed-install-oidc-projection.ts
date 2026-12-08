import type { InstallConfig } from "./install-configs.ts";

const MODULE_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const REPOSITORY_DIGEST = /^sha256:[0-9a-f]{64}$/u;

export interface RepositoryAccountsOidcEndpointBackedProfile {
  readonly source: "repository_install_ux";
  readonly originSource: "variable";
  readonly publicUrlVariable: string;
  readonly accountsUrlVariable: string;
  readonly issuerUrlVariable: string;
  readonly clientIdVariable: string;
  readonly redirectUriVariable: string;
  readonly ownerSubjectVariable?: string;
  readonly callbackPath: string;
  readonly scopes: readonly string[];
}

export interface RepositoryAccountsOidcOutputBackedProfile {
  readonly source: "repository_install_ux";
  readonly originSource: "output";
  readonly originOutput: string;
  readonly accountsUrlVariable?: string;
  readonly issuerUrlVariable: string;
  readonly clientIdVariable: string;
  readonly ownerSubjectVariable: string;
  readonly callbackPath: string;
  readonly scopes: readonly string[];
}

export type RepositoryAccountsOidcModuleVariableProfile =
  | RepositoryAccountsOidcEndpointBackedProfile
  | RepositoryAccountsOidcOutputBackedProfile;

export type AccountsOidcModuleVariableProfile =
  RepositoryAccountsOidcModuleVariableProfile;

/**
 * Resolve the one repository-reviewed projection that drives generic Accounts
 * OIDC delivery. Supports both:
 * 1. Endpoint-backed (`originSource: "variable"`): `public_endpoint` +
 *    `oidc_client` projections (4-slot legacy or 5-slot v2.6 with `ownerSubject`).
 * 2. Output-backed (`originSource: "output"`): v2.6 `oidc_client` projection
 *    with `originOutput`, where `redirectUri` is registered/updated from the
 *    committed public HTTPS output immediately after Apply.
 */
export function accountsOidcModuleVariableProfile(
  installConfig: InstallConfig,
): AccountsOidcModuleVariableProfile | undefined {
  const projections = installConfig.installExperience?.projections ?? [];
  const oidc = projections.filter((projection) => projection.kind === "oidc_client");
  const internal = installConfig.internal;
  const acceptedRepositoryRequest =
    internal?.reason === "per_install_overrides" &&
    typeof internal.sourceSnapshotId === "string" &&
    internal.sourceSnapshotId.length > 0 &&
    typeof internal.repositoryInstallUxDigest === "string" &&
    REPOSITORY_DIGEST.test(internal.repositoryInstallUxDigest) &&
    installConfig.installExperience?.repositoryInstallUx?.status === "accepted";
  if (!acceptedRepositoryRequest || oidc.length === 0) {
    // A manual/operator projection remains presentation-only unless it was
    // compiled from one exact reviewed repository snapshot.
    return undefined;
  }
  if (oidc.length !== 1) {
    invalid("repository OIDC projections are ambiguous");
  }
  if (Object.keys(oidc[0]!.variables).length === 0) {
    return undefined;
  }
  const grant = oidc[0]!;
  const names = Object.keys(grant.variables).sort();
  if (grant.originOutput !== undefined) {
    if (
      installConfig.installExperience?.repositoryInstallUx?.apiVersion !==
        "takosumi.com/v2.6" ||
      typeof grant.originOutput !== "string" ||
      !MODULE_VARIABLE.test(grant.originOutput)
    ) {
      invalid("repository output-backed OIDC projection is not exact");
    }
    const accountsUrlRequested = names.includes("accountsUrl");
    if (
      !sameStrings(names, [
        ...(accountsUrlRequested ? ["accountsUrl"] : []),
        "clientId",
        "issuerUrl",
        "ownerSubject",
      ])
    ) {
      invalid("repository output-backed OIDC variable delivery is not exact");
    }
    const profile: RepositoryAccountsOidcOutputBackedProfile = {
      source: "repository_install_ux",
      originSource: "output",
      originOutput: grant.originOutput,
      ...(accountsUrlRequested
        ? { accountsUrlVariable: grant.variables.accountsUrl! }
        : {}),
      issuerUrlVariable: grant.variables.issuerUrl!,
      clientIdVariable: grant.variables.clientId!,
      ownerSubjectVariable: grant.variables.ownerSubject!,
      callbackPath: grant.callbackPath,
      scopes: grant.scopes ?? [],
    };
    const variableNames = [
      ...(profile.accountsUrlVariable !== undefined
        ? [profile.accountsUrlVariable]
        : []),
      profile.issuerUrlVariable,
      profile.clientIdVariable,
      profile.ownerSubjectVariable,
    ];
    if (
      variableNames.some(
        (name) => typeof name !== "string" || !MODULE_VARIABLE.test(name),
      ) ||
      new Set(variableNames).size !== variableNames.length
    ) {
      invalid("repository OIDC variable names are invalid or duplicate");
    }
    return profile;
  }
  const endpoints = projections.filter(
    (projection) => projection.kind === "public_endpoint",
  );
  if (endpoints.length !== 1) {
    invalid("repository OIDC projections are ambiguous");
  }
  const endpoint = endpoints[0]!;
  const ownerSubjectRequested = names.includes("ownerSubject");
  if (
    (ownerSubjectRequested &&
      installConfig.installExperience?.repositoryInstallUx?.apiVersion !== "takosumi.com/v2.6") ||
    !sameStrings(names, [
      "accountsUrl",
      "clientId",
      "issuerUrl",
      ...(ownerSubjectRequested ? ["ownerSubject"] : []),
      "redirectUri",
    ]) ||
    typeof endpoint.variables.url !== "string" ||
    !MODULE_VARIABLE.test(endpoint.variables.url)
  ) {
    invalid("repository OIDC variable delivery is not exact");
  }
  const profile: RepositoryAccountsOidcEndpointBackedProfile = {
    source: "repository_install_ux",
    originSource: "variable",
    publicUrlVariable: endpoint.variables.url,
    accountsUrlVariable: grant.variables.accountsUrl!,
    issuerUrlVariable: grant.variables.issuerUrl!,
    clientIdVariable: grant.variables.clientId!,
    redirectUriVariable: grant.variables.redirectUri!,
    ...(ownerSubjectRequested ? { ownerSubjectVariable: grant.variables.ownerSubject! } : {}),
    callbackPath: grant.callbackPath,
    scopes: grant.scopes ?? [],
  };
  const variableNames = [
    profile.publicUrlVariable,
    profile.accountsUrlVariable,
    profile.issuerUrlVariable,
    profile.clientIdVariable,
    profile.redirectUriVariable,
    ...(profile.ownerSubjectVariable !== undefined ? [profile.ownerSubjectVariable] : []),
  ];
  if (
    variableNames.some((name) => typeof name !== "string" || !MODULE_VARIABLE.test(name)) ||
    new Set(variableNames).size !== variableNames.length
  ) {
    invalid("repository OIDC variable names are invalid or duplicate");
  }
  return profile;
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
  throw new TypeError(`Accounts OIDC ${message}`);
}
