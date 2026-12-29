/**
 * Session-authed Provider Connection (`/api/v1/connections`) control routes: list /
 * create / item test+revoke / provider-owned OAuth start+callback.
 * `completeConnectionOAuth` is exported because `handleControlRoute` invokes the
 * cross-site OAuth callback before the session gate. Extracted from
 * `control-routes.ts` (P3 god-file split).
 */
import type {
  ApplyExpectedGuard,
  ApplyRunResponse,
  ConnectionOAuthStartResponse,
  ConnectionScopeHints,
  CreateApplyRunRequest,
  CreateConnectionFile,
  CreateConnectionRequest,
  DeployControlErrorCode,
  ListConnectionsResponse,
  ListRunnerProfilesResponse,
  OpenTofuModuleSource,
  PlanRunResponse,
  PublicPlanRun,
  TestConnectionResponse,
} from "@takosumi/internal/deploy-control-api";
import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import { legacyWorkspaceBodyUse } from "../legacy-workspace-telemetry.ts";
import type {
  Source,
  CreateSourceRequest,
  CreateSourceResponse,
  ListSourceSnapshotsResponse,
  ListSourcesResponse,
  PatchSourceRequest,
  SourceResponse,
  SourceSnapshot,
} from "takosumi-contract/sources";
import type {
  CapsuleCompatibilityReportResponse,
  CreateSourceCompatibilityCheckRequest,
  PublicCapsuleCompatibilityReportResponse,
} from "takosumi-contract/capsules";
import type { ListCredentialRecipesResponse } from "takosumi-contract/credential-recipes";
import type { Workspace, WorkspaceType } from "takosumi-contract/workspaces";
import type {
  InstallConfig,
  Capsule,
  OutputAllowlistEntry,
  PolicyConfig,
  PublicInstallConfig,
  PublicCapsule,
} from "takosumi-contract/install-configs";
import type { ActivityEvent } from "takosumi-contract/activity";
import type { Page, PageCursor, PageParams } from "takosumi-contract/pagination";
import type {
  ProviderBinding,
  ProviderBindings,
  ProviderBindingSet,
  ProviderConnection,
  ConnectionUsageSummary,
} from "takosumi-contract/connections";
import { isWorkspaceBindableOperatorConnection } from "takosumi-contract/connections";
import { sameProviderSource } from "takosumi-contract/provider-env-rules";
import { bearerAppAllows } from "../account-session.ts";
import type {
  ProviderResolution,
  PublicProviderResolution,
} from "takosumi-contract/provider-resolution";
import type {
  BackupRecord,
  CreateBackupResponse,
  CreateRestoreRequest,
  ListBackupsResponse,
} from "takosumi-contract/backups";
import type {
  ListRunsResponse,
  Run,
  RunCostInfo,
  RunEventsResponse,
  RunLogsResponse,
  PublicRun,
} from "takosumi-contract/runs";
import type { JsonValue } from "takosumi-contract";
import type { AccountsStore } from "../store.ts";
import { connectionOAuthAttemptId, connectionOAuthAttemptPurpose, validConnectionOAuthAttempt, type ConnectionOAuthAttemptRecord } from "../connection-oauth-attempt.ts";
import type {
  ControlPlaneOperations,
  RunGroupWithRunsLike,
  ControlWorkspaceRole,
  ControlMembershipStatus,
  PublicWorkspaceMember,
  MembershipActor,
} from "../control-operations.ts";
import {
  errorJson,
  json,
  methodNotAllowed,
  readJsonObject,
  readOptionalJsonObject,
  stringValue,
} from "../http-helpers.ts";
import { bearerWorkspaceAllows } from "../account-session.ts";
import { connectionOwnerAccountId, connectionOwnerFilter } from "./connection-owner.ts";
import { personalResourceNamespace } from "./personal-resources.ts";
import {
  type ControlDispatchContext,
  type ControlSession,
  canAccessWorkspace,
  controlPlaneUnavailable,
  controllerErrorCode,
  controllerErrorResponse,
  isRecord,
  jsonStatus,
  parseControlPageParams,
  publicApplyActionResponse,
  publicCompatibilityReportResponse,
  publicCapsule,
  publicProviderConnection,
  publicPlanActionResponse,
  publicRun,
  requireWorkspaceAccess,
  resolveProviderBindings,
} from "./shared.ts";
import {
  booleanValue,
  connectionCredentialFiles,
  connectionScopeHints,
  FEDERATED_LEASE_PROVENANCE,
  hasReservedAutoConnectProviderSettings,
  isJsonValue,
  isPlainJsonObject,
  jsonRecordValue,
  modulePathValue,
  outputAllowlistValue,
  parseProviderBinding,
  parseProviderBindings,
  parseLimit,
  workspaceTypeValue,
  stringRecord,
  stringRecordValue,
} from "./parse.ts";
import {
  DEFAULT_CAPSULE_INSTALL_CONFIG_ID,
  defaultCapsuleOutputAllowlist,
} from "../../../../core/domains/capsules/default_install_config.ts";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import { MAX_PAGE_LIMIT, clampPageLimit, decodeCursor, encodeCursor, pageSorted } from "takosumi-contract/pagination";
import { base64UrlEncodeBytes } from "../encoding.ts";
import {
  providerBindingSetTargetsCapsule,
  type WorkspaceManagementAuthority,
} from "../../../../core/domains/deploy-control/store.ts";
import {
  resolveTakoformV1EnvNamesForRecipe,
  TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
  TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID,
  validateTakoformV1Origin,
  type TakoformV1PresetHost,
} from "../../../../core/api/takoform_v1_direct_login.ts";

export async function handleConnections(
  ctx: ControlDispatchContext,
  segments: readonly string[],
  method: string,
): Promise<Response | undefined> {
  const { request, url, operations, store } = ctx;
  // /api/v1/connections?workspaceId=  (GET list / POST create)
  if (segments.length === 1 && segments[0] === "connections") {
    if (method === "GET") {
      return await listControlConnections(ctx);
    }
    if (method === "POST") {
      return await createControlConnection(
        request,
        operations,
        store,
        ctx.session,
        () => ctx.legacyWorkspace?.mark(legacyWorkspaceBodyUse(method, segments)),
      );
    }
    return methodNotAllowed("GET, POST");
  }

  // /api/v1/connections/:id/usage (read-only provider usage/headroom lookup)
  if (
    segments.length === 3 &&
    segments[0] === "connections" &&
    segments[2] === "usage"
  ) {
    if (method !== "GET") return methodNotAllowed("GET");
    const connectionId = decodeConnectionPathSegment(segments[1] ?? "");
    if (!connectionId) {
      return errorJson("connection_not_found", "connection not found", 404);
    }
    return await connectionItemUsage(operations, ctx.session, connectionId);
  }

  // /api/v1/connections/:id/test ; /api/v1/connections/:id/revoke
  // (the item surface consolidated from the former /v1/connections edge). The
  // oauth/:helperId subroutes are `segments.length === 4` (handled below), so
  // a 3-segment connections path is always one of these item ops.
  if (
    segments.length === 3 &&
    segments[0] === "connections" &&
    (segments[2] === "test" || segments[2] === "revoke")
  ) {
    if (method !== "POST") return methodNotAllowed("POST");
    const connectionId = decodeConnectionPathSegment(segments[1] ?? "");
    if (!connectionId) {
      return errorJson("connection_not_found", "connection not found", 404);
    }
    return await connectionItemOp(
      ctx,
      connectionId,
      segments[2],
    );
  }

  // /api/v1/connections/takoform-v1/login/start
  // /api/v1/connections/takoform-v1/login/poll
  if (
    segments.length === 4 &&
    segments[0] === "connections" &&
    segments[1] === "takoform-v1" &&
    segments[2] === "login" &&
    (segments[3] === "start" || segments[3] === "poll")
  ) {
    if (method !== "POST") return methodNotAllowed("POST");
    if (segments[3] === "start") {
      return await startTakoformV1DirectLogin(
        request,
        operations,
        store,
        ctx.session,
        ctx.resolveTakoformV1ApprovedAllowance,
        () => ctx.legacyWorkspace?.mark(legacyWorkspaceBodyUse(method, segments)),
      );
    }
    return await pollTakoformV1DirectLogin(
      request,
      operations,
      store,
      ctx.session,
      ctx.resolveTakoformV1ApprovedAllowance,
      ctx.officialManagementAuthorization,
    );
  }

  // /api/v1/connections/oauth/:helperId/start — credential OAuth helper
  // (present only when the operator wired the upstream client). The cookie-
  // authenticated `start` embeds the authenticated subject into the signed
  // OAuth state. The matching `callback` is handled BEFORE the session gate in
  // `handleControlRoute` (cross-site redirect, no strict cookie), so it never
  // reaches this dispatcher.
  if (
    segments[0] === "connections" &&
    segments[1] === "oauth" &&
    segments.length === 4
  ) {
    if (segments[3] === "start") {
      if (method !== "POST") return methodNotAllowed("POST");
      return await startConnectionOAuth(
        request,
        operations,
        store,
        ctx.session,
        url,
        decodeURIComponent(segments[2] ?? ""),
        () => ctx.legacyWorkspace?.mark(legacyWorkspaceBodyUse(method, segments)),
      );
    }
  }
  return undefined;
}

async function listControlConnections(
  ctx: ControlDispatchContext,
): Promise<Response> {
  const { operations, store, session, url } = ctx;
  const capsuleId = stringValue(url.searchParams.get("capsuleId") ?? undefined);
  if (url.searchParams.get("projection") === "labels") {
    if (!capsuleId || url.searchParams.has("workspaceId")) return errorJson("invalid_request", "capsuleId is required", 400);
    return await listAppConnectionLabels(operations, session, capsuleId, url);
  }
  const workspaceId = stringValue(
    url.searchParams.get("workspaceId") ?? undefined,
  );
  if (!workspaceId) {
    if (session.workspaceId !== undefined || session.appIds !== undefined) return errorJson("app_access_denied", "An account credential is required.", 403);
    const page = parseControlPageParams(url);
    if (!page.ok) return page.response;
    const readPersonalConnections = async (): Promise<{
      readonly connections: Map<string, ProviderConnection>;
      readonly personalNextCursor?: string;
    }> => {
      const map = new Map<string, ProviderConnection>();
      let nextCursor: string | undefined;
      if (operations.accountResources) {
        const result = await operations.accountResources.listConnections(session.subject, page.params);
        for (const connection of result.items) map.set(connection.id, connection);
        nextCursor = result.nextCursor;
      } else {
        for (const connection of await ownerConnectionsWithoutReader(operations, session.subject, true)) {
          map.set(connection.id, connection);
        }
      }
      return { connections: map, ...(nextCursor ? { personalNextCursor: nextCursor } : {}) };
    };
    let personalRead: {
      readonly connections: Map<string, ProviderConnection>;
      readonly personalNextCursor?: string;
    };
    try {
      personalRead = await readPersonalConnections();
    } catch (error) {
      if (error instanceof Error && /(?:no such column.*owner_account_id|column .*owner_account_id.*does not exist)/iu.test(error.message)) return controlPlaneUnavailable();
      throw error;
    }
    if (!page.params.cursor) {
      const created = await ensureAutoConnectedTakoformPresets(
        ctx,
        personalRead.personalNextCursor === undefined
          ? [...personalRead.connections.values()]
          : undefined,
      );
      if (created) {
        try {
          personalRead = await readPersonalConnections();
        } catch {
          // Fail-soft: preserve the already-loaded list if re-read transiently fails.
        }
      }
    }
    const { connections, personalNextCursor } = personalRead;
    const operatorConnections = [
      ...(await operations.listOperatorConnections()).connections,
      ...await operations.connections.listReleaseOwnedProviderConnections(),
    ];
    for (const connection of operatorConnections) {
      if (isWorkspaceBindableOperatorConnection(connection)) connections.set(connection.id, connection);
    }
    const result = pageSorted([...connections.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)), page.params);
    const nextCursor = result.nextCursor ?? personalNextCursor;
    return json({ connections: result.items.map(publicProviderConnection), ...(nextCursor ? { nextCursor } : {}) });
  }
  const auth = await requireWorkspaceAccess({
    operations,
    store,
    workspaceId,
    session,
  });
  if (!auth.ok) return auth.response;
  if (session.appIds !== undefined) {
    return errorJson("app_owner_only", "Only the connection owner can list personal connections.", 403);
  }
  const page = parseControlPageParams(url);
  if (!page.ok) return page.response;
  // A Workspace-scoped connection is its owner's (TASK-0118 P9.1-d): the
  // caller sees only the connections it owns that record this Workspace. The
  // store pages are read whole (bounded) and paged again over the visible
  // rows, so a cursor never encodes someone else's connection.
  const owned = connectionOwnerFilter(operations, session.subject);
  const visible: ProviderConnection[] = [];
  let cursor: string | undefined;
  for (let reads = 0; ; reads += 1) {
    if (reads >= LEGACY_WORKSPACE_CONNECTION_PAGE_READS) return controlPlaneUnavailable();
    const response = await operations.listConnections(workspaceId, {
      limit: MAX_PAGE_LIMIT, ...(cursor ? { cursor } : {}),
    });
    for (const connection of response.connections) {
      if (await owned(connection)) visible.push(connection);
    }
    if (!response.nextCursor || response.nextCursor === cursor) break;
    cursor = response.nextCursor;
  }
  const result = pageSorted(visible.sort(compareKeyset), page.params);
  return json({
    connections: result.items.map(publicProviderConnection),
    ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
  });
}

/** Store pages one legacy Workspace connection list may read. */
const LEGACY_WORKSPACE_CONNECTION_PAGE_READS = 20;

async function listAppConnectionLabels(
  operations: ControlPlaneOperations,
  session: ControlSession,
  capsuleId: string,
  url: URL,
): Promise<Response> {
  const params = parseControlPageParams(url);
  if (!params.ok) return params.response;
  if (!bearerAppAllows(session, capsuleId)) return errorJson("app_access_denied", "App access is required.", 403);
  const access = await operations.appAccess?.resolveAppAccess(session.subject, capsuleId);
  if (!access || access.capsuleId !== capsuleId) return errorJson("app_access_denied", "App access is required.", 403);
  const capsule = await operations.capsules.getCapsule(capsuleId);
  if (capsule.id !== capsuleId || (session.workspaceId && capsule.workspaceId !== session.workspaceId)) {
    return errorJson("app_access_denied", "App access is required.", 403);
  }
  const owner = access.ownerAccountId;
  const bindingSet = await operations.capsules.getProviderBindingSetByCapsule(capsule.id, capsule.environment);
  if (bindingSet && !providerBindingSetTargetsCapsule(bindingSet, capsule)) return controlPlaneUnavailable();
  const bound: ProviderConnection[] = [];
  for (const connectionId of new Set(bindingSet?.bindings.map((binding) => binding.connectionId) ?? [])) {
    let connection: ProviderConnection;
    try {
      connection = await (operations.connections.getProviderConnection?.(connectionId) ?? operations.getConnection(connectionId));
    } catch (error) {
      if (controllerErrorCode(error) === "not_found") continue;
      throw error;
    }
    if (connection.id !== connectionId) return controlPlaneUnavailable();
    bound.push(connection);
  }
  // Only the owner's or a member's own account credential may see the owner's
  // other connections. An installed app's OAuth token acts for the app, so it
  // sees only what the app is already bound to and can never learn the rest.
  const ownerChoices = session.credential === "session" || session.credential === "personal-access-token";
  let page: Page<ProviderConnection>;
  if (!ownerChoices) {
    page = pageSorted(bound.filter((connection) => isWorkspaceBindableOperatorConnection(connection) ||
      ((connection.scope === "personal" || connection.scope === "workspace") && connection.ownerAccountId === owner && connection.status === "verified"))
      .sort(compareKeyset), params.params);
  } else {
    // Choices are what binding accepts: the owner's connections and the
    // release-owned bindable operator connections. The current bindings stay
    // visible even when not verified, so the selector can show the current
    // value; binding and Run resolution still decide whether it is usable.
    const extras = new Map<string, ProviderConnection>();
    for (const connection of bound) {
      if (ownerConnection(connection, owner)) extras.set(connection.id, connection);
    }
    for (const connection of await operations.connections.listReleaseOwnedProviderConnections(capsule.workspaceId)) {
      if (isWorkspaceBindableOperatorConnection(connection) && !extras.has(connection.id)) extras.set(connection.id, connection);
    }
    // At most one owner page per request, of a fixed size independent of the
    // client's limit. `connections.owner_account_id` has no index yet, so
    // each page read is a bounded scan; this caps the work per request.
    const limit = clampPageLimit(params.params.limit);
    let ownerPage: Page<ProviderConnection>;
    try {
      ownerPage = await ownerConnectionPage(operations, owner, { limit: OWNER_CONNECTION_PAGE_LIMIT, ...(params.params.cursor ? { cursor: params.params.cursor } : {}) });
    } catch (error) {
      if (error instanceof Error && /(?:no such column.*owner_account_id|column .*owner_account_id.*does not exist)/iu.test(error.message)) return controlPlaneUnavailable();
      throw error;
    }
    page = mergeConnectionLabelPage(ownerPage, [...extras.values()], owner, params.params.cursor, limit);
  }
  const current = await operations.appAccess?.resolveAppAccess(session.subject, capsuleId);
  if (!current || current.capsuleId !== capsuleId || current.ownerAccountId !== owner || current.ownershipEpoch !== access.ownershipEpoch || current.role !== access.role ||
    (session.reauthorizeBearer && await session.reauthorizeBearer() !== "current")) {
    return errorJson("app_access_denied", "App access is required.", 403);
  }
  return json({ connections: page.items.map((connection) => ({
    id: connection.id,
    provider: connection.provider,
    ...(connection.displayName ? { displayName: connection.displayName } : {}),
  })), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }, 200, { "cache-control": "no-store" });
}

/** Owner rows read per labels request, whatever the client's page size. */
const OWNER_CONNECTION_PAGE_LIMIT = MAX_PAGE_LIMIT;

/** A non-operator connection owned by the app owner, as binding accepts it. */
function ownerConnection(connection: ProviderConnection, owner: string): boolean {
  return connection.kind !== "source_git_https_token" && connection.kind !== "source_git_ssh_key" &&
    (connection.scope === "personal" || connection.scope === "workspace") && connection.ownerAccountId === owner;
}

/**
 * The owner's connections in `(createdAt, id)` order, one page at a time,
 * from the owner-keyed account reader. Compositions without it (in-memory)
 * read the owner's connections as the account's own list does.
 */
async function ownerConnectionPage(
  operations: ControlPlaneOperations,
  owner: string,
  page: PageParams,
): Promise<Page<ProviderConnection>> {
  if (operations.accountResources) return await operations.accountResources.listConnections(owner, page);
  const connections = (await ownerConnectionsWithoutReader(operations, owner, false)).sort(compareKeyset);
  return pageSorted(connections, page);
}

/**
 * The owner's personal and legacy Workspace connections where no account
 * reader is composed: the owner's own connection listing when the store has
 * one (personal connections carry no Workspace), plus the owner's Workspaces.
 * `acceptUnowned` keeps legacy rows without an owner in an owned Workspace.
 */
async function ownerConnectionsWithoutReader(
  operations: ControlPlaneOperations,
  owner: string,
  acceptUnowned: boolean,
): Promise<ProviderConnection[]> {
  const connections = new Map<string, ProviderConnection>();
  for (const connection of await operations.connections.listOwnedConnections?.(owner) ?? []) {
    if ((connection.scope === "personal" || connection.scope === "workspace") && connection.ownerAccountId === owner) connections.set(connection.id, connection);
  }
  for (const workspace of await operations.workspaces.listWorkspacesByOwner(owner)) {
    if (workspace.ownerUserId !== owner || workspace.archivedAt) continue;
    for (const connection of await operations.connections.listProviderConnections(workspace.id)) {
      if ((connection.scope === "personal" || connection.scope === "workspace") && connection.workspaceId === workspace.id &&
        (connection.ownerAccountId === owner || (acceptUnowned && connection.ownerAccountId === undefined))) connections.set(connection.id, connection);
    }
  }
  return [...connections.values()];
}

function compareKeyset(left: PageCursor, right: PageCursor): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Merges one owner page with the small operator/bound set into a single
 * keyset stream. Owner rows count only when verified; extras are limited to
 * the keyset window the owner page covers, so every connection lands on
 * exactly one page. A page can hold fewer than `limit` choices (unbindable
 * owner rows are skipped) and still carry a `nextCursor`.
 */
function mergeConnectionLabelPage(
  ownerPage: Page<ProviderConnection>,
  extras: readonly ProviderConnection[],
  owner: string,
  cursorToken: string | undefined,
  limit: number,
): Page<ProviderConnection> {
  const after = decodeCursor(cursorToken);
  const ownerLast = ownerPage.nextCursor ? ownerPage.items.at(-1) : undefined;
  if (ownerPage.nextCursor && !ownerLast) throw new Error("Owner connection page is inconsistent");
  const choices = new Map<string, ProviderConnection>();
  for (const connection of ownerPage.items) {
    if (ownerConnection(connection, owner) && connection.status === "verified") choices.set(connection.id, connection);
  }
  for (const connection of extras) {
    if (choices.has(connection.id)) continue;
    if (after && compareKeyset(connection, after) <= 0) continue;
    if (ownerLast && compareKeyset(connection, ownerLast) > 0) continue;
    choices.set(connection.id, connection);
  }
  const sorted = [...choices.values()].sort(compareKeyset);
  if (sorted.length > limit) {
    const items = sorted.slice(0, limit);
    return { items, nextCursor: encodeCursor(items[limit - 1]!) };
  }
  return { items: sorted, ...(ownerLast ? { nextCursor: encodeCursor(ownerLast) } : {}) };
}

/**
 * Registers a Workspace-owned provider/source helper Connection from the dashboard
 * session. This is the credential-helper write path
 * the §31 connections screen calls same-origin: the guided-token paste and the
 * raw-token "詳細設定" fallback both POST here.
 *
 * Invariants enforced here (independent of any client coercion):
 *   - the session subject must own the target Workspace (Workspace permission gate);
 *   - the created Connection is ALWAYS `scope: "workspace"`; operator/global
 *     internal resolver records stay on the bearer-gated §30 surface, so we force
 *     `scope` server-side;
 *   - the secret `values` are write-only: they are forwarded to the controller
 *     and NEVER read, logged, or echoed; generic-env `files` are also forwarded
 *     write-only and never echoed; the response is the public
 *     {@link Connection} projection, which has no `values` field.
 */
async function createControlConnection(
  request: Request,
  operations: ControlPlaneOperations,
  store: AccountsStore,
  session: ControlSession,
  markWorkspaceBody?: () => void,
): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body) return errorJson("invalid_request", "invalid request", 400);
  const personal = body.workspaceId === undefined;
  if (!personal) markWorkspaceBody?.();
  if (session.appIds !== undefined || (personal && session.workspaceId !== undefined)) {
    return errorJson("app_access_denied", "An account credential is required.", 403);
  }
  const workspaceId = stringValue(body.workspaceId);
  if (!personal && !workspaceId) {
    return errorJson("invalid_request", "workspaceId is required", 400);
  }
  // Capture the exact Workspace-management tuple before authorization and the
  // remaining asynchronous preparation. Keep capture refusal private until the
  // existing Workspace access gate has produced its normal response.
  const captured = await (async () => {
    if (personal) return { ok: true as const, authority: undefined };
    try {
      return {
        ok: true as const,
        authority: await operations.workspaces.captureManagementAuthority(
          workspaceId!,
        ),
      };
    } catch (error) {
      return { ok: false as const, error };
    }
  })();
  const managementAuthority = (): WorkspaceManagementAuthority | undefined => {
    if (!captured.ok) throw captured.error;
    return captured.authority;
  };
  if (!personal) {
    const auth = await requireWorkspaceAccess({ operations, store, workspaceId: workspaceId!, session });
    if (!auth.ok) return auth.response;
    // Only the account that will own the connection may create it (TASK-0118
    // P9.1-d). The Connection vault records the Workspace's owner as the owner
    // of a Workspace-scoped row (and seals its secret to that owner), so any
    // other caller would be handing its credential to someone else.
    if ((await operations.workspaces.getWorkspace(workspaceId!)).ownerUserId !== session.subject) {
      return errorJson("app_owner_only", "Only the connection owner can create this connection.", 403);
    }
  }
  const requestedKind = stringValue(body.kind);
  const sourceGitKind =
    requestedKind === "source_git_https_token" ||
    requestedKind === "source_git_ssh_key"
      ? requestedKind
      : undefined;
  const requestedRecipe = isRecord(body.credentialRecipe)
    ? {
        id: stringValue(body.credentialRecipe.id),
        authMode: stringValue(body.credentialRecipe.authMode),
        secretPartition: stringValue(body.credentialRecipe.secretPartition),
      }
    : undefined;
  if (
    requestedRecipe &&
    (!requestedRecipe.id ||
      !requestedRecipe.authMode ||
      !requestedRecipe.secretPartition)
  ) {
    return errorJson(
      "invalid_request",
      "credentialRecipe.id, credentialRecipe.authMode, and credentialRecipe.secretPartition are required",
      400,
    );
  }
  const provider = sourceGitKind ? sourceGitKind : stringValue(body.provider);
  if (!provider) {
    return errorJson("invalid_request", "provider is required", 400);
  }
  if (!sourceGitKind && !requestedRecipe) {
    return errorJson(
      "invalid_request",
      "credentialRecipe is required for Provider Connections",
      400,
    );
  }
  const values = stringRecord(body.values);
  const filesResult = connectionCredentialFiles(body.files);
  if (!filesResult.ok) {
    return errorJson("invalid_request", filesResult.message, 400);
  }
  const files = filesResult.files;
  const valueCount = values ? Object.keys(values).length : 0;
  if (valueCount === 0 && files.length === 0) {
    return errorJson("invalid_request", "values or files is required", 400);
  }
  if (sourceGitKind && !stringValue(values?.GIT_HTTPS_TOKEN)) {
    if (
      sourceGitKind === "source_git_https_token" ||
      !stringValue(values?.GIT_SSH_PRIVATE_KEY)
    ) {
      return errorJson(
        "invalid_request",
        sourceGitKind === "source_git_https_token"
          ? "values.GIT_HTTPS_TOKEN is required"
          : "values.GIT_SSH_PRIVATE_KEY is required",
        400,
      );
    }
  }
  if (hasReservedAutoConnectProviderSettings(body.scopeHints)) {
    return errorJson("invalid_request", "scopeHints.providerSettings contains reserved fields.", 400);
  }
  const scopeHints = connectionScopeHints(body.scopeHints);
  // The display hint is optional. If supplied, compare it with the recipe's
  // non-secret endpoint before saving. Never project values from the vault.
  if (!sourceGitKind && requestedRecipe?.id === TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID &&
    (scopeHints?.providerSettings?.endpoint !== undefined || scopeHints?.providerConfig?.endpoint !== undefined)) {
    const { recipes } = await operations.listCredentialRecipes();
    const mapping = resolveTakoformV1EnvNamesForRecipe(
      recipes.find(recipe => recipe.id === requestedRecipe.id),
      requestedRecipe.authMode!,
    );
    const raw = mapping && values?.[mapping.endpointEnvName];
    const hints = [scopeHints.providerSettings?.endpoint, scopeHints.providerConfig?.endpoint];
    if (!raw || !/^https:\/\/[^\s/?#@\\]+\/?$/iu.test(raw) ||
      !normalizedEndpointOrigin(raw) ||
      hints.some(hint => hint !== undefined && hint !== normalizedEndpointOrigin(raw))) {
      return errorJson("invalid_request", "The Host URL does not match the connection settings.", 400);
    }
  }
  const expiresAt = body.expiresAt;
  if (expiresAt !== undefined && typeof expiresAt !== "string") {
    return errorJson("invalid_request", "expiresAt must be an ISO timestamp when provided", 400);
  }
  const createRequest: CreateConnectionRequest = {
    ...(workspaceId ? { workspaceId } : {}),
    provider,
    ...(sourceGitKind ? { kind: sourceGitKind } : {}),
    ...(!sourceGitKind
      ? {
          credentialRecipe: {
            id: requestedRecipe!.id!,
            authMode: requestedRecipe!.authMode!,
            secretPartition: requestedRecipe!.secretPartition!,
          },
        }
      : {}),
    // Force Workspace scope: the dashboard session surface never mints an operator
    // default. Any caller-supplied `scope` is ignored.
    scope: personal ? "personal" : "workspace",
    ownerAccountId: session.subject,
    ...(stringValue(body.displayName)
      ? { displayName: stringValue(body.displayName) }
      : {}),
    ...(scopeHints ? { scopeHints } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    values: values ?? {},
    ...(files.length > 0 ? { files } : {}),
  };
  const response = await operations.createConnection(
    createRequest,
    managementAuthority(),
    session.subject,
  );
  // `response.connection` is the public projection (no secret values).
  return jsonStatus(
    {
      ...response,
      connection: publicProviderConnection(response.connection),
    },
    201,
  );
}

/**
 * Connection item op (test / revoke) from the dashboard session
 * (`POST /api/v1/connections/:id/{test,revoke}`). This is the consolidated
 * surface that replaced the former account-plane `/v1/connections/:id` edge.
 *
 * The request only names the connection id, so the Connection (a non-secret
 * projection — the public Connection type carries no values) is read first and
 * only its owner may act (TASK-0118 P9.1-d): a Workspace-scoped connection is
 * its owner's, not its Workspace's, so neither Workspace membership nor
 * Workspace ownership is consulted, except as the owner of a legacy row that
 * records none. To prevent cross-tenant probing of connection ids, a missing
 * connection and every refusal answer a non-disclosing `connection_not_found`
 * (404).
 */
async function connectionItemOp(
  ctx: ControlDispatchContext,
  connectionId: string,
  op: "test" | "revoke",
): Promise<Response> {
  const { operations, session } = ctx;
  if (!connectionId) {
    return errorJson("connection_not_found", "connection not found", 404);
  }
  // Resolve the Connection's owning Workspace for the ownership gate. A missing
  // connection (typed `not_found`) is mapped to the same non-disclosing 404.
  const target = await resolveConnectionItemTarget(
    operations,
    session,
    connectionId,
  );
  if (!target) {
    return errorJson("connection_not_found", "connection not found", 404);
  }
  const { connection, rawConnectionId } = target;
  if (session.appIds !== undefined) {
    return errorJson("connection_not_found", "connection not found", 404);
  }
  const workspaceId = connection.workspaceId;
  if (!workspaceId) {
    if (connection.scope === "personal" && connection.ownerAccountId === session.subject && session.workspaceId === undefined) {
      if (op === "test") return json(await operations.testConnection(rawConnectionId, undefined, session.subject));
      const withdrawal = await withdrawAutoConnectedPreset(ctx, connection);
      if (withdrawal) return withdrawal;
      if (!autoConnectedGrant(connection, session.subject)) {
        const dismissal = await dismissMatchingLegacyPreset(ctx, connection);
        if (dismissal) return dismissal;
      }
      await operations.revokeConnection(rawConnectionId, undefined, session.subject);
      return new Response(null, { status: 204 });
    }
    return errorJson("connection_not_found", "connection not found", 404);
  }
  // Capture the exact Workspace-management tuple before authorization and keep
  // any refusal private until the existing non-disclosing ownership gate has
  // completed. Authorized callers then pass this unchanged into the Vault CAS.
  const captured = await (async () => {
    try {
      return {
        ok: true as const,
        authority: await operations.workspaces.captureManagementAuthority(
          workspaceId,
        ),
      };
    } catch (error) {
      return { ok: false as const, error };
    }
  })();
  const managementAuthority = (): WorkspaceManagementAuthority => {
    if (!captured.ok) throw captured.error;
    return captured.authority;
  };
  // Only the connection's owner may test or revoke it. A Workspace-bound
  // credential also keeps its Workspace restriction.
  if ((await connectionOwnerAccountId(operations, connection)) !== session.subject ||
    !bearerWorkspaceAllows(session, workspaceId)) {
    return errorJson("connection_not_found", "connection not found", 404);
  }
  if (op === "test") {
    return json(
      await operations.testConnection(
        rawConnectionId,
        managementAuthority(),
        session.subject,
      ),
    );
  }
  await operations.revokeConnection(
    rawConnectionId,
    managementAuthority(),
    session.subject,
  );
  return new Response(null, { status: 204 });
}

const CONNECTION_USAGE_RATE_LIMIT_WINDOW_MS = 60_000;
const CONNECTION_USAGE_RATE_LIMIT_MAX_PER_MINUTE = 60;
const CONNECTION_USAGE_RATE_LIMIT_MAX_KEYS = 4096;

interface ConnectionUsageRateBucket {
  count: number;
  resetAt: number;
}

const connectionUsageRateBuckets = new Map<string, ConnectionUsageRateBucket>();

function decodeConnectionPathSegment(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function consumeConnectionUsageRateLimit(key: string): Response | undefined {
  const now = Date.now();
  const existing = connectionUsageRateBuckets.get(key);
  if (existing && existing.resetAt > now) {
    if (existing.count >= CONNECTION_USAGE_RATE_LIMIT_MAX_PER_MINUTE) {
      const retryAfter = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      return json(
        {
          error: {
            code: "rate_limited",
            message: "rate limit exceeded",
          },
        },
        429,
        {
          "retry-after": String(retryAfter),
          "cache-control": "no-store",
        },
      );
    }
    existing.count += 1;
    return undefined;
  }
  if (connectionUsageRateBuckets.size >= CONNECTION_USAGE_RATE_LIMIT_MAX_KEYS) {
    for (const [candidateKey, bucket] of connectionUsageRateBuckets) {
      if (bucket.resetAt <= now) connectionUsageRateBuckets.delete(candidateKey);
    }
    if (connectionUsageRateBuckets.size >= CONNECTION_USAGE_RATE_LIMIT_MAX_KEYS) {
      const oldestKey = connectionUsageRateBuckets.keys().next().value;
      if (oldestKey !== undefined) connectionUsageRateBuckets.delete(oldestKey);
    }
  }
  connectionUsageRateBuckets.set(key, {
    count: 1,
    resetAt: now + CONNECTION_USAGE_RATE_LIMIT_WINDOW_MS,
  });
  return undefined;
}

/**
 * Read-only provider usage/headroom endpoint (`GET /api/v1/connections/:id/usage`).
 * Applies a bounded per-subject rate limit plus the exact same non-disclosing
 * owner-only gate as `test`/`revoke`: missing connections, non-owners, operator
 * connections, and app-scoped tokens all receive `404 connection_not_found`.
 */
async function connectionItemUsage(
  operations: ControlPlaneOperations,
  session: ControlSession,
  connectionId: string,
): Promise<Response> {
  const reply = (usage: ConnectionUsageSummary) => {
    // Reopening an application requires the signed-in owner in a browser.
    // Mobile and API clients keep the read-only usage projection.
    if (session.credential !== "session" && usage.resumeUrl !== undefined) {
      const { resumeUrl: _resumeUrl, ...readonlyUsage } = usage;
      return json({ usage: readonlyUsage }, 200, { "cache-control": "no-store" });
    }
    return json({ usage }, 200, { "cache-control": "no-store" });
  };
  const limited = consumeConnectionUsageRateLimit(session.subject);
  if (limited) return limited;
  if (!connectionId) {
    return errorJson("connection_not_found", "connection not found", 404);
  }
  const target = await resolveConnectionItemTarget(
    operations,
    session,
    connectionId,
  );
  if (!target) {
    return errorJson("connection_not_found", "connection not found", 404);
  }
  const { connection, rawConnectionId } = target;
  if (session.appIds !== undefined || connection.scope === "operator") {
    return errorJson("connection_not_found", "connection not found", 404);
  }
  const workspaceId = connection.workspaceId;
  if (!workspaceId) {
    if (
      connection.scope === "personal" &&
      connection.ownerAccountId === session.subject &&
      session.workspaceId === undefined
    ) {
      const usage = operations.readConnectionUsage
        ? await operations.readConnectionUsage(rawConnectionId, undefined, session.subject)
        : { status: "unsupported" as const };
      return reply(usage);
    }
    return errorJson("connection_not_found", "connection not found", 404);
  }
  const captured = await (async () => {
    try {
      return {
        ok: true as const,
        authority: await operations.workspaces.captureManagementAuthority(
          workspaceId,
        ),
      };
    } catch (error) {
      return { ok: false as const, error };
    }
  })();
  const managementAuthority = (): WorkspaceManagementAuthority => {
    if (!captured.ok) throw captured.error;
    return captured.authority;
  };
  if (
    (await connectionOwnerAccountId(operations, connection)) !== session.subject ||
    !bearerWorkspaceAllows(session, workspaceId)
  ) {
    return errorJson("connection_not_found", "connection not found", 404);
  }
  const usage = operations.readConnectionUsage
    ? await operations.readConnectionUsage(
        rawConnectionId,
        managementAuthority(),
        session.subject,
      )
    : { status: "unsupported" as const };
  return reply(usage);
}

async function resolveConnectionItemTarget(
  operations: ControlPlaneOperations,
  session: ControlSession,
  connectionId: string,
): Promise<
  | {
      readonly connection: ProviderConnection;
      readonly rawConnectionId: string;
    }
  | undefined
> {
  void session;
  try {
    return {
      connection: await operations.getConnection(connectionId),
      rawConnectionId: connectionId,
    };
  } catch (error) {
    if (controllerErrorCode(error) !== "not_found") throw error;
    return undefined;
  }
}

function isSourceGitConnection(connection: ProviderConnection): boolean {
  return (
    connection.kind === "source_git_https_token" ||
    connection.kind === "source_git_ssh_key"
  );
}

/**
/**
 * Reserved internal prefix placed in the HMAC/AEAD-signed OAuth & Direct Login
 * state (`displayName`) when a flow was started with `reconnectConnectionId`.
 * Because `ConnectionVault.reconnect` keeps the existing connection's
 * `displayName` immutable, this marker is never persisted to a connection row,
 * while guaranteeing callbacks/polls can NEVER fall through to `createConnection`
 * even if the reconnect intent row expired, was consumed, or ran cross-isolate.
 */
const RECONNECT_SIGNED_DISPLAY_NAME_PREFIX = "__takosumi_reconnect_v1__:";

function encodeSignedReconnectDisplayName(connectionId: string): string {
  return `${RECONNECT_SIGNED_DISPLAY_NAME_PREFIX}${connectionId}`;
}

function parseSignedReconnectConnectionId(
  displayName: string | undefined,
): string | undefined {
  if (!displayName || !displayName.startsWith(RECONNECT_SIGNED_DISPLAY_NAME_PREFIX)) {
    return undefined;
  }
  const id = displayName.slice(RECONNECT_SIGNED_DISPLAY_NAME_PREFIX.length).trim();
  return id.length > 0 ? id : undefined;
}

/**
 * Strictly validates that `reconnectConnectionId` refers to an existing,
 * non-operator, non-revoked provider Connection owned by `subject` in the
 * expected workspace and provider before starting OR completing a reconnect.
 *
 * Intentionally does NOT block on `TAKOSUMI_ALLOWED_PROVIDERS`: operator
 * allowlists restrict creating *new* connections, whereas in-place reconnect
 * only rotates credentials on an already-existing owned connection (keeping its
 * ID, provider, owner, and scope immutable) so users can still recover or tear
 * down pre-existing legacy provider apps cleanly.
 */
async function validateReconnectTarget(input: {
  readonly operations: ControlPlaneOperations;
  readonly subject: string;
  readonly session?: ControlSession;
  readonly reconnectConnectionId: string;
  readonly expectedProviderSource?: string;
  readonly expectedRecipeId?: string;
  readonly expectedWorkspaceId?: string;
}): Promise<
  | { readonly ok: true; readonly connection: ProviderConnection }
  | { readonly ok: false; readonly response: Response }
> {
  const { operations, subject, session, reconnectConnectionId } = input;
  let target: ProviderConnection;
  try {
    target = await operations.getConnection(reconnectConnectionId);
  } catch (error) {
    if (controllerErrorCode(error) === "not_found") {
      return { ok: false, response: errorJson("connection_not_found", "connection not found", 404) };
    }
    throw error;
  }
  if (target.scope === "operator") {
    return {
      ok: false,
      response: errorJson(
        "forbidden",
        "Operator-scoped connections cannot be reconnected in place.",
        403,
      ),
    };
  }
  const owner = await connectionOwnerAccountId(operations, target);
  if (owner !== subject) {
    return { ok: false, response: errorJson("connection_not_found", "connection not found", 404) };
  }
  if (target.scope === "personal") {
    if (session?.workspaceId !== undefined) {
      return { ok: false, response: errorJson("app_access_denied", "An account credential is required.", 403) };
    }
    if (input.expectedWorkspaceId !== undefined) {
      return { ok: false, response: errorJson("connection_not_found", "connection not found", 404) };
    }
  } else {
    if (!target.workspaceId) {
      return { ok: false, response: errorJson("connection_not_found", "connection not found", 404) };
    }
    if (session && !bearerWorkspaceAllows(session, target.workspaceId)) {
      return { ok: false, response: errorJson("connection_not_found", "connection not found", 404) };
    }
    if (
      input.expectedWorkspaceId !== undefined &&
      target.workspaceId !== input.expectedWorkspaceId
    ) {
      return { ok: false, response: errorJson("connection_not_found", "connection not found", 404) };
    }
  }
  if (target.status === "revoked") {
    return {
      ok: false,
      response: errorJson(
        "failed_precondition",
        "Revoked connections cannot be reconnected in place.",
        409,
      ),
    };
  }
  if (isSourceGitConnection(target)) {
    return {
      ok: false,
      response: errorJson(
        "invalid_request",
        "Git source connections cannot be reconnected through provider reconnect.",
        400,
      ),
    };
  }
  if (
    input.expectedProviderSource &&
    !sameProviderSource(target.providerSource, input.expectedProviderSource)
  ) {
    return {
      ok: false,
      response: errorJson(
        "invalid_request",
        "The selected connection belongs to a different provider.",
        400,
      ),
    };
  }
  if (
    input.expectedRecipeId &&
    target.credentialRecipe?.id &&
    target.credentialRecipe.id !== input.expectedRecipeId
  ) {
    return {
      ok: false,
      response: errorJson(
        "invalid_request",
        "The selected connection uses a different credential recipe.",
        400,
      ),
    };
  }
  return { ok: true, connection: target };
}

/**
 * Begins an optional provider-owned credential OAuth helper flow. Returns the
 * provider authorize URL the dashboard sends the user to. When the operator has
 * NOT wired the upstream OAuth client, the helper is absent and we return a
 * typed `feature_unavailable` (501) so the dashboard hides the OAuth button and
 * keeps the guided-token path; the dashboard never renders a dead OAuth button.
 */
async function startConnectionOAuth(
  request: Request,
  operations: ControlPlaneOperations,
  store: AccountsStore,
  session: ControlSession,
  url: URL,
  helperId: string,
  markWorkspaceBody?: () => void,
): Promise<Response> {
  if (session.appIds !== undefined) return errorJson("app_access_denied", "An account credential is required.", 403);
  const helper = operations.connectionOAuth?.[helperId];
  if (!helper) return connectionOAuthUnavailable();
  if (helper.browserBindingRequired && (!store.createConnectionOAuthAttempt || !store.consumeConnectionOAuthAttempt)) {
    return errorJson("feature_unavailable", "Connections are temporarily unavailable.", 503);
  }
  const body = (await readJsonObject(request)) ?? {};
  if (hasReservedAutoConnectProviderSettings(body.scopeHints)) {
    return errorJson("invalid_request", "scopeHints.providerSettings contains reserved fields.", 400);
  }
  // Legacy-route telemetry: the request still named a Workspace.
  if (body.workspaceId !== undefined) markWorkspaceBody?.();
  if (session.workspaceId !== undefined) return errorJson("app_access_denied", "An account credential is required.", 403);
  const reconnectConnectionId = stringValue(body.reconnectConnectionId);
  if (Object.hasOwn(body, "reconnectConnectionId") && !reconnectConnectionId) {
    return errorJson("invalid_request", "reconnectConnectionId must be a non-empty string.", 400);
  }
  let reconnectTarget: ProviderConnection | undefined;
  if (reconnectConnectionId) {
    if (
      typeof operations.reconnectConnection !== "function" ||
      typeof store.createConnectionReconnectIntent !== "function" ||
      typeof store.consumeConnectionReconnectIntent !== "function"
    ) {
      return errorJson(
        "feature_unavailable",
        "In-place connection reconnect is not available on this host.",
        501,
      );
    }
    const checked = await validateReconnectTarget({
      operations,
      subject: session.subject,
      session,
      reconnectConnectionId,
      ...(helper.providerSource ? { expectedProviderSource: helper.providerSource } : {}),
      ...(helper.credentialRecipe?.id ? { expectedRecipeId: helper.credentialRecipe.id } : {}),
    });
    if (!checked.ok) return checked.response;
    reconnectTarget = checked.connection;
    if (reconnectTarget.workspaceId) {
      await operations.workspaces.captureManagementAuthority(reconnectTarget.workspaceId);
    }
  }
  const workspaceScoped = reconnectTarget
    ? reconnectTarget.scope === "workspace"
    : stringValue(body.workspaceId) !== undefined ||
      stringValue(url.searchParams.get("workspaceId") ?? undefined) !== undefined;
  if (workspaceScoped && !(await personalResourceNamespace(operations, store, session))) {
    return errorJson("feature_unavailable", "Connections are temporarily unavailable.", 503);
  }
  const requestedDisplayName = stringValue(body.displayName);
  if (!reconnectTarget && requestedDisplayName?.startsWith(RECONNECT_SIGNED_DISPLAY_NAME_PREFIX)) {
    return errorJson("invalid_request", "displayName uses a reserved prefix.", 400);
  }
  const signedDisplayName = reconnectTarget
    ? encodeSignedReconnectDisplayName(reconnectTarget.id)
    : requestedDisplayName;
  const started = await helper.start({
    // Bind the OAuth state to the authenticated subject so the cross-site
    // callback can authorize without depending on a session cookie.
    subject: session.subject,
    scope: workspaceScoped ? "workspace" : "personal",
    ownerAccountId: session.subject,
    ...(connectionScopeHints(body.scopeHints) ? { scopeHints: connectionScopeHints(body.scopeHints) } : {}),
    ...(signedDisplayName ? { displayName: signedDisplayName } : {}),
  });
  if (reconnectTarget) {
    const stateDigest = await stableJsonDigest(started.state);
    const createdAt = Date.now();
    const parsedExpiry = Date.parse(started.expiresAt ?? "");
    const expiresAt = Number.isFinite(parsedExpiry) && parsedExpiry > createdAt
      ? parsedExpiry
      : createdAt + 600_000;
    const saved = await store.createConnectionReconnectIntent!({
      id: stateDigest,
      browserBindingHash: session.subject,
      purpose: "connection_reconnect",
      flow: "oauth",
      helperId,
      connectionId: reconnectTarget.id,
      ...(reconnectTarget.workspaceId ? { workspaceId: reconnectTarget.workspaceId } : {}),
      actorAccountId: session.subject,
      providerSource: reconnectTarget.providerSource,
      createdAt,
      expiresAt,
    }).catch(() => false);
    if (!saved) {
      return errorJson("feature_unavailable", "Connections are temporarily unavailable.", 503);
    }
  }
  const response = json(started);
  if (helper.browserBindingRequired) {
    const binding = await connectionOAuthBrowserAttempt(url, helperId, started.state);
    const createdAt = Date.now();
    const attempt: ConnectionOAuthAttemptRecord = {
      purpose: connectionOAuthAttemptPurpose, id: binding.id, helperId,
      stateDigest: binding.stateDigest, browserBindingHash: binding.browserBindingHash,
      subject: session.subject as TakosumiSubject, scope: workspaceScoped ? "workspace" : "personal",
      createdAt, expiresAt: Date.parse(started.expiresAt ?? ""),
    };
    try {
      if (!await store.createConnectionOAuthAttempt!(attempt)) {
        return errorJson("feature_unavailable", "Connections are temporarily unavailable.", 503);
      }
    } catch {
      return errorJson("feature_unavailable", "Connections are temporarily unavailable.", 503);
    }
    response.headers.append("set-cookie", `${binding.name}=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${url.protocol === "https:" ? "; Secure" : ""}`);
  }
  response.headers.set("cache-control", "no-store");
  return response;
}

async function connectionOAuthBrowserAttempt(url: URL, helperId: string, state: string) {
  const stateDigest = await stableJsonDigest(state);
  const name = `${url.protocol === "https:" ? "__Host-" : ""}takosumi_oauth_${stateDigest.slice(7)}`;
  return { stateDigest, name, id: await connectionOAuthAttemptId(helperId, stateDigest), browserBindingHash: await stableJsonDigest(`${name}=1`) };
}

/**
 * Completes a provider-owned OAuth helper flow. This is the BACKEND callback the
 * upstream redirects to via a top-level CROSS-SITE redirect. The browser sends
 * no Authorization header, and cookie policy can withhold the session cookie.
 * This handler therefore does NOT call `requireAccountSession`; it authorizes
 * from the authenticated subject that the cookie-gated `start` signed INTO the
 * HMAC OAuth state. Browser-bound helpers additionally require the matching
 * cookie and an unexpired, atomically consumed server attempt before exchange.
 * It exchanges the code, registers the resulting
 * Connection as that subject's own (personal, or Workspace-scoped in the
 * subject's own namespace), and then REDIRECTS the
 * browser back to the dashboard `/connections` screen with a result query
 * (never a JSON body, never the token). No new SPA route is introduced — the
 * dashboard owns `/connections` already and reads the `connected` /
 * `connection_error` query.
 *
 * Called directly by {@link handleControlRoute} BEFORE the session gate (it is
 * the one cross-site control route); it is never reached through `dispatch`.
 */
export async function completeConnectionOAuth(
  operations: ControlPlaneOperations,
  store: AccountsStore,
  url: URL,
  helperId: string,
  request?: Request,
  officialConnectionOAuthAuthorization?: (subject: string, workspaceId: string) => Promise<boolean>,
): Promise<Response> {
  const helper = operations.connectionOAuth?.[helperId];
  if (!helper) return connectionOAuthUnavailable();
  const code = stringValue(url.searchParams.get("code") ?? undefined);
  const state = stringValue(url.searchParams.get("state") ?? undefined);
  if (!code || !state) {
    return redirectToConnections(url, { error: "missing_code" });
  }
  let attempt: ConnectionOAuthAttemptRecord | undefined;
  if (helper.browserBindingRequired) {
    const binding = await connectionOAuthBrowserAttempt(url, helperId, state);
    const cookie = request?.headers.get("cookie") ?? "";
    if (!cookie.split(";").some((item) => item.trim() === `${binding.name}=1`)) {
      return redirectToConnections(url, { error: "oauth_failed" });
    }
    try {
      // A failed or interrupted attempt stays consumed. Never restore a row
      // after exchange/create failure or infer a new attempt from signed state.
      const now = Date.now();
      attempt = await store.consumeConnectionOAuthAttempt?.(binding.id, binding.browserBindingHash, now);
      if (!await validConnectionOAuthAttempt(attempt) || attempt!.id !== binding.id ||
        attempt!.helperId !== helperId || attempt!.stateDigest !== binding.stateDigest ||
        attempt!.browserBindingHash !== binding.browserBindingHash || attempt!.createdAt > now || attempt!.expiresAt <= now ||
        !await store.findAccount(attempt!.subject)) {
        return redirectToConnections(url, { error: "oauth_failed" });
      }
      if (attempt!.scope === "workspace") {
        const namespace = await personalResourceNamespace(operations, store, { subject: attempt!.subject }, false);
        if (!namespace) return redirectToConnections(url, { error: "oauth_failed" });
        await operations.workspaces.captureManagementAuthority(namespace.id);
      }
    } catch {
      return redirectToConnections(url, { error: "oauth_failed" });
    }
  }
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) query[key] = value;
  let completed: {
    readonly request: CreateConnectionRequest;
    readonly subject?: string;
    readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  };
  try {
    completed = await helper.complete({ code, state, query });
  } catch {
    // Do not surface upstream/state failure detail in the redirect query. This
    // also covers a bad HMAC signature on the state (forged/stolen callback).
    return redirectToConnections(url, { error: "oauth_failed" });
  }
  const createRequest = completed.request;
  if (hasReservedAutoConnectProviderSettings(createRequest.scopeHints)) {
    return redirectToConnections(url, { error: "oauth_failed" });
  }
  const workspaceId = createRequest.workspaceId;
  // The subject is the account that initiated `start` (signed into the state).
  // Its absence means an unsigned/legacy state we will not trust for a mint.
  const subject = completed.subject;
  if (attempt && (subject !== attempt.subject || createRequest.scope !== attempt.scope)) {
    return redirectToConnections(url, { error: "oauth_failed" });
  }
  if (!subject) {
    return redirectToConnections(url, { error: "oauth_failed" });
  }
  // The state names no Workspace (TASK-0118 P9.1-d). A signed state that
  // still names one (or a Workspace authority tuple) was started before OAuth
  // states stopped carrying it; it is refused without minting rather than
  // authorized from that Workspace. Its initiator starts again.
  if (workspaceId || completed.expectedWorkspaceManagementAuthority !== undefined ||
    (createRequest.scope !== "personal" && createRequest.scope !== "workspace") ||
    createRequest.ownerAccountId !== subject) {
    return redirectToConnections(url, { error: "oauth_failed" });
  }
  if (!await store.findAccount(subject as TakosumiSubject)) {
    return redirectToConnections(url, { error: "forbidden" });
  }
  const mayMintOfficialConnection = async (selectedWorkspaceId?: string): Promise<boolean> => {
    if (!officialConnectionOAuthAuthorization) return true;
    try {
      const workspace = selectedWorkspaceId
        ? await operations.workspaces.getWorkspace(selectedWorkspaceId)
        : await personalResourceNamespace(operations, store, { subject, requireCurrentMembership: true });
      if (!workspace || (selectedWorkspaceId && workspace.id !== selectedWorkspaceId)) return false;
      const local = await requireWorkspaceAccess({
        operations, store,
        session: { subject, credential: "session", requireCurrentMembership: true, requiredAccess: "write" },
        workspaceId: workspace.id, workspace,
      });
      return local.ok && await officialConnectionOAuthAuthorization(subject, workspace.id) === true;
    } catch { return false; }
  };
  const stateDigest = await stableJsonDigest(state);
  const signedReconnectId = parseSignedReconnectConnectionId(createRequest.displayName);
  const existingReconnectIntent = await store.findConnectionReconnectIntent?.(stateDigest);
  const isReconnectFlow = signedReconnectId !== undefined || existingReconnectIntent !== undefined;
  if (isReconnectFlow) {
    if (existingReconnectIntent?.consumedAt !== undefined) {
      return redirectToConnections(url, { error: "oauth_failed" });
    }
    const reconnectIntent = await store.consumeConnectionReconnectIntent?.(
      stateDigest,
      subject,
      Date.now(),
    );
    if (
      !reconnectIntent ||
      reconnectIntent.flow !== "oauth" ||
      reconnectIntent.helperId !== helperId ||
      reconnectIntent.actorAccountId !== subject ||
      (signedReconnectId !== undefined && reconnectIntent.connectionId !== signedReconnectId) ||
      typeof operations.reconnectConnection !== "function"
    ) {
      return redirectToConnections(url, { error: "oauth_failed" });
    }
    try {
      const checked = await validateReconnectTarget({
        operations,
        subject,
        reconnectConnectionId: reconnectIntent.connectionId,
        expectedProviderSource: reconnectIntent.providerSource,
        ...(reconnectIntent.workspaceId
          ? { expectedWorkspaceId: reconnectIntent.workspaceId }
          : {}),
      });
      if (
        !checked.ok ||
        !sameProviderSource(checked.connection.providerSource, createRequest.provider)
      ) {
        return redirectToConnections(url, { error: "oauth_failed" });
      }
      const target = checked.connection;
      if (!await mayMintOfficialConnection(target.workspaceId)) {
        return redirectToConnections(url, { error: "management_subscription_required" });
      }
      const authority = target.workspaceId
        ? await operations.workspaces.captureManagementAuthority(target.workspaceId)
        : undefined;
      const updated = await operations.reconnectConnection(
        target.id,
        {
          ...createRequest,
          ...(target.displayName !== undefined ? { displayName: target.displayName } : {}),
          scope: target.scope,
          ownerAccountId: subject,
          ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
        },
        authority,
        subject,
      );
      let connectionStatus: TestConnectionResponse["status"] | undefined;
      try {
        connectionStatus = (await operations.testConnection(updated.connection.id, authority, subject)).status;
      } catch {
        connectionStatus = "pending";
      }
      return redirectToConnections(url, {
        connected: subject,
        connectionId: updated.connection.id,
        connectionStatus,
      });
    } catch {
      return redirectToConnections(url, { error: "oauth_failed" });
    }
  }
  if (createRequest.scope === "workspace") {
    // A Workspace-scoped connection is still the initiator's own: its retained
    // Workspace column is the initiator's own namespace (ensured at start),
    // under that namespace's current management fence.
    let namespaceId: string;
    let authority: WorkspaceManagementAuthority;
    try {
      const namespace = await personalResourceNamespace(operations, store, { subject }, false);
      if (!namespace) return redirectToConnections(url, { error: "oauth_failed" });
      namespaceId = namespace.id;
      authority = await operations.workspaces.captureManagementAuthority(namespace.id);
    } catch {
      return redirectToConnections(url, { error: "oauth_failed" });
    }
    if (!await mayMintOfficialConnection(namespaceId)) {
      return redirectToConnections(url, { error: "management_subscription_required" });
    }
    let created: { readonly connection: { readonly id: string } };
    try {
      created = await operations.createConnection({
        ...createRequest, workspaceId: namespaceId, scope: "workspace", ownerAccountId: subject,
      }, authority, subject);
    } catch {
      return redirectToConnections(url, { error: "oauth_failed" });
    }
    let connectionStatus: TestConnectionResponse["status"] | undefined;
    try {
      connectionStatus = (await operations.testConnection(created.connection.id, authority, subject)).status;
    } catch {
      connectionStatus = "pending";
    }
    return redirectToConnections(url, { connected: subject, connectionId: created.connection.id, connectionStatus });
  }
  if (!await mayMintOfficialConnection()) {
    return redirectToConnections(url, { error: "management_subscription_required" });
  }
  try {
    const created = await operations.createConnection({ ...createRequest, scope: "personal", ownerAccountId: subject }, undefined, subject);
    let connectionStatus: TestConnectionResponse["status"] | undefined;
    try {
      connectionStatus = (await operations.testConnection(created.connection.id, undefined, subject)).status;
    } catch {
      connectionStatus = "pending";
    }
    return redirectToConnections(url, { connected: subject, connectionId: created.connection.id, connectionStatus });
  } catch {
    return redirectToConnections(url, { error: "oauth_failed" });
  }
}

function connectionOAuthUnavailable(): Response {
  return errorJson(
    "feature_unavailable",
    "The requested credential OAuth helper is not installed on this deployment.",
    501,
  );
}

async function startTakoformV1DirectLogin(
  request: Request,
  operations: ControlPlaneOperations,
  store: AccountsStore,
  session: ControlSession,
  resolveApprovedAllowance: ControlDispatchContext["resolveTakoformV1ApprovedAllowance"],
  markWorkspaceBody?: () => void,
): Promise<Response> {
  if (!operations.takoformV1DirectLogin) {
    return errorJson(
      "feature_unavailable",
      "Takoform v1 Direct Login is not enabled on this deployment.",
      501,
    );
  }
  const body = await readJsonObject(request);
  if (!body) return errorJson("invalid_request", "invalid request", 400);
  const reconnectConnectionId = stringValue(body.reconnectConnectionId);
  if (Object.hasOwn(body, "reconnectConnectionId") && !reconnectConnectionId) {
    return errorJson("invalid_request", "reconnectConnectionId must be a non-empty string.", 400);
  }
  const requestedWorkspaceId = stringValue(body.workspaceId);
  const requestedPersonal = body.workspaceId === undefined;
  if (!requestedPersonal) markWorkspaceBody?.();
  if (session.appIds !== undefined) {
    return errorJson("app_access_denied", "An account credential is required.", 403);
  }
  if (!requestedPersonal && !requestedWorkspaceId) {
    return errorJson("invalid_request", "workspaceId is required", 400);
  }
  const presetId = stringValue(body.presetId);
  let endpoint = stringValue(body.endpoint);
  let provider = stringValue(body.provider);
  const displayName = stringValue(body.displayName);
  let reconnectTarget: ProviderConnection | undefined;
  if (reconnectConnectionId) {
    if (
      typeof operations.reconnectConnection !== "function" ||
      typeof store.createConnectionReconnectIntent !== "function" ||
      typeof store.consumeConnectionReconnectIntent !== "function"
    ) {
      return errorJson(
        "feature_unavailable",
        "In-place connection reconnect is not available on this host.",
        501,
      );
    }
    const checked = await validateReconnectTarget({
      operations,
      subject: session.subject,
      session,
      reconnectConnectionId,
      ...(provider ? { expectedProviderSource: provider } : {}),
      ...(requestedWorkspaceId ? { expectedWorkspaceId: requestedWorkspaceId } : {}),
    });
    if (!checked.ok) return checked.response;
    reconnectTarget = checked.connection;
    if (!provider) provider = reconnectTarget.providerSource;
    if (!presetId && !endpoint) {
      const hinted =
        reconnectTarget.scopeHints?.providerSettings?.endpoint ??
        reconnectTarget.scopeHints?.providerConfig?.endpoint;
      if (typeof hinted === "string" && hinted.trim()) endpoint = hinted.trim();
    }
  }
  const personal = reconnectTarget ? reconnectTarget.scope === "personal" : requestedPersonal;
  const workspaceId = reconnectTarget ? reconnectTarget.workspaceId : requestedWorkspaceId;
  if (personal && session.workspaceId !== undefined) {
    return errorJson("app_access_denied", "An account credential is required.", 403);
  }
  if (!personal) {
    if (!workspaceId) {
      return errorJson("invalid_request", "workspaceId is required", 400);
    }
    const auth = await requireWorkspaceAccess({
      operations,
      store,
      workspaceId,
      session,
    });
    if (!auth.ok) return auth.response;
    if ((await operations.workspaces.getWorkspace(workspaceId)).ownerUserId !== session.subject) {
      return errorJson("app_owner_only", "Only the connection owner can create this connection.", 403);
    }
  }
  if (!presetId && !endpoint) {
    return errorJson("invalid_request", "presetId or endpoint is required", 400);
  }
  if (!reconnectTarget) {
    await operations.assertCanCreateConnection?.({
      scope: personal ? "personal" : "workspace",
      ownerAccountId: session.subject,
      ...(workspaceId ? { workspaceId } : {}),
    });
  }
  if (!reconnectTarget && displayName?.startsWith(RECONNECT_SIGNED_DISPLAY_NAME_PREFIX)) {
    return errorJson("invalid_request", "displayName uses a reserved prefix.", 400);
  }
  const signedDisplayName = reconnectTarget
    ? encodeSignedReconnectDisplayName(reconnectTarget.id)
    : displayName;
  const started = await operations.takoformV1DirectLogin.start({
    subject: session.subject,
    scope: personal ? "personal" : "workspace",
    ...(workspaceId ? { workspaceId } : {}),
    ...(presetId ? { presetId } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(provider ? { provider } : {}),
    ...(signedDisplayName ? { displayName: signedDisplayName } : {}),
  }, async (origin) => {
    if (personal || !workspaceId || session.credential !== "session" || !resolveApprovedAllowance) return false;
    const grant = await resolveApprovedAllowance(request, session, workspaceId, origin).catch(() => undefined);
    return grant?.hostOrigin === origin;
  });
  if (reconnectTarget) {
    const stateDigest = await stableJsonDigest(started.state);
    const createdAt = Date.now();
    const parsedExpiry = Date.parse(started.expiresAt);
    const expiresAt = Number.isFinite(parsedExpiry) && parsedExpiry > createdAt
      ? parsedExpiry
      : createdAt + 600_000;
    const saved = await store.createConnectionReconnectIntent!({
      id: stateDigest,
      browserBindingHash: session.subject,
      purpose: "connection_reconnect",
      flow: "takoform_v1",
      connectionId: reconnectTarget.id,
      ...(reconnectTarget.workspaceId ? { workspaceId: reconnectTarget.workspaceId } : {}),
      actorAccountId: session.subject,
      providerSource: reconnectTarget.providerSource,
      createdAt,
      expiresAt,
    }).catch(() => false);
    if (!saved) {
      return errorJson("feature_unavailable", "Connections are temporarily unavailable.", 503);
    }
  }
  return json(started, 200, { "cache-control": "no-store" });
}

async function pollTakoformV1DirectLogin(
  request: Request,
  operations: ControlPlaneOperations,
  store: AccountsStore,
  session: ControlSession,
  resolveApprovedAllowance?: ControlDispatchContext["resolveTakoformV1ApprovedAllowance"],
  officialManagementAuthorization?: ControlDispatchContext["officialManagementAuthorization"],
): Promise<Response> {
  if (!operations.takoformV1DirectLogin) {
    return errorJson(
      "feature_unavailable",
      "Takoform v1 Direct Login is not enabled on this deployment.",
      501,
    );
  }
  if (session.appIds !== undefined) {
    return errorJson("app_access_denied", "An account credential is required.", 403);
  }
  const body = await readJsonObject(request);
  const state = body ? stringValue(body.state) : undefined;
  if (!state) {
    return errorJson("invalid_request", "state is required", 400);
  }
  const stateMeta = await operations.takoformV1DirectLogin.inspectState({
    subject: session.subject,
    state,
  });
  if (stateMeta.consumed) {
    return errorJson(
      "conflict",
      "This Direct Login session has already been used.",
      409,
    );
  }
  const workspaceId = stateMeta.workspaceId;
  if (stateMeta.scope === "workspace" && !workspaceId) {
    return errorJson("invalid_request", "Invalid Direct Login state.", 400);
  }
  if ((stateMeta.scope === "personal" || !workspaceId) && session.workspaceId !== undefined) {
    return errorJson("app_access_denied", "An account credential is required.", 403);
  }
  let authority: WorkspaceManagementAuthority | undefined;
  if (workspaceId) {
    authority = await operations.workspaces.captureManagementAuthority(workspaceId);
    const auth = await requireWorkspaceAccess({
      operations,
      store,
      workspaceId,
      session,
    });
    if (!auth.ok) return auth.response;
    if ((await operations.workspaces.getWorkspace(workspaceId)).ownerUserId !== session.subject) {
      return errorJson("app_owner_only", "Only the connection owner can create this connection.", 403);
    }
  }
  const stateDigest = await stableJsonDigest(state);
  const pendingReconnect = await store.findConnectionReconnectIntent?.(stateDigest);
  if (pendingReconnect !== undefined) {
    if (
      pendingReconnect.consumedAt !== undefined ||
      pendingReconnect.expiresAt <= Date.now() ||
      pendingReconnect.flow !== "takoform_v1" ||
      pendingReconnect.actorAccountId !== session.subject
    ) {
      return errorJson(
        "conflict",
        "This Direct Login reconnect session has expired or was already used.",
        409,
      );
    }
  }
  const isReconnectFlow = pendingReconnect !== undefined;
  if (pendingReconnect?.workspaceId && workspaceId && pendingReconnect.workspaceId !== workspaceId) {
    return errorJson("conflict", "The reconnect Workspace changed.", 409, request);
  }
  if (!isReconnectFlow) {
    await operations.assertCanCreateConnection?.({
      scope: stateMeta.scope,
      ownerAccountId: session.subject,
      ...(workspaceId ? { workspaceId } : {}),
    });
  }
  const currentApprovalForHost = async () => {
    if (!workspaceId || session.credential !== "session" || !resolveApprovedAllowance) return undefined;
    // The endpoint is decrypted from the subject-bound login state. A Hosted
    // grant for another Host is irrelevant to this portable Connection.
    const candidate = await resolveApprovedAllowance(request, session, workspaceId, stateMeta.endpoint)
      .catch(() => undefined);
    return candidate?.hostOrigin === stateMeta.endpoint ? candidate : undefined;
  };
  let approvedAllowance: Awaited<ReturnType<typeof currentApprovalForHost>>;
  const result = await operations.takoformV1DirectLogin.poll(
    { subject: session.subject, state },
    async () => {
      approvedAllowance = await currentApprovalForHost();
      return approvedAllowance;
    },
  );
  if (result.status !== "approved") {
    return json(result, 200, { "cache-control": "no-store" });
  }
  if (officialManagementAuthorization &&
    (result.request.ownerAccountId !== session.subject ||
      result.request.scope !== stateMeta.scope ||
      (result.request.workspaceId !== undefined && result.request.workspaceId !== workspaceId))) {
    return errorJson("invalid_request", "The Direct Login result changed its account or Workspace.", 400, request);
  }
  if (hasReservedAutoConnectProviderSettings(result.request.scopeHints)) {
    return errorJson("invalid_request", "Direct Login returned reserved connection settings.", 400);
  }
  const paidWorkspaceId = pendingReconnect?.workspaceId ?? workspaceId;
  const paidFailure = await officialConnectionManagementFailure({
    request, operations, store, session, workspaceId: paidWorkspaceId,
    authorize: officialManagementAuthorization,
  });
  if (paidFailure) return paidFailure;
  if (session.reauthorizeBearer && await session.reauthorizeBearer() !== "current") {
    return errorJson("app_access_denied", "Account session changed before connection creation.", 403);
  }
  if (workspaceId) {
    const currentAccess = await requireWorkspaceAccess({ operations, store, workspaceId, session });
    if (!currentAccess.ok) return currentAccess.response;
    if ((await operations.workspaces.getWorkspace(workspaceId)).ownerUserId !== session.subject) {
      return errorJson("app_owner_only", "Only the connection owner can create this connection.", 403);
    }
    if (approvedAllowance) {
      const currentApproval = await currentApprovalForHost();
      if (!currentApproval ||
        currentApproval.hostOrigin !== approvedAllowance.hostOrigin ||
        currentApproval.id !== approvedAllowance.id ||
        currentApproval.principal !== approvedAllowance.principal ||
        currentApproval.method !== approvedAllowance.method ||
        currentApproval.asset !== approvedAllowance.asset ||
        currentApproval.maximumAmount !== approvedAllowance.maximumAmount ||
        currentApproval.chargeAllowed !== true ||
        currentApproval.offering?.id !== approvedAllowance.offering?.id ||
        currentApproval.offering?.revision !== approvedAllowance.offering?.revision) {
        return errorJson("failed_precondition", "Runtime spending approval changed before connection creation.", 409);
      }
    }
  }
  const signedReconnectId = parseSignedReconnectConnectionId(result.request.displayName);
  if (store.createConnectionOAuthAttempt) {
    const nowMs = Date.now();
    const nonceDigest = await stableJsonDigest([
      "takoform-v1-direct-login:completed",
      result.nonce,
    ]);
    const attemptId = await connectionOAuthAttemptId(
      "takoform-v1-direct-login:completed",
      nonceDigest,
    );
    const browserBindingHash = await stableJsonDigest([
      "takoform-v1-direct-login-subject",
      session.subject,
    ]);
    const claimed = await store.createConnectionOAuthAttempt({
      purpose: connectionOAuthAttemptPurpose,
      id: attemptId,
      helperId: "takoform-v1-direct-login:completed",
      stateDigest: nonceDigest,
      browserBindingHash,
      subject: session.subject as TakosumiSubject,
      scope: stateMeta.scope,
      createdAt: nowMs,
      expiresAt: nowMs + 600_000,
    });
    if (!claimed) {
      return errorJson(
        "conflict",
        "This Direct Login session has already been used.",
        409,
      );
    }
  }
  if (isReconnectFlow || signedReconnectId !== undefined) {
    if (typeof operations.reconnectConnection !== "function") {
      return errorJson(
        "feature_unavailable",
        "In-place connection reconnect is not available on this host.",
        501,
      );
    }
    const reconnectIntent = await store.consumeConnectionReconnectIntent?.(
      stateDigest,
      session.subject,
      Date.now(),
    );
    if (
      !reconnectIntent ||
      reconnectIntent.flow !== "takoform_v1" ||
      reconnectIntent.actorAccountId !== session.subject ||
      (signedReconnectId !== undefined && reconnectIntent.connectionId !== signedReconnectId)
    ) {
      return errorJson(
        "conflict",
        "This Direct Login reconnect session has expired or was already used.",
        409,
      );
    }
    const checked = await validateReconnectTarget({
      operations,
      subject: session.subject,
      session,
      reconnectConnectionId: reconnectIntent.connectionId,
      expectedProviderSource: reconnectIntent.providerSource,
      ...(reconnectIntent.workspaceId
        ? { expectedWorkspaceId: reconnectIntent.workspaceId }
        : {}),
    });
    if (!checked.ok) return checked.response;
    if (!sameProviderSource(checked.connection.providerSource, result.request.provider)) {
      return errorJson(
        "invalid_request",
        "The returned credential provider does not match the reconnected connection.",
        400,
      );
    }
    const target = checked.connection;
    if (officialManagementAuthorization && target.workspaceId !== paidWorkspaceId) {
      return errorJson("conflict", "The reconnect Workspace changed.", 409, request);
    }
    const changedGrant = await officialConnectionManagementFailure({
      request, operations, store, session, workspaceId: paidWorkspaceId,
      authorize: officialManagementAuthorization,
    });
    if (changedGrant) return changedGrant;
    const targetAuthority = target.workspaceId
      ? (authority ?? (await operations.workspaces.captureManagementAuthority(target.workspaceId)))
      : undefined;
    const updated = await operations.reconnectConnection(
      target.id,
      {
        ...result.request,
        ...(target.displayName !== undefined ? { displayName: target.displayName } : {}),
        scope: target.scope,
        ownerAccountId: session.subject,
        ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
      },
      targetAuthority,
      session.subject,
    );
    let connection = updated.connection;
    try {
      const tested = await operations.testConnection(
        updated.connection.id,
        targetAuthority,
        session.subject,
      );
      try {
        connection = await operations.getConnection(updated.connection.id);
      } catch {
        connection = { ...updated.connection, status: tested.status };
      }
    } catch {
      // Keep the saved connection projection if verification transiently fails.
    }
    return json(
      {
        status: "approved",
        connection: publicProviderConnection(connection),
        reconnected: true,
        ...(result.allowanceId ? { allowanceId: result.allowanceId } : {}),
      },
      200,
      { "cache-control": "no-store" },
    );
  }
  const currentGrant = await officialConnectionManagementFailure({
    request, operations, store, session, workspaceId: paidWorkspaceId,
    authorize: officialManagementAuthorization,
  });
  if (currentGrant) return currentGrant;
  const created = await operations.createConnection(
    {
      ...result.request,
      scope: workspaceId ? "workspace" : "personal",
      ownerAccountId: session.subject,
      ...(workspaceId ? { workspaceId } : {}),
    },
    authority,
    session.subject,
  );
  let connection = created.connection;
  try {
    const tested = await operations.testConnection(
      created.connection.id,
      authority,
      session.subject,
    );
    try {
      connection = await operations.getConnection(created.connection.id);
    } catch {
      connection = { ...created.connection, status: tested.status };
    }
  } catch {
    // Keep the saved connection projection if verification transiently fails.
  }
  return json(
    {
      status: "approved",
      connection: publicProviderConnection(connection),
      ...(result.allowanceId ? { allowanceId: result.allowanceId } : {}),
    },
    200,
    { "cache-control": "no-store" },
  );
}

/** A Direct Login poll may return pending while unpaid; only an approved
 * Connection mint needs current official management admission. */
async function officialConnectionManagementFailure(input: {
  readonly request: Request;
  readonly operations: ControlPlaneOperations;
  readonly store: AccountsStore;
  readonly session: ControlSession;
  readonly workspaceId?: string;
  readonly authorize?: ControlDispatchContext["officialManagementAuthorization"];
}): Promise<Response | undefined> {
  if (!input.authorize) return undefined;
  try {
    const workspace = input.workspaceId
      ? await input.operations.workspaces.getWorkspace(input.workspaceId)
      : await personalResourceNamespace(input.operations, input.store, input.session);
    if (!workspace || (input.workspaceId && workspace.id !== input.workspaceId)) {
      return errorJson("management_authorization_unavailable", "Management authorization is unavailable.", 503, input.request);
    }
    const local = await requireWorkspaceAccess({
      operations: input.operations, store: input.store,
      session: { ...input.session, requiredAccess: "write" }, workspaceId: workspace.id,
      workspace,
    });
    if (!local.ok) return local.response;
    if (await input.authorize(input.session, workspace.id) === true) return undefined;
  } catch { /* Invalid or unavailable evidence cannot mint a Connection. */ }
  return errorJson("management_subscription_required", "An active funded management subscription is required.", 403, input.request);
}

/**
 * Same-origin redirect back to the dashboard connections screen. Only opaque
 * status keys (`connected` / `connection_error`) and the public Connection id /
 * verification status ride the query — never the token or any error detail.
 */
async function redirectToConnections(
  url: URL,
  result: {
    readonly connected?: string;
    readonly error?: string;
    readonly connectionId?: string;
    readonly connectionStatus?: TestConnectionResponse["status"];
  },
): Promise<Response> {
  const state = url.searchParams.get("state");
  // Correlate only this tab's attempt, without exposing state, code or tokens.
  const flow = state ? await stableJsonDigest(state) : undefined;
  if (url.searchParams.get("popup") === "1" && flow) {
    const nonce = crypto.randomUUID();
    const message = { kind: "connection-oauth", error: Boolean(result.error),
      ...(result.connectionId ? { connectionId: result.connectionId, connectionStatus: result.connectionStatus } : {}) };
    const serializeInlineScriptJson = (value: unknown): string =>
      JSON.stringify(value).replaceAll("<", "\\u003c");
    const script = `const c=new BroadcastChannel(${serializeInlineScriptJson(`takosumi.oauth.${flow}`)});c.postMessage(${serializeInlineScriptJson(message)});setTimeout(()=>{c.close();window.close()},200)`;
    const headingJa = result.error ? "接続を完了できませんでした" : "接続を保存しました";
    const headingEn = result.error ? "Connection was not completed" : "Connection saved";
    const detailJa = result.error
      ? "Takosumi に戻って、もう一度お試しください。"
      : "このウィンドウが自動で閉じない場合は、下のボタンから Takosumi に戻ってください。";
    const detailEn = result.error
      ? "Return to Takosumi and try again."
      : "If this window does not close automatically, use the button below to return to Takosumi.";
    const style =
      `:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a}@media(prefers-color-scheme:dark){body{background:#0b1120;color:#e2e8f0}.card{background:#111827;border-color:#1f2937}}.card{max-width:420px;width:100%;padding:24px;border:1px solid #e2e8f0;border-radius:14px;background:#fff;box-sizing:border-box}h1{margin:0 0 8px;font-size:18px;line-height:1.4}p{margin:0 0 12px;font-size:14px;line-height:1.6;opacity:.85}.btn{display:inline-block;margin-top:8px;padding:10px 16px;border-radius:8px;background:#2563eb;color:#fff;text-decoration:none;font-weight:600;font-size:14px}`;
    return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Takosumi</title><style nonce="${nonce}">${style}</style></head><body><main class="card"><h1>${headingJa}</h1><p>${detailJa}</p><p lang="en">${headingEn}. ${detailEn}</p><a class="btn" href="/connections">Takosumi に戻る / Return to Takosumi</a></main><script nonce="${nonce}">${script}</script></body></html>`, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
        "set-cookie": `${url.protocol === "https:" ? "__Host-" : ""}takosumi_oauth_${flow.slice(7)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${url.protocol === "https:" ? "; Secure" : ""}`,
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'` },
    });
  }
  const target = new URL("/connections", url.origin);
  if (flow) target.searchParams.set("connection_flow", flow);
  if (result.connected) target.searchParams.set("connected", "1");
  if (result.connectionId)
    target.searchParams.set("connection_id", result.connectionId);
  if (result.connectionStatus)
    target.searchParams.set("connection_status", result.connectionStatus);
  if (result.error) target.searchParams.set("connection_error", result.error);
  return new Response(null, {
    status: 303,
    headers: { location: target.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer",
      ...(flow ? { "set-cookie": `${url.protocol === "https:" ? "__Host-" : ""}takosumi_oauth_${flow.slice(7)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${url.protocol === "https:" ? "; Secure" : ""}` } : {}) },
  });
}

// Cold federated login exchanges on remote Hosts can fetch JWKS (up to 5s),
// link/create a principal + personal org, and provision a first-time free
// allowance (~6-8s total). Keep the connection-list timeout comfortably above
// that cold-start budget while staying well within the 30s control deadline and
// 30s durable claim TTL.
export const FEDERATED_AUTO_CONNECT_TIMEOUT_MS = 12_000;
const FEDERATED_AUTO_CONNECT_MAX_RESPONSE_BYTES = 256 * 1024;
const FEDERATED_AUTO_CONNECT_ASSERTION_TTL_SECONDS = 60;
const FEDERATED_AUTO_CONNECT_OWNED_PAGE_LIMIT = 20;
const FEDERATED_AUTO_CONNECT_CLAIM_TTL_MS = 30_000;
export const FEDERATED_AUTO_CONNECT_COOLDOWN_MS = 5 * 60_000;
// A client-side timeout on a cold first attempt often warms the remote Host
// (JWKS cache + principal/allowance provisioning). Retry sooner than the 5-minute
// hard-error cooldown while still preventing tight retry loops against a
// blackholed endpoint.
export const FEDERATED_AUTO_CONNECT_TIMEOUT_COOLDOWN_MS = 30_000;

export interface EnsureAutoConnectedTakoformPresetsOptions {
  readonly timeoutMs?: number;
}

type AutoConnectFailureReason =
  | "assertion_empty"
  | "http_redirect"
  | "http_error"
  | "response_too_large_or_empty"
  | "invalid_json"
  | "invalid_payload"
  | "timeout"
  | "exception";

function isAbortOrTimeoutError(error: unknown): boolean {
  if (error instanceof DOMException) {
    return error.name === "AbortError" || error.name === "TimeoutError";
  }
  if (error instanceof Error) {
    return error.name === "AbortError" || error.name === "TimeoutError";
  }
  return false;
}

function safeAutoConnectErrorName(error: unknown): string {
  if (error instanceof DOMException) {
    return error.name === "AbortError" || error.name === "TimeoutError"
      ? error.name
      : "DOMException";
  }
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof Error) return "Error";
  return "NonError";
}

function logAutoConnectPresetFailure(
  presetId: string,
  reason: AutoConnectFailureReason,
  details?: {
    readonly httpStatus?: number;
    readonly timeoutMs?: number;
    readonly errorName?: string;
  },
): void {
  console.warn(
    JSON.stringify({
      event: "takosumi.auto_connect_preset_failed",
      presetId,
      reason,
      ...(details?.httpStatus !== undefined
        ? { httpStatus: details.httpStatus }
        : {}),
      ...(details?.timeoutMs !== undefined
        ? { timeoutMs: details.timeoutMs }
        : {}),
      ...(details?.errorName ? { errorName: details.errorName } : {}),
    }),
  );
}
const autoConnectInflightByOperations = new WeakMap<
  ControlPlaneOperations,
  Map<string, Promise<boolean>>
>();

function autoConnectInflightMap(
  operations: ControlPlaneOperations,
): Map<string, Promise<boolean>> {
  let map = autoConnectInflightByOperations.get(operations);
  if (!map) {
    map = new Map<string, Promise<boolean>>();
    autoConnectInflightByOperations.set(operations, map);
  }
  return map;
}

function normalizedEndpointOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

export function connectionMatchesAutoConnectPreset(
  connection: ProviderConnection,
  preset: TakoformV1PresetHost,
): boolean {
  if (connection.scope === "operator") return false;
  const presetId = connection.scopeHints?.providerSettings?.presetId;
  const settingsEndpoint = normalizedEndpointOrigin(
    connection.scopeHints?.providerSettings?.endpoint,
  );
  const configEndpoint = normalizedEndpointOrigin(
    connection.scopeHints?.providerConfig?.endpoint,
  );
  // A saved destination is authoritative. A reused label or preset id must
  // never make a credential for another Host suppress this preset.
  const hasSavedEndpoint = connection.scopeHints?.providerSettings?.endpoint !== undefined ||
    connection.scopeHints?.providerConfig?.endpoint !== undefined;
  if (hasSavedEndpoint) {
    if (!settingsEndpoint && !configEndpoint) return false;
    return (settingsEndpoint === undefined || settingsEndpoint === preset.endpoint) &&
      (configEndpoint === undefined || configEndpoint === preset.endpoint);
  }
  if (presetId) return presetId === preset.id;
  return (
    connection.credentialRecipe?.id === TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID &&
    connection.displayName === preset.label
  );
}

const AUTO_CONNECT_ORIGIN = "federated-preset-v1";
const AUTO_CONNECT_RENEW_BEFORE_MS = 7 * 24 * 60 * 60 * 1000;

function autoConnectedGrant(connection: ProviderConnection, subject: string):
  | { readonly endpoint: string; readonly audience: string; readonly presetId: string; readonly grantId: string; readonly version: number }
  | undefined {
  const settings = connection.scopeHints?.providerSettings;
  const endpoint = normalizedEndpointOrigin(settings?.endpoint);
  const audience = settings?.federatedAudience;
  const presetId = settings?.presetId;
  const grantId = settings?.federatedGrantId;
  const version = settings?.federatedGrantVersion;
  const sidDigest = settings?.federatedSidDigest;
  if (connection.scope !== "personal" || connection.ownerAccountId !== subject ||
    connection.credentialRecipe?.id !== TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID ||
    settings?.autoConnectOrigin !== AUTO_CONNECT_ORIGIN || !endpoint ||
    typeof audience !== "string" || !audience ||
    typeof presetId !== "string" || !presetId ||
    typeof grantId !== "string" || !grantId || grantId.length > 256 ||
    typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 ||
    typeof sidDigest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(sidDigest)) return undefined;
  return { endpoint, audience, presetId, grantId, version };
}

async function autoConnectSidDigest(sid: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sid)));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function autoConnectNeedsRenewal(connection: ProviderConnection, currentSidDigest: string): boolean {
  if (connection.status === "revoked") return false;
  if (connection.status === "expired" || connection.status === "error") return true;
  // Rows written before the request-boundary fence had no server issuance
  // marker. Revalidate their grant with Host before exposing a trusted UI tag.
  if (connection.scopeHints?.providerSettings?.federatedLeaseProvenance !== FEDERATED_LEASE_PROVENANCE) return true;
  if (connection.scopeHints?.providerSettings?.federatedSidDigest !== currentSidDigest) return true;
  const expiresAt = connection.expiresAt && Date.parse(connection.expiresAt);
  return !expiresAt || !Number.isFinite(expiresAt) ||
    expiresAt - Date.now() <= AUTO_CONNECT_RENEW_BEFORE_MS;
}

async function readOwnedConnectionsForAutoConnect(
  operations: ControlPlaneOperations,
  subject: string,
): Promise<readonly ProviderConnection[]> {
  if (operations.accountResources) {
    const rows: ProviderConnection[] = [];
    let cursor: string | undefined;
    for (
      let page = 0;
      page < FEDERATED_AUTO_CONNECT_OWNED_PAGE_LIMIT;
      page += 1
    ) {
      const result = await operations.accountResources.listConnections(
        subject,
        {
          limit: MAX_PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        },
      );
      rows.push(...result.items);
      if (!result.nextCursor || result.nextCursor === cursor) break;
      cursor = result.nextCursor;
    }
    return rows;
  }
  return await ownerConnectionsWithoutReader(operations, subject, true);
}

async function issueAutoConnectAssertion(ctx: ControlDispatchContext, audience: string): Promise<string | undefined> {
  const { session, issuer, issueFederatedAssertion } = ctx;
  const sid = session.federatedGrantSid;
  if (!issuer || !sid || typeof issueFederatedAssertion !== "function") return undefined;
  const iat = Math.floor(Date.now() / 1000);
  const assertion = await issueFederatedAssertion({
    iss: issuer, aud: audience, sub: session.subject, jti: crypto.randomUUID(),
    iat, exp: iat + FEDERATED_AUTO_CONNECT_ASSERTION_TTL_SECONDS, sid,
  });
  return typeof assertion === "string" && assertion.trim() ? assertion : undefined;
}

async function revokeRemoteAutoConnectGrant(
  ctx: ControlDispatchContext, endpoint: string, grantId: string, assertion: string,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FEDERATED_AUTO_CONNECT_TIMEOUT_MS);
  try {
    const response = await (ctx.federatedLoginFetch ?? fetch)(
      `${endpoint}/takoform/v1/login/federated/revoke`,
      { method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ assertion, grantId }), redirect: "manual", signal: controller.signal },
    );
    if (response.status !== 200 ||
      !response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    const body = await readBoundedResponseText(response, 1_024);
    if (!body) return false;
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) && parsed.revoked === true;
  } catch { return false; }
  finally { clearTimeout(timer); }
}

/** A durable dismissal precedes remote and local revocation, including retries. */
async function withdrawAutoConnectedPreset(ctx: ControlDispatchContext, connection: ProviderConnection): Promise<Response | undefined> {
  const grant = autoConnectedGrant(connection, ctx.session.subject);
  if (!grant) return undefined; // Manual Direct Login has independent authority.
  const mark = ctx.store.markAutoConnectPresetDismissed;
  if (typeof mark !== "function")
    return errorJson("feature_unavailable", "Connection withdrawal is temporarily unavailable.", 503);
  try {
    await mark.call(ctx.store, ctx.session.subject, grant.presetId, new Date().toISOString());
  } catch {
    return errorJson("feature_unavailable", "Connection withdrawal is temporarily unavailable.", 503);
  }
  if (typeof ctx.operations.suspendPersonalConnectionForWithdrawal !== "function")
    return errorJson("feature_unavailable", "Connection withdrawal is temporarily unavailable.", 503);
  try {
    const suspended = await ctx.operations.suspendPersonalConnectionForWithdrawal(connection.id, ctx.session.subject);
    const currentGrant = autoConnectedGrant(suspended, ctx.session.subject);
    if (!currentGrant || currentGrant.grantId !== grant.grantId || currentGrant.version !== grant.version)
      return errorJson("feature_unavailable", "Connection changed during withdrawal; retry.", 503);
  } catch {
    return errorJson("feature_unavailable", "Connection changed during withdrawal; retry.", 503);
  }
  const currentPreset = ctx.operations.takoformV1DirectLogin?.autoConnectPresets?.().find((preset) =>
    preset.id === grant.presetId && preset.endpoint === grant.endpoint &&
    (preset.federatedAudience ?? preset.endpoint) === grant.audience);
  if (!currentPreset) {
    return errorJson("feature_unavailable", "Remote connection withdrawal is pending an operator preset check.", 503);
  }
  const assertion = await issueAutoConnectAssertion(ctx, currentPreset.federatedAudience ?? currentPreset.endpoint)
    .catch(() => undefined);
  if (!assertion || !await revokeRemoteAutoConnectGrant(ctx, grant.endpoint, grant.grantId, assertion))
    return errorJson("feature_unavailable", "Remote connection withdrawal is pending; retry after signing in.", 503);
  return undefined;
}

async function dismissMatchingLegacyPreset(
  ctx: ControlDispatchContext,
  connection: ProviderConnection,
): Promise<Response | undefined> {
  const settings = connection.scopeHints?.providerSettings;
  if (typeof settings?.presetId !== "string" || !normalizedEndpointOrigin(settings.endpoint)) return undefined;
  const preset = ctx.operations.takoformV1DirectLogin?.autoConnectPresets?.().find((entry) =>
    entry.id === settings.presetId && connectionMatchesAutoConnectPreset(connection, entry));
  if (!preset) return undefined;
  const mark = ctx.store.markAutoConnectPresetDismissed;
  if (typeof mark !== "function")
    return errorJson("feature_unavailable", "Connection withdrawal is temporarily unavailable.", 503);
  try {
    await mark.call(ctx.store, ctx.session.subject, preset.id, new Date().toISOString());
  } catch {
    return errorJson("feature_unavailable", "Connection withdrawal is temporarily unavailable.", 503);
  }
  return undefined;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string | undefined> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  if (!response.body) {
    const text = await response.text();
    return encoder.encode(text).byteLength <= maxBytes ? text : undefined;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decoder.decode(merged);
}

function parseFederatedLoginResponse(jsonBody: unknown):
  | {
      readonly token: string;
      readonly expiresAt: string;
      readonly grantId: string;
      readonly version: number;
    }
  | undefined {
  if (!isRecord(jsonBody)) return undefined;
  const credential = isRecord(jsonBody.credential)
    ? jsonBody.credential
    : undefined;
  if (
    credential &&
    credential.scheme !== undefined &&
    credential.scheme !== "Bearer"
  ) {
    return undefined;
  }
  const rawToken =
    typeof credential?.token === "string"
      ? credential.token.trim()
      : typeof jsonBody.token === "string"
        ? jsonBody.token.trim()
        : "";
  if (!rawToken || rawToken.length > 16_384) return undefined;
  const sessionObj = isRecord(jsonBody.session) ? jsonBody.session : undefined;
  const grantId = sessionObj?.grantId;
  const version = sessionObj?.version;
  if (typeof grantId !== "string" || !grantId || grantId.length > 256 ||
    typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return undefined;
  const rawExpiresAt =
    typeof credential?.expiresAt === "string"
      ? credential.expiresAt
      : typeof sessionObj?.expiresAt === "string"
        ? sessionObj.expiresAt
        : typeof jsonBody.expiresAt === "string"
          ? jsonBody.expiresAt
          : undefined;
  const expiresAt =
    rawExpiresAt && Number.isFinite(Date.parse(rawExpiresAt))
      ? new Date(Date.parse(rawExpiresAt)).toISOString()
      : undefined;
  if (!expiresAt || Date.parse(expiresAt) <= Date.now()) return undefined;
  return { token: rawToken, expiresAt, grantId, version };
}

/**
 * Idempotently connects operator-configured `autoConnect: true` Takoform v1
 * presets for an authenticated personal account session using a short-lived
 * ES256 federated login assertion (`POST ${endpoint}/takoform/v1/login/federated`).
 *
 * Strictly fail-soft: missing signing keys, remote outages, timeouts, quotas,
 * or non-personal credentials never fail the enclosing HTTP request.
 */
export async function ensureAutoConnectedTakoformPresets(
  ctx: ControlDispatchContext,
  existingConnections?: readonly ProviderConnection[],
  options?: EnsureAutoConnectedTakoformPresetsOptions,
): Promise<boolean> {
  const { operations, store, session, issuer, issueFederatedAssertion } = ctx;
  if (
    session.credential !== "session" ||
    session.workspaceId !== undefined ||
    session.appIds !== undefined ||
    !session.federatedGrantSid ||
    !issuer ||
    typeof issueFederatedAssertion !== "function"
  ) {
    return false;
  }
  const presets = operations.takoformV1DirectLogin?.autoConnectPresets?.();
  if (!presets || presets.length === 0) return false;
  if (typeof store.isAutoConnectPresetDismissed !== "function" ||
    typeof store.markAutoConnectPresetDismissed !== "function" ||
    typeof store.claimAutoConnectPresetAttempt !== "function") return false;
  if (ctx.officialManagementAuthorization) {
    // These account GETs can create a Provider Connection as a convenience.
    // Keep discovery available without doing that paid management write.
    try {
      const namespace = await personalResourceNamespace(operations, store, session, false);
      if (!namespace) return false;
      const local = await requireWorkspaceAccess({
        operations, store, session: { ...session, requiredAccess: "write" }, workspaceId: namespace.id,
      });
      if (!local.ok || !await ctx.officialManagementAuthorization(session, namespace.id)) return false;
    } catch { return false; }
  }
  const rawTimeoutMs = options?.timeoutMs;
  const timeoutMs =
    typeof rawTimeoutMs === "number" &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs > 0
      ? Math.min(Math.floor(rawTimeoutMs), FEDERATED_AUTO_CONNECT_TIMEOUT_MS)
      : FEDERATED_AUTO_CONNECT_TIMEOUT_MS;

  try {
    const currentSidDigest = await autoConnectSidDigest(session.federatedGrantSid);
    const owned =
      existingConnections !== undefined
        ? existingConnections
        : await readOwnedConnectionsForAutoConnect(operations, session.subject);
    const candidates: Array<{ preset: TakoformV1PresetHost; renewal?: ProviderConnection }> = [];
    let reverifiedPending = false;
    for (const preset of presets) {
      if (
        typeof store.isAutoConnectPresetDismissed === "function" &&
        (await store.isAutoConnectPresetDismissed(session.subject, preset.id))
      ) {
        continue;
      }
      const matches = owned.filter((conn) => connectionMatchesAutoConnectPreset(conn, preset));
      if (matches.length > 1) continue; // Ambiguous ownership is never auto-repaired.
      const existing = matches[0];
      if (!existing) {
        candidates.push({ preset });
        continue;
      }
      // A manual Direct Login or a legacy row lacks this explicit origin and
      // must never be silently converted into a federated credential.
      const grant = autoConnectedGrant(existing, session.subject);
      if (!grant || grant.presetId !== preset.id || grant.endpoint !== preset.endpoint ||
        grant.audience !== (preset.federatedAudience ?? preset.endpoint)) continue;
      if (!autoConnectNeedsRenewal(existing, currentSidDigest)) {
        if (existing.status === "pending") {
          try {
            await operations.testConnection(existing.id, undefined, session.subject);
            reverifiedPending = true;
          } catch { /* Keep the existing ID and retry on a later authenticated read. */ }
        }
        continue;
      }
      candidates.push({ preset, renewal: existing });
    }
    if (candidates.length === 0) return reverifiedPending;

    const { recipes } = await operations.listCredentialRecipes();
    const recipe = recipes.find(
      (candidate) => candidate.id === TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID,
    );
    const envNames = resolveTakoformV1EnvNamesForRecipe(
      recipe,
      TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
    );
    const providerSource =
      recipe && Array.isArray(recipe.terraformSource)
        ? recipe.terraformSource.find(
            (source): source is string =>
              typeof source === "string" && source.trim().length > 0,
          )
        : undefined;
    if (!recipe?.secretPartition || !envNames || !providerSource) {
      return false;
    }

    // Respect operator provider allowlist before issuing any federated login.
    if (
      operations.allowedProviders !== undefined &&
      !operations.allowedProviders.includes("*")
    ) {
      const recipeSources = Array.isArray(recipe.terraformSource)
        ? recipe.terraformSource
        : [providerSource];
      const providerAllowed = recipeSources.some((source) =>
        operations.allowedProviders!.some((allowed) =>
          sameProviderSource(source, allowed),
        ),
      );
      if (!providerAllowed) return false;
    }

    // Only new Connections consume quota; an existing grant keeps its ID.
    let canCreate = true;
    if (candidates.some(({ renewal }) => !renewal) && typeof operations.getRunQuotaStatus === "function") {
      const quota = await operations
        .getRunQuotaStatus({ accountId: session.subject })
        .catch(() => undefined);
      if (
        quota?.resources?.maxConnections !== undefined &&
        quota.resources.connections >= quota.resources.maxConnections
      ) {
        canCreate = false;
      }
    }
    if (candidates.some(({ renewal }) => !renewal) && typeof operations.assertCanCreateConnection === "function") {
      try {
        await operations.assertCanCreateConnection({
          scope: "personal",
          ownerAccountId: session.subject,
        });
      } catch {
        canCreate = false;
      }
    }
    const eligibleCandidates = candidates.filter(({ renewal }) => renewal
      ? typeof operations.reconnectConnection === "function" : canCreate);
    if (eligibleCandidates.length === 0) return reverifiedPending;

    const fetchImpl = ctx.federatedLoginFetch ?? fetch;
    const inflight = autoConnectInflightMap(operations);
    const results = await Promise.all(
      eligibleCandidates.map(({ preset, renewal }) => {
        const key = `${session.subject}\u0000${preset.id}`;
        const existingTask = inflight.get(key);
        if (existingTask) return existingTask;

        let task!: Promise<boolean>;
        task = (async (): Promise<boolean> => {
          const claimId = crypto.randomUUID();
          let durableClaimHeld = false;
          let succeeded = false;
          let cooldownMs: number | undefined;
          let abortedByTimeout = false;
          try {
            if (typeof store.claimAutoConnectPresetAttempt === "function") {
              const claimed = await store.claimAutoConnectPresetAttempt(
                session.subject,
                preset.id,
                claimId,
                Date.now(),
                FEDERATED_AUTO_CONNECT_CLAIM_TTL_MS,
              );
              if (!claimed) {
                // Another isolate holds an active claim or a failure cooldown
                // is active; fail fast without remote traffic.
                return false;
              }
              durableClaimHeld = true;
            }

            const origin = validateTakoformV1Origin(preset.endpoint);
            const subject = session.subject as TakosumiSubject;
            if (
              typeof store.isAccountAuthenticationFenced === "function" &&
              (await store.isAccountAuthenticationFenced(subject)) === true
            ) {
              return false;
            }
            const directAccount = await store.findAccount(subject);
            if (typeof store.findCanonicalAccount === "function") {
              const canonicalAccount = await store.findCanonicalAccount(subject);
              if (
                canonicalAccount !== undefined &&
                canonicalAccount.subject !== subject
              ) {
                // Merged-away source subject: never auto-connect or mint assertions.
                return false;
              }
              if (
                directAccount !== undefined &&
                canonicalAccount === undefined
              ) {
                // Broken or chained canonical_accounts mapping: fail closed.
                return false;
              }
            }
            const assertion = await issueAutoConnectAssertion(ctx, preset.federatedAudience ?? origin);
            if (!assertion) {
              cooldownMs = FEDERATED_AUTO_CONNECT_COOLDOWN_MS;
              logAutoConnectPresetFailure(preset.id, "assertion_empty");
              return false;
            }
            const controller = new AbortController();
            const timer = setTimeout(() => {
              abortedByTimeout = true;
              controller.abort();
            }, timeoutMs);
            let parsedResponse:
              | {
                  readonly token: string;
                  readonly expiresAt: string;
                  readonly grantId: string;
                  readonly version: number;
                }
              | undefined;
            try {
              const response = await fetchImpl(
                `${origin}/takoform/v1/login/federated`,
                {
                  method: "POST",
                  headers: {
                    accept: "application/json",
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({
                    assertion,
                    label: preset.label,
                    ...(renewal ? {
                      previousGrantId: autoConnectedGrant(renewal, session.subject)!.grantId,
                      previousVersion: autoConnectedGrant(renewal, session.subject)!.version,
                    } : {}),
                  }),
                  redirect: "manual",
                  signal: controller.signal,
                },
              );
              const isRedirect =
                response.type === "opaqueredirect" ||
                (response.status >= 300 && response.status < 400);
              if (isRedirect || response.status !== 200) {
                await response.body?.cancel().catch(() => undefined);
                cooldownMs = FEDERATED_AUTO_CONNECT_COOLDOWN_MS;
                logAutoConnectPresetFailure(
                  preset.id,
                  isRedirect ? "http_redirect" : "http_error",
                  { httpStatus: response.status },
                );
                return false;
              }
              const text = await readBoundedResponseText(
                response,
                FEDERATED_AUTO_CONNECT_MAX_RESPONSE_BYTES,
              );
              if (!text) {
                cooldownMs = FEDERATED_AUTO_CONNECT_COOLDOWN_MS;
                logAutoConnectPresetFailure(
                  preset.id,
                  "response_too_large_or_empty",
                );
                return false;
              }
              let body: unknown;
              try {
                body = JSON.parse(text);
              } catch {
                cooldownMs = FEDERATED_AUTO_CONNECT_COOLDOWN_MS;
                logAutoConnectPresetFailure(preset.id, "invalid_json");
                return false;
              }
              parsedResponse = parseFederatedLoginResponse(body);
            } finally {
              clearTimeout(timer);
            }
            if (!parsedResponse) {
              cooldownMs = FEDERATED_AUTO_CONNECT_COOLDOWN_MS;
              logAutoConnectPresetFailure(preset.id, "invalid_payload");
              return false;
            }
            if (renewal && (parsedResponse.grantId !== autoConnectedGrant(renewal, session.subject)?.grantId ||
              parsedResponse.version !== autoConnectedGrant(renewal, session.subject)!.version + 1)) {
              cooldownMs = FEDERATED_AUTO_CONNECT_COOLDOWN_MS;
              logAutoConnectPresetFailure(preset.id, "invalid_payload");
              return false;
            }

            if (
              typeof store.isAutoConnectPresetDismissed === "function" &&
              (await store.isAutoConnectPresetDismissed(
                session.subject,
                preset.id,
              ))
            ) {
              // The login assertion's jti was consumed by the successful
              // exchange. Revoke must use a fresh issuer assertion.
              const currentPreset = operations.takoformV1DirectLogin?.autoConnectPresets?.().find((entry) =>
                entry.id === preset.id && entry.endpoint === origin &&
                (entry.federatedAudience ?? entry.endpoint) === (preset.federatedAudience ?? origin));
              if (currentPreset) {
                const revokeAssertion = await issueAutoConnectAssertion(ctx, currentPreset.federatedAudience ?? origin)
                  .catch(() => undefined);
                if (revokeAssertion) await revokeRemoteAutoConnectGrant(ctx, origin, parsedResponse.grantId, revokeAssertion);
              }
              return false;
            }
            const latestOwned = await readOwnedConnectionsForAutoConnect(
              operations,
              session.subject,
            );
            const latestMatches = latestOwned.filter((conn) => connectionMatchesAutoConnectPreset(conn, preset));
            if (renewal) {
              const current = latestMatches.length === 1 ? latestMatches[0] : undefined;
              const currentGrant = current && autoConnectedGrant(current, session.subject);
              const previousGrant = autoConnectedGrant(renewal, session.subject)!;
              if (!current || current.id !== renewal.id || !currentGrant ||
                currentGrant.grantId !== previousGrant.grantId ||
                currentGrant.version !== previousGrant.version || current.status === "revoked") return false;
            } else if (latestMatches.length > 0) {
              return false;
            }

            const values: Record<string, string> = {
              [envNames.endpointEnvName]: origin,
              [envNames.tokenEnvName]: parsedResponse.token,
            };
            const request: CreateConnectionRequest = {
                provider: providerSource,
                credentialRecipe: {
                  id: recipe.id,
                  authMode: TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
                  secretPartition: recipe.secretPartition,
                },
                scope: "personal",
                ownerAccountId: session.subject,
                displayName: preset.label,
                scopeHints: {
                  providerSettings: {
                    endpoint: origin,
                    presetId: preset.id,
                    autoConnectOrigin: AUTO_CONNECT_ORIGIN,
                    federatedGrantId: parsedResponse.grantId,
                    federatedGrantVersion: parsedResponse.version,
                    federatedAudience: preset.federatedAudience ?? origin,
                    federatedSidDigest: currentSidDigest,
                    federatedLeaseProvenance: FEDERATED_LEASE_PROVENANCE,
                  },
                },
                expiresAt: parsedResponse.expiresAt,
                values,
              };
            const saved = renewal
              ? await operations.reconnectConnection?.(renewal.id, request, undefined, session.subject)
              : await operations.createConnection(request, undefined, session.subject);
            if (!saved) return false;
            succeeded = true;
            try {
              await operations.testConnection(
                saved.connection.id,
                undefined,
                session.subject,
              );
            } catch {
              // Keep the saved connection projection if verification transiently fails.
            }
            return true;
          } catch (error) {
            const timedOutFailure =
              abortedByTimeout || isAbortOrTimeoutError(error);
            cooldownMs = timedOutFailure
              ? FEDERATED_AUTO_CONNECT_TIMEOUT_COOLDOWN_MS
              : FEDERATED_AUTO_CONNECT_COOLDOWN_MS;
            logAutoConnectPresetFailure(
              preset.id,
              timedOutFailure ? "timeout" : "exception",
              timedOutFailure
                ? { timeoutMs }
                : { errorName: safeAutoConnectErrorName(error) },
            );
            return false;
          } finally {
            if (durableClaimHeld) {
              if (
                !succeeded &&
                cooldownMs !== undefined &&
                typeof store.markAutoConnectPresetCooldown === "function"
              ) {
                await store
                  .markAutoConnectPresetCooldown(
                    session.subject,
                    preset.id,
                    Date.now(),
                    cooldownMs,
                  )
                  .catch(() => undefined);
              } else if (typeof store.releaseAutoConnectPresetAttempt === "function") {
                await store
                  .releaseAutoConnectPresetAttempt(
                    session.subject,
                    preset.id,
                    claimId,
                  )
                  .catch(() => undefined);
              }
            }
            if (inflight.get(key) === task) {
              inflight.delete(key);
            }
          }
        })();
        inflight.set(key, task);
        return task;
      }),
    );
    return reverifiedPending || results.some(Boolean);
  } catch {
    return false;
  }
}
