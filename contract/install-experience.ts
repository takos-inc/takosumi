import type { InstallConfig, InstallConfigInstallProjection } from "./install-configs.ts";
import { isCanonicalRepositoryDirectoryPath } from "./sources.ts";

/** A repository may contain examples of a different app. For fallback
 * titles only, classify a conventional samples directory without returning
 * private directory names or using the classification for installation. */
export function repositoryExampleTitle(
  repository: string, sourcePath?: string, modulePath?: string,
): { readonly en: string; readonly ja: string } | undefined {
  const path = [sourcePath, modulePath].filter(part => part && part !== ".").join("/");
  if (!repository || !/^(?:examples|samples)\//u.test(path) || !isCanonicalRepositoryDirectoryPath(path)) return;
  return { en: `${repository} example`, ja: `${repository} のサンプル` };
}

/** The app title a Store entry or the repository declared. An install from a
 * Git URL needs a complete Store record even when the repository only declares
 * an icon or a description. That record then carries the repository's own name
 * in every name field, which is a label of the source and not an app title. */
export function declaredStoreTitle(
  store: Pick<NonNullable<InstallConfig["store"]>, "provider" | "name" | "suggestedName"> | undefined,
): { readonly en: string; readonly ja: string } | undefined {
  if (!store) return undefined;
  const repositoryNameOnly = store.provider === "Repository" &&
    store.name.en === store.suggestedName && store.name.ja === store.suggestedName;
  return repositoryNameOnly ? undefined : store.name;
}

export interface InstallExperienceLike {
  readonly projections?: readonly InstallConfigInstallProjection[];
}

export interface PublicEndpointProjection {
  readonly subdomainVariable?: string;
  readonly urlVariable?: string;
  readonly routePatternVariable?: string;
  readonly baseDomain?: string;
}

export interface InitialSecretProjection {
  readonly variable: string;
  readonly kind?: "password" | "password_or_hash" | "token";
  readonly optional?: boolean;
}

export interface OidcClientProjection {
  readonly issuerUrlVariable?: string;
  readonly accountsUrlVariable?: string;
  readonly clientIdVariable?: string;
  readonly redirectUriVariable?: string;
  readonly ownerSubjectVariable?: string;
  readonly originOutput?: string;
  readonly callbackPath: string;
  readonly scopes?: readonly string[];
}

export interface ArtifactProjection {
  readonly urlVariable?: string;
  readonly sha256Variable?: string;
}

export function installExperienceServiceNameVariable(
  installExperience: InstallExperienceLike | undefined,
): string | undefined {
  const projection = installExperience?.projections?.find(
    (candidate) => candidate.kind === "service_name",
  );
  if (projection?.kind === "service_name") {
    return projection.variable.trim() || undefined;
  }
  return undefined;
}

export function installExperiencePublicEndpoint(
  installExperience: InstallExperienceLike | undefined,
): PublicEndpointProjection | undefined {
  const projection = installExperience?.projections?.find(
    (candidate) => candidate.kind === "public_endpoint",
  );
  if (projection?.kind === "public_endpoint") {
    return {
      subdomainVariable: projection.variables.subdomain,
      urlVariable: projection.variables.url,
      routePatternVariable: projection.variables.routePattern,
      baseDomain: projection.baseDomain,
    };
  }
  return undefined;
}

export function installExperienceInitialSecret(
  installExperience: InstallExperienceLike | undefined,
): InitialSecretProjection | undefined {
  const projection = installExperience?.projections?.find(
    (candidate) => candidate.kind === "initial_secret",
  );
  if (projection?.kind === "initial_secret") {
    return {
      variable: projection.variable,
      kind: projection.secretKind,
      optional: projection.optional,
    };
  }
  return undefined;
}

export function installExperienceOidcClient(
  installExperience: InstallExperienceLike | undefined,
): OidcClientProjection | undefined {
  const projection = installExperience?.projections?.find(
    (candidate) => candidate.kind === "oidc_client",
  );
  if (projection?.kind === "oidc_client") {
    return {
      issuerUrlVariable: projection.variables.issuerUrl,
      accountsUrlVariable: projection.variables.accountsUrl,
      clientIdVariable: projection.variables.clientId,
      redirectUriVariable: projection.variables.redirectUri,
      ...(projection.variables.ownerSubject !== undefined
        ? { ownerSubjectVariable: projection.variables.ownerSubject }
        : {}),
      ...(projection.originOutput !== undefined
        ? { originOutput: projection.originOutput }
        : {}),
      callbackPath: projection.callbackPath,
      scopes: projection.scopes,
    };
  }
  return undefined;
}

export function installExperienceArtifact(
  installExperience: InstallExperienceLike | undefined,
): ArtifactProjection | undefined {
  const projection = installExperience?.projections?.find(
    (candidate) => candidate.kind === "artifact",
  );
  if (projection?.kind !== "artifact") return undefined;
  return {
    urlVariable: projection.variables.url,
    sha256Variable: projection.variables.sha256,
  };
}
