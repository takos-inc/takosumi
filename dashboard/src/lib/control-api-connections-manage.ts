/**
 * Control-plane Provider Connections mutation APIs: creating, testing,
 * revoking, and starting/polling OAuth and Takoform v1 Direct Login flows.
 */

import type { JsonValue as ContractJsonValue } from "takosumi-contract";
import {
  controlFetch,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
} from "./control-transport.ts";
import { notifyConnectionMutated } from "./control-session-bridge.ts";
import {
  appOwnershipAvailable,
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  isMissingControlRoute,
  isRecord,
  legacyWorkspaceFor404,
  type ConnectionScopeHints,
  type ProviderConnection,
} from "./control-api-core.ts";
import {
  isMutationOutcomeUnknown,
  submitBoundedControlWrite,
} from "./control-api-write.ts";

/**
 * Registers a Workspace-owned provider-credential ProviderConnection. `values` are
 * write-only credential material (e.g. `{ CLOUDFLARE_API_TOKEN }`) and must be
 * cleared from caller memory immediately after this resolves; the returned
 * {@link ProviderConnection} projection carries no secret values.
 */
export async function createConnection(input: {
  readonly workspaceId?: string;
  readonly provider: string;
  readonly credentialRecipe: {
    readonly id: string;
    readonly authMode: string;
    readonly secretPartition: string;
  };
  readonly kind?: string;
  readonly displayName?: string;
  readonly scopeHints?: ConnectionScopeHints;
  readonly values: Readonly<Record<string, string>>;
}): Promise<ProviderConnection> {
  const personal = await appOwnershipAvailable();
  const legacyId = personal
    ? undefined
    : await legacyWorkspaceFor404(input.workspaceId);
  if (!personal && !legacyId) {
    throw new ControlApiError(
      404,
      "feature_unavailable",
      "Personal connections are not available on this server.",
    );
  }
  notifyConnectionMutated();
  const body = await controlFetch<{ connection: ProviderConnection }>(
    `${BASE}/connections`,
    {
      method: "POST",
      body: {
        ...(legacyId ? { workspaceId: legacyId } : {}),
        provider: input.provider,
        credentialRecipe: input.credentialRecipe,
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.displayName ? { displayName: input.displayName } : {}),
        ...(input.scopeHints ? { scopeHints: input.scopeHints } : {}),
        values: input.values,
      },
    },
  );
  return body.connection;
}

export async function createSourceHttpsTokenConnection(input: {
  readonly workspaceId?: string;
  readonly displayName?: string;
  readonly repoUrl?: string;
  readonly username?: string;
  readonly token: string;
}): Promise<ProviderConnection> {
  const providerSettings: Readonly<Record<string, ContractJsonValue>> = {
    ...(input.repoUrl ? { repositoryUrl: input.repoUrl } : {}),
    ...(input.username ? { username: input.username } : {}),
  };
  const scopeHints: ConnectionScopeHints =
    Object.keys(providerSettings).length > 0 ? { providerSettings } : {};
  const personal = await appOwnershipAvailable();
  const legacyId = personal
    ? undefined
    : await legacyWorkspaceFor404(input.workspaceId);
  if (!personal && !legacyId) {
    throw new ControlApiError(
      404,
      "feature_unavailable",
      "Personal connections are not available on this server.",
    );
  }
  notifyConnectionMutated();
  const body = await controlFetch<{ connection: ProviderConnection }>(
    `${BASE}/connections`,
    {
      method: "POST",
      body: {
        ...(legacyId ? { workspaceId: legacyId } : {}),
        provider: "source_git_https_token",
        kind: "source_git_https_token",
        ...(input.displayName ? { displayName: input.displayName } : {}),
        ...(Object.keys(scopeHints).length > 0 ? { scopeHints } : {}),
        values: { GIT_HTTPS_TOKEN: input.token },
      },
    },
  );
  return body.connection;
}

/**
 * Re-verifies a ProviderConnection's stored credential
 * (`POST /api/v1/connections/:id/test`). Returns the backend's verification
 * projection (status etc.); secret values never round-trip.
 */
export async function testConnection(
  connectionId: string,
  scope: ControlReadScope = {},
): Promise<{
  readonly status: "verified" | "pending" | "expired" | "unconfirmed";
  readonly detail?: string;
}> {
  let dispatched = false;
  let result: unknown;
  notifyConnectionMutated();
  try {
    result = await submitBoundedControlWrite<unknown>(
      "Connection verification",
      `${BASE}/connections/${encodeURIComponent(connectionId)}/test`,
      {
        ...scope,
        method: "POST",
        beforeDispatch: () => {
          dispatched = true;
          notifyConnectionMutated();
        },
      },
    );
  } catch (failure) {
    throwIfReadRetired(scope);
    const requestTimedOut =
      failure instanceof ControlApiError && failure.status === 408;
    if (
      !dispatched ||
      (!requestTimedOut && !isMutationOutcomeUnknown(failure))
    ) {
      throw failure;
    }
  }
  throwIfReadRetired(scope);
  if (
    isRecord(result) &&
    (result.status === "verified" ||
      result.status === "pending" ||
      result.status === "expired")
  ) {
    return {
      status: result.status,
      ...(typeof result.detail === "string" ? { detail: result.detail } : {}),
    };
  }
  return { status: "unconfirmed" };
}

/**
 * Revokes the selected ProviderConnection once. An unknown outcome requires
 * a list read, never another POST. Only a 204 acknowledges the removal.
 */
export async function revokeConnection(
  connectionId: string,
  scope: ControlReadScope,
): Promise<"acknowledged" | "unconfirmed"> {
  let dispatched = false;
  let responseStatus: number | undefined;
  notifyConnectionMutated();
  try {
    await withControlDeadline(
      "Connection removal",
      scope,
      (requestScope) =>
        controlFetch<void>(
          `${BASE}/connections/${encodeURIComponent(connectionId)}/revoke`,
          {
            ...requestScope,
            method: "POST",
            beforeDispatch: () => {
              dispatched = true;
              notifyConnectionMutated();
            },
            onResponseStatus: (status) => {
              responseStatus = status;
            },
          },
        ),
    );
  } catch (failure) {
    throwIfReadRetired(scope);
    const rejection = clientRejectionOnDeadline(responseStatus, failure);
    if (rejection && responseStatus !== 408) throw rejection;
    if (
      !dispatched ||
      (responseStatus !== 408 && !isMutationOutcomeUnknown(failure))
    ) {
      throw failure;
    }
  }
  throwIfReadRetired(scope);
  return responseStatus === 204 ? "acknowledged" : "unconfirmed";
}

export interface ConnectionOAuthStart {
  readonly authorizationUrl: string;
  readonly state: string;
  readonly expiresAt?: string;
  /** Client-only context of the legacy start route, when used. */
  readonly legacyWorkspaceId?: string;
}

/**
 * Begins an OPTIONAL provider-owned credential OAuth helper flow.
 */
export async function startConnectionOAuth(input: {
  readonly helperId: string;
  readonly workspaceId?: string;
  readonly displayName?: string;
  readonly scopeHints?: ConnectionScopeHints;
  readonly reconnectConnectionId?: string;
  readonly signal?: AbortSignal;
}): Promise<ConnectionOAuthStart> {
  throwIfAborted(input.signal);
  const personal = await appOwnershipAvailable(input.signal);
  throwIfAborted(input.signal);
  const legacyId = personal
    ? undefined
    : await legacyWorkspaceFor404(input.workspaceId, { signal: input.signal });
  throwIfAborted(input.signal);
  if (!personal && !legacyId) {
    throw new ControlApiError(
      404,
      "feature_unavailable",
      "Personal connections are not available on this server.",
    );
  }
  const start = async (workspaceId?: string): Promise<ConnectionOAuthStart> => {
    notifyConnectionMutated();
    const started = await controlFetch<ConnectionOAuthStart>(
      `${BASE}/connections/oauth/${encodeURIComponent(input.helperId)}/start`,
      {
        method: "POST",
        signal: input.signal,
        body: {
          ...(workspaceId ? { workspaceId } : {}),
          ...(input.scopeHints ? { scopeHints: input.scopeHints } : {}),
          ...(input.displayName ? { displayName: input.displayName } : {}),
          ...(input.reconnectConnectionId
            ? { reconnectConnectionId: input.reconnectConnectionId }
            : {}),
        },
      },
    );
    return {
      ...started,
      ...(workspaceId ? { legacyWorkspaceId: workspaceId } : {}),
    };
  };
  try {
    return await start(legacyId);
  } catch (error) {
    throwIfAborted(input.signal);
    if (!personal || !isMissingControlRoute(error)) throw error;
    const fallbackId = await legacyWorkspaceFor404(input.workspaceId, {
      signal: input.signal,
    });
    throwIfAborted(input.signal);
    if (fallbackId) return await start(fallbackId);
    throw new ControlApiError(
      404,
      "feature_unavailable",
      "Provider authorization is unavailable on this server.",
    );
  }
}

/** True when a control error means the OAuth helper is not configured (501). */
export function isOAuthUnavailable(error: unknown): boolean {
  return (
    error instanceof ControlApiError &&
    (error.status === 501 || error.code === "feature_unavailable")
  );
}

export interface TakoformV1DirectLoginStartResponse {
  readonly state: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly expiresAt: string;
  readonly pollIntervalSeconds: number;
  readonly retryAfterSeconds?: number;
  readonly hostName?: string;
}

export type TakoformV1DirectLoginPollResponse =
  | { readonly status: "pending"; readonly retryAfterSeconds?: number }
  | { readonly status: "denied" }
  | { readonly status: "expired" }
  | {
      readonly status: "approved";
      readonly connection: ProviderConnection;
      readonly allowanceId?: string;
    };

export async function startTakoformV1DirectLogin(input: {
  readonly workspaceId?: string;
  readonly presetId?: string;
  readonly endpoint?: string;
  readonly provider?: string;
  readonly displayName?: string;
  readonly reconnectConnectionId?: string;
  readonly signal?: AbortSignal;
}): Promise<TakoformV1DirectLoginStartResponse> {
  const { signal, ...body } = input;
  notifyConnectionMutated();
  return await controlFetch<TakoformV1DirectLoginStartResponse>(
    `${BASE}/connections/takoform-v1/login/start`,
    {
      method: "POST",
      body,
      ...(signal ? { signal } : {}),
    },
  );
}

export async function pollTakoformV1DirectLogin(
  state: string,
  signal?: AbortSignal,
): Promise<TakoformV1DirectLoginPollResponse> {
  notifyConnectionMutated();
  return await controlFetch<TakoformV1DirectLoginPollResponse>(
    `${BASE}/connections/takoform-v1/login/poll`,
    {
      method: "POST",
      body: { state },
      signal,
    },
  );
}
