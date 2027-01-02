import { installDisplayName } from "./install-names.ts";
import { installConfigSourceCoordinateMatches, normalizeInstallConfigSourceUrl } from "takosumi-contract/install-configs";
import { normalizeCompatibilityReportModulePath } from "takosumi-contract/capsules";
import { capsuleInstallConfigReAdoptionAuthoritySnapshot, readPendingRepositoryReAdoption, readPendingRepositoryReAdoptionReceipt } from "./install-config-re-adoptions.ts";
import { matchesCurrentRevision, revisionTargetIdentity } from "./install-config-re-adoption-context.ts";
import { sameGitName } from "./git-source-identity.ts";
import { evaluateSourceUrl } from "../../../../core/domains/sources/url-policy.ts";
import type { AppAccess, AppRole } from "takosumi-contract/app-access";
/**
 * Per-app reads for the installed-app page (TASK-0115):
 *
 * - `GET /api/v1/capsules/:id/app`: one server-computed view of an installed
 *   app — state, primary action, problems, every launchable screen, version
 *   and update facts, progress, newest lifecycle Run and uninstall terms.
 * - `GET /api/v1/capsules/:id/runs`: the app's own Runs, newest first, with a
 *   keyset cursor, so history no longer depends on a Workspace-wide window.
 *
 * The caller (`handleCapsules`) has already resolved the Capsule and enforced
 * app or legacy Workspace access. Every projection here is
 * value-free: no secret, credential, Output value or Interface input other
 * than the checked launch URL of an authorized screen.
 */
import {
  CAPSULE_APP_VIEW_KIND,
  type CapsuleAppConnectionStatus,
  type CapsuleAppIncompleteSection,
  type CapsuleAppLink,
  type CapsuleAppLinkHealth,
  type CapsuleAppLinks,
  type CapsuleAppRunSummary,
  type CapsuleAppScreen,
  type CapsuleAppScreenFailure,
  type CapsuleAppUninstall,
  type CapsuleAppVersion,
  type CapsuleAppView,
  type CapsuleAppResponse,
  type CapsuleAdoptedSourceRevision,
  type CapsuleStateSourceRevision,
} from "takosumi-contract/capsules";
import {
  isWorkspaceBindableOperatorConnection,
  type ProviderConnection,
} from "takosumi-contract/connections";
import { sameProviderSource } from "takosumi-contract/provider-env-rules";
import type { Capsule, InstallConfig } from "takosumi-contract/install-configs";
import type { CapsuleRequiredInterface, Interface, InterfaceLink } from "takosumi-contract/interfaces";
import type { Source, SourceSnapshot } from "takosumi-contract/sources";
import {
  CAPSULE_RUN_LIST_DEFAULT_LIMIT,
  CAPSULE_RUN_LIST_MAX_LIMIT,
  RUN_TYPES,
  assertRunExecutionEvidence,
  runApplyRequiresRecovery,
  runRequiresStateCheck,
  type ListRunsResponse,
  type Run,
  type RunType,
} from "takosumi-contract/runs";
import {
  hasCredentialQueryParams,
  installedReleaseRef,
  isCanonicalRepositoryDirectoryPath,
  isValidInterfaceName,
  parseInterfaceClients,
  parseInterfaceDisplay,
  TAKOSUMI_API_VERSION,
  type TrustedNativeClient,
  UI_SURFACE_INTERFACE_TYPE,
  UI_SURFACE_INTERFACE_VERSION,
  UI_SURFACE_OPEN_PERMISSION,
} from "takosumi-contract";
import { encodeCursor } from "takosumi-contract/pagination";
import type { ControlPlaneOperations } from "../control-operations.ts";
import { requireAccountsBearer } from "../account-session.ts";
import {
  gitRevisionPreparationStalled,
  type PreparingGitPlanCoordinator,
} from "../../../../core/domains/install-plans/store.ts";
import { errorJson, json, methodNotAllowed } from "../http-helpers.ts";
import {
  type ControlDispatchContext,
  controlPlaneUnavailable,
  publicRun,
} from "./shared.ts";
import { mayDecideInterfaceLinkRequests, requireAppAccess } from "./app-authorization.ts";
import {
  CAPSULE_APP_INSTALL_STALL_AFTER_MS,
  CAPSULE_APP_LIFECYCLE_RUN_TYPES,
  capsuleIsApplied,
  deriveCapsuleAppStatus,
  endedCurrentStateRetryPlanHint,
  isDefinitiveReadOnlyRunnerRejectedPlan,
  isDismissibleReadOnlyPlanFailure,
  liveCapsuleUninstall,
  reviewablePlan,
  type CapsuleAppConnectionIssue,
  type CapsuleAppDriftDetected,
  type CapsuleAppLatestRun,
} from "../../../../core/domains/capsules/app_view.ts";
import { linkedAppDisplay, safeImageUrl, text } from "./app-display.ts";

/** Screen candidate pages read for one app view (100 screens per page). */
const APP_SCREEN_PAGE_LIMIT = 5;
/** Snapshot pages read after the current version when looking for a newer one. */
const APP_SNAPSHOT_PAGE_LIMIT = 5;
/** The failure-list window; one Capsule generation has at most one entry. */
const APP_SCREEN_FAILURE_LIMIT = 100;
const RUN_TYPE_SET: ReadonlySet<string> = new Set(RUN_TYPES);

// --- runs ----------------------------------------------------------------------

export async function handleCapsuleRuns(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  method: string,
): Promise<Response> {
  if (method !== "GET") return methodNotAllowed("GET");
  const { operations, url } = ctx;
  if (typeof operations.listCapsuleRunsPage !== "function") {
    return controlPlaneUnavailable();
  }
  const rawLimit = url.searchParams.get("limit");
  let limit = CAPSULE_RUN_LIST_DEFAULT_LIMIT;
  if (rawLimit !== null && rawLimit !== "") {
    if (!/^\d+$/u.test(rawLimit) || Number(rawLimit) < 1) {
      return errorJson("invalid_request", "limit must be a positive integer", 400);
    }
    limit = Math.min(Number(rawLimit), CAPSULE_RUN_LIST_MAX_LIMIT);
  }
  const rawCursor = url.searchParams.get("cursor");
  const cursor = rawCursor === null || rawCursor === "" ? undefined : rawCursor;
  const planRunIds = url.searchParams.getAll("planRunId");
  if (planRunIds.length > 1 || planRunIds[0]?.trim() === "") {
    return errorJson("invalid_request", "planRunId must be a single non-empty Run ID", 400);
  }
  const planRunId = planRunIds[0];
  const rawTypes = url.searchParams.getAll("type");
  const types: RunType[] = [];
  for (const value of rawTypes) {
    if (!RUN_TYPE_SET.has(value)) {
      return errorJson("invalid_request", "type must be a Run type", 400);
    }
    if (!types.includes(value as RunType)) types.push(value as RunType);
  }
  const page = await operations.listCapsuleRunsPage.call(operations, capsule.id, {
    workspaceId: capsule.workspaceId,
    limit,
    ...(cursor !== undefined ? { cursor } : {}),
    ...(types.length > 0 ? { types } : {}),
    ...(planRunId !== undefined ? { planRunId } : {}),
  });
  return json({
    runs: await Promise.all(
      page.runs.map((run) => publicRun(operations, run, ctx.assertActive)),
    ),
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  } satisfies ListRunsResponse);
}

// --- app view ------------------------------------------------------------------

export async function handleCapsuleApp(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  method: string,
  viewerRole: AppRole | null,
  owner?: AppAccess,
): Promise<Response> {
  if (method !== "GET") return methodNotAllowed("GET");
  // The newest lifecycle Run decides the state; without the per-Capsule Run
  // seam the view cannot be computed honestly.
  if (typeof ctx.operations.listCapsuleRunsPage !== "function") {
    return controlPlaneUnavailable();
  }
  const app = { ...(await readCapsuleAppView(ctx, capsule, Date.now(), owner, viewerRole)), viewerRole };
  return json({ app } satisfies CapsuleAppResponse, 200, {
    "cache-control": "no-store",
  });
}

interface Optional<T> {
  readonly value?: T;
  readonly failed: boolean;
}

async function optional<T>(read: () => Promise<T>): Promise<Optional<T>> {
  try {
    return { value: await read(), failed: false };
  } catch {
    return { failed: true };
  }
}

/** Share repeated inventory reads within one response, never between viewers/requests. */
function appReadInventory(operations: ControlPlaneOperations, screenScope: "workspace" | "app") {
  function once<K, V>(read: (key: K) => Promise<V>) {
    const pending = new Map<K, Promise<V>>();
    return (key: K): Promise<V> => {
      let value = pending.get(key);
      if (!value) { value = read(key); pending.set(key, value); }
      return value;
    };
  }
  const connections = once((workspace: string) => operations.connections.listProviderConnections(workspace));
  const operatorConnections = once(async (_key: "all"): Promise<readonly ProviderConnection[]> => {
    const [stored, releaseOwned] = await Promise.all([
      typeof operations.listOperatorConnections === "function"
        ? operations.listOperatorConnections().then((page) => page.connections).catch(() => [] as readonly ProviderConnection[])
        : Promise.resolve([] as readonly ProviderConnection[]),
      typeof operations.connections.listReleaseOwnedBindableProviderConnections === "function"
        ? operations.connections.listReleaseOwnedBindableProviderConnections().catch(() => [] as readonly ProviderConnection[])
        : Promise.resolve([] as readonly ProviderConnection[]),
    ]);
    return [...stored, ...releaseOwned];
  });
  const workspaceOwner = once(async (workspaceId: string): Promise<string | undefined> => {
    if (typeof operations.workspaces?.getWorkspace !== "function") return undefined;
    try {
      return (await operations.workspaces.getWorkspace(workspaceId))?.ownerUserId;
    } catch {
      return undefined;
    }
  });
  const listAppScreenFailures = screenScope === "app" ? operations.listCapsuleInterfaceMaterializationFailures : undefined;
  const screenFailures = once((key: string) => listAppScreenFailures
    ? listAppScreenFailures.call(operations, key, { limit: APP_SCREEN_FAILURE_LIMIT })
    : operations.listInterfaceMaterializationFailures(key, { limit: APP_SCREEN_FAILURE_LIMIT }));
  return {
    connections,
    operatorConnections,
    workspaceOwner,
    screenFailures: (capsule: Pick<Capsule, "id" | "workspaceId">) =>
      screenFailures(listAppScreenFailures ? capsule.id : capsule.workspaceId),
    ownerConnections: once(async (owner: string) => {
      const result: Awaited<ReturnType<typeof connections>>[number][] = [];
      if (operations.accountResources) {
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          if (seen.size >= 100) throw new Error("owner connection page limit exceeded");
          const page = await operations.accountResources.listConnections(owner, { limit: 100, ...(cursor ? { cursor } : {}) });
          result.push(...page.items);
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor)) throw new Error("owner connection cursor repeated");
          if (cursor) seen.add(cursor);
        } while (cursor);
      } else {
        // Personal connections have no Workspace and require the owner index.
        result.push(...(await operations.connections.listOwnedConnections?.(owner) ?? []));
        for (const workspace of await operations.workspaces.listWorkspacesByOwner(owner)) {
          if (workspace.ownerUserId !== owner || workspace.archivedAt) continue;
          result.push(...await connections(workspace.id));
        }
      }
      return result.filter((connection) => (connection.scope === "personal" || connection.scope === "workspace") && connection.ownerAccountId === owner);
    }),
  };
}
type AppReadInventory = ReturnType<typeof appReadInventory>;

/** One page of launcher facts. No source, revision history or linked-app display reads. */
export async function readCapsuleAppSummaries(
  ctx: ControlDispatchContext,
  capsules: readonly Capsule[],
  now: number,
  preloadedConfigs?: ReadonlyMap<string, InstallConfig>,
) {
  return readCapsuleAppSummaryPage(ctx, capsules, now, preloadedConfigs, false);
}

/** The Store shows state before a separate authorized launcher read. Never
 * return a screen or action derived without that read. */
export async function readInstalledAppStates(
  ctx: ControlDispatchContext,
  capsules: readonly Capsule[],
  now: number,
  configs: ReadonlyMap<string, InstallConfig>,
) {
  const inventory = appReadInventory(ctx.operations, "workspace");
  const rows = await Promise.all(capsules.map(async (capsule) => {
    const value = configs.get(capsule.installConfigId);
    if (!value) return undefined;
    const { view } = await readAppOverview(ctx, capsule, now, Promise.resolve({ value, failed: false }),
      inventory, { projection: "installed" });
    return [capsule.id, view.state] as const;
  }));
  return new Map(rows.filter((row) => row !== undefined));
}

/** Home skips management inventory. Only a draft needs the discard safety check. */
export async function readCapsuleAppHomeSummaries(
  ctx: ControlDispatchContext,
  capsules: readonly Capsule[],
  now: number,
  preloadedConfigs?: ReadonlyMap<string, InstallConfig>,
  ownerCapsuleIds?: ReadonlySet<string>,
) {
  return readCapsuleAppSummaryPage(ctx, capsules, now, preloadedConfigs, true, ownerCapsuleIds);
}

async function readCapsuleAppSummaryPage(
  ctx: ControlDispatchContext,
  capsules: readonly Capsule[],
  now: number,
  preloadedConfigs: ReadonlyMap<string, InstallConfig> | undefined,
  homeProjection: boolean,
  ownerCapsuleIds?: ReadonlySet<string>,
) {
  const configs = ctx.operations.capsules;
  const inventory = appReadInventory(ctx.operations, "workspace");
  const batch = preloadedConfigs
    ? Promise.resolve({ value: preloadedConfigs, failed: false })
    : configs.getInstallConfigsByIds && capsules.length > 0
    ? optional(() =>
        getInstallConfigsByIdsChunked(
          configs.getInstallConfigsByIds!.bind(configs),
          capsules.map((app) => app.installConfigId),
        ),
      )
    : undefined;
  return await Promise.all(capsules.map(async (capsule) => {
    const config = batch
      ? batch.then((result) => ({ value: result.value?.get(capsule.installConfigId), failed: result.failed || !result.value?.has(capsule.installConfigId) }))
      : optional(() => configs.getInstallConfig(capsule.installConfigId));
    const { view } = await readAppOverview(ctx, capsule, now, config, inventory, homeProjection ? { projection: "home" } : undefined);
    return {
      capsuleId: view.capsuleId,
      name: view.name,
      ...(view.displayName ? { displayName: view.displayName } : {}),
      ...(view.iconUrl ? { iconUrl: view.iconUrl } : {}),
      applied: view.applied,
      state: view.state,
      primaryAction: view.primaryAction,
      screens: view.screens,
      ...(view.state === "needs_attention" && view.primaryAction === "none" &&
        view.problems.find((problem) => problem.severity === "error")?.code === "oidc_issuer_mismatch"
        ? { signInIssue: "issuer_changed" as const }
        : {}),
      ...(homeProjection && ownerCapsuleIds?.has(capsule.id) && view.applied &&
        view.state === "needs_attention" && view.primaryAction === "fix_connection" &&
        view.problems.some((problem) => problem.severity === "error" && (
          problem.code === "uninstall_failed" || problem.code === "uninstall_blocked" ||
          (problem.code === "run_failed" &&
            (problem.runType === "destroy_plan" || problem.runType === "destroy_apply") &&
            view.latestRun?.status === "failed" && view.latestRun.type === problem.runType &&
            view.latestRun.id === problem.runId)
        ))
        ? { removalIssue: "incomplete" as const }
        : {}),
      ...(view.incomplete ? { incomplete: view.incomplete } : {}),
    };
  }));
}

/** Keep SQL `IN (...)` parameter counts safely below Cloudflare D1's 100-param ceiling. */
const D1_INSTALL_CONFIG_IN_CHUNK_SIZE = 40;
/** Bound simultaneous per-app overview reads in live shell attention counts. */
const LIVE_ATTENTION_CONCURRENCY = 8;

async function getInstallConfigsByIdsChunked(
  getInstallConfigsByIds: NonNullable<ControlPlaneOperations["capsules"]["getInstallConfigsByIds"]>,
  ids: readonly string[],
): Promise<Map<string, InstallConfig>> {
  const unique = [...new Set(ids)];
  const map = new Map<string, InstallConfig>();
  for (let i = 0; i < unique.length; i += D1_INSTALL_CONFIG_IN_CHUNK_SIZE) {
    const chunk = await getInstallConfigsByIds(unique.slice(i, i + D1_INSTALL_CONFIG_IN_CHUNK_SIZE));
    for (const row of chunk) map.set(row.id, row);
  }
  return map;
}

function validIssuerSetting(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048 ||
    value !== value.trim() || /[\u0000-\u0020\u007f]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return value.startsWith("https://") && url.protocol === "https:" &&
      url.username === "" && url.password === "" &&
      url.search === "" && url.hash === "";
  } catch {
    return false;
  }
}

/**
 * Live shell badge counts derived from the caller's actual app states and
 * pending approvals (plan runs waiting approval + incoming interface link
 * requests), rather than guessing from historical Activity logs.
 */
export async function readCapsuleAppLiveAttentionCounts(
  ctx: ControlDispatchContext,
  capsules: readonly Capsule[],
  now: number,
): Promise<{ readonly needsAttentionApps: number; readonly pendingApprovals: number }> {
  if (capsules.length === 0) return { needsAttentionApps: 0, pendingApprovals: 0 };
  const configs = ctx.operations.capsules;
  const inventory = appReadInventory(ctx.operations, "workspace");
  const batch = configs.getInstallConfigsByIds
    ? optional(() =>
        getInstallConfigsByIdsChunked(
          configs.getInstallConfigsByIds!.bind(configs),
          capsules.map((app) => app.installConfigId),
        ),
      )
    : undefined;
  let needsAttentionApps = 0;
  let pendingApprovals = 0;
  for (let i = 0; i < capsules.length; i += LIVE_ATTENTION_CONCURRENCY) {
    const slice = capsules.slice(i, i + LIVE_ATTENTION_CONCURRENCY);
    await Promise.all(slice.map(async (capsule) => {
      const config = batch
        ? batch.then((result) => ({
            value: result.value?.get(capsule.installConfigId),
            failed: result.failed || !result.value?.has(capsule.installConfigId),
          }))
        : optional(() => configs.getInstallConfig(capsule.installConfigId));
      const { view } = await readAppOverview(ctx, capsule, now, config, inventory);
      if (view.applied && view.state === "needs_attention") needsAttentionApps += 1;
      pendingApprovals += view.problems.filter((problem) => problem.code === "interface_link_approval_pending").length;
      if (view.applied && view.latestRun?.status === "waiting_approval" && view.progress.review?.runId === view.latestRun.id) {
        pendingApprovals += 1;
      }
    }));
  }
  return { needsAttentionApps, pendingApprovals };
}

/** The app page adds version history and linked-app display to the same state facts. */
export async function readCapsuleAppView(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  now: number,
  owner?: AppAccess,
  viewerRole?: AppRole | null,
): Promise<CapsuleAppView> {
  const { operations } = ctx;
  const config = optional(() => operations.capsules.getInstallConfig(capsule.installConfigId));
  const [overview, source, adopted, installConfig] = await Promise.all([
    readAppOverview(ctx, capsule, now, config, appReadInventory(operations, "app"), {
      owner,
      includeDrift: true,
    }),
    capsule.status === "destroyed"
      ? Promise.resolve<Optional<Source>>({ failed: false })
      : optional(async () => (await operations.getSource(capsule.sourceId)).source),
    capsule.status !== "destroyed" && capsuleIsApplied(capsule) && capsule.currentStateVersionId
      ? optional(() => operations.getCapsuleAdoptedSourceRevision(capsule.id))
      : Promise.resolve<Optional<CapsuleStateSourceRevision | undefined>>({ failed: false }),
    config,
  ]);
  const incomplete = new Set(overview.view.incomplete);
  const { applied, latestRun, problems, uninstall } = overview.view;
  const readDestroyIds = operations.listCapsuleAppliedDestroyConnectionIds;
  const needsDestroyIds = applied && capsule.status !== "destroyed" && (
    problems.some((problem) => problem.code === "connection_unavailable") ||
    latestRun?.type === "destroy_plan" || latestRun?.type === "destroy_apply"
  );
  // Credentials needed to sign in or deploy do not affect a public Git
  // read. Leave the app problem and all mutation checks in place.
  const releaseReadable = overview.view.state === "installed" ||
    (overview.view.state === "needs_attention" && problems.length > 0 && problems.every(
      (problem) => problem.code === "oidc_issuer_mismatch" || problem.code === "connection_unavailable",
    ));
  const readInstallConfigPort = () => ctx.operations.capsules;
  const [version, displays, destroyIds] = await Promise.all([
    readVersion(operations, capsule, {
      source: source.value, adopted: adopted.value, installConfig: installConfig.value,
      allowPublicStableLookup: applied && (capsule.status === "active" || capsule.status === "stale") &&
        releaseReadable && !overview.view.progress.revisionPreparing &&
        !overview.view.progress.run && !overview.view.progress.review &&
        operations.canReadStableSourceTagWithoutRun?.() === true,
      onIncomplete: () => incomplete.add("version"),
    }),
    optional(async () => new Map(await Promise.all([...overview.linkedApps.values()].map(async (app) =>
      [app.id, await linkedAppDisplay(readInstallConfigPort, app)] as const)))),
    overview.destroyIds
      ? Promise.resolve(overview.destroyIds)
      : readDestroyIds && needsDestroyIds
        ? optional(() => readDestroyIds.call(operations, capsule, owner))
        : undefined,
  ]);
  if (source.failed || adopted.failed) incomplete.add("version");
  if (displays.failed) incomplete.add("links");
  const failedDestroy = latestRun?.type === "destroy_apply" && latestRun.status === "failed" &&
    latestRun.errorCode === "runtime_safety_mismatch" &&
    problems.some((problem) => (problem.code === "run_failed" || problem.code === "uninstall_failed") &&
      problem.runId === latestRun.id && problem.runType === "destroy_apply" &&
      problem.errorCode === "runtime_safety_mismatch") &&
    problems.every((problem) => problem.code === "connection_unavailable" ||
      problem.code === "oidc_issuer_mismatch" ||
      ((problem.code === "run_failed" || problem.code === "uninstall_failed") &&
        problem.runId === latestRun.id && problem.runType === "destroy_apply" &&
        problem.errorCode === "runtime_safety_mismatch"));
  const candidateDestroy = viewerRole === "owner" && owner?.ownerAccountId === ctx.session.subject &&
    ctx.session.credential === "session" && applied && capsule.status === "error" &&
    overview.view.state === "needs_attention" && failedDestroy &&
    !["scheduled", "destroying"].includes(capsule.uninstall?.phase ?? "") &&
    !overview.view.progress.run && !overview.view.progress.review &&
    !overview.view.progress.revisionPreparing && !overview.view.progress.installPlanId &&
    !overview.view.progress.revisionPlanId
    ? latestRun?.id : undefined;
  const detach = candidateDestroy && operations.capsules.canDetachUndispatchedDestroy
    ? await optional(() => operations.capsules.canDetachUndispatchedDestroy!(capsule, candidateDestroy))
    : undefined;
  const undispatchedDestroyRunId = detach?.value === true ? candidateDestroy : undefined;
  // A checkout directory can contain many modules. Only the owner of a
  // screenless app needs the configured subdirectory to identify it.
  const configuredModulePath = viewerRole === "owner" && applied &&
      overview.view.state === "installed" && overview.view.primaryAction === "view_resources" &&
      overview.view.screens.length === 0 && !incomplete.has("screens") && !incomplete.has("version") &&
      !version.savedReAdoption
    ? ownerModulePath(capsule, source.value, installConfig.value, version.current)
    : undefined;
  // Only the authorized owner detail read receives a login destination.
  const signInRecovery = viewerRole === "owner" && ctx.appSignInIssuer && capsule.status !== "destroyed"
    ? await readAppSignInRecovery(ctx, capsule, installConfig.value,
      capsule.status === "active" || capsule.status === "stale" ? overview.signIn : undefined)
    : undefined;
  const enrich = (link: CapsuleAppLink): CapsuleAppLink => ({
    ...link,
    ...(link.otherApp ? { otherApp: displays.value?.get(link.otherApp.capsuleId) ?? link.otherApp } : {}),
  });
  return {
    ...overview.view,
    ...(viewerRole === "owner" && applied && capsule.status !== "destroyed" &&
        installConfig.value?.id === capsule.installConfigId &&
        installConfig.value.workspaceId === capsule.workspaceId &&
        installConfig.value.moduleSecretNames?.length
      ? { hasModuleSecrets: true as const }
      : {}),
    ...(signInRecovery ? { signInRecovery } : {}),
    ...(configuredModulePath ? { configuredModulePath } : {}),
    links: { ...overview.view.links, uses: overview.view.links.uses.map(enrich), usedBy: overview.view.links.usedBy.map(enrich) },
    version,
    uninstall: {
      ...uninstall,
      ...(destroyIds ? destroyIds.value ?? { recoveryConnectionIds: [] } : {}),
      ...(undispatchedDestroyRunId ? { undispatchedDestroyRunId } : {}),
    },
    ...(incomplete.size ? { incomplete: [...incomplete].sort() } : {}),
  };
}

function ownerModulePath(
  capsule: Capsule, source: Source | undefined, config: InstallConfig | undefined,
  current: CapsuleAppVersion["current"],
): string | undefined {
  if (!current || !source || !config || source.id !== capsule.sourceId ||
    source.workspaceId !== capsule.workspaceId || config.id !== capsule.installConfigId ||
    config.workspaceId !== capsule.workspaceId || !isCanonicalRepositoryDirectoryPath(current.path)) return;
  if (config.sourceSelector &&
    !installConfigSourceCoordinateMatches(config.sourceSelector, { url: source.url, path: current.path })) return;
  const modulePath = config.modulePath ?? ".";
  if (!isCanonicalRepositoryDirectoryPath(modulePath)) return;
  const folder = [current.path, modulePath].filter(part => part !== ".").join("/");
  return isCanonicalRepositoryDirectoryPath(folder) && !/[\u0000-\u001f\u007f?#\u202a-\u202e\u2066-\u2069]/u.test(folder)
    ? folder : undefined;
}

async function readAppSignInRecovery(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  config: InstallConfig | undefined,
  inspected?: ManagedSignInCheck,
): Promise<CapsuleAppView["signInRecovery"]> {
  const issuer = ctx.appSignInIssuer;
  if (!issuer || !config) return undefined;
  const result = inspected ?? await appSignInMismatch(ctx, capsule, config, true);
  if (!result.declared || result.value === false) return undefined;
  // A first install that stopped partway has not registered sign-in yet. Its
  // own card already offers to continue, so nothing is wrong with sign-in.
  if (!result.failed && result.value === undefined && capsule.status === "error" &&
    capsule.currentStateGeneration <= 1 && !capsule.currentOutputId) return undefined;
  // Missing or unreadable registration is unverified, never evidence of drift.
  if (result.value !== true) return { status: "unverified" };
  const currentLoginOrigin = validIssuerSetting(issuer) ? new URL(issuer).origin : undefined;
  return { status: "mismatch", ...(currentLoginOrigin ? { currentLoginOrigin } : {}) };
}

type ManagedSignInCheck = Optional<boolean> & { readonly declared?: true };

/** Compare managed sign-in only after access was authorized. The registration
 * stays inside Accounts. An unreadable registration is never a migration cue. */
async function appSignInMismatch(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  config: InstallConfig | undefined,
  includeNotReady = false,
): Promise<ManagedSignInCheck> {
  const issuer = ctx.appSignInIssuer;
  const declarations = config?.installExperience?.projections;
  if (!issuer || !config || capsule.status === "destroyed" ||
    (!includeNotReady && capsule.status !== "active" && capsule.status !== "stale") ||
    (!config.runtimeBindingMaterialization?.oidcClient &&
      !declarations?.some((declaration) => declaration.kind === "oidc_client"))) {
    return { failed: false };
  }
  if (!validIssuerSetting(issuer)) return { failed: true, declared: true };
  const result = await optional(async () => {
    const registration = await ctx.store.findOidcClientForCapsule(capsule.id);
    if (!registration) return undefined;
    if (registration.capsuleId !== capsule.id || registration.namespacePath !== "identity.oidc" ||
      !validIssuerSetting(registration.issuerUrl)) throw new Error("Invalid app sign-in registration");
    return registration.issuerUrl !== issuer;
  });
  return { ...result, declared: true };
}

/** Required state facts are shared by Home and the app page; optional failures stay explicit. */
async function readAppOverview(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  now: number,
  config: Promise<Optional<InstallConfig>>,
  inventory: AppReadInventory,
  options?: { readonly owner?: AppAccess; readonly includeDrift?: boolean; readonly projection?: "home" | "installed" },
): Promise<{
  view: Omit<CapsuleAppView, "version">;
  signIn: ManagedSignInCheck;
  linkedApps: ReadonlyMap<string, Capsule>;
  destroyIds?: Optional<
    Awaited<
      ReturnType<
        NonNullable<ControlPlaneOperations["listCapsuleAppliedDestroyConnectionIds"]>
      >
    >
  >;
}> {
  const { operations } = ctx;
  const destroyed = capsule.status === "destroyed";
  const applied = capsuleIsApplied(capsule);
  const managed = applied && !destroyed;
  const incomplete = new Set<CapsuleAppIncompleteSection>();

  // Facts that decide the state are required: a failed read fails the request
  // instead of answering with a state the control plane did not establish.
  const [recordedRun, coordinator, rawConnectionIssues, admission, untouchedDraft] = destroyed
    ? [undefined, undefined, [], { schedule: false, cancel: false }, false] as const
    : await Promise.all([
        readLatestLifecycleRun(operations, capsule),
        // A coordinator row counts only until it creates its Plan Run (the
        // Run then says what is happening), a revision row only while its
        // base is the current state generation and InstallConfig (after
        // another change was applied, or settings rebound the Capsule, it can
        // only fail), and an install row only while the Capsule was never
        // applied.
        operations.gitInstallPlans.preparingCoordinatorForCapsule(
          capsule.id,
          capsule.workspaceId,
          {
            includeInstall: !applied,
            currentStateGeneration: capsule.currentStateGeneration,
            currentInstallConfigId: capsule.installConfigId,
          },
        ),
        readConnectionIssues(operations, capsule, inventory, now),
        options?.projection && applied
          ? Promise.resolve<UninstallAdmission>({ schedule: false, cancel: false })
          : readUninstallAdmission(operations, capsule, applied),
        !applied && capsule.status === "pending"
          ? isUntouchedUnappliedDraft(operations, capsule)
          : Promise.resolve(false),
      ]);
  const latestRun = await withoutSettledSafetyRefusal(operations, capsule, recordedRun);
  const readDestroyIds = operations.listCapsuleAppliedDestroyConnectionIds;
  const destroyIds = rawConnectionIssues.length > 0 && applied && !destroyed && readDestroyIds
    ? await optional(() => readDestroyIds.call(operations, capsule, options?.owner))
    : undefined;
  const requiredConnectionIds = destroyIds?.value?.requiredConnectionIds;
  const requiredSet = requiredConnectionIds ? new Set(requiredConnectionIds) : undefined;
  const connectionIssues: readonly CapsuleAppConnectionIssue[] = requiredSet
    ? rawConnectionIssues.map((issue) => ({
        ...issue,
        required: issue.connectionId !== undefined && requiredSet.has(issue.connectionId),
      }))
    : rawConnectionIssues;
  const preparation = coordinatorPreparation(coordinator, ctx.session.subject, now);
  const revisionPreparing = preparation.preparing;

  const [installConfig, signIn, screens, screenFailure, dismissedPlan, driftDetected] = await Promise.all([
    config,
    managed && ctx.appSignInIssuer
      ? config.then(({ value }) => appSignInMismatch(ctx, capsule, value))
      : Promise.resolve<Optional<boolean>>({ failed: false }),
    managed && options?.projection !== "installed" &&
      (capsule.status === "active" || capsule.status === "stale")
      ? optional(() => readScreens(ctx, capsule))
      : Promise.resolve<Optional<readonly CapsuleAppScreen[]>>({
          value: [],
          failed: false,
        }),
    managed
      ? optional(() => readScreenFailure(inventory, capsule))
      : Promise.resolve<Optional<ScreenFailureRead>>({
          value: { complete: true },
          failed: false,
        }),
    isDismissibleReadOnlyPlanFailure(capsule, latestRun) && ctx.store.getDismissedCapsulePlan
      ? optional(() => ctx.store.getDismissedCapsulePlan!(capsule.id))
      : Promise.resolve<Optional<{ readonly runId: string } | undefined>>({
          value: undefined,
          failed: false,
        }),
    options?.includeDrift && managed && (capsule.status === "active" || capsule.status === "stale")
      ? optional(() => readDriftDetected(operations, capsule, latestRun))
      : Promise.resolve<Optional<CapsuleAppDriftDetected | undefined>>({
          value: undefined,
          failed: false,
        }),
  ]);
  const revisionHint = options?.projection
    ? { value: undefined, failed: false }
    : await optional(() => readFailedRevisionPlanHint(ctx, capsule, latestRun));
  if (revisionHint.failed) incomplete.add("version");
  // A cancelled recovery Plan can still refer to a failed Apply. This affects
  // Store state even though the inventory never includes the review itself.
  const currentStateFailedApply = options?.projection !== "home" && latestRun &&
    endedCurrentStateRetryPlanHint(capsule, latestRun)
    ? await optional(() => readCurrentStateFailedApply(operations, capsule, latestRun))
    : { value: undefined, failed: false };
  if (currentStateFailedApply.failed) incomplete.add("version");
  if (installConfig.failed) incomplete.add("display");
  if (screens.failed) incomplete.add("screens");
  if (screenFailure.failed || screenFailure.value?.complete === false) {
    incomplete.add("screen_problems");
  }
  if (signIn.failed) incomplete.add("identity");
  const links = options?.projection
    ? installConfig.value
      ? await optional(() => readAppLinks(ctx, capsule, installConfig.value?.requiredInterfaces ?? [], { homeProjection: true }))
      : { failed: true } as const
    : installConfig.failed
    ? { failed: true } as const
    : await optional(() => readAppLinks(ctx, capsule, installConfig.value?.requiredInterfaces ?? []));
  if (links.failed) incomplete.add("links");
  const linkView: CapsuleAppLinks = links.value?.links ?? { uses: [], usedBy: [] };

  const screenList = screens.value ?? [];
  const failure = screenFailure.value?.failure;
  // The scheduled finalizer owns this Plan. Keep it in Run history without
  // presenting it as an owner review that would hide uninstall recovery.
  const finalizerPlan = capsule.status === "uninstalled" && latestRun?.type === "destroy_plan" &&
    latestRun.id === capsule.uninstall?.destroyPlanRunId;
  const unappliedRuntime = !applied && "unappliedRuntime" in admission ? admission.unappliedRuntime : undefined;
  const review = finalizerPlan || unappliedRuntime ? undefined : reviewablePlan(latestRun, applied);
  const guard = latestRun?.applyExpected;
  const changedReviewBase = review?.type === "plan" && guard?.planId === review.id &&
    guard.capsuleId === capsule.id && guard.currentStateVersionId !== undefined &&
    guard.currentStateVersionId !== (capsule.currentStateVersionId ?? null);
  const configForReview = installConfig.value;
  const supersededReview = changedReviewBase || (review?.type === "plan" &&
    configForReview?.internal?.reAdoption?.capsuleId === capsule.id &&
    (await optional(async () => {
      const [{ planRun }, epoch] = await Promise.all([
        operations.getPlanRun(review.id),
        operations.capsules.getCapsuleExecutionAuthorityEpoch(capsule.id),
      ]);
      if (planRun.capsuleId !== capsule.id) return false;
      // Core treats a missing epoch on historical Plans as epoch 1.
      if ((planRun.capsuleExecutionAuthorityEpoch ?? 1) < epoch) return true;
      if (planRun.operation !== "update" || planRun.origin?.kind === "rollback") return false;
      const pending = await readPendingRepositoryReAdoptionReceipt(operations, capsule, configForReview);
      return pending !== undefined && pending.sourceSnapshotId !== planRun.sourceSnapshotId;
    })).value === true);
  const currentStateReview = !supersededReview && review?.type === "plan" &&
    latestRun?.origin?.kind === "rollback" && capsule.currentStateVersionId &&
    latestRun.origin.stateVersionId === capsule.currentStateVersionId &&
    latestRun.baseStateGeneration === capsule.currentStateGeneration &&
    guard?.planId === review.id && guard.capsuleId === capsule.id &&
    guard.currentStateVersionId === capsule.currentStateVersionId;
  const derived = deriveCapsuleAppStatus({
    capsule,
    ...(currentStateReview ? { currentStateReviewRunId: review.id } : {}),
    ...(unappliedRuntime ? { unappliedRuntime } : {}),
    ...(latestRun && !supersededReview ? { latestRun } : {}),
    ...(currentStateFailedApply.value ? { currentStateFailedApply: currentStateFailedApply.value } : {}),
    revisionPreparing,
    connectionIssues,
    ...(signIn.value ? { oidcIssuerMismatch: true } : {}),
    ...(links.failed ? {} : {
      interfaceLinks: linkView.uses,
      interfaceLinkRequests: linkView.usedBy.filter((link) => link.state === "pending_approval" && link.canApprove === true),
    }),
    ...(failure ? { screenFailure: failure } : {}),
    ...(screens.failed ? {} : { screenCount: screenList.length }),
    ...(dismissedPlan.value?.runId ? { dismissedPlanRunId: dismissedPlan.value.runId } : {}),
    ...(untouchedDraft ? { untouchedDraft: true } : {}),
    ...(driftDetected.value ? { driftDetected: driftDetected.value } : {}),
    uninstallCancellable: admission.cancel,
    now,
  });
  const inFlightRun = latestRun &&
      (latestRun.status === "queued" || latestRun.status === "running")
    ? latestRun
    : undefined;
  const display = installConfig.value?.store;
  const iconUrl = safeImageUrl(display?.iconUrl);
  const displayName = installDisplayName(
    capsule.name,
    installConfig.value,
    undefined,
    screenList.map((screen) => screen.title),
  );

  const view: Omit<CapsuleAppView, "version"> = {
    kind: CAPSULE_APP_VIEW_KIND,
    capsuleId: capsule.id,
    workspaceId: capsule.workspaceId,
    projectId: capsule.projectId,
    name: capsule.name,
    environment: capsule.environment,
    ...(displayName ? { displayName } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    status: capsule.status,
    applied,
    state: derived.state,
    primaryAction: derived.primaryAction,
    problems: derived.problems,
    screens: screenList,
    links: linkView,
    progress: {
      revisionPreparing: !destroyed && revisionPreparing,
      ...(preparation.installPlanId ? { installPlanId: preparation.installPlanId } : {}),
      ...(preparation.installPlanAwaitingInput
        ? { installPlanAwaitingInput: preparation.installPlanAwaitingInput }
        : {}),
      ...(preparation.revisionPlanId ? { revisionPlanId: preparation.revisionPlanId } : {}),
      ...(inFlightRun ? { run: runSummary(inFlightRun) } : {}),
      ...(review && !supersededReview ? { review: { runId: review.id, runType: review.type } } : {}),
    },
    ...(latestRun ? { latestRun: { ...runSummary(latestRun), ...(revisionHint.value ? { revisionPlanId: revisionHint.value } : {}) } } : {}),
    uninstall: uninstallTerms(operations, capsule, {
      applied,
      requiresStateCheck: !!unappliedRuntime || runRequiresStateCheck(latestRun) || derived.problems.some(runRequiresStateCheck),
      admission,
      usedBy: linkView.usedBy,
      ...(latestRun ? { latestRun } : {}),
    }),
    ...(incomplete.size > 0 ? { incomplete: [...incomplete].sort() } : {}),
    observedAt: new Date(now).toISOString(),
  };
  return {
    view,
    signIn,
    linkedApps: links.value?.apps ?? new Map(),
    ...(destroyIds ? { destroyIds } : {}),
  };
}

// --- app links -----------------------------------------------------------------

async function readAppLinks(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  requirements: readonly CapsuleRequiredInterface[],
  options?: { readonly homeProjection?: boolean },
): Promise<{ links: CapsuleAppLinks; apps: ReadonlyMap<string, Capsule> }> {
  if (options?.homeProjection && requirements.length === 0) {
    return { links: { uses: [], usedBy: [] }, apps: new Map() };
  }
  const service = ctx.operations.interfaces;
  if (!service) {
    if (requirements.length > 0) throw new Error("Interface service is unavailable");
    return { links: { uses: [], usedBy: [] }, apps: new Map() };
  }
  const homeProjection = options?.homeProjection === true;
  if (!service.listCapsuleInterfaceLinks || !service.get ||
    (!homeProjection && !service.listProviderCapsuleInterfaceLinks)) throw new Error("Interface link reads are unavailable");
  const listOutgoing = service.listCapsuleInterfaceLinks.bind(service);
  const listIncoming = service.listProviderCapsuleInterfaceLinks?.bind(service);
  const getInterface = service.get.bind(service);
  const [outgoing, incoming, offerUnavailable] = await Promise.all([
    listOutgoing(capsule.id),
    homeProjection ? Promise.resolve([]) : listIncoming!(capsule.id),
    homeProjection ? undefined : service.capsuleOfferUnavailable?.(capsule.workspaceId, capsule.id),
  ]);
  const latest = new Map<string, InterfaceLink>();
  for (const link of outgoing) {
    if (link.consumerCapsuleId !== capsule.id) continue;
    const previous = latest.get(link.requirementKey);
    if (!previous || link.generation > previous.generation) latest.set(link.requirementKey, link);
  }
  const currentIncoming = incoming.filter((link) =>
    link.providerCapsuleId === capsule.id &&
    (link.state === "active" || link.state === "pending_approval")
  );
  const ids = [...new Set([
    ...[...latest.values()].map((link) => link.providerCapsuleId),
    ...(!homeProjection ? currentIncoming.map((link) => link.consumerCapsuleId) : []),
    capsule.id,
  ])];
  const apps = await ctx.operations.capsules.getCapsulesByIds(ids);
  const byId = new Map(apps.map((app) => [app.id, app]));
  byId.set(capsule.id, capsule);
  const management = new Map<string, Promise<boolean>>();
  const providerInterfaces = new Map<string, Promise<Interface | undefined>>();
  // Home reads only dependency health and never projects management affordances.
  const writeBearer = ctx.session.uninstallRequester?.grant
    && !homeProjection
    ? await requireAccountsBearer({ request: ctx.request, store: ctx.store, scope: "write", operations: async () => ctx.operations, recheck: true })
    : undefined;
  const mayWrite = writeBearer === undefined ||
    (writeBearer.ok && writeBearer.auth.subject === ctx.session.subject &&
      writeBearer.auth.workspaceId === ctx.session.workspaceId &&
      JSON.stringify(writeBearer.auth.uninstallRequester.grant) ===
        JSON.stringify(ctx.session.uninstallRequester?.grant));
  // Same per-app decision as the Interface link routes, one read per app.
  const mayManage = (app: Capsule): Promise<boolean> => {
    if (!mayWrite) return Promise.resolve(false);
    let result = management.get(app.id);
    if (!result) {
      result = requireAppAccess({
        operations: ctx.operations,
        store: ctx.store,
        session: { ...ctx.session, requiredAccess: "write" },
        workspaceId: app.workspaceId,
        capsuleId: app.id,
        capsule: app,
        action: "change_interface_link",
      }).then((decision) => decision.ok);
      management.set(app.id, result);
    }
    return result;
  };
  let decisionCredential: Promise<boolean> | undefined;
  const mayDecide = (): Promise<boolean> => decisionCredential ??= mayDecideInterfaceLinkRequests({
    operations: ctx.operations,
    session: ctx.session,
    providerCapsuleId: capsule.id,
  });
  const acceptsLinks = (app: Capsule): boolean =>
    (app.status === "active" || app.status === "stale") &&
    (!app.uninstall || app.uninstall.phase === "cancelled");
  const providerInterface = (id: string): Promise<Interface | undefined> => {
    let result = providerInterfaces.get(id);
    if (!result) {
      result = getInterface(id).catch((error: unknown) => {
        if (asRecord(error)?.code === "not_found") return undefined;
        throw error;
      });
      providerInterfaces.set(id, result);
    }
    return result;
  };
  const project = async (
    link: InterfaceLink | undefined,
    requirement: CapsuleRequiredInterface,
    direction: "uses" | "usedBy",
  ): Promise<CapsuleAppLink> => {
    const provider = link ? byId.get(link.providerCapsuleId) : undefined;
    const consumer = link ? byId.get(link.consumerCapsuleId) : capsule;
    const otherApp = direction === "uses" ? provider : consumer;
    const iface = link && provider && provider.status !== "destroyed"
      ? await providerInterface(link.providerInterfaceId)
      : undefined;
    const health = linkHealth(link, provider, iface, requirement);
    const canManage = homeProjection ? false : await mayManage(capsule) ||
      (otherApp !== undefined && await mayManage(otherApp));
    // This app is the provider of a usedBy row: its owner or a member decides,
    // never an installed app's own token, and only while both apps accept links.
    const canApprove = direction === "usedBy" && link?.state === "pending_approval"
      ? acceptsLinks(capsule) && consumer !== undefined && acceptsLinks(consumer) && await mayDecide() && await mayManage(capsule)
      : undefined;
    return {
      ...(link ? {
        linkId: link.id,
        providerCapsuleId: link.providerCapsuleId,
        providerInterfaceId: link.providerInterfaceId,
      } : {}),
      requirementKey: requirement.key,
      consumerCapsuleId: link?.consumerCapsuleId ?? capsule.id,
      interfaceType: requirement.interface.type,
      interfaceVersion: requirement.interface.version,
      permissions: [...requirement.permissions],
      state: link?.state ?? "unset",
      generation: link?.generation ?? 0,
      health,
      ...(otherApp ? { otherApp: { capsuleId: otherApp.id, name: otherApp.name } } : {}),
      canManage,
      ...(canApprove !== undefined ? { canApprove } : {}),
    };
  };
  const [uses, usedBy] = await Promise.all([
    Promise.all(requirements.map((requirement) => project(latest.get(requirement.key), requirement, "uses"))),
    homeProjection ? Promise.resolve([]) : Promise.all(currentIncoming.map((link) => project(link, {
      key: link.requirementKey,
      interface: link.interface,
      permissions: link.requestedPermissions,
      delivery: { type: link.deliveryType },
    }, "usedBy"))),
  ]);
  const sort = (left: CapsuleAppLink, right: CapsuleAppLink): number =>
    left.consumerCapsuleId.localeCompare(right.consumerCapsuleId) ||
    left.requirementKey.localeCompare(right.requirementKey);
  const visibleIds = new Set([...uses, ...usedBy].flatMap((link) => link.otherApp ? [link.otherApp.capsuleId] : []));
  return { links: {
    uses: uses.sort(sort), usedBy: usedBy.sort(sort), ...(offerUnavailable ? { offerUnavailable } : {}),
  }, apps: new Map(apps.filter((app) => visibleIds.has(app.id)).map((app) => [app.id, app])) };
}

function linkHealth(
  link: InterfaceLink | undefined,
  provider: Capsule | undefined,
  iface: Interface | undefined,
  requirement: CapsuleRequiredInterface,
): CapsuleAppLinkHealth {
  if (!link) return "provider_not_ready";
  if (!provider || provider.status === "destroyed" || !iface || iface.status.phase === "Retired") {
    return "provider_removed";
  }
  if (provider.status === "uninstalled") return "provider_uninstall_scheduled";
  if (
    !capsuleIsApplied(provider) ||
    (provider.status !== "active" && provider.status !== "stale") ||
    iface.metadata.ownerRef.kind !== "Capsule" ||
    iface.metadata.ownerRef.id !== provider.id ||
    iface.metadata.workspaceId !== provider.workspaceId ||
    iface.status.phase !== "Resolved" ||
    iface.status.observedGeneration !== iface.metadata.generation ||
    iface.status.resolvedRevision < 1 ||
    iface.spec.type !== requirement.interface.type ||
    iface.spec.version !== requirement.interface.version ||
    link.interface.type !== requirement.interface.type ||
    link.interface.version !== requirement.interface.version ||
    link.deliveryType !== requirement.delivery.type
  ) return "provider_not_ready";
  if (!requirement.permissions.every((permission) =>
    link.requestedPermissions.includes(permission) && link.approvedPermissions.includes(permission)
  )) return "reapproval_required";
  return "ok";
}

/**
 * What the coordinator still preparing this app means for it:
 *
 * - An install attempt waiting for its creator's answer holds the app (only
 *   the creator answers it); the view says whether that is the caller.
 * - Any other install attempt holds it until it stops moving for the stall
 *   window; after that `continue_install` advances it through its own
 *   reconciliation (`installPlanId`). (An attempt bound to a Capsule never
 *   expires.)
 * - A revision row holds the app until it stops moving. Its starter can
 *   continue it immediately; once stalled, the app reads as it is and any
 *   authorized app manager can continue it. A row pinned to an older
 *   state generation or InstallConfig never reaches here.
 */
export function coordinatorPreparation(
  coordinator: PreparingGitPlanCoordinator | undefined,
  viewer: string,
  now: number,
): {
  readonly preparing: boolean;
  readonly installPlanId?: string;
  readonly installPlanAwaitingInput?: "viewer" | "other";
  readonly revisionPlanId?: string;
} {
  if (!coordinator) return { preparing: false };
  if (coordinator.operation === "revision") {
    const preparing = !gitRevisionPreparationStalled(coordinator, now);
    return {
      preparing,
      ...(!preparing || coordinator.actorSubject === viewer
        ? { revisionPlanId: coordinator.id }
        : {}),
    };
  }
  const idleMs = now - Date.parse(coordinator.updatedAt);
  if (coordinator.phase === "awaiting_input") {
    return {
      preparing: true,
      installPlanId: coordinator.id,
      installPlanAwaitingInput: coordinator.actorSubject === viewer ? "viewer" : "other",
    };
  }
  return {
    preparing: idleMs < CAPSULE_APP_INSTALL_STALL_AFTER_MS,
    installPlanId: coordinator.id,
  };
}

/**
 * True only for untouched unapplied drafts: never applied, still `pending`,
 * and ZERO mutation runs (`apply` / `destroy_apply` / `restore`) ever started
 * (which also guarantees `runtimeSafety === undefined`).
 */
export async function isUntouchedUnappliedDraft(
  operations: ControlPlaneOperations,
  capsule: Pick<Capsule, "id" | "workspaceId" | "status" | "currentStateVersionId" | "currentStateGeneration">,
): Promise<boolean> {
  if (capsuleIsApplied(capsule) || capsule.status !== "pending") return false;
  if (typeof operations.listCapsuleRunsPage !== "function") return false;
  const page = await operations.listCapsuleRunsPage.call(operations, capsule.id, {
    workspaceId: capsule.workspaceId,
    limit: 1,
    types: ["apply", "destroy_apply", "restore"],
  });
  return page.runs.length === 0;
}

async function readDriftDetected(
  operations: ControlPlaneOperations,
  capsule: Capsule,
  latestRun: CapsuleAppLatestRun | undefined,
): Promise<CapsuleAppDriftDetected | undefined> {
  if (typeof operations.listCapsuleRunsPage !== "function") return undefined;
  const page = await operations.listCapsuleRunsPage.call(operations, capsule.id, {
    workspaceId: capsule.workspaceId,
    limit: 1,
    types: ["drift_check"],
  });
  const driftRun = page.runs[0];
  if (!driftRun || driftRun.status !== "succeeded" || !driftRun.summary) return undefined;
  const add = driftRun.summary.add ?? 0;
  const change = driftRun.summary.change ?? 0;
  const destroy = driftRun.summary.destroy ?? 0;
  if (add + change + destroy <= 0) return undefined;
  const driftAt = Date.parse(driftRun.finishedAt ?? driftRun.createdAt);
  if (
    latestRun &&
    (latestRun.type === "apply" || latestRun.type === "restore") &&
    latestRun.status === "succeeded"
  ) {
    const latestAt = Date.parse(latestRun.finishedAt ?? latestRun.createdAt);
    if (Number.isFinite(latestAt) && Number.isFinite(driftAt) && latestAt >= driftAt) {
      return undefined;
    }
  }
  if (typeof operations.getPlanRun === "function" && capsule.currentStateVersionId !== undefined) {
    try {
      const { planRun } = await operations.getPlanRun(driftRun.id);
      if (
        planRun.capsuleId === capsule.id &&
        planRun.capsuleCurrentStateVersionId !== undefined &&
        planRun.capsuleCurrentStateVersionId !== capsule.currentStateVersionId
      ) {
        return undefined;
      }
    } catch {
      // Keep drift visibility if plan detail lookup fails.
    }
  }
  return { runId: driftRun.id, summary: { add, change, destroy } };
}

/** A safety refusal sent nothing itself; it reports doubt left by an earlier
 * Run. Once that doubt is settled as safe, it is an ordinary failure that the
 * owner can retry. An unavailable or unsafe reading keeps the stop. */
async function withoutSettledSafetyRefusal<R extends CapsuleAppLatestRun>(
  operations: ControlPlaneOperations, capsule: Capsule, run: R | undefined,
): Promise<R | undefined> {
  if (run?.status !== "failed" || run.errorCode !== "runtime_safety_mismatch" ||
    (capsule.status !== "active" && capsule.status !== "stale") ||
    !operations.capsules.runtimeSafetyConfirmed) return run;
  const safe = await optional(() => operations.capsules.runtimeSafetyConfirmed!(capsule.id));
  if (safe.value !== true) return run;
  const { errorCode: _settled, ...rest } = run;
  return rest as R;
}

async function readLatestLifecycleRun(
  operations: ControlPlaneOperations,
  capsule: Capsule,
): Promise<(CapsuleAppLatestRun & Pick<Run, "origin" | "applyExpected" | "baseStateGeneration">) | undefined> {
  if (typeof operations.listCapsuleRunsPage !== "function") {
    throw new Error("the Capsule Run listing is not wired on this host");
  }
  const page = await operations.listCapsuleRunsPage.call(operations, capsule.id, {
    workspaceId: capsule.workspaceId,
    limit: 1,
    types: CAPSULE_APP_LIFECYCLE_RUN_TYPES,
  });
  const run = page.runs[0];
  if (!run) return undefined;
  return {
    ...runSummary(run),
    ...(run.origin ? { origin: run.origin } : {}),
    ...(run.planRunId ? { planRunId: run.planRunId } : {}),
    ...(run.policyStatus ? { policyStatus: run.policyStatus } : {}),
    ...(run.summary ? { summary: run.summary } : {}),
    ...(run.applyExpected ? { applyExpected: run.applyExpected } : {}),
    ...(run.baseStateGeneration !== undefined ? { baseStateGeneration: run.baseStateGeneration } : {}),
  };
}

/** A settled read-only recovery Plan cannot erase the failed Apply that wrote the partial State. */
async function readCurrentStateFailedApply(
  operations: ControlPlaneOperations,
  capsule: Capsule,
  latest: CapsuleAppLatestRun,
): Promise<CapsuleAppLatestRun | undefined> {
  const stateId = capsule.currentStateVersionId;
  if (!stateId || !endedCurrentStateRetryPlanHint(capsule, latest)) return;
  const [{ stateVersion: state }, { planRun: retry }] = await Promise.all([
    operations.getStateVersion(stateId), operations.getPlanRun(latest.id),
  ]);
  if (state.id !== stateId || state.capsuleId !== capsule.id ||
    state.workspaceId !== capsule.workspaceId || state.environment !== capsule.environment ||
    state.generation !== 1 || !state.createdByRunId ||
    retry.id !== latest.id || retry.workspaceId !== capsule.workspaceId ||
    retry.capsuleId !== capsule.id || retry.status !== latest.status ||
    retry.operation !== "update" || retry.origin?.kind !== "rollback" ||
    retry.origin.stateVersionId !== stateId || retry.baseStateGeneration !== 1 ||
    retry.capsuleCurrentStateVersionId !== stateId || retry.appliedApplyRunId !== undefined ||
    retry.autoApplyRequested === true ||
    typeof retry.finishedAt !== "number" ||
    new Date(retry.finishedAt).toISOString() !== latest.finishedAt ||
    !(retry.status === "cancelled"
      ? retry.auditEvents.some((event) => event.type === "plan.cancelled" &&
        event.at === retry.finishedAt && event.id === `${retry.id}:plan.cancelled:${event.at}`)
      : isDefinitiveReadOnlyRunnerRejectedPlan(retry))) return;
  const original = await operations.getRun(state.createdByRunId);
  if (original.id !== state.createdByRunId || original.type !== "apply" ||
    original.status !== "failed" || original.workspaceId !== state.workspaceId ||
    original.capsuleId !== capsule.id || !original.planRunId ||
    !original.sourceSnapshotId || !original.compatibilityReportId ||
    original.compatibilityReportId !== capsule.compatibilityReportId ||
    runApplyRequiresRecovery(original)) return;
  let evidence: ReturnType<typeof assertRunExecutionEvidence>;
  try {
    evidence = assertRunExecutionEvidence(original.executionEvidence);
  } catch {
    return;
  }
  if (evidence.runId !== original.id || evidence.planRunId !== original.planRunId ||
    evidence.action !== "apply" || evidence.outcome !== "provider_failed_state_persisted" ||
    evidence.commit.stateVersionId !== stateId || evidence.receipt.operationId !== original.id) return;
  const { planRun: first } = await operations.getPlanRun(original.planRunId);
  if (first.id !== original.planRunId || first.operation !== "create" ||
    first.status !== "succeeded" || first.baseStateGeneration !== 0 ||
    first.capsuleCurrentStateVersionId != null || first.appliedApplyRunId !== original.id ||
    first.workspaceId !== state.workspaceId || first.capsuleId !== capsule.id ||
    first.sourceSnapshotId !== original.sourceSnapshotId ||
    first.compatibilityReportId !== original.compatibilityReportId ||
    first.planDigest !== evidence.plan.digest ||
    first.planArtifact?.digest !== evidence.plan.artifactDigest ||
    evidence.authority.runnerProfileId !== first.runnerProfileId ||
    retry.sourceSnapshotId !== first.sourceSnapshotId ||
    retry.compatibilityReportId !== first.compatibilityReportId ||
    retry.runnerProfileId !== first.runnerProfileId) return;
  return runSummary(original);
}

/** An optional locator is evidence about this exact failed Plan, never authority. */
async function readFailedRevisionPlanHint(
  ctx: ControlDispatchContext,
  capturedCapsule: Capsule,
  run: (CapsuleAppLatestRun & Pick<Run, "origin">) | undefined,
): Promise<string | undefined> {
  if (run?.type !== "plan" || run.status !== "failed" || run.origin?.kind !== "revision") return undefined;
  const { operations } = ctx;
  const lookup = operations.gitInstallPlans.revisionForPlanRun;
  if (!lookup) throw new Error("Exact revision Plan lookup is unavailable");
  const candidate = await lookup.call(operations.gitInstallPlans, capturedCapsule.id, capturedCapsule.workspaceId, run.id);
  if (!candidate?.sourceSnapshotId || candidate.phase === "discarded") return undefined;
  const [authority, canonical, snapshot, sourceResponse] = await Promise.all([
    capsuleInstallConfigReAdoptionAuthoritySnapshot(operations, capturedCapsule.id),
    operations.getPlanRun(run.id),
    operations.getSourceSnapshot(candidate.sourceSnapshotId),
    operations.getSource(capturedCapsule.sourceId),
  ]);
  const capsule = authority.capsule;
  const plan = canonical.planRun;
  const source = sourceResponse.source;
  if (capsule.workspaceId !== capturedCapsule.workspaceId || capsule.sourceId !== capturedCapsule.sourceId ||
    capsule.installConfigId !== capturedCapsule.installConfigId || capsule.status !== capturedCapsule.status ||
    capsule.currentStateGeneration !== capturedCapsule.currentStateGeneration ||
    capsule.currentStateVersionId !== capturedCapsule.currentStateVersionId ||
    !matchesCurrentRevision(candidate, capsule, authority.installConfigDigest) ||
    candidate.planRunId !== plan.id || plan.id !== run.id || plan.status !== "failed" ||
    plan.workspaceId !== capsule.workspaceId || plan.capsuleId !== capsule.id ||
    plan.sourceSnapshotId !== candidate.sourceSnapshotId || plan.origin?.kind !== "revision" ||
    !sameGitName(plan.origin.ref, candidate.revision!.targetRef) ||
    plan.capsuleCurrentStateVersionId !== (capsule.currentStateVersionId ?? null) ||
    plan.capsuleExecutionAuthorityEpoch !== authority.executionAuthorityEpoch ||
    snapshot.id !== candidate.sourceSnapshotId || snapshot.sourceId !== capsule.sourceId || snapshot.workspaceId !== capsule.workspaceId ||
    source.id !== capsule.sourceId || source.workspaceId !== capsule.workspaceId || source.status !== "active" ||
    normalizeInstallConfigSourceUrl(snapshot.url) !== normalizeInstallConfigSourceUrl(source.url) ||
    normalizeInstallConfigSourceUrl(candidate.source.url) !== normalizeInstallConfigSourceUrl(source.url) ||
    snapshot.path !== candidate.source.path || !sameGitName(snapshot.ref, candidate.revision!.targetRef) ||
    plan.source.kind !== "git" || typeof plan.source.commit !== "string" || !sameGitName(plan.source.commit, snapshot.resolvedCommit) ||
    normalizeInstallConfigSourceUrl(plan.source.url) !== normalizeInstallConfigSourceUrl(source.url) ||
    normalizeCompatibilityReportModulePath(plan.source.modulePath ?? ".") !== candidate.installModulePath) return undefined;
  const [current, exact] = await Promise.all([
    capsuleInstallConfigReAdoptionAuthoritySnapshot(operations, capsule.id),
    lookup.call(operations.gitInstallPlans, capsule.id, capsule.workspaceId, run.id),
  ]);
  return current.authorityGuard === authority.authorityGuard && exact?.id === candidate.id &&
      revisionTargetIdentity(exact) === revisionTargetIdentity(candidate)
    ? candidate.id : undefined;
}

function runSummary(run: Run | CapsuleAppRunSummary): CapsuleAppRunSummary {
  return {
    id: run.id,
    type: run.type,
    status: run.status,
    createdAt: run.createdAt,
    ...(run.startedAt ? { startedAt: run.startedAt } : {}),
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    ...(run.errorCode ? { errorCode: run.errorCode } : {}),
    ...(run.requiresApproval ? { requiresApproval: true } : {}),
  };
}

function isSourceGitConnection(connection: ProviderConnection): boolean {
  return (
    connection.kind === "source_git_https_token" ||
    connection.kind === "source_git_ssh_key"
  );
}

/**
 * Bindings whose ProviderConnection is missing from the connections this
 * app can bind, or is no longer usable. Mirrors runtime `#resolveBinding` so
 * DB-stored `scope: "operator"` and pre-backfill personal connections do not
 * false-alarm, while `pending`, wrong-owner, post-transfer, and mismatched
 * connections are caught accurately.
 */
async function readConnectionIssues(
  operations: ControlPlaneOperations,
  capsule: Capsule,
  inventory: AppReadInventory,
  now: number,
): Promise<readonly CapsuleAppConnectionIssue[]> {
  const bindingSet = await operations.capsules.getProviderBindingSetByCapsule(
    capsule.id,
    capsule.environment,
  );
  const bindings = bindingSet?.bindings ?? [];
  if (bindings.length === 0) return [];
  const [workspaceConnections, operatorConnections, ownership] = await Promise.all([
    inventory.connections(capsule.workspaceId),
    inventory.operatorConnections("all"),
    operations.appOwnership?.getOwnership(capsule.id) ?? Promise.resolve(undefined),
  ]);
  const byId = new Map<string, ProviderConnection>();
  for (const connection of operatorConnections) byId.set(connection.id, connection);
  for (const connection of workspaceConnections) byId.set(connection.id, connection);
  // The Workspace list intentionally excludes personal connections. Resolve
  // the owner from the canonical ownership ledger first, falling back to the
  // pre-backfill Workspace owner just like `#resolveBinding`.
  const effectiveOwner =
    ownership?.ownerAccountId ?? (await inventory.workspaceOwner(capsule.workspaceId));
  if (effectiveOwner) {
    for (const connection of await inventory.ownerConnections(effectiveOwner)) {
      byId.set(connection.id, connection);
    }
  }
  const issues: CapsuleAppConnectionIssue[] = [];
  const seen = new Set<string>();
  for (const binding of bindings) {
    const key = `${binding.provider}\u0000${binding.connectionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const connection = byId.get(binding.connectionId);
    let status: CapsuleAppConnectionStatus | undefined;
    if (!connection) {
      status = "missing";
    } else if (
      isSourceGitConnection(connection) ||
      !sameProviderSource(binding.provider, connection.providerSource)
    ) {
      status = "missing";
    } else if (
      connection.scope === "personal" ||
      (ownership !== undefined && connection.scope !== "operator")
    ) {
      if (!effectiveOwner || connection.ownerAccountId !== effectiveOwner) {
        status = "missing";
      }
    } else if (
      connection.scope === "workspace" &&
      connection.workspaceId !== capsule.workspaceId &&
      ownership === undefined
    ) {
      status = "missing";
    }
    if (!status && connection) {
      const recorded = connection.status;
      if (
        recorded === "revoked" ||
        recorded === "expired" ||
        recorded === "error" ||
        recorded === "pending"
      ) {
        status = recorded;
      } else if (
        connection.expiresAt !== undefined &&
        Date.parse(connection.expiresAt) <= now
      ) {
        // The key can age out before a credential check updates its stored status.
        status = "expired";
      } else if (
        connection.scope === "operator" &&
        !isWorkspaceBindableOperatorConnection(connection)
      ) {
        status = "missing";
      }
    }
    if (status) {
      issues.push({
        provider: binding.provider,
        connectionId: binding.connectionId,
        status,
      });
    }
  }
  return issues;
}

interface ScreenFailureRead {
  readonly failure?: CapsuleAppScreenFailure;
  /** False when the failure window was full and did not contain this state. */
  readonly complete: boolean;
}

/**
 * The current state's dead-lettered screen materialization, if any. The app
 * page uses its own records; launcher summaries share the Workspace window.
 */
async function readScreenFailure(
  inventory: AppReadInventory,
  capsule: Capsule,
): Promise<ScreenFailureRead> {
  const failures = await inventory.screenFailures(capsule);
  const failure = failures.find(
    (candidate) =>
      candidate.capsuleId === capsule.id &&
      candidate.stateGeneration === capsule.currentStateGeneration &&
      (capsule.currentStateVersionId === undefined || candidate.stateVersionId === capsule.currentStateVersionId),
  );
  if (!failure) return { complete: failures.length < APP_SCREEN_FAILURE_LIMIT };
  return {
    complete: true,
    failure: {
      id: failure.id,
      failureDigest: failure.failureDigest,
      stateVersionId: failure.stateVersionId,
      stateGeneration: failure.stateGeneration,
      errorCode: failure.error.code,
    },
  };
}

// --- screens --------------------------------------------------------------------

/** Titles of the launchers this viewer may open; none when the read fails. */
export async function readLauncherTitles(
  ctx: ControlDispatchContext,
  capsule: Capsule,
): Promise<readonly (string | undefined)[] | undefined> {
  return (await optional(() => readScreens(ctx, capsule))).value?.map((screen) => screen.title);
}

async function readScreens(
  ctx: ControlDispatchContext,
  capsule: Capsule,
): Promise<readonly CapsuleAppScreen[]> {
  const interfaces = ctx.operations.interfaces;
  if (!interfaces) return [];
  const viewerOrigin = ctx.url.origin;
  const clientPolicy: AppScreenClientPolicy = {
    ...(ctx.trustedNativeClients ? { trustedClients: ctx.trustedNativeClients } : {}),
    reservedHosts: issuerHosts(ctx.issuer),
  };
  const screens: CapsuleAppScreen[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < APP_SCREEN_PAGE_LIMIT; page += 1) {
    const result = await interfaces.listAuthorizedUiSurfaceCandidatesForPrincipalPage(
      { workspaceId: capsule.workspaceId, phase: "Resolved" },
      ctx.session.subject,
      UI_SURFACE_OPEN_PERMISSION,
      { limit: 100, ...(cursor ? { cursor } : {}) },
      capsule.id,
    );
    for (const item of result.items) {
      const screen = projectAppScreen(item, capsule, viewerOrigin, clientPolicy);
      if (screen) screens.push(screen);
    }
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return screens.sort(compareScreens);
}

/** How a screen's declared native clients are checked. */
export interface AppScreenClientPolicy {
  /** The operator's trusted native clients; the built-in list when absent. */
  readonly trustedClients?: readonly TrustedNativeClient[];
  /** Takosumi-owned hosts no client link may use (the issuer's). */
  readonly reservedHosts?: readonly string[];
}

function issuerHosts(issuer: string | undefined): readonly string[] {
  if (!issuer) return [];
  try {
    return [new URL(issuer).hostname];
  } catch {
    return [];
  }
}

/**
 * Projects one authorized launcher Interface the way the Dashboard's strict
 * consumer does, keeping only display metadata, the checked launch URL and the
 * validated native clients (whose links carry nothing but that URL; only
 * operator-trusted clients are `verified`).
 */
export function projectAppScreen(
  value: unknown,
  capsule: Pick<Capsule, "id" | "workspaceId">,
  viewerOrigin?: string,
  clientPolicy: AppScreenClientPolicy = {},
): CapsuleAppScreen | undefined {
  const record = asRecord(value);
  const metadata = asRecord(record?.metadata);
  const ownerRef = asRecord(metadata?.ownerRef);
  const spec = asRecord(record?.spec);
  const inputs = asRecord(spec?.inputs);
  const urlInput = asRecord(inputs?.url);
  const access = asRecord(spec?.access);
  const document = asRecord(spec?.document);
  const status = asRecord(record?.status);
  const resolvedInputs = asRecord(status?.resolvedInputs);
  const interfaceId = text(metadata?.id);
  const name = text(metadata?.name);
  const generation = nonNegativeInteger(metadata?.generation);
  const resolvedRevision = nonNegativeInteger(status?.resolvedRevision);
  if (
    record?.apiVersion !== TAKOSUMI_API_VERSION ||
    record.kind !== "Interface" ||
    metadata?.workspaceId !== capsule.workspaceId ||
    ownerRef?.kind !== "Capsule" ||
    ownerRef.id !== capsule.id ||
    !interfaceId ||
    !name ||
    !isValidInterfaceName(name) ||
    generation === undefined ||
    generation < 1 ||
    nonNegativeInteger(status?.observedGeneration) !== generation ||
    spec?.type !== UI_SURFACE_INTERFACE_TYPE ||
    spec.version !== UI_SURFACE_INTERFACE_VERSION ||
    (urlInput?.source !== "literal" && urlInput?.source !== "capsule_output") ||
    !document ||
    document.launcher !== true ||
    document.auth !== undefined ||
    document.authentication !== undefined ||
    document.delivery !== undefined ||
    document.credentialDelivery !== undefined ||
    (access?.visibility !== "private" &&
      access?.visibility !== "workspace" &&
      access?.visibility !== "public") ||
    status?.phase !== "Resolved" ||
    resolvedRevision === undefined ||
    resolvedRevision < 1 ||
    !resolvedInputs
  ) {
    return undefined;
  }
  const url = safeLaunchUrl(resolvedInputs.url);
  if (!url) return undefined;
  const display = parseInterfaceDisplay(document.display, {
    surfaceUrl: url,
    ...(viewerOrigin ? { viewerOrigin } : {}),
  });
  const clients = parseInterfaceClients(document.clients, {
    surfaceUrl: url,
    ...(viewerOrigin ? { viewerOrigin } : {}),
    ...(clientPolicy.reservedHosts ? { reservedHosts: clientPolicy.reservedHosts } : {}),
    ...(clientPolicy.trustedClients ? { trustedClients: clientPolicy.trustedClients } : {}),
  });
  return {
    interfaceId,
    name,
    ...(display.title !== undefined ? { title: display.title } : {}),
    ...(display.description !== undefined
      ? { description: display.description }
      : {}),
    ...(display.icon ? { icon: display.icon } : {}),
    ...(display.category !== undefined ? { category: display.category } : {}),
    ...(display.sortOrder !== undefined ? { sortOrder: display.sortOrder } : {}),
    url,
    ...(clients ? { clients } : {}),
  };
}

function compareScreens(left: CapsuleAppScreen, right: CapsuleAppScreen): number {
  const declared = (left.sortOrder ?? Number.MAX_SAFE_INTEGER) -
    (right.sortOrder ?? Number.MAX_SAFE_INTEGER);
  if (declared !== 0) return declared;
  const titled = (left.title ?? "").localeCompare(right.title ?? "");
  return titled || left.interfaceId.localeCompare(right.interfaceId);
}

function safeLaunchUrl(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password || url.hash) return undefined;
    if (hasCredentialQueryParams(url.searchParams)) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

// --- version ---------------------------------------------------------------------

/** Store summaries use the same verified version hint for stale installed apps. */
export async function staleCapsuleAppUpdateAvailable(
  operations: ControlPlaneOperations,
  capsule: Capsule,
): Promise<boolean> {
  if (capsule.status !== "stale" || !capsuleIsApplied(capsule) || !capsule.currentStateVersionId) return false;
  const adopted = await optional(() => operations.getCapsuleAdoptedSourceRevision(capsule.id));
  if (!adopted.value) return false;
  return (await readVersion(operations, capsule, { adopted: adopted.value, onIncomplete: () => {} })).updateAvailable;
}

/** A Git URL without userinfo, query or fragment. */
export function credentialFreeRepositoryUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

function publicStableLookupRepositoryUrl(value: string, projectedUrl: string | undefined): boolean {
  const policy = evaluateSourceUrl(value);
  if (!policy.ok || policy.scheme !== "https" || projectedUrl !== value) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" &&
      url.search === "" && url.hash === "" && url.toString() === value;
  } catch {
    return false;
  }
}

async function readVersion(
  operations: ControlPlaneOperations,
  capsule: Capsule,
  input: {
    readonly source?: Source;
    readonly adopted?: CapsuleStateSourceRevision;
    readonly installConfig?: InstallConfig;
    readonly allowPublicStableLookup?: boolean;
    readonly onIncomplete: () => void;
  },
): Promise<CapsuleAppVersion> {
  if (capsule.status === "destroyed") {
    const reinstall = await optional(async () => operations.readDestroyedCapsuleReinstallSource?.(capsule));
    if (reinstall.failed) input.onIncomplete();
    return {
      uninstalled: true, updateAvailable: false, stale: false, autoUpdate: false,
      ...(reinstall.value ? { reinstall: reinstall.value } : {}),
    };
  }
  const repositoryUrl = input.source
    ? credentialFreeRepositoryUrl(input.source.url)
    : undefined;
  const state = input.adopted;
  const unfinished = state?.unfinishedApply;
  const current = unfinished ? unfinished.lastFinished : state;
  let saved: SourceSnapshot | undefined;
  if (state && input.source && input.installConfig) {
    try {
      saved = await readPendingRepositoryReAdoption(operations, capsule, input.installConfig, input.source);
    } catch {
      input.onIncomplete();
    }
  }
  let latest: SourceSnapshot | undefined;
  if (state) {
    try {
      const scan = await newestSnapshotForRef(operations, capsule.sourceId,
        current ? await followedRevision(operations, current, state) : state);
      latest = scan.snapshot;
      if (!scan.complete) input.onIncomplete();
    } catch {
      input.onIncomplete();
    }
  }
  const publicStableLookup = Boolean(
    input.allowPublicStableLookup === true &&
    !saved &&
    current &&
    input.source &&
    input.source.id === capsule.sourceId &&
    input.source.workspaceId === capsule.workspaceId &&
    input.source.ownerCapsuleId === capsule.id &&
    input.source.status === "active" &&
    input.source.authConnectionId === undefined &&
    publicStableLookupRepositoryUrl(input.source.url, repositoryUrl) &&
    installedReleaseRef(current.ref, current.resolvedCommit) !== undefined
  );
  return {
    ...(repositoryUrl && input.source
      ? { repository: {
          url: repositoryUrl,
          defaultRef: input.source.defaultRef,
          ...(publicStableLookup ? { publicStableLookup: true as const } : {}),
        } }
      : {}),
    ...(current
      ? {
          current: {
            sourceSnapshotId: current.sourceSnapshotId,
            ref: current.ref,
            path: current.path,
            commit: current.resolvedCommit,
            ...(unfinished?.lastFinished ? { appliedAt: unfinished.lastFinished.appliedAt } : {}),
          },
        }
      : {}),
    ...(unfinished ? { lastChangeFailed: true as const } : {}),
    ...(latest
      ? {
          latest: {
            sourceSnapshotId: latest.id,
            ref: latest.ref,
            commit: latest.resolvedCommit,
            fetchedAt: latest.fetchedAt,
          },
        }
      : {}),
    ...(saved ? { savedReAdoption: { ref: saved.ref, commit: saved.resolvedCommit } } : {}),
    updateAvailable: Boolean(
      current && latest && latest.resolvedCommit !== current.resolvedCommit,
    ),
    stale: capsule.status === "stale",
    autoUpdate: capsule.autoUpdate === true,
  };
}

/**
 * After a failed update, follow the ref of that update, so that the same
 * change or a later one is still offered. A failed return to an older version
 * is not an update to offer again.
 */
async function followedRevision(
  operations: ControlPlaneOperations,
  current: CapsuleAdoptedSourceRevision,
  state: CapsuleStateSourceRevision,
): Promise<CapsuleAdoptedSourceRevision> {
  if (current.ref === state.ref && current.path === state.path) return current;
  const [from, to] = await Promise.all([
    operations.getSourceSnapshot(current.sourceSnapshotId),
    operations.getSourceSnapshot(state.sourceSnapshotId),
  ]);
  return to.fetchedAt < from.fetchedAt ? current : state;
}

/**
 * The newest snapshot of the current ref. Snapshots list oldest first by
 * `(fetchedAt, id)`, so the scan starts right after the current snapshot and
 * reads only the snapshots fetched since it.
 */
async function newestSnapshotForRef(
  operations: ControlPlaneOperations,
  sourceId: string,
  current: CapsuleAdoptedSourceRevision,
): Promise<{ readonly snapshot?: SourceSnapshot; readonly complete: boolean }> {
  const base = await operations.getSourceSnapshot(current.sourceSnapshotId);
  let newest: SourceSnapshot | undefined = base.sourceId === sourceId ? base : undefined;
  let cursor: string | undefined = encodeCursor({ createdAt: base.fetchedAt, id: base.id });
  for (let page = 0; page < APP_SNAPSHOT_PAGE_LIMIT; page += 1) {
    const result = await operations.listSourceSnapshots(sourceId, { limit: 100, cursor });
    for (const snapshot of result.snapshots) {
      if (snapshot.ref !== current.ref || snapshot.path !== current.path) continue;
      if (
        !newest ||
        snapshot.fetchedAt > newest.fetchedAt ||
        (snapshot.fetchedAt === newest.fetchedAt && snapshot.id > newest.id)
      ) {
        newest = snapshot;
      }
    }
    if (!result.nextCursor) {
      return { ...(newest ? { snapshot: newest } : {}), complete: true };
    }
    cursor = result.nextCursor;
  }
  return { ...(newest ? { snapshot: newest } : {}), complete: false };
}

// --- uninstall --------------------------------------------------------------------

type UninstallAdmission = Awaited<ReturnType<NonNullable<ControlPlaneOperations["capsules"]["uninstallAdmission"]>>>;

/**
 * Whether the schedule and cancel commands would admit a request now. Hosts
 * wire the Capsule service's own rules (including the runtime safety
 * projection); a host without that read falls back to the state-only part.
 */
async function readUninstallAdmission(
  operations: ControlPlaneOperations,
  capsule: Capsule,
  applied: boolean,
): Promise<UninstallAdmission> {
  if (capsule.status === "destroyed") return { schedule: false, cancel: false };
  const scheduling = typeof operations.capsules.scheduleCapsuleUninstall === "function";
  const admission: UninstallAdmission = typeof operations.capsules.uninstallAdmission === "function"
    ? await operations.capsules.uninstallAdmission.call(operations.capsules, capsule)
    : {
        schedule: capsule.status === "uninstalled" ||
          (applied &&
            (capsule.status === "active" ||
              capsule.status === "stale" ||
              capsule.status === "error")),
        cancel: capsule.status === "uninstalled" &&
          capsule.uninstall?.phase === "scheduled",
      };
  return {
    ...(admission.unappliedRuntime ? { unappliedRuntime: admission.unappliedRuntime } : {}),
    schedule: scheduling && admission.schedule,
    cancel: typeof operations.capsules.cancelCapsuleUninstall === "function" &&
      admission.cancel,
  };
}

function uninstallTerms(
  operations: ControlPlaneOperations,
  capsule: Capsule,
  input: {
    readonly applied: boolean;
    readonly requiresStateCheck: boolean;
    readonly admission: UninstallAdmission;
    readonly latestRun?: CapsuleAppRunSummary;
    readonly usedBy: readonly CapsuleAppLink[];
  },
): CapsuleAppUninstall {
  const graceDays = operations.capsules.uninstallGraceDays;
  const mode: CapsuleAppUninstall["mode"] = capsule.status === "destroyed" || input.requiresStateCheck
    ? "none"
    : !input.applied
      ? "discard"
      : input.admission.schedule
        ? "scheduled"
        : "none";
  const live = liveCapsuleUninstall(capsule, input.latestRun);
  const pending = live &&
    (live.phase === "scheduled" || live.phase === "destroying")
    ? live
    : undefined;
  const scheduled: CapsuleAppUninstall["scheduled"] = pending
    ? {
        id: pending.id,
        phase: pending.phase === "destroying" ? "destroying" : "scheduled",
        requestedAt: pending.requestedAt,
        deleteAfter: pending.scheduledDestroyAt,
        cancellable: input.admission.cancel,
        blocked: pending.blockedReason !== undefined,
        ...(pending.preDestroyExport
          ? {
              preDestroyExport: {
                status: pending.preDestroyExport.status,
                ...(pending.preDestroyExport.includesServiceData !== undefined
                  ? { includesServiceData: pending.preDestroyExport.includesServiceData }
                  : {}),
              },
            }
          : {}),
      }
    : undefined;
  return {
    impact: { usedBy: input.usedBy },
    mode,
    ...(mode === "scheduled" && typeof graceDays === "number" ? { graceDays } : {}),
    ...(scheduled ? { scheduled } : {}),
  };
}

// --- helpers ------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}
