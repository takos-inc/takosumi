/**
 * Zero-dependency cache-clear bridge for `install-config-list.ts`.
 *
 * Allows routes such as `RunView.tsx` to synchronously invalidate any
 * already-loaded workspace install-config list cache without statically
 * importing `install-config-list.ts` or fetching its chunk when it was never
 * loaded.
 */
const clearListeners = new Set<(workspaceId?: string) => void>();

/** Register `clearInstallConfigListCache` once when `install-config-list.ts` loads. */
export function registerInstallConfigListCacheClear(
  fn: (workspaceId?: string) => void,
): () => void {
  clearListeners.add(fn);
  return () => {
    clearListeners.delete(fn);
  };
}

/** Synchronously clear every loaded install-config-list cache for `workspaceId` (or all). */
export function clearLoadedInstallConfigListCache(workspaceId?: string): void {
  for (const clear of [...clearListeners]) {
    clear(workspaceId);
  }
}
