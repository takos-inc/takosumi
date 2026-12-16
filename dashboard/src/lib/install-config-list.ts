import {
  listInstallConfigs,
  STORE_VIEW,
  type InstallConfig,
  type InstallConfigView,
} from "./control-api.ts";
import { registerControlSessionReset } from "./control-session-bridge.ts";
import { registerInstallConfigListCacheClear } from "./install-config-list-reset.ts";

export { STORE_VIEW };

const CACHE_TTL_MS = 10_000;

type CacheEntry = {
  readonly installConfigs: readonly InstallConfig[];
  readonly cachedAt: number;
};

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<readonly InstallConfig[]>>();
const latestRequestSeq = new Map<string, number>();
let cacheGeneration = 0;
let nextRequestSeq = 0;

function cacheKey(
  workspaceId: string | undefined,
  options: { readonly view?: InstallConfigView },
): string {
  return `${workspaceId ?? ""}:${options.view ?? "all"}`;
}

function fresh(
  entry: CacheEntry | undefined,
  now = Date.now(),
): entry is CacheEntry {
  return entry !== undefined && now - entry.cachedAt < CACHE_TTL_MS;
}

export function clearInstallConfigListCache(workspaceId?: string): void {
  cacheGeneration++;
  if (!workspaceId) {
    cache.clear();
    inflight.clear();
    latestRequestSeq.clear();
    return;
  }
  for (const key of [...cache.keys()]) {
    if (key.startsWith(`${workspaceId}:`)) cache.delete(key);
  }
  for (const key of [...inflight.keys()]) {
    if (key.startsWith(`${workspaceId}:`)) inflight.delete(key);
  }
  for (const key of [...latestRequestSeq.keys()]) {
    if (key.startsWith(`${workspaceId}:`)) latestRequestSeq.delete(key);
  }
}

export function primeInstallConfigListCache(
  workspaceId: string | undefined,
  installConfigs: readonly InstallConfig[],
  options: { readonly view?: InstallConfigView } = {},
): void {
  cache.set(cacheKey(workspaceId, options), {
    installConfigs,
    cachedAt: Date.now(),
  });
}

export async function listInstallConfigsCached(
  workspaceId?: string,
  options: {
    readonly view?: InstallConfigView;
    readonly force?: boolean;
  } = {},
): Promise<readonly InstallConfig[]> {
  const key = cacheKey(workspaceId, options);
  const current = cache.get(key);
  if (!options.force && fresh(current)) return current.installConfigs;
  const currentInflight = inflight.get(key);
  if (!options.force && currentInflight) return currentInflight;

  const generation = cacheGeneration;
  const seq = ++nextRequestSeq;
  latestRequestSeq.set(key, seq);
  const request = listInstallConfigs(workspaceId, { view: options.view })
    .then((installConfigs) => {
      if (generation === cacheGeneration && latestRequestSeq.get(key) === seq) {
        cache.set(key, { installConfigs, cachedAt: Date.now() });
      }
      return installConfigs;
    })
    .finally(() => {
      if (inflight.get(key) === request) inflight.delete(key);
    });
  inflight.set(key, request);
  return request;
}

registerInstallConfigListCacheClear(clearInstallConfigListCache);
registerControlSessionReset(() => clearInstallConfigListCache());
