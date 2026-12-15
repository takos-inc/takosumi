import { listWorkspaces, type Workspace } from "./control-api.ts";
import {
  registerControlSessionReset,
  registerWorkspaceListPrimer,
} from "./control-session-bridge.ts";
import {
  clearDashboardBootstrapCache,
  fetchDashboardWorkspaceBootstrap,
} from "./dashboard-bootstrap.ts";
import { SharedAuthSessionPreflightError } from "./shared-auth-session-preflight.ts";

const CACHE_TTL_MS = 10_000;

let cachedWorkspaces: readonly Workspace[] | undefined;
let cachedAt = 0;
let cachedSeq = 0;
let cacheGeneration = 0;
let requestedScope = "";
let nextRequestSeq = 0;
const latestRequestSeq = new Map<string, number>();
const inflight = new Map<string, Promise<readonly Workspace[]>>();

function cacheIsFresh(now = Date.now()): boolean {
  return (
    cachedWorkspaces !== undefined &&
    cachedAt > 0 &&
    now - cachedAt < CACHE_TTL_MS
  );
}

export function clearWorkspaceListCache(): void {
  cachedWorkspaces = undefined;
  cachedAt = 0;
  cachedSeq = 0;
  cacheGeneration += 1;
  latestRequestSeq.clear();
  requestedScope = "";
  inflight.clear();
  clearDashboardBootstrapCache();
}

export function primeWorkspaceListCache(
  workspaces: readonly Workspace[],
  primedAt = Date.now(),
): void {
  cachedWorkspaces = workspaces;
  cachedAt = primedAt;
  cachedSeq = ++nextRequestSeq;
}

function fetchWorkspacePage(
  selectedWorkspaceId?: string,
): Promise<readonly Workspace[]> {
  return listWorkspaces({ selectedWorkspaceId });
}

async function fetchBootstrapWorkspaces(
  selectedWorkspaceId?: string,
): Promise<readonly Workspace[] | undefined> {
  const data = await fetchDashboardWorkspaceBootstrap({ selectedWorkspaceId });
  if (!Array.isArray(data?.workspaces)) return undefined;
  return data.workspaces;
}

function cacheContainsScope(scope: string): boolean {
  return (
    scope.length === 0 ||
    (cachedWorkspaces ?? []).some((workspace) => workspace.id === scope)
  );
}

export async function listWorkspacesCached(
  options: {
    readonly force?: boolean;
    readonly selectedWorkspaceId?: string;
  } = {},
): Promise<readonly Workspace[]> {
  const scope = options.selectedWorkspaceId?.trim() ?? "";
  requestedScope = scope;
  if (!options.force && cacheIsFresh() && cacheContainsScope(scope)) {
    return cachedWorkspaces ?? [];
  }
  const currentInflight = inflight.get(scope);
  if (!options.force && currentInflight) return currentInflight;
  const generation = cacheGeneration;
  const seq = ++nextRequestSeq;
  latestRequestSeq.set(scope, seq);

  const load = options.force
    ? fetchWorkspacePage(scope || undefined)
    : fetchBootstrapWorkspaces(scope || undefined)
        .then(
          (workspaces) => workspaces ?? fetchWorkspacePage(scope || undefined),
        )
        .catch((error) => {
          if (error instanceof SharedAuthSessionPreflightError) throw error;
          return fetchWorkspacePage(scope || undefined);
        });

  const request = load
    .then((workspaces) => {
      if (
        cacheGeneration === generation &&
        requestedScope === scope &&
        latestRequestSeq.get(scope) === seq &&
        seq > cachedSeq
      ) {
        cachedWorkspaces = workspaces;
        cachedAt = Date.now();
        cachedSeq = seq;
      }
      return workspaces;
    })
    .finally(() => {
      if (inflight.get(scope) === request) inflight.delete(scope);
    });
  inflight.set(scope, request);
  return request;
}

registerControlSessionReset(clearWorkspaceListCache);
registerWorkspaceListPrimer(primeWorkspaceListCache);
